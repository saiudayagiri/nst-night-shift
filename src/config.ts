import { readFile } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/** Thrown for every way a config can fail: unreadable, unparsable or invalid. */
export class ConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConfigError";
  }
}

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

const REPO = /^[\w.-]+\/[\w.-]+$/;

/** The scopes of the checks that are not about a cluster. A Finding's scope must say which check it came from. */
const RESERVED_SCOPES = new Set(["sites", "repo", "tracker", "deploys", "sonar"]);

/** A SonarCloud project to watch (public: no token needed). */
const sonarProjectSchema = z.strictObject({
  key: z.string().regex(/^[\w.:-]+$/, "expected a SonarCloud project key"),
  branch: z.string().min(1).regex(/^[\w./-]+$/, "expected a branch name").default("main"),
  repo: z.string().regex(REPO, "expected owner/name"),
});

const clusterSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z0-9-]+$/, "use lowercase letters, digits and dashes")
    .refine((name) => !RESERVED_SCOPES.has(name), { error: "sites, repo, tracker and deploys are taken by the other checks" }),
  /**
   * Path to a read-only kubeconfig (`view` ClusterRole). The file itself is never in the repo.
   * `in-cluster`, or no key: use the ServiceAccount of the pod Night Shift runs in.
   */
  kubeconfig: z.string().min(1, "kubeconfig path must not be empty").optional(),
  /**
   * Namespaces that start with this are students' (`s-<name>`). Their runs are reported as counts
   * only, and the detail goes to `$DATA_DIR/private` and the user-run webhook. `null` switches it off.
   */
  userNamespacePrefix: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, "use lowercase letters, digits and dashes")
    .nullable()
    .default("s-"),
  /**
   * Exact namespaces whose workloads are all personal (for example `apps`, where students run apps
   * named `<github-login>-<app>`). Treated like student namespaces: counts only in public. A workload
   * with the label `nst.io/owner` or `owner` is personal in any namespace.
   */
  userNamespaces: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "use lowercase letters, digits and dashes")).default([]),
});

/** Defaults come from docs/PLAN.md. */
const thresholdsSchema = z.strictObject({
  /** Pod restarts within one hour before it is a finding. */
  podRestartsPerHour: z.int().positive().default(5),
  /** Minutes a pod may stay Pending. */
  podPendingMinutes: z.number().positive().default(10),
  /** PVC usage, in percent of capacity. */
  pvcUsagePercent: z.number().positive().max(100).default(80),
  /** Days before a TLS certificate expires. */
  certExpiryDays: z.int().positive().default(14),
  /** Timeout for one site probe. */
  siteTimeoutSeconds: z.number().positive().default(10),
  /** A site is slow when the 95th percentile of its recent probe latencies is over this, in milliseconds. */
  siteSlowP95Ms: z.number().positive().default(3000),
  /** Days an open PR may wait for a first review. */
  prUnreviewedDays: z.number().positive().default(3),
  /** Hours since a tracker period's cache was last rebuilt before it is stale. The tracker refreshes hourly. */
  trackerStaleHours: z.number().positive().default(2),
  /** A tracker period's count may fall by this many percent from one tick to the next. */
  trackerCountDropPercent: z.number().positive().max(100).default(5),
  /** Minutes since a watched CronJob last succeeded before its refresh cycle counts as stopped. */
  cronStaleMinutes: z.number().positive().default(60),
});

const clusterName = z.string().regex(/^[a-z0-9-]+$/, "use lowercase letters, digits and dashes");

/** The tracker whose leaderboard cache is watched. Night Shift only ever reads it. */
const trackerSchema = z.strictObject({
  /** Where the tracker is served, without a path: its API is under `/api` there. */
  url: z
    .url({ protocol: /^https?$/, error: "expected an http(s) URL" })
    .refine((url) => /^https?:\/\/[^/?#]+\/?$/.test(url), { error: "expected an origin without a path, such as https://os.nstsdc.org" })
    .default("https://os.nstsdc.org"),
  /** The cluster the tracker runs in, by its name in `clusters`. Without it, a cluster problem is never blamed for the tracker's findings. */
  cluster: clusterName.optional(),
  /** The leaderboard periods whose cache is checked, as the tracker names them. */
  periods: z
    .array(z.string().regex(/^[\w-]+$/, "use letters, digits, dashes and underscores"))
    .min(1, "list at least one period")
    .refine((periods) => !hasDuplicates(periods), { error: "periods must be unique" })
    .default(["all", "week", "month"]),
});

const K8S_NAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const namespaceName = z.string().regex(K8S_NAME, "expected a Kubernetes namespace name");

/** A CronJob that keeps the tracker's caches fresh. Only its status is read. */
const cronJobSchema = z.strictObject({
  /**
   * The cluster it runs in, by its name in `clusters`. With a cluster, a CronJob that is not there
   * is a finding. Without one it is looked for in every cluster and checked where it exists.
   */
  cluster: clusterName.optional(),
  namespace: namespaceName,
  name: z.string().regex(K8S_NAME, "expected a Kubernetes object name"),
});

/** The pods whose logs are counted for signals. */
const logSelectorSchema = z.strictObject({
  /** The cluster to read, by its name in `clusters`. Without one, every cluster is asked. */
  cluster: clusterName.optional(),
  namespace: namespaceName,
  /** A Kubernetes label selector, such as `app=opensource-tracker`. */
  labelSelector: z.string().regex(/^[\w.-]+(?:\/[\w.-]+)?(?:=[\w.-]*)?(?:,[\w.-]+(?:\/[\w.-]+)?(?:=[\w.-]*)?)*$/, "expected a label selector such as app=tracker"),
});

/** The log messages behind each signal, from the tracker's real incidents (docs/TIRION_TASKS.md, 10a). */
const DEFAULT_LOG_PATTERNS = {
  "github-rate-limited": ["GitHub API rate limit exceeded", "Secondary rate limit", "GraphQL rate limit exhausted"],
  "store-write-failing": ["other side closed", "SummaryCacheWriteError", "StoreUnavailableError"],
};

const logSignalsSchema = z.strictObject({
  selectors: z.array(logSelectorSchema).default([{ namespace: "opensource-tracker", labelSelector: "app=opensource-tracker" }]),
  /**
   * Signal name to the pieces of text that count as it. A log line counts once for a signal when
   * it holds one of the pieces, whatever the case. The name becomes the Finding's kind. Only the
   * count and the times of the first and the last line are kept: the lines themselves are not.
   * Giving this key replaces the defaults.
   */
  patterns: z
    .record(
      z.string().regex(/^[a-z][a-z0-9-]*$/, "use lowercase letters, digits and dashes"),
      z.array(z.string().refine((text) => text.trim().length >= 3, { error: "a pattern needs at least 3 characters" })).min(1, "list at least one pattern"),
    )
    .default(DEFAULT_LOG_PATTERNS),
});

/** What is looked at to say why the tracker's caches are not refreshed. All of it is read-only. */
const diagnosticsSchema = z.strictObject({
  /** The cluster the refresh runs in (for the repo findings about the refresh workflow). Default: `tracker.cluster`. */
  cluster: clusterName.optional(),
  /** The CronJobs whose last success is watched (`refresh-cycle-stopped`). */
  cronJobs: z.array(cronJobSchema).default([{ namespace: "opensource-tracker", name: "opensource-tracker-refresh" }]),
  logs: logSignalsSchema.prefault({}),
  /**
   * The name of the GitHub Actions workflow on `repo` that triggers the refresh from outside
   * (`refresh-trigger-failing`, `refresh-schedule-gap`). `null` turns the two checks off.
   */
  refreshWorkflow: z.string().trim().min(1, "the workflow name must not be empty").max(200).nullable().default("Incremental Cache Refresh"),
});

const MANIFEST_PATH = /^[\w.-]+(?:\/[\w.-]+)*$/;

/**
 * A deploy to watch: a GitHub Actions workflow that builds an image and pins its tag in a manifest,
 * and the Deployment that should then run that tag. Night Shift only reads all of it.
 */
const deployTargetSchema = z.strictObject({
  /** The repo whose workflow runs are read, as `owner/name`. */
  repo: z.string().regex(REPO, "expected owner/name"),
  /** The workflow's name as GitHub shows it, for example `Build, push and roll out`. */
  workflow: z.string().trim().min(1, "the workflow name must not be empty").max(200),
  /** The file in `repo` where the roll-out commit pins the image tag. */
  manifestPath: z
    .string()
    .regex(MANIFEST_PATH, "expected a path such as k8s/02-deployment.yaml")
    .refine((path) => !path.split("/").includes(".."), { error: "the path must not go up a directory" }),
  /** The cluster the Deployment runs in, by its name in `clusters`. */
  cluster: clusterName,
  namespace: namespaceName,
  deployment: z.string().regex(K8S_NAME, "expected a Kubernetes object name"),
  /** The container whose image carries the tag. Default: the first container. */
  containerName: z.string().regex(K8S_NAME, "expected a Kubernetes object name").optional(),
  /** The address that must stay healthy after a deploy: a configured site URL, which the site probes measure. */
  url: z.url({ protocol: /^https?$/, error: "expected an http(s) URL" }).optional(),
});

const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const clockTime = z.string().regex(CLOCK_TIME, "expected a time of day as HH:MM, such as 07:00");

/** When the crew works and when it reports. */
const scheduleSchema = z.strictObject({
  /** Minutes from the start of one tick to the start of the next. */
  tickMinutes: z.int().min(5).max(720).default(30),
  /** The IANA time zone the two times below are read in. */
  timeZone: z.string().refine(isTimeZone, { error: "expected an IANA time zone, such as Asia/Kolkata" }).default("Asia/Kolkata"),
  /**
   * The night: nobody is expected to read anything between `start` and `end`. The morning report
   * is due at the first tick at or after `end`.
   */
  quietHours: z.strictObject({ start: clockTime.default("22:00"), end: clockTime.default("07:00") }).prefault({}),
});

const httpUrl = z.url({ protocol: /^https?$/, error: "expected an http(s) URL" });

/** A human name for the morning report: one short line. */
const labelSchema = z
  .string()
  .trim()
  .min(1, "the label must not be empty")
  .max(60)
  .refine((text) => !/[\r\n]/.test(text), { error: "the label must be one line" });

/**
 * A user journey: one GET that a visitor makes, timed (docs/TIRION_TASKS.md, 10e). The pulse loop
 * sends it every `everySeconds` and a tick turns the samples into `slow-request` findings.
 */
const journeySchema = z
  .strictObject({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "use lowercase letters, digits and dashes"),
    /** What the morning report calls it, such as `Tracker home page`. Default: the name, written readably. */
    label: labelSchema.optional(),
    url: httpUrl,
    /** The cluster that serves it, by its name in `clusters`. */
    cluster: clusterName.optional(),
    /** Default: 300 for a journey on the fragile tracker host (os.nstsdc.org), 60 for any other. */
    everySeconds: z.number().min(5).optional(),
    /** Over this many milliseconds a request is slow. */
    warnMs: z.number().positive().default(3000),
    /** Over this, or timed out at this, it is critical. */
    critMs: z.number().positive().default(10_000),
  })
  .refine((journey) => journey.critMs > journey.warnMs, { error: "critMs must be above warnMs", path: ["critMs"] })
  .transform((journey) => ({ ...journey, everySeconds: journey.everySeconds ?? defaultEverySeconds(journey.url) }));

/** The tracker's server is fragile: its journeys are sent every 5 minutes, all others every minute. */
export const TRACKER_HOST = "os.nstsdc.org";

function defaultEverySeconds(url: string): number {
  return URL.canParse(url) && new URL(url).host === TRACKER_HOST ? 300 : 60;
}

const DEFAULT_PULSE_URLS = ["https://cluster.airis.org.in", "https://cluster.nstsdc.org", "https://os.nstsdc.org/api/health"];

const configShape = z.strictObject({
  clusters: z
    .array(clusterSchema)
    .min(1, "list at least one cluster")
    .refine((clusters) => !hasDuplicates(clusters.map((cluster) => cluster.name)), {
      error: "cluster names must be unique",
    }),
  /**
   * The sites. Each entry is a URL, or `{ url, cluster, namespace, label }`: the cluster that serves it and the
   * namespace its workloads run in, both optional. The morning report's first command for a site problem uses them;
   * when the namespace is not given, it offers the curl command only and never guesses one.
   */
  urls: z
    .array(z.union([httpUrl, z.strictObject({ url: httpUrl, cluster: clusterName.optional(), namespace: namespaceName.optional(), label: labelSchema.optional() })]))
    .min(1, "list at least one URL")
    .refine((urls) => !hasDuplicates(urls.map((entry) => (typeof entry === "string" ? entry : entry.url))), { error: "URLs must be unique" }),
  /** Seconds between two pulse probes (a light GET loop that catches 30-second tunnel drops). */
  pulseSeconds: z.number().min(5).default(30),
  /** The URLs the pulse probes. `[]` switches the pulse off. */
  pulseUrls: z.array(httpUrl).refine((urls) => !hasDuplicates(urls), { error: "pulse URLs must be unique" }).default(DEFAULT_PULSE_URLS),
  /**
   * The user journeys that are timed (Task 10e). Without this key: the tracker's home page, leaderboard
   * API, organizations and contributors pages, and the two cluster dashboards. `[]` switches them off.
   */
  journeys: z.array(journeySchema).refine((journeys) => !hasDuplicates(journeys.map((journey) => journey.name)), { error: "journey names must be unique" }).optional(),
  /** Filled in from the `urls` entries; accepted so that a parsed config parses again. */
  urlClusters: z.record(z.string(), clusterName).optional(),
  /** Filled in from the `urls` entries that have a `namespace`; accepted so that a parsed config parses again. */
  urlNamespaces: z.record(z.string(), namespaceName).optional(),
  /** Filled in from the `urls` entries that have a `label`; accepted so that a parsed config parses again. */
  siteLabels: z.record(z.string(), labelSchema).optional(),
  /**
   * How a person gets a shell with kubectl on each cluster, by cluster name (it may name a cluster that is not read).
   * Shown in an issue's check steps, where the runbooks say `<access for this cluster>`.
   */
  access: z.record(clusterName, z.string().min(1, "access must not be empty").max(300)).optional(),
  /** The tracker repo to watch, as `owner/name`. */
  repo: z.string().regex(REPO, "expected owner/name"),
  /**
   * Where the Clerk files its `night-shift` issues, as `owner/name`. This is Night Shift's own
   * repo, not the tracker: filing there waits for a maintainer's OK (docs/PLAN.md, hard limit 2).
   */
  issuesRepo: z.string().regex(REPO, "expected owner/name").default("saiudayagiri/nst-night-shift"),
  /**
   * The repositories where the Fixer opens its `night-shift-fix` pull requests (`owner/name`). The morning
   * report lists them in a "Fixer" section, read from GitHub alone. `[]`: no section.
   */
  fixerRepos: z.array(z.string().regex(REPO, "expected owner/name")).default([]),
  /**
   * Namespace globs (`*` = any name characters) whose workloads are personal: counts only in public,
   * and `scrubPublic` removes them from every text sent to GitHub. Added to the per-cluster `userNamespaces`.
   */
  personalNamespacePatterns: z
    .array(z.string().regex(/^[a-z0-9*][a-z0-9*-]*$/, "use lowercase letters, digits, dashes and *"))
    .default(["s-*", "proj-*"]),
  /**
   * Shared namespaces in which every workload is personal: findings there are counts only, and public
   * text shows `<kind>/<ns>/(personal workload)`. Added to the per-cluster `userNamespaces`.
   */
  personalWorkloadNamespaces: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "use lowercase letters, digits and dashes")).default(["ai-platform", "apps"]),
  /** SonarCloud projects the SonarQube Watcher reads (GET only). `[]`: off. */
  sonarProjects: z.array(sonarProjectSchema).default([]),
  tracker: trackerSchema.prefault({}),
  diagnostics: diagnosticsSchema.prefault({}),
  /**
   * The deploys to watch. Without this key the tracker's own deploy is watched (when its cluster is
   * known: `tracker.cluster`, else `diagnostics.cluster`, else a cluster named `pune`). `[]` turns it off.
   */
  deployTargets: z.array(deployTargetSchema).optional(),
  schedule: scheduleSchema.prefault({}),
  thresholds: thresholdsSchema.prefault({}),
});

/** The tracker's own deploy: the default of `deployTargets`, when the cluster it runs in is known. */
function defaultDeployTargets(config: { clusters: { name: string }[]; repo: string; tracker: { url: string; cluster?: string | undefined }; diagnostics: { cluster?: string | undefined } }): z.infer<typeof deployTargetSchema>[] {
  const known = new Set(config.clusters.map((cluster) => cluster.name));
  const cluster = [config.tracker.cluster, config.diagnostics.cluster, "pune"].find((name) => name !== undefined && known.has(name));
  if (cluster === undefined) {
    return [];
  }
  return [
    {
      repo: config.repo,
      workflow: "Build, push and roll out",
      manifestPath: "k8s/02-deployment.yaml",
      cluster,
      namespace: "opensource-tracker",
      deployment: "opensource-tracker",
      url: config.tracker.url,
    },
  ];
}

/** The journeys of a config without `journeys`. A cluster that the config does not read is left off. */
function defaultJourneys(config: { clusters: { name: string }[]; tracker: { cluster?: string | undefined } }): z.infer<typeof journeySchema>[] {
  const known = new Set(config.clusters.map((cluster) => cluster.name));
  const on = (name: string | undefined): { cluster?: string } => (name !== undefined && known.has(name) ? { cluster: name } : {});
  const tracker = on(config.tracker.cluster ?? "pune");
  const defaults = { warnMs: 3000, critMs: 10_000 };
  const every = (url: string): { everySeconds: number } => ({ everySeconds: defaultEverySeconds(url) });
  return [
    { name: "tracker-home", label: "Tracker home page", url: "https://os.nstsdc.org/", ...tracker, ...defaults, ...every("https://os.nstsdc.org/") },
    { name: "tracker-leaderboard-api", label: "Leaderboard API", url: "https://os.nstsdc.org/api/leaderboard", ...tracker, ...defaults, ...every("https://os.nstsdc.org/") },
    { name: "tracker-organizations", label: "Organizations page", url: "https://os.nstsdc.org/organizations", ...tracker, ...defaults, ...every("https://os.nstsdc.org/") },
    { name: "tracker-contributors", label: "Contributors page", url: "https://os.nstsdc.org/contributors", ...tracker, ...defaults, ...every("https://os.nstsdc.org/") },
    { name: "pune-dashboard", label: "Pune dashboard", url: "https://cluster.nstsdc.org", ...on("pune"), ...defaults, ...every("https://cluster.nstsdc.org") },
    { name: "rishihood-dashboard", label: "Rishihood dashboard", url: "https://cluster.airis.org.in", ...on("rishihood"), ...defaults, ...every("https://cluster.airis.org.in") },
  ];
}

/** `siteLabels` from the `urls` entries that have a `label`, plus any given directly. Left out when there is none. */
function labelsOf(config: { siteLabels?: Record<string, string> | undefined; urls: (string | { url: string; label?: string | undefined })[] }): { siteLabels?: Record<string, string> } {
  const labels = { ...config.siteLabels, ...Object.fromEntries(config.urls.flatMap((entry) => (typeof entry !== "string" && entry.label !== undefined ? [[entry.url, entry.label]] : []))) };
  return Object.keys(labels).length === 0 ? {} : { siteLabels: labels };
}

/** A diagnostic that names a cluster must name one that is read, or it would never be looked at. */
const configSchema = configShape.superRefine((config, context) => {
  const known = new Set(config.clusters.map((cluster) => cluster.name));
  const named: { cluster: string | undefined; path: (string | number)[] }[] = [
    ...config.diagnostics.cronJobs.map((entry, index) => ({ cluster: entry.cluster, path: ["diagnostics", "cronJobs", index, "cluster"] })),
    ...config.diagnostics.logs.selectors.map((entry, index) => ({ cluster: entry.cluster, path: ["diagnostics", "logs", "selectors", index, "cluster"] })),
  ];
  // A URL, a journey or the tracker may name a cluster that is not read: it still scopes blame (nothing to blame then).
  named.push(
    { cluster: config.diagnostics.cluster, path: ["diagnostics", "cluster"] },
    ...(config.deployTargets ?? []).map((entry, index) => ({ cluster: entry.cluster, path: ["deployTargets", index, "cluster"] })),
  );
  for (const { cluster, path } of named) {
    if (cluster !== undefined && !known.has(cluster)) {
      context.addIssue({ code: "custom", path, message: `${cluster} is not in clusters` });
    }
  }
}).transform((config) => ({
  ...config,
  deployTargets: config.deployTargets ?? defaultDeployTargets(config),
  journeys: config.journeys ?? defaultJourneys(config),
  urls: config.urls.map((entry) => (typeof entry === "string" ? entry : entry.url)),
  /** The cluster that serves a URL, for the URLs that say so. */
  urlClusters: { ...config.urlClusters, ...Object.fromEntries(config.urls.flatMap((entry) => (typeof entry !== "string" && entry.cluster !== undefined ? [[entry.url, entry.cluster]] : []))) },
  /** The namespace of the workloads that serve a URL, for the URLs that say so. */
  urlNamespaces: { ...config.urlNamespaces, ...Object.fromEntries(config.urls.flatMap((entry) => (typeof entry !== "string" && entry.namespace !== undefined ? [[entry.url, entry.namespace]] : []))) },
  ...labelsOf(config),
}));

export type Config = z.infer<typeof configSchema>;
export type ClusterConfig = Config["clusters"][number];
export type Thresholds = Config["thresholds"];
export type Diagnostics = Config["diagnostics"];
export type TrackerConfig = Config["tracker"];
export type Schedule = Config["schedule"];
export type DeployTarget = Config["deployTargets"][number];
export type JourneyConfig = Config["journeys"][number];

const parsers = new Map<string, (text: string) => unknown>([
  [".json", (text) => JSON.parse(text) as unknown],
  [".yaml", (text) => parseYaml(text) as unknown],
  [".yml", (text) => parseYaml(text) as unknown],
]);

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Validates an already parsed config. `source` names it in error messages. */
export function parseConfig(raw: unknown, source = "config"): Config {
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(`${source}: invalid config\n${z.prettifyError(result.error)}`, {
      cause: result.error,
    });
  }
  return result.data;
}

/** The places a config file may live: the working directory, the pod's mount, and `NIGHT_SHIFT_CONFIG_DIR`. */
function configRoots(): string[] {
  const extra = process.env.NIGHT_SHIFT_CONFIG_DIR;
  return [process.cwd(), "/etc/night-shift", ...(extra === undefined || extra === "" ? [] : [resolve(extra)])];
}

/** The absolute path, or a `ConfigError` when it is outside every allowed root. */
function confine(path: string): string {
  const resolved = resolve(path);
  for (const root of configRoots()) {
    const rel = relative(root, resolved);
    if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      return resolved;
    }
  }
  throw new ConfigError(`${path}: config must be inside the working directory, /etc/night-shift or NIGHT_SHIFT_CONFIG_DIR`);
}

/** Reads and validates a config file. The extension picks the format: .yaml, .yml or .json. */
export async function loadConfig(path: string): Promise<Config> {
  if (path.includes("\0")) {
    throw new ConfigError("config path contains a NUL character");
  }
  const resolved = confine(path);
  const parse = parsers.get(extname(resolved).toLowerCase());
  if (parse === undefined) {
    throw new ConfigError(`${path}: unsupported config format, use .yaml, .yml or .json`);
  }

  let text: string;
  try {
    text = await readFile(resolved, "utf8");
  } catch (cause) {
    throw new ConfigError(`${path}: cannot read config file: ${reason(cause)}`, { cause });
  }

  let raw: unknown;
  try {
    raw = parse(text);
  } catch (cause) {
    throw new ConfigError(`${path}: cannot parse config file: ${reason(cause)}`, { cause });
  }

  return parseConfig(raw, path);
}

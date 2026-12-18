import { readFile } from "node:fs/promises";
import { extname } from "node:path";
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
const RESERVED_SCOPES = new Set(["sites", "repo", "tracker"]);

const clusterSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z0-9-]+$/, "use lowercase letters, digits and dashes")
    .refine((name) => !RESERVED_SCOPES.has(name), { error: "sites, repo and tracker are taken by the other checks" }),
  /** Path to a read-only kubeconfig (`view` ClusterRole). The file itself is never in the repo. */
  kubeconfig: z.string().min(1, "kubeconfig path must not be empty"),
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
});

/** The tracker whose leaderboard cache is watched. Night Shift only ever reads it. */
const trackerSchema = z.strictObject({
  /** Where the tracker is served, without a path: its API is under `/api` there. */
  url: z
    .url({ protocol: /^https?$/, error: "expected an http(s) URL" })
    .refine((url) => /^https?:\/\/[^/?#]+\/?$/.test(url), { error: "expected an origin without a path, such as https://os.nstsdc.org" })
    .default("https://os.nstsdc.org"),
  /** The leaderboard periods whose cache is checked, as the tracker names them. */
  periods: z
    .array(z.string().regex(/^[\w-]+$/, "use letters, digits, dashes and underscores"))
    .min(1, "list at least one period")
    .refine((periods) => !hasDuplicates(periods), { error: "periods must be unique" })
    .default(["all", "week", "month"]),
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

const configSchema = z.strictObject({
  clusters: z
    .array(clusterSchema)
    .min(1, "list at least one cluster")
    .refine((clusters) => !hasDuplicates(clusters.map((cluster) => cluster.name)), {
      error: "cluster names must be unique",
    }),
  urls: z
    .array(z.url({ protocol: /^https?$/, error: "expected an http(s) URL" }))
    .min(1, "list at least one URL")
    .refine((urls) => !hasDuplicates(urls), { error: "URLs must be unique" }),
  /** The tracker repo to watch, as `owner/name`. */
  repo: z.string().regex(REPO, "expected owner/name"),
  /**
   * Where the Clerk files its `night-shift` issues, as `owner/name`. This is Night Shift's own
   * repo, not the tracker: filing there waits for a maintainer's OK (docs/PLAN.md, hard limit 2).
   */
  issuesRepo: z.string().regex(REPO, "expected owner/name").default("saiudayagiri/nst-night-shift"),
  tracker: trackerSchema.prefault({}),
  schedule: scheduleSchema.prefault({}),
  thresholds: thresholdsSchema.prefault({}),
});

export type Config = z.infer<typeof configSchema>;
export type ClusterConfig = Config["clusters"][number];
export type Thresholds = Config["thresholds"];
export type TrackerConfig = Config["tracker"];
export type Schedule = Config["schedule"];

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

/** Reads and validates a config file. The extension picks the format: .yaml, .yml or .json. */
export async function loadConfig(path: string): Promise<Config> {
  const parse = parsers.get(extname(path).toLowerCase());
  if (parse === undefined) {
    throw new ConfigError(`${path}: unsupported config format, use .yaml, .yml or .json`);
  }

  let text: string;
  try {
    text = await readFile(path, "utf8");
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

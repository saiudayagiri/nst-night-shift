import { DEPLOYS_SCOPE } from "../checks/deploys.ts";
import { REPO_SCOPE } from "../checks/repo.ts";
import { SITES_SCOPE } from "../checks/sites.ts";
import { SONAR_SCOPE } from "../checks/sonar.ts";
import { TRACKER_SCOPE } from "../checks/tracker.ts";
import type { DeployRef } from "../deploy-state.ts";
import type { PodPressure } from "../checks/pod-pressure.ts";
import type { Finding } from "../findings.ts";
import { subjectHost, subjectNamespace } from "../runbook-place.ts";

/**
 * The Diagnostician: plain code, no model. It links the findings of one tick into cause chains and
 * gives each finding the fingerprint of its root (`rootCause`) and one line of `why`.
 *
 * Order of blame, from the most basic cause to the most visible effect:
 * cluster-unreachable > tunnel-down > node-not-ready > deployment-degraded / pod-crashloop /
 * oom-killed / image-pull > github-rate-limited / store-write-failing >
 * refresh-trigger-failing / refresh-cycle-stopped > tracker-stale / site errors.
 *
 * A deploy that rolled out badly (deploy-not-rolled-out, deploy-stuck, deploy-regressed) ranks with
 * the app side. A site or tracker failure that starts within 45 minutes of a deploy to the same
 * cluster or host is put down to that deploy: to its finding when it has one, else the line says so.
 */

const RANK = new Map<string, number>([
  ["cluster-unreachable", 1],
  ["tunnel-down", 2],
  ["node-not-ready", 3],
  ["node-long-down", 3],
  ["node-pressure", 3],
  ["volume-mount-failed", 3.5],
  // Just below the pod findings of the same workload: it is their visible effect.
  ["deployment-degraded", 4.5],
  ["pod-pending", 4],
  ["pod-evicted", 4],
  ["pod-crashloop", 4],
  ["oom-killed", 4],
  ["image-pull", 4],
  ["deploy-build-failing", 4],
  ["deploy-not-rolled-out", 4],
  ["deploy-stuck", 4],
  ["deploy-regressed", 4],
  ["github-rate-limited", 5],
  ["store-write-failing", 5],
  ["refresh-trigger-failing", 6],
  ["refresh-cycle-stopped", 6],
  ["tracker-stale", 7],
  ["tracker-down", 7],
  ["tracker-count-drop", 7],
  ["site-down", 7],
  ["site-error", 7],
  ["no-backend", 7],
  ["slow", 7],
  ["site-flapping", 7],
  ["slow-request", 7],
  // Only a possible cause of slow-request: it has no causes of its own here.
  ["pod-restarts", 4],
]);

const DEPLOY_ROLLOUT = ["deploy-not-rolled-out", "deploy-stuck", "deploy-regressed"];
const APP_SIDE = ["deployment-degraded", "pod-crashloop", "oom-killed", ...DEPLOY_ROLLOUT];
/** Findings about the pods of one workload: a degraded Deployment of the same workload is their effect. */
const POD_LEVEL = ["pod-crashloop", "oom-killed", "image-pull", "pod-pending", "pod-evicted"];
/**
 * A node that is not Ready never explains a site, a journey or a deploy: nothing links them to that
 * node. It explains a pod finding only when that pod runs on it (see `nodeExplains`).
 */
const SITE_CAUSES = ["cluster-unreachable", "tunnel-down", ...APP_SIDE, "image-pull"];
const NODE_KINDS: readonly string[] = ["node-not-ready", "node-long-down", "node-pressure"];

/** For each kind: the kinds that may be its cause. An effect is only ever blamed on a lower rank. */
const CAUSES = new Map<string, readonly string[]>([
  ["tunnel-down", ["cluster-unreachable"]],
  ["node-not-ready", ["cluster-unreachable"]],
  ["node-long-down", ["cluster-unreachable"]],
  ["node-pressure", ["cluster-unreachable"]],
  ["pod-evicted", ["cluster-unreachable", "node-pressure"]],
  ["volume-mount-failed", ["cluster-unreachable"]],
  ["deployment-degraded", ["cluster-unreachable", "volume-mount-failed", ...POD_LEVEL]],
  ["pod-pending", ["cluster-unreachable", ...NODE_KINDS, "volume-mount-failed"]],
  ["pod-crashloop", ["cluster-unreachable", ...NODE_KINDS, "volume-mount-failed"]],
  ["oom-killed", ["cluster-unreachable", ...NODE_KINDS]],
  ["image-pull", ["cluster-unreachable", ...NODE_KINDS]],
  ["deploy-build-failing", []],
  ["deploy-not-rolled-out", ["cluster-unreachable"]],
  ["deploy-stuck", ["cluster-unreachable"]],
  ["deploy-regressed", ["cluster-unreachable"]],
  ["github-rate-limited", []],
  ["store-write-failing", ["cluster-unreachable", "node-not-ready", ...APP_SIDE]],
  // refresh-trigger-failing is refined by its own cause below.
  ["refresh-trigger-failing", ["cluster-unreachable", "tunnel-down", "node-not-ready", ...APP_SIDE]],
  ["refresh-cycle-stopped", ["cluster-unreachable", "node-not-ready"]],
  [
    "tracker-stale",
    [
      "cluster-unreachable",
      "tunnel-down",
      "node-not-ready",
      ...APP_SIDE,
      "github-rate-limited",
      "store-write-failing",
      "refresh-trigger-failing",
      "refresh-cycle-stopped",
    ],
  ],
  ["tracker-down", SITE_CAUSES],
  ["tracker-count-drop", [...SITE_CAUSES, "store-write-failing"]],
  ["site-down", SITE_CAUSES],
  ["site-error", SITE_CAUSES],
  ["no-backend", SITE_CAUSES],
  ["slow", SITE_CAUSES],
  ["site-flapping", SITE_CAUSES],
  ["slow-request", [...SITE_CAUSES, "pod-restarts", "github-rate-limited", "store-write-failing"]],
]);

/** Kinds that are a fact about one cluster: they are only blamed for what runs in that cluster. */
const CLUSTER_ROOTS: ReadonlySet<string> = new Set([
  "cluster-unreachable",
  "tunnel-down",
  "node-not-ready",
  "node-long-down",
  "node-pressure",
  "pod-evicted",
  "volume-mount-failed",
  "deployment-degraded",
  "oom-killed",
  "pod-crashloop",
  "image-pull",
  "pod-pending",
  "pod-restarts",
  ...DEPLOY_ROLLOUT,
]);

/** Which cluster a finding belongs to, when it is known. */
export type ClusterLocator = ((finding: Finding) => string | undefined) & {
  /** The namespace config gives a site finding's URL or host, when it does. */
  readonly namespaceOf?: (finding: Finding) => string | undefined;
};

/** Kinds about one namespaced workload. */
const WORKLOAD_KINDS: ReadonlySet<string> = new Set([...POD_LEVEL, "deployment-degraded", "pod-restarts"]);
/** Kinds about a URL or host. */
const SITE_KINDS: ReadonlySet<string> = new Set(["tracker-down", "tracker-count-drop", "site-down", "site-error", "no-backend", "slow", "site-flapping", "slow-request"]);

const GLOBAL_SCOPES: ReadonlySet<string> = new Set([SITES_SCOPE, TRACKER_SCOPE, REPO_SCOPE, DEPLOYS_SCOPE, SONAR_SCOPE]);

/** Each kind in plain words, as the subject of a sentence. */
const PHRASE = new Map<string, string>([
  ["cluster-unreachable", "the cluster's Kubernetes API does not answer"],
  ["cluster-read-failed", "part of the cluster could not be read"],
  ["tunnel-down", "the Cloudflare tunnel is down"],
  ["node-not-ready", "a node is not Ready"],
  ["node-long-down", "a node has been down for more than a week"],
  ["node-pressure", "a node is under disk, memory or PID pressure and is evicting pods"],
  ["pod-evicted", "a pod was evicted from a node under pressure"],
  ["volume-mount-failed", "pods on a node cannot mount their volumes"],
  ["deployment-degraded", "a Deployment has too few pods available"],
  ["pod-crashloop", "a container keeps crashing"],
  ["pod-pending", "a pod stays Pending"],
  ["oom-killed", "a container ran out of memory"],
  ["image-pull", "a pod cannot pull its image"],
  ["deploy-build-failing", "the build of the latest merge failed, so nothing new was rolled out"],
  ["deploy-not-rolled-out", "the latest deploy was never rolled out to the cluster"],
  ["deploy-stuck", "the rollout of the latest deploy is stuck"],
  ["deploy-regressed", "the latest deploy broke the new pods or the site"],
  ["github-rate-limited", "GitHub is turning the tracker's requests down"],
  ["store-write-failing", "the tracker cannot write to its store"],
  ["refresh-trigger-failing", "the refresh workflow fails"],
  ["refresh-cycle-stopped", "the refresh CronJob has stopped"],
  ["tracker-stale", "the tracker's cache is old"],
  ["tracker-down", "the tracker fails its health check"],
  ["tracker-count-drop", "a leaderboard shrank"],
  ["site-down", "a site does not answer"],
  ["site-error", "a site answers with errors"],
  ["no-backend", "a site has no backend"],
  ["slow", "a site is slow"],
  ["site-flapping", "a site keeps dropping for short periods"],
  ["slow-request", "a user request is slow"],
  ["pod-restarts", "a pod keeps restarting"],
  ["user-run-stopped", "user runs stopped"],
  ["user-run-waiting", "user runs are waiting"],
]);

const TUNNEL_PODS = /cloudflared|coredns/i;

/**
 * A flapping site while cloudflared or coredns restarted or went down in the same tick (same
 * cluster when it is known): the machine that runs them has lost its internet. The tick's findings
 * carry no restart times, so "at the same times" is the tick's window.
 */
function internetLoss(finding: Finding, all: readonly Finding[], clusterOf: ClusterLocator): Finding | undefined {
  if (finding.kind !== "site-flapping") {
    return undefined;
  }
  const cluster = clusterOf(finding);
  return all.find(
    (other) =>
      ["pod-restarts", "pod-crashloop", "tunnel-down"].includes(other.kind) &&
      TUNNEL_PODS.test(other.subject) &&
      (cluster === undefined || clusterOf(other) === cluster),
  );
}

function refreshCauseOf(finding: Finding): "tunnel" | "auth" | "app" | "unknown" {
  if (/tunnel down/i.test(finding.detail)) {
    return "tunnel";
  }
  if (/CRON_SECRET|auth/i.test(finding.detail)) {
    return "auth";
  }
  return /app error/i.test(finding.detail) ? "app" : "unknown";
}

function allowedCauses(effect: Finding): readonly string[] {
  const kinds = CAUSES.get(effect.kind) ?? [];
  if (effect.kind !== "refresh-trigger-failing") {
    return kinds;
  }
  switch (refreshCauseOf(effect)) {
    case "tunnel":
      return ["cluster-unreachable", "tunnel-down"];
    case "app":
      return kinds.filter((kind) => kind !== "tunnel-down");
    default:
      return [];
  }
}

function sameScope(cause: Finding, effect: Finding, clusterOf: ClusterLocator): boolean {
  if (WORKLOAD_KINDS.has(cause.kind) && SITE_KINDS.has(effect.kind)) {
    // A workload explains a site only when it runs in the namespace config gives that site.
    const site = clusterOf.namespaceOf?.(effect);
    if (site === undefined || subjectNamespace(cause.subject) !== site) {
      return false;
    }
  }
  if (CLUSTER_ROOTS.has(cause.kind)) {
    // A finding whose cluster is unknown is not blamed on any cluster.
    const where = clusterOf(cause);
    return where !== undefined && where === clusterOf(effect);
  }
  return cause.cluster === effect.cluster || GLOBAL_SCOPES.has(cause.cluster) || GLOBAL_SCOPES.has(effect.cluster);
}

/** Whether the pod finding `effect` is about a pod on the node of `node` (its `spec.nodeName`, or the scheduler's message names it). */
function nodeExplains(node: Finding, effect: Finding): boolean {
  const name = node.subject.replace(/^node\//, "").replace(/\/pressure$/, "");
  if (name === "" || name === "unknown") {
    return false;
  }
  if (effect.node === name) {
    return true;
  }
  const escaped = name.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  return new RegExp(`(^|[^\\w.-])${escaped}($|[^\\w.-])`).test(effect.detail);
}

/** The finding that explains `effect` most directly, or undefined when nothing in the tick does. */
function directCause(effect: Finding, all: readonly Finding[], clusterOf: ClusterLocator): Finding | undefined {
  const rank = RANK.get(effect.kind);
  if (rank === undefined) {
    return undefined;
  }
  const allowed = new Set(allowedCauses(effect));
  return all
    .filter(
      (cause) =>
        allowed.has(cause.kind) &&
        (RANK.get(cause.kind) ?? Infinity) < rank &&
        sameScope(cause, effect, clusterOf) &&
        // A node explains a pod finding only when the pod runs there.
        (!NODE_KINDS.includes(cause.kind) || !POD_LEVEL.includes(effect.kind) || nodeExplains(cause, effect)) &&
        // A mount failure explains the workloads of the pods that cannot mount.
        (cause.kind !== "volume-mount-failed" || cause.affects?.includes(effect.subject) === true) &&
        // A pod finding explains a degraded Deployment only when it is about the same workload.
        (!POD_LEVEL.includes(cause.kind) || effect.kind !== "deployment-degraded" || cause.subject === effect.subject),
    )
    .toSorted((a, b) => (RANK.get(a.kind) ?? 0) - (RANK.get(b.kind) ?? 0) || a.fingerprint.localeCompare(b.fingerprint))[0];
}

function rootOf(finding: Finding, all: readonly Finding[], clusterOf: ClusterLocator): Finding {
  let current = finding;
  // Ranks fall at every step, so this ends.
  for (let next = directCause(current, all, clusterOf); next !== undefined; next = directCause(current, all, clusterOf)) {
    current = next;
  }
  return current;
}

/** What the check saw, for a finding that nothing else explains: the first line of its evidence. Undefined when it has none. */
function evidenceLine(finding: Finding): string | undefined {
  const first = finding.detail.split("\n").map((line) => line.replaceAll(/\s+/g, " ").trim()).find((line) => line !== "");
  if (first === undefined) {
    return undefined;
  }
  return `No cause known beyond what the check saw: ${first.length > 200 ? `${first.slice(0, 200)}…` : first}`;
}

/** Sets `why` only when there is something to say: a cause beyond the finding itself, or what the check saw. */
function withWhy(finding: Finding, rootCause: string, why: string | undefined): Finding {
  const base: Finding = { ...finding, rootCause };
  if (why !== undefined) {
    return { ...base, why };
  }
  delete (base as { why?: string }).why;
  return base;
}

function whyLine(finding: Finding, root: Finding): string {
  const own = PHRASE.get(finding.kind) ?? `the ${finding.kind} check fired`;
  const cause = PHRASE.get(root.kind) ?? `the ${root.kind} check fired`;
  return `${cause[0]?.toUpperCase() ?? ""}${cause.slice(1)}, so ${own}.`;
}

const MINUTE_MS = 60_000;
/** A deploy is blamed for failures that start this long after its roll-out commit. */
const DEPLOY_WINDOW_MINUTES = 45;
/** Site and tracker failures that a deploy can cause. Slowness and a cache that is old are not new failures. */
const DEPLOY_EFFECTS: ReadonlySet<string> = new Set(["site-down", "site-error", "no-backend", "tracker-down", "tracker-count-drop"]);

/** The host a site or tracker finding is about (`site/<host><path>`, `tracker/<host>`). */
function hostOf(finding: Finding): string | undefined {
  return /^(?:site|tracker)\/([^/]+)/.exec(finding.subject)?.[1];
}

/** The deploy rolled out at most 45 minutes before the finding, to its cluster or host. The newest such. */
function deployBefore(finding: Finding, deploys: readonly DeployRef[], cluster: string | undefined, host: string | undefined): DeployRef | undefined {
  const seen = Date.parse(finding.firstSeen);
  return deploys
    .filter((deploy) => {
      const at = Date.parse(deploy.rolloutAt);
      const sameHost = host !== undefined && deploy.url !== undefined && URL.canParse(deploy.url) && new URL(deploy.url).host === host;
      return at <= seen && seen - at <= DEPLOY_WINDOW_MINUTES * MINUTE_MS && (sameHost || (cluster !== undefined && cluster === deploy.cluster));
    })
    .toSorted((a, b) => Date.parse(b.rolloutAt) - Date.parse(a.rolloutAt))[0];
}

function deployName(deploy: DeployRef): string {
  const pull = deploy.prNumber === undefined ? "the latest deploy" : `PR #${String(deploy.prNumber)}${deploy.prTitle === undefined ? "" : ` "${deploy.prTitle}"`}`;
  return `${pull} (tag ${deploy.tag})`;
}

/** What the Diagnostician knows about slow requests beyond the findings: the journeys, and the serving pods near their limits. */
export interface SlowContext {
  readonly journeys: readonly { readonly name: string; readonly url: string }[];
  /** Pods that are at or over 85% of a limit, with the host they serve. */
  readonly pressure: readonly PodPressure[];
  /** Why pod usage was not read (no metrics API, no right to read it), when that is so. */
  readonly usageNote?: string | undefined;
}

/**
 * `slow-request`, in this order: a deploy rolled out within 45 minutes (blame the deploy); a serving
 * pod near its CPU or memory limit; the other findings of the tick (OOM kills, restarts, a node,
 * GitHub rate limits, store writes); else unknown.
 */
function diagnoseSlow(finding: Finding, all: readonly Finding[], clusterOf: ClusterLocator, deploys: readonly DeployRef[], slow: SlowContext): Finding {
  // The subject is `host/<host>`: one finding for all the journeys on that host.
  const host = finding.subject.startsWith("host/") ? finding.subject.slice("host/".length) : undefined;
  const own = PHRASE.get(finding.kind) ?? "a user request is slow";

  const deploy = deployBefore(finding, deploys, clusterOf(finding), host);
  if (deploy !== undefined) {
    const minutes = Math.max(0, Math.floor((Date.parse(finding.firstSeen) - Date.parse(deploy.rolloutAt)) / MINUTE_MS));
    const cause = all.find((other) => other.cluster === DEPLOYS_SCOPE && other.subject === deploy.subject && DEPLOY_ROLLOUT.includes(other.kind));
    return {
      ...finding,
      rootCause: cause === undefined ? finding.fingerprint : rootOf(cause, all, clusterOf).fingerprint,
      why: `Started ${String(minutes)} min after ${deployName(deploy)} was rolled out, so ${own}, likely because of that deploy.`,
    };
  }

  const pressed = host === undefined ? undefined : slow.pressure.find((entry) => entry.serves === host);
  if (pressed !== undefined) {
    const what = pressed.resource === "cpu" ? "CPU" : "memory";
    return {
      ...finding,
      rootCause: finding.fingerprint,
      why: `Likely cause: the serving pod ${pressed.pod} (container ${pressed.container}) uses ${String(pressed.percent)}% of its ${what} limit, so ${own}.`,
    };
  }

  const root = rootOf(finding, all, clusterOf);
  if (root.fingerprint !== finding.fingerprint) {
    return { ...finding, rootCause: root.fingerprint, why: whyLine(finding, root) };
  }
  const note = slow.usageNote === undefined ? "" : ` Pod usage was not read: ${slow.usageNote}.`;
  return { ...finding, rootCause: finding.fingerprint, why: `Cause unknown, see the p95 trend of this journey.${note}` };
}

const NO_SLOW_CONTEXT: SlowContext = { journeys: [], pressure: [] };

/** Gives every finding its `rootCause` and `why`. The order and the other fields are kept. */
export function diagnose(
  findings: readonly Finding[],
  clusterOf: ClusterLocator = defaultLocator,
  deploys: readonly DeployRef[] = [],
  slow: SlowContext = NO_SLOW_CONTEXT,
): Finding[] {
  return findings.map((finding) => {
    if (finding.kind === "slow-request") {
      return diagnoseSlow(finding, findings, clusterOf, deploys, slow);
    }
    const loss = internetLoss(finding, findings, clusterOf);
    if (loss !== undefined) {
      const why = `Likely cause: the control machine is losing internet: cloudflared or coredns restarted in the same period, so ${PHRASE.get(finding.kind) ?? finding.kind}.`;
      return { ...finding, rootCause: rootOf(loss, findings, clusterOf).fingerprint, why };
    }
    const root = rootOf(finding, findings, clusterOf);
    if (root.fingerprint === finding.fingerprint && DEPLOY_EFFECTS.has(finding.kind)) {
      const deploy = deployBefore(finding, deploys, clusterOf(finding), hostOf(finding));
      if (deploy !== undefined) {
        const minutes = Math.max(0, Math.floor((Date.parse(finding.firstSeen) - Date.parse(deploy.rolloutAt)) / MINUTE_MS));
        const cause = findings.find((other) => other.cluster === DEPLOYS_SCOPE && other.subject === deploy.subject && DEPLOY_ROLLOUT.includes(other.kind));
        const own = PHRASE.get(finding.kind) ?? `the ${finding.kind} check fired`;
        const why = `Started ${String(minutes)} min after ${deployName(deploy)} was rolled out, so ${own}, likely because of that deploy.`;
        return {
          ...finding,
          rootCause: cause === undefined ? finding.fingerprint : rootOf(cause, findings, clusterOf).fingerprint,
          why,
        };
      }
    }
    return root.fingerprint === finding.fingerprint ? withWhy(finding, root.fingerprint, evidenceLine(finding)) : { ...finding, rootCause: root.fingerprint, why: whyLine(finding, root) };
  });
}

/** Without a config, only a finding that names a cluster itself has one. */
function defaultLocator(finding: Finding): string | undefined {
  return GLOBAL_SCOPES.has(finding.cluster) ? undefined : finding.cluster;
}

/** The facts of the config that say where a site, the tracker and the refresh run. */
export interface Placement {
  readonly urls: readonly string[];
  readonly urlClusters: Readonly<Record<string, string>>;
  /** The namespace of the workloads that serve a URL, when config says. */
  readonly urlNamespaces?: Readonly<Record<string, string>> | undefined;
  readonly tracker: { readonly cluster?: string | undefined };
  readonly diagnostics: { readonly cluster?: string | undefined };
  /** The deploy targets: a deploy finding's subject starts with `deploy/<repo>/`. */
  readonly deployTargets?: readonly { readonly repo: string; readonly cluster: string }[];
  /** The journeys: a `slow-request` finding's subject is `host/<host>`, the host of its journeys' URLs. */
  readonly journeys?: readonly { readonly name: string; readonly url?: string | undefined; readonly cluster?: string | undefined }[];
}

/** Finds a finding's cluster: its own scope, else the config's cluster for its site, the tracker or the refresh. */
export function locatorFromConfig(config: Placement): ClusterLocator {
  const byHost = new Map<string, string>();
  for (const url of config.urls) {
    const cluster = config.urlClusters[url];
    if (cluster !== undefined && URL.canParse(url)) {
      byHost.set(new URL(url).host, cluster);
    }
  }
  const namespaceByHost = new Map<string, string>();
  for (const url of config.urls) {
    const namespace = config.urlNamespaces?.[url];
    if (namespace !== undefined && URL.canParse(url)) {
      namespaceByHost.set(new URL(url).host, namespace);
    }
  }
  const locate: ClusterLocator = (finding) => {
    switch (finding.cluster) {
      case SITES_SCOPE: {
        if (finding.subject.startsWith("host/")) {
          const host = finding.subject.slice("host/".length);
          return config.journeys?.find((journey) => journey.url !== undefined && URL.canParse(journey.url) && new URL(journey.url).host === host)?.cluster;
        }
        // Subjects are `site/<host><path>` and `tls/<host>`.
        const host = /^(?:site|tls)\/([^/]+)/.exec(finding.subject)?.[1];
        return host === undefined ? undefined : byHost.get(host);
      }
      case TRACKER_SCOPE:
        return config.tracker.cluster;
      case REPO_SCOPE:
        return config.diagnostics.cluster ?? config.tracker.cluster;
      case DEPLOYS_SCOPE:
        return config.deployTargets?.find((target) => finding.subject.startsWith(`deploy/${target.repo}/`))?.cluster;
      default:
        return finding.cluster;
    }
  };
  return Object.assign(locate, {
    namespaceOf: (finding: Finding) => {
      const host = subjectHost(finding.subject);
      return host === undefined ? undefined : namespaceByHost.get(host);
    },
  });
}

import { REPO_SCOPE } from "../checks/repo.ts";
import { SITES_SCOPE } from "../checks/sites.ts";
import { TRACKER_SCOPE } from "../checks/tracker.ts";
import type { Finding } from "../findings.ts";

/**
 * The Diagnostician: plain code, no model. It links the findings of one tick into cause chains and
 * gives each finding the fingerprint of its root (`rootCause`) and one line of `why`.
 *
 * Order of blame, from the most basic cause to the most visible effect:
 * cluster-unreachable > tunnel-down > node-not-ready > deployment-degraded / pod-crashloop /
 * oom-killed / image-pull > github-rate-limited / store-write-failing >
 * refresh-trigger-failing / refresh-cycle-stopped > tracker-stale / site errors.
 */

const RANK = new Map<string, number>([
  ["cluster-unreachable", 1],
  ["tunnel-down", 2],
  ["node-not-ready", 3],
  ["deployment-degraded", 4],
  ["pod-crashloop", 4],
  ["oom-killed", 4],
  ["image-pull", 4],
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
]);

const APP_SIDE = ["deployment-degraded", "pod-crashloop", "oom-killed"];
const SITE_CAUSES = ["cluster-unreachable", "tunnel-down", "node-not-ready", ...APP_SIDE, "image-pull"];

/** For each kind: the kinds that may be its cause. An effect is only ever blamed on a lower rank. */
const CAUSES = new Map<string, readonly string[]>([
  ["tunnel-down", ["cluster-unreachable"]],
  ["node-not-ready", ["cluster-unreachable"]],
  ["deployment-degraded", ["cluster-unreachable", "node-not-ready"]],
  ["pod-crashloop", ["cluster-unreachable", "node-not-ready"]],
  ["oom-killed", ["cluster-unreachable", "node-not-ready"]],
  ["image-pull", ["cluster-unreachable", "node-not-ready"]],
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
]);

/** Kinds that are a fact about one cluster: they are only blamed for what runs in that cluster. */
const CLUSTER_ROOTS: ReadonlySet<string> = new Set([
  "cluster-unreachable",
  "tunnel-down",
  "node-not-ready",
  "deployment-degraded",
  "oom-killed",
  "pod-crashloop",
  "image-pull",
]);

/** Which cluster a finding belongs to, when it is known. */
export type ClusterLocator = (finding: Finding) => string | undefined;

const GLOBAL_SCOPES: ReadonlySet<string> = new Set([SITES_SCOPE, TRACKER_SCOPE, REPO_SCOPE]);

/** Each kind in plain words, as the subject of a sentence. */
const PHRASE = new Map<string, string>([
  ["cluster-unreachable", "the cluster's Kubernetes API does not answer"],
  ["cluster-read-failed", "part of the cluster could not be read"],
  ["tunnel-down", "the Cloudflare tunnel is down"],
  ["node-not-ready", "a node is not Ready"],
  ["deployment-degraded", "a Deployment has too few pods available"],
  ["pod-crashloop", "a container keeps crashing"],
  ["oom-killed", "a container ran out of memory"],
  ["image-pull", "a pod cannot pull its image"],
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
]);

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
  if (CLUSTER_ROOTS.has(cause.kind)) {
    // A finding whose cluster is unknown is not blamed on any cluster.
    const where = clusterOf(cause);
    return where !== undefined && where === clusterOf(effect);
  }
  return cause.cluster === effect.cluster || GLOBAL_SCOPES.has(cause.cluster) || GLOBAL_SCOPES.has(effect.cluster);
}

/** The finding that explains `effect` most directly, or undefined when nothing in the tick does. */
function directCause(effect: Finding, all: readonly Finding[], clusterOf: ClusterLocator): Finding | undefined {
  const rank = RANK.get(effect.kind);
  if (rank === undefined) {
    return undefined;
  }
  const allowed = new Set(allowedCauses(effect));
  return all
    .filter((cause) => allowed.has(cause.kind) && (RANK.get(cause.kind) ?? Infinity) < rank && sameScope(cause, effect, clusterOf))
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

function whyLine(finding: Finding, root: Finding): string {
  const own = PHRASE.get(finding.kind) ?? `the ${finding.kind} check fired`;
  if (root.fingerprint === finding.fingerprint) {
    return `Root cause: ${own}. No other finding of this tick explains it.`;
  }
  const cause = PHRASE.get(root.kind) ?? `the ${root.kind} check fired`;
  return `${cause[0]?.toUpperCase() ?? ""}${cause.slice(1)}, so ${own}.`;
}

/** Gives every finding its `rootCause` and `why`. The order and the other fields are kept. */
export function diagnose(findings: readonly Finding[], clusterOf: ClusterLocator = defaultLocator): Finding[] {
  return findings.map((finding) => {
    const root = rootOf(finding, findings, clusterOf);
    return { ...finding, rootCause: root.fingerprint, why: whyLine(finding, root) };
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
  readonly tracker: { readonly cluster?: string | undefined };
  readonly diagnostics: { readonly cluster?: string | undefined };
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
  return (finding) => {
    switch (finding.cluster) {
      case SITES_SCOPE: {
        // Subjects are `site/<host><path>` and `tls/<host>`.
        const host = /^(?:site|tls)\/([^/]+)/.exec(finding.subject)?.[1];
        return host === undefined ? undefined : byHost.get(host);
      }
      case TRACKER_SCOPE:
        return config.tracker.cluster;
      case REPO_SCOPE:
        return config.diagnostics.cluster ?? config.tracker.cluster;
      default:
        return finding.cluster;
    }
  };
}

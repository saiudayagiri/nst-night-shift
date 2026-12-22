import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { DEPLOYS_SCOPE } from "../checks/deploys.ts";
import { REPO_SCOPE } from "../checks/repo.ts";
import { SITES_SCOPE, siteSubject } from "../checks/sites.ts";
import { TRACKER_ROUTES, TRACKER_SCOPE } from "../checks/tracker.ts";
import { PR_REVIEW_DIGEST } from "./triage.ts";
import { groupedNodeCount, isGroupRoot } from "./grouping.ts";
import { SEVERITIES, usefulWhy, type Finding, type Severity } from "../findings.ts";
import {
  countsOnly,
  DEFAULT_PERSONAL_NAMESPACE_PATTERNS,
  DEFAULT_PERSONAL_WORKLOAD_NAMESPACES,
  quoteIssueTitle,
  scrubbedIssues,
  scrubContextOf,
  withRememberedNames,
  type PersonalScope,
  type ScrubContext,
} from "../scrub.ts";
import { safePath } from "../paths.ts";
import { subjectNamespace, withNamespace, type Place } from "../runbook-place.ts";
import { createRunLog, defaultDataDir, type RunLog } from "../log.ts";
import {
  GitHubError,
  GitHubRateLimitError,
  type GitHubIssues,
  type Issue,
  type IssuePatch,
  type LabelSpec,
} from "../tools/github.ts";

/**
 * The Clerk. Once per tick it makes the open `night-shift` issues match the verified Findings:
 * one issue per fingerprint, opened when the problem is new, rewritten when it changes, closed
 * when it has been absent for three ticks. Plain code, no model.
 *
 * GitHub is the record. Each tick starts by listing the open issues, and everything the Clerk
 * needs to know about an issue is in two hidden lines at the end of its body: the fingerprint
 * and a small state object. So a tick that runs twice, a process killed between two writes and
 * a lost state file all end the same way: the second look finds the work done and writes nothing.
 * The local state file adds what GitHub cannot hold: how many ticks a problem has been absent,
 * how many writes this tick has used, and the keys of the writes already made.
 */

export const NIGHT_SHIFT_LABEL = "night-shift";
/** The hard ceiling on GitHub writes in one tick, re-runs of that tick included. */
export const MAX_WRITES_PER_TICK = 20;
export const CLOSE_AFTER_ABSENT_TICKS = 3;
/** A warning must be present in this many ticks in a row before it becomes an issue. */
export const OPEN_AFTER_PRESENT_TICKS = 2;
/** A new severity must have held this many ticks in a row before the issue gets a comment about it. */
export const COMMENT_AFTER_SEVERITY_TICKS = 2;
/** An open issue with this label is acknowledged: the Clerk leaves it alone unless its severity gets worse. */
export const ACK_LABEL = "night-shift:ack";
/** The comment on an issue closed by the one-time migration. */
export const MIGRATION_COMMENT = "Superseded by grouped/quieter rules (Night Shift v2)";

/** Problems that are filed at once, without waiting for a second tick. */
export const IMMEDIATE_KINDS: ReadonlySet<string> = new Set([
  "site-down",
  "tunnel-down",
  "tracker-down",
  "no-backend",
  "cluster-unreachable",
]);

/**
 * Filed on the first tick: every critical finding, and the outages named above and every `deploy-*`
 * problem whatever their severity. Only a warning of another kind waits for a second tick.
 */
export function isImmediate(finding: Pick<Finding, "kind" | "severity">): boolean {
  return finding.severity === "critical" || IMMEDIATE_KINDS.has(finding.kind) || finding.kind.startsWith("deploy-");
}

/** The one issue the Clerk keeps up to date at the end of every tick, and never closes. The watchdog workflow reads it. */
export const HEARTBEAT_TITLE = "Night Shift heartbeat";
/** `<!-- night-shift:heartbeat {"ts":"<ISO time the tick finished>"} -->` */
export const HEARTBEAT_MARKER = /<!-- night-shift:heartbeat (\{[^}]*\}) -->/;

const SEVERITY_LABEL_PREFIX = "severity:";
/** The label every issue of Night Shift carries, the Reporter's "Morning report" issue included. */
export const NIGHT_SHIFT_LABEL_SPEC: LabelSpec = {
  name: NIGHT_SHIFT_LABEL,
  color: "1d76db",
  description: "Filed by Night Shift: one issue per problem",
};
const LABELS = new Map<string, LabelSpec>(
  [
    NIGHT_SHIFT_LABEL_SPEC,
    { name: `${SEVERITY_LABEL_PREFIX}critical`, color: "b60205", description: "Night Shift: something is down" },
    { name: `${SEVERITY_LABEL_PREFIX}warning`, color: "fbca04", description: "Night Shift: will become a problem" },
    { name: `${SEVERITY_LABEL_PREFIX}info`, color: "c5def5", description: "Night Shift: worth knowing" },
  ].map((label) => [label.name, label]),
);

/** A cluster that could not be read tells nothing about its other problems: they are unknown, not gone. */
export const BLIND_KINDS: ReadonlySet<string> = new Set(["cluster-unreachable", "cluster-read-failed"]);

const TICK_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const FINGERPRINT = /^[0-9a-f]{16}$/;
const LEDGER_KEEP_MS = 48 * 3_600_000;
const IST_OFFSET_MS = 330 * 60_000;
const MAX_DETAIL_CHARS = 1500;
/** A digest lists up to ten pull requests, one on each line. */
const MAX_DIGEST_CHARS = 4000;
const MAX_TITLE_CHARS = 200;
const SEVERITY_ORDER: Readonly<Record<Severity, number>> = { critical: 0, warning: 1, info: 2 };

// --- what goes in and comes out ---

export interface ClerkTick {
  /**
   * Names the tick across restarts, for example its start time. A re-run after a crash must pass
   * the same id: it is part of every idempotency key and the write budget is counted against it.
   * Letters, digits, dot, dash, underscore and colon.
   */
  readonly id: string;
  /** The time of the tick, not the wall clock: a re-run passes the same time. */
  readonly now: Date;
  /** The verified Findings of this tick. All of them: a fingerprint that is missing counts as absent. */
  readonly findings: readonly Finding[];
  /**
   * Scopes (`Finding.cluster` values) whose check did not run or did not finish this tick. Their
   * open issues are left alone: not counted as absent, not closed. A scope with a
   * `cluster-unreachable` or `cluster-read-failed` Finding is treated this way without being listed.
   */
  readonly uncheckedScopes?: readonly string[];
}

export type ClerkLog = Pick<RunLog, "info" | "warn" | "error">;

export interface ClerkDeps {
  /** Undefined (no `GITHUB_TOKEN`) means a dry run: nothing is read or written, the plan is logged. */
  readonly github?: GitHubIssues | undefined;
  /** For the dry-run log line only. A live run takes the repository from `github`. */
  readonly repo?: string;
  /** Default: `fileClerkStore()`, under `$DATA_DIR`. */
  readonly store?: ClerkStore;
  /** Default: the run log. */
  readonly log?: ClerkLog;
  /** The configured site URLs, so a site issue shows the exact URL (a subject has no scheme). */
  readonly urls?: readonly string[];
  /** How to get a shell with kubectl, by cluster name (config `access`). */
  readonly access?: Readonly<Record<string, string>> | undefined;
  /** The cluster and namespace a finding's commands use. Default: the finding's own namespace, else the runbooks' for the tracker only. */
  readonly place?: ((finding: Finding) => Place) | undefined;
  /** Default and ceiling: 20. */
  readonly maxWritesPerTick?: number;
  /** Default: 3. */
  readonly closeAfterAbsentTicks?: number;
  /** Ticks in a row a warning must be seen before it is filed. Default: 2. */
  readonly openAfterPresentTicks?: number;
  /** Ticks in a row a new severity must hold before the issue gets a comment. Default: 2. */
  readonly commentAfterSeverityTicks?: number;
  /**
   * The scopes this deployment checks (cluster names and the check scopes it runs). An open issue
   * whose marker has another scope belongs to another copy of Night Shift and is left alone.
   * Undefined: every scope is ours.
   */
  readonly scopes?: readonly string[] | undefined;
  /** What is personal (config `personalNamespacePatterns`, `userNamespaces`). Default: `s-*`, `proj-*`. */
  readonly personal?: PersonalScope | undefined;
  /** What the heartbeat issue shows besides the tick. */
  readonly heartbeat?: HeartbeatInfo | undefined;
  /** The wall clock at the end of the tick (for the heartbeat). Default: `new Date()`. */
  readonly clock?: (() => Date) | undefined;
  /** Where the personal names of earlier ticks are kept (`scrub/personal-names.json`). Undefined: not kept. */
  readonly dataDir?: string | undefined;
}

/** What the heartbeat issue says about this deployment. */
export interface HeartbeatInfo {
  /** The deployment's name, for example the cluster it runs for. */
  readonly deployment?: string | undefined;
  /** The commit it runs (env `NIGHT_SHIFT_REF`). */
  readonly ref?: string | undefined;
  /** Minutes between ticks, for "next expected". Default 30. */
  readonly tickMinutes?: number | undefined;
}

export interface IssueRef {
  readonly fingerprint: string;
  readonly number: number;
  readonly url: string;
}

/** Plain JSON, with no token and no issue text, so it can be a workflow step's output. */
export interface ClerkResult {
  readonly tickId: string;
  readonly mode: "live" | "dry-run";
  /** False when the open issues could not be listed, so nothing was done. */
  readonly ok: boolean;
  readonly created: readonly IssueRef[];
  /** Issues whose text or labels were rewritten. */
  readonly updated: readonly IssueRef[];
  readonly commented: readonly IssueRef[];
  readonly closed: readonly IssueRef[];
  /** Findings whose issue needed nothing. */
  readonly unchanged: number;
  /** Pieces of work left for the next tick, after the write budget or the rate limit stopped this one. */
  readonly deferred: number;
  /** Writes this tick has used so far, earlier runs of the same tick included. */
  readonly writes: number;
  readonly stopped?: "write-budget" | "rate-limit";
  /** One line per failure, with a code and never a raw error text. */
  readonly errors: readonly string[];
  /** The open issue of every fingerprint, for the Reporter's links. Empty in a dry run. */
  readonly open: readonly IssueRef[];
}

// --- local state ---

const stateSchema = z.object({
  version: z.literal(1),
  /** The tick the write count belongs to. */
  tick: z.object({ id: z.string(), writes: z.int().nonnegative() }),
  /**
   * The open issue of each fingerprint, as of the last tick. The title, the severity and `since`
   * (the earliest time the problem was seen) are for the Reporter, which reads this file and not
   * GitHub. A state file from before they were kept has none, and neither has an issue whose
   * hidden state line was edited away (no severity).
   */
  issues: z.record(
    z.string(),
    z.object({
      number: z.int().positive(),
      url: z.string(),
      title: z.string().optional(),
      severity: z.enum(SEVERITIES).optional(),
      since: z.string().optional(),
      /** Fingerprint of the root of this problem's cause chain (the Diagnostician's). The Reporter groups by it. */
      root: z.string().optional(),
      /** The issue carries the `night-shift:ack` label and its severity is not worse than the last one announced. */
      ack: z.boolean().optional(),
    }),
  ),
  /** Warnings seen in ticks in a row that have no issue yet: the issue is opened at two. */
  pending: z.record(z.string(), z.object({ ticks: z.int().nonnegative(), lastTick: z.string() })).optional(),
  /** An open issue whose finding has had a severity other than the announced one for `ticks` ticks in a row. */
  hold: z
    .record(z.string(), z.object({ severity: z.enum(SEVERITIES), ticks: z.int().nonnegative(), lastTick: z.string() }))
    .optional(),
  /** The one-time clean-up of the issues of the old rules (Night Shift v2) is finished. */
  migrated: z.boolean().optional(),
  /** Ticks in a row a fingerprint with an open issue has been absent, and the last tick counted. */
  absent: z.record(z.string(), z.object({ ticks: z.int().nonnegative(), lastTick: z.string() })),
  /** The ledger: idempotency key of every write made, with the time of its tick. */
  applied: z.record(z.string(), z.string()),
});

export type ClerkState = z.infer<typeof stateSchema>;

/** Thrown by a store whose saved state is there but cannot be used. The Clerk then starts from GitHub alone. */
export class ClerkStateError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ClerkStateError";
  }
}

export interface ClerkStore {
  /** The saved state, or undefined when there is none yet. */
  load(): ClerkState | undefined;
  /** Must be atomic: after a kill the old state or the new one is there, never half of one. */
  save(state: ClerkState): void;
}

/** The state in `<dataDir>/clerk/state.json`, replaced in one step (write a tmp file, flush, rename). */
export function fileClerkStore(dataDir: string = defaultDataDir()): ClerkStore & { readonly file: string } {
  const file = safePath(dataDir, join("clerk", "state.json"));
  return {
    file,
    load() {
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch (cause) {
        if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
          return undefined;
        }
        throw new ClerkStateError(`${file}: cannot read the Clerk's state`, { cause });
      }
      try {
        return stateSchema.parse(JSON.parse(text));
      } catch (cause) {
        throw new ClerkStateError(`${file}: the Clerk's state is not usable`, { cause });
      }
    },
    save(state) {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(state), { flush: true });
      renameSync(tmp, file);
    },
  };
}

/** An open issue as the state file keeps it. */
function openIssue(
  issue: Pick<Issue, "number" | "url" | "title">,
  severity: Severity | undefined,
  since: string,
  root?: string,
  ack?: boolean,
): ClerkState["issues"][string] {
  return {
    number: issue.number,
    url: issue.url,
    title: issue.title,
    since,
    ...(severity === undefined ? {} : { severity }),
    ...(root === undefined ? {} : { root }),
    ...(ack === true ? { ack } : {}),
  };
}

function emptyState(tickId: string): ClerkState {
  return { version: 1, tick: { id: tickId, writes: 0 }, issues: {}, absent: {}, applied: {} };
}

// --- the hidden lines in an issue body ---

const severitySchema = z.enum(["info", "warning", "critical"]);

const noteSchema = z.object({
  /** The idempotency key of the comment that tells about the last change. */
  key: z.string(),
  /** How many comments the issue had before that comment. More than this now: it was posted. */
  after: z.int().nonnegative(),
  /** The severity before the change, when the change was one of severity. */
  was: severitySchema.optional(),
});

const markerSchema = z.object({
  v: z.literal(1),
  /** `Finding.cluster`. */
  scope: z.string(),
  /** The earliest `firstSeen` of this problem. */
  since: z.string(),
  severity: severitySchema,
  /** `detailSignature` of the detail. A change here or in the severity earns a comment. */
  sig: z.string(),
  /** A hash of the visible text. A change here means the body has to be rewritten. */
  hash: z.string(),
  note: noteSchema.optional(),
});

export type IssueNote = z.infer<typeof noteSchema>;
export type IssueMarker = z.infer<typeof markerSchema>;

const FINGERPRINT_LINE = /^<!-- fp:([0-9a-f]{16}) -->[ \t\r]*$/gm;
const STATE_LINE = /^<!-- night-shift:state (\{.*\}) -->[ \t\r]*$/gm;

/** The line the Clerk finds an issue by. */
export function fingerprintMarker(fingerprint: string): string {
  return `<!-- fp:${fingerprint} -->`;
}

function stateMarker(marker: IssueMarker): string {
  // No `>` and no `<` in the JSON, so nothing in it can end the comment.
  const json = JSON.stringify(marker).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return `<!-- night-shift:state ${json} -->`;
}

/**
 * The fingerprint an issue body is filed under and its state, or undefined when the body has no
 * fingerprint line. The last such line counts. A state line that is missing or was edited into
 * something else gives `marker: undefined`: the Clerk then rewrites the body and says nothing.
 */
export function readMarkers(body: string): { fingerprint: string; marker: IssueMarker | undefined } | undefined {
  const fingerprint = [...body.matchAll(FINGERPRINT_LINE)].at(-1)?.[1];
  if (fingerprint === undefined) {
    return undefined;
  }
  const json = [...body.matchAll(STATE_LINE)].at(-1)?.[1];
  let marker: IssueMarker | undefined;
  if (json !== undefined) {
    try {
      marker = markerSchema.parse(JSON.parse(json));
    } catch {
      marker = undefined;
    }
  }
  return { fingerprint, marker };
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/**
 * What decides whether a changed detail is worth a comment. Every word with a digit in it counts
 * as the same word: `12 restarts` and `13 restarts`, `Pending for 40 min` and `70 min`, a pod name
 * with a new hash. Details carry counts and ages that move on every tick, and a comment per tick
 * is the spam nobody reads. The issue text itself always shows the detail as it is now.
 */
export function detailSignature(detail: string): string {
  const words = detail
    .trim()
    .split(/\s+/)
    .map((word) => (/\d/.test(word) ? "#" : word));
  return shortHash(words.join(" "));
}

// --- the issue text ---

const WHAT_IS_WRONG = new Map<string, string>([
  ["node-not-ready", "A node is not Ready. Its pods may be stopped, and new pods cannot be scheduled on it."],
  ["node-long-down", "A node has been not Ready for more than 7 days. It is not coming back by itself: its pods were moved or are stuck, and it still shows up as a problem."],
  ["node-pressure", "A node reports disk, memory or PID pressure. The kubelet evicts pods from it and refuses new ones until the pressure is gone, so workloads pinned to it (local-path volumes) stay down."],
  ["pod-evicted", "A pod was evicted from a node under pressure. It clears with the node's problem."],
  ["volume-mount-failed", "Pods on one node cannot mount (or attach) their volumes, so they sit in ContainerCreating or Init and do not start. The pods are listed as affected below."],
  ["pod-crashloop", "A container keeps crashing. Kubernetes waits longer before each restart (CrashLoopBackOff)."],
  ["pod-restarts", "A pod restarts more often than it should."],
  ["pod-pending", "A pod is stuck in Pending: it was not scheduled or cannot start."],
  ["image-pull", "A pod cannot pull its container image, so it does not start."],
  ["pvc-usage", "A volume is nearly full."],
  ["cert-expiring", "A TLS certificate in the cluster is close to its expiry date, or past it."],
  ["tunnel-down", "A Cloudflare tunnel is down. The sites behind it cannot be reached from outside."],
  ["deployment-degraded", "A Deployment has fewer replicas available than it asks for."],
  ["oom-killed", "A container was killed for using more memory than its limit allows (OOMKilled, exit code 137) within the last 6 hours."],
  [
    "refresh-cycle-stopped",
    "The CronJob that refreshes the tracker's caches is suspended or has not had a successful run for too long, so the caches are going stale.",
  ],
  [
    "github-rate-limited",
    "The tracker's logs show that GitHub is turning its requests down for the rate limit, so a refresh cannot fetch new data.",
  ],
  ["store-write-failing", "The tracker's logs show writes to its store failing, so a refresh cannot save what it fetched."],
  ["cluster-unreachable", "The Kubernetes API of this cluster does not answer. Night Shift cannot see inside it."],
  ["cluster-read-failed", "Night Shift could not read part of this cluster, so its checks there are incomplete."],
  ["site-down", "The site does not answer."],
  ["site-error", "The site answers with a server error."],
  ["no-backend", "The ingress has no ready pod to send this site's requests to."],
  ["slow", "The site answers slowly."],
  ["site-flapping", "The site drops for short periods: several outages, or minutes down in all, since the last tick. The tick's own probe may have been up each time."],
  ["slow-request", "A request that visitors make takes longer than it should: the p95 is over the warning limit, or several samples are, or one timed out. Times and where they went are below."],
  ["user-run-stopped", "Runs that students started on this cluster stopped since the last tick. Only the counts per reason are shown here; each student gets the details privately."],
  ["user-run-waiting", "Runs that students started on this cluster have been Pending for over 30 minutes. Only the counts per reason are shown here; each student gets the details privately."],
  ["tls-expiring", "The site's TLS certificate is close to its expiry date, or past it."],
  ["pr-unreviewed", "A pull request on the tracker repo has waited longer than it should and nobody has reviewed it."],
  [
    PR_REVIEW_DIGEST,
    "Pull requests on the tracker repo have waited longer than they should and nobody has reviewed them. This one issue follows all of them: the list below is rewritten as pull requests are reviewed and new ones start to wait.",
  ],
  ["ci-failing", "The latest run of a workflow on the tracker repo's main branch failed."],
  [
    "deploy-build-failing",
    "The workflow that builds the tracker's image and rolls it out failed on the latest change to main, so nothing new reached the cluster and it still runs the previous version.",
  ],
  [
    "deploy-not-rolled-out",
    "A deploy was built and its new image tag was committed, but 15 minutes later the cluster's Deployment still runs the old tag. Fleet, which applies the commit to the cluster, has not rolled it out.",
  ],
  [
    "deploy-stuck",
    "A deploy's new image tag is in the cluster's Deployment, but 15 minutes later the rollout is not complete: pods are missing, cannot pull the image, or the Deployment ran out of time.",
  ],
  [
    "deploy-regressed",
    "Within 45 minutes of a deploy the new pods crash-loop or are killed for memory, or the site went bad when it was fine before the deploy.",
  ],
  [
    "refresh-trigger-failing",
    "The latest run of the GitHub Actions workflow that triggers the tracker's cache refresh failed. The cause below is read from the failed job's log.",
  ],
  [
    "refresh-schedule-gap",
    "No scheduled run of the GitHub Actions workflow that triggers the tracker's cache refresh has succeeded for a while. GitHub often runs a schedule hours late, so this alone is not a fault: the in-cluster CronJob is the trigger to rely on.",
  ],
  ["dependabot-alerts", "The tracker repo has open Dependabot alerts: it depends on a package with a known vulnerability."],
  ["tracker-down", "The tracker's server does not pass its own health check."],
  [
    "tracker-stale",
    "The tracker has not rebuilt the leaderboard cache of one period for too long, so that leaderboard shows old data. The hourly refresh should keep every period fresh.",
  ],
  [
    "sonar-gate-failed",
    "The SonarCloud quality gate of a watched project fails on its main branch. The failed conditions, with actual value and limit, are in the detail.",
  ],
  ["sonar-new-bugs", "SonarCloud lists open bugs or vulnerabilities on the main branch of a watched project. The detail shows the count and the first five."],
  ["tracker-count-drop", "The leaderboard cache of one period holds clearly fewer entries than it did one tick earlier."],
]);

const TITLES = new Map<string, string>([
  ["node-not-ready", "Node not Ready"],
  ["node-long-down", "Node down for days"],
  ["node-pressure", "Node under pressure"],
  ["pod-evicted", "Pod evicted"],
  ["volume-mount-failed", "Volumes cannot be mounted"],
  ["pod-crashloop", "Crash loop"],
  ["pod-restarts", "Too many restarts"],
  ["pod-pending", "Pod stuck in Pending"],
  ["image-pull", "Image pull fails"],
  ["pvc-usage", "Volume nearly full"],
  ["cert-expiring", "Certificate expiring"],
  ["tunnel-down", "Tunnel down"],
  ["deployment-degraded", "Deployment degraded"],
  ["oom-killed", "Container killed for memory"],
  ["refresh-cycle-stopped", "Refresh cycle stopped"],
  ["github-rate-limited", "GitHub rate limit in the logs"],
  ["store-write-failing", "Store writes failing in the logs"],
  ["cluster-unreachable", "Cluster unreachable"],
  ["cluster-read-failed", "Cluster read failed"],
  ["site-down", "Site down"],
  ["site-error", "Site error"],
  ["no-backend", "No backend"],
  ["slow", "Site slow"],
  ["site-flapping", "Site flapping"],
  ["slow-request", "Slow request"],
  ["user-run-stopped", "User runs stopped"],
  ["user-run-waiting", "User runs waiting"],
  ["tls-expiring", "TLS certificate expiring"],
  ["pr-unreviewed", "PR waiting for a review"],
  [PR_REVIEW_DIGEST, "PRs waiting for a review"],
  ["ci-failing", "CI failing"],
  ["deploy-build-failing", "Deploy build failing"],
  ["deploy-not-rolled-out", "Deploy not rolled out"],
  ["deploy-stuck", "Deploy stuck"],
  ["deploy-regressed", "Deploy regressed"],
  ["refresh-trigger-failing", "Refresh trigger failing"],
  ["refresh-schedule-gap", "Refresh schedule gap"],
  ["dependabot-alerts", "Dependabot alerts"],
  ["tracker-down", "Tracker down"],
  ["tracker-stale", "Tracker data stale"],
  ["tracker-count-drop", "Tracker count dropped"],
  ["sonar-gate-failed", "Quality gate failed"],
  ["sonar-new-bugs", "Bugs and vulnerabilities (Sonar)"],
]);

const RESOURCE_NAMES = new Map<string, string>([
  ["deployment", "Deployment"],
  ["replicaset", "ReplicaSet"],
  ["daemonset", "DaemonSet"],
  ["job", "Job"],
  ["cronjob", "CronJob"],
  ["pod", "pod"],
  ["pvc", "PersistentVolumeClaim"],
  ["certificate", "cert-manager Certificate"],
  ["tls", "TLS secret"],
]);

const WORKLOADS = new Set(["deployment", "replicaset", "daemonset", "job", "pod"]);
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EMAIL = /[\w.+-]{1,256}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,16}/g;

function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

/**
 * A check's own words, made safe to publish: one line, no e-mail address (hard limit 4), nothing
 * that could open or close an HTML comment and so pass for one of the hidden lines, and not too long.
 */
function plain(text: string): string {
  const safe = oneLine(text).replaceAll(EMAIL, "[e-mail removed]").replaceAll("<!--", "<! --").replaceAll("-->", "-- >");
  return safe.length > MAX_DETAIL_CHARS ? `${safe.slice(0, MAX_DETAIL_CHARS)}…` : safe;
}

/** A code block with a fence longer than any run of backticks inside, so the text cannot break out. */
function fenced(language: string, text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

const RUNBOOK_DIR = new URL("../runbooks/", import.meta.url);

/** Every kind of Finding a title is known for: each of them must have a runbook (`src/runbooks/<kind>.md`). */
export function knownKinds(): string[] {
  return [...TITLES.keys()];
}

/** The runbook file of a kind, whole. Undefined when there is none. */
export function runbookOf(kind: string): string | undefined {
  if (!/^[a-z0-9-]+$/.test(kind)) {
    return undefined;
  }
  try {
    return readFileSync(new URL(`${kind}.md`, RUNBOOK_DIR), "utf8").trim();
  } catch {
    return undefined;
  }
}

/** The "Check" and "Fix" sections of the runbook, as issue Markdown (headings become bold lines). */
export function runbookSteps(kind: string, access?: string, place?: Pick<Place, "namespace" | "runbookDefault">): string | undefined {
  const sections = withNamespace(runbookOf(kind) ?? "", place?.namespace, place?.runbookDefault ?? true).split(/^## /m).slice(1);
  const wanted = sections.filter((section) => /^(Check|Fix)\b/.test(section));
  if (wanted.length === 0) {
    return undefined;
  }
  return wanted
    .map((section) => {
      const [title = "", ...rest] = section.trimEnd().split("\n");
      return `**${title}**\n${rest.join("\n")}`;
    })
    .join("\n\n")
    .replaceAll("<!--", "<! --")
    .replaceAll(ACCESS_PLACEHOLDER, access === undefined ? "get a shell with kubectl on this cluster" : oneLine(access).replaceAll("`", "'"));
}

/** What the runbooks write where a person needs a shell with kubectl; each cluster's config `access` replaces it. */
const ACCESS_PLACEHOLDER = "<access for this cluster>";

function code(text: string): string {
  return `\`${oneLine(text).replaceAll("`", "'")}\``;
}

/** One shell word, on one line. Kubernetes names and hosts pass as they are; anything else is single-quoted. */
function sh(text: string): string {
  const word = oneLine(text);
  return /^[\w.,:/@%+=-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function two(value: number): string {
  return String(value).padStart(2, "0");
}

function stamp(ms: number): string {
  const date = new Date(ms);
  const day = `${String(date.getUTCDate())} ${MONTHS[date.getUTCMonth()] ?? ""} ${String(date.getUTCFullYear())}`;
  return `${day}, ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}`;
}

/** The body of the heartbeat issue: what the last tick was, and when the next one is due. */
export function heartbeatBody(tickId: string, finished: Date, status: string, info: HeartbeatInfo = {}): string {
  const next = new Date(finished.getTime() + (info.tickMinutes ?? 30) * 60_000);
  const deployment = [info.deployment, info.ref === undefined || info.ref === "" ? undefined : info.ref.slice(0, 12)].filter((part) => part !== undefined && part !== "");
  return [
    "Night Shift rewrites this issue at the end of every tick. If it goes quiet, the watchdog workflow opens \"Night Shift is silent\". Do not close it.",
    "",
    `- **Last tick:** \`${tickId}\``,
    `- **Finished:** ${when(finished.toISOString())}`,
    `- **Status:** ${status}`,
    `- **Deployment:** ${deployment.length === 0 ? "unknown" : deployment.join(" @ ")}`,
    `- **Next expected tick:** ${when(next.toISOString())}`,
    "",
    `<!-- night-shift:heartbeat ${JSON.stringify({ ts: finished.toISOString() })} -->`,
  ].join("\n");
}

/** `19 Dec 2026, 20:00 UTC (20 Dec 2026, 01:30 IST)`. The team reads IST, the logs are in UTC. */
function when(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? oneLine(iso) : `${stamp(ms)} UTC (${stamp(ms + IST_OFFSET_MS)} IST)`;
}

type Target =
  | { readonly type: "site"; readonly url: string }
  | { readonly type: "site-tls"; readonly host: string }
  | { readonly type: "node"; readonly name: string }
  | { readonly type: "node-volumes"; readonly name: string }
  | { readonly type: "cluster" }
  | { readonly type: "namespaced"; readonly resource: string; readonly namespace: string; readonly name: string }
  | { readonly type: "logs"; readonly namespace: string; readonly selector: string }
  | { readonly type: "workflow"; readonly repo: string; readonly name: string }
  | { readonly type: "pull"; readonly repo: string; readonly number: string }
  | { readonly type: "pulls"; readonly repo: string }
  | { readonly type: "ci"; readonly repo: string; readonly branch: string }
  | { readonly type: "dependabot"; readonly repo: string }
  | { readonly type: "deploy"; readonly repo: string; readonly pull: string | undefined }
  | { readonly type: "tracker"; readonly origin: string; readonly period: string | undefined }
  | { readonly type: "other" };

/** The Repo Keeper writes `pr/<owner>/<repo>/<number>`, `ci/<owner>/<repo>/<branch>`, `workflow/<owner>/<repo>/<name>` and `dependabot/<owner>/<repo>`. */
function repoTarget(head: string, rest: readonly string[]): Target {
  const [owner, name, ...tail] = rest;
  if (owner === undefined || name === undefined || !REPO_NAME.test(`${owner}/${name}`)) {
    return { type: "other" };
  }
  const repo = `${owner}/${name}`;
  const [number = ""] = tail;
  if (head === "pr" && tail.length === 1 && /^\d+$/.test(number)) {
    return { type: "pull", repo, number };
  }
  if (head === "ci" && tail.length > 0) {
    return { type: "ci", repo, branch: tail.join("/") };
  }
  if (head === "workflow" && tail.length > 0) {
    return { type: "workflow", repo, name: tail.join("/") };
  }
  return head === "dependabot" && tail.length === 0 ? { type: "dependabot", repo } : { type: "other" };
}

/**
 * The Data Checker writes `tracker/<host>` and `tracker/<host>/<period>`. A subject has no scheme:
 * it is taken from the configured site URL on that host, and is https when there is none.
 */
function trackerTarget(head: string, rest: readonly string[], urls: readonly string[]): Target {
  const [host, period, ...more] = rest;
  if (head !== "tracker" || host === undefined || host === "" || more.length > 0) {
    return { type: "other" };
  }
  const site = urls.find((candidate) => URL.canParse(candidate) && new URL(candidate).host === host);
  return { type: "tracker", origin: site === undefined ? `https://${host}` : new URL(site).origin, period };
}

/** What a subject points at. The checks write `node/<name>`, `<resource>/<namespace>/<name>`, `site/<host><path>`, `tls/<host>`. */
function targetOf(finding: Finding, urls: readonly string[]): Target {
  const [head = "", ...rest] = finding.subject.split("/");
  const [first, second] = rest;
  if (finding.cluster === REPO_SCOPE) {
    // A digest is filed under the repo itself, `<owner>/<repo>`.
    return finding.kind === PR_REVIEW_DIGEST && REPO_NAME.test(finding.subject)
      ? { type: "pulls", repo: finding.subject }
      : repoTarget(head, rest);
  }
  if (finding.cluster === DEPLOYS_SCOPE) {
    // `deploy/<owner>/<repo>/<pull request number>`, `.../run-<id>` or `.../build`.
    const [owner, name, ref, ...extra] = rest;
    if (head !== "deploy" || owner === undefined || name === undefined || extra.length > 0 || !REPO_NAME.test(`${owner}/${name}`)) {
      return { type: "other" };
    }
    return { type: "deploy", repo: `${owner}/${name}`, pull: ref !== undefined && /^\d+$/.test(ref) ? ref : undefined };
  }
  if (finding.cluster === TRACKER_SCOPE) {
    return trackerTarget(head, rest, urls);
  }
  if (finding.cluster === SITES_SCOPE) {
    if (head === "site" && first !== undefined) {
      const url = urls.find((candidate) => siteSubject(candidate) === finding.subject);
      return { type: "site", url: url ?? `https://${rest.join("/")}` };
    }
    return head === "tls" && first !== undefined && rest.length === 1
      ? { type: "site-tls", host: first }
      : { type: "other" };
  }
  if (head === "node" && first !== undefined && rest.length === 1) {
    return { type: "node", name: first };
  }
  if (head === "node" && first !== undefined && second === "volumes" && rest.length <= 3) {
    // `node/<name>/volumes`, and `node/<name>/volumes/<driver>` for a second driver on the node.
    return { type: "node-volumes", name: first };
  }
  if (head === "cluster") {
    return { type: "cluster" };
  }
  if (head === "logs") {
    // The Cluster Scout writes `logs/<namespace>/<label selector>`, and a selector may hold a slash.
    const selector = rest.slice(1).join("/");
    return first !== undefined && first !== "" && selector !== "" ? { type: "logs", namespace: first, selector } : { type: "other" };
  }
  return first !== undefined && second !== undefined && rest.length === 2
    ? { type: "namespaced", resource: head, namespace: first, name: second }
    : { type: "other" };
}

function whereOf(finding: Finding, target: Target, issuesRepo?: string): string {
  const cluster = `the ${code(finding.cluster)} cluster`;
  switch (target.type) {
    case "site":
      return code(target.url);
    case "site-tls":
      return `the certificate that ${code(target.host)} presents to visitors`;
    case "node":
      return `node ${code(target.name)} in ${cluster}`;
    case "node-volumes":
      return `the volumes of the pods on node ${code(target.name)} in ${cluster}`;
    case "cluster":
      return cluster;
    case "namespaced": {
      const resource = RESOURCE_NAMES.get(target.resource) ?? target.resource;
      return `${resource} ${code(target.name)} in namespace ${code(target.namespace)}, ${cluster}`;
    }
    case "logs":
      return `the logs of the pods ${code(target.selector)} in namespace ${code(target.namespace)}, ${cluster}`;
    case "workflow":
      return `workflow ${code(target.name)} of ${code(target.repo)}`;
    case "pull":
      return `pull request ${code(`#${target.number}`)} of ${code(target.repo)}`;
    case "pulls":
      return `the open pull requests of ${code(target.repo)}`;
    case "ci":
      return `branch ${code(target.branch)} of ${code(target.repo)}`;
    case "dependabot":
      return `the Dependabot alerts of ${code(target.repo)}`;
    case "deploy":
      // `#12` links only when the issues go to the same repo. In another repo it would name that repo's own issue 12, so it stays in code.
      if (target.pull === undefined) {
        return `the deploys of ${code(target.repo)} (workflow runs on main)`;
      }
      return target.repo === issuesRepo
        ? `the deploy of pull request #${target.pull}`
        : `the deploy of pull request ${code(`${target.repo}#${target.pull}`)}`;
    case "tracker":
      return target.period === undefined
        ? `the tracker at ${code(target.origin)}`
        : `the ${code(target.period)} leaderboard cache of the tracker at ${code(target.origin)}`;
    default:
      return `${code(finding.subject)} (${code(finding.cluster)})`;
  }
}

/**
 * The commands a maintainer runs to see the problem for themselves. All of them only read.
 * Empty for a kind of subject the Clerk does not know yet.
 */
export function handCheck(finding: Finding, urls: readonly string[] = []): string[] {
  const target = targetOf(finding, urls);
  const kubectl = `kubectl --context ${sh(finding.cluster)}`;
  switch (target.type) {
    case "site":
      return finding.kind === "slow" || finding.kind === "site-down"
        ? [`curl -sS -o /dev/null -w '%{http_code} in %{time_total} s\\n' ${sh(target.url)}`]
        : [`curl -sS -i ${sh(target.url)} | head -n 20`];
    case "site-tls":
      return [`curl -sSvI ${sh(`https://${target.host}`)} 2>&1 | grep -i 'expire date'`];
    case "node":
      return [`${kubectl} describe node ${sh(target.name)}`];
    case "node-volumes":
      return [
        `${kubectl} get pods -A -o wide --field-selector ${sh(`spec.nodeName=${target.name}`)}`,
        `${kubectl} -n longhorn-system get volumes.longhorn.io`,
      ];
    case "cluster":
      return finding.kind === "volume-mount-failed"
        ? [`${kubectl} get pods -A -o wide`, `${kubectl} -n longhorn-system get volumes.longhorn.io`]
        : [`${kubectl} get nodes`];
    case "namespaced": {
      const namespaced = `${kubectl} -n ${sh(target.namespace)}`;
      if (target.resource === "tls") {
        // The expiry is in the certificate inside the Secret, and nobody is told to read a Secret.
        return [`${namespaced} get ingress`, `${namespaced} get certificate`];
      }
      const commands = [`${namespaced} describe ${sh(target.resource)} ${sh(target.name)}`];
      if (WORKLOADS.has(target.resource)) {
        const pods = target.resource === "pod" ? target.name : `${target.resource}/${target.name}`;
        commands.push(
          finding.kind === "pod-crashloop" || finding.kind === "oom-killed"
            ? `${namespaced} logs ${sh(pods)} --previous --tail=50`
            : `${namespaced} get pods -o wide`,
        );
      } else if (target.resource === "cronjob") {
        commands.push(`${namespaced} get jobs,pods -o wide`);
      }
      return commands;
    }
    case "logs":
      return [`${kubectl} -n ${sh(target.namespace)} logs -l ${sh(target.selector)} --all-containers --since=30m --tail=2000 --timestamps`];
    case "workflow": {
      const runs = `gh run list --repo ${sh(target.repo)} --workflow ${sh(target.name)}`;
      return finding.kind === "refresh-schedule-gap" ? [`${runs} --event schedule --limit 10`] : [`${runs} --limit 10`];
    }
    case "pull":
      return [
        `gh pr view ${sh(target.number)} --repo ${sh(target.repo)}`,
        `gh api --method GET ${sh(`repos/${target.repo}/pulls/${target.number}/reviews`)} --jq length`,
      ];
    case "deploy":
      return [
        ...(target.pull === undefined ? [] : [`gh pr view ${sh(target.pull)} --repo ${sh(target.repo)}`]),
        `gh run list --repo ${sh(target.repo)} --branch main --limit 5`,
      ];
    case "pulls":
      return [`gh pr list --repo ${sh(target.repo)} --search ${sh("review:none draft:false sort:created-asc")}`];
    case "ci":
      return [`gh run list --repo ${sh(target.repo)} --branch ${sh(target.branch)} --limit 10`];
    case "dependabot":
      return [
        `gh api --method GET ${sh(`repos/${target.repo}/dependabot/alerts?state=open&per_page=100`)} ` +
          `--jq ${sh(".[] | [.security_advisory.severity, .dependency.package.name, .html_url] | @tsv")}`,
      ];
    case "tracker":
      // Plain curl sends a GET. The refresh path is only ever read: another method would start a rebuild.
      return target.period === undefined
        ? [`curl -sS -i ${sh(`${target.origin}${TRACKER_ROUTES.health}`)}`]
        : [`curl -sS ${sh(`${target.origin}${TRACKER_ROUTES.refresh}?period=${target.period}`)}`];
    default:
      return [];
  }
}

/** Another Finding of the tick that the triage model put down to the same cause. */
export interface RelatedIssue {
  /** The title its issue has. */
  readonly title: string;
  /** Its issue, once it has one. */
  readonly number?: number | undefined;
}

export interface RenderOptions {
  /** The earliest `firstSeen` known for the problem. */
  readonly since: string;
  readonly note?: IssueNote | undefined;
  /**
   * The severity the issue last told people about (its hidden state line). The text shows the finding's
   * severity as it is now; this one changes only when a comment announces the change. Default: the finding's.
   */
  readonly announced?: Severity | undefined;
  /** What `finding.related` points at, in that order. */
  readonly related?: readonly RelatedIssue[] | undefined;
  /** The root of the finding's cause chain when it is another finding: this issue then says "Caused by" and leaves the steps to the root's issue. */
  readonly cause?: RelatedIssue | undefined;
  /** Titles of the findings of this tick that this finding is the root of. They get no issue of their own. */
  readonly affected?: readonly string[] | undefined;
  /** Issue numbers of the open issues this grouped root replaces: the body says "Replaces #1, #2". */
  readonly replaces?: readonly number[] | undefined;
  readonly urls?: readonly string[];
  /** How to get a shell with kubectl, by cluster name. */
  readonly access?: Readonly<Record<string, string>> | undefined;
  /** The cluster and namespace the commands of a finding use. */
  readonly place?: ((finding: Finding) => Place) | undefined;
  /** The repo the issues go to. A deploy of this same repo names its pull request as `#12`, which GitHub links. */
  readonly issuesRepo?: string | undefined;
  readonly closeAfterAbsentTicks?: number;
  /** What `quoteIssueTitle` removes from quoted titles. Default: the default personal scope. */
  readonly scrub?: ScrubContext | undefined;
}

const DEFAULT_SCRUB: ScrubContext = { patterns: DEFAULT_PERSONAL_NAMESPACE_PATTERNS, workloadNamespaces: DEFAULT_PERSONAL_WORKLOAD_NAMESPACES };

export interface RenderedIssue {
  readonly title: string;
  readonly body: string;
  readonly labels: string[];
  readonly marker: IssueMarker;
}

/**
 * The detail as an issue shows it. A digest keeps its lines, one pull request on each; every other
 * detail is one line. Each line is made safe to publish on its own.
 */
function shownDetail(finding: Finding): string {
  if (finding.kind !== PR_REVIEW_DIGEST && finding.kind !== "slow-request" && !isGroupRoot(finding)) {
    return plain(finding.detail);
  }
  const lines = finding.detail
    .split("\n")
    .map(plain)
    .filter((line) => line !== "")
    .join("\n");
  return lines.length > MAX_DIGEST_CHARS ? `${lines.slice(0, MAX_DIGEST_CHARS)}…` : lines;
}

/** The short name of a kind of finding, as the issue titles and the morning report's notes write it. */
export function kindTitle(kind: string): string {
  return TITLES.get(kind) ?? kind;
}

/** The "What is wrong" text. A grouped root says what it covers, not what one member would. */
function whatIsWrong(finding: Finding): string {
  if (isGroupRoot(finding)) {
    const nodes = finding.kind === "volume-mount-failed" ? groupedNodeCount(finding) : undefined;
    if (nodes !== undefined) {
      return `Pods on ${String(nodes)} nodes cannot mount (or attach) their volumes, so they sit in ContainerCreating or Init and do not start. When several nodes fail at once, look at the storage system (Longhorn) first, not at one node.`;
    }
    const host = /^site\/([^/]+)$/.exec(finding.subject)?.[1];
    if (host !== undefined) {
      return `Several related problems on ${code(host)} at once; the worst is ${code(finding.kind)}. ${WHAT_IS_WRONG.get(finding.kind) ?? ""}`.trim();
    }
  }
  return WHAT_IS_WRONG.get(finding.kind) ?? `The ${code(finding.kind)} check found a problem.`;
}

/** An issue's title. It never changes while the issue is open, so it holds nothing that moves. */
function issueTitle(finding: Finding): string {
  const nodes = finding.kind === "volume-mount-failed" && isGroupRoot(finding) ? groupedNodeCount(finding) : undefined;
  if (nodes !== undefined) {
    return oneLine(`${TITLES.get(finding.kind) ?? finding.kind} on ${String(nodes)} nodes (${finding.cluster})`);
  }
  const title = oneLine(`${TITLES.get(finding.kind) ?? finding.kind}: ${finding.subject} (${finding.cluster})`);
  return title.length > MAX_TITLE_CHARS ? `${title.slice(0, MAX_TITLE_CHARS)}…` : title;
}

/**
 * The triage model's guess, set apart from the facts and marked as a guess. Its words sit in a
 * code block like a check's: whatever the model wrote, it cannot mention a person or pass for
 * one of the hidden lines.
 */
function likelyCauseLines(finding: Finding, related: readonly RelatedIssue[], scrub: ScrubContext): string[] {
  if (finding.likelyCause === undefined || plain(finding.likelyCause) === "") {
    return [];
  }
  const links = related.map(({ title, number }) => `${number === undefined ? "" : `#${String(number)} `}${code(quoteIssueTitle(title, scrub))}`);
  return [
    "",
    "**Likely cause** (the triage model's guess, not a check):",
    "",
    fenced("text", plain(finding.likelyCause)),
    ...(links.length > 0 ? ["", `**Related:** ${links.join(", ")}`] : []),
  ];
}

/** The Diagnostician's chain: why this happens, and which issue is the root when it is not this one. */
function whyLines(finding: Finding, cause: RelatedIssue | undefined, scrub: ScrubContext): string[] {
  const why = usefulWhy(finding.why);
  if (why === undefined) {
    return [];
  }
  const caused =
    cause === undefined
      ? []
      : ["", `**Caused by ${cause.number === undefined ? "" : `#${String(cause.number)} `}**${code(quoteIssueTitle(cause.title, scrub))}`];
  return ["", `**Why:** ${plain(why)}`, ...caused];
}

/** The most lines "Also affected" lists; the rest are counted. */
const MAX_AFFECTED_LINES = 20;

/** The findings linked to this root, by title: at most 20 lines and a count of the rest. */
function affectedLines(affected: readonly string[] | undefined, scrub: ScrubContext): string[] {
  if (affected === undefined || affected.length === 0) {
    return [];
  }
  const sorted = affected.toSorted(byCodeUnit);
  const shown = sorted.slice(0, MAX_AFFECTED_LINES).map((title) => `- ${code(quoteIssueTitle(title, scrub))}`);
  const rest = sorted.length - shown.length;
  return ["", "**Also affected** (no issue of their own; they clear with this one):", "", ...shown, ...(rest > 0 ? [`- and ${String(rest)} more`] : [])];
}

/** The runbook's Check and Fix. A finding caused by another one points at the root's issue instead of repeating the steps. */
function whatToDoLines(finding: Finding, cause: RelatedIssue | undefined, access: string | undefined, place: Place, scrub: ScrubContext): string[] {
  if (cause !== undefined) {
    const where = cause.number === undefined ? `the issue ${code(quoteIssueTitle(cause.title, scrub))}` : `#${String(cause.number)}`;
    return ["", "**What to do:** fix the root cause first. The steps are in " + where + "; this problem should clear with it."];
  }
  const steps = runbookSteps(finding.kind, access, place);
  return steps === undefined ? [] : ["", "**What to do:**", "", steps];
}

/** The issue for a Finding: what is wrong, where, since when, how to check it by hand, and the two hidden lines. */
export function renderIssue(finding: Finding, options: RenderOptions): RenderedIssue {
  const urls = options.urls ?? [];
  const scrub = options.scrub ?? DEFAULT_SCRUB;
  const closeAfter = options.closeAfterAbsentTicks ?? CLOSE_AFTER_ABSENT_TICKS;
  const target = targetOf(finding, urls);
  const place = options.place?.(finding) ?? ownPlace(finding);
  const commands = handCheck(finding, urls);
  const usesKubectl = commands.some((command) => command.startsWith("kubectl"));
  const readsCache = target.type === "tracker" && target.period !== undefined;
  const readsLogs = target.type === "logs";

  const check =
    commands.length === 0
      ? ["No command is known for this kind of finding yet. The lines above are what the check saw."]
      : [
          fenced("sh", commands.join("\n")),
          ...(usesKubectl
            ? ["", `${code(`--context ${finding.cluster}`)} is Night Shift's name for the cluster. Use your own context name if it differs.`]
            : []),
          ...(readsCache
            ? [
                "",
                "The command is a GET: it reads the cache's age and count and starts nothing. A POST to the same path starts a full rebuild, which has taken the pod down before.",
              ]
            : []),
          ...(readsLogs
            ? ["", "The log lines can name people (GitHub logins). Night Shift keeps only how many lines matched and when: do not paste the lines into this issue."]
            : []),
        ];

  const visible = [
    `**What is wrong:** ${whatIsWrong(finding)}`,
    "",
    `**Where:** ${whereOf(finding, target, options.issuesRepo)}`,
    "",
    `**Since:** ${when(options.since)}. That is when Night Shift first saw it.`,
    ...(options.replaces === undefined || options.replaces.length === 0
      ? []
      : ["", `Replaces ${options.replaces.toSorted((a, b) => a - b).map((number) => `#${String(number)}`).join(", ")}`]),
    "",
    `**Severity:** ${finding.severity}`,
    "",
    "**What the check saw:**",
    "",
    fenced("text", shownDetail(finding)),
    ...whyLines(finding, options.cause, scrub),
    ...affectedLines(options.affected, scrub),
    ...likelyCauseLines(finding, options.related ?? [], scrub),
    "",
    "**How to check it by hand:**",
    "",
    ...check,
    ...whatToDoLines(finding, options.cause, options.access?.[place.cluster ?? finding.cluster], place, scrub),
    "",
    "---",
    `Filed by Night Shift, which rewrites this text when the finding changes: put your notes in comments. ` +
      `It closes the issue once the problem has been absent for ${String(closeAfter)} ticks in a row.`,
  ].join("\n");

  const marker: IssueMarker = {
    v: 1,
    scope: finding.cluster,
    since: options.since,
    severity: options.announced ?? finding.severity,
    sig: detailSignature(finding.detail),
    hash: shortHash(visible),
    ...(options.note === undefined ? {} : { note: options.note }),
  };
  return {
    title: issueTitle(finding),
    body: `${visible}\n\n${stateMarker(marker)}\n${fingerprintMarker(finding.fingerprint)}`,
    labels: [NIGHT_SHIFT_LABEL, `${SEVERITY_LABEL_PREFIX}${finding.severity}`],
    marker,
  };
}

function changeComment(finding: Finding, note: IssueNote): string {
  const headline =
    note.was === undefined || note.was === finding.severity
      ? `**The finding changed.** The severity is still ${finding.severity}.`
      : `**The severity changed from ${note.was} to ${finding.severity}.**`;
  return [
    headline,
    "",
    "What the check sees now:",
    "",
    fenced("text", shownDetail(finding)),
    "",
    `<!-- night-shift:key ${note.key} -->`,
  ].join("\n");
}

// --- one tick ---

type Work =
  | { readonly type: "migrate"; readonly rank: number; readonly fingerprint: string; readonly issue: Issue }
  | { readonly type: "create"; readonly rank: number; readonly fingerprint: string; readonly finding: Finding }
  | {
      readonly type: "update";
      readonly rank: number;
      readonly fingerprint: string;
      readonly finding: Finding;
      readonly issue: Issue;
      readonly patch: IssuePatch | undefined;
      /** The comment to post, when one is due. */
      readonly note: IssueNote | undefined;
    }
  | {
      readonly type: "close";
      readonly rank: number;
      readonly fingerprint: string;
      readonly issue: Issue;
      readonly reason: "absent" | "duplicate" | "linked";
      /** The line put on top of the body, so the issue says why it was closed. */
      readonly why: string;
    };

class WriteBudgetSpent extends Error {}

interface Tally {
  created: IssueRef[];
  updated: IssueRef[];
  commented: IssueRef[];
  closed: IssueRef[];
  unchanged: number;
  deferred: number;
  stopped: "write-budget" | "rate-limit" | undefined;
  errors: string[];
}

function newTally(): Tally {
  return { created: [], updated: [], commented: [], closed: [], unchanged: 0, deferred: 0, stopped: undefined, errors: [] };
}

function resultOf(
  tickId: string,
  mode: ClerkResult["mode"],
  ok: boolean,
  tally: Tally,
  writes: number,
  open: readonly IssueRef[],
): ClerkResult {
  const { stopped, ...rest } = tally;
  return { tickId, mode, ok, ...rest, writes, open, ...(stopped === undefined ? {} : { stopped }) };
}

/** One Finding per fingerprint, the most severe when the Verifier let two through, critical first. */
function distinct(findings: readonly Finding[], log: ClerkLog, tickId: string): Finding[] {
  const byFingerprint = new Map<string, Finding>();
  for (const finding of findings) {
    if (!FINGERPRINT.test(finding.fingerprint)) {
      // Its issue could never be found again, so every tick would open a new one.
      log.error("clerk.finding_skipped", { tickId, kind: finding.kind, reason: "malformed fingerprint" });
      continue;
    }
    const known = byFingerprint.get(finding.fingerprint);
    if (known === undefined || SEVERITY_ORDER[finding.severity] < SEVERITY_ORDER[known.severity]) {
      byFingerprint.set(finding.fingerprint, finding);
    }
  }
  return [...byFingerprint.values()].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.fingerprint.localeCompare(b.fingerprint),
  );
}

function earliest(a: string, b: string): string {
  const [timeA, timeB] = [Date.parse(a), Date.parse(b)];
  if (Number.isNaN(timeB)) {
    return a;
  }
  return Number.isNaN(timeA) || timeB < timeA ? b : a;
}

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * An open issue that the rules of Night Shift v2 do not produce any more: an info issue, or the
 * one-issue-per-journey slow request (its title names `journey/<name>`; v2 files `host/<host>`).
 */
function isSuperseded(issue: Issue, marker: IssueMarker | undefined): boolean {
  return (
    marker?.severity === "info" ||
    issue.labels.includes(`${SEVERITY_LABEL_PREFIX}info`) ||
    issue.title.startsWith(`${TITLES.get("slow-request") ?? ""}: journey/`)
  );
}

function sameLabels(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.toSorted(byCodeUnit).join("\n") === b.toSorted(byCodeUnit).join("\n");
}

/** The labels an issue should carry: whatever people put on it, ours, and the one severity that holds now. */
function wantedLabels(current: readonly string[], severity: Severity): string[] {
  const kept = current.filter((label) => !label.startsWith(SEVERITY_LABEL_PREFIX) && label !== NIGHT_SHIFT_LABEL);
  return [NIGHT_SHIFT_LABEL, `${SEVERITY_LABEL_PREFIX}${severity}`, ...new Set(kept)];
}

function loadState(store: ClerkStore, tick: ClerkTick, log: ClerkLog): ClerkState {
  let saved: ClerkState | undefined;
  try {
    saved = store.load();
  } catch (error) {
    if (!(error instanceof ClerkStateError)) {
      throw error;
    }
    // GitHub is the record. What is lost is the absent counts, which start again from zero.
    log.warn("clerk.state_unreadable", { tickId: tick.id, error: error.message });
  }
  const state = saved ?? emptyState(tick.id);
  if (state.tick.id !== tick.id) {
    state.tick = { id: tick.id, writes: 0 };
  }
  const cutoff = tick.now.getTime() - LEDGER_KEEP_MS;
  state.applied = Object.fromEntries(
    Object.entries(state.applied).filter(([, at]) => {
      const time = Date.parse(at);
      return Number.isNaN(time) || time >= cutoff;
    }),
  );
  return state;
}

/** The Findings of the tick that `finding.related` names, with the number of the issue each one has so far. */
function relatedIssues(
  finding: Finding,
  present: ReadonlyMap<string, Finding>,
  numberOf: (fingerprint: string) => number | undefined,
): RelatedIssue[] {
  return (finding.related ?? []).flatMap((fingerprint) => {
    const other = present.get(fingerprint);
    return other === undefined ? [] : [{ title: issueTitle(other), number: numberOf(fingerprint) }];
  });
}

/** The root of the finding's cause chain, when it is another finding of this tick: its title and issue number so far. */
function causeIssue(
  finding: Finding,
  present: ReadonlyMap<string, Finding>,
  numberOf: (fingerprint: string) => number | undefined,
): RelatedIssue | undefined {
  if (finding.rootCause === undefined || finding.rootCause === finding.fingerprint) {
    return undefined;
  }
  const root = present.get(finding.rootCause);
  return root === undefined ? undefined : { title: issueTitle(root), number: numberOf(root.fingerprint) };
}

/**
 * Only root findings get an issue. A finding whose `rootCause` is another finding of the same tick
 * (which is its own root) is linked to it: `linkedTo` has its root, `affected` lists the linked
 * findings of each root by issue title.
 */
function linkedFindings(findings: readonly Finding[]): { linkedTo: Map<string, Finding>; affected: Map<string, string[]> } {
  const present = new Map(findings.map((finding) => [finding.fingerprint, finding]));
  const linkedTo = new Map<string, Finding>();
  const affected = new Map<string, string[]>();
  for (const finding of findings) {
    const root = finding.rootCause === undefined || finding.rootCause === finding.fingerprint ? undefined : present.get(finding.rootCause);
    if (root !== undefined && root.rootCause === root.fingerprint) {
      linkedTo.set(finding.fingerprint, root);
      affected.set(root.fingerprint, [...(affected.get(root.fingerprint) ?? []), issueTitle(finding)]);
    }
  }
  return { linkedTo, affected };
}

const SITE_TITLES: readonly string[] = ["site-down", "no-backend", "site-flapping", "slow-request"].map((kind) => TITLES.get(kind) ?? kind);

/** The site-health root of this tick that an open issue of a site symptom (found by its title) belongs to. */
function siteRootOfIssue(issue: Pick<Issue, "title">, marker: IssueMarker | undefined, roots: ReadonlyMap<string, Finding>): Finding | undefined {
  if (marker === undefined || roots.size === 0) {
    return undefined;
  }
  const match = /^(.+?): (?:site|host)\/([^/?\s]+)\S* \(/.exec(issue.title);
  if (match?.[1] === undefined || match[2] === undefined || !SITE_TITLES.includes(match[1])) {
    return undefined;
  }
  return roots.get(JSON.stringify([marker.scope, match[2]]));
}

function dryRun(tick: ClerkTick, deps: ClerkDeps, all: readonly Finding[], log: ClerkLog): ClerkResult {
  // Nothing is read without a token, so every Finding looks new: the log shows the issue it would open.
  const present = new Map(all.map((finding) => [finding.fingerprint, finding]));
  const dryScrub = withRememberedNames(scrubContextOf(tick.findings, deps.personal ?? { patterns: DEFAULT_PERSONAL_NAMESPACE_PATTERNS }), deps.dataDir);
  const { linkedTo, affected } = linkedFindings(all);
  const findings = all.filter((finding) => !linkedTo.has(finding.fingerprint));
  for (const finding of findings) {
    const related = relatedIssues(finding, present, () => undefined);
    const cause = causeIssue(finding, present, () => undefined);
    const issue = renderIssue(finding, { ...renderDefaults(deps, dryScrub), since: finding.firstSeen, related, cause, affected: affected.get(finding.fingerprint) });
    log.info("clerk.dry_run", {
      tickId: tick.id,
      would: "create issue",
      repo: deps.repo,
      key: `${tick.id}/create/${finding.fingerprint}`,
      fingerprint: finding.fingerprint,
      title: issue.title,
      labels: issue.labels,
      body: issue.body,
    });
  }
  const result = resultOf(tick.id, "dry-run", true, { ...newTally(), deferred: findings.length }, 0, []);
  log.info("clerk.finished", { ...result, reason: "GITHUB_TOKEN is not set: nothing was read or written" });
  return result;
}

/** Without the config: the finding's own namespace, and the runbooks' for the tracker's scopes. */
function ownPlace(finding: Finding): Place {
  const namespace = subjectNamespace(finding.subject);
  return { ...(namespace === undefined ? {} : { namespace }), runbookDefault: namespace === undefined && (finding.cluster === "tracker" || finding.cluster === "deploys" || finding.subject.startsWith("tracker/")) };
}

function renderDefaults(deps: ClerkDeps, scrub: ScrubContext): Pick<RenderOptions, "urls" | "access" | "place" | "closeAfterAbsentTicks" | "issuesRepo" | "scrub"> {
  return {
    issuesRepo: deps.repo,
    scrub,
    ...(deps.place === undefined ? {} : { place: deps.place }),
    ...(deps.access === undefined ? {} : { access: deps.access }),
    ...(deps.urls === undefined ? {} : { urls: deps.urls }),
    ...(deps.closeAfterAbsentTicks === undefined ? {} : { closeAfterAbsentTicks: deps.closeAfterAbsentTicks }),
  };
}

/**
 * One tick of the Clerk. Safe to run again with the same tick: the second run reads what the first
 * one wrote and writes nothing.
 *
 * It does not reject for anything GitHub does. A list that fails gives `ok: false`; a write that
 * fails is in `errors` and is tried again by the next tick, which plans from GitHub afresh. It
 * does reject when the local state cannot be saved, because then the write budget cannot be kept.
 */
export async function runClerk(tick: ClerkTick, deps: ClerkDeps = {}): Promise<ClerkResult> {
  if (!TICK_ID.test(tick.id)) {
    throw new TypeError(`clerk: invalid tick id ${JSON.stringify(tick.id)}`);
  }
  const log = deps.log ?? createRunLog();
  // Info findings never become issues: they are in the morning report's notes only.
  const personal: PersonalScope = deps.personal ?? { patterns: DEFAULT_PERSONAL_NAMESPACE_PATTERNS };
  // PRIVACY: personal findings leave as counts, and every text sent to GitHub is scrubbed on the way out.
  const findings = countsOnly(distinct(tick.findings, log, tick.id), personal).filter((finding) => finding.severity !== "info");
  const scrub = withRememberedNames(scrubContextOf(tick.findings, personal), deps.dataDir);
  const github = deps.github === undefined ? undefined : scrubbedIssues(deps.github, scrub);
  if (github === undefined) {
    return dryRun(tick, deps, findings, log);
  }

  const store = deps.store ?? fileClerkStore();
  const closeAfter = deps.closeAfterAbsentTicks ?? CLOSE_AFTER_ABSENT_TICKS;
  const openAfter = deps.openAfterPresentTicks ?? OPEN_AFTER_PRESENT_TICKS;
  const commentAfter = deps.commentAfterSeverityTicks ?? COMMENT_AFTER_SEVERITY_TICKS;
  const maxWrites = Math.min(deps.maxWritesPerTick ?? MAX_WRITES_PER_TICK, MAX_WRITES_PER_TICK);
  const rendering = renderDefaults(deps, scrub);
  const at = tick.now.toISOString();
  const state = loadState(store, tick, log);
  const tally = newTally();
  const base = { tickId: tick.id, repo: github.repo };

  // --- read ---

  let listed: Issue[];
  try {
    listed = await github.listIssues({ label: NIGHT_SHIFT_LABEL, state: "open" });
  } catch (error) {
    if (!(error instanceof GitHubError)) {
      throw error;
    }
    // Without the list nothing can be told apart from a duplicate, so nothing is written.
    tally.errors.push(`list issues: ${error.reason}`);
    tally.deferred = findings.length;
    if (error instanceof GitHubRateLimitError) {
      tally.stopped = "rate-limit";
    }
    const result = resultOf(tick.id, "live", false, tally, state.tick.writes, []);
    log.error("clerk.finished", { ...base, ...result });
    return result;
  }

  /** The open issues of each fingerprint, oldest first. More than one means a duplicate got through. */
  const tracked = new Map<string, { issue: Issue; marker: IssueMarker | undefined }[]>();
  // The scopes this deployment checks. Another copy's issues (same repo, same token) are not ours to touch.
  const ownScopes = deps.scopes === undefined ? undefined : new Set([...deps.scopes, ...findings.map((finding) => finding.cluster)]);
  const isForeign = (marker: IssueMarker | undefined): boolean => ownScopes !== undefined && marker !== undefined && !ownScopes.has(marker.scope);
  let foreign = 0;
  for (const issue of listed.toSorted((a, b) => a.number - b.number)) {
    const markers = readMarkers(issue.body);
    if (markers !== undefined && isForeign(markers.marker)) {
      foreign += 1;
      continue;
    }
    if (markers !== undefined) {
      tracked.set(markers.fingerprint, [...(tracked.get(markers.fingerprint) ?? []), { issue, marker: markers.marker }]);
    }
  }

  if (foreign > 0) {
    log.info("clerk.foreign_scope_skipped", { ...base, count: foreign });
  }

  // --- plan ---

  const applied = (key: string): boolean => Object.hasOwn(state.applied, key);
  const present = new Map(findings.map((finding) => [finding.fingerprint, finding]));
  const blind = new Set([
    ...(tick.uncheckedScopes ?? []),
    ...findings.filter((finding) => BLIND_KINDS.has(finding.kind)).map((finding) => finding.cluster),
  ]);
  const { linkedTo, affected } = linkedFindings(findings);
  const plan: Work[] = [];
  const absent: ClerkState["absent"] = {};
  const pending: ClerkState["pending"] = {};
  const hold: ClerkState["hold"] = {};
  const openIssues: ClerkState["issues"] = {};
  // A related problem is named by its issue number once it has one. An issue opened in this tick
  // has none yet when its neighbour is written: the next tick adds it with a silent rewrite.
  const relatedOf = (finding: Finding): RelatedIssue[] =>
    relatedIssues(finding, present, (fingerprint) => tracked.get(fingerprint)?.[0]?.issue.number);

  // The site-health roots of this tick by scope and host.
  const siteRoots = new Map<string, Finding>();
  for (const found of findings) {
    const host = isGroupRoot(found) ? /^site\/([^/]+)$/.exec(found.subject)?.[1] : undefined;
    if (host !== undefined) {
      siteRoots.set(JSON.stringify([found.cluster, host]), found);
    }
  }

  /** The open issues a grouped root replaces: those of its symptoms, and what its own issue already says. */
  const replacedBy = new Map<string, Issue[]>();
  for (const [fingerprint, [first]] of tracked) {
    const root = first === undefined || present.has(fingerprint) ? undefined : siteRootOfIssue(first.issue, first.marker, siteRoots);
    if (first !== undefined && root !== undefined) {
      replacedBy.set(root.fingerprint, [...(replacedBy.get(root.fingerprint) ?? []), first.issue]);
    }
  }
  for (const [symptom, root] of linkedTo) {
    const old = tracked.get(symptom)?.[0]?.issue;
    if (old !== undefined && isGroupRoot(root)) {
      replacedBy.set(root.fingerprint, [...(replacedBy.get(root.fingerprint) ?? []), old]);
    }
  }
  const replacesOf = (finding: Finding): number[] => {
    if (!isGroupRoot(finding)) {
      return [];
    }
    const said = /^Replaces (#\d+(?:, #\d+)*)$/m.exec(tracked.get(finding.fingerprint)?.[0]?.issue.body ?? "")?.[1];
    const before = said === undefined ? [] : [...said.matchAll(/\d+/g)].map((match) => Number(match[0]));
    return [...new Set([...before, ...(replacedBy.get(finding.fingerprint) ?? []).map((issue) => issue.number)])];
  };

  const causeOf = (finding: Finding): RelatedIssue | undefined =>
    causeIssue(finding, present, (fingerprint) => tracked.get(fingerprint)?.[0]?.issue.number);

  // A new problem is filed at once when it is an outage; any other waits until it has been seen in two ticks in a row.
  for (const finding of findings) {
    const { fingerprint } = finding;
    if (tracked.has(fingerprint) || linkedTo.has(fingerprint)) {
      continue;
    }
    if (isImmediate(finding)) {
      plan.push({ type: "create", rank: 0, fingerprint, finding });
      continue;
    }
    // A re-run of the tick that already counted it does not count it twice.
    const before = state.pending?.[fingerprint] ?? { ticks: 0, lastTick: "" };
    const counted = before.lastTick === tick.id ? before : { ticks: before.ticks + 1, lastTick: tick.id };
    pending[fingerprint] = counted;
    if (counted.ticks >= openAfter) {
      plan.push({ type: "create", rank: 0, fingerprint, finding });
    }
  }
  const migrating: Extract<Work, { type: "migrate" }>[] = [];

  for (const [fingerprint, [first, ...duplicates]] of tracked) {
    if (first === undefined) {
      continue;
    }
    const { issue, marker } = first;
    for (const duplicate of duplicates) {
      plan.push({
        type: "close",
        rank: 5,
        fingerprint,
        issue: duplicate.issue,
        reason: "duplicate",
        why: `> **Closed by Night Shift:** this is a duplicate of #${String(issue.number)}, which tracks the same problem.`,
      });
    }

    const finding = present.get(fingerprint);

    // The one-time clean-up of what the old rules filed: info issues and one issue per slow journey.
    if (state.migrated !== true && finding === undefined && isSuperseded(issue, marker)) {
      migrating.push({ type: "migrate", rank: 4, fingerprint, issue });
      continue;
    }

    // A finding linked to another one of this tick has no issue of its own: an old one is closed, pointing at the root's.
    // An issue whose own finding is gone, but whose host now has a site-health root, is a symptom of it too:
    // the problem has not gone, the root tells it.
    const linkedRoot = linkedTo.get(fingerprint) ?? (finding === undefined ? siteRootOfIssue(issue, marker, siteRoots) : undefined);
    if (linkedRoot !== undefined) {
      const rootNumber = tracked.get(linkedRoot.fingerprint)?.[0]?.issue.number;
      openIssues[fingerprint] = openIssue(issue, marker?.severity, marker?.since ?? issue.createdAt, linkedRoot.fingerprint, issue.labels.includes(ACK_LABEL));
      if (rootNumber === undefined) {
        // The root has no issue yet (a warning waits a tick): keep this one open until there is a number to point at.
        tally.unchanged += 1;
      } else {
        plan.push({ type: "close", rank: 4, fingerprint, issue, reason: "linked", why: `> **Closed by Night Shift:** ${isGroupRoot(linkedRoot) ? "Grouped into" : "Now tracked in"} #${String(rootNumber)}` });
      }
      continue;
    }

    const acked = issue.labels.includes(ACK_LABEL);
    if (finding !== undefined) {
      // `marker.severity` is the severity the issue last told people about; the text shows the current one.
      const announced = marker?.severity;
      const worse = announced !== undefined && SEVERITY_ORDER[finding.severity] < SEVERITY_ORDER[announced];
      const since = earliest(finding.firstSeen, marker?.since ?? issue.createdAt);
      if (acked && !worse) {
        // Acknowledged by a person: no update, no comment, until it gets worse.
        openIssues[fingerprint] = openIssue(issue, announced ?? finding.severity, since, finding.rootCause, true);
        tally.unchanged += 1;
        continue;
      }
      // A severity change is told once the new severity has held for two ticks in a row: a flip-flop is not.
      let severityHeld = false;
      if (announced !== undefined && announced !== finding.severity) {
        const before = state.hold?.[fingerprint];
        const same = before?.severity === finding.severity ? before : undefined;
        const counted =
          same === undefined
            ? { severity: finding.severity, ticks: 1, lastTick: tick.id }
            : same.lastTick === tick.id
              ? same
              : { ...same, ticks: same.ticks + 1, lastTick: tick.id };
        hold[fingerprint] = counted;
        severityHeld = counted.ticks >= commentAfter;
      }
      const changed = marker !== undefined && (severityHeld || marker.sig !== detailSignature(finding.detail));
      const note: IssueNote | undefined = changed
        ? {
            key: `${tick.id}/comment/${fingerprint}`,
            after: issue.comments,
            ...(severityHeld && announced !== undefined ? { was: announced } : {}),
          }
        : marker?.note;
      openIssues[fingerprint] = openIssue(issue, finding.severity, since, finding.rootCause);
      const rendered = renderIssue(finding, {
        ...rendering,
        since,
        note,
        announced: severityHeld ? finding.severity : announced,
        related: relatedOf(finding),
        cause: causeOf(finding),
        affected: affected.get(fingerprint),
        replaces: replacesOf(finding),
      });
      const labels = wantedLabels(issue.labels, finding.severity);
      const rewrite =
        marker === undefined
          ? true
          : marker.hash !== rendered.marker.hash ||
            marker.severity !== rendered.marker.severity ||
            marker.note?.key !== rendered.marker.note?.key;
      const relabel = !sameLabels(labels, issue.labels);
      const patch: IssuePatch | undefined =
        rewrite || relabel ? { ...(rewrite ? { body: rendered.body } : {}), ...(relabel ? { labels } : {}) } : undefined;
      // Owed: the body already tells of a change, and the comment count says nobody was told.
      const owed = note !== undefined && (changed || issue.comments <= note.after) && !applied(note.key);
      if (patch === undefined && !owed) {
        tally.unchanged += 1;
      } else {
        const rank = changed ? 1 : owed ? 2 : 3;
        plan.push({ type: "update", rank, fingerprint, finding, issue, patch, note: owed ? note : undefined });
      }
      continue;
    }

    // Absent. A re-run of the tick that already counted it does not count it twice.
    openIssues[fingerprint] = openIssue(issue, marker?.severity, marker?.since ?? issue.createdAt, state.issues[fingerprint]?.root, acked);
    const before = state.absent[fingerprint] ?? { ticks: 0, lastTick: "" };
    const unknown = marker !== undefined && blind.has(marker.scope);
    const counted =
      unknown || before.lastTick === tick.id ? before : { ticks: before.ticks + 1, lastTick: tick.id };
    absent[fingerprint] = counted;
    if (counted.ticks >= closeAfter) {
      plan.push({
        type: "close",
        rank: 4,
        fingerprint,
        issue,
        reason: "absent",
        why:
          `> **Closed by Night Shift** on ${when(at)}: the problem was absent for ${String(counted.ticks)} ticks ` +
          `in a row, so it looks fixed. If it comes back, a new issue is opened.`,
      });
    }
  }
  state.absent = absent;
  state.pending = pending;
  state.hold = hold;
  state.issues = openIssues;
  plan.push(...migrating);
  store.save(state);

  // --- write ---

  /** Takes one write from the tick's budget. Saved before the call, so a kill cannot make it uncounted. */
  const spend = (): void => {
    if (state.tick.writes >= maxWrites) {
      throw new WriteBudgetSpent();
    }
    state.tick.writes += 1;
    store.save(state);
  };
  const record = (key: string): void => {
    state.applied[key] = at;
    store.save(state);
  };
  const ensured = new Set<string>();
  const ensureLabels = async (names: readonly string[]): Promise<void> => {
    for (const name of names) {
      const spec = LABELS.get(name);
      // A label a person added is theirs: it already exists, or the issue would not carry it.
      if (spec === undefined || ensured.has(name)) {
        continue;
      }
      if (state.tick.writes >= maxWrites) {
        throw new WriteBudgetSpent();
      }
      const { created } = await github.ensureLabel(spec);
      if (created) {
        state.tick.writes += 1;
        store.save(state);
        log.info("clerk.label_created", { ...base, label: name });
      }
      ensured.add(name);
    }
  };

  // The closed issues, read once and only when a new issue is about to be opened.
  let closedList: Issue[] | undefined;
  const closedByOthers = async (fingerprint: string): Promise<Issue | undefined> => {
    if (closedList === undefined) {
      try {
        closedList = await github.listIssues({ label: NIGHT_SHIFT_LABEL, state: "closed" });
      } catch (error) {
        if (!(error instanceof GitHubError) || error instanceof GitHubRateLimitError) {
          throw error;
        }
        log.warn("clerk.closed_list_failed", { ...base, error: error.reason });
        closedList = [];
      }
    }
    const ours = (number: number): boolean => Object.keys(state.applied).some((key) => key.endsWith(`/close/${String(number)}`));
    return closedList
      .filter((issue) => issue.state === "closed" && !ours(issue.number))
      .filter((issue) => {
        const markers = readMarkers(issue.body);
        return markers?.fingerprint === fingerprint && !isForeign(markers.marker);
      })
      .toSorted((a, b) => b.number - a.number)[0];
  };

  const migrated = new Set<number>();
  const perform = async (work: Work): Promise<void> => {
    const { fingerprint } = work;
    if (work.type === "migrate") {
      const { number } = work.issue;
      const ref = { fingerprint, number, url: work.issue.url };
      // Keys without the tick id: a later tick that finishes the clean-up does not comment twice.
      const commentKey = `migrate-v2/comment/${String(number)}`;
      const closeKey = `migrate-v2/close/${String(number)}`;
      if (!applied(commentKey)) {
        spend();
        await github.createComment(number, MIGRATION_COMMENT);
        record(commentKey);
        tally.commented.push(ref);
      }
      if (!applied(closeKey)) {
        spend();
        await github.updateIssue(number, { state: "closed", body: `> **Closed by Night Shift:** ${MIGRATION_COMMENT}.\n\n${work.issue.body}` });
        record(closeKey);
        tally.closed.push(ref);
        log.info("clerk.issue_closed", { ...base, ...ref, key: closeKey, reason: "superseded" });
      }
      migrated.add(number);
      return;
    }
    if (work.type === "create") {
      const key = `${tick.id}/create/${fingerprint}`;
      if (applied(key)) {
        // This tick already opened it and the list has not caught up.
        tally.unchanged += 1;
        return;
      }
      const rendered = renderIssue(work.finding, { ...rendering, since: work.finding.firstSeen, related: relatedOf(work.finding), cause: causeOf(work.finding), affected: affected.get(fingerprint), replaces: replacesOf(work.finding) });
      const revived = await closedByOthers(fingerprint);
      if (revived !== undefined) {
        // Someone else closed it (a person, or another copy of Night Shift) and it is still there: the same issue is opened again.
        const reopenKey = `${tick.id}/reopen/${fingerprint}`;
        const ref = { fingerprint, number: revived.number, url: revived.url };
        await ensureLabels(rendered.labels);
        if (!applied(`${reopenKey}/comment`)) {
          spend();
          await github.createComment(revived.number, `Reopened: still seen at ${when(at)}`);
          record(`${reopenKey}/comment`);
          tally.commented.push(ref);
        }
        spend();
        await github.updateIssue(revived.number, { state: "open", body: rendered.body, labels: rendered.labels });
        state.issues[fingerprint] = openIssue(revived, work.finding.severity, work.finding.firstSeen, work.finding.rootCause);
        record(key);
        tally.updated.push(ref);
        log.info("clerk.issue_reopened", { ...base, ...ref, key, severity: work.finding.severity });
        return;
      }
      await ensureLabels(rendered.labels);
      spend();
      const issue = await github.createIssue({ title: rendered.title, body: rendered.body, labels: rendered.labels });
      const ref = { fingerprint, number: issue.number, url: issue.url };
      state.issues[fingerprint] = openIssue(issue, work.finding.severity, work.finding.firstSeen, work.finding.rootCause);
      record(key);
      tally.created.push(ref);
      log.info("clerk.issue_created", { ...base, ...ref, key, severity: work.finding.severity, title: rendered.title });
      // A grouped root closes the issues it replaces at once, with a one-line note.
      for (const old of replacedBy.get(fingerprint) ?? []) {
        const closeKey = `${tick.id}/close/${String(old.number)}`;
        if (applied(closeKey)) {
          continue;
        }
        spend();
        await github.updateIssue(old.number, { state: "closed", body: `> **Closed by Night Shift:** Grouped into #${String(issue.number)}\n\n${old.body}` });
        record(closeKey);
        tally.closed.push({ fingerprint: readMarkers(old.body)?.fingerprint ?? "", number: old.number, url: old.url });
        log.info("clerk.issue_closed", { ...base, number: old.number, key: closeKey, reason: "grouped" });
      }
      return;
    }

    const ref = { fingerprint, number: work.issue.number, url: work.issue.url };
    if (work.type === "update") {
      const key = `${tick.id}/update/${fingerprint}`;
      if (work.patch !== undefined && !applied(key)) {
        await ensureLabels(work.patch.labels ?? []);
        spend();
        await github.updateIssue(work.issue.number, work.patch);
        record(key);
        tally.updated.push(ref);
        log.info("clerk.issue_updated", { ...base, ...ref, key, severity: work.finding.severity });
      }
      if (work.note !== undefined) {
        // The body is rewritten first. A kill between the two leaves a comment owed, never one too many.
        spend();
        await github.createComment(work.issue.number, changeComment(work.finding, work.note));
        record(work.note.key);
        tally.commented.push(ref);
        log.info("clerk.comment_added", { ...base, ...ref, key: work.note.key });
      }
      return;
    }

    const key = `${tick.id}/close/${String(work.issue.number)}`;
    if (applied(key)) {
      return;
    }
    spend();
    // One write for the reason and the state, so an issue is never closed without saying why.
    await github.updateIssue(work.issue.number, { state: "closed", body: `${work.why}\n\n${work.issue.body}` });
    record(key);
    tally.closed.push(ref);
    log.info("clerk.issue_closed", { ...base, ...ref, key, reason: work.reason });
  };

  const ordered = plan.toSorted((a, b) => a.rank - b.rank);
  for (const [index, work] of ordered.entries()) {
    try {
      await perform(work);
    } catch (error) {
      if (error instanceof WriteBudgetSpent || error instanceof GitHubRateLimitError) {
        tally.stopped = error instanceof WriteBudgetSpent ? "write-budget" : "rate-limit";
        tally.deferred = ordered.length - index;
        const resetAt = error instanceof GitHubRateLimitError ? error.resetAt : undefined;
        log.warn("clerk.stopped", {
          ...base,
          reason: tally.stopped,
          deferred: tally.deferred,
          writes: state.tick.writes,
          ...(resetAt === undefined ? {} : { resetAt: new Date(resetAt).toISOString() }),
        });
        break;
      }
      if (!(error instanceof GitHubError)) {
        throw error;
      }
      // The next tick lists the issues again and sees for itself whether this write happened.
      tally.errors.push(`${work.type} ${work.fingerprint}: ${error.reason}`);
      log.warn("clerk.write_failed", { ...base, work: work.type, fingerprint: work.fingerprint, error: error.reason });
    }
  }

  // Done when every issue of the clean-up was closed; a stop or a failed write leaves it for the next tick.
  if (state.migrated !== true && migrating.every((work) => migrated.has(work.issue.number))) {
    state.migrated = true;
  }
  const closedNumbers = new Set(tally.closed.map((ref) => ref.number));
  const closedAbsent = new Set(
    ordered.flatMap((work) =>
      work.type === "close" && work.reason !== "duplicate" && closedNumbers.has(work.issue.number) ? [work.fingerprint] : [],
    ),
  );
  state.absent = Object.fromEntries(Object.entries(state.absent).filter(([fingerprint]) => !closedAbsent.has(fingerprint)));
  state.issues = Object.fromEntries(Object.entries(state.issues).filter(([fingerprint]) => !closedAbsent.has(fingerprint)));
  store.save(state);

  const open = Object.entries(state.issues)
    .map(([fingerprint, issue]) => ({ fingerprint, number: issue.number, url: issue.url }))
    .sort((a, b) => a.number - b.number);
  /**
   * One write per tick: the heartbeat issue is edited (or created the first time). It counts in the
   * tick's writes but is never refused by the budget, and a failure is only logged: the tick is done.
   */
  const writeHeartbeat = async (): Promise<void> => {
    if (deps.heartbeat === undefined) {
      return;
    }
    const key = `${tick.id}/heartbeat`;
    if (Object.hasOwn(state.applied, key)) {
      return;
    }
    const status =
      tally.errors.length > 0
        ? `degraded (${String(tally.errors.length)} failed write${tally.errors.length === 1 ? "" : "s"})`
        : tally.stopped === undefined
          ? "ok"
          : `degraded (stopped: ${tally.stopped})`;
    const body = heartbeatBody(tick.id, (deps.clock ?? (() => new Date()))(), status, deps.heartbeat);
    try {
      state.tick.writes += 1;
      store.save(state);
      const existing = listed.filter((issue) => issue.title === HEARTBEAT_TITLE).toSorted((a, b) => a.number - b.number)[0];
      if (existing === undefined) {
        await github.ensureLabel(NIGHT_SHIFT_LABEL_SPEC);
        await github.createIssue({ title: HEARTBEAT_TITLE, body, labels: [NIGHT_SHIFT_LABEL] });
      } else {
        await github.updateIssue(existing.number, { body });
      }
      state.applied[key] = at;
      store.save(state);
    } catch (error) {
      if (!(error instanceof GitHubError)) {
        throw error;
      }
      log.warn("clerk.heartbeat_failed", { ...base, error: error.reason });
      tally.errors.push(`heartbeat: ${error.reason}`);
    }
  };

  await writeHeartbeat();
  const result = resultOf(tick.id, "live", true, tally, state.tick.writes, open);
  log.info("clerk.finished", { ...base, ...result });
  return result;
}

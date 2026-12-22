import type { Thresholds } from "../config.ts";
import { makeFinding, type Finding, type Severity } from "../findings.ts";
import {
  ClusterReadError,
  ClusterUnreachableError,
  LOG_WINDOW_SECONDS,
  type ClusterReader,
  type IngressTLS,
  type LogPattern,
  type LogSignals,
  type RawCondition,
  type RawNodeFs,
  type RawContainerStatus,
  type RawCronJob,
  type RawDeployment,
  type RawEvent,
  type RawJob,
  type RawNode,
  type RawPod,
  type RawPVC,
  type RawTermination,
} from "../tools/k8s.ts";
import { personalRun, splitPersonal, userRunFindings, userRunsOf, type UserRun, type UserRunReason } from "./user-runs.ts";

/**
 * The Cluster Scout's rules. Plain code turns what a ClusterReader returned into Findings;
 * no model is involved. Each rule is a pure function of its input and `now`.
 */

export type ClusterFindingKind =
  | "node-not-ready"
  | "node-long-down"
  | "node-pressure"
  | "pod-evicted"
  | "volume-mount-failed"
  | "pod-crashloop"
  | "pod-restarts"
  | "pod-pending"
  | "image-pull"
  | "pvc-usage"
  | "cert-expiring"
  | "tunnel-down"
  | "deployment-degraded"
  | "oom-killed"
  | "user-run-stopped"
  | "user-run-waiting"
  | "refresh-cycle-stopped"
  | "cluster-unreachable"
  | "cluster-read-failed";

export type ClusterThresholds = Pick<
  Thresholds,
  "podRestartsPerHour" | "podPendingMinutes" | "pvcUsagePercent" | "certExpiryDays" | "cronStaleMinutes"
>;

/** A CronJob whose last success is watched. */
export interface WatchedCronJob {
  readonly namespace: string;
  readonly name: string;
  /** The config names this cluster for it, so not finding it here is a finding. Default: false, and a missing one is skipped. */
  readonly required?: boolean;
}

/** Which pods' logs are counted, and for what. The name of a pattern is the kind of its Finding. */
export interface LogSignalWatch {
  readonly selectors: readonly { readonly namespace: string; readonly labelSelector: string }[];
  readonly patterns: readonly LogPattern[];
}

/** What the reader counted in the logs of one selector's pods. */
export interface LogSignalReading {
  readonly namespace: string;
  readonly labelSelector: string;
  readonly result: LogSignals;
}

/** Restart counts by `<namespace>/<pod>/<container>`, as `restartCounts` returns them. */
export type RestartCounts = Readonly<Record<string, number>>;

export interface ClusterCheckContext {
  /** The cluster's name from the config. */
  readonly cluster: string;
  /** The time of the tick. Ages are measured against it and it becomes `firstSeen`. */
  readonly now: Date;
  readonly thresholds: ClusterThresholds;
  /**
   * `restartCounts(pods)` from the tick about one hour ago. A pod only reports its total, so
   * for a pod older than an hour this is the only way to count the last hour's restarts.
   * Without it the restart rule covers pods younger than an hour and skips the rest.
   */
  readonly restartsAnHourAgo?: RestartCounts;
  /** The CronJobs of this cluster to watch. None: CronJobs and Jobs are not read. */
  readonly cronJobs?: readonly WatchedCronJob[];
  /** The log signals to count in this cluster. None: no pod log is read. */
  readonly logSignals?: LogSignalWatch;
  /**
   * Namespaces that start with this are students' (`s-`). Their objects are kept out of every other
   * rule and become `user-run-stopped` / `user-run-waiting` Findings that hold counts only.
   * Without it nothing is treated as a user namespace.
   */
  readonly userNamespacePrefix?: string;
  /** Namespaces whose workloads are all personal (for example `apps`), like a student namespace but not named by a prefix. */
  readonly userNamespaces?: readonly string[];
  /** Namespace globs (`s-*`, `proj-*`) that are personal, in addition to `userNamespacePrefix`. */
  readonly personalNamespacePatterns?: readonly string[];
  /** How far back a stopped user run counts: one tick interval. Default: 30 minutes. */
  readonly userRunWindowMs?: number;
  /** Gets the user runs, with their namespaces. It is for `$DATA_DIR/private` and the webhook, never for a Finding. */
  readonly onUserRuns?: (runs: readonly UserRun[]) => void;
}

/** What one tick read from a cluster. A list that could not be read is left out. */
export interface ClusterSnapshot {
  readonly nodes?: readonly RawNode[] | undefined;
  readonly pods?: readonly RawPod[] | undefined;
  readonly events?: readonly RawEvent[] | undefined;
  readonly pvcs?: readonly RawPVC[] | undefined;
  readonly ingressTLS?: readonly IngressTLS[] | undefined;
  readonly deployments?: readonly RawDeployment[] | undefined;
  /** Left out when CronJobs were not read: a watched CronJob is then not reported as missing. */
  readonly cronJobs?: readonly RawCronJob[] | undefined;
  readonly jobs?: readonly RawJob[] | undefined;
  readonly logSignals?: readonly LogSignalReading[] | undefined;
  /** Filesystem use of the pressured nodes, by node name, where the summary API could be read. */
  readonly nodeFs?: Readonly<Record<string, RawNodeFs>> | undefined;
  /** Pods evicted in the last 24 h in personal namespaces, by node name. Counts only: these pods are not in `pods`. */
  readonly personalEvictions?: Readonly<Record<string, number>> | undefined;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const GIB = 1024 ** 3;

/** A PVC this full is about to stop its pod, whatever the configured threshold is. */
const PVC_CRITICAL_PERCENT = 95;

/** `ErrImagePull` and `ImagePullBackOff` are the same failure seen at different moments. */
const IMAGE_PULL_REASONS = new Set(["ImagePullBackOff", "ErrImagePull", "InvalidImageName"]);

/** An OOM kill is reported for this long after it happened. */
const OOM_WINDOW_MS = 6 * HOUR_MS;
/** What the kernel's OOM killer leaves behind: SIGKILL, so 128 + 9. */
const OOM_EXIT_CODE = 137;

/** A pod whose name or app label says cloudflared, or has `tunnel` as a whole word. */
const TUNNEL_NAME = /cloudflared|(^|[-_.])tunnel([-_.]|$)/i;

function finding(
  context: ClusterCheckContext,
  kind: ClusterFindingKind,
  severity: Severity,
  subject: string,
  detail: string,
): Finding {
  return makeFinding({ cluster: context.cluster, kind, severity, subject, detail, firstSeen: context.now });
}

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : time;
}

/** One line, at most `max` characters: details end up in issue titles and tables. */
function clip(text: string | undefined, max = 240): string {
  const line = (text ?? "").replaceAll(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** `reason: message`, or whichever of the two exists. */
function reasonAndMessage(reason: string | undefined, message: string | undefined): string {
  return [reason, clip(message)].filter((part) => part !== undefined && part !== "").join(": ");
}

function condition(conditions: readonly RawCondition[] | undefined, type: string): RawCondition | undefined {
  return conditions?.find((candidate) => candidate.type === type);
}

// --- nodes ---

/** A node that has been not Ready for longer than this is `node-long-down`: a warning, not a critical every tick. */
const NODE_LONG_DOWN_MS = 7 * DAY_MS;

/**
 * A node whose Ready condition is not `True`. `Unknown` (the kubelet stopped reporting) counts.
 * One down for more than 7 days is `node-long-down` (warning) instead of `node-not-ready` (critical).
 */
export function checkNodes(nodes: readonly RawNode[], context: ClusterCheckContext): Finding[] {
  const findings: Finding[] = [];
  for (const node of nodes) {
    const ready = condition(node.status?.conditions, "Ready");
    if (ready?.status === "True") {
      continue;
    }
    const why =
      ready === undefined
        ? "no Ready condition reported"
        : `Ready is ${ready.status ?? "unset"} (${reasonAndMessage(ready.reason, ready.message) || "no reason given"})`;
    const subject = `node/${node.metadata?.name ?? "unknown"}`;
    const since = parseTime(ready?.lastTransitionTime);
    if (since !== undefined && context.now.getTime() - since > NODE_LONG_DOWN_MS) {
      const date = new Date(since).toISOString().slice(0, 10);
      findings.push(finding(context, "node-long-down", "warning", subject, `node has been down since ${date}; cordon it and remove it from the cluster or bring it back (${why})`));
      continue;
    }
    findings.push(finding(context, "node-not-ready", "critical", subject, why));
  }
  return findings;
}

// --- node pressure ---

const PRESSURE_CONDITIONS = ["DiskPressure", "MemoryPressure", "PIDPressure"] as const;
const EVICTION_WINDOW_MS = DAY_MS;

/** When an Evicted pod was evicted: its newest condition change, else its creation. */
function evictedAt(pod: RawPod): number | undefined {
  const times = (pod.status?.conditions ?? []).map((item) => parseTime(item.lastTransitionTime)).filter((time) => time !== undefined);
  return times.length > 0 ? Math.max(...times) : parseTime(pod.metadata?.creationTimestamp);
}

/** Pods evicted on `node` in the last 24 h (`status.reason` Evicted). */
function evictedOn(pods: readonly RawPod[], node: string, context: ClusterCheckContext): RawPod[] {
  return pods.filter((pod) => {
    const at = evictedAt(pod);
    return pod.status?.reason === "Evicted" && pod.spec?.nodeName === node && at !== undefined && context.now.getTime() - at <= EVICTION_WINDOW_MS;
  });
}

function utc(time: number): string {
  return `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function gb(bytes: number): string {
  return String(Math.round(bytes / 1e9));
}

/**
 * One critical `node-pressure` per node whose DiskPressure, MemoryPressure or PIDPressure is True: the
 * kubelet evicts pods and refuses new ones. The detail names the conditions and since when, the node's
 * filesystem use when the summary API was readable, and how many pods were evicted there in 24 h
 * (personal namespaces counted only). The other evicted pods become `pod-evicted` findings, its symptoms.
 */
export function checkNodePressure(
  nodes: readonly RawNode[],
  pods: readonly RawPod[],
  context: ClusterCheckContext,
  extra: { readonly nodeFs?: ClusterSnapshot["nodeFs"]; readonly personalEvictions?: ClusterSnapshot["personalEvictions"] } = {},
): Finding[] {
  const findings: Finding[] = [];
  for (const node of nodes) {
    const name = node.metadata?.name ?? "unknown";
    const pressed = PRESSURE_CONDITIONS.flatMap((type) => {
      const found = condition(node.status?.conditions, type);
      return found?.status === "True" ? [found] : [];
    });
    if (pressed.length === 0) {
      continue;
    }
    const since = pressed
      .map((item) => {
        const time = parseTime(item.lastTransitionTime);
        return `${item.type ?? "pressure"} since ${time === undefined ? "an unknown time" : utc(time)}`;
      })
      .join(", ");
    const fs = extra.nodeFs?.[name];
    const usage = fs === undefined ? "" : `; filesystem ${gb(fs.usedBytes)} of ${gb(fs.capacityBytes)} GB used (${String(Math.round((fs.usedBytes / fs.capacityBytes) * 100))}%)`;
    const evicted = evictedOn(pods, name, context);
    const personal = extra.personalEvictions?.[name] ?? 0;
    const total = evicted.length + personal;
    const count = `${plural(total, "pod")} evicted on this node in the last 24 h${personal > 0 ? ` (${String(personal)} personal)` : ""}`;
    const workloads = [...new Set(evicted.map((pod) => workloadSubject(pod)))].toSorted((a, b) => a.localeCompare(b));
    findings.push({
      ...finding(context, "node-pressure", "critical", `node/${name}/pressure`, `${since}${usage}; ${count}`),
      affects: workloads,
    });
  }
  return findings;
}

/** Evicted pods of the last 24 h that the split took out of `rest` (personal and student namespaces), counted by node. */
function personalEvictionCounts(all: readonly RawPod[], rest: readonly RawPod[], context: ClusterCheckContext): Record<string, number> {
  const kept = new Set(rest);
  const counts: Record<string, number> = {};
  for (const pod of all.filter((item) => !kept.has(item))) {
    const node = pod.spec?.nodeName;
    if (node !== undefined && evictedOn([pod], node, context).length > 0) {
      counts[node] = (counts[node] ?? 0) + 1;
    }
  }
  return counts;
}

/** The evicted pods of pressured nodes: symptoms of `node-pressure`, one per workload. */
function evictedFindings(nodes: readonly RawNode[], pods: readonly RawPod[], context: ClusterCheckContext): Finding[] {
  const pressured = new Set(
    nodes.filter((node) => PRESSURE_CONDITIONS.some((type) => condition(node.status?.conditions, type)?.status === "True")).map((node) => node.metadata?.name ?? "unknown"),
  );
  const groups = new Map<string, { node: string; count: number }>();
  for (const node of pressured) {
    for (const pod of evictedOn(pods, node, context)) {
      const subject = workloadSubject(pod);
      const group = groups.get(subject) ?? { node, count: 0 };
      group.count += 1;
      groups.set(subject, group);
    }
  }
  return [...groups]
    .toSorted((a, b) => a[0].localeCompare(b[0]))
    .map(([subject, { node, count }]) => ({
      ...finding(context, "pod-evicted", "warning", subject, `${plural(count, "pod")} evicted from ${node} in the last 24 h (node pressure)`),
      node,
    }));
}

// --- pods ---

function podNamespace(pod: RawPod): string {
  return pod.metadata?.namespace ?? "default";
}

function podName(pod: RawPod): string {
  return pod.metadata?.name ?? "unknown";
}

function containerStatuses(pod: RawPod): RawContainerStatus[] {
  return [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
}

/**
 * What a pod problem is filed under. A Deployment's pods get a new name on every rollout and
 * restart, so the subject is the workload: the same broken Deployment keeps one fingerprint.
 * StatefulSet and bare pods keep their own name, which is stable.
 */
export function workloadSubject(pod: RawPod): string {
  const namespace = podNamespace(pod);
  const owner = pod.metadata?.ownerReferences?.[0];
  if (owner?.name !== undefined) {
    if (owner.kind === "ReplicaSet") {
      const hash = pod.metadata?.labels?.["pod-template-hash"];
      return hash !== undefined && owner.name.endsWith(`-${hash}`)
        ? `deployment/${namespace}/${owner.name.slice(0, -(hash.length + 1))}`
        : `replicaset/${namespace}/${owner.name}`;
    }
    if (owner.kind === "DaemonSet" || owner.kind === "Job") {
      return `${owner.kind.toLowerCase()}/${namespace}/${owner.name}`;
    }
  }
  return `pod/${namespace}/${podName(pod)}`;
}

/** Pods that are done or going away are nobody's problem. */
function isLive(pod: RawPod): boolean {
  const phase = pod.status?.phase;
  return phase !== "Succeeded" && phase !== "Failed" && pod.metadata?.deletionTimestamp === undefined;
}

function isReady(pod: RawPod): boolean {
  return condition(pod.status?.conditions, "Ready")?.status === "True";
}

export function isTunnelPod(pod: RawPod): boolean {
  const labels = pod.metadata?.labels ?? {};
  const names = [pod.metadata?.name, labels.app, labels["app.kubernetes.io/name"], labels["k8s-app"]];
  if (names.some((name) => name !== undefined && TUNNEL_NAME.test(name))) {
    return true;
  }
  return (pod.spec?.containers ?? []).some((container) => container.image?.includes("cloudflared") === true);
}

function waitingWith(pod: RawPod, wanted: (reason: string) => boolean): RawContainerStatus | undefined {
  return containerStatuses(pod).find((status) => {
    const reason = status.state?.waiting?.reason;
    return reason !== undefined && wanted(reason);
  });
}

function describeWaiting(status: RawContainerStatus): string {
  const waiting = status.state?.waiting;
  return `container ${status.name ?? "unknown"}: ${reasonAndMessage(waiting?.reason, waiting?.message)}`;
}

/** Out of memory by reason (`OOMKilled`, exit 137 with an OOM reason) or by message ("container init was OOM-killed"). */
function isOomTermination(termination: RawTermination | undefined): boolean {
  if (termination === undefined) {
    return false;
  }
  return (
    termination.reason === "OOMKilled" ||
    (termination.exitCode === OOM_EXIT_CODE && /oom/i.test(termination.reason ?? "")) ||
    /OOM-killed|out of memory/i.test(termination.message ?? "")
  );
}

function describeLastExit(status: RawContainerStatus): string {
  const last = status.lastState?.terminated ?? status.state?.terminated;
  if (last === undefined) {
    return "";
  }
  const exit = last.exitCode === undefined ? "" : `exit code ${String(last.exitCode)}`;
  return `, last exit: ${[last.reason, exit].filter((part) => part !== undefined && part !== "").join(", ")}`;
}

function eventTime(event: RawEvent): number {
  return parseTime(event.lastTimestamp) ?? parseTime(event.eventTime) ?? parseTime(event.firstTimestamp) ?? 0;
}

function latestWarning(pod: RawPod, events: readonly RawEvent[]): RawEvent | undefined {
  return events
    .filter(
      (event) =>
        event.type === "Warning" &&
        event.involvedObject?.kind === "Pod" &&
        event.involvedObject.name === podName(pod) &&
        (event.involvedObject.namespace ?? "default") === podNamespace(pod),
    )
    .reduce<RawEvent | undefined>(
      (latest, event) => (latest === undefined || eventTime(event) >= eventTime(latest) ? event : latest),
      undefined,
    );
}

/** Why a pod is Pending: the scheduler's verdict, else the newest warning event, else what a container waits for. */
function pendingReason(pod: RawPod, events: readonly RawEvent[]): string {
  const scheduled = condition(pod.status?.conditions, "PodScheduled");
  if (scheduled !== undefined && scheduled.status !== "True") {
    return reasonAndMessage(scheduled.reason ?? "Unschedulable", scheduled.message);
  }
  const waiting = waitingWith(pod, () => true);
  const warning = latestWarning(pod, events);
  if (warning !== undefined) {
    const event = reasonAndMessage(warning.reason, warning.message);
    const reason = waiting?.state?.waiting?.reason;
    return reason === undefined ? event : `${reason} (${event})`;
  }
  return waiting === undefined ? "no reason reported" : describeWaiting(waiting);
}

/** Restart counts to keep for a later tick: pass them back as `restartsAnHourAgo` an hour on. */
export function restartCounts(pods: readonly RawPod[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const pod of pods) {
    for (const status of containerStatuses(pod)) {
      counts[`${podNamespace(pod)}/${podName(pod)}/${status.name ?? "unknown"}`] = status.restartCount ?? 0;
    }
  }
  return counts;
}

/**
 * Restarts of one pod within the last hour, or undefined when that cannot be known:
 * the pod is older than an hour and there is no earlier count to subtract.
 */
function restartsInLastHour(pod: RawPod, context: ClusterCheckContext): number | undefined {
  const created = parseTime(pod.metadata?.creationTimestamp);
  const young = created !== undefined && context.now.getTime() - created <= HOUR_MS;
  let total: number | undefined;
  for (const status of containerStatuses(pod)) {
    const count = status.restartCount ?? 0;
    const before = context.restartsAnHourAgo?.[`${podNamespace(pod)}/${podName(pod)}/${status.name ?? "unknown"}`];
    if (young) {
      total = (total ?? 0) + count;
    } else if (before !== undefined) {
      // A count that went down means the container was replaced: all of its restarts are new.
      total = (total ?? 0) + (count >= before ? count - before : count);
    }
  }
  return total;
}

interface PodProblem {
  readonly kind: ClusterFindingKind;
  readonly severity: Severity;
  readonly subject: string;
  readonly pod: string;
  readonly detail: string;
  readonly node?: string | undefined;
}

/** The generic pod rules, for one pod. At most one of crash loop and restarts, and Pending only when nothing else explains it. */
function podProblems(pod: RawPod, events: readonly RawEvent[], context: ClusterCheckContext): PodProblem[] {
  const problems: PodProblem[] = [];
  const add = (kind: ClusterFindingKind, severity: Severity, detail: string): void => {
    problems.push({ kind, severity, subject: workloadSubject(pod), pod: podName(pod), detail, node: pod.spec?.nodeName });
  };

  const pulling = waitingWith(pod, (reason) => IMAGE_PULL_REASONS.has(reason));
  if (pulling !== undefined) {
    add("image-pull", "warning", `${describeWaiting(pulling)} (image ${pulling.image ?? "unknown"})`);
  }

  const crashing = waitingWith(pod, (reason) => reason === "CrashLoopBackOff");
  if (crashing !== undefined) {
    const restarts = plural(crashing.restartCount ?? 0, "restart");
    const detail = `container ${crashing.name ?? "unknown"}: CrashLoopBackOff, ${restarts}${describeLastExit(crashing)}`;
    // An OOM kill is the more specific cause of the loop: report it instead of the loop.
    const killed = crashing.lastState?.terminated ?? crashing.state?.terminated;
    add(isOomTermination(killed) ? "oom-killed" : "pod-crashloop", "critical", detail);
  } else {
    const restarts = restartsInLastHour(pod, context);
    if (restarts !== undefined && restarts > context.thresholds.podRestartsPerHour) {
      const worst = containerStatuses(pod).reduce<RawContainerStatus | undefined>(
        (most, status) => ((status.restartCount ?? 0) > (most?.restartCount ?? 0) ? status : most),
        undefined,
      );
      const exit = worst === undefined ? "" : describeLastExit(worst);
      add("pod-restarts", "warning", `${plural(restarts, "restart")} in the last hour${exit}`);
    }
  }

  if (pod.status?.phase === "Pending" && pulling === undefined && crashing === undefined) {
    const created = parseTime(pod.metadata?.creationTimestamp);
    const minutes = created === undefined ? undefined : (context.now.getTime() - created) / 60_000;
    if (minutes !== undefined && minutes > context.thresholds.podPendingMinutes) {
      add("pod-pending", "warning", `Pending for ${String(Math.floor(minutes))} min: ${pendingReason(pod, events)}`);
    }
  }
  return problems;
}

/** Why a tunnel pod is not Ready, in a few words. */
function notReadyReason(pod: RawPod, events: readonly RawEvent[]): string {
  const waiting = waitingWith(pod, () => true);
  if (waiting !== undefined) {
    return describeWaiting(waiting);
  }
  if (pod.status?.phase === "Pending") {
    return `Pending: ${pendingReason(pod, events)}`;
  }
  const ready = condition(pod.status?.conditions, "Ready");
  return reasonAndMessage(ready?.reason, ready?.message) || `phase ${pod.status?.phase ?? "unknown"}`;
}

/**
 * Tunnel workloads (cloudflared) with a pod that is not Ready. The sites answer through the
 * tunnel, so this is critical at once and replaces the generic pod rules for these pods.
 */
function tunnelFindings(pods: readonly RawPod[], events: readonly RawEvent[], context: ClusterCheckContext): Finding[] {
  const workloads = new Map<string, { total: number; down: string[] }>();
  for (const pod of pods) {
    const subject = workloadSubject(pod);
    const workload = workloads.get(subject) ?? { total: 0, down: [] };
    workload.total += 1;
    if (!isReady(pod)) {
      workload.down.push(`pod ${podName(pod)}: ${notReadyReason(pod, events)}`);
    }
    workloads.set(subject, workload);
  }
  const findings: Finding[] = [];
  for (const [subject, { total, down }] of workloads) {
    const first = down[0];
    if (first !== undefined) {
      const more = down.length > 1 ? ` (and ${plural(down.length - 1, "more pod")})` : "";
      const ready = `${String(total - down.length)} of ${plural(total, "tunnel pod")} Ready`;
      findings.push(finding(context, "tunnel-down", "critical", subject, `${ready}; ${first}${more}`));
    }
  }
  return findings;
}

function byName(a: RawPod, b: RawPod): number {
  return `${podNamespace(a)}/${podName(a)}`.localeCompare(`${podNamespace(b)}/${podName(b)}`);
}

/**
 * Crash loops, restarts over the threshold, pods Pending too long, image-pull failures and
 * tunnel pods that are not Ready. Pods of one workload with the same problem make one Finding.
 */
export function checkPods(
  pods: readonly RawPod[],
  events: readonly RawEvent[],
  context: ClusterCheckContext,
): Finding[] {
  const live = pods.filter(isLive).sort(byName);
  const tunnels = live.filter(isTunnelPod);
  const others = live.filter((pod) => !isTunnelPod(pod));

  const groups = new Map<string, PodProblem[]>();
  for (const problem of others.flatMap((pod) => podProblems(pod, events, context))) {
    const key = JSON.stringify([problem.kind, problem.subject]);
    groups.set(key, [...(groups.get(key) ?? []), problem]);
  }

  const findings = tunnelFindings(tunnels, events, context);
  for (const group of groups.values()) {
    const first = group[0];
    if (first !== undefined) {
      const more = group.length > 1 ? ` (and ${plural(group.length - 1, "more pod")})` : "";
      const made = finding(context, first.kind, first.severity, first.subject, `pod ${first.pod}: ${first.detail}${more}`);
      findings.push(first.node === undefined || first.node === "" ? made : { ...made, node: first.node });
    }
  }
  return findings;
}

// --- volume mounts ---

const MOUNT_FAILURE_REASONS = new Set(["FailedMount", "FailedAttachVolume"]);
/** A mount failure counts while its event was repeated within this long. */
const MOUNT_FAILURE_WINDOW_MS = HOUR_MS;

/** The CSI driver a mount failure names, in words: `Longhorn` for its device path or driver name, else the driver's own name, else `CSI`. */
function driverOf(message: string): string {
  if (/longhorn/i.test(message)) {
    return "Longhorn";
  }
  return /driver name ([\w.-]+)/i.exec(message)?.[1] ?? /\b(?:csi driver|driver) ([\w.-]+\.[\w.-]+)/i.exec(message)?.[1] ?? "CSI";
}

/** The short reason at the end of a mount error, without volume ids. */
function mountReason(message: string): string {
  const known = /already mounted or mount point busy/i.exec(message)?.[0];
  if (known !== undefined) {
    return known.toLowerCase();
  }
  const desc = /desc = (.*)$/s.exec(message)?.[1] ?? message;
  return clip(desc.replaceAll(/pvc-[\w-]+/g, "<volume>"), 100);
}

/** `2 days`, `5 hours`, `12 minutes`. */
function spanOf(ms: number): string {
  if (ms >= DAY_MS) {
    return plural(Math.floor(ms / DAY_MS), "day");
  }
  if (ms >= HOUR_MS) {
    return plural(Math.floor(ms / HOUR_MS), "hour");
  }
  return plural(Math.max(1, Math.floor(ms / MINUTE_MS)), "minute");
}

/**
 * Pods whose events say a volume cannot be mounted or attached (FailedMount, FailedAttachVolume),
 * grouped per node and CSI driver: one critical `volume-mount-failed` of subject `node/<node>/volumes`
 * (a second driver on the same node gets `/<driver>` added). Counts and the short reason only;
 * `affects` names the workloads of those pods so the Diagnostician can make this their root.
 */
export function checkVolumeMounts(pods: readonly RawPod[], events: readonly RawEvent[], context: ClusterCheckContext): Finding[] {
  const groups = new Map<string, { node: string; driver: string; pods: Set<string>; workloads: Set<string>; failures: number; first: number; reasons: Map<string, number> }>();
  for (const pod of pods.filter(isLive).sort(byName)) {
    const node = pod.spec?.nodeName;
    if (node === undefined || node === "") {
      continue;
    }
    for (const event of events) {
      const message = event.message ?? "";
      const last = eventTime(event);
      if (
        event.type !== "Warning" ||
        event.reason === undefined ||
        !MOUNT_FAILURE_REASONS.has(event.reason) ||
        event.involvedObject?.kind !== "Pod" ||
        event.involvedObject.name !== podName(pod) ||
        (event.involvedObject.namespace ?? "default") !== podNamespace(pod) ||
        context.now.getTime() - last > MOUNT_FAILURE_WINDOW_MS
      ) {
        continue;
      }
      const driver = driverOf(message);
      const key = JSON.stringify([node, driver]);
      const group = groups.get(key) ?? { node, driver, pods: new Set<string>(), workloads: new Set<string>(), failures: 0, first: Infinity, reasons: new Map<string, number>() };
      group.pods.add(`${podNamespace(pod)}/${podName(pod)}`);
      group.workloads.add(workloadSubject(pod));
      const count = Math.max(1, event.count ?? 1);
      group.failures += count;
      group.first = Math.min(group.first, parseTime(event.firstTimestamp) ?? last);
      const reason = mountReason(message);
      group.reasons.set(reason, (group.reasons.get(reason) ?? 0) + count);
      groups.set(key, group);
    }
  }
  const findings: Finding[] = [];
  const perNode = new Map<string, number>();
  for (const group of [...groups.values()].sort((a, b) => b.failures - a.failures || a.driver.localeCompare(b.driver))) {
    const seen = perNode.get(group.node) ?? 0;
    perNode.set(group.node, seen + 1);
    const subject = seen === 0 ? `node/${group.node}/volumes` : `node/${group.node}/volumes/${group.driver.toLowerCase()}`;
    const reason = [...group.reasons].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "no reason given";
    const span = Number.isFinite(group.first) ? ` for ${spanOf(context.now.getTime() - group.first)}` : "";
    const detail = `${plural(group.pods.size, "pod")} on ${group.node} cannot mount ${group.driver} volumes${span} (${plural(group.failures, "failure")}): ${reason}`;
    findings.push({ ...finding(context, "volume-mount-failed", "critical", subject, detail), affects: [...group.workloads].sort((a, b) => a.localeCompare(b)) });
  }
  return findings;
}

// --- OOM kills ---

interface OomKill {
  readonly subject: string;
  readonly pod: string;
  readonly container: string;
  readonly at: number;
  readonly termination: RawTermination;
  readonly restarts: number;
}

function isOomKill(termination: RawTermination | undefined): termination is RawTermination {
  return termination !== undefined && (termination.reason === "OOMKilled" || termination.exitCode === OOM_EXIT_CODE);
}

/** The OOM kills of one pod within the window. A kill without a time is skipped: it cannot be placed in the window. */
function oomKills(pod: RawPod, context: ClusterCheckContext): OomKill[] {
  const now = context.now.getTime();
  const kills: OomKill[] = [];
  for (const status of containerStatuses(pod)) {
    // `lastState` is the run before the current one. `state` is terminated while a container waits for its restart, or for good.
    for (const termination of [status.lastState?.terminated, status.state?.terminated]) {
      const at = parseTime(termination?.finishedAt);
      if (isOomKill(termination) && at !== undefined && at <= now && now - at <= OOM_WINDOW_MS) {
        kills.push({
          subject: workloadSubject(pod),
          pod: podName(pod),
          container: status.name ?? "unknown",
          at,
          termination,
          restarts: status.restartCount ?? 0,
        });
      }
    }
  }
  return kills;
}

/**
 * Containers the kernel killed for memory in the last 6 hours: the last termination's reason is
 * `OOMKilled` or its exit code is 137. Every pod counts, also one that is Ready again, because the
 * kill says the memory limit is too low for what the pod was doing. One Finding per workload,
 * about its newest kill.
 */
export function checkOomKills(pods: readonly RawPod[], context: ClusterCheckContext): Finding[] {
  const groups = new Map<string, OomKill[]>();
  for (const kill of [...pods].sort(byName).flatMap((pod) => oomKills(pod, context))) {
    groups.set(kill.subject, [...(groups.get(kill.subject) ?? []), kill]);
  }
  const findings: Finding[] = [];
  for (const [subject, kills] of groups) {
    const [head, ...tail] = kills;
    if (head === undefined) {
      continue;
    }
    const newest = tail.reduce((latest, kill) => (kill.at > latest.at ? kill : latest), head);
    const others = new Set(kills.map((kill) => kill.pod)).size - 1;
    const exit = newest.termination.exitCode === undefined ? "" : ` (exit code ${String(newest.termination.exitCode)})`;
    const more = others > 0 ? ` (and ${plural(others, "more pod")})` : "";
    findings.push(
      finding(
        context,
        "oom-killed",
        "warning",
        subject,
        `pod ${newest.pod}: container ${newest.container}: ${newest.termination.reason ?? "killed"}${exit} at ${new Date(newest.at).toISOString()}, ` +
          `${plural(newest.restarts, "restart")}${more}`,
      ),
    );
  }
  return findings;
}

// --- Deployments ---

/**
 * Deployments with fewer replicas available than asked for. Critical when none is available.
 * A Deployment scaled to zero asks for nothing and is left alone.
 */
export function checkDeployments(deployments: readonly RawDeployment[], context: ClusterCheckContext): Finding[] {
  const findings: Finding[] = [];
  for (const deployment of deployments) {
    const desired = deployment.spec?.replicas ?? 1;
    const available = deployment.status?.availableReplicas ?? 0;
    if (desired <= 0 || available >= desired || deployment.metadata?.deletionTimestamp !== undefined) {
      continue;
    }
    const ready = deployment.status?.readyReplicas ?? 0;
    const updated = deployment.status?.updatedReplicas ?? 0;
    const unavailable = condition(deployment.status?.conditions, "Available");
    const stuck = condition(deployment.status?.conditions, "Progressing");
    const why = [unavailable, stuck]
      .filter((entry) => entry !== undefined && entry.status !== "True")
      .map((entry) => reasonAndMessage(entry?.reason, entry?.message))
      .filter((text) => text !== "")
      .join("; ");
    findings.push(
      finding(
        context,
        "deployment-degraded",
        available === 0 ? "critical" : "warning",
        `deployment/${deployment.metadata?.namespace ?? "default"}/${deployment.metadata?.name ?? "unknown"}`,
        `${String(available)} of ${plural(desired, "replica")} available (${String(ready)} ready, ${String(updated)} updated)${why === "" ? "" : `: ${why}`}`,
      ),
    );
  }
  return findings;
}

// --- CronJobs ---

function ownedBy(meta: { ownerReferences?: { kind?: string; name?: string }[] } | undefined, kind: string, name: string): boolean {
  return meta?.ownerReferences?.some((owner) => owner.kind === kind && owner.name === name) === true;
}

function newest<T>(items: readonly T[], time: (item: T) => number | undefined): T | undefined {
  return items.reduce<T | undefined>((latest, item) => (latest === undefined || (time(item) ?? 0) >= (time(latest) ?? 0) ? item : latest), undefined);
}

/** A container of the pod that ended with an error, and how. */
function failedExit(pod: RawPod): string | undefined {
  for (const status of containerStatuses(pod)) {
    const ended = status.state?.terminated ?? status.lastState?.terminated;
    if (ended?.exitCode !== undefined && ended.exitCode !== 0) {
      return `${ended.reason ?? "Error"}, exit code ${String(ended.exitCode)}`;
    }
  }
  return undefined;
}

/** Why the newest Job of a CronJob has not succeeded, read from its newest pod: image pull, an exit code, or why it is Pending. */
function newestJobReason(
  cronJob: RawCronJob,
  jobs: readonly RawJob[] | undefined,
  pods: readonly RawPod[] | undefined,
  events: readonly RawEvent[],
): string {
  if (jobs === undefined || pods === undefined) {
    return "its Jobs and their pods could not be read";
  }
  const namespace = cronJob.metadata?.namespace ?? "default";
  const owned = jobs.filter(
    (job) => (job.metadata?.namespace ?? "default") === namespace && ownedBy(job.metadata, "CronJob", cronJob.metadata?.name ?? ""),
  );
  const job = newest(owned, (candidate) => parseTime(candidate.status?.startTime) ?? parseTime(candidate.metadata?.creationTimestamp));
  const jobName = job?.metadata?.name;
  if (job === undefined || jobName === undefined) {
    return "none of its Jobs is left to look at";
  }
  const pod = newest(
    pods.filter((candidate) => podNamespace(candidate) === namespace && ownedBy(candidate.metadata, "Job", jobName)),
    (candidate) => parseTime(candidate.metadata?.creationTimestamp),
  );
  if (pod === undefined) {
    const failed = job.status?.conditions?.find((entry) => entry.type === "Failed" && entry.status === "True");
    const state = failed === undefined ? "has no pod to look at" : `failed (${failed.reason ?? "no reason given"}) and has no pod to look at`;
    return `newest Job ${jobName} ${state}`;
  }
  const pulling = waitingWith(pod, (reason) => IMAGE_PULL_REASONS.has(reason));
  const waiting = waitingWith(pod, () => true);
  const exit = failedExit(pod);
  let reason: string;
  if (pulling !== undefined) {
    reason = `${pulling.state?.waiting?.reason ?? "ImagePullBackOff"} (image ${pulling.image ?? "unknown"})`;
  } else if (exit !== undefined) {
    reason = exit;
  } else if (pod.status?.phase === "Pending") {
    reason = `Pending: ${pendingReason(pod, events)}`;
  } else if (waiting !== undefined) {
    reason = describeWaiting(waiting);
  } else {
    reason = `phase ${pod.status?.phase ?? "unknown"}`;
  }
  return `newest Job ${jobName}, pod ${podName(pod)}: ${reason}`;
}

/**
 * The watched CronJobs that no longer do their work: suspended, or with no successful run for
 * more than `cronStaleMinutes`. For a stale one the detail says why, from the pod of its newest Job.
 * A CronJob that never succeeded is counted from when it was made. `jobs` or `pods` undefined
 * means that list was not read: the detail then says so, and gives no reason.
 */
export function checkCronJobs(
  cronJobs: readonly RawCronJob[],
  jobs: readonly RawJob[] | undefined,
  pods: readonly RawPod[] | undefined,
  events: readonly RawEvent[],
  context: ClusterCheckContext,
): Finding[] {
  const now = context.now.getTime();
  const limit = context.thresholds.cronStaleMinutes;
  const findings: Finding[] = [];
  for (const watched of context.cronJobs ?? []) {
    const subject = `cronjob/${watched.namespace}/${watched.name}`;
    const cronJob = cronJobs.find(
      (candidate) => (candidate.metadata?.namespace ?? "default") === watched.namespace && candidate.metadata?.name === watched.name,
    );
    if (cronJob === undefined) {
      if (watched.required === true) {
        findings.push(finding(context, "refresh-cycle-stopped", "warning", subject, "the CronJob is not in the cluster"));
      }
      continue;
    }
    const succeeded = parseTime(cronJob.status?.lastSuccessfulTime);
    const since = succeeded ?? parseTime(cronJob.metadata?.creationTimestamp);
    const minutes = since === undefined ? undefined : Math.floor((now - since) / MINUTE_MS);
    const stale = minutes === undefined || minutes > limit;
    const last = succeeded === undefined ? "it has never succeeded" : `last success ${new Date(succeeded).toISOString()}`;
    if (cronJob.spec?.suspend === true) {
      findings.push(finding(context, "refresh-cycle-stopped", "warning", subject, `the CronJob is suspended (spec.suspend is true); ${last}`));
    } else if (stale) {
      const gap = minutes === undefined ? "no successful run" : `no successful run for ${String(minutes)} min`;
      const detail = `${gap} (limit ${String(limit)} min); ${last}; ${newestJobReason(cronJob, jobs, pods, events)}`;
      findings.push(finding(context, "refresh-cycle-stopped", "warning", subject, detail));
    }
  }
  return findings;
}

// --- log signals ---

/** `logs/<namespace>/<label selector>`: the pods whose logs were counted. */
export function logSubject(namespace: string, labelSelector: string): string {
  return `logs/${namespace}/${labelSelector}`;
}

/**
 * One warning per pattern that showed in the logs of a selector's pods. The Finding's kind is the
 * pattern's name. It carries the count and the times of the first and the last line, and nothing
 * of the lines themselves: they can hold a student's login.
 */
export function checkLogSignals(readings: readonly LogSignalReading[], context: ClusterCheckContext): Finding[] {
  const window = `${String(Math.round(LOG_WINDOW_SECONDS / 60))} min`;
  const findings: Finding[] = [];
  for (const { namespace, labelSelector, result } of readings) {
    for (const signal of result.signals) {
      if (signal.count <= 0) {
        continue;
      }
      const times = signal.firstAt === undefined || signal.lastAt === undefined ? "" : `, first ${signal.firstAt}, last ${signal.lastAt}`;
      findings.push(
        makeFinding({
          cluster: context.cluster,
          kind: signal.name,
          severity: "warning",
          subject: logSubject(namespace, labelSelector),
          detail:
            `${plural(signal.count, "log line")} in the last ${window} matched ${signal.name}${times} ` +
            `(${plural(result.pods, "pod")}, ${plural(result.lines, "line")} read)`,
          firstSeen: context.now,
        }),
      );
    }
  }
  return findings;
}

// --- PVCs ---

function gib(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GiB`;
}

/** PVCs over the usage threshold. A PVC without `usage` (no metrics) is skipped, not guessed at. */
export function checkPVCs(pvcs: readonly RawPVC[], context: ClusterCheckContext): Finding[] {
  const findings: Finding[] = [];
  for (const pvc of pvcs) {
    const usage = pvc.usage;
    if (usage === undefined || !(usage.capacityBytes > 0) || !(usage.usedBytes >= 0)) {
      continue;
    }
    const percent = (usage.usedBytes / usage.capacityBytes) * 100;
    if (percent > context.thresholds.pvcUsagePercent) {
      findings.push(
        finding(
          context,
          "pvc-usage",
          percent >= PVC_CRITICAL_PERCENT ? "critical" : "warning",
          `pvc/${pvc.metadata?.namespace ?? "default"}/${pvc.metadata?.name ?? "unknown"}`,
          `${percent.toFixed(0)}% used (${gib(usage.usedBytes)} of ${gib(usage.capacityBytes)})`,
        ),
      );
    }
  }
  return findings;
}

// --- TLS ---

/** Certificates that expire within the threshold (warning) or already have (critical). Unknown expiry is skipped. */
export function checkCertificates(ingressTLS: readonly IngressTLS[], context: ClusterCheckContext): Finding[] {
  const findings: Finding[] = [];
  for (const tls of ingressTLS) {
    const notAfter = parseTime(tls.notAfter);
    if (notAfter === undefined) {
      continue;
    }
    const days = (notAfter - context.now.getTime()) / DAY_MS;
    if (days > context.thresholds.certExpiryDays) {
      continue;
    }
    const when = new Date(notAfter).toISOString();
    const expiry =
      days <= 0
        ? `expired ${plural(Math.floor(-days), "day")} ago (${when})`
        : `expires in ${plural(Math.floor(days), "day")} (${when})`;
    const hosts = tls.hosts.length > 0 ? ` for ${tls.hosts.join(", ")}` : "";
    const used = tls.ingresses.length > 0 ? `; served by ingress ${tls.ingresses.join(", ")}` : "";
    const subject =
      tls.certificate === undefined
        ? `tls/${tls.namespace}/${tls.secretName ?? tls.ingresses[0] ?? "unknown"}`
        : `certificate/${tls.namespace}/${tls.certificate}`;
    findings.push(
      finding(context, "cert-expiring", days <= 0 ? "critical" : "warning", subject, `${expiry}${hosts}${used}`),
    );
  }
  return findings;
}

// --- one cluster ---

/** How a generic finding of a personal workload is told in the private run, and which public count it joins. */
const PERSONAL_REASONS: Readonly<Partial<Record<ClusterFindingKind, UserRunReason>>> = {
  "image-pull": "image pull failing",
  "pod-crashloop": "crash-looping",
  "oom-killed": "OOMKilled",
  "pod-pending": "pending too long",
  "deployment-degraded": "deployment degraded",
  "pod-restarts": "restarting often",
};

/**
 * The generic pod, OOM and Deployment rules over personal workloads, as private runs. The Findings
 * the rules make name the workload, so they are never returned: only the run (private) is kept,
 * and any kind that has no count is dropped.
 */
function personalRuns(snapshot: ClusterSnapshot, context: ClusterCheckContext): UserRun[] {
  const pods = snapshot.pods ?? [];
  const podFindings = checkPods(pods, snapshot.events ?? [], context);
  const seen = new Set(podFindings.map((found) => found.fingerprint));
  const found = [...podFindings, ...checkOomKills(pods, context).filter((item) => !seen.has(item.fingerprint)), ...checkDeployments(snapshot.deployments ?? [], context)];
  const runs = new Map<string, UserRun>();
  for (const item of found) {
    const reason = PERSONAL_REASONS[item.kind as ClusterFindingKind];
    const [, namespace, ...name] = item.subject.split("/");
    if (reason !== undefined && namespace !== undefined && name.length > 0) {
      const run = personalRun(context.cluster, context.now, namespace, name.join("/"), item.kind === "pod-pending" ? "user-run-waiting" : "user-run-stopped", reason, item.detail);
      runs.set(run.key, run);
    }
  }
  return [...runs.values()];
}

/** Every rule over one snapshot. */
export function clusterFindings(snapshot: ClusterSnapshot, context: ClusterCheckContext): Finding[] {
  const pods = snapshot.pods ?? [];
  const events = snapshot.events ?? [];
  const podFindings = checkPods(pods, events, context);
  // A crash-looping pod killed for memory is already an oom-killed finding of its workload.
  const seen = new Set(podFindings.map((found) => found.fingerprint));
  return [
    ...checkNodes(snapshot.nodes ?? [], context),
    ...checkNodePressure(snapshot.nodes ?? [], pods, context, { nodeFs: snapshot.nodeFs, personalEvictions: snapshot.personalEvictions }),
    ...evictedFindings(snapshot.nodes ?? [], pods, context),
    ...podFindings,
    ...checkVolumeMounts(pods, events, context),
    ...checkOomKills(pods, context).filter((found) => !seen.has(found.fingerprint)),
    ...checkDeployments(snapshot.deployments ?? [], context),
    ...(snapshot.cronJobs === undefined ? [] : checkCronJobs(snapshot.cronJobs, snapshot.jobs, snapshot.pods, events, context)),
    ...checkLogSignals(snapshot.logSignals ?? [], context),
    ...checkPVCs(snapshot.pvcs ?? [], context),
    ...checkCertificates(snapshot.ingressTLS ?? [], context),
  ];
}

interface FailedRead {
  readonly what: string;
  readonly error: unknown;
}

function describeFailures(failures: readonly FailedRead[]): string {
  return failures
    .map(({ what, error }) => {
      // Only a ClusterReadError has a reason that is known to be safe to publish.
      const reason = error instanceof ClusterReadError ? error.reason : error instanceof Error ? error.name : "error";
      return `${what}: ${reason}`;
    })
    .join("; ");
}

/**
 * Reads one cluster and applies every rule. It never rejects: a read that fails becomes a Finding.
 *
 * - Nothing could be read and the API gave no answer (timeout, network): one `cluster-unreachable`.
 * - Nothing could be read for another reason (for example HTTP 401): one critical `cluster-read-failed`.
 * - Some reads failed: a warning `cluster-read-failed`, plus the findings from what was read.
 */
export async function scoutCluster(reader: ClusterReader, context: ClusterCheckContext): Promise<Finding[]> {
  const failures: FailedRead[] = [];
  let reads = 0;
  // The async wrapper also turns a reader that throws before returning a promise into a rejection.
  const read = async <T>(what: string, look: () => Promise<T>): Promise<T | undefined> => {
    reads += 1;
    try {
      return await look();
    } catch (error) {
      failures.push({ what, error });
      return undefined;
    }
  };
  /** A read that the context does not ask for is not made, and its result is an empty list. */
  const readIf = <T>(wanted: boolean, what: string, look: () => Promise<T[]>): Promise<T[] | undefined> =>
    wanted ? read(what, look) : Promise.resolve([]);

  const watchesCronJobs = (context.cronJobs ?? []).length > 0;
  const prefix = context.userNamespacePrefix === "" ? undefined : context.userNamespacePrefix;
  const personalPatterns = context.personalNamespacePatterns ?? [];
  const watchesStudents = prefix !== undefined || personalPatterns.length > 0;
  const patterns = context.logSignals?.patterns ?? [];
  const selectors = patterns.length > 0 ? (context.logSignals?.selectors ?? []) : [];

  const [nodes, pods, events, pvcs, ingressTLS, deployments, cronJobs, jobs, logReadings] = await Promise.all([
    read("nodes", () => reader.listNodes()),
    read("pods", () => reader.listPods()),
    read("events", () => reader.listEvents()),
    read("pvcs", () => reader.listPVCs()),
    read("ingress TLS", () => reader.listIngressTLS()),
    read("deployments", () => reader.listDeployments()),
    readIf(watchesCronJobs, "cronjobs", () => reader.listCronJobs()),
    readIf(watchesCronJobs || watchesStudents || (context.userNamespaces ?? []).length > 0, "jobs", () => reader.listJobs()),
    Promise.all(
      selectors.map(async ({ namespace, labelSelector }): Promise<LogSignalReading | undefined> => {
        const result = await read(`logs of ${namespace}/${labelSelector}`, () => reader.readLogSignals({ namespace, labelSelector, patterns }));
        return result === undefined ? undefined : { namespace, labelSelector, result };
      }),
    ),
  ]);
  const logSignals = logReadings.filter((reading) => reading !== undefined);

  const subject = `cluster/${context.cluster}`;
  const nothingRead = failures.length === reads;
  if (nothingRead && failures.some(({ error }) => error instanceof ClusterUnreachableError)) {
    return [
      finding(
        context,
        "cluster-unreachable",
        "critical",
        subject,
        `Kubernetes API not reachable (${describeFailures(failures)})`,
      ),
    ];
  }

  const snapshot = { nodes, pods, events, pvcs, ingressTLS, deployments, cronJobs, jobs, logSignals };
  // Personal workloads never reach the generic rules: they become counts here and detail in the private sink.
  const { rest, personal } = splitPersonal(snapshot, { prefix, patterns: personalPatterns, namespaces: context.userNamespaces });
  const runs = [
    ...(!watchesStudents ? [] : userRunsOf(snapshot, { cluster: context.cluster, prefix: prefix ?? "", patterns: personalPatterns, now: context.now, windowMs: context.userRunWindowMs ?? 30 * MINUTE_MS })),
    ...personalRuns(personal, context),
  ];
  context.onUserRuns?.(runs);
  const pressured = (nodes ?? []).filter((node) => PRESSURE_CONDITIONS.some((type) => condition(node.status?.conditions, type)?.status === "True"));
  const nodeFs: Record<string, RawNodeFs> = {};
  for (const node of pressured) {
    const name = node.metadata?.name;
    // Not readable (the read-only role has no nodes/proxy) is not a failure: the finding just has no usage line.
    const fs = name === undefined ? undefined : await reader.readNodeFs?.(name).catch(() => undefined);
    if (name !== undefined && fs !== undefined) {
      nodeFs[name] = fs;
    }
  }
  const personalEvictions = personalEvictionCounts(pods ?? [], rest.pods ?? [], context);
  const findings = [...clusterFindings({ ...rest, nodeFs, personalEvictions }, context), ...userRunFindings(runs, context)];
  if (failures.length > 0) {
    findings.unshift(
      finding(
        context,
        "cluster-read-failed",
        nothingRead ? "critical" : "warning",
        subject,
        `could not read: ${describeFailures(failures)}`,
      ),
    );
  }
  return findings;
}

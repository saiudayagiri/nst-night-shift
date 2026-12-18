import type { Thresholds } from "../config.ts";
import { makeFinding, type Finding, type Severity } from "../findings.ts";
import {
  ClusterReadError,
  ClusterUnreachableError,
  type ClusterReader,
  type IngressTLS,
  type RawCondition,
  type RawContainerStatus,
  type RawEvent,
  type RawNode,
  type RawPod,
  type RawPVC,
} from "../tools/k8s.ts";

/**
 * The Cluster Scout's rules. Plain code turns what a ClusterReader returned into Findings;
 * no model is involved. Each rule is a pure function of its input and `now`.
 */

export type ClusterFindingKind =
  | "node-not-ready"
  | "pod-crashloop"
  | "pod-restarts"
  | "pod-pending"
  | "image-pull"
  | "pvc-usage"
  | "cert-expiring"
  | "tunnel-down"
  | "cluster-unreachable"
  | "cluster-read-failed";

export type ClusterThresholds = Pick<
  Thresholds,
  "podRestartsPerHour" | "podPendingMinutes" | "pvcUsagePercent" | "certExpiryDays"
>;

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
}

/** What one tick read from a cluster. A list that could not be read is left empty. */
export interface ClusterSnapshot {
  readonly nodes?: readonly RawNode[];
  readonly pods?: readonly RawPod[];
  readonly events?: readonly RawEvent[];
  readonly pvcs?: readonly RawPVC[];
  readonly ingressTLS?: readonly IngressTLS[];
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const GIB = 1024 ** 3;

/** A PVC this full is about to stop its pod, whatever the configured threshold is. */
const PVC_CRITICAL_PERCENT = 95;

/** `ErrImagePull` and `ImagePullBackOff` are the same failure seen at different moments. */
const IMAGE_PULL_REASONS = new Set(["ImagePullBackOff", "ErrImagePull", "InvalidImageName"]);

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

/** A node whose Ready condition is not `True`. `Unknown` (the kubelet stopped reporting) counts. */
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
    findings.push(finding(context, "node-not-ready", "critical", `node/${node.metadata?.name ?? "unknown"}`, why));
  }
  return findings;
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
}

/** The generic pod rules, for one pod. At most one of crash loop and restarts, and Pending only when nothing else explains it. */
function podProblems(pod: RawPod, events: readonly RawEvent[], context: ClusterCheckContext): PodProblem[] {
  const problems: PodProblem[] = [];
  const add = (kind: ClusterFindingKind, severity: Severity, detail: string): void => {
    problems.push({ kind, severity, subject: workloadSubject(pod), pod: podName(pod), detail });
  };

  const pulling = waitingWith(pod, (reason) => IMAGE_PULL_REASONS.has(reason));
  if (pulling !== undefined) {
    add("image-pull", "warning", `${describeWaiting(pulling)} (image ${pulling.image ?? "unknown"})`);
  }

  const crashing = waitingWith(pod, (reason) => reason === "CrashLoopBackOff");
  if (crashing !== undefined) {
    const restarts = plural(crashing.restartCount ?? 0, "restart");
    add(
      "pod-crashloop",
      "critical",
      `container ${crashing.name ?? "unknown"}: CrashLoopBackOff, ${restarts}${describeLastExit(crashing)}`,
    );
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
      findings.push(
        finding(context, first.kind, first.severity, first.subject, `pod ${first.pod}: ${first.detail}${more}`),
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

/** Every rule over one snapshot. */
export function clusterFindings(snapshot: ClusterSnapshot, context: ClusterCheckContext): Finding[] {
  return [
    ...checkNodes(snapshot.nodes ?? [], context),
    ...checkPods(snapshot.pods ?? [], snapshot.events ?? [], context),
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
  // The async wrapper also turns a reader that throws before returning a promise into a rejection.
  const read = async <T>(what: string, list: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await list();
    } catch (error) {
      failures.push({ what, error });
      return [];
    }
  };

  const [nodes, pods, events, pvcs, ingressTLS] = await Promise.all([
    read("nodes", () => reader.listNodes()),
    read("pods", () => reader.listPods()),
    read("events", () => reader.listEvents()),
    read("pvcs", () => reader.listPVCs()),
    read("ingress TLS", () => reader.listIngressTLS()),
  ]);

  const subject = `cluster/${context.cluster}`;
  const nothingRead = failures.length === 5;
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

  const findings = clusterFindings({ nodes, pods, events, pvcs, ingressTLS }, context);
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

import { makeFinding, type Finding, type Severity } from "../findings.ts";
import { globToRegExp } from "../scrub.ts";
import type { RawCondition, RawDeployment, RawEvent, RawJob, RawPod } from "../tools/k8s.ts";

/**
 * User runs: what students start from the cluster dashboard (jobs, apps, workspaces) in
 * namespaces `<userNamespacePrefix><name>`. Plain code, no model.
 *
 * PRIVACY: a namespace carries a student's name. A `UserRun` holds it and goes only to
 * `$DATA_DIR/private/` and the optional webhook (`src/user-run-sink.ts`). The Findings made here
 * are counts per cluster and reason and hold no namespace, no object name and no time. The other
 * cluster rules never see a user namespace: `withoutUserNamespaces` takes it out of the snapshot.
 */

export const DEFAULT_USER_NAMESPACE_PREFIX = "s-";
/** A pod Pending longer than this is `user-run-waiting`. */
export const USER_RUN_WAITING_MINUTES = 30;

export type StoppedReason =
  | "job failed"
  | "deadline exceeded"
  | "OOMKilled"
  | "evicted"
  | "preempted"
  | "node down"
  | "no replicas available"
  | "image pull failing"
  | "crash-looping"
  | "restarting often"
  | "deployment degraded";
export type WaitingReason = "waiting for GPU" | "waiting for quota" | "waiting for room" | "pending too long";
export type UserRunReason = StoppedReason | WaitingReason;

/** What to tell the student. Each starts from the reason, never from a fault of theirs. */
const ADVICE: Readonly<Record<UserRunReason, string>> = {
  OOMKilled: "The run used more memory than it asked for. Give it more memory in the dashboard and run it again.",
  "job failed": "The job failed after all its retries. Read its logs in the dashboard, fix the problem and use Run again.",
  "deadline exceeded": "The job ran past its time limit. Raise the limit or make the job shorter, then use Run again.",
  evicted: "The machine ran short of resources and stopped the run. Use Run again.",
  preempted: "A run with higher priority took its place. Use Run again.",
  "node down": "The machine it ran on went down. Wait for the node to come back, or use Run again.",
  "no replicas available": "Nothing of this app or workspace is running. Open it in the dashboard and start it again.",
  "waiting for GPU": "It asks for more GPUs than any machine has (every machine has one 24 GB card). Ask for at most 1 card.",
  "waiting for quota": "The quota of this account is used up. Stop a run you no longer need, or ask an admin.",
  "waiting for room": "No machine has free room for it yet. Wait for a run to finish, or ask for less.",
  "image pull failing": "Kubernetes can't pull the image. Check the image name and tag, and that the image is public or has a pull secret.",
  "crash-looping": "A container keeps crashing. Read its logs in the dashboard, fix the error and start it again.",
  "restarting often": "A container restarted many times in the last hour. Read its logs and check its memory and health checks.",
  "deployment degraded": "Fewer replicas are running than asked for. Check its pods and logs.",
  "pending too long": "The pod has been Pending longer than expected. Check the resources it asks for, or wait for room.",
};

/** One stopped or waiting run. It names a namespace: it must never reach GitHub. */
export interface UserRun {
  /** Names the event, so a tick that runs twice writes it once. */
  readonly key: string;
  readonly cluster: string;
  readonly namespace: string;
  readonly name: string;
  readonly kind: "user-run-stopped" | "user-run-waiting";
  readonly reason: UserRunReason;
  readonly advice: string;
  /** ISO time of the event. For a waiting run, the time of the tick that saw it. */
  readonly at: string;
  /** Private detail of a personal workload (the generic rule's text). Names pods and images: never public. */
  readonly detail?: string;
}

/** Which workloads are personal: namespaces `<prefix>…`, the listed namespaces, and anything with an owner label. */
export interface UserScope {
  readonly prefix?: string | undefined;
  /** Namespace globs (`s-*`, `proj-*`). */
  readonly patterns?: readonly string[] | undefined;
  readonly namespaces?: readonly string[] | undefined;
}

/** One problem of a personal workload outside the student namespaces (`apps`, owner label). */
export function personalRun(cluster: string, now: Date, namespace: string, name: string, kind: UserRun["kind"], reason: UserRunReason, detail: string): UserRun {
  return { key: `${cluster}/${namespace}/${name}/${reason}`, cluster, namespace, name, kind, reason, advice: ADVICE[reason], at: now.toISOString(), detail };
}

export interface UserRunSnapshot {
  readonly pods?: readonly RawPod[] | undefined;
  readonly events?: readonly RawEvent[] | undefined;
  readonly deployments?: readonly RawDeployment[] | undefined;
  readonly jobs?: readonly RawJob[] | undefined;
}

export interface UserRunContext {
  readonly cluster: string;
  readonly prefix: string;
  readonly patterns?: readonly string[] | undefined;
  readonly now: Date;
  /** Stopped runs count when they stopped after `now - windowMs`: one tick interval. */
  readonly windowMs: number;
}

export function isUserNamespace(namespace: string | undefined, prefix: string, patterns: readonly string[] = []): boolean {
  return (prefix !== "" && namespace?.startsWith(prefix) === true) || (namespace !== undefined && patterns.some((pattern) => globToRegExp(pattern).test(namespace)));
}

interface Meta {
  namespace?: string;
  name?: string;
  labels?: Record<string, string>;
  ownerReferences?: { kind?: string; name?: string }[];
}

const OWNER_LABELS = ["nst.io/owner", "owner"];
const metaOf = (item: unknown): Meta => (item as { metadata?: Meta }).metadata ?? {};
const hasOwnerLabel = (meta: Meta): boolean => OWNER_LABELS.some((label) => meta.labels !== undefined && label in meta.labels);

type Lists = Partial<Record<"pods" | "events" | "pvcs" | "deployments" | "jobs" | "ingressTLS", readonly unknown[] | undefined>>;

/**
 * Splits a snapshot. `rest` has nothing personal: no student namespace, no listed namespace, no
 * workload with an owner label (also a pod of a Deployment that has one). `personal` has the
 * workloads that are personal but not in a student namespace (`userRunsOf` has those); the
 * generic rules run on it and their Findings become private runs. A list that is not there stays not there.
 */
export function splitPersonal<T extends Lists>(snapshot: T, scope: UserScope): { rest: T; personal: T } {
  const prefix = scope.prefix ?? "";
  const patterns = scope.patterns ?? [];
  const listed = new Set(scope.namespaces ?? []);
  const labeled = new Set((snapshot.deployments ?? []).map(metaOf).filter(hasOwnerLabel).map((meta) => `${meta.namespace ?? ""}/${meta.name ?? ""}`));
  const classify = (item: unknown): "student" | "personal" | "rest" => {
    const meta = metaOf(item);
    if (isUserNamespace(meta.namespace, prefix, patterns)) {
      return "student";
    }
    const owner = meta.ownerReferences?.[0];
    const hash = meta.labels?.["pod-template-hash"];
    const deployment =
      owner?.kind === "ReplicaSet" && owner.name !== undefined && hash !== undefined && owner.name.endsWith(`-${hash}`) ? owner.name.slice(0, -(hash.length + 1)) : undefined;
    return (meta.namespace !== undefined && listed.has(meta.namespace)) || hasOwnerLabel(meta) || (deployment !== undefined && labeled.has(`${meta.namespace ?? ""}/${deployment}`))
      ? "personal"
      : "rest";
  };
  const byNamespace = (namespace: string | undefined): "student" | "personal" | "rest" =>
    isUserNamespace(namespace, prefix, patterns) ? "student" : namespace !== undefined && listed.has(namespace) ? "personal" : "rest";
  const pick = <I>(items: readonly I[] | undefined, which: "personal" | "rest", sort: (item: I) => "student" | "personal" | "rest") =>
    items?.filter((item) => sort(item) === which);
  const side = (which: "personal" | "rest"): T => ({
    ...snapshot,
    pods: pick(snapshot.pods, which, classify),
    deployments: pick(snapshot.deployments, which, classify),
    jobs: pick(snapshot.jobs, which, classify),
    pvcs: pick(snapshot.pvcs, which, (item) => (which === "personal" ? "student" : byNamespace(metaOf(item).namespace))),
    ingressTLS: pick(snapshot.ingressTLS, which, (item) => (which === "personal" ? "student" : byNamespace((item as { namespace?: string }).namespace))),
    // Events only add words to a pod's detail. The personal side may see all but the students'.
    events: snapshot.events?.filter((item) => {
      const kind = byNamespace((item as RawEvent).involvedObject?.namespace);
      return which === "personal" ? kind !== "student" : kind === "rest";
    }),
  });
  return { rest: side("rest"), personal: side("personal") };
}

/** The snapshot's lists without the objects of user namespaces. A list that is not there stays not there. */
export function withoutUserNamespaces<T extends Lists>(snapshot: T, prefix: string): T {
  return splitPersonal(snapshot, { prefix }).rest;
}

// --- reading the objects ---

function time(text: string | undefined): number | undefined {
  const parsed = text === undefined ? Number.NaN : Date.parse(text);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function eventTime(event: RawEvent): number | undefined {
  return time(event.lastTimestamp) ?? time(event.eventTime) ?? time(event.firstTimestamp);
}

function conditionOf(conditions: readonly RawCondition[] | undefined, type: string): RawCondition | undefined {
  return conditions?.find((condition) => condition.type === type);
}

function inWindow(at: number | undefined, context: UserRunContext): at is number {
  return at !== undefined && at > context.now.getTime() - context.windowMs && at <= context.now.getTime();
}

/** Event reasons that say why a pod of a user stopped. */
const EVENT_REASONS = new Map<string, StoppedReason>([
  ["Evicted", "evicted"],
  ["Preempted", "preempted"],
  ["NodeNotReady", "node down"],
  ["TaintManagerEviction", "node down"],
]);

function run(context: UserRunContext, namespace: string, name: string, kind: UserRun["kind"], reason: UserRunReason, at: number | undefined): UserRun {
  const when = new Date(at ?? context.now.getTime()).toISOString();
  return {
    key: `${context.cluster}/${namespace}/${name}/${reason}${kind === "user-run-stopped" ? `/${when}` : ""}`,
    cluster: context.cluster,
    namespace,
    name,
    kind,
    reason,
    advice: ADVICE[reason],
    at: when,
  };
}

function oomTime(pod: RawPod): number | undefined {
  const statuses = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
  const times = statuses
    .flatMap((status) => [status.state?.terminated, status.lastState?.terminated])
    .filter((termination) => termination?.reason === "OOMKilled")
    .map((termination) => time(termination?.finishedAt) ?? 0);
  return times.length === 0 ? undefined : Math.max(...times);
}

function waitingReason(pod: RawPod, events: readonly RawEvent[]): WaitingReason {
  const name = pod.metadata?.name;
  const messages = [
    conditionOf(pod.status?.conditions, "PodScheduled")?.message,
    ...events.filter((event) => event.involvedObject?.name === name && event.involvedObject?.namespace === pod.metadata?.namespace).map((event) => event.message),
  ].join(" ");
  if (/gpu/i.test(messages)) {
    return "waiting for GPU";
  }
  return /quota/i.test(messages) ? "waiting for quota" : "waiting for room";
}

/** Every user run that stopped in the window, and every one that has been waiting for too long. */
export function userRunsOf(snapshot: UserRunSnapshot, context: UserRunContext): UserRun[] {
  const mine = (namespace: string | undefined): namespace is string => isUserNamespace(namespace, context.prefix, context.patterns);
  const found = new Map<string, UserRun>();
  const add = (item: UserRun): void => {
    found.set(item.key, item);
  };

  for (const pod of snapshot.pods ?? []) {
    const { namespace, name } = pod.metadata ?? {};
    if (!mine(namespace) || name === undefined) {
      continue;
    }
    const oom = oomTime(pod);
    if (inWindow(oom, context)) {
      add(run(context, namespace, name, "user-run-stopped", "OOMKilled", oom));
    }
    if (pod.status?.reason === "Evicted") {
      const at = Math.max(0, ...(pod.status.conditions ?? []).map((condition) => time(condition.lastTransitionTime) ?? 0));
      if (inWindow(at, context)) {
        add(run(context, namespace, name, "user-run-stopped", "evicted", at));
      }
    }
    const old = time(pod.metadata?.creationTimestamp);
    if (
      pod.status?.phase === "Pending" &&
      pod.metadata?.deletionTimestamp === undefined &&
      old !== undefined &&
      context.now.getTime() - old > USER_RUN_WAITING_MINUTES * 60_000
    ) {
      add(run(context, namespace, name, "user-run-waiting", waitingReason(pod, snapshot.events ?? []), undefined));
    }
  }

  for (const event of snapshot.events ?? []) {
    const reason = EVENT_REASONS.get(event.reason ?? "");
    const { namespace, name, kind } = event.involvedObject ?? {};
    const at = eventTime(event);
    if (reason !== undefined && kind === "Pod" && mine(namespace) && name !== undefined && inWindow(at, context)) {
      add(run(context, namespace, name, "user-run-stopped", reason, at));
    }
  }

  for (const job of snapshot.jobs ?? []) {
    const { namespace, name } = job.metadata ?? {};
    const failed = conditionOf(job.status?.conditions, "Failed");
    const at = time(failed?.lastTransitionTime);
    const reason = failed?.reason === "DeadlineExceeded" ? "deadline exceeded" : failed?.reason === "BackoffLimitExceeded" ? "job failed" : undefined;
    if (mine(namespace) && name !== undefined && failed?.status === "True" && reason !== undefined && inWindow(at, context)) {
      add(run(context, namespace, name, "user-run-stopped", reason, at));
    }
  }

  for (const deployment of snapshot.deployments ?? []) {
    const { namespace, name } = deployment.metadata ?? {};
    const available = conditionOf(deployment.status?.conditions, "Available");
    const at = time(available?.lastTransitionTime);
    if (
      mine(namespace) &&
      name !== undefined &&
      (deployment.spec?.replicas ?? 1) > 0 &&
      (deployment.status?.availableReplicas ?? 0) === 0 &&
      available?.status === "False" &&
      inWindow(at, context)
    ) {
      add(run(context, namespace, name, "user-run-stopped", "no replicas available", at));
    }
  }

  return [...found.values()];
}

// --- what may be published: counts ---

/** `OOMKilled 2, node down 1`: biggest first, ties by name. */
function countsText(runs: readonly UserRun[]): string {
  const counts = new Map<string, number>();
  for (const { reason } of runs) {
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts]
    .toSorted(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([reason, count]) => `${reason} ${String(count)}`)
    .join(", ");
}

/**
 * At most two Findings for the cluster, `user-run-stopped` (warning) and `user-run-waiting`
 * (info), filed under `user-runs/<cluster>`. The detail is counts per reason and nothing else.
 */
export function userRunFindings(runs: readonly UserRun[], context: Pick<UserRunContext, "cluster" | "now">): Finding[] {
  const findings: Finding[] = [];
  const kinds: { kind: UserRun["kind"]; severity: Severity; text: (count: string, total: number) => string }[] = [
    {
      kind: "user-run-stopped",
      severity: "warning",
      text: (counts, total) => `${String(total)} user run${total === 1 ? "" : "s"} stopped on ${context.cluster} since the last tick: ${counts}`,
    },
    {
      kind: "user-run-waiting",
      severity: "info",
      text: (counts, total) => `${String(total)} user run${total === 1 ? "" : "s"} waiting over ${String(USER_RUN_WAITING_MINUTES)} min on ${context.cluster}: ${counts}`,
    },
  ];
  for (const { kind, severity, text } of kinds) {
    const group = runs.filter((item) => item.kind === kind);
    if (group.length > 0) {
      findings.push(
        makeFinding({ cluster: context.cluster, kind, severity, subject: `user-runs/${context.cluster}`, detail: text(countsText(group), group.length), firstSeen: context.now }),
      );
    }
  }
  return findings;
}

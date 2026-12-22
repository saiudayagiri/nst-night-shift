/**
 * Read-only access to one Kubernetes cluster, for the Cluster Scout.
 *
 * Hard limit 1 of docs/PLAN.md: this module only lists, with one exception: it reads the logs of
 * the pods a selector names (`readNamespacedPodLog`, a GET the `view` role allows) to count lines.
 * `KubeReadApis` names every client method it may call, and test/tools/k8s.test.ts fails when
 * this source mentions a write verb, a pod shell or a Secret read, or calls anything else.
 *
 * What a reader returns is a projection: only the fields the checks use. Env values, annotations
 * and the rest of each object stay behind, so they cannot reach a finding, a log or a checkpoint.
 * A pod's log lines never leave this module at all: `readLogSignals` returns counts and times.
 */

import {
  AppsV1Api,
  BatchV1Api,
  CoreV1Api,
  CustomObjectsApi,
  KubeConfig,
  NetworkingV1Api,
  type CoreV1Event,
  type V1ContainerStateTerminated,
  type V1ContainerStatus,
  type V1CronJob,
  type V1Deployment,
  type V1Ingress,
  type V1Job,
  type V1Node,
  type V1ObjectMeta,
  type V1PersistentVolumeClaim,
  type V1Pod,
} from "@kubernetes/client-node";

export interface RawObjectMeta {
  name?: string;
  namespace?: string;
  creationTimestamp?: string;
  deletionTimestamp?: string;
  /** Only the labels in `KEPT_LABELS`. */
  labels?: Record<string, string>;
  ownerReferences?: { kind?: string; name?: string }[];
}

export interface RawCondition {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}

export interface RawNode {
  metadata?: RawObjectMeta;
  status?: { conditions?: RawCondition[] };
}

/** A node's root filesystem from the kubelet summary API (`stats/summary`). */
export interface RawNodeFs {
  usedBytes: number;
  capacityBytes: number;
}

export interface RawTermination {
  reason?: string;
  exitCode?: number;
  /** Read only to tell an OOM kill from another exit; never copied into a Finding. */
  message?: string;
  finishedAt?: string;
}

export interface RawContainerStatus {
  name?: string;
  image?: string;
  ready?: boolean;
  restartCount?: number;
  state?: { waiting?: { reason?: string; message?: string }; terminated?: RawTermination };
  lastState?: { terminated?: RawTermination };
}

export interface RawPod {
  metadata?: RawObjectMeta;
  /** Each container's name, image and resource limits (`cpu`, `memory` as Kubernetes writes them). Nothing else of it. */
  spec?: { nodeName?: string; containers?: { name?: string; image?: string; limits?: { cpu?: string; memory?: string } }[] };
  status?: {
    phase?: string;
    reason?: string;
    conditions?: RawCondition[];
    initContainerStatuses?: RawContainerStatus[];
    containerStatuses?: RawContainerStatus[];
  };
}

export interface RawEvent {
  involvedObject?: { kind?: string; namespace?: string; name?: string };
  type?: string;
  reason?: string;
  message?: string;
  count?: number;
  firstTimestamp?: string;
  lastTimestamp?: string;
  eventTime?: string;
}

export interface RawPVC {
  metadata?: RawObjectMeta;
  spec?: { storageClassName?: string; resources?: { requests?: { storage?: string } } };
  status?: { phase?: string; capacity?: { storage?: string } };
  /**
   * Bytes used and available, when a metrics source has them. The kubeconfig reader never sets
   * this: see docs/NOTES.md, task 3.
   */
  usage?: { usedBytes: number; capacityBytes: number };
}

export interface RawDeployment {
  metadata?: RawObjectMeta;
  /** The replicas asked for, and the containers of its pod template (name and image only). */
  spec?: { replicas?: number; containers?: { name?: string; image?: string }[] };
  status?: {
    replicas?: number;
    readyReplicas?: number;
    availableReplicas?: number;
    updatedReplicas?: number;
    conditions?: RawCondition[];
  };
}

export interface RawCronJob {
  metadata?: RawObjectMeta;
  spec?: { schedule?: string; suspend?: boolean };
  status?: {
    lastScheduleTime?: string;
    lastSuccessfulTime?: string;
    /** How many of its Jobs are running now. */
    active?: number;
  };
}

/** A Job. Its `metadata.ownerReferences` name the CronJob that made it. */
export interface RawJob {
  metadata?: RawObjectMeta;
  status?: {
    startTime?: string;
    completionTime?: string;
    active?: number;
    succeeded?: number;
    failed?: number;
    conditions?: RawCondition[];
  };
}

/**
 * What Rancher Fleet says about a deployment: a Bundle (`fleet.cattle.io`), or the BundleDeployment
 * that applies it to one cluster. Only names, the state and the first message that is not "all well".
 */
export interface RawFleetObject {
  readonly kind: "Bundle" | "BundleDeployment";
  readonly name: string;
  readonly namespace: string;
  /** The namespace its objects go to, when it says so. */
  readonly targetNamespace?: string;
  /** `Ready`, `NotReady`, `ErrApplied`, … as Fleet shows it. */
  readonly state?: string;
  readonly ready?: boolean;
  readonly message?: string;
}

/** What one pod uses right now, from the metrics API (`metrics.k8s.io` PodMetrics). Numbers only. */
export interface RawPodUsage {
  readonly namespace: string;
  readonly name: string;
  readonly containers: readonly { readonly name: string; readonly cpuMillis?: number; readonly memoryBytes?: number }[];
}

/** A signal to count in pod logs: a line counts when it holds one of the pieces of text, whatever the case. */
export interface LogPattern {
  readonly name: string;
  readonly contains: readonly string[];
}

export interface LogSignalRequest {
  readonly namespace: string;
  /** A Kubernetes label selector, such as `app=opensource-tracker`. */
  readonly labelSelector: string;
  readonly patterns: readonly LogPattern[];
  /** How far back the logs are read. Default: 30 minutes. */
  readonly sinceSeconds?: number;
  /** The newest lines read per container. Default 2000, and never more. */
  readonly tailLines?: number;
}

/** How often one pattern was seen. No line of the log is in here. */
export interface LogSignal {
  readonly name: string;
  readonly count: number;
  /** The kubelet's time stamp of the first and of the last line that counted. Absent when none did. */
  readonly firstAt?: string;
  readonly lastAt?: string;
}

/** What `readLogSignals` returns: counts and times, never text. */
export interface LogSignals {
  /** Pods the selector matched. */
  readonly pods: number;
  /** Container logs that were read. */
  readonly containers: number;
  /** Containers with no log to read: not started yet, gone, or over the limit of containers per read. */
  readonly unread: number;
  /** Log lines that were looked at. */
  readonly lines: number;
  /** One entry per pattern, in the order given, also when its count is 0. */
  readonly signals: LogSignal[];
}

/** One TLS certificate served by the cluster's ingress, and when it expires if that is known. */
export interface IngressTLS {
  namespace: string;
  /** The cert-manager Certificate that owns it. Absent when no Certificate does. */
  certificate?: string;
  /** The name of the TLS Secret. Only the name: its data is never fetched. */
  secretName?: string;
  hosts: string[];
  /** Ingresses that serve this certificate. */
  ingresses: string[];
  /** Expiry, from the Certificate's `status.notAfter`. Absent when unknown. */
  notAfter?: string;
}

/**
 * The reads the Cluster Scout needs. Every `list…` method lists across all namespaces.
 * A failed read rejects with a `ClusterReadError`; when the API gave no answer at all,
 * with a `ClusterUnreachableError`.
 */
export interface ClusterReader {
  listNodes(): Promise<RawNode[]>;
  listPods(): Promise<RawPod[]>;
  listEvents(): Promise<RawEvent[]>;
  listPVCs(): Promise<RawPVC[]>;
  listIngressTLS(): Promise<IngressTLS[]>;
  listDeployments(): Promise<RawDeployment[]>;
  listCronJobs(): Promise<RawCronJob[]>;
  listJobs(): Promise<RawJob[]>;
  /**
   * Fleet's Bundles and BundleDeployments, cluster wide. Empty when Fleet is not installed or the
   * role may not read them: a deploy check then goes without Fleet's view. A reader without this
   * method (a test double) has no Fleet view either.
   */
  listFleet?(): Promise<RawFleetObject[]>;
  /**
   * The pods' CPU and memory use from the metrics API, cluster wide. Empty when metrics-server is
   * not installed or the role may not read it: the caller then goes without usage. A reader without
   * this method has none either.
   */
  listPodMetrics?(): Promise<RawPodUsage[]>;
  /**
   * The node's filesystem use from `GET /api/v1/nodes/<name>/proxy/stats/summary`. Undefined when it
   * cannot be read (the read-only role has no `nodes/proxy`: 403): the caller then goes without it.
   * A reader without this method has none either.
   */
  readNodeFs?(name: string): Promise<RawNodeFs | undefined>;
  /**
   * Reads the newest log lines of the pods a selector matches and counts the lines that hold a
   * pattern. The lines are counted inside the reader and dropped: they can name people.
   */
  readLogSignals(request: LogSignalRequest): Promise<LogSignals>;
}

/**
 * A read that failed. `reason` is short and safe to publish (`HTTP 403`, `ECONNREFUSED`):
 * it never carries the raw error text, which can hold the API server's address.
 */
export class ClusterReadError extends Error {
  readonly operation: string;
  readonly reason: string;
  /** The HTTP status, when the API answered. */
  readonly status: number | undefined;

  constructor(operation: string, reason: string, options: { status?: number; cause?: unknown } = {}) {
    super(`${operation}: ${reason}`, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ClusterReadError";
    this.operation = operation;
    this.reason = reason;
    this.status = options.status;
  }
}

/** The API did not answer: a timeout, a network or TLS failure, a gateway error, or no usable kubeconfig. */
export class ClusterUnreachableError extends ClusterReadError {
  constructor(operation: string, reason: string, options: { status?: number; cause?: unknown } = {}) {
    super(operation, reason, options);
    this.name = "ClusterUnreachableError";
  }
}

/**
 * Every client method this module calls, by API group. All of them are HTTP GETs: lists, and the
 * one read of a pod's log. The reader holds the client through these types only, so nothing else
 * on it can be called.
 */
export interface KubeReadApis {
  readonly core: Pick<
    CoreV1Api,
    | "listNode"
    | "listPodForAllNamespaces"
    | "listEventForAllNamespaces"
    | "listPersistentVolumeClaimForAllNamespaces"
    | "listNamespacedPod"
    | "readNamespacedPodLog"
    // A GET of the node proxy, only for `stats/summary` (see `readNodeFs`).
    | "connectGetNodeProxyWithPath"
  >;
  readonly apps: Pick<AppsV1Api, "listDeploymentForAllNamespaces">;
  readonly batch: Pick<BatchV1Api, "listCronJobForAllNamespaces" | "listJobForAllNamespaces">;
  readonly networking: Pick<NetworkingV1Api, "listIngressForAllNamespaces">;
  /** For cert-manager Certificates. */
  readonly customObjects: Pick<CustomObjectsApi, "listClusterCustomObject">;
}

export interface ClusterReaderOptions {
  /** How long one list may take before it counts as unreachable. Default 15 s. */
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** A gateway in front of the API answered, not the API. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/** The only labels that leave the reader: the ones the checks use to name a workload. */
const KEPT_LABELS = ["app", "app.kubernetes.io/name", "k8s-app", "pod-template-hash"];
/** Kept as present-or-not, the value hidden: they mark a personal workload. */
const OWNER_LABELS = ["nst.io/owner", "owner"];

const CERTIFICATES = { group: "cert-manager.io", version: "v1", plural: "certificates" };
const FLEET = { group: "fleet.cattle.io", version: "v1alpha1" };
const MAX_FLEET_MESSAGE_CHARS = 300;
const POD_METRICS = { group: "metrics.k8s.io", version: "v1beta1", plural: "pods" };

const QUANTITY_UNITS = new Map<string, number>([
  ["n", 1e-9],
  ["u", 1e-6],
  ["m", 1e-3],
  ["", 1],
  ["k", 1e3],
  ["K", 1e3],
  ["M", 1e6],
  ["G", 1e9],
  ["T", 1e12],
  ["P", 1e15],
  ["E", 1e18],
  ["Ki", 1024],
  ["Mi", 1024 ** 2],
  ["Gi", 1024 ** 3],
  ["Ti", 1024 ** 4],
  ["Pi", 1024 ** 5],
  ["Ei", 1024 ** 6],
]);

/** A Kubernetes quantity (`250m`, `128Mi`, `3`) as a plain number: cores, or bytes. Undefined for anything else. */
export function parseQuantity(value: unknown): number | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const letters = value.search(/[a-zA-Z]/);
  const digits = letters === -1 ? value : value.slice(0, letters);
  const unit = value.slice(digits.length);
  const factor = QUANTITY_UNITS.get(unit);
  return factor === undefined || !/^\d+(?:\.\d+)?$/.test(digits) ? undefined : Number(digits) * factor;
}

/** The metrics API's PodMetrics list, as numbers: millicores and bytes per container. */
function pickPodMetrics(list: unknown): RawPodUsage[] {
  const items: unknown[] = isRecord(list) && Array.isArray(list.items) ? list.items : [];
  return items.filter(isRecord).flatMap((item): RawPodUsage[] => {
    const meta = isRecord(item.metadata) ? item.metadata : {};
    const name = text(meta.name);
    const namespace = text(meta.namespace);
    if (name === undefined || namespace === undefined) {
      return [];
    }
    const containers = (Array.isArray(item.containers) ? item.containers : []).filter(isRecord).flatMap((container) => {
      const containerName = text(container.name);
      const usage = isRecord(container.usage) ? container.usage : {};
      const cpu = parseQuantity(usage.cpu);
      const memory = parseQuantity(usage.memory);
      return containerName === undefined
        ? []
        : [{ name: containerName, ...(cpu === undefined ? {} : { cpuMillis: cpu * 1000 }), ...(memory === undefined ? {} : { memoryBytes: memory }) }];
    });
    return [{ namespace, name, containers }];
  });
}

function pickNodeFs(body: unknown): RawNodeFs | undefined {
  let parsed: unknown = body;
  if (typeof body === "string") {
    try {
      parsed = JSON.parse(body);
    } catch {
      return undefined;
    }
  }
  const node = isRecord(parsed) && isRecord(parsed.node) ? parsed.node : undefined;
  const fs = node !== undefined && isRecord(node.fs) ? node.fs : undefined;
  const used = fs?.usedBytes;
  const capacity = fs?.capacityBytes;
  return typeof used === "number" && typeof capacity === "number" && capacity > 0 ? { usedBytes: used, capacityBytes: capacity } : undefined;
}

/** The log window: the last 30 minutes, which is one tick. */
export const LOG_WINDOW_SECONDS = 1800;
/** The most lines read from one container. A request for more is cut to this. */
export const MAX_LOG_TAIL_LINES = 2000;
/** The most container logs one `readLogSignals` call reads. */
export const MAX_LOG_CONTAINERS = 20;
/** The API has no log for this container: it has not started (400) or its pod is gone (404). */
const NO_LOG_STATUSES = new Set([400, 404]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isHttpStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;
}

/**
 * Turns whatever the client threw into a ClusterReadError.
 * An HTTP status means the API answered, so only a gateway status counts as unreachable.
 * Anything without a status (a refused socket, DNS, TLS, an abort) means it did not answer.
 */
function asReadError(operation: string, cause: unknown): ClusterReadError {
  if (cause instanceof ClusterReadError) {
    return cause;
  }
  let reason = "no answer";
  let current = cause;
  for (let depth = 0; depth < 5 && isRecord(current); depth += 1) {
    const status = [current.code, current.statusCode, current.status].find(isHttpStatus);
    if (status !== undefined) {
      const options = { status, cause };
      return GATEWAY_STATUSES.has(status)
        ? new ClusterUnreachableError(operation, `HTTP ${String(status)}`, options)
        : new ClusterReadError(operation, `HTTP ${String(status)}`, options);
    }
    if (typeof current.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(current.code)) {
      return new ClusterUnreachableError(operation, current.code, { cause });
    }
    if (depth === 0 && typeof current.name === "string" && current.name !== "") {
      reason = current.name;
    }
    current = current.cause;
  }
  return new ClusterUnreachableError(operation, reason, { cause });
}

/** Runs one client call with a time limit and maps its failure. */
async function guarded<T>(operation: string, timeoutMs: number, request: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ClusterUnreachableError(operation, `timeout after ${String(timeoutMs / 1000)} s`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([request(), timeout]);
  } catch (cause) {
    throw asReadError(operation, cause);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Picked objects as plain JSON. The round trip drops the fields that are unset and turns the
 * client's Date objects into ISO strings.
 */
function plain(picked: unknown): unknown {
  return JSON.parse(JSON.stringify(picked));
}

function pickMeta(meta: V1ObjectMeta | undefined) {
  const labels = meta?.labels ?? {};
  return {
    name: meta?.name,
    namespace: meta?.namespace,
    creationTimestamp: meta?.creationTimestamp,
    deletionTimestamp: meta?.deletionTimestamp,
    labels: {
      ...Object.fromEntries(KEPT_LABELS.filter((key) => key in labels).map((key) => [key, labels[key]])),
      // Only that an owner label exists. Its value is a person's name and never leaves the cluster.
      ...Object.fromEntries(OWNER_LABELS.filter((key) => key in labels).map((key) => [key, "set"])),
    },
    ownerReferences: meta?.ownerReferences?.map((owner) => ({ kind: owner.kind, name: owner.name })),
  };
}

function pickConditions(conditions: readonly (Omit<RawCondition, "lastTransitionTime"> & { lastTransitionTime?: Date | string })[] | undefined) {
  return conditions?.map(({ type, status, reason, message, lastTransitionTime }) => ({ type, status, reason, message, lastTransitionTime }));
}

function pickTermination(terminated: V1ContainerStateTerminated | undefined) {
  return terminated && {
    reason: terminated.reason,
    exitCode: terminated.exitCode,
    message: terminated.message,
    finishedAt: terminated.finishedAt,
  };
}

function pickContainerStatuses(statuses: V1ContainerStatus[] | undefined) {
  return statuses?.map((status) => ({
    name: status.name,
    image: status.image,
    ready: status.ready,
    restartCount: status.restartCount,
    state: {
      waiting: status.state?.waiting && {
        reason: status.state.waiting.reason,
        message: status.state.waiting.message,
      },
      terminated: pickTermination(status.state?.terminated),
    },
    lastState: { terminated: pickTermination(status.lastState?.terminated) },
  }));
}

function pickNode(node: V1Node) {
  return { metadata: pickMeta(node.metadata), status: { conditions: pickConditions(node.status?.conditions) } };
}

function pickPod(pod: V1Pod) {
  return {
    metadata: pickMeta(pod.metadata),
    spec: {
      nodeName: pod.spec?.nodeName,
      containers: pod.spec?.containers.map(({ name, image, resources }) => ({
        name,
        image,
        limits: resources?.limits === undefined ? undefined : { cpu: resources.limits.cpu, memory: resources.limits.memory },
      })),
    },
    status: {
      phase: pod.status?.phase,
      reason: pod.status?.reason,
      conditions: pickConditions(pod.status?.conditions),
      initContainerStatuses: pickContainerStatuses(pod.status?.initContainerStatuses),
      containerStatuses: pickContainerStatuses(pod.status?.containerStatuses),
    },
  };
}

function pickEvent(event: CoreV1Event) {
  return {
    involvedObject: {
      kind: event.involvedObject.kind,
      namespace: event.involvedObject.namespace,
      name: event.involvedObject.name,
    },
    type: event.type,
    reason: event.reason,
    message: event.message,
    count: event.count,
    firstTimestamp: event.firstTimestamp,
    lastTimestamp: event.lastTimestamp,
    eventTime: event.eventTime,
  };
}

function pickPVC(pvc: V1PersistentVolumeClaim) {
  return {
    metadata: pickMeta(pvc.metadata),
    spec: {
      storageClassName: pvc.spec?.storageClassName,
      resources: { requests: { storage: pvc.spec?.resources?.requests?.storage } },
    },
    status: { phase: pvc.status?.phase, capacity: { storage: pvc.status?.capacity?.storage } },
  };
}

function pickDeployment(deployment: V1Deployment) {
  const status = deployment.status;
  return {
    metadata: pickMeta(deployment.metadata),
    spec: {
      replicas: deployment.spec?.replicas,
      containers: deployment.spec?.template.spec?.containers.map(({ name, image }) => ({ name, image })),
    },
    status: {
      replicas: status?.replicas,
      readyReplicas: status?.readyReplicas,
      availableReplicas: status?.availableReplicas,
      updatedReplicas: status?.updatedReplicas,
      conditions: pickConditions(status?.conditions),
    },
  };
}

function pickCronJob(cronJob: V1CronJob) {
  // The client's type says a CronJob always has a spec. What the API sends is not checked against it.
  const spec = cronJob.spec as V1CronJob["spec"] | undefined;
  return {
    metadata: pickMeta(cronJob.metadata),
    spec: { schedule: spec?.schedule, suspend: spec?.suspend },
    status: {
      lastScheduleTime: cronJob.status?.lastScheduleTime,
      lastSuccessfulTime: cronJob.status?.lastSuccessfulTime,
      active: cronJob.status?.active?.length,
    },
  };
}

function pickJob(job: V1Job) {
  const status = job.status;
  return {
    metadata: pickMeta(job.metadata),
    status: {
      startTime: status?.startTime,
      completionTime: status?.completionTime,
      active: status?.active,
      succeeded: status?.succeeded,
      failed: status?.failed,
      conditions: pickConditions(status?.conditions),
    },
  };
}

// --- log signals ---

interface Tally {
  count: number;
  first: number | undefined;
  last: number | undefined;
}

/** The kubelet's time stamp in front of a log line, in epoch milliseconds, when the line has one. */
function lineTime(line: string): number | undefined {
  const end = line.indexOf(" ");
  const time = Date.parse(end === -1 ? line : line.slice(0, end));
  return Number.isNaN(time) ? undefined : time;
}

/**
 * Counts the lines of one container's log that hold a pattern, and returns how many lines it saw.
 * This is the only place a log line is looked at, and nothing of it is kept but the tally.
 */
function tallyLog(text: string, patterns: readonly LogPattern[], tallies: ReadonlyMap<string, Tally>): number {
  let lines = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    lines += 1;
    const lower = line.toLowerCase();
    for (const pattern of patterns) {
      const tally = tallies.get(pattern.name);
      if (tally === undefined || !pattern.contains.some((piece) => lower.includes(piece.toLowerCase()))) {
        continue;
      }
      const at = lineTime(line);
      tally.count += 1;
      if (at !== undefined) {
        tally.first = tally.first === undefined ? at : Math.min(tally.first, at);
        tally.last = tally.last === undefined ? at : Math.max(tally.last, at);
      }
    }
  }
  return lines;
}

function signalOf(name: string, tally: Tally | undefined): LogSignal {
  return {
    name,
    count: tally?.count ?? 0,
    ...(tally?.first === undefined ? {} : { firstAt: new Date(tally.first).toISOString() }),
    ...(tally?.last === undefined ? {} : { lastAt: new Date(tally.last).toISOString() }),
  };
}

/** What `pickIngress` keeps of an Ingress. */
interface RawIngress {
  metadata?: RawObjectMeta;
  spec?: { tls?: { hosts?: string[]; secretName?: string }[] };
}

function pickIngress(ingress: V1Ingress) {
  return {
    metadata: pickMeta(ingress.metadata),
    spec: { tls: ingress.spec?.tls?.map(({ hosts, secretName }) => ({ hosts, secretName })) },
  };
}

/**
 * A cert-manager.io/v1 Certificate. Its status carries the expiry, so the Secret is never needed.
 * The client has no type for a custom object, so this one is ours.
 */
interface RawCertificate {
  metadata?: { name?: string; namespace?: string };
  spec?: { secretName?: string; dnsNames?: string[] };
  status?: { notAfter?: string };
}

function pickCertificate(certificate: RawCertificate) {
  return {
    metadata: { name: certificate.metadata?.name, namespace: certificate.metadata?.namespace },
    spec: { secretName: certificate.spec?.secretName, dnsNames: certificate.spec?.dnsNames },
    status: { notAfter: certificate.status?.notAfter },
  };
}

/** The custom objects API returns untyped JSON: keep the items that are objects. */
function pickCertificates(list: unknown): RawCertificate[] {
  const items: unknown[] = isRecord(list) && Array.isArray(list.items) ? list.items : [];
  return plain(items.filter(isRecord).map((item) => pickCertificate(item))) as RawCertificate[];
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Fleet's objects are untyped JSON: keep the few fields that say where it applies and whether it is well. */
function pickFleet(kind: RawFleetObject["kind"], list: unknown): RawFleetObject[] {
  const items: unknown[] = isRecord(list) && Array.isArray(list.items) ? list.items : [];
  return items.filter(isRecord).flatMap((item): RawFleetObject[] => {
    const meta = isRecord(item.metadata) ? item.metadata : {};
    const spec = isRecord(item.spec) ? item.spec : {};
    const options = isRecord(spec.options) ? spec.options : {};
    const status = isRecord(item.status) ? item.status : {};
    const display = isRecord(status.display) ? status.display : {};
    const conditions = (Array.isArray(status.conditions) ? status.conditions : []).filter(isRecord);
    const name = text(meta.name);
    const namespace = text(meta.namespace);
    if (name === undefined || namespace === undefined) {
      return [];
    }
    const unwell = conditions.find((condition) => condition.status === "False" && text(condition.message) !== undefined);
    const readyCondition = conditions.find((condition) => condition.type === "Ready");
    const target = text(options.defaultNamespace) ?? text(spec.defaultNamespace) ?? text(spec.targetNamespace);
    const state = text(display.state);
    const message = text(unwell?.message) ?? text(display.message);
    return [
      {
        kind,
        name,
        namespace,
        ...(target === undefined ? {} : { targetNamespace: target }),
        ...(state === undefined ? {} : { state }),
        ...(readyCondition === undefined ? {} : { ready: readyCondition.status === "True" }),
        ...(message === undefined ? {} : { message: message.split(/\s+/).join(" ").slice(0, MAX_FLEET_MESSAGE_CHARS) }),
      },
    ];
  });
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

/**
 * One entry per Certificate, with the ingresses that serve its Secret, then one entry per
 * ingress TLS block that no Certificate owns (expiry unknown).
 */
function joinTLS(ingresses: readonly RawIngress[], certificates: readonly RawCertificate[]): IngressTLS[] {
  interface Usage {
    namespace: string;
    secretName: string | undefined;
    hosts: string[];
    ingresses: string[];
  }
  const usages = new Map<string, Usage>();
  for (const ingress of ingresses) {
    const namespace = ingress.metadata?.namespace ?? "default";
    const name = ingress.metadata?.name ?? "unknown";
    for (const tls of ingress.spec?.tls ?? []) {
      // A block without a Secret uses the controller's default certificate: keep it apart per ingress.
      const key = JSON.stringify([namespace, tls.secretName ?? `ingress:${name}`]);
      const usage = usages.get(key) ?? { namespace, secretName: tls.secretName, hosts: [], ingresses: [] };
      usage.hosts.push(...(tls.hosts ?? []));
      usage.ingresses.push(name);
      usages.set(key, usage);
    }
  }

  const entries: IngressTLS[] = [];
  const owned = new Set<string>();
  for (const certificate of certificates) {
    const namespace = certificate.metadata?.namespace ?? "default";
    const secretName = certificate.spec?.secretName;
    const key = JSON.stringify([namespace, secretName]);
    const usage = secretName === undefined ? undefined : usages.get(key);
    owned.add(key);
    entries.push({
      namespace,
      certificate: certificate.metadata?.name ?? "unknown",
      ...(secretName === undefined ? {} : { secretName }),
      hosts: unique([...(certificate.spec?.dnsNames ?? []), ...(usage?.hosts ?? [])]),
      ingresses: unique(usage?.ingresses ?? []),
      ...(certificate.status?.notAfter === undefined ? {} : { notAfter: certificate.status.notAfter }),
    });
  }
  for (const [key, usage] of usages) {
    if (owned.has(key)) {
      continue;
    }
    entries.push({
      namespace: usage.namespace,
      ...(usage.secretName === undefined ? {} : { secretName: usage.secretName }),
      hosts: unique(usage.hosts),
      ingresses: unique(usage.ingresses),
    });
  }
  return entries;
}

/**
 * A ClusterReader over the client's list methods. `apis` may be the APIs themselves or a
 * function that makes them on first use.
 */
export function clusterReaderOver(
  apis: KubeReadApis | (() => KubeReadApis),
  options: ClusterReaderOptions = {},
): ClusterReader {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const load = typeof apis === "function" ? apis : () => apis;

  function call<T>(operation: string, request: (loaded: KubeReadApis) => Promise<T>): Promise<T> {
    return guarded(operation, timeoutMs, () => request(load()));
  }

  /** No cert-manager (404) or no right to list its objects (403) means no expiry dates, not a failure. */
  async function certificates(): Promise<unknown> {
    try {
      return await call("list certificates", (loaded) => loaded.customObjects.listClusterCustomObject(CERTIFICATES));
    } catch (error) {
      if (error instanceof ClusterReadError && (error.status === 403 || error.status === 404)) {
        return { items: [] };
      }
      throw error;
    }
  }

  /** No Fleet (404) or no right to read it (403) is not a failure: there is just no Fleet view. */
  async function fleet(plural: string): Promise<unknown> {
    try {
      return await call(`list ${plural}`, (loaded) => loaded.customObjects.listClusterCustomObject({ ...FLEET, plural }));
    } catch (error) {
      if (error instanceof ClusterReadError && (error.status === 403 || error.status === 404)) {
        return { items: [] };
      }
      throw error;
    }
  }

  /** No metrics-server (404) or no right to read it (403) is not a failure: there is just no usage. */
  async function podMetrics(): Promise<unknown> {
    try {
      return await call("list pod metrics", (loaded) => loaded.customObjects.listClusterCustomObject(POD_METRICS));
    } catch (error) {
      if (error instanceof ClusterReadError && (error.status === 403 || error.status === 404)) {
        return { items: [] };
      }
      throw error;
    }
  }

  return {
    async listNodes() {
      const list = await call("list nodes", (loaded) => loaded.core.listNode());
      return plain(list.items.map(pickNode)) as RawNode[];
    },
    async listPods() {
      const list = await call("list pods", (loaded) => loaded.core.listPodForAllNamespaces());
      return plain(list.items.map(pickPod)) as RawPod[];
    },
    async listEvents() {
      const list = await call("list events", (loaded) => loaded.core.listEventForAllNamespaces());
      return plain(list.items.map(pickEvent)) as RawEvent[];
    },
    async listPVCs() {
      const list = await call("list pvcs", (loaded) => loaded.core.listPersistentVolumeClaimForAllNamespaces());
      return plain(list.items.map(pickPVC)) as RawPVC[];
    },
    async listIngressTLS() {
      const [ingresses, certs] = await Promise.all([
        call("list ingresses", (loaded) => loaded.networking.listIngressForAllNamespaces()),
        certificates(),
      ]);
      return joinTLS(plain(ingresses.items.map(pickIngress)) as RawIngress[], pickCertificates(certs));
    },
    async listDeployments() {
      const list = await call("list deployments", (loaded) => loaded.apps.listDeploymentForAllNamespaces());
      return plain(list.items.map(pickDeployment)) as RawDeployment[];
    },
    async listCronJobs() {
      const list = await call("list cronjobs", (loaded) => loaded.batch.listCronJobForAllNamespaces());
      return plain(list.items.map(pickCronJob)) as RawCronJob[];
    },
    async listJobs() {
      const list = await call("list jobs", (loaded) => loaded.batch.listJobForAllNamespaces());
      return plain(list.items.map(pickJob)) as RawJob[];
    },
    async listFleet() {
      const [bundles, deployments] = await Promise.all([fleet("bundles"), fleet("bundledeployments")]);
      return [...pickFleet("Bundle", bundles), ...pickFleet("BundleDeployment", deployments)];
    },
    async listPodMetrics() {
      return pickPodMetrics(await podMetrics());
    },
    async readNodeFs(name) {
      try {
        const body = await call("read node summary", (loaded) => loaded.core.connectGetNodeProxyWithPath({ name, path: "stats/summary" }));
        return pickNodeFs(body);
      } catch {
        // Forbidden (no nodes/proxy), not found or no answer: the finding goes without a usage line.
        return undefined;
      }
    },
    async readLogSignals(request) {
      const { namespace, labelSelector, patterns } = request;
      const sinceSeconds = Math.max(1, Math.floor(request.sinceSeconds ?? LOG_WINDOW_SECONDS));
      const tailLines = Math.min(MAX_LOG_TAIL_LINES, Math.max(1, Math.floor(request.tailLines ?? MAX_LOG_TAIL_LINES)));
      const list = await call("list pods for logs", (loaded) => loaded.core.listNamespacedPod({ namespace, labelSelector }));
      const all = list.items
        .flatMap((pod) => (pod.spec?.containers ?? []).map((container) => ({ name: pod.metadata?.name ?? "", container: container.name })))
        .filter((target) => target.name !== "")
        .sort((a, b) => `${a.name}/${a.container}`.localeCompare(`${b.name}/${b.container}`));
      const targets = all.slice(0, MAX_LOG_CONTAINERS);

      const tallies = new Map<string, Tally>(patterns.map((pattern) => [pattern.name, { count: 0, first: undefined, last: undefined }]));
      // Each log is counted as it arrives and then let go: no text is kept past this function.
      const counted = await Promise.all(
        targets.map(async ({ name, container }) => {
          try {
            const text = await call("read pod log", (loaded) =>
              loaded.core.readNamespacedPodLog({ name, namespace, container, sinceSeconds, tailLines, timestamps: true }),
            );
            return tallyLog(typeof text === "string" ? text : "", patterns, tallies);
          } catch (error) {
            if (error instanceof ClusterReadError && error.status !== undefined && NO_LOG_STATUSES.has(error.status)) {
              return undefined;
            }
            throw error;
          }
        }),
      );
      const read = counted.filter((lines) => lines !== undefined);
      return {
        pods: list.items.length,
        containers: read.length,
        unread: all.length - read.length,
        lines: read.reduce((sum, lines) => sum + lines, 0),
        signals: patterns.map((pattern) => signalOf(pattern.name, tallies.get(pattern.name))),
      };
    },
  };
}

/** The `kubeconfig` value (or no value) that means: use the pod's ServiceAccount. */
export const IN_CLUSTER = "in-cluster";

/**
 * A ClusterReader for the cluster a kubeconfig file points at (or, with `in-cluster` or no path, the cluster this pod runs in), through `@kubernetes/client-node`.
 *
 * The kubeconfig is not opened until the first read. A missing or broken one rejects that read
 * with a ClusterUnreachableError and is tried again on the next. The error never repeats the
 * parser's text, which can quote the kubeconfig (and so a token).
 */
export function clusterReaderFromKubeconfig(kubeconfigPath: string | undefined, options: ClusterReaderOptions = {}): ClusterReader {
  let apis: KubeReadApis | undefined;

  function load(): KubeReadApis {
    try {
      const kubeconfig = new KubeConfig();
      if (kubeconfigPath === undefined || kubeconfigPath === IN_CLUSTER) {
        // The pod's own ServiceAccount (token and CA under /var/run/secrets), bound to `view` only.
        kubeconfig.loadFromCluster();
      } else {
        kubeconfig.loadFromFile(kubeconfigPath);
      }
      return {
        core: kubeconfig.makeApiClient(CoreV1Api),
        apps: kubeconfig.makeApiClient(AppsV1Api),
        batch: kubeconfig.makeApiClient(BatchV1Api),
        networking: kubeconfig.makeApiClient(NetworkingV1Api),
        customObjects: kubeconfig.makeApiClient(CustomObjectsApi),
      };
    } catch (error) {
      const code = isRecord(error) && typeof error.code === "string" ? ` (${error.code})` : "";
      throw new ClusterUnreachableError("load kubeconfig", `kubeconfig cannot be used${code}`);
    }
  }

  return clusterReaderOver(() => (apis ??= load()), options);
}

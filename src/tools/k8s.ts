/**
 * Read-only access to one Kubernetes cluster, for the Cluster Scout.
 *
 * Hard limit 1 of docs/PLAN.md: this module only lists. `KubeReadApis` names every client
 * method it may call, and test/tools/k8s.test.ts fails when this source mentions a write verb,
 * a pod shell or a Secret read.
 *
 * What a reader returns is a projection: only the fields the checks use. Env values, annotations
 * and the rest of each object stay behind, so they cannot reach a finding, a log or a checkpoint.
 */

import {
  CoreV1Api,
  CustomObjectsApi,
  KubeConfig,
  NetworkingV1Api,
  type CoreV1Event,
  type V1ContainerStateTerminated,
  type V1ContainerStatus,
  type V1Ingress,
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
}

export interface RawNode {
  metadata?: RawObjectMeta;
  status?: { conditions?: RawCondition[] };
}

export interface RawTermination {
  reason?: string;
  exitCode?: number;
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
  spec?: { containers?: { name?: string; image?: string }[] };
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
 * The reads the Cluster Scout needs. Every method lists across all namespaces.
 * A failed read rejects with a `ClusterReadError`; when the API gave no answer at all,
 * with a `ClusterUnreachableError`.
 */
export interface ClusterReader {
  listNodes(): Promise<RawNode[]>;
  listPods(): Promise<RawPod[]>;
  listEvents(): Promise<RawEvent[]>;
  listPVCs(): Promise<RawPVC[]>;
  listIngressTLS(): Promise<IngressTLS[]>;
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
 * Every client method this module calls, by API group. All of them are lists (HTTP GET).
 * The reader holds the client through these types only, so nothing else on it can be called.
 */
export interface KubeReadApis {
  readonly core: Pick<
    CoreV1Api,
    "listNode" | "listPodForAllNamespaces" | "listEventForAllNamespaces" | "listPersistentVolumeClaimForAllNamespaces"
  >;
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

const CERTIFICATES = { group: "cert-manager.io", version: "v1", plural: "certificates" };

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
    labels: Object.fromEntries(KEPT_LABELS.filter((key) => key in labels).map((key) => [key, labels[key]])),
    ownerReferences: meta?.ownerReferences?.map((owner) => ({ kind: owner.kind, name: owner.name })),
  };
}

function pickConditions(conditions: RawCondition[] | undefined) {
  return conditions?.map(({ type, status, reason, message }) => ({ type, status, reason, message }));
}

function pickTermination(terminated: V1ContainerStateTerminated | undefined) {
  return terminated && {
    reason: terminated.reason,
    exitCode: terminated.exitCode,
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
    spec: { containers: pod.spec?.containers.map(({ name, image }) => ({ name, image })) },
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
  };
}

/**
 * A ClusterReader for the cluster a kubeconfig file points at, through `@kubernetes/client-node`.
 *
 * The kubeconfig is not opened until the first read. A missing or broken one rejects that read
 * with a ClusterUnreachableError and is tried again on the next. The error never repeats the
 * parser's text, which can quote the kubeconfig (and so a token).
 */
export function clusterReaderFromKubeconfig(kubeconfigPath: string, options: ClusterReaderOptions = {}): ClusterReader {
  let apis: KubeReadApis | undefined;

  function load(): KubeReadApis {
    try {
      const kubeconfig = new KubeConfig();
      kubeconfig.loadFromFile(kubeconfigPath);
      return {
        core: kubeconfig.makeApiClient(CoreV1Api),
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

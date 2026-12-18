import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClusterReadError,
  ClusterUnreachableError,
  clusterReaderFromKubeconfig,
  clusterReaderOver,
  type KubeReadApis,
} from "../../src/tools/k8s.ts";

const source = readFileSync(new URL("../../src/tools/k8s.ts", import.meta.url), "utf8");

/** What the client returns: full objects, with Date objects for times. */
const lists = {
  nodes: {
    items: [
      {
        metadata: { name: "pune-cp-1", annotations: { "k3s.io/node-args": '["server","--token","s3cret"]' } },
        status: { conditions: [{ type: "Ready", status: "True", lastHeartbeatTime: new Date("2026-12-19T19:59:00Z") }] },
      },
    ],
  },
  pods: {
    items: [
      {
        metadata: {
          name: "api-6d5f-x",
          namespace: "tracker",
          creationTimestamp: new Date("2026-12-18T09:00:00Z"),
          labels: { app: "api", "pod-template-hash": "6d5f", team: "nst" },
          annotations: { "kubectl.kubernetes.io/last-applied-configuration": "{...}" },
          ownerReferences: [{ kind: "ReplicaSet", name: "api-6d5f", uid: "1234" }],
        },
        spec: {
          containers: [{ name: "api", image: "tracker-api:1", env: [{ name: "DB_PASSWORD", value: "hunter2" }] }],
        },
        status: {
          phase: "Running",
          podIP: "10.42.0.7",
          conditions: [{ type: "Ready", status: "False", reason: "ContainersNotReady" }],
          containerStatuses: [
            {
              name: "api",
              image: "tracker-api:1",
              ready: false,
              restartCount: 4,
              containerID: "containerd://abc",
              state: { waiting: { reason: "CrashLoopBackOff", message: "back-off" } },
              lastState: {
                terminated: { reason: "Error", exitCode: 1, finishedAt: new Date("2026-12-19T19:56:00Z") },
              },
            },
          ],
        },
      },
    ],
  },
  events: {
    items: [
      {
        metadata: { name: "api-6d5f-x.1" },
        involvedObject: { kind: "Pod", namespace: "tracker", name: "api-6d5f-x", uid: "1234" },
        type: "Warning",
        reason: "BackOff",
        message: "Back-off restarting failed container",
        count: 9,
        lastTimestamp: new Date("2026-12-19T19:58:00Z"),
      },
    ],
  },
  pvcs: {
    items: [
      {
        metadata: { name: "data", namespace: "tracker" },
        spec: { storageClassName: "local-path", volumeName: "pvc-1", resources: { requests: { storage: "10Gi" } } },
        status: { phase: "Bound", capacity: { storage: "10Gi" } },
      },
    ],
  },
  ingresses: {
    items: [
      {
        metadata: { name: "tracker", namespace: "tracker" },
        spec: { tls: [{ hosts: ["os.nstsdc.org"], secretName: "os-tls" }] },
      },
      {
        metadata: { name: "tracker-api", namespace: "tracker" },
        spec: { tls: [{ hosts: ["api.nstsdc.org"], secretName: "os-tls" }] },
      },
      {
        metadata: { name: "legacy", namespace: "legacy" },
        spec: { tls: [{ hosts: ["legacy.nstsdc.org"], secretName: "manual-tls" }, { hosts: ["bare.nstsdc.org"] }] },
      },
      { metadata: { name: "plain-http", namespace: "legacy" }, spec: {} },
    ],
  },
  certificates: {
    items: [
      {
        metadata: { name: "os", namespace: "tracker" },
        spec: { secretName: "os-tls", dnsNames: ["os.nstsdc.org"] },
        status: { notAfter: "2026-12-28T20:00:00Z", conditions: [{ type: "Ready", status: "True" }] },
      },
      {
        metadata: { name: "unused", namespace: "tracker" },
        spec: { secretName: "unused-tls", dnsNames: ["unused.nstsdc.org"] },
        status: {},
      },
    ],
  },
};

function fakeApis(overrides: Partial<Record<keyof typeof lists, () => Promise<unknown>>> = {}) {
  const list = (name: keyof typeof lists) => vi.fn(overrides[name] ?? (() => Promise.resolve(lists[name])));
  const calls = {
    listNode: list("nodes"),
    listPodForAllNamespaces: list("pods"),
    listEventForAllNamespaces: list("events"),
    listPersistentVolumeClaimForAllNamespaces: list("pvcs"),
    listIngressForAllNamespaces: list("ingresses"),
    listClusterCustomObject: list("certificates"),
  };
  const apis = {
    core: calls,
    networking: calls,
    customObjects: calls,
  } as unknown as KubeReadApis;
  return { apis, calls };
}

describe("clusterReaderOver", () => {
  it("lists nodes, pods, events and PVCs as plain JSON with only the fields the checks use", async () => {
    const reader = clusterReaderOver(fakeApis().apis);

    expect(await reader.listNodes()).toEqual([
      { metadata: { name: "pune-cp-1", labels: {} }, status: { conditions: [{ type: "Ready", status: "True" }] } },
    ]);
    expect(await reader.listPods()).toEqual([
      {
        metadata: {
          name: "api-6d5f-x",
          namespace: "tracker",
          creationTimestamp: "2026-12-18T09:00:00.000Z",
          labels: { app: "api", "pod-template-hash": "6d5f" },
          ownerReferences: [{ kind: "ReplicaSet", name: "api-6d5f" }],
        },
        spec: { containers: [{ name: "api", image: "tracker-api:1" }] },
        status: {
          phase: "Running",
          conditions: [{ type: "Ready", status: "False", reason: "ContainersNotReady" }],
          containerStatuses: [
            {
              name: "api",
              image: "tracker-api:1",
              ready: false,
              restartCount: 4,
              state: { waiting: { reason: "CrashLoopBackOff", message: "back-off" } },
              lastState: { terminated: { reason: "Error", exitCode: 1, finishedAt: "2026-12-19T19:56:00.000Z" } },
            },
          ],
        },
      },
    ]);
    expect(await reader.listEvents()).toEqual([
      {
        involvedObject: { kind: "Pod", namespace: "tracker", name: "api-6d5f-x" },
        type: "Warning",
        reason: "BackOff",
        message: "Back-off restarting failed container",
        count: 9,
        lastTimestamp: "2026-12-19T19:58:00.000Z",
      },
    ]);
    expect(await reader.listPVCs()).toEqual([
      {
        metadata: { name: "data", namespace: "tracker", labels: {} },
        spec: { storageClassName: "local-path", resources: { requests: { storage: "10Gi" } } },
        status: { phase: "Bound", capacity: { storage: "10Gi" } },
      },
    ]);
  });

  it("lets no env value, annotation or other field through", async () => {
    const reader = clusterReaderOver(fakeApis().apis);
    const everything = JSON.stringify([await reader.listNodes(), await reader.listPods(), await reader.listEvents()]);

    expect(everything).not.toMatch(/hunter2|s3cret|DB_PASSWORD|annotations|10\.42\.0\.7|containerd/);
  });

  it("joins ingress TLS blocks with cert-manager Certificates for the expiry", async () => {
    const { apis, calls } = fakeApis();

    expect(await clusterReaderOver(apis).listIngressTLS()).toEqual([
      {
        namespace: "tracker",
        certificate: "os",
        secretName: "os-tls",
        hosts: ["api.nstsdc.org", "os.nstsdc.org"],
        ingresses: ["tracker", "tracker-api"],
        notAfter: "2026-12-28T20:00:00Z",
      },
      {
        namespace: "tracker",
        certificate: "unused",
        secretName: "unused-tls",
        hosts: ["unused.nstsdc.org"],
        ingresses: [],
      },
      { namespace: "legacy", secretName: "manual-tls", hosts: ["legacy.nstsdc.org"], ingresses: ["legacy"] },
      { namespace: "legacy", hosts: ["bare.nstsdc.org"], ingresses: ["legacy"] },
    ]);
    expect(calls.listClusterCustomObject).toHaveBeenCalledWith({
      group: "cert-manager.io",
      version: "v1",
      plural: "certificates",
    });
  });

  it.each([403, 404])("treats HTTP %i on Certificates as no expiry dates, not a failure", async (code) => {
    const { apis } = fakeApis({ certificates: () => Promise.reject(Object.assign(new Error("nope"), { code })) });
    const entries = await clusterReaderOver(apis).listIngressTLS();

    expect(entries.map((entry) => entry.secretName)).toEqual(["os-tls", "manual-tls", undefined]);
    expect(entries.every((entry) => entry.notAfter === undefined)).toBe(true);
  });

  it("finds no Certificates when the custom objects API returns no items", async () => {
    const { apis } = fakeApis({ certificates: () => Promise.resolve({ items: [null, "junk"] }) });
    const entries = await clusterReaderOver(apis).listIngressTLS();

    expect(entries.map((entry) => entry.certificate)).toEqual([undefined, undefined, undefined]);
  });

  it("rejects with ClusterUnreachableError when a list takes longer than the timeout", async () => {
    const { apis } = fakeApis({ nodes: () => new Promise(() => undefined) });
    const read = clusterReaderOver(apis, { timeoutMs: 20 }).listNodes();

    await expect(read).rejects.toBeInstanceOf(ClusterUnreachableError);
    await expect(read).rejects.toMatchObject({ operation: "list nodes", message: "list nodes: timeout after 0.02 s" });
  });

  it.each<[string, unknown, string]>([
    ["a refused socket", Object.assign(new Error("request to https://10.0.0.1:6443 failed"), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
    [
      "a network error in the cause",
      new TypeError("fetch failed", { cause: Object.assign(new Error("lookup"), { code: "ENOTFOUND" }) }),
      "ENOTFOUND",
    ],
    ["an error without a code", new TypeError("fetch failed"), "TypeError"],
    ["a gateway status", Object.assign(new Error("bad gateway"), { code: 503 }), "HTTP 503"],
    ["something that is not an error", "boom", "no answer"],
  ])("maps %s to ClusterUnreachableError without the raw text", async (_name, thrown, reason) => {
    const { apis } = fakeApis({ pods: () => Promise.reject(thrown as Error) });
    const read = clusterReaderOver(apis).listPods();

    await expect(read).rejects.toBeInstanceOf(ClusterUnreachableError);
    await expect(read).rejects.toMatchObject({ reason, message: `list pods: ${reason}` });
  });

  it.each([401, 403, 500])("maps HTTP %i to a ClusterReadError that is not unreachable", async (statusCode) => {
    const { apis } = fakeApis({ pvcs: () => Promise.reject(Object.assign(new Error("denied"), { statusCode })) });
    const error: unknown = await clusterReaderOver(apis).listPVCs().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ClusterReadError);
    expect(error).not.toBeInstanceOf(ClusterUnreachableError);
    expect(error).toMatchObject({ status: statusCode, reason: `HTTP ${String(statusCode)}` });
  });

  it("passes an unreachable API through listIngressTLS", async () => {
    const down = () => Promise.reject(Object.assign(new Error("down"), { code: "ETIMEDOUT" }));
    const { apis } = fakeApis({ ingresses: down, certificates: down });

    await expect(clusterReaderOver(apis).listIngressTLS()).rejects.toBeInstanceOf(ClusterUnreachableError);
  });
});

/** The real `@kubernetes/client-node`, a real kubeconfig file, and a local HTTP server that plays the API. */
describe("clusterReaderFromKubeconfig", () => {
  const routes: Record<string, unknown> = {
    "/api/v1/nodes": {
      kind: "NodeList",
      apiVersion: "v1",
      items: [
        {
          metadata: { name: "pune-cp-1", creationTimestamp: "2026-12-01T09:00:00Z" },
          status: { conditions: [{ type: "Ready", status: "True" }] },
        },
      ],
    },
    "/api/v1/pods": {
      kind: "PodList",
      apiVersion: "v1",
      items: [
        {
          metadata: { name: "api-0", namespace: "tracker", creationTimestamp: "2026-12-18T09:00:00Z" },
          spec: {
            containers: [{ name: "api", image: "tracker-api:1", env: [{ name: "DB_PASSWORD", value: "hunter2" }] }],
          },
          status: {
            phase: "Running",
            containerStatuses: [
              {
                name: "api",
                image: "tracker-api:1",
                imageID: "sha256:abc",
                ready: false,
                restartCount: 4,
                state: { waiting: { reason: "CrashLoopBackOff" } },
                lastState: { terminated: { reason: "Error", exitCode: 1, finishedAt: "2026-12-19T19:56:00Z" } },
              },
            ],
          },
        },
      ],
    },
    "/api/v1/events": {
      kind: "EventList",
      apiVersion: "v1",
      items: [
        {
          metadata: { name: "api-0.1", namespace: "tracker" },
          involvedObject: { kind: "Pod", namespace: "tracker", name: "api-0" },
          type: "Warning",
          reason: "BackOff",
          message: "Back-off restarting failed container",
          count: 3,
          lastTimestamp: "2026-12-19T19:58:00Z",
        },
      ],
    },
    "/api/v1/persistentvolumeclaims": {
      kind: "PersistentVolumeClaimList",
      apiVersion: "v1",
      items: [
        {
          metadata: { name: "data", namespace: "tracker" },
          spec: { storageClassName: "local-path", resources: { requests: { storage: "10Gi" } } },
          status: { phase: "Bound", capacity: { storage: "10Gi" } },
        },
      ],
    },
    "/apis/networking.k8s.io/v1/ingresses": {
      kind: "IngressList",
      apiVersion: "networking.k8s.io/v1",
      items: [
        {
          metadata: { name: "tracker", namespace: "tracker" },
          spec: { tls: [{ hosts: ["os.nstsdc.org"], secretName: "os-tls" }] },
        },
      ],
    },
    "/apis/cert-manager.io/v1/certificates": {
      kind: "CertificateList",
      apiVersion: "cert-manager.io/v1",
      items: [
        {
          metadata: { name: "os", namespace: "tracker" },
          spec: { secretName: "os-tls", dnsNames: ["os.nstsdc.org"] },
          status: { notAfter: "2026-12-28T20:00:00Z" },
        },
      ],
    },
  };

  let dir: string;
  let kubeconfigPath: string;
  let server: Server;
  /** `METHOD path` of every request the fake API received. */
  let requests: string[];
  let authorizations: Set<string | undefined>;
  /** Paths the fake API answers with this status instead. */
  let failWith: Record<string, number>;

  function writeKubeconfig(): void {
    const { port } = server.address() as AddressInfo;
    writeFileSync(
      kubeconfigPath,
      [
        "apiVersion: v1",
        "kind: Config",
        "current-context: test",
        "clusters:",
        "  - name: test",
        // The client only talks plain HTTP to a cluster marked insecure.
        `    cluster: { server: "http://127.0.0.1:${String(port)}", insecure-skip-tls-verify: true }`,
        "contexts:",
        "  - name: test",
        "    context: { cluster: test, user: reader }",
        "users:",
        "  - name: reader",
        "    user: { token: test-token }",
        "",
      ].join("\n"),
    );
  }

  async function stopServer(): Promise<void> {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "night-shift-k8s-"));
    kubeconfigPath = join(dir, "test.kubeconfig");
    requests = [];
    authorizations = new Set();
    failWith = {};
    server = createServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      requests.push(`${request.method ?? ""} ${path}`);
      authorizations.add(request.headers.authorization);
      const code = failWith[path] ?? (path in routes ? 200 : 404);
      const body = code === 200 ? routes[path] : { kind: "Status", apiVersion: "v1", status: "Failure", code };
      response.writeHead(code, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    writeKubeconfig();
  });

  afterEach(async () => {
    await stopServer();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads every list through the real client, with GET requests only", async () => {
    const reader = clusterReaderFromKubeconfig(kubeconfigPath);

    expect(await reader.listNodes()).toEqual([
      {
        metadata: { name: "pune-cp-1", creationTimestamp: "2026-12-01T09:00:00.000Z", labels: {} },
        status: { conditions: [{ type: "Ready", status: "True" }] },
      },
    ]);
    expect(await reader.listPods()).toEqual([
      {
        metadata: { name: "api-0", namespace: "tracker", creationTimestamp: "2026-12-18T09:00:00.000Z", labels: {} },
        spec: { containers: [{ name: "api", image: "tracker-api:1" }] },
        status: {
          phase: "Running",
          containerStatuses: [
            {
              name: "api",
              image: "tracker-api:1",
              ready: false,
              restartCount: 4,
              state: { waiting: { reason: "CrashLoopBackOff" } },
              lastState: { terminated: { reason: "Error", exitCode: 1, finishedAt: "2026-12-19T19:56:00.000Z" } },
            },
          ],
        },
      },
    ]);
    expect(await reader.listEvents()).toEqual([
      {
        involvedObject: { kind: "Pod", namespace: "tracker", name: "api-0" },
        type: "Warning",
        reason: "BackOff",
        message: "Back-off restarting failed container",
        count: 3,
        lastTimestamp: "2026-12-19T19:58:00.000Z",
      },
    ]);
    expect(await reader.listPVCs()).toEqual([
      {
        metadata: { name: "data", namespace: "tracker", labels: {} },
        spec: { storageClassName: "local-path", resources: { requests: { storage: "10Gi" } } },
        status: { phase: "Bound", capacity: { storage: "10Gi" } },
      },
    ]);
    expect(await reader.listIngressTLS()).toEqual([
      {
        namespace: "tracker",
        certificate: "os",
        secretName: "os-tls",
        hosts: ["os.nstsdc.org"],
        ingresses: ["tracker"],
        notAfter: "2026-12-28T20:00:00Z",
      },
    ]);

    expect([...requests].sort()).toEqual([
      "GET /api/v1/events",
      "GET /api/v1/nodes",
      "GET /api/v1/persistentvolumeclaims",
      "GET /api/v1/pods",
      "GET /apis/cert-manager.io/v1/certificates",
      "GET /apis/networking.k8s.io/v1/ingresses",
    ]);
    expect([...authorizations]).toEqual(["Bearer test-token"]);
  });

  it("maps the client's HTTP 401 to a ClusterReadError that is not unreachable", async () => {
    failWith["/api/v1/nodes"] = 401;
    const error: unknown = await clusterReaderFromKubeconfig(kubeconfigPath)
      .listNodes()
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ClusterReadError);
    expect(error).not.toBeInstanceOf(ClusterUnreachableError);
    expect(error).toMatchObject({ status: 401, message: "list nodes: HTTP 401" });
  });

  it("maps the client's HTTP 503 to ClusterUnreachableError", async () => {
    failWith["/api/v1/pods"] = 503;

    await expect(clusterReaderFromKubeconfig(kubeconfigPath).listPods()).rejects.toMatchObject({
      name: "ClusterUnreachableError",
      message: "list pods: HTTP 503",
    });
  });

  it("still lists ingress TLS when the cluster has no cert-manager (HTTP 404)", async () => {
    failWith["/apis/cert-manager.io/v1/certificates"] = 404;

    expect(await clusterReaderFromKubeconfig(kubeconfigPath).listIngressTLS()).toEqual([
      { namespace: "tracker", secretName: "os-tls", hosts: ["os.nstsdc.org"], ingresses: ["tracker"] },
    ]);
  });

  it("reports an API server that is down as unreachable, without its address", async () => {
    await stopServer();
    const error: unknown = await clusterReaderFromKubeconfig(kubeconfigPath)
      .listNodes()
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ClusterUnreachableError);
    expect((error as Error).message).toMatch(/^list nodes: \w+$/);
    expect((error as Error).message).not.toContain("127.0.0.1");
  });

  it("reports a missing kubeconfig as unreachable on each read, and works once the file is there", async () => {
    rmSync(kubeconfigPath);
    const reader = clusterReaderFromKubeconfig(kubeconfigPath);

    await expect(reader.listNodes()).rejects.toMatchObject({
      name: "ClusterUnreachableError",
      message: "load kubeconfig: kubeconfig cannot be used (ENOENT)",
    });
    expect(requests).toEqual([]);

    writeKubeconfig();
    expect(await reader.listNodes()).toHaveLength(1);
  });

  it("does not repeat the parser's text for a kubeconfig that cannot be parsed", async () => {
    writeFileSync(kubeconfigPath, "users:\n  - name: reader\n    user: { token: s3cret-token\n  bad: [\n");
    const error: unknown = await clusterReaderFromKubeconfig(kubeconfigPath)
      .listPods()
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ClusterUnreachableError);
    expect((error as Error).message).toBe("load kubeconfig: kubeconfig cannot be used");
    expect((error as Error).cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain("s3cret");
  });
});

describe("read-only guard on src/tools/k8s.ts", () => {
  /** Any word that starts with a write verb, a pod shell or a port forward: `createNamespacedPod`, `Exec`, ... */
  const writeVerb = /\b(create|patch|replace|delete|exec|connect|attach|portforward|evict)\w*/gi;
  /** Any Secret read: `listSecretForAllNamespaces`, `readNamespacedSecret`, ... */
  const secretRead = /\b(list|read|get|watch)\w*secret\w*/gi;
  /** Every method called on a client API object. */
  const clientCall = /\bloaded\.(?:core|networking|customObjects)\.(\w+)/g;

  it("never mentions a create, patch, replace, delete, exec or connect method", () => {
    expect(source.match(writeVerb) ?? []).toEqual([]);
  });

  it("never reads a Secret", () => {
    expect(source.match(secretRead) ?? []).toEqual([]);
  });

  it("calls only list methods on the client", () => {
    const methods = [...source.matchAll(clientCall)].map((match) => match[1]);

    expect(methods).toHaveLength(6);
    expect(methods.filter((method) => method?.startsWith("list") !== true)).toEqual([]);
  });

  it("would catch each forbidden kind of call", () => {
    const forbidden = [
      "api.createNamespacedPod(body)",
      "api.patchNamespacedDeployment(request)",
      "api.replaceNamespacedConfigMap(request)",
      "api.deleteNamespacedPod(request)",
      "api.deleteCollectionNamespacedPod(request)",
      "new k8s.Exec(kubeconfig)",
      "api.connectGetNamespacedPodExec(request)",
      "api.connectGetNodeProxyWithPath(request)",
      "new k8s.Attach(kubeconfig)",
      "new k8s.PortForward(kubeconfig)",
      "api.createNamespacedPodEviction(request)",
    ];

    for (const line of forbidden) {
      expect(line.match(writeVerb), line).not.toBeNull();
    }
    expect("api.listSecretForAllNamespaces()".match(secretRead)).not.toBeNull();
    expect("api.readNamespacedSecret(request)".match(secretRead)).not.toBeNull();
  });
});

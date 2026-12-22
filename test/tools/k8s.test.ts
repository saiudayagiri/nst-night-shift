import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KubeConfig } from "@kubernetes/client-node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClusterReadError,
  ClusterUnreachableError,
  clusterReaderFromKubeconfig,
  clusterReaderOver,
  MAX_LOG_CONTAINERS,
  type KubeReadApis,
  type LogPattern,
} from "../../src/tools/k8s.ts";

const source = readFileSync(new URL("../../src/tools/k8s.ts", import.meta.url), "utf8");
/** A tracker pod's log as the kubelet serves it with time stamps. It names (made-up) students, as the real one does. */
const trackerLog = readFileSync(new URL("../fixtures/cluster/tracker.log", import.meta.url), "utf8");

/** The default patterns of the config (docs/TIRION_TASKS.md, task 10a). */
const patterns: LogPattern[] = [
  { name: "github-rate-limited", contains: ["GitHub API rate limit exceeded", "Secondary rate limit", "GraphQL rate limit exhausted"] },
  { name: "store-write-failing", contains: ["other side closed", "SummaryCacheWriteError", "StoreUnavailableError"] },
];
const trackerPods = { namespace: "opensource-tracker", labelSelector: "app=opensource-tracker", patterns };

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
  deployments: {
    items: [
      {
        metadata: { name: "opensource-tracker", namespace: "opensource-tracker", annotations: { "deployment.kubernetes.io/revision": "7" } },
        spec: {
          replicas: 2,
          template: { spec: { containers: [{ name: "tracker", image: "tracker:1", env: [{ name: "GITHUB_TOKEN", value: "ghp_s3cret" }] }] } },
        },
        status: {
          replicas: 2,
          readyReplicas: 1,
          availableReplicas: 1,
          updatedReplicas: 2,
          observedGeneration: 7,
          conditions: [{ type: "Available", status: "False", reason: "MinimumReplicasUnavailable", lastUpdateTime: new Date("2026-12-19T19:00:00Z") }],
        },
      },
    ],
  },
  cronjobs: {
    items: [
      {
        metadata: { name: "opensource-tracker-refresh", namespace: "opensource-tracker", creationTimestamp: new Date("2026-11-02T09:00:00Z") },
        spec: {
          schedule: "*/15 * * * *",
          suspend: false,
          jobTemplate: { spec: { template: { spec: { containers: [{ name: "refresh", image: "curlimages/curl", args: ["-H", "x-cron-secret: s3cret"] }] } } } },
        },
        status: {
          lastScheduleTime: new Date("2026-12-19T19:45:00Z"),
          lastSuccessfulTime: new Date("2026-12-19T18:15:00Z"),
          active: [{ kind: "Job", name: "opensource-tracker-refresh-29436705" }],
        },
      },
    ],
  },
  jobs: {
    items: [
      {
        metadata: {
          name: "opensource-tracker-refresh-29436705",
          namespace: "opensource-tracker",
          ownerReferences: [{ kind: "CronJob", name: "opensource-tracker-refresh", uid: "99" }],
        },
        spec: { backoffLimit: 3 },
        status: {
          startTime: new Date("2026-12-19T19:45:00Z"),
          failed: 4,
          conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded", lastTransitionTime: new Date("2026-12-19T19:50:00Z") }],
        },
      },
    ],
  },
  /** What `listNamespacedPod` returns for the log selector: two pods, the first with a sidecar. */
  logPods: {
    items: [
      { metadata: { name: "tracker-b" }, spec: { containers: [{ name: "tracker" }] } },
      { metadata: { name: "tracker-a" }, spec: { containers: [{ name: "tracker" }, { name: "sidecar" }] } },
    ],
  },
};

type LogRead = (request: { name: string; container?: string; tailLines?: number; sinceSeconds?: number }) => Promise<unknown>;

function fakeApis(overrides: Partial<Record<keyof typeof lists, () => Promise<unknown>>> & { log?: LogRead } = {}) {
  const list = (name: keyof typeof lists) => vi.fn(overrides[name] ?? (() => Promise.resolve(lists[name])));
  const calls = {
    listNode: list("nodes"),
    listPodForAllNamespaces: list("pods"),
    listEventForAllNamespaces: list("events"),
    listPersistentVolumeClaimForAllNamespaces: list("pvcs"),
    listIngressForAllNamespaces: list("ingresses"),
    listClusterCustomObject: list("certificates"),
    listDeploymentForAllNamespaces: list("deployments"),
    listCronJobForAllNamespaces: list("cronjobs"),
    listJobForAllNamespaces: list("jobs"),
    listNamespacedPod: list("logPods"),
    // Only the main container of pod tracker-a has anything to say.
    readNamespacedPodLog: vi.fn<LogRead>(
      overrides.log ?? ((request) => Promise.resolve(request.name === "tracker-a" && request.container === "tracker" ? trackerLog : "")),
    ),
  };
  const apis = {
    core: calls,
    apps: calls,
    batch: calls,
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

  it("lists Fleet's Bundles and BundleDeployments with their state and the first message that is not well, and nothing else", async () => {
    const { apis, calls } = fakeApis();
    (calls.listClusterCustomObject as unknown as { mockImplementation(fn: (request: { plural: string }) => Promise<unknown>): void }).mockImplementation(({ plural }) =>
      Promise.resolve(
        plural === "bundles"
          ? {
              items: [
                {
                  metadata: { name: "tracker-k8s", namespace: "fleet-default", annotations: { secret: "x" } },
                  spec: { options: { defaultNamespace: "opensource-tracker" }, resources: [{ content: "do-not-keep" }] },
                  status: {
                    display: { state: "ErrApplied" },
                    conditions: [
                      { type: "Ready", status: "False", message: "not ready: cannot apply" },
                      { type: "Processed", status: "False", message: "invalid ownership metadata;\n label validation error" },
                    ],
                  },
                },
              ],
            }
          : { items: [{ metadata: { name: "tracker-k8s", namespace: "cluster-fleet-default-pune" }, status: { conditions: [{ type: "Ready", status: "True" }] } }] },
      ),
    );

    const fleet = await clusterReaderOver(apis).listFleet?.();

    expect(fleet).toEqual([
      { kind: "Bundle", name: "tracker-k8s", namespace: "fleet-default", targetNamespace: "opensource-tracker", state: "ErrApplied", ready: false, message: "not ready: cannot apply" },
      { kind: "BundleDeployment", name: "tracker-k8s", namespace: "cluster-fleet-default-pune", ready: true },
    ]);
    expect(JSON.stringify(fleet)).not.toContain("do-not-keep");
    expect((calls.listClusterCustomObject.mock.calls as unknown[][]).map(([request]) => request)).toEqual([
      { group: "fleet.cattle.io", version: "v1alpha1", plural: "bundles" },
      { group: "fleet.cattle.io", version: "v1alpha1", plural: "bundledeployments" },
    ]);
  });

  it("has no Fleet view, and no failure, when Fleet is not installed or may not be read", async () => {
    for (const status of [403, 404]) {
      const { apis, calls } = fakeApis();
      calls.listClusterCustomObject.mockImplementation(() => Promise.reject(Object.assign(new Error("nope"), { code: status })));

      await expect(clusterReaderOver(apis).listFleet?.()).resolves.toEqual([]);
    }
    const { apis, calls } = fakeApis();
    calls.listClusterCustomObject.mockImplementation(() => Promise.reject(Object.assign(new Error("down"), { code: 503 })));
    await expect(clusterReaderOver(apis).listFleet?.()).rejects.toBeInstanceOf(ClusterUnreachableError);
  });

  it("lists the pods' CPU and memory use from the metrics API as numbers, and nothing else", async () => {
    const { apis, calls } = fakeApis();
    (calls.listClusterCustomObject as unknown as { mockImplementation(fn: (request: { plural: string }) => Promise<unknown>): void }).mockImplementation(() =>
      Promise.resolve({
        items: [
          {
            metadata: { name: "tracker-a", namespace: "opensource-tracker", labels: { secret: "x" } },
            containers: [
              { name: "tracker", usage: { cpu: "250m", memory: "128Mi" } },
              { name: "sidecar", usage: { cpu: "12345678n", memory: "1Gi" } },
              { name: "odd", usage: { cpu: "lots", memory: "2" } },
            ],
          },
          { metadata: { name: "no-namespace" }, containers: [] },
        ],
      }),
    );

    const usage = await clusterReaderOver(apis).listPodMetrics?.();

    expect(usage).toEqual([
      {
        namespace: "opensource-tracker",
        name: "tracker-a",
        containers: [
          { name: "tracker", cpuMillis: 250, memoryBytes: 128 * 1024 ** 2 },
          { name: "sidecar", cpuMillis: expect.closeTo(12.345678, 5) as unknown, memoryBytes: 1024 ** 3 },
          { name: "odd", memoryBytes: 2 },
        ],
      },
    ]);
    expect(JSON.stringify(usage)).not.toContain("secret");
    expect((calls.listClusterCustomObject.mock.calls as unknown[][]).map(([request]) => request)).toEqual([
      { group: "metrics.k8s.io", version: "v1beta1", plural: "pods" },
    ]);
  });

  it("has no usage, and no failure, when metrics-server is missing or may not be read", async () => {
    for (const status of [403, 404]) {
      const { apis, calls } = fakeApis();
      calls.listClusterCustomObject.mockImplementation(() => Promise.reject(Object.assign(new Error("nope"), { code: status })));

      await expect(clusterReaderOver(apis).listPodMetrics?.()).resolves.toEqual([]);
    }
    const { apis, calls } = fakeApis();
    calls.listClusterCustomObject.mockImplementation(() => Promise.reject(Object.assign(new Error("down"), { code: 503 })));
    await expect(clusterReaderOver(apis).listPodMetrics?.()).rejects.toBeInstanceOf(ClusterUnreachableError);
  });

  it("keeps each container's CPU and memory limits and nothing else of its resources", async () => {
    const { apis } = fakeApis({
      pods: () =>
        Promise.resolve({
          items: [
            {
              metadata: { name: "p", namespace: "n" },
              spec: { containers: [{ name: "c", image: "i:1", env: [{ name: "X", value: "secret-value" }], resources: { limits: { cpu: "500m", memory: "256Mi", "nvidia.com/gpu": "1" }, requests: { cpu: "1" } } }] },
              status: {},
            },
          ],
        }),
    });
    const pods = await clusterReaderOver(apis).listPods();

    expect(pods[0]?.spec?.containers).toEqual([{ name: "c", image: "i:1", limits: { cpu: "500m", memory: "256Mi" } }]);
  });

  it("lists Deployments, CronJobs and Jobs with only their counts, times, conditions and owners", async () => {
    const reader = clusterReaderOver(fakeApis().apis);
    const read = [await reader.listDeployments(), await reader.listCronJobs(), await reader.listJobs()];

    expect(read).toEqual([
      [
        {
          metadata: { name: "opensource-tracker", namespace: "opensource-tracker", labels: {} },
          spec: { replicas: 2, containers: [{ name: "tracker", image: "tracker:1" }] },
          status: {
            replicas: 2,
            readyReplicas: 1,
            availableReplicas: 1,
            updatedReplicas: 2,
            conditions: [{ type: "Available", status: "False", reason: "MinimumReplicasUnavailable" }],
          },
        },
      ],
      [
        {
          metadata: { name: "opensource-tracker-refresh", namespace: "opensource-tracker", creationTimestamp: "2026-11-02T09:00:00.000Z", labels: {} },
          spec: { schedule: "*/15 * * * *", suspend: false },
          status: { lastScheduleTime: "2026-12-19T19:45:00.000Z", lastSuccessfulTime: "2026-12-19T18:15:00.000Z", active: 1 },
        },
      ],
      [
        {
          metadata: {
            name: "opensource-tracker-refresh-29436705",
            namespace: "opensource-tracker",
            labels: {},
            ownerReferences: [{ kind: "CronJob", name: "opensource-tracker-refresh" }],
          },
          status: { startTime: "2026-12-19T19:45:00.000Z", failed: 4, conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded", lastTransitionTime: "2026-12-19T19:50:00.000Z" }] },
        },
      ],
    ]);
    // No pod template leaves the reader: that is where env values and the cron secret's header are.
    expect(JSON.stringify(read)).not.toMatch(/s3cret|GITHUB_TOKEN|x-cron-secret|template|annotations/);
  });
});

describe("clusterReaderOver: log signals", () => {
  it("counts the lines that hold a pattern, whatever the case, with the first and the last time", async () => {
    const { apis } = fakeApis();

    expect(await clusterReaderOver(apis).readLogSignals(trackerPods)).toEqual({
      pods: 2,
      containers: 3,
      unread: 0,
      lines: 10,
      signals: [
        { name: "github-rate-limited", count: 4, firstAt: "2026-12-19T19:31:05.004Z", lastAt: "2026-12-19T19:58:40.991Z" },
        // A line that holds two of a signal's pieces counts once. The line without a time stamp counts and moves no time.
        { name: "store-write-failing", count: 3, firstAt: "2026-12-19T19:41:00.000Z", lastAt: "2026-12-19T19:41:00.200Z" },
      ],
    });
  });

  it("returns counts and times and not one word of a log line", async () => {
    const result = await clusterReaderOver(fakeApis().apis).readLogSignals(trackerPods);
    const returned = JSON.stringify(result);

    expect(trackerLog).toMatch(/octo-student/);
    expect(returned).not.toMatch(/student|example\.org|rate limit|closed|refresh|\[github\]|contributors/i);
    expect(Object.keys(result).sort()).toEqual(["containers", "lines", "pods", "signals", "unread"]);
    expect(result.signals.flatMap((signal) => Object.keys(signal))).toEqual(["name", "count", "firstAt", "lastAt", "name", "count", "firstAt", "lastAt"]);
  });

  it("asks for the pods of the selector, then for each container's last 30 minutes and at most 2000 lines, with time stamps", async () => {
    const { apis, calls } = fakeApis();

    await clusterReaderOver(apis).readLogSignals(trackerPods);

    expect(calls.listNamespacedPod.mock.calls).toEqual([[{ namespace: "opensource-tracker", labelSelector: "app=opensource-tracker" }]]);
    const log = { namespace: "opensource-tracker", sinceSeconds: 1800, tailLines: 2000, timestamps: true };
    expect(calls.readNamespacedPodLog.mock.calls).toEqual([
      [{ ...log, name: "tracker-a", container: "sidecar" }],
      [{ ...log, name: "tracker-a", container: "tracker" }],
      [{ ...log, name: "tracker-b", container: "tracker" }],
    ]);
  });

  it.each<[number | undefined, number]>([
    [undefined, 2000],
    [500, 500],
    [2001, 2000],
    [1_000_000, 2000],
    [0, 1],
    [12.7, 12],
  ])("cuts a request for %s lines to %i", async (asked, sent) => {
    const { apis, calls } = fakeApis();

    await clusterReaderOver(apis).readLogSignals({ ...trackerPods, ...(asked === undefined ? {} : { tailLines: asked }), sinceSeconds: 600 });

    expect(calls.readNamespacedPodLog.mock.calls.map(([request]) => [request.tailLines, request.sinceSeconds])).toEqual(Array(3).fill([sent, 600]));
  });

  it("reports zero for every pattern when the logs are quiet or no pod matches", async () => {
    const quiet = [
      { name: "github-rate-limited", count: 0 },
      { name: "store-write-failing", count: 0 },
    ];

    expect(await clusterReaderOver(fakeApis({ log: () => Promise.resolve("2026-12-19T19:59:00Z all is well\n") }).apis).readLogSignals(trackerPods)).toEqual({
      pods: 2,
      containers: 3,
      unread: 0,
      lines: 3,
      signals: quiet,
    });
    const none = fakeApis({ logPods: () => Promise.resolve({ items: [] }) });
    expect(await clusterReaderOver(none.apis).readLogSignals(trackerPods)).toEqual({ pods: 0, containers: 0, unread: 0, lines: 0, signals: quiet });
    expect(none.calls.readNamespacedPodLog).not.toHaveBeenCalled();
  });

  it.each([400, 404])("skips a container that has no log to read (HTTP %i) and counts the rest", async (code) => {
    const { apis } = fakeApis({
      log: (request) => (request.container === "sidecar" ? Promise.reject(Object.assign(new Error("container is waiting to start"), { code })) : Promise.resolve(trackerLog)),
    });

    expect(await clusterReaderOver(apis).readLogSignals(trackerPods)).toMatchObject({
      pods: 2,
      containers: 2,
      unread: 1,
      lines: 20,
      signals: [{ count: 8 }, { count: 6 }],
    });
  });

  it("rejects when a log cannot be read for another reason, without the error's text", async () => {
    const forbidden = fakeApis({ log: () => Promise.reject(Object.assign(new Error("pods/log is forbidden for system:serviceaccount:night-shift"), { code: 403 })) });
    const down = fakeApis({ logPods: () => Promise.reject(Object.assign(new Error("connect to 10.0.0.1:6443"), { code: "ECONNREFUSED" })) });

    const denied: unknown = await clusterReaderOver(forbidden.apis).readLogSignals(trackerPods).catch((caught: unknown) => caught);
    expect(denied).toBeInstanceOf(ClusterReadError);
    expect(denied).toMatchObject({ status: 403, message: "read pod log: HTTP 403" });
    await expect(clusterReaderOver(down.apis).readLogSignals(trackerPods)).rejects.toMatchObject({
      name: "ClusterUnreachableError",
      message: "list pods for logs: ECONNREFUSED",
    });
  });

  it("reads no more containers than its limit, and counts the rest as unread", async () => {
    const many = { items: Array.from({ length: MAX_LOG_CONTAINERS + 5 }, (_value, index) => ({ metadata: { name: `tracker-${String(index).padStart(2, "0")}` }, spec: { containers: [{ name: "tracker" }] } })) };
    const { apis, calls } = fakeApis({ logPods: () => Promise.resolve(many) });

    const result = await clusterReaderOver(apis).readLogSignals(trackerPods);

    expect(result).toMatchObject({ pods: 25, containers: 20, unread: 5 });
    expect(calls.readNamespacedPodLog).toHaveBeenCalledTimes(MAX_LOG_CONTAINERS);
  });

  it("leaves a pod without a name and an answer that is not text out of the count", async () => {
    const { apis } = fakeApis({
      logPods: () => Promise.resolve({ items: [{ spec: { containers: [{ name: "tracker" }] } }, { metadata: { name: "tracker-a" }, spec: { containers: [{ name: "tracker" }] } }] }),
      log: () => Promise.resolve({ not: "text" }),
    });

    expect(await clusterReaderOver(apis).readLogSignals(trackerPods)).toMatchObject({ pods: 2, containers: 1, unread: 0, lines: 0 });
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
    "/apis/apps/v1/deployments": {
      kind: "DeploymentList",
      apiVersion: "apps/v1",
      items: [
        {
          metadata: { name: "opensource-tracker", namespace: "opensource-tracker" },
          spec: { replicas: 2, selector: { matchLabels: { app: "opensource-tracker" } }, template: { spec: { containers: [{ name: "tracker", image: "tracker:1" }] } } },
          status: { replicas: 2, readyReplicas: 1, availableReplicas: 1, updatedReplicas: 2 },
        },
      ],
    },
    "/apis/batch/v1/cronjobs": {
      kind: "CronJobList",
      apiVersion: "batch/v1",
      items: [
        {
          metadata: { name: "opensource-tracker-refresh", namespace: "opensource-tracker" },
          spec: { schedule: "*/15 * * * *", suspend: true, jobTemplate: { spec: { template: { spec: { containers: [{ name: "refresh", image: "curlimages/curl" }] } } } } },
          status: { lastSuccessfulTime: "2026-12-19T18:15:00Z" },
        },
      ],
    },
    "/apis/batch/v1/jobs": {
      kind: "JobList",
      apiVersion: "batch/v1",
      items: [
        {
          metadata: {
            name: "opensource-tracker-refresh-29436705",
            namespace: "opensource-tracker",
            ownerReferences: [{ apiVersion: "batch/v1", kind: "CronJob", name: "opensource-tracker-refresh", uid: "99" }],
          },
          spec: { template: { spec: { containers: [{ name: "refresh", image: "curlimages/curl" }] } } },
          status: { startTime: "2026-12-19T19:45:00Z", active: 1 },
        },
      ],
    },
    "/api/v1/namespaces/opensource-tracker/pods": {
      kind: "PodList",
      apiVersion: "v1",
      items: [{ metadata: { name: "tracker-0", namespace: "opensource-tracker" }, spec: { containers: [{ name: "tracker", image: "tracker:1" }] } }],
    },
    // A string is served as plain text, the way the API serves a pod's log.
    "/api/v1/namespaces/opensource-tracker/pods/tracker-0/log": trackerLog,
  };

  let dir: string;
  let kubeconfigPath: string;
  let server: Server;
  /** `METHOD path` of every request the fake API received. */
  let requests: string[];
  /** The query of the last request to each path. */
  let queries: Record<string, Record<string, string>>;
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
    queries = {};
    authorizations = new Set();
    failWith = {};
    server = createServer((request, response) => {
      const { pathname: path, searchParams } = new URL(request.url ?? "/", "http://localhost");
      requests.push(`${request.method ?? ""} ${path}`);
      queries[path] = Object.fromEntries(searchParams);
      authorizations.add(request.headers.authorization);
      const code = failWith[path] ?? (path in routes ? 200 : 404);
      const body = code === 200 ? routes[path] : { kind: "Status", apiVersion: "v1", status: "Failure", code };
      response.writeHead(code, { "content-type": typeof body === "string" ? "text/plain" : "application/json" });
      response.end(typeof body === "string" ? body : JSON.stringify(body));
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

  it("reads Deployments, CronJobs, Jobs and the log signals through the real client, with GET requests only", async () => {
    const reader = clusterReaderFromKubeconfig(kubeconfigPath);

    expect(await reader.listDeployments()).toEqual([
      {
        metadata: { name: "opensource-tracker", namespace: "opensource-tracker", labels: {} },
        spec: { replicas: 2, containers: [{ name: "tracker", image: "tracker:1" }] },
        status: { replicas: 2, readyReplicas: 1, availableReplicas: 1, updatedReplicas: 2 },
      },
    ]);
    expect(await reader.listCronJobs()).toEqual([
      {
        metadata: { name: "opensource-tracker-refresh", namespace: "opensource-tracker", labels: {} },
        spec: { schedule: "*/15 * * * *", suspend: true },
        status: { lastSuccessfulTime: "2026-12-19T18:15:00.000Z" },
      },
    ]);
    expect(await reader.listJobs()).toEqual([
      {
        metadata: {
          name: "opensource-tracker-refresh-29436705",
          namespace: "opensource-tracker",
          labels: {},
          ownerReferences: [{ kind: "CronJob", name: "opensource-tracker-refresh" }],
        },
        status: { startTime: "2026-12-19T19:45:00.000Z", active: 1 },
      },
    ]);
    expect(await reader.readLogSignals(trackerPods)).toEqual({
      pods: 1,
      containers: 1,
      unread: 0,
      lines: 10,
      signals: [
        { name: "github-rate-limited", count: 4, firstAt: "2026-12-19T19:31:05.004Z", lastAt: "2026-12-19T19:58:40.991Z" },
        { name: "store-write-failing", count: 3, firstAt: "2026-12-19T19:41:00.000Z", lastAt: "2026-12-19T19:41:00.200Z" },
      ],
    });

    expect(requests).toEqual([
      "GET /apis/apps/v1/deployments",
      "GET /apis/batch/v1/cronjobs",
      "GET /apis/batch/v1/jobs",
      "GET /api/v1/namespaces/opensource-tracker/pods",
      "GET /api/v1/namespaces/opensource-tracker/pods/tracker-0/log",
    ]);
    expect(queries["/api/v1/namespaces/opensource-tracker/pods"]).toEqual({ labelSelector: "app=opensource-tracker" });
    expect(queries["/api/v1/namespaces/opensource-tracker/pods/tracker-0/log"]).toEqual({
      container: "tracker",
      sinceSeconds: "1800",
      tailLines: "2000",
      timestamps: "true",
    });
  });

  it("skips a container whose log the API has not got (the client's HTTP 400)", async () => {
    failWith["/api/v1/namespaces/opensource-tracker/pods/tracker-0/log"] = 400;

    expect(await clusterReaderFromKubeconfig(kubeconfigPath).readLogSignals(trackerPods)).toMatchObject({ pods: 1, containers: 0, unread: 1, lines: 0 });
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

  it.each([undefined, "in-cluster"])("reads through the pod's ServiceAccount (loadFromCluster) for kubeconfig %s", async (value) => {
    const fromCluster = vi.spyOn(KubeConfig.prototype, "loadFromCluster").mockImplementation(function (this: KubeConfig) {
      this.loadFromFile(kubeconfigPath);
    });
    try {
      expect(await clusterReaderFromKubeconfig(value).listNodes()).toHaveLength(1);
      expect(fromCluster).toHaveBeenCalledTimes(1);
    } finally {
      fromCluster.mockRestore();
    }
  });

  it("reports an unusable in-cluster setup as unreachable, without the parser's text", async () => {
    const fromCluster = vi.spyOn(KubeConfig.prototype, "loadFromCluster").mockImplementation(() => {
      throw Object.assign(new Error("token s3cret"), { code: "ENOENT" });
    });
    try {
      await expect(clusterReaderFromKubeconfig("in-cluster").listNodes()).rejects.toMatchObject({
        name: "ClusterUnreachableError",
        message: "load kubeconfig: kubeconfig cannot be used (ENOENT)",
      });
    } finally {
      fromCluster.mockRestore();
    }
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
  const clientCall = /\bloaded\.(\w+)\.(\w+)/g;

  it("never mentions a create, patch, replace, delete, exec or connect method", () => {
    // The one exception: the GET of a node's kubelet summary (`stats/summary`), a read that fails quietly without `nodes/proxy`.
    expect((source.match(writeVerb) ?? []).filter((word) => word !== "connectGetNodeProxyWithPath")).toEqual([]);
  });

  it("never reads a Secret", () => {
    expect(source.match(secretRead) ?? []).toEqual([]);
  });

  it("calls only list methods on the client, and the one read of a pod's log", () => {
    const calls = [...source.matchAll(clientCall)].map((match) => `${match[1] ?? ""}.${match[2] ?? ""}`);

    // Every call the module makes, in the order of the source. A new one has to be added here by hand.
    expect(calls).toEqual([
      "customObjects.listClusterCustomObject",
      "customObjects.listClusterCustomObject",
      // The metrics API's PodMetrics (Task 10e): metrics.k8s.io, a list.
      "customObjects.listClusterCustomObject",
      "core.listNode",
      "core.listPodForAllNamespaces",
      "core.listEventForAllNamespaces",
      "core.listPersistentVolumeClaimForAllNamespaces",
      "networking.listIngressForAllNamespaces",
      "apps.listDeploymentForAllNamespaces",
      "batch.listCronJobForAllNamespaces",
      "batch.listJobForAllNamespaces",
      // The kubelet summary of a pressured node (GET /api/v1/nodes/<n>/proxy/stats/summary), only its filesystem use.
      "core.connectGetNodeProxyWithPath",
      "core.listNamespacedPod",
      "core.readNamespacedPodLog",
    ]);
    // Two calls are not lists: the GET of a pod's log, which the `view` role allows, and the GET of a node's summary.
    expect(calls.filter((call) => !/^\w+\.list[A-Z]/.test(call))).toEqual(["core.connectGetNodeProxyWithPath", "core.readNamespacedPodLog"]);
    // The client is reached through `loaded` and nothing else, so the list above is all of it.
    expect(source.match(/\b(?:core|apps|batch|networking|customObjects)\.\w+\(/g)).toHaveLength(calls.length);
  });

  it("reads a log only to count: with a bound on the lines, and never following or going back to an earlier container", () => {
    const logCall = /readNamespacedPodLog\(\{([^}]*)\}\)/.exec(source)?.[1] ?? "";

    expect(logCall.split(",").map((part) => part.trim().split(":")[0]).sort()).toEqual(["container", "name", "namespace", "sinceSeconds", "tailLines", "timestamps"]);
    expect(source).toContain("Math.min(MAX_LOG_TAIL_LINES,");
    expect(source).toContain("export const MAX_LOG_TAIL_LINES = 2000;");
    expect(source).toContain("export const LOG_WINDOW_SECONDS = 1800;");
    expect(source).not.toMatch(/\b(?:follow|previous)\b\s*:/);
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
    // Another read next to the pod log would show in the list of calls: it matches the same pattern.
    expect([..."loaded.core.readNamespacedConfigMap(request)".matchAll(clientCall)].map((match) => match[2])).toEqual(["readNamespacedConfigMap"]);
  });
});

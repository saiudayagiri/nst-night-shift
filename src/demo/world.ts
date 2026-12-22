import type { SiteFetch, SiteProbeOptions, SiteResponse } from "../checks/sites.ts";
import type { TrackerFetch } from "../checks/tracker.ts";
import { parseConfig, type Config } from "../config.ts";
import type { CrewOptions } from "../crew.ts";
import type { PullRequest, RepoReader, Review, WorkflowRun } from "../tools/github-read.ts";
import { ClusterUnreachableError, type ClusterReader, type RawDeployment, type RawEvent, type RawJob, type RawNode, type RawPod } from "../tools/k8s.ts";

/**
 * The inputs of the demo: a cluster, three sites, a repo and the tracker, all simulated in memory.
 * The crew reads them through its real checks. While `broken()` is true they show:
 *
 * - `checkout-api` (namespace `shop`) crash-loops: both pods, no replica available.
 * - Node `demo-w-2` cannot mount its Longhorn volumes: `postgres-0`, `loki-0` and `grafana-0` are
 *   stuck Pending on it. They must end up under one root, the node's volume finding.
 * - `https://shop.demo.example` times out; the docs home page takes 4 to 5 s (the simulated pulse in `run.ts`).
 * - A student namespace (`s-…`) has a failed run: the issue shows counts only.
 * - Pull request #12 of the demo repo has waited 5 days for a review.
 *
 * When `broken()` turns false all of it clears.
 */

export const DEMO_ISSUES_REPO = "demo/night-shift-demo";
export const DEMO_TRACKER_REPO = "demo/demo-app";
export const DEMO_SITES = ["https://shop.demo.example", "https://docs.demo.example", "https://status.demo.example"];
export const STUDENT_NAMESPACE = "s-ada-4821";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const MOUNT_MESSAGE =
  'MountVolume.MountDevice failed for volume "pvc-1b2c3d" : rpc error: code = Internal desc = mount failed: exit status 32 mounting /dev/longhorn/pvc-1b2c3d already mounted or mount point busy';

export function demoConfig(): Config {
  return parseConfig({
    clusters: [{ name: "demo", kubeconfig: "/dev/null" }],
    urls: DEMO_SITES.map((url) => ({ url, cluster: "demo", namespace: "shop" })),
    repo: DEMO_TRACKER_REPO,
    issuesRepo: DEMO_ISSUES_REPO,
    pulseUrls: [],
    journeys: [{ name: "docs-home", label: "Docs home page", url: "https://docs.demo.example/" }],
    diagnostics: { refreshWorkflow: null },
    access: { demo: "kubectl --context demo" },
  });
}

export interface DemoWorldOptions {
  /** True while the simulated problems are there. */
  readonly broken: () => boolean;
  /** Wall clock in milliseconds. Default: `Date.now`. */
  readonly clock?: () => number;
}

export type DemoWorld = Pick<CrewOptions, "clusterReader" | "siteProbe" | "repoReader" | "trackerFetch">;

export function demoWorld(options: DemoWorldOptions): DemoWorld {
  const { broken } = options;
  const clock = options.clock ?? Date.now;
  const ago = (ms: number): string => new Date(clock() - ms).toISOString();

  function pods(): RawPod[] {
    const sick = broken();
    const crashing = (hash: string, suffix: string, restarts: number): RawPod => ({
      metadata: {
        name: `checkout-api-${hash}-${suffix}`,
        namespace: "shop",
        creationTimestamp: ago(DAY_MS),
        labels: { app: "checkout-api", "pod-template-hash": hash },
        ownerReferences: [{ kind: "ReplicaSet", name: `checkout-api-${hash}` }],
      },
      spec: { nodeName: "demo-w-1" },
      status: {
        phase: "Running",
        conditions: [{ type: "Ready", status: sick ? "False" : "True" }],
        containerStatuses: [
          {
            name: "api",
            image: "ghcr.io/demo/checkout-api:2.4.0",
            ready: !sick,
            restartCount: sick ? restarts : 0,
            ...(sick
              ? {
                  state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 5m0s restarting failed container" } },
                  lastState: { terminated: { reason: "Error", exitCode: 1, finishedAt: ago(2 * MINUTE_MS) } },
                }
              : {}),
          },
        ],
      },
    });
    const stateful = (name: string, namespace: string): RawPod => ({
      metadata: { name, namespace, creationTimestamp: ago(40 * MINUTE_MS), ownerReferences: [{ kind: "StatefulSet", name: name.replace(/-0$/, "") }] },
      spec: { nodeName: "demo-w-2" },
      status: sick
        ? {
            phase: "Pending",
            conditions: [{ type: "PodScheduled", status: "True" }],
            containerStatuses: [{ name: "main", image: "demo/main:1", ready: false, restartCount: 0, state: { waiting: { reason: "ContainerCreating" } } }],
          }
        : {
            phase: "Running",
            conditions: [{ type: "Ready", status: "True" }],
            containerStatuses: [{ name: "main", image: "demo/main:1", ready: true, restartCount: 0 }],
          },
    });
    return [crashing("6d5f8c7b9d", "x2x4k", 31), crashing("6d5f8c7b9d", "b7q9z", 29), stateful("postgres-0", "data"), stateful("loki-0", "monitoring"), stateful("grafana-0", "monitoring")];
  }

  function events(): RawEvent[] {
    if (!broken()) {
      return [];
    }
    return [
      ["data", "postgres-0", 412],
      ["monitoring", "loki-0", 388],
      ["monitoring", "grafana-0", 301],
    ].map(([namespace, name, count]) => ({
      involvedObject: { kind: "Pod", namespace: String(namespace), name: String(name) },
      type: "Warning",
      reason: "FailedMount",
      message: MOUNT_MESSAGE,
      count: Number(count),
      firstTimestamp: ago(40 * MINUTE_MS),
      lastTimestamp: ago(MINUTE_MS),
    }));
  }

  function deployments(): RawDeployment[] {
    const sick = broken();
    return [
      {
        metadata: { name: "checkout-api", namespace: "shop", creationTimestamp: ago(30 * DAY_MS) },
        spec: { replicas: 2 },
        status: {
          replicas: 2,
          readyReplicas: sick ? 0 : 2,
          availableReplicas: sick ? 0 : 2,
          updatedReplicas: 2,
          conditions: [
            { type: "Available", status: sick ? "False" : "True", reason: sick ? "MinimumReplicasUnavailable" : "MinimumReplicasAvailable" },
            { type: "Progressing", status: "True", reason: "NewReplicaSetAvailable" },
          ],
        },
      },
    ];
  }

  function jobs(): RawJob[] {
    if (!broken()) {
      return [];
    }
    return [
      {
        metadata: { name: "train-model-7", namespace: STUDENT_NAMESPACE },
        status: {
          startTime: ago(25 * MINUTE_MS),
          failed: 4,
          conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded", lastTransitionTime: ago(8 * MINUTE_MS) }],
        },
      },
    ];
  }

  const nodes = (): RawNode[] =>
    ["demo-w-1", "demo-w-2"].map((name) => ({ metadata: { name }, status: { conditions: [{ type: "Ready", status: "True" }] } }));
  const read = <T>(list: () => T[]): Promise<T[]> => {
    try {
      return Promise.resolve(list());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new ClusterUnreachableError("read", "error"));
    }
  };
  const clusterReader: ClusterReader = {
    listNodes: () => read(nodes),
    listPods: () => read(pods),
    listEvents: () => read(events),
    listPVCs: () => read(() => []),
    listIngressTLS: () => read(() => []),
    listDeployments: () => read(deployments),
    listCronJobs: () => read(() => []),
    listJobs: () => read(jobs),
    readLogSignals: () => Promise.resolve({ pods: 0, containers: 0, unread: 0, lines: 0, signals: [] }),
  };

  // Sites. The prober's clock moves by the latency each answer is said to take: nothing really waits.
  let siteClock = 0;
  const siteFetch: SiteFetch = (url) => {
    const host = new URL(url).host;
    if (broken() && host === "shop.demo.example") {
      return Promise.reject(Object.assign(new Error("connect timed out"), { code: "ETIMEDOUT" }));
    }
    siteClock += 120;
    const response: SiteResponse = { status: 200, headers: { get: () => null }, text: () => Promise.resolve("ok") };
    return Promise.resolve(response);
  };
  const siteProbe: SiteProbeOptions = {
    fetch: siteFetch,
    tlsProbe: () => Promise.resolve({ validTo: new Date(clock() + 200 * DAY_MS).toISOString() }),
    clock: () => siteClock,
    retryDelayMs: 0,
  };

  // The repo: one pull request that waits for a review until the problems clear.
  const pulls = (): PullRequest[] => [{ number: 12, title: "Add a dark mode toggle", author: "demo-student", draft: false, createdAt: ago(5 * DAY_MS + 3_600_000) }];
  const reviews = (): Review[] => (broken() ? [] : [{ state: "APPROVED", author: "maintainer", bot: false }]);
  const run: WorkflowRun = {
    id: 9001,
    workflow: "CI",
    workflowId: 1,
    event: "push",
    status: "completed",
    conclusion: "success",
    createdAt: ago(3_600_000),
    url: `https://github.com/${DEMO_TRACKER_REPO}/actions/runs/9001`,
    headRepo: DEMO_TRACKER_REPO,
  };
  const repoReader: RepoReader = {
    repo: DEMO_TRACKER_REPO,
    listOpenPulls: () => Promise.resolve(broken() ? pulls() : []),
    listReviews: () => Promise.resolve(reviews()),
    listRuns: () => Promise.resolve([run]),
    listRunJobs: () => Promise.resolve([]),
    readJobLog: () => Promise.resolve({ readable: false, reason: "HTTP 404" }),
    listDependabotAlerts: () => Promise.resolve({ readable: true, alerts: [], more: false }),
    getCommit: () => Promise.resolve(undefined),
    readFile: () => Promise.resolve(undefined),
    rateLimit: () => undefined,
  };

  const trackerFetch: TrackerFetch = (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/api/health") {
      return Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true }) });
    }
    const period = searchParams.get("period");
    return Promise.resolve(
      period === null
        ? { status: 404, json: () => Promise.resolve({ error: "unknown period" }) }
        : { status: 200, json: () => Promise.resolve({ cachedAt: ago(10 * MINUTE_MS), count: 1200, fresh: true }) },
    );
  };

  return { clusterReader: () => clusterReader, siteProbe, repoReader, trackerFetch };
}

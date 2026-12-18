import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkCertificates,
  checkNodes,
  checkPods,
  checkPVCs,
  clusterFindings,
  restartCounts,
  scoutCluster,
  workloadSubject,
  type ClusterCheckContext,
} from "../../src/checks/cluster.ts";
import { fingerprintOf, type Finding } from "../../src/findings.ts";
import {
  ClusterReadError,
  ClusterUnreachableError,
  type ClusterReader,
  type IngressTLS,
  type RawEvent,
  type RawNode,
  type RawPod,
  type RawPVC,
} from "../../src/tools/k8s.ts";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/cluster/${name}.json`, import.meta.url), "utf8"));
}

const nodes = fixture("nodes") as RawNode[];
const crashloopPods = fixture("pods-crashloop") as RawPod[];
const restartPods = fixture("pods-restarts") as RawPod[];
const pendingPods = fixture("pods-pending") as RawPod[];
const imagePullPods = fixture("pods-image-pull") as RawPod[];
const tunnelPods = fixture("pods-tunnel") as RawPod[];
const events = fixture("events") as RawEvent[];
const pvcs = fixture("pvcs") as RawPVC[];
const ingressTLS = fixture("ingress-tls") as IngressTLS[];

const context: ClusterCheckContext = {
  cluster: "pune",
  now: new Date("2026-12-19T20:00:00.000Z"),
  thresholds: { podRestartsPerHour: 5, podPendingMinutes: 10, pvcUsagePercent: 80, certExpiryDays: 14 },
};

/** The parts of a Finding a rule decides, without the fingerprint and firstSeen every Finding shares. */
function summary(findings: readonly Finding[]): [kind: string, severity: string, subject: string, detail: string][] {
  return findings.map(({ kind, severity, subject, detail }) => [kind, severity, subject, detail]);
}

describe("checkNodes", () => {
  it("reports every node whose Ready condition is not True", () => {
    expect(summary(checkNodes(nodes, context))).toEqual([
      [
        "node-not-ready",
        "critical",
        "node/pune-worker-1",
        "Ready is False (KubeletNotReady: container runtime network not ready: NetworkReady=false)",
      ],
      [
        "node-not-ready",
        "critical",
        "node/pune-worker-2",
        "Ready is Unknown (NodeStatusUnknown: Kubelet stopped posting node status.)",
      ],
      ["node-not-ready", "critical", "node/pune-worker-3", "no Ready condition reported"],
    ]);
  });

  it("stamps the cluster, the tick time and a fingerprint of (cluster, kind, subject)", () => {
    const [first] = checkNodes(nodes, context);

    expect(first).toMatchObject({
      cluster: "pune",
      firstSeen: "2026-12-19T20:00:00.000Z",
      fingerprint: fingerprintOf("pune", "node-not-ready", "node/pune-worker-1"),
    });
  });
});

describe("checkPods: CrashLoopBackOff", () => {
  it("reports one finding per workload, and skips healthy and finished pods", () => {
    expect(summary(checkPods(crashloopPods, [], context))).toEqual([
      [
        "pod-crashloop",
        "critical",
        "deployment/tracker/api",
        "pod api-6d5f8c7b9d-b7q9z: container api: CrashLoopBackOff, 40 restarts, last exit: Error, exit code 1 (and 1 more pod)",
      ],
      [
        "pod-crashloop",
        "critical",
        "pod/tracker/postgres-0",
        "pod postgres-0: container fix-permissions: CrashLoopBackOff, 12 restarts",
      ],
    ]);
  });

  it("keeps the fingerprint when the restart count climbs and the pod is replaced", () => {
    const [before] = checkPods(crashloopPods, [], context);
    const replaced = structuredClone(crashloopPods.slice(0, 1));
    const pod = replaced[0];
    if (pod?.metadata === undefined) {
      throw new Error("fixture has no pod");
    }
    pod.metadata.name = "api-6d5f8c7b9d-zzzzz";
    for (const status of pod.status?.containerStatuses ?? []) {
      status.restartCount = 99;
    }
    const [after] = checkPods(replaced, [], { ...context, now: new Date("2026-12-19T20:30:00.000Z") });

    expect(after?.detail).toContain("99 restarts");
    expect(after?.fingerprint).toBe(before?.fingerprint);
  });
});

describe("checkPods: restarts in the last hour", () => {
  it("counts every restart of a pod younger than an hour, and skips older pods without an earlier count", () => {
    expect(summary(checkPods(restartPods, [], context))).toEqual([
      [
        "pod-restarts",
        "warning",
        "deployment/tracker/worker",
        "pod worker-7f9c5d8b6-young: 7 restarts in the last hour, last exit: Error, exit code 2",
      ],
    ]);
  });

  it("uses the counts from an hour ago for older pods", () => {
    const restartsAnHourAgo = {
      "tracker/old-busy/main": 30,
      "tracker/old-busy/sidecar": 3,
      "tracker/old-calm/main": 38,
    };

    expect(summary(checkPods(restartPods, [], { ...context, restartsAnHourAgo }))).toEqual([
      [
        "pod-restarts",
        "warning",
        "pod/tracker/old-busy",
        "pod old-busy: 10 restarts in the last hour, last exit: OOMKilled, exit code 137",
      ],
      ["pod-restarts", "warning", "deployment/tracker/worker", expect.stringContaining("7 restarts")],
    ]);
  });

  it("respects the threshold", () => {
    const strict = { ...context, thresholds: { ...context.thresholds, podRestartsPerHour: 4 } };

    expect(checkPods(restartPods, [], strict).map((finding) => finding.subject)).toEqual([
      "pod/tracker/cache-0",
      "deployment/tracker/worker",
    ]);
  });

  it("restartCounts snapshots every container for a later tick", () => {
    expect(restartCounts(restartPods)).toEqual({
      "tracker/worker-7f9c5d8b6-young/worker": 7,
      "tracker/cache-0/redis": 5,
      "tracker/old-no-baseline/main": 40,
      "tracker/old-busy/main": 40,
      "tracker/old-busy/sidecar": 3,
      "tracker/old-calm/main": 40,
    });
  });
});

describe("checkPods: Pending", () => {
  it("reports pods Pending for more than the threshold, with the reason", () => {
    expect(summary(checkPods(pendingPods, events, context))).toEqual([
      ["pod-pending", "warning", "pod/gpu-jobs/creating", "pod creating: Pending for 15 min: container main: ContainerCreating"],
      [
        "pod-pending",
        "warning",
        "pod/gpu-jobs/notebook-0",
        'pod notebook-0: Pending for 20 min: ContainerCreating (FailedMount: MountVolume.SetUp failed for volume "data" : persistentvolumeclaim "notebook-data" not found)',
      ],
      ["pod-pending", "warning", "pod/gpu-jobs/silent", "pod silent: Pending for 15 min: no reason reported"],
      [
        "pod-pending",
        "warning",
        "pod/gpu-jobs/trainer-0",
        "pod trainer-0: Pending for 25 min: Unschedulable: 0/3 nodes are available: 3 Insufficient nvidia.com/gpu.",
      ],
    ]);
  });
});

describe("checkPods: image pull", () => {
  it("reports ImagePullBackOff and ErrImagePull, and not as Pending as well", () => {
    expect(summary(checkPods(imagePullPods, [], context))).toEqual([
      [
        "image-pull",
        "warning",
        "pod/tracker/docs-0",
        "pod docs-0: container docs: ErrImagePull: manifest unknown (image ghcr.io/nst-sdc/docs:latest)",
      ],
      [
        "image-pull",
        "warning",
        "deployment/tracker/leaderboard",
        'pod leaderboard-64b8f9d7c5-p0d1a: container leaderboard: ImagePullBackOff: Back-off pulling image "ghcr.io/nst-sdc/leaderboard:2.0.0" (image ghcr.io/nst-sdc/leaderboard:2.0.0)',
      ],
      [
        "image-pull",
        "warning",
        "pod/tracker/migrate-0",
        "pod migrate-0: container wait-for-db: ImagePullBackOff (image unknown)",
      ],
    ]);
  });
});

describe("checkPods: tunnel-down", () => {
  it("reports tunnel workloads with a pod that is not Ready, as critical and instead of the generic rules", () => {
    expect(summary(checkPods(tunnelPods, [], context))).toEqual([
      [
        "tunnel-down",
        "critical",
        "deployment/cloudflare/cloudflared",
        "1 of 2 tunnel pods Ready; pod cloudflared-5b7d9c6f4-aaaaa: container cloudflared: CrashLoopBackOff: back-off 5m0s restarting failed container",
      ],
      [
        "tunnel-down",
        "critical",
        "pod/sites/relay-0",
        "0 of 1 tunnel pod Ready; pod relay-0: ContainersNotReady: containers with unready status: [relay]",
      ],
      [
        "tunnel-down",
        "critical",
        "pod/team-memory/edge-0",
        "0 of 1 tunnel pod Ready; pod edge-0: Pending: Unschedulable: 0/2 nodes are available: 2 node(s) had untolerated taint.",
      ],
      // "funnel" is not a tunnel: it gets the generic rule.
      ["pod-crashloop", "critical", "deployment/sites/funnel", expect.stringContaining("CrashLoopBackOff")],
    ]);
  });
});

describe("workloadSubject", () => {
  it.each<[string, RawPod, string]>([
    [
      "a Deployment's pod",
      {
        metadata: {
          name: "api-6d5f-x",
          namespace: "tracker",
          labels: { "pod-template-hash": "6d5f" },
          ownerReferences: [{ kind: "ReplicaSet", name: "api-6d5f" }],
        },
      },
      "deployment/tracker/api",
    ],
    [
      "a bare ReplicaSet's pod",
      { metadata: { name: "rs-x", namespace: "tracker", ownerReferences: [{ kind: "ReplicaSet", name: "rs" }] } },
      "replicaset/tracker/rs",
    ],
    [
      "a DaemonSet's pod",
      { metadata: { name: "agent-x", namespace: "kube-system", ownerReferences: [{ kind: "DaemonSet", name: "agent" }] } },
      "daemonset/kube-system/agent",
    ],
    ["a Job's pod", { metadata: { name: "job-x", ownerReferences: [{ kind: "Job", name: "job" }] } }, "job/default/job"],
    [
      "a StatefulSet's pod",
      { metadata: { name: "db-0", namespace: "tracker", ownerReferences: [{ kind: "StatefulSet", name: "db" }] } },
      "pod/tracker/db-0",
    ],
    ["a pod without a name", {}, "pod/default/unknown"],
  ])("names %s", (_name, pod, subject) => {
    expect(workloadSubject(pod)).toBe(subject);
  });
});

describe("checkPVCs", () => {
  it("reports PVCs over the threshold and skips the ones without metrics", () => {
    expect(summary(checkPVCs(pvcs, context))).toEqual([
      ["pvc-usage", "warning", "pvc/tracker/postgres-data", "91% used (9.1 GiB of 10.0 GiB)"],
      ["pvc-usage", "critical", "pvc/team-memory/ollama-models", "97% used (48.5 GiB of 50.0 GiB)"],
    ]);
  });
});

describe("checkCertificates", () => {
  it("reports certificates that expire within the threshold or already have", () => {
    expect(summary(checkCertificates(ingressTLS, context))).toEqual([
      [
        "cert-expiring",
        "warning",
        "certificate/tracker/os-nstsdc-org",
        "expires in 9 days (2026-12-28T20:00:00.000Z) for os.nstsdc.org; served by ingress tracker",
      ],
      [
        "cert-expiring",
        "critical",
        "certificate/cluster-ui/cluster-nstsdc-org",
        "expired 2 days ago (2026-12-17T08:00:00.000Z) for cluster.nstsdc.org",
      ],
      [
        "cert-expiring",
        "warning",
        "certificate/tracker/exactly-at-threshold",
        "expires in 14 days (2027-01-02T20:00:00.000Z)",
      ],
      [
        "cert-expiring",
        "warning",
        "tls/legacy/annotated-tls",
        "expires in 1 day (2026-12-20T20:00:00.000Z) for old.nstsdc.org; served by ingress old",
      ],
    ]);
  });
});

describe("clusterFindings", () => {
  it("runs every rule and gives each problem its own fingerprint", () => {
    const pods = [...crashloopPods, ...restartPods, ...pendingPods, ...imagePullPods, ...tunnelPods];
    const findings = clusterFindings({ nodes, pods, events, pvcs, ingressTLS }, context);

    expect([...new Set(findings.map((finding) => finding.kind))].sort()).toEqual([
      "cert-expiring",
      "image-pull",
      "node-not-ready",
      "pod-crashloop",
      "pod-pending",
      "pod-restarts",
      "pvc-usage",
      "tunnel-down",
    ]);
    expect(new Set(findings.map((finding) => finding.fingerprint)).size).toBe(findings.length);
  });

  it("finds nothing in an empty snapshot", () => {
    expect(clusterFindings({}, context)).toEqual([]);
  });
});

describe("scoutCluster", () => {
  const healthy: ClusterReader = {
    listNodes: () => Promise.resolve(nodes),
    listPods: () => Promise.resolve(crashloopPods),
    listEvents: () => Promise.resolve(events),
    listPVCs: () => Promise.resolve(pvcs),
    listIngressTLS: () => Promise.resolve(ingressTLS),
  };

  function failing(error: (operation: string) => unknown): ClusterReader {
    const fail = (operation: string) => () => Promise.reject(error(operation) as Error);
    return {
      listNodes: fail("list nodes"),
      listPods: fail("list pods"),
      listEvents: fail("list events"),
      listPVCs: fail("list pvcs"),
      listIngressTLS: fail("list ingresses"),
    };
  }

  it("reads the cluster and applies every rule", async () => {
    const findings = await scoutCluster(healthy, context);

    expect(findings).toEqual(clusterFindings({ nodes, pods: crashloopPods, events, pvcs, ingressTLS }, context));
    expect(findings.length).toBeGreaterThan(0);
  });

  it("turns a reader that times out into one cluster-unreachable finding", async () => {
    const reader = failing((operation) => new ClusterUnreachableError(operation, "timeout after 15 s"));

    expect(await scoutCluster(reader, context)).toEqual([
      {
        fingerprint: fingerprintOf("pune", "cluster-unreachable", "cluster/pune"),
        cluster: "pune",
        kind: "cluster-unreachable",
        severity: "critical",
        subject: "cluster/pune",
        detail:
          "Kubernetes API not reachable (nodes: timeout after 15 s; pods: timeout after 15 s; events: timeout after 15 s; pvcs: timeout after 15 s; ingress TLS: timeout after 15 s)",
        firstSeen: "2026-12-19T20:00:00.000Z",
      },
    ]);
  });

  it("reports a cluster that answers but lets nothing be read as a critical cluster-read-failed", async () => {
    const reader = failing((operation) => new ClusterReadError(operation, "HTTP 401", { status: 401 }));

    expect(summary(await scoutCluster(reader, context))).toEqual([
      [
        "cluster-read-failed",
        "critical",
        "cluster/pune",
        "could not read: nodes: HTTP 401; pods: HTTP 401; events: HTTP 401; pvcs: HTTP 401; ingress TLS: HTTP 401",
      ],
    ]);
  });

  it("keeps the findings from what it could read when one read fails", async () => {
    const reader: ClusterReader = {
      ...healthy,
      listEvents: () => Promise.reject(new ClusterUnreachableError("list events", "timeout after 15 s")),
    };
    const [first, ...rest] = await scoutCluster(reader, context);

    expect(first).toMatchObject({
      kind: "cluster-read-failed",
      severity: "warning",
      detail: "could not read: events: timeout after 15 s",
    });
    expect(rest).toEqual(clusterFindings({ nodes, pods: crashloopPods, pvcs, ingressTLS }, context));
  });

  it("does not crash on a reader that throws, and publishes only the error's name", async () => {
    const reader: ClusterReader = {
      ...healthy,
      listPods: () => {
        throw new TypeError("token abc123 at https://10.0.0.1:6443");
      },
    };
    const [first] = await scoutCluster(reader, context);

    expect(first?.detail).toBe("could not read: pods: TypeError");
  });
});

import { describe, expect, it } from "vitest";
import { scoutCluster } from "../../src/checks/cluster.ts";
import { userRunFindings, userRunsOf, withoutUserNamespaces, type UserRun } from "../../src/checks/user-runs.ts";
import type { ClusterReader, RawDeployment, RawEvent, RawJob, RawPod } from "../../src/tools/k8s.ts";

const NOW = new Date("2026-12-18T12:00:00.000Z");
const context = { cluster: "rishihood", prefix: "s-", now: NOW, windowMs: 30 * 60_000 };

function at(time: string): string {
  return `2026-12-18T${time}:00.000Z`;
}

const oomPod = (namespace: string, name: string, finishedAt: string): RawPod => ({
  metadata: { namespace, name },
  status: { phase: "Running", containerStatuses: [{ name: "main", lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt } } }] },
});
const failedJob = (namespace: string, name: string, reason: string, time: string): RawJob => ({
  metadata: { namespace, name },
  status: { conditions: [{ type: "Failed", status: "True", reason, lastTransitionTime: at(time) }] },
});
const podEvent = (namespace: string, name: string, reason: string, time: string): RawEvent => ({
  involvedObject: { kind: "Pod", namespace, name },
  reason,
  lastTimestamp: at(time),
});
const dead = (namespace: string, name: string, time: string): RawDeployment => ({
  metadata: { namespace, name },
  spec: { replicas: 1 },
  status: { availableReplicas: 0, conditions: [{ type: "Available", status: "False", lastTransitionTime: at(time) }] },
});
const pending = (namespace: string, name: string, created: string, message: string): RawPod => ({
  metadata: { namespace, name, creationTimestamp: at(created) },
  status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message }] },
});

function reasons(runs: readonly UserRun[]): string[] {
  return runs.map((run) => `${run.namespace}/${run.name}: ${run.reason}`).sort();
}

describe("userRunsOf: stopped", () => {
  it("finds an OOMKilled pod, a failed Job, a missed deadline, an empty Deployment, an eviction, a preemption and a node going down", () => {
    const runs = userRunsOf(
      {
        pods: [oomPod("s-alice", "train", at("11:50"))],
        jobs: [failedJob("s-carol", "j1", "BackoffLimitExceeded", "11:45"), failedJob("s-carol", "j2", "DeadlineExceeded", "11:55")],
        deployments: [dead("s-dave", "workspace", "11:40")],
        events: [podEvent("s-erin", "p", "Evicted", "11:55"), podEvent("s-erin", "q", "Preempted", "11:56"), podEvent("s-fay", "r", "NodeNotReady", "11:31")],
      },
      context,
    );

    expect(reasons(runs)).toEqual([
      "s-alice/train: OOMKilled",
      "s-carol/j1: job failed",
      "s-carol/j2: deadline exceeded",
      "s-dave/workspace: no replicas available",
      "s-erin/p: evicted",
      "s-erin/q: preempted",
      "s-fay/r: node down",
    ]);
    expect(runs.every((run) => run.kind === "user-run-stopped" && run.advice.length > 20)).toBe(true);
    expect(runs.find((run) => run.reason === "OOMKilled")?.advice).toMatch(/more memory/);
  });

  it("counts an Evicted pod by its status when no event is left", () => {
    const pod: RawPod = { metadata: { namespace: "s-a", name: "p" }, status: { phase: "Failed", reason: "Evicted", conditions: [{ type: "DisruptionTarget", status: "True", lastTransitionTime: at("11:59") }] } };

    expect(reasons(userRunsOf({ pods: [pod] }, context))).toEqual(["s-a/p: evicted"]);
  });

  it("leaves out what happened before the window, in other namespaces, and what is still fine", () => {
    const runs = userRunsOf(
      {
        pods: [oomPod("s-alice", "old", at("11:00")), oomPod("opensource-tracker", "api", at("11:55")), oomPod("s-x", "future", at("12:30"))],
        jobs: [failedJob("s-carol", "old", "BackoffLimitExceeded", "09:00"), failedJob("tracker", "j", "BackoffLimitExceeded", "11:55"), failedJob("s-carol", "other", "Evicted", "11:55")],
        deployments: [{ ...dead("s-dave", "scaled", "11:40"), spec: { replicas: 0 } }, { ...dead("s-dave", "up", "11:40"), status: { availableReplicas: 1, conditions: [{ type: "Available", status: "False", lastTransitionTime: at("11:40") }] } }],
        events: [podEvent("kube-system", "dns", "Evicted", "11:55"), podEvent("s-erin", "p", "Evicted", "10:00"), { ...podEvent("s-erin", "p", "BackOff", "11:55") }],
      },
      context,
    );

    expect(runs).toEqual([]);
  });

  it("writes one run for one event seen twice, and keeps the key stable for the same event", () => {
    const snapshot = { events: [podEvent("s-a", "p", "Evicted", "11:55"), podEvent("s-a", "p", "Evicted", "11:55")] };

    const first = userRunsOf(snapshot, context);
    expect(first).toHaveLength(1);
    expect(userRunsOf(snapshot, context)[0]?.key).toBe(first[0]?.key);
  });
});

describe("userRunsOf: waiting", () => {
  it("says what a pod Pending for over 30 minutes waits for", () => {
    const runs = userRunsOf(
      {
        pods: [
          pending("s-g", "gpu", "11:00", "0/4 nodes are available: 4 Insufficient nvidia.com/gpu."),
          pending("s-h", "quota", "11:10", "pods is forbidden: exceeded quota: compute"),
          pending("s-i", "room", "11:20", "0/4 nodes are available: 4 Insufficient memory."),
          pending("s-j", "young", "11:45", "Insufficient nvidia.com/gpu"),
          { ...pending("tracker", "api", "10:00", "Insufficient memory") },
        ],
      },
      context,
    );

    expect(reasons(runs)).toEqual(["s-g/gpu: waiting for GPU", "s-h/quota: waiting for quota", "s-i/room: waiting for room"]);
    expect(runs.every((run) => run.kind === "user-run-waiting")).toBe(true);
    expect(runs.find((run) => run.reason === "waiting for GPU")?.advice).toMatch(/at most 1 card/);
  });
});

describe("userRunFindings", () => {
  it("makes one Finding per kind, with counts per reason and no namespace, name or time", () => {
    const runs = userRunsOf(
      {
        pods: [oomPod("s-alice", "a", at("11:50")), oomPod("s-bob", "b", at("11:51")), pending("s-g", "gpu", "11:00", "gpu")],
        events: [podEvent("s-fay", "r", "NodeNotReady", "11:31")],
      },
      context,
    );

    const findings = userRunFindings(runs, context);

    expect(findings.map(({ kind, severity, subject }) => ({ kind, severity, subject }))).toEqual([
      { kind: "user-run-stopped", severity: "warning", subject: "user-runs/rishihood" },
      { kind: "user-run-waiting", severity: "info", subject: "user-runs/rishihood" },
    ]);
    expect(findings[0]?.detail).toBe("3 user runs stopped on rishihood since the last tick: OOMKilled 2, node down 1");
    expect(findings[1]?.detail).toBe("1 user run waiting over 30 min on rishihood: waiting for GPU 1");
    expect(JSON.stringify(findings)).not.toMatch(/s-[a-z]|alice|train/);
    expect(userRunFindings([], context)).toEqual([]);
  });
});

describe("scoutCluster with a user namespace prefix", () => {
  const reader = (parts: { pods?: RawPod[]; events?: RawEvent[]; jobs?: RawJob[]; deployments?: RawDeployment[] }): ClusterReader => ({
    listNodes: () => Promise.resolve([]),
    listPods: () => Promise.resolve(parts.pods ?? []),
    listEvents: () => Promise.resolve(parts.events ?? []),
    listPVCs: () => Promise.resolve([]),
    listIngressTLS: () => Promise.resolve([]),
    listDeployments: () => Promise.resolve(parts.deployments ?? []),
    listCronJobs: () => Promise.resolve([]),
    listJobs: () => Promise.resolve(parts.jobs ?? []),
    readLogSignals: () => Promise.reject(new Error("not asked")),
  });
  const thresholds = { podRestartsPerHour: 5, podPendingMinutes: 10, pvcUsagePercent: 80, certExpiryDays: 14, cronStaleMinutes: 60 };
  const world = {
    pods: [
      oomPod("s-alice", "train", at("11:50")),
      pending("s-g", "gpu", "11:00", "Insufficient nvidia.com/gpu"),
      { metadata: { namespace: "s-k", name: "crash", creationTimestamp: at("08:00") }, status: { phase: "Running", containerStatuses: [{ name: "c", restartCount: 40, state: { waiting: { reason: "CrashLoopBackOff" } } }] } },
    ],
    deployments: [dead("s-dave", "workspace", "11:40")],
  };

  it("keeps student objects out of every other rule and hands the runs on privately", async () => {
    const seen: UserRun[] = [];
    const findings = await scoutCluster(reader(world), { cluster: "rishihood", now: NOW, thresholds, userNamespacePrefix: "s-", onUserRuns: (runs) => void seen.push(...runs) });

    expect(findings.map((finding) => finding.kind).sort()).toEqual(["user-run-stopped", "user-run-waiting"]);
    expect(JSON.stringify(findings)).not.toMatch(/s-[a-z]/);
    expect(reasons(seen)).toEqual(["s-alice/train: OOMKilled", "s-dave/workspace: no replicas available", "s-g/gpu: waiting for GPU"]);
  });

  it("does nothing special without a prefix: the other rules see the namespace, as before", async () => {
    const findings = await scoutCluster(reader(world), { cluster: "rishihood", now: NOW, thresholds });

    expect(findings.some((finding) => finding.kind.startsWith("user-run"))).toBe(false);
    expect(findings.some((finding) => finding.subject.includes("s-"))).toBe(true);
  });
});

describe("withoutUserNamespaces", () => {
  it("drops the objects of user namespaces from every list and keeps an absent list absent", () => {
    const out = withoutUserNamespaces(
      { pods: [oomPod("s-a", "x", at("11:50")), oomPod("tracker", "y", at("11:50"))], events: [podEvent("s-a", "x", "Evicted", "11:55")], ingressTLS: undefined },
      "s-",
    );

    expect(out.pods.map((pod) => pod.metadata?.name)).toEqual(["y"]);
    expect(out.events).toEqual([]);
    expect(out.ingressTLS).toBeUndefined();
  });
});

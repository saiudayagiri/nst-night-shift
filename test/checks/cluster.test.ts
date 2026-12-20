import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkCertificates,
  checkCronJobs,
  checkDeployments,
  checkLogSignals,
  checkNodes,
  checkOomKills,
  checkPods,
  checkPVCs,
  checkVolumeMounts,
  clusterFindings,
  logSubject,
  restartCounts,
  scoutCluster,
  workloadSubject,
  type ClusterCheckContext,
  type LogSignalReading,
  type WatchedCronJob,
} from "../../src/checks/cluster.ts";
import { fingerprintOf, type Finding } from "../../src/findings.ts";
import {
  ClusterReadError,
  ClusterUnreachableError,
  type ClusterReader,
  type IngressTLS,
  type LogSignalRequest,
  type LogSignals,
  type RawCronJob,
  type RawDeployment,
  type RawEvent,
  type RawJob,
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
const deployments = fixture("deployments") as RawDeployment[];
const cronJobs = fixture("cronjobs") as RawCronJob[];
const jobs = fixture("jobs") as RawJob[];
const cronJobPods = fixture("pods-cronjob") as Record<"imagePull" | "error" | "pending" | "running" | "creating", RawPod[]>;
const oomPods = fixture("pods-oom") as RawPod[];

const context: ClusterCheckContext = {
  cluster: "pune",
  now: new Date("2026-12-19T20:00:00.000Z"),
  thresholds: { podRestartsPerHour: 5, podPendingMinutes: 10, pvcUsagePercent: 80, certExpiryDays: 14, cronStaleMinutes: 60 },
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
        "pod api-6d5f8c7b9d-b7q9z: container api: CrashLoopBackOff, 40 restarts, last exit: Error, exit code 1",
      ],
      [
        "oom-killed",
        "critical",
        "deployment/tracker/api",
        "pod api-6d5f8c7b9d-x2x4k: container api: CrashLoopBackOff, 42 restarts, last exit: OOMKilled, exit code 137",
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
    const before = checkPods(crashloopPods, [], context).find((found) => found.kind === "oom-killed");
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

describe("checkOomKills", () => {
  it("reports containers killed for memory in the last 6 hours, one finding per workload about its newest kill", () => {
    expect(summary(checkOomKills(oomPods, context))).toEqual([
      [
        "oom-killed",
        "warning",
        "job/batch/rebuild-1",
        "pod rebuild-1-k8s9d: container rebuild: OOMKilled (exit code 137) at 2026-12-19T19:55:00.000Z, 0 restarts",
      ],
      [
        "oom-killed",
        "warning",
        "deployment/opensource-tracker/opensource-tracker",
        "pod opensource-tracker-7c9d8b6f5-fghij: container tracker: OOMKilled (exit code 137) at 2026-12-19T19:10:00.000Z, 1 restart (and 1 more pod)",
      ],
      // Exit code 137 counts whatever the reason says.
      ["oom-killed", "warning", "pod/tracker/worker-0", "pod worker-0: container worker: Error (exit code 137) at 2026-12-19T15:00:00.000Z, 7 restarts"],
    ]);
  });

  it("leaves out a kill older than 6 hours, one without a time, and an exit that is not an OOM kill", () => {
    const subjects = checkOomKills(oomPods, context).map((finding) => finding.subject);

    expect(subjects).not.toContain("pod/tracker/long-ago-0");
    expect(subjects).not.toContain("pod/tracker/no-time-0");
    expect(subjects).not.toContain("pod/tracker/plain-crash-0");
  });

  it("takes the window from the tick's time: the same kill is out of it one minute past 6 hours", () => {
    const pod = oomPods.filter((candidate) => candidate.metadata?.name === "worker-0");

    expect(checkOomKills(pod, { ...context, now: new Date("2026-12-19T21:00:00.000Z") })).toHaveLength(1);
    expect(checkOomKills(pod, { ...context, now: new Date("2026-12-19T21:01:00.000Z") })).toEqual([]);
    // A kill stamped after the tick (a clock that is ahead) is not counted either.
    expect(checkOomKills(pod, { ...context, now: new Date("2026-12-19T14:59:00.000Z") })).toEqual([]);
  });

  it("reads a reason of OOMKilled without an exit code", () => {
    const pod: RawPod = {
      metadata: { name: "db-0", namespace: "tracker" },
      status: { containerStatuses: [{ lastState: { terminated: { reason: "OOMKilled", finishedAt: "2026-12-19T19:00:00Z" } } }] },
    };

    expect(summary(checkOomKills([pod], context))).toEqual([
      ["oom-killed", "warning", "pod/tracker/db-0", "pod db-0: container unknown: OOMKilled at 2026-12-19T19:00:00.000Z, 0 restarts"],
    ]);
  });
});

describe("checkDeployments", () => {
  it("reports a Deployment with fewer replicas available than asked for, critical when none is", () => {
    expect(summary(checkDeployments(deployments, context))).toEqual([
      ["deployment-degraded", "warning", "deployment/opensource-tracker/opensource-tracker", "1 of 2 replicas available (1 ready, 2 updated)"],
      [
        "deployment-degraded",
        "critical",
        "deployment/tracker/api",
        "0 of 1 replica available (0 ready, 1 updated): MinimumReplicasUnavailable: Deployment does not have minimum availability.; " +
          'ProgressDeadlineExceeded: ReplicaSet "api-6d5f8c7b9d" has timed out progressing.',
      ],
    ]);
  });

  it("leaves a healthy Deployment, one scaled to zero and one that is going away alone", () => {
    const quiet = deployments.filter((deployment) => ["web", "scaled-to-zero", "going-away"].includes(deployment.metadata?.name ?? ""));

    expect(quiet).toHaveLength(3);
    expect(checkDeployments(quiet, context)).toEqual([]);
  });

  it("takes one replica as asked for when the spec names none", () => {
    expect(summary(checkDeployments([{ status: {} }], context))).toEqual([
      ["deployment-degraded", "critical", "deployment/default/unknown", "0 of 1 replica available (0 ready, 0 updated)"],
    ]);
  });
});

describe("checkCronJobs", () => {
  const refresh = { namespace: "opensource-tracker", name: "opensource-tracker-refresh" };
  const stale = "no successful run for 105 min (limit 60 min); last success 2026-12-19T18:15:00.000Z";

  function stopped(pods: readonly RawPod[], watched: readonly WatchedCronJob[] = [refresh], extra: Partial<ClusterCheckContext> = {}): string[] {
    const findings = checkCronJobs(cronJobs, jobs, pods, events, { ...context, cronJobs: watched, ...extra });
    expect(findings.every((finding) => finding.kind === "refresh-cycle-stopped" && finding.severity === "warning")).toBe(true);
    return findings.map((finding) => `${finding.subject}: ${finding.detail}`);
  }

  it("reports a watched CronJob with no success for more than cronStaleMinutes, with the image pull failure of its newest Job's pod", () => {
    expect(stopped(cronJobPods.imagePull)).toEqual([
      `cronjob/opensource-tracker/opensource-tracker-refresh: ${stale}; ` +
        "newest Job opensource-tracker-refresh-29436705, pod opensource-tracker-refresh-29436705-x7k2p: ImagePullBackOff (image curlimages/curl:8.11.0)",
    ]);
  });

  it("gives the exit code when the newest Job's pod ended with an error", () => {
    expect(stopped(cronJobPods.error)).toEqual([
      `cronjob/opensource-tracker/opensource-tracker-refresh: ${stale}; ` +
        "newest Job opensource-tracker-refresh-29436705, pod opensource-tracker-refresh-29436705-m4n5b: Error, exit code 22",
    ]);
  });

  it("gives the scheduler's reason when the newest Job's pod is Pending", () => {
    expect(stopped(cronJobPods.pending)).toEqual([
      `cronjob/opensource-tracker/opensource-tracker-refresh: ${stale}; ` +
        "newest Job opensource-tracker-refresh-29436705, pod opensource-tracker-refresh-29436705-z9y8x: " +
        "Pending: Unschedulable: 0/11 nodes are available: 11 Insufficient memory.",
    ]);
  });

  it("goes by the newest pod when the Job has made more than one", () => {
    const [failed] = cronJobPods.error;
    const retry = structuredClone(cronJobPods.pending[0]);
    if (failed === undefined || retry?.metadata === undefined) {
      throw new Error("fixture has no pod");
    }
    retry.metadata.name = "opensource-tracker-refresh-29436705-newer";
    retry.metadata.creationTimestamp = "2026-12-19T19:50:00Z";

    for (const pods of [[failed, retry], [retry, failed]]) {
      expect(stopped(pods)[0]).toMatch(/pod opensource-tracker-refresh-29436705-newer: Pending: Unschedulable/);
    }
  });

  it("says what the pod is doing when it neither failed nor waits to be scheduled", () => {
    expect(stopped(cronJobPods.running)[0]).toMatch(/pod opensource-tracker-refresh-29436705-r1r2r: phase Running$/);
    expect(stopped(cronJobPods.creating)[0]).toMatch(
      /pod opensource-tracker-refresh-29436705-c0c0c: container refresh: CreateContainerConfigError: secret "cron-secret" not found$/,
    );
  });

  it("says so when the newest Job has no pod, or no Job is left", () => {
    expect(stopped([])).toEqual([
      `cronjob/opensource-tracker/opensource-tracker-refresh: ${stale}; newest Job opensource-tracker-refresh-29436705 has no pod to look at`,
    ]);
    expect(stopped([], [{ namespace: "opensource-tracker", name: "never-refresh" }])).toEqual([
      "cronjob/opensource-tracker/never-refresh: no successful run for 1440 min (limit 60 min); it has never succeeded; " +
        "newest Job never-refresh-29436705 failed (BackoffLimitExceeded) and has no pod to look at",
    ]);
    const findings = checkCronJobs(cronJobs, [], [], [], { ...context, cronJobs: [refresh] });
    expect(findings[0]?.detail).toBe(`${stale}; none of its Jobs is left to look at`);
  });

  it("reports a suspended CronJob whatever its last success, and gives no Job reason", () => {
    expect(stopped(cronJobPods.error, [{ namespace: "opensource-tracker", name: "suspended-refresh" }])).toEqual([
      "cronjob/opensource-tracker/suspended-refresh: the CronJob is suspended (spec.suspend is true); last success 2026-12-19T19:45:20.000Z",
    ]);
  });

  it("leaves a CronJob alone that succeeded within the limit, or is too new to have", () => {
    expect(stopped([], [{ namespace: "opensource-tracker", name: "fresh-refresh" }, { namespace: "opensource-tracker", name: "new-refresh" }])).toEqual([]);
  });

  it("takes the limit from the thresholds", () => {
    const thresholds = { ...context.thresholds, cronStaleMinutes: 120 };

    expect(stopped(cronJobPods.error, [refresh], { thresholds })).toEqual([]);
    expect(stopped([], [{ namespace: "opensource-tracker", name: "fresh-refresh" }], { thresholds: { ...thresholds, cronStaleMinutes: 30 } })).toHaveLength(1);
  });

  it("looks only at the CronJobs it was told to watch, in their own namespace", () => {
    // The fixture has a suspended CronJob of the same name in another namespace, and others that are stale.
    expect(stopped(cronJobPods.error)).toHaveLength(1);
    expect(checkCronJobs(cronJobs, jobs, [], [], context)).toEqual([]);
  });

  it("reports a CronJob that is not in the cluster only when the config names this cluster for it", () => {
    const missing = { namespace: "opensource-tracker", name: "gone-refresh" };

    expect(stopped([], [missing])).toEqual([]);
    expect(stopped([], [{ ...missing, required: true }])).toEqual(["cronjob/opensource-tracker/gone-refresh: the CronJob is not in the cluster"]);
  });

  it("keeps one fingerprint while the Job, its pod and the reason change", () => {
    const watching = { ...context, cronJobs: [refresh] };
    const [before] = checkCronJobs(cronJobs, jobs, cronJobPods.imagePull, events, watching);
    const [after] = checkCronJobs(cronJobs, [], [], events, { ...watching, now: new Date("2026-12-19T20:30:00.000Z") });

    expect(before?.fingerprint).toBe(fingerprintOf("pune", "refresh-cycle-stopped", "cronjob/opensource-tracker/opensource-tracker-refresh"));
    expect(after?.fingerprint).toBe(before?.fingerprint);
  });
});

describe("checkLogSignals", () => {
  const reading: LogSignalReading = {
    namespace: "opensource-tracker",
    labelSelector: "app=opensource-tracker",
    result: {
      pods: 2,
      containers: 2,
      unread: 0,
      lines: 3120,
      signals: [
        { name: "github-rate-limited", count: 12, firstAt: "2026-12-19T19:31:05.004Z", lastAt: "2026-12-19T19:58:40.991Z" },
        { name: "store-write-failing", count: 1 },
        { name: "quiet-signal", count: 0 },
      ],
    },
  };

  it("reports each pattern that showed, by its name, with the count and the first and last time", () => {
    expect(summary(checkLogSignals([reading], context))).toEqual([
      [
        "github-rate-limited",
        "warning",
        "logs/opensource-tracker/app=opensource-tracker",
        "12 log lines in the last 30 min matched github-rate-limited, first 2026-12-19T19:31:05.004Z, last 2026-12-19T19:58:40.991Z (2 pods, 3120 lines read)",
      ],
      [
        "store-write-failing",
        "warning",
        "logs/opensource-tracker/app=opensource-tracker",
        "1 log line in the last 30 min matched store-write-failing (2 pods, 3120 lines read)",
      ],
    ]);
  });

  it("files each signal under the selector's pods, in the cluster's scope", () => {
    const [first] = checkLogSignals([reading], context);

    expect(logSubject("opensource-tracker", "app=opensource-tracker")).toBe("logs/opensource-tracker/app=opensource-tracker");
    expect(first).toMatchObject({
      cluster: "pune",
      firstSeen: "2026-12-19T20:00:00.000Z",
      fingerprint: fingerprintOf("pune", "github-rate-limited", "logs/opensource-tracker/app=opensource-tracker"),
    });
  });

  it("finds nothing in quiet logs", () => {
    expect(checkLogSignals([{ ...reading, result: { ...reading.result, signals: [{ name: "github-rate-limited", count: 0 }] } }], context)).toEqual([]);
    expect(checkLogSignals([], context)).toEqual([]);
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
      "oom-killed",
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
  const quietLogs: LogSignals = { pods: 0, containers: 0, unread: 0, lines: 0, signals: [] };
  const healthy: ClusterReader = {
    listNodes: () => Promise.resolve(nodes),
    listPods: () => Promise.resolve(crashloopPods),
    listEvents: () => Promise.resolve(events),
    listPVCs: () => Promise.resolve(pvcs),
    listIngressTLS: () => Promise.resolve(ingressTLS),
    listDeployments: () => Promise.resolve([]),
    listCronJobs: () => Promise.resolve([]),
    listJobs: () => Promise.resolve([]),
    readLogSignals: () => Promise.resolve(quietLogs),
  };

  function failing(error: (operation: string) => unknown): ClusterReader {
    const fail = (operation: string) => () => Promise.reject(error(operation) as Error);
    return {
      listNodes: fail("list nodes"),
      listPods: fail("list pods"),
      listEvents: fail("list events"),
      listPVCs: fail("list pvcs"),
      listIngressTLS: fail("list ingresses"),
      listDeployments: fail("list deployments"),
      listCronJobs: fail("list cronjobs"),
      listJobs: fail("list jobs"),
      readLogSignals: fail("list pods for logs"),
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
          "Kubernetes API not reachable (nodes: timeout after 15 s; pods: timeout after 15 s; events: timeout after 15 s; pvcs: timeout after 15 s; ingress TLS: timeout after 15 s; deployments: timeout after 15 s)",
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
        "could not read: nodes: HTTP 401; pods: HTTP 401; events: HTTP 401; pvcs: HTTP 401; ingress TLS: HTTP 401; deployments: HTTP 401",
      ],
    ]);
  });

  const watching: ClusterCheckContext = {
    ...context,
    cronJobs: [{ namespace: "opensource-tracker", name: "opensource-tracker-refresh", required: true }],
    logSignals: {
      selectors: [{ namespace: "opensource-tracker", labelSelector: "app=opensource-tracker" }],
      patterns: [{ name: "github-rate-limited", contains: ["rate limit"] }],
    },
  };

  it("reads Deployments, the watched CronJobs with their Jobs, and the log signals, and applies their rules", async () => {
    const asked: LogSignalRequest[] = [];
    const none = () => Promise.resolve([]);
    const counted: LogSignals = { pods: 2, containers: 2, unread: 0, lines: 3120, signals: [{ name: "github-rate-limited", count: 7, firstAt: "2026-12-19T19:31:05.004Z", lastAt: "2026-12-19T19:58:40.991Z" }] };
    const reader: ClusterReader = {
      ...healthy,
      listPods: () => Promise.resolve(cronJobPods.error),
      listDeployments: () => Promise.resolve(deployments),
      listCronJobs: () => Promise.resolve(cronJobs),
      listJobs: () => Promise.resolve(jobs),
      readLogSignals: (request) => {
        asked.push(request);
        return Promise.resolve(counted);
      },
    };

    const findings = await scoutCluster({ ...reader, listNodes: none, listPVCs: none, listIngressTLS: none }, watching);

    expect(findings.map((finding) => `${finding.kind} ${finding.subject}`)).toEqual([
      "deployment-degraded deployment/opensource-tracker/opensource-tracker",
      "deployment-degraded deployment/tracker/api",
      "refresh-cycle-stopped cronjob/opensource-tracker/opensource-tracker-refresh",
      "github-rate-limited logs/opensource-tracker/app=opensource-tracker",
    ]);
    expect(asked).toEqual([{ namespace: "opensource-tracker", labelSelector: "app=opensource-tracker", patterns: watching.logSignals?.patterns }]);
  });

  it("reads no CronJob, no Job and no log when the context watches none", async () => {
    const never = () => Promise.reject(new Error("must not be read"));
    const reader: ClusterReader = { ...healthy, listCronJobs: never, listJobs: never, readLogSignals: never };

    const findings = await scoutCluster(reader, { ...context, cronJobs: [], logSignals: { selectors: watching.logSignals?.selectors ?? [], patterns: [] } });

    expect(findings.map((finding) => finding.kind)).not.toContain("cluster-read-failed");
  });

  it("counts the watched reads among those that failed, and does not call a CronJob missing when the list could not be read", async () => {
    const reader = failing((operation) => new ClusterReadError(operation, "HTTP 403", { status: 403 }));

    expect(summary(await scoutCluster({ ...reader, listNodes: () => Promise.resolve([]) }, watching))).toEqual([
      [
        "cluster-read-failed",
        "warning",
        "cluster/pune",
        "could not read: pods: HTTP 403; events: HTTP 403; pvcs: HTTP 403; ingress TLS: HTTP 403; deployments: HTTP 403; cronjobs: HTTP 403; jobs: HTTP 403; " +
          "logs of opensource-tracker/app=opensource-tracker: HTTP 403",
      ],
    ]);
    expect((await scoutCluster(reader, watching)).map((finding) => [finding.kind, finding.severity])).toEqual([["cluster-read-failed", "critical"]]);
  });

  it("says that the Jobs could not be read, and gives no reason, when only that list fails", async () => {
    const reader: ClusterReader = {
      ...healthy,
      listCronJobs: () => Promise.resolve(cronJobs),
      listJobs: () => Promise.reject(new ClusterReadError("list jobs", "HTTP 403", { status: 403 })),
    };

    const stopped = (await scoutCluster(reader, watching)).find((finding) => finding.kind === "refresh-cycle-stopped");

    expect(stopped?.detail).toBe(
      "no successful run for 105 min (limit 60 min); last success 2026-12-19T18:15:00.000Z; its Jobs and their pods could not be read",
    );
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

describe("checkPods: OOM at container start", () => {
  // The real status of a pod on Rishihood: the container init was OOM-killed, so Kubernetes says StartError.
  const startOom: RawPod = {
    metadata: {
      name: "chaos-oom-5c7d9f8b6-q4w2e",
      namespace: "chaos",
      labels: { "pod-template-hash": "5c7d9f8b6" },
      ownerReferences: [{ kind: "ReplicaSet", name: "chaos-oom-5c7d9f8b6" }],
    },
    status: {
      phase: "Running",
      containerStatuses: [
        {
          name: "hog",
          restartCount: 6,
          state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 2m40s restarting failed container=hog" } },
          lastState: {
            terminated: {
              reason: "StartError",
              exitCode: 128,
              message:
                "failed to create containerd task: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: container init was OOM-killed (memory limit too low?): unknown",
            },
          },
        },
      ],
    },
  };

  it("files oom-killed instead of pod-crashloop when the message says OOM-killed", () => {
    expect(summary(checkPods([startOom], [], context)).map(([kind, , subject]) => [kind, subject])).toEqual([
      ["oom-killed", "deployment/chaos/chaos-oom"],
    ]);
  });

  it("also reads 'out of memory' and exit 137 with an OOM reason, and keeps pod-crashloop for other exits", () => {
    const withLast = (terminated: object): RawPod => {
      const pod = structuredClone(startOom);
      const status = pod.status?.containerStatuses?.[0];
      if (status !== undefined) {
        status.lastState = { terminated };
      }
      return pod;
    };
    const kinds = (pod: RawPod): string[] => checkPods([pod], [], context).map((found) => found.kind);

    expect(kinds(withLast({ reason: "Error", exitCode: 1, message: "Out of memory: killed process" }))).toEqual(["oom-killed"]);
    expect(kinds(withLast({ reason: "OOMKilled", exitCode: 137 }))).toEqual(["oom-killed"]);
    expect(kinds(withLast({ reason: "Error", exitCode: 137 }))).toEqual(["pod-crashloop"]);
    expect(kinds(withLast({ reason: "Error", exitCode: 1, message: "boom" }))).toEqual(["pod-crashloop"]);
  });

  it("makes one oom-killed finding per workload from clusterFindings", () => {
    const found = clusterFindings({ pods: [startOom] }, context).filter((one) => one.kind === "oom-killed" || one.kind === "pod-crashloop");

    expect(found.map((one) => one.kind)).toEqual(["oom-killed"]);
  });
});

describe("Pune, 20 Dec: a node down for 70 days and Longhorn volumes that cannot be mounted", () => {
  const tick = { ...context, now: new Date("2026-12-20T12:30:00.000Z") };
  const MOUNT_MESSAGE =
    'MountVolume.MountDevice failed for volume "pvc-1b2c3d" : rpc error: code = Internal desc = mount failed: exit status 32 mounting /dev/longhorn/pvc-1b2c3d already mounted or mount point busy';

  const down: RawNode = {
    metadata: { name: "nst-n2" },
    status: { conditions: [{ type: "Ready", status: "Unknown", reason: "NodeStatusUnknown", message: "Kubelet stopped posting node status.", lastTransitionTime: "2026-10-12T08:00:00Z" }] },
  };

  function pod(namespace: string, name: string, node: string | undefined, owner?: string): RawPod {
    return {
      metadata: { name, namespace, ...(owner === undefined ? {} : { ownerReferences: [{ kind: "StatefulSet", name: owner }] }) },
      spec: node === undefined ? {} : { nodeName: node },
      status: { phase: "Pending" },
    };
  }

  function mountEvent(namespace: string, name: string, count: number, extra: Partial<RawEvent> = {}): RawEvent {
    return {
      involvedObject: { kind: "Pod", namespace, name },
      type: "Warning",
      reason: "FailedMount",
      message: MOUNT_MESSAGE,
      count,
      firstTimestamp: "2026-12-18T09:30:00Z",
      lastTimestamp: "2026-12-20T12:25:00Z",
      ...extra,
    };
  }

  const pods = [
    pod("n8n", "postgres-0", "nst-n7"),
    pod("monitoring", "loki-0", "nst-n7"),
    pod("default", "sentinal-db-6d9f7c8b5-abcde", "nst-n7"),
    pod("monitoring", "prometheus-k8s-0", "nst-n7"),
    pod("monitoring", "alertmanager-0", "nst-n10"),
  ];

  it("files a node down for more than 7 days as a warning node-long-down, a recent one as a critical node-not-ready", () => {
    const recent: RawNode = { ...down, metadata: { name: "nst-n3" }, status: { conditions: [{ type: "Ready", status: "False", lastTransitionTime: "2026-12-20T12:00:00Z" }] } };
    expect(summary(checkNodes([down, recent], tick))).toEqual([
      [
        "node-long-down",
        "warning",
        "node/nst-n2",
        "node has been down since 2026-10-12; cordon it and remove it from the cluster or bring it back (Ready is Unknown (NodeStatusUnknown: Kubelet stopped posting node status.))",
      ],
      ["node-not-ready", "critical", "node/nst-n3", "Ready is False (no reason given)"],
    ]);
  });

  it("groups FailedMount per node and driver: one critical finding with counts, never a pod name", () => {
    const found = checkVolumeMounts(
      pods,
      [
        mountEvent("n8n", "postgres-0", 1533),
        mountEvent("monitoring", "loki-0", 1200),
        mountEvent("default", "sentinal-db-6d9f7c8b5-abcde", 900),
        mountEvent("monitoring", "prometheus-k8s-0", 800, { reason: "FailedAttachVolume" }),
        mountEvent("monitoring", "alertmanager-0", 40),
      ],
      tick,
    );
    expect(summary(found)).toEqual([
      ["volume-mount-failed", "critical", "node/nst-n7/volumes", "4 pods on nst-n7 cannot mount Longhorn volumes for 2 days (4433 failures): already mounted or mount point busy"],
      ["volume-mount-failed", "critical", "node/nst-n10/volumes", "1 pod on nst-n10 cannot mount Longhorn volumes for 2 days (40 failures): already mounted or mount point busy"],
    ]);
    expect(found[0]?.affects).toEqual(["pod/default/sentinal-db-6d9f7c8b5-abcde", "pod/monitoring/loki-0", "pod/monitoring/prometheus-k8s-0", "pod/n8n/postgres-0"]);
    expect(found[0]?.detail).not.toMatch(/postgres|loki|pvc-/);
  });

  it("ignores old events, other warnings, pods without a node and personal workloads", async () => {
    const personal = pod("apps", "notebook-0", "nst-n7");
    const events = [
      mountEvent("n8n", "postgres-0", 5, { lastTimestamp: "2026-12-20T09:00:00Z" }),
      mountEvent("monitoring", "loki-0", 5, { reason: "BackOff" }),
      mountEvent("monitoring", "prometheus-k8s-0", 5, { type: "Normal" }),
      mountEvent("apps", "notebook-0", 50),
    ];
    expect(checkVolumeMounts([...pods, pod("x", "nodeless", undefined)], [...events, mountEvent("x", "nodeless", 9)], tick)).toEqual([]);
    // Through the scout, a personal workload is split off first: counts-only, no volume-mount-failed.
    const none = () => Promise.resolve([]);
    const quiet: LogSignals = { pods: 0, containers: 0, unread: 0, lines: 0, signals: [] };
    const reader: ClusterReader = { listNodes: none, listPVCs: none, listIngressTLS: none, listDeployments: none, listCronJobs: none, listJobs: none, readLogSignals: () => Promise.resolve(quiet), listPods: () => Promise.resolve([personal]), listEvents: () => Promise.resolve([mountEvent("apps", "notebook-0", 50)]) };
    const all = await scoutCluster(reader, { ...tick, userNamespaces: ["apps"] });
    expect(all.map((found) => found.kind)).not.toContain("volume-mount-failed");
  });

  it("puts the pod's node on a pod finding", () => {
    const old = { ...pod("n8n", "postgres-0", "nst-n7"), metadata: { name: "postgres-0", namespace: "n8n", creationTimestamp: "2026-12-18T09:00:00Z" } };
    const [found] = checkPods([old], [mountEvent("n8n", "postgres-0", 3)], tick);
    expect(found).toMatchObject({ kind: "pod-pending", node: "nst-n7" });
  });
});

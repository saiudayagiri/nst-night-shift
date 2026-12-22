import { describe, expect, it } from "vitest";
import { checkNodePressure, clusterFindings, scoutCluster, type ClusterCheckContext } from "../../src/checks/cluster.ts";
import { diagnose } from "../../src/agents/diagnostician.ts";
import { clusterReaderOver, ClusterReadError, type ClusterReader, type KubeReadApis, type RawNode, type RawPod } from "../../src/tools/k8s.ts";

const context: ClusterCheckContext = {
  cluster: "pune",
  now: new Date("2026-12-22T09:00:00.000Z"),
  thresholds: { podRestartsPerHour: 5, podPendingMinutes: 10, pvcUsagePercent: 80, certExpiryDays: 14, cronStaleMinutes: 60 },
  userNamespacePrefix: "s-",
};

function node(name: string, conditions: Record<string, string>): RawNode {
  return {
    metadata: { name },
    status: {
      conditions: [
        { type: "Ready", status: "True" },
        ...Object.entries(conditions).map(([type, status]) => ({ type, status, reason: "KubeletHasPressure", lastTransitionTime: "2026-12-22T05:12:00Z" })),
      ],
    },
  };
}

function evicted(namespace: string, name: string, nodeName: string, at = "2026-12-22T05:30:00Z"): RawPod {
  return {
    metadata: { name, namespace, ownerReferences: [{ kind: "StatefulSet", name: name.replace(/-\d+$/, "") }] },
    spec: { nodeName },
    status: { phase: "Failed", reason: "Evicted", conditions: [{ type: "DisruptionTarget", status: "True", lastTransitionTime: at }] },
  };
}

const pressured = node("nst-n7", { DiskPressure: "True", MemoryPressure: "False", PIDPressure: "False" });
const FS = { usedBytes: 828e9, capacityBytes: 980e9 };

describe("checkNodePressure", () => {
  it("makes one critical finding per pressured node with condition, time, usage and eviction count", () => {
    const pods = [evicted("night-shift", "ollama-0", "nst-n7"), evicted("night-shift", "night-shift-0", "nst-n7"), evicted("night-shift", "old-0", "nst-n7", "2026-12-20T05:30:00Z"), evicted("night-shift", "other-0", "nst-n1")];
    const found = checkNodePressure([pressured, node("nst-n1", {})], pods, context, { nodeFs: { "nst-n7": FS }, personalEvictions: { "nst-n7": 3 } });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: "node-pressure",
      severity: "critical",
      subject: "node/nst-n7/pressure",
      detail: "DiskPressure since 2026-12-22 05:12 UTC; filesystem 828 of 980 GB used (84%); 5 pods evicted on this node in the last 24 h (3 personal)",
    });
  });

  it("skips the usage line without a reading and reports each true condition", () => {
    const both = node("nst-n7", { DiskPressure: "True", PIDPressure: "True" });
    const [one] = checkNodePressure([both], [], context);
    expect(one?.detail).toBe("DiskPressure since 2026-12-22 05:12 UTC, PIDPressure since 2026-12-22 05:12 UTC; 0 pods evicted on this node in the last 24 h");
  });

  it("is quiet for healthy nodes", () => {
    expect(checkNodePressure([node("a", { DiskPressure: "False" })], [], context)).toEqual([]);
  });
});

describe("pressure symptoms", () => {
  it("makes evicted workloads of non-personal namespaces symptoms of the node", () => {
    const snapshot = { nodes: [pressured], pods: [evicted("night-shift", "ollama-0", "nst-n7"), evicted("night-shift", "ollama-1", "nst-n7")] };
    const found = clusterFindings(snapshot, context);
    expect(found.map((item) => item.kind).toSorted()).toEqual(["node-pressure", "pod-evicted", "pod-evicted"]);
    const root = found.find((item) => item.kind === "node-pressure");
    const out = diagnose(found, () => "pune");
    const symptoms = out.filter((item) => item.kind === "pod-evicted");
    expect(symptoms).toHaveLength(2);
    expect(symptoms.map((item) => item.rootCause)).toEqual([root?.fingerprint, root?.fingerprint]);
  });

  it("does not report evictions on a node without pressure", () => {
    expect(clusterFindings({ nodes: [node("nst-n7", {})], pods: [evicted("night-shift", "ollama-0", "nst-n7")] }, context)).toEqual([]);
  });
});

describe("scoutCluster with node pressure", () => {
  const base: ClusterReader = {
    listNodes: () => Promise.resolve([pressured]),
    listPods: () => Promise.resolve([evicted("night-shift", "ollama-0", "nst-n7"), evicted("s-alice", "run-0", "nst-n7"), evicted("s-bob", "run-1", "nst-n7")]),
    listEvents: () => Promise.resolve([]),
    listPVCs: () => Promise.resolve([]),
    listIngressTLS: () => Promise.resolve([]),
    listDeployments: () => Promise.resolve([]),
    listCronJobs: () => Promise.resolve([]),
    listJobs: () => Promise.resolve([]),
    readLogSignals: () => Promise.resolve({ pods: 0, containers: 0, unread: 0, lines: 0, signals: [] }),
  };

  it("counts personal evictions without naming them, and adds the usage when readable", async () => {
    const found = await scoutCluster({ ...base, readNodeFs: () => Promise.resolve(FS) }, context);
    const root = found.find((item) => item.kind === "node-pressure");
    expect(root?.detail).toContain("filesystem 828 of 980 GB used (84%)");
    expect(root?.detail).toContain("3 pods evicted on this node in the last 24 h (2 personal)");
    expect(JSON.stringify(found)).not.toMatch(/s-alice|s-bob/);
  });

  it("goes without the usage line when the summary API is forbidden", async () => {
    const found = await scoutCluster({ ...base, readNodeFs: () => Promise.reject(new ClusterReadError("read node summary", "HTTP 403", { status: 403 })) }, context);
    expect(found.find((item) => item.kind === "node-pressure")?.detail).not.toContain("filesystem");
    expect(found.some((item) => item.kind === "cluster-read-failed")).toBe(false);
  });
});

describe("readNodeFs", () => {
  const apis = (connect: (request: { name: string; path: string }) => Promise<string>): KubeReadApis =>
    ({ core: { connectGetNodeProxyWithPath: connect } }) as unknown as KubeReadApis;

  it("reads node.fs from stats/summary with a GET of the node proxy", async () => {
    const asked: { name: string; path: string }[] = [];
    const reader = clusterReaderOver(
      apis((request) => {
        asked.push(request);
        return Promise.resolve(JSON.stringify({ node: { fs: { usedBytes: 5, capacityBytes: 10 } } }));
      }),
    );
    expect(await reader.readNodeFs?.("nst-n7")).toEqual({ usedBytes: 5, capacityBytes: 10 });
    expect(asked).toEqual([{ name: "nst-n7", path: "stats/summary" }]);
  });

  it("is undefined when forbidden or malformed", async () => {
    const forbidden = clusterReaderOver(apis(() => Promise.reject(Object.assign(new Error("Forbidden"), { code: 403 }))));
    expect(await forbidden.readNodeFs?.("n")).toBeUndefined();
    expect(await clusterReaderOver(apis(() => Promise.resolve("not json"))).readNodeFs?.("n")).toBeUndefined();
  });
});

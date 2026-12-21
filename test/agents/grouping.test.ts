import { describe, expect, it } from "vitest";
import { groupRoots, isGroupRoot } from "../../src/agents/grouping.ts";
import { makeFinding, type Finding } from "../../src/findings.ts";

const NOW = "2026-12-21T10:00:00.000Z";

function f(cluster: string, kind: string, subject: string, detail: string, severity: Finding["severity"] = "critical"): Finding {
  const made = makeFinding({ cluster, kind, severity, subject, detail, firstSeen: NOW });
  return { ...made, rootCause: made.fingerprint };
}

function mount(node: string, pods = 3, failures = 40, cluster = "pune"): Finding {
  return f(cluster, "volume-mount-failed", `node/${node}/volumes`, `${String(pods)} pods on ${node} cannot mount Longhorn volumes for 2 days (${String(failures)} failures): busy`);
}

const NODES = ["nst-n7", "nst-n8", "nst-n9", "nst-n10", "nst-n11"];

describe("groupRoots: volume-mount-failed", () => {
  it("makes one root for five nodes, with each node's pod and failure counts", () => {
    const out = groupRoots(NODES.map((node, index) => mount(node, index + 1, 10 * (index + 1))));
    const roots = out.filter((finding) => finding.rootCause === finding.fingerprint);

    expect(roots).toHaveLength(1);
    const [root] = roots;
    expect(root?.subject).toBe("cluster/pune/volumes");
    expect(root?.kind).toBe("volume-mount-failed");
    expect(root !== undefined && isGroupRoot(root)).toBe(true);
    expect(root?.detail).toContain("5 nodes");
    expect(root?.detail).toContain("nst-n7: 1 pods, 10 failures");
    expect(root?.detail).toContain("nst-n11: 5 pods, 50 failures");
    expect(out.filter((finding) => finding.rootCause === root?.fingerprint && finding !== root)).toHaveLength(5);
  });

  it("keeps the fingerprint when a node drops out", () => {
    const rootOf = (nodes: string[]): Finding | undefined => groupRoots(nodes.map((node) => mount(node))).find((finding) => isGroupRoot(finding));
    const five = rootOf(NODES);
    const four = rootOf(NODES.slice(0, 4));
    expect(five?.fingerprint).toBe(four?.fingerprint);
    expect(four?.detail).toContain("4 nodes");
  });

  it("leaves one node as it is, and keeps scopes apart", () => {
    const one = [mount("nst-n7")];
    expect(groupRoots(one)).toEqual(one);
    const two = [mount("a", 1, 1, "pune"), mount("b", 1, 1, "other")];
    expect(groupRoots(two)).toEqual(two);
  });

  it("points what was blamed on a node at the group", () => {
    const [a, b] = [mount("nst-n7"), mount("nst-n8")];
    const pod = { ...f("pune", "pod-pending", "pod/default/db-0", "Pending"), rootCause: a.fingerprint };
    const out = groupRoots([a, b, pod]);
    const root = out.find((finding) => isGroupRoot(finding));
    expect(out.find((finding) => finding.kind === "pod-pending")?.rootCause).toBe(root?.fingerprint);
  });
});

describe("groupRoots: one host", () => {
  const flapping = (path = "/api/health", severity: Finding["severity"] = "warning"): Finding => f("sites", "site-flapping", `site/os.nstsdc.org${path}`, "3 outages in 30 min", severity);
  const slowRequest = (severity: Finding["severity"] = "warning"): Finding => f("sites", "slow-request", "host/os.nstsdc.org", "1 of 6 journeys are slow\njourney | p95", severity);
  const down = f("sites", "site-down", "site/os.nstsdc.org/api/health", "no answer");

  it("groups flapping and slow-request under one root named after the worst", () => {
    const out = groupRoots([slowRequest("critical"), flapping()]);
    const root = out.find((finding) => isGroupRoot(finding));
    expect(root?.kind).toBe("site-flapping");
    expect(root?.severity).toBe("critical");
    expect(out.filter((finding) => finding.rootCause === root?.fingerprint && finding !== root)).toHaveLength(2);
  });

  it("ranks site-down above flapping above slow, with a fingerprint that does not move", () => {
    const rootOf = (findings: Finding[]): Finding | undefined => groupRoots(findings).find((finding) => isGroupRoot(finding));
    const slowFlap = rootOf([slowRequest(), flapping()]);
    const all = rootOf([slowRequest(), flapping(), down]);
    const slowOnly = rootOf([slowRequest(), slowRequest()].slice(0, 1).concat(f("sites", "slow-request", "host/os.nstsdc.org", "again")));
    expect(all?.kind).toBe("site-down");
    expect(slowFlap?.kind).toBe("site-flapping");
    expect(slowOnly?.kind).toBe("slow-request");
    expect(new Set([all?.fingerprint, slowFlap?.fingerprint, slowOnly?.fingerprint]).size).toBe(1);
  });

  it("groups per host and leaves a lone finding alone", () => {
    const other = f("sites", "site-flapping", "site/cluster.nstsdc.org/api/health", "2 outages", "warning");
    const lone = [flapping(), other];
    expect(groupRoots(lone)).toEqual(lone);
    const out = groupRoots([flapping(), slowRequest(), other, f("sites", "slow-request", "host/cluster.nstsdc.org", "slow", "warning")]);
    expect(out.filter((finding) => isGroupRoot(finding)).map((finding) => finding.subject).toSorted()).toEqual(["site/cluster.nstsdc.org", "site/os.nstsdc.org"]);
  });
});

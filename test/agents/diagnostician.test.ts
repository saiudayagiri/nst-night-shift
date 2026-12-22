import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { knownKinds, renderIssue, runbookOf } from "../../src/agents/clerk.ts";
import { diagnose, locatorFromConfig } from "../../src/agents/diagnostician.ts";
import type { DeployRef } from "../../src/deploy-state.ts";
import { makeFinding, type Finding } from "../../src/findings.ts";

const NOW = "2026-12-19T20:30:00.000Z";

function f(cluster: string, kind: string, subject: string, detail = "x", severity: Finding["severity"] = "critical"): Finding {
  return makeFinding({ cluster, kind, severity, subject, detail, firstSeen: NOW });
}

const tunnel = f("pune", "tunnel-down", "tunnel/cf");
const site530 = f("sites", "site-error", "site/os.nstsdc.org", "HTTP 530");
const trigger = f("repo", "refresh-trigger-failing", "workflow/refresh", "ended as failure. Cause: tunnel down (Cloudflare could not reach the tracker), HTTP 530");
const stale = f("tracker", "tracker-stale", "period/all", "old", "warning");
const cron = f("pune", "refresh-cycle-stopped", "cronjob/opensource-tracker/refresh", "ImagePullBackOff", "warning");

/** Every site, the tracker and the refresh run in pune, like the tunnel and the node the findings below name. */
const pune = locatorFromConfig({
  urls: ["https://os.nstsdc.org"],
  urlClusters: { "https://os.nstsdc.org": "pune" },
  tracker: { cluster: "pune" },
  diagnostics: {},
});

function rootsOf(findings: Finding[]): Map<string, string | undefined> {
  return new Map(diagnose(findings, pune).map((x) => [x.kind, x.rootCause === undefined ? undefined : findings.find((y) => y.fingerprint === x.rootCause)?.kind]));
}

describe("diagnose", () => {
  it("puts a tunnel, site 530s, a failing trigger and a stale cache under one root", () => {
    const roots = rootsOf([stale, site530, trigger, tunnel]);

    expect([...roots.values()]).toEqual(["tunnel-down", "tunnel-down", "tunnel-down", "tunnel-down"]);
    const out = diagnose([stale, site530, trigger, tunnel], pune);
    expect(out[3]?.why).toMatch(/^No cause known beyond what the check saw: /);
    expect(out[3]?.why).not.toContain("No other finding");
    expect(out[0]?.why).toBe("The Cloudflare tunnel is down, so the tracker's cache is old.");
  });

  it("blames the CronJob for a stale cache when it stopped", () => {
    const roots = rootsOf([stale, cron]);
    expect(roots.get("tracker-stale")).toBe("refresh-cycle-stopped");
    expect(roots.get("refresh-cycle-stopped")).toBe("refresh-cycle-stopped");
  });

  it("follows the chain to its end: unreachable cluster > node > deployment", () => {
    const roots = rootsOf([
      f("pune", "deployment-degraded", "deployment/a/b"),
      f("pune", "node-not-ready", "node/n1"),
      f("pune", "cluster-unreachable", "cluster/pune"),
    ]);
    expect([...roots.values()]).toEqual(["cluster-unreachable", "cluster-unreachable", "cluster-unreachable"]);
  });

  it("does not blame a tunnel for an auth failure, nor another cluster's node for a pod", () => {
    const auth = f("repo", "refresh-trigger-failing", "workflow/refresh", "Cause: CRON_SECRET or auth, HTTP 403");
    expect(rootsOf([auth, tunnel]).get("refresh-trigger-failing")).toBe("refresh-trigger-failing");
    const crash = f("pune", "pod-crashloop", "deployment/a/b");
    const otherNode = f("rishihood", "node-not-ready", "node/n1");
    expect(rootsOf([crash, otherNode]).get("pod-crashloop")).toBe("pod-crashloop");
  });

  it("makes a finding with no cause its own root, also for unranked kinds", () => {
    const pr = f("repo", "pr-unreviewed", "pr/1", "x", "warning");
    const [out] = diagnose([pr]);
    expect(out?.rootCause).toBe(pr.fingerprint);
    expect(out?.why).toBe("No cause known beyond what the check saw: x");
  });
});

describe("diagnose: only the cluster that serves it is blamed", () => {
  const where = locatorFromConfig({
    urls: ["https://os.nstsdc.org", "https://memory.airis.org.in", "https://elsewhere.example"],
    urlClusters: { "https://os.nstsdc.org": "pune", "https://memory.airis.org.in": "rishihood" },
    tracker: { cluster: "pune" },
    diagnostics: {},
  });
  const root = (findings: Finding[], kind: string): string | undefined => {
    const out = diagnose(findings, where).find((x) => x.kind === kind);
    return findings.find((x) => x.fingerprint === out?.rootCause)?.kind;
  };

  it("does not make a node of rishihood the root of a site error on os.nstsdc.org", () => {
    const node = f("rishihood", "node-not-ready", "node/r1");
    const err = f("sites", "site-error", "site/os.nstsdc.org", "HTTP 500");
    expect(root([err, node], "site-error")).toBe("site-error");
    // A node that is not Ready never explains a site: nothing says the site runs on it.
    expect(root([err, f("pune", "node-not-ready", "node/p1")], "site-error")).toBe("site-error");
    const memory = f("sites", "site-error", "site/memory.airis.org.in", "HTTP 500");
    expect(root([memory, node], "site-error")).toBe("site-error");
  });

  it("blames no cluster for a site or a tracker of unknown cluster", () => {
    const node = f("pune", "node-not-ready", "node/p1");
    expect(root([f("sites", "site-error", "site/elsewhere.example"), node], "site-error")).toBe("site-error");
    const unplaced = locatorFromConfig({ urls: [], urlClusters: {}, tracker: {}, diagnostics: {} });
    const out = diagnose([stale, node], unplaced);
    expect(out[0]?.rootCause).toBe(stale.fingerprint);
  });

  it("places the tracker and the refresh by the config", () => {
    const node = f("pune", "node-not-ready", "node/p1");
    expect(root([stale, node], "tracker-stale")).toBe("node-not-ready");
    expect(root([trigger, node], "refresh-trigger-failing")).toBe("refresh-trigger-failing");
    expect(root([f("repo", "refresh-trigger-failing", "w", "Cause: app error, HTTP 500"), node], "refresh-trigger-failing")).toBe("node-not-ready");
  });
});

describe("diagnose: Pune, 20 Dec (nst-n2 down, volumes stuck on nst-n7)", () => {
  const NODE_DETAIL = "Ready is Unknown (NodeStatusUnknown: Kubelet stopped posting node status)";
  const n2 = f("pune", "node-long-down", "node/nst-n2", `node has been down since 2026-10-12; cordon it and remove it from the cluster or bring it back (${NODE_DETAIL})`, "warning");
  const mounts = {
    ...f("pune", "volume-mount-failed", "node/nst-n7/volumes", "5 pods on nst-n7 cannot mount Longhorn volumes for 2 days (1533 failures): already mounted or mount point busy"),
    affects: ["deployment/default/sentinal-db", "pod/monitoring/loki-0", "pod/n8n/postgres-0", "pod/monitoring/prometheus-k8s-0"],
  };
  const pending = (subject: string, node: string): Finding => ({ ...f("pune", "pod-pending", subject, "Pending for 3000 min: ContainerCreating", "warning"), node });
  const slowRequest = f("sites", "slow-request", "host/os.nstsdc.org", "p95 7000 ms", "warning");
  const where = locatorFromConfig({
    urls: ["https://os.nstsdc.org"],
    urlClusters: { "https://os.nstsdc.org": "pune" },
    tracker: { cluster: "pune" },
    diagnostics: {},
    journeys: [{ name: "home", url: "https://os.nstsdc.org/", cluster: "pune" }],
  });
  const rootKind = (findings: Finding[], subject: string): string | undefined => {
    const out = diagnose(findings, where).find((x) => x.subject === subject);
    return findings.find((x) => x.fingerprint === out?.rootCause)?.subject;
  };

  it("does not put pods of nst-n7 or a slow request under the dead node nst-n2", () => {
    const postgres = pending("pod/n8n/postgres-0", "nst-n7");
    const all = [n2, mounts, postgres, slowRequest];
    expect(rootKind(all, "pod/n8n/postgres-0")).toBe("node/nst-n7/volumes");
    expect(rootKind(all, "host/os.nstsdc.org")).toBe("host/os.nstsdc.org");
    expect(rootKind([n2, postgres, slowRequest], "pod/n8n/postgres-0")).toBe("pod/n8n/postgres-0");
    expect(rootKind([n2, postgres], "node/nst-n2")).toBe("node/nst-n2");
  });

  it("explains a pod by the node only when it runs there, or the scheduler message names it", () => {
    const onN2 = pending("pod/default/a-0", "nst-n2");
    expect(rootKind([n2, onN2], "pod/default/a-0")).toBe("node/nst-n2");
    const named = { ...f("pune", "pod-pending", "pod/default/b-0", "Pending for 90 min: 0/3 nodes are available: node nst-n2 had untolerated taint", "warning") };
    expect(rootKind([n2, named], "pod/default/b-0")).toBe("node/nst-n2");
    // nst-n20 is not nst-n2
    const other = { ...f("pune", "pod-pending", "pod/default/c-0", "Pending for 90 min: node nst-n20 is gone", "warning"), node: "nst-n20" };
    expect(rootKind([n2, other], "pod/default/c-0")).toBe("pod/default/c-0");
  });

  it("makes the mount failure the root of pending, crash-looping and degraded workloads it lists, and of no others", () => {
    const sentinal = { ...f("pune", "deployment-degraded", "deployment/default/sentinal-db", "0 of 1 available"), node: undefined };
    const crash = f("pune", "pod-crashloop", "pod/monitoring/loki-0");
    const elsewhere = pending("pod/default/unrelated-0", "nst-n7");
    const all = [mounts, sentinal, crash, elsewhere];
    expect(rootKind(all, "deployment/default/sentinal-db")).toBe("node/nst-n7/volumes");
    expect(rootKind(all, "pod/monitoring/loki-0")).toBe("node/nst-n7/volumes");
    expect(rootKind(all, "pod/default/unrelated-0")).toBe("pod/default/unrelated-0");
    expect(diagnose(all, where).find((x) => x.subject === "node/nst-n7/volumes")?.rootCause).toBe(mounts.fingerprint);
  });
});

describe("diagnose: Pune 12:45, the five pods with FailedMount", () => {
  const mounts = (node: string, affects: string[]): Finding => ({ ...f("pune", "volume-mount-failed", `node/${node}/volumes`, "cannot mount Longhorn volumes"), affects });
  const n7 = mounts("nst-n7", ["deployment/default/sentinal-db", "pod/monitoring/loki-0", "pod/monitoring/prometheus-kube-prometheus-stack-prometheus-0", "pod/n8n/postgres-0"]);
  const n10 = mounts("nst-n10", ["pod/monitoring/alertmanager-kube-prometheus-stack-alertmanager-0"]);
  const pending = (subject: string, node: string): Finding => ({ ...f("pune", "pod-pending", subject, "Pending for 3000 min: ContainerCreating", "warning"), node });
  const pods = [
    pending("deployment/default/sentinal-db", "nst-n7"),
    pending("pod/monitoring/alertmanager-kube-prometheus-stack-alertmanager-0", "nst-n10"),
    pending("pod/monitoring/loki-0", "nst-n7"),
    pending("pod/monitoring/prometheus-kube-prometheus-stack-prometheus-0", "nst-n7"),
    pending("pod/n8n/postgres-0", "nst-n7"),
  ];
  const degraded = f("pune", "deployment-degraded", "deployment/default/sentinal-db", "0 of 1 available");
  const all = [n7, n10, ...pods, degraded];

  it("links every pending pod under its node's volume finding, and the degraded Deployment under the same final root", () => {
    const out = diagnose(all, pune);
    const rootOf = (kind: string, subject: string): string | undefined => {
      const found = out.find((x) => x.kind === kind && x.subject === subject);
      return all.find((x) => x.fingerprint === found?.rootCause)?.subject;
    };
    for (const pod of pods) {
      expect(rootOf("pod-pending", pod.subject), pod.subject).toBe(pod.node === "nst-n7" ? "node/nst-n7/volumes" : "node/nst-n10/volumes");
    }
    expect(rootOf("deployment-degraded", "deployment/default/sentinal-db")).toBe("node/nst-n7/volumes");
    expect(out.filter((x) => x.rootCause === x.fingerprint).map((x) => x.subject)).toEqual(["node/nst-n7/volumes", "node/nst-n10/volumes"]);
  });
});

describe("the issue for a chain", () => {
  it("says Why and Caused by, and leaves the steps to the root's issue", () => {
    const [root, child] = diagnose([tunnel, stale], pune).map((x) => x);
    if (root === undefined || child === undefined) {
      throw new Error("no findings");
    }
    const body = renderIssue(child, { since: NOW, cause: { title: "Tunnel down: x (pune)", number: 7 } }).body;
    expect(body).toContain("**Why:** The Cloudflare tunnel is down, so the tracker's cache is old.");
    expect(body).toContain("**Caused by #7 **`Tunnel down: x (pune)`");
    expect(body).toContain("The steps are in #7");
    expect(body).not.toContain("**Fix**");

    const rootBody = renderIssue(root, { since: NOW }).body;
    expect(rootBody).toContain("**What to do:**");
    expect(rootBody).toContain("**Check**");
    expect(rootBody).toContain("**Fix**");
    expect(rootBody).toContain("cloudflared");
  });
});

describe("runbooks", () => {
  it("exist for every kind of finding, short, with the three sections", () => {
    const kinds = knownKinds();
    expect(kinds.length).toBeGreaterThan(25);
    for (const kind of kinds) {
      const text = runbookOf(kind);
      expect(text, `runbook for ${kind}`).toBeDefined();
      expect(text?.split("\n").length, kind).toBeLessThanOrEqual(25);
      expect(text, kind).toMatch(/^## What it means$/m);
      expect(text, kind).toMatch(/^## Check$/m);
      expect(text, kind).toMatch(/^## Fix$/m);
    }
  });

  it("covers the kinds the checks and the diagnostician name", () => {
    const sources = ["src/checks/cluster.ts", "src/checks/sites.ts", "src/checks/tracker.ts", "src/checks/repo.ts"]
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    const declared = [...sources.matchAll(/^export type \w+FindingKind =([^;]+);/gms)].flatMap((m) => [...(m[1] ?? "").matchAll(/"([a-z-]+)"/g)].map((k) => k[1] ?? ""));
    expect(declared.length).toBeGreaterThan(20);
    for (const kind of declared) {
      expect(knownKinds(), kind).toContain(kind);
    }
  });
});

describe("diagnose: a failure that starts after a deploy", () => {
  const deployFinding = f("deploys", "deploy-regressed", "deploy/nst-sdc/Open-Source-Tracker-NST/189", "new pods crash-loop");
  const deployAt = (minutesBefore: number): DeployRef => ({
    repo: "nst-sdc/Open-Source-Tracker-NST",
    cluster: "pune",
    url: "https://os.nstsdc.org",
    prNumber: 189,
    prTitle: "Add the programs page",
    tag: "4f9c2d1",
    rolloutAt: new Date(Date.parse(NOW) - minutesBefore * 60_000).toISOString(),
    subject: "deploy/nst-sdc/Open-Source-Tracker-NST/189",
  });

  it("makes the deploy the root of a site error inside its 45 minutes", () => {
    const out = diagnose([site530, deployFinding], pune, [deployAt(20)]);
    const site = out.find((x) => x.kind === "site-error");

    expect(site?.rootCause).toBe(deployFinding.fingerprint);
    expect(site?.why).toContain('PR #189 "Add the programs page"');
    expect(site?.why).toContain("20 min after");
  });

  it("names the deploy in the line, and keeps the site its own root, when the deploy has no finding", () => {
    const site = diagnose([site530], pune, [deployAt(20)])[0];

    expect(site?.rootCause).toBe(site530.fingerprint);
    expect(site?.why).toContain("likely because of that deploy");
  });

  it("does not blame a deploy that is older than 45 minutes, or one that came after", () => {
    for (const deploy of [deployAt(50), deployAt(-5)]) {
      const site = diagnose([site530, deployFinding], pune, [deploy]).find((x) => x.kind === "site-error");

      expect(site?.rootCause).toBe(site530.fingerprint);
      expect(site?.why).not.toContain("deploy");
    }
  });
});

describe("diagnose: a degraded Deployment and its pods", () => {
  const degraded = f("pune", "deployment-degraded", "deployment/chaos/web", "0 of 2 available");

  it.each(["pod-crashloop", "oom-killed", "image-pull", "pod-pending"])("links deployment-degraded under %s of the same workload", (kind) => {
    const pod = f("pune", kind, "deployment/chaos/web", "pod web-1: x", "warning");
    const out = diagnose([degraded, pod], pune);

    expect(out[0]?.rootCause).toBe(pod.fingerprint);
    expect(out[0]?.why).toContain("so a Deployment has too few pods available");
    expect(out[1]?.rootCause).toBe(pod.fingerprint);
  });

  it("does not link to a pod finding of another workload or cluster", () => {
    const other = f("pune", "pod-crashloop", "deployment/chaos/other");
    const elsewhere = f("rishihood", "pod-crashloop", "deployment/chaos/web");

    expect(diagnose([degraded, other, elsewhere], pune)[0]?.rootCause).toBe(degraded.fingerprint);
  });
});

describe("diagnose: a workload explains a site only in the site's namespace (22 Dec)", () => {
  const SITE = "https://os.nstsdc.org";
  const place = (urlNamespaces?: Record<string, string>) =>
    locatorFromConfig({
      urls: [SITE],
      urlClusters: { [SITE]: "pune" },
      ...(urlNamespaces === undefined ? {} : { urlNamespaces }),
      tracker: { cluster: "pune" },
      diagnostics: {},
      journeys: [{ name: "home", url: `${SITE}/`, cluster: "pune" }],
    });
  const slowHost = f("sites", "slow-request", "host/os.nstsdc.org", "p95 high", "warning");
  const overleaf = f("pune", "pod-crashloop", "deployment/overleaf/overleaf");
  const sameNs = f("pune", "pod-crashloop", "deployment/opensource-tracker/api");

  it("keeps the slow request its own root when an unrelated namespace crash-loops", () => {
    const [out] = diagnose([slowHost, overleaf], place({ [SITE]: "opensource-tracker" }));
    expect(out?.rootCause).toBe(slowHost.fingerprint);
    expect(out?.why).not.toMatch(/crash|overleaf/i);
  });

  it("still explains the slow site by a crash loop in its own namespace", () => {
    const [out] = diagnose([slowHost, sameNs], place({ [SITE]: "opensource-tracker" }));
    expect(out?.rootCause).toBe(sameNs.fingerprint);
  });

  it("never explains a site with no namespace by a workload", () => {
    const [out] = diagnose([slowHost, sameNs], place());
    expect(out?.rootCause).toBe(slowHost.fingerprint);
    const err = f("sites", "site-error", "site/os.nstsdc.org", "HTTP 500");
    expect(diagnose([err, sameNs], place())[0]?.rootCause).toBe(err.fingerprint);
  });

  it("still explains a site by a cluster-wide root", () => {
    const node = f("pune", "tunnel-down", "tunnel/cf");
    const err = f("sites", "site-error", "site/os.nstsdc.org", "HTTP 500");
    expect(diagnose([err, node], place({ [SITE]: "opensource-tracker" }))[0]?.rootCause).toBe(node.fingerprint);
  });
});

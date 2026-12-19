import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkDeployTarget, imageTag, pinnedTag, pullOf } from "../../src/checks/deploys.ts";
import { parseConfig } from "../../src/config.ts";
import { EMPTY_DEPLOY_STATE } from "../../src/deploy-state.ts";
import { githubReader } from "../../src/tools/github-read.ts";
import type { ClusterReader, RawDeployment, RawPod } from "../../src/tools/k8s.ts";
import { fakeRepoApi } from "../helpers/fake-github-repo.ts";

const REPO = "nst-sdc/Open-Source-Tracker-NST";
const target = parseConfig({ clusters: [{ name: "pune", kubeconfig: "/k" }], urls: ["https://os.nstsdc.org"], repo: REPO }).deployTargets[0];
if (target === undefined) {
  throw new Error("no default target");
}
const manifest = (name: string, tag: string): string => readFileSync(new URL(`../fixtures/deploy/${name}`, import.meta.url), "utf8").replace("__TAG__", tag);
const ROLLOUT = Date.parse("2026-12-19T06:21:40Z");
const at = (minutes: number): Date => new Date(ROLLOUT + minutes * 60_000);
const MERGE = "4f9c2d1".padEnd(40, "0");
const ROLL = "9e8d7c6".padEnd(40, "0");

function world() {
  const api = fakeRepoApi();
  api.run({
    id: 189,
    name: "Build, push and roll out",
    created_at: "2026-12-19T06:20:56Z",
    head_sha: MERGE,
    display_title: "Merge pull request #189 from nst-sdc/feat/programs-page",
  });
  api.commits.push(
    { sha: MERGE, message: "Merge pull request #189 from nst-sdc/feat/programs-page\n\nAdd the programs page", date: "2026-12-19T06:20:40Z", parents: ["0".repeat(40)] },
    { sha: ROLL, message: "chore(deploy): roll out 4f9c2d1 [skip ci]", date: "2026-12-19T06:21:40Z", parents: [MERGE] },
  );
  api.tip = ROLL;
  api.files.set(`${ROLL}:k8s/02-deployment.yaml`, manifest("manifest-dockerhub.yaml", "4f9c2d1"));
  api.files.set(`${MERGE}:k8s/02-deployment.yaml`, manifest("manifest-dockerhub.yaml", "b7e3a90"));
  return { api, reader: githubReader({ repo: REPO, token: "t", fetch: api.fetch }) };
}

function deployment(tag: string, extra: Partial<NonNullable<RawDeployment["status"]>> = {}): RawDeployment {
  return {
    metadata: { name: "opensource-tracker", namespace: "opensource-tracker" },
    spec: { replicas: 2, containers: [{ name: "opensource-tracker", image: `docker.io/nstsdc/opensource-tracker:${tag}` }] },
    status: { replicas: 2, updatedReplicas: 2, availableReplicas: 2, ...extra },
  };
}

function pod(tag: string, waiting?: string): RawPod {
  return {
    metadata: { name: "opensource-tracker-abc-1", namespace: "opensource-tracker" },
    spec: { containers: [{ name: "opensource-tracker", image: `docker.io/nstsdc/opensource-tracker:${tag}` }] },
    status: { containerStatuses: [{ name: "opensource-tracker", ...(waiting === undefined ? {} : { state: { waiting: { reason: waiting } } }) }] },
  };
}

function cluster(d: RawDeployment, pods: RawPod[] = []): () => ClusterReader {
  return () =>
    ({
      listDeployments: () => Promise.resolve([d]),
      listPods: () => Promise.resolve(pods),
      listFleet: () =>
        Promise.resolve([{ kind: "Bundle" as const, name: "opensource-tracker", namespace: "fleet-default", state: "ErrApplied", ready: false, message: "invalid ownership metadata" }]),
    }) as unknown as ClusterReader;
}

describe("helpers", () => {
  it("reads tags, manifests and pull requests", () => {
    expect(imageTag("docker.io/u/x:abc")).toBe("abc");
    expect(imageTag("localhost:5000/x")).toBeUndefined();
    expect(pinnedTag(manifest("manifest-dockerhub.yaml", "t1"), target)).toBe("t1");
    expect(pinnedTag(manifest("manifest-ghcr.yaml", "t2"), target)).toBe("t2");
    expect(pullOf("Merge pull request #188 from a/b\n\nFix it").number).toBe(188);
    expect(pullOf("Add thing (#7)")).toEqual({ number: 7, title: "Add thing" });
  });
});

describe("checkDeployTarget", () => {
  it("follows a deploy and calls it clean, with the time to roll out", async () => {
    const { reader } = world();
    const deps = (m: number) => ({ reader, cluster: cluster(deployment("4f9c2d1")), sites: [], m });
    const first = await checkDeployTarget(target, EMPTY_DEPLOY_STATE, deps(7), at(7));
    expect(first.findings).toEqual([]);
    expect(first.state.deploys[0]).toMatchObject({ prNumber: 189, prTitle: "Add the programs page", tag: "4f9c2d1", previousTag: "b7e3a90", outcome: "following" });
    const done = await checkDeployTarget(target, first.state, deps(50), at(50));
    expect(done.state.deploys[0]).toMatchObject({ outcome: "clean" });
  });

  it("reports a roll-out that did not happen, with Fleet's view", async () => {
    const { reader } = world();
    const early = await checkDeployTarget(target, EMPTY_DEPLOY_STATE, { reader, cluster: cluster(deployment("b7e3a90")), sites: [] }, at(10));
    expect(early.findings).toEqual([]);
    const late = await checkDeployTarget(target, early.state, { reader, cluster: cluster(deployment("b7e3a90")), sites: [] }, at(16));
    expect(late.findings.map((f) => f.kind)).toEqual(["deploy-not-rolled-out"]);
    expect(late.findings[0]?.detail).toContain("invalid ownership metadata");
    expect(late.findings[0]?.detail).not.toContain("http");
  });

  it("reports a stuck rollout and a regression", async () => {
    const { reader } = world();
    const stuck = await checkDeployTarget(target, EMPTY_DEPLOY_STATE, { reader, cluster: cluster(deployment("4f9c2d1", { updatedReplicas: 1 }), [pod("4f9c2d1", "ImagePullBackOff")]), sites: [] }, at(16));
    expect(stuck.findings.map((f) => f.kind)).toEqual(["deploy-stuck"]);
    const bad = await checkDeployTarget(target, EMPTY_DEPLOY_STATE, { reader, cluster: cluster(deployment("4f9c2d1"), [pod("4f9c2d1", "CrashLoopBackOff"), pod("b7e3a90", "CrashLoopBackOff")]), sites: [] }, at(5));
    expect(bad.findings.map((f) => f.kind)).toEqual(["deploy-regressed"]);
    expect(bad.findings[0]?.detail).toContain('PR #189 "Add the programs page"');
    const sites = [
      { url: "https://os.nstsdc.org", timestamp: at(-20).toISOString(), status: 200, latencyMs: 1, tlsDaysLeft: null, ok: true },
      { url: "https://os.nstsdc.org", timestamp: at(-1 + 3).toISOString(), status: 503, latencyMs: 1, tlsDaysLeft: null, ok: false },
    ];
    const url = await checkDeployTarget(target, EMPTY_DEPLOY_STATE, { reader, cluster: cluster(deployment("4f9c2d1")), sites }, at(5));
    expect(url.findings.map((f) => f.kind)).toEqual(["deploy-regressed"]);
  });

  it("reports a failed build, and leaves unread things unchecked", async () => {
    const { api, reader } = world();
    api.run({ id: 190, name: "Build, push and roll out", conclusion: "failure", created_at: "2026-12-19T09:00:00Z", head_sha: MERGE });
    const failed = await checkDeployTarget(target, EMPTY_DEPLOY_STATE, { reader, cluster: cluster(deployment("4f9c2d1")), sites: [] }, at(300));
    expect(failed.findings.map((f) => f.kind)).toEqual(["deploy-build-failing"]);
    const none = await checkDeployTarget(target, EMPTY_DEPLOY_STATE, { reader: undefined, cluster: undefined, sites: [] }, at(5));
    expect(none.complete).toBe(false);
    const noCluster = await checkDeployTarget(target, EMPTY_DEPLOY_STATE, { reader, cluster: undefined, sites: [] }, at(5));
    expect(noCluster.complete).toBe(false);
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIXER_GITHUB_ROUTES, githubFixer, githubFixerFromEnv } from "../../src/fixer/github.ts";
import type { GitHubFetch } from "../../src/tools/github-transport.ts";

const source = readFileSync(new URL("../../src/fixer/github.ts", import.meta.url), "utf8");
const REPO = "saiudayagiri/x";

const pull = { number: 7, html_url: "https://github.com/saiudayagiri/x/pull/7", state: "open", head: { ref: "night-shift/fix-k", sha: "abc" }, body: "b" };

function client() {
  const seen: { method: string; url: string; body: string | undefined }[] = [];
  const fetchFn: GitHubFetch = (url, init) => {
    seen.push({ method: init.method, url, body: init.body });
    const body = url.includes("check-runs") ? { check_runs: [{ name: "sonar", status: "completed", conclusion: "success" }] } : url.endsWith("/pulls?head=saiudayagiri%3Anight-shift%2Ffix-k&state=open&per_page=100") ? [pull] : pull;
    return Promise.resolve({ status: init.method === "PUT" ? 200 : 200, headers: { get: () => null }, json: () => Promise.resolve(body) });
  };
  return { seen, api: githubFixer({ repo: REPO, token: "t0ken", fetch: fetchFn, writeDelayMs: 0 }) };
}

describe("the fixer GitHub writer", () => {
  it("has exactly these routes", () => {
    expect(FIXER_GITHUB_ROUTES).toEqual({
      createPull: { method: "POST", path: "/repos/{owner}/{repo}/pulls", write: true },
      listPulls: { method: "GET", path: "/repos/{owner}/{repo}/pulls", write: false },
      getPull: { method: "GET", path: "/repos/{owner}/{repo}/pulls/{number}", write: false },
      updatePull: { method: "PATCH", path: "/repos/{owner}/{repo}/pulls/{number}", write: true },
      mergePull: { method: "PUT", path: "/repos/{owner}/{repo}/pulls/{number}/merge", write: true },
      addLabels: { method: "POST", path: "/repos/{owner}/{repo}/issues/{number}/labels", write: true },
      createComment: { method: "POST", path: "/repos/{owner}/{repo}/issues/{number}/comments", write: true },
      listCheckRuns: { method: "GET", path: "/repos/{owner}/{repo}/commits/{path}/check-runs", write: false },
    });
  });

  it("makes no request except through send, and names no other verb", () => {
    expect(source).not.toMatch(/\bfetch\(/);
    expect(source).not.toMatch(/method:\s*["'`]DELETE/);
    const sends = [...source.matchAll(/send\("(\w+)"/g)].map((match) => match[1]);
    expect(new Set(sends)).toEqual(new Set(Object.keys(FIXER_GITHUB_ROUTES)));
  });

  it("calls each route with its method and path", async () => {
    const { seen, api } = client();
    await api.listPullsByHead("night-shift/fix-k", "open");
    await api.createPull({ title: "t", body: "b", head: "night-shift/fix-k", base: "main" });
    await api.getPull(7);
    await api.addLabels(7, ["night-shift-fix"]);
    await api.comment(7, "hi");
    await api.merge(7, { sha: "abc" });
    await api.close(7);
    expect(await api.listCheckRuns("night-shift/fix-k")).toEqual([{ name: "sonar", status: "completed", conclusion: "success" }]);
    expect(seen.map((request) => `${request.method} ${request.url.replace("https://api.github.com/repos/saiudayagiri/x", "").split("?")[0] ?? ""}`)).toEqual([
      "GET /pulls",
      "POST /pulls",
      "GET /pulls/7",
      "POST /issues/7/labels",
      "POST /issues/7/comments",
      "PUT /pulls/7/merge",
      "PATCH /pulls/7",
      "GET /commits/night-shift/fix-k/check-runs",
    ]);
    expect(JSON.parse(seen[5]?.body ?? "{}")).toEqual({ merge_method: "squash", sha: "abc" });
    expect(JSON.parse(seen[6]?.body ?? "{}")).toEqual({ state: "closed" });
  });

  it("has no client without a token", () => {
    expect(githubFixerFromEnv(REPO, {})).toBeUndefined();
    expect(githubFixerFromEnv(REPO, { FIXER_GITHUB_TOKEN: " " })).toBeUndefined();
    expect(githubFixerFromEnv(REPO, { FIXER_GITHUB_TOKEN: "abc" })?.repo).toBe(REPO);
  });
});

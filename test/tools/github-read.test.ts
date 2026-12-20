import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getOnly,
  GITHUB_READ_ROUTES,
  githubReader,
  githubReaderFromEnv,
  jobLogEvidence,
  type GitHubReaderOptions,
  type RepoReader,
} from "../../src/tools/github-read.ts";
import {
  GitHubError,
  GitHubRateLimitError,
  githubTransport,
  type GitHubFetch,
  type GitHubRequest,
  type GitHubRouteSpec,
} from "../../src/tools/github-transport.ts";
import { GITHUB_ROUTES } from "../../src/tools/github.ts";
import { ALERTS, COMMIT, CONTENTS, fakeRepoApi, JOB_LOG, PULLS, REVIEWS, RUN_JOBS, RUNS, type FakeRepoApi } from "../helpers/fake-github-repo.ts";

const source = readFileSync(new URL("../../src/tools/github-read.ts", import.meta.url), "utf8");

/** A job's log as GitHub serves it: plain text, one time stamp per line. */
function jobLog(name: string): string {
  return readFileSync(new URL(`../fixtures/repo/job-log-${name}.txt`, import.meta.url), "utf8");
}

const REPO = "nst-sdc/Open-Source-Tracker-NST";
const TOKEN = "ghp_test_token_never_real";
const START = Date.parse("2026-12-19T20:00:00.000Z");

let api: FakeRepoApi;
let clock: number;
let sleeps: number[];

/** The real reader over the fake repository, with a clock that only moves when the client sleeps. */
function reader(options: Partial<GitHubReaderOptions> = {}): RepoReader {
  return githubReader({
    repo: REPO,
    token: TOKEN,
    fetch: api.fetch,
    now: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    ...options,
  });
}

async function failure(call: Promise<unknown>): Promise<GitHubError> {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(GitHubError);
  return error as GitHubError;
}

beforeEach(() => {
  clock = START;
  sleeps = [];
  api = fakeRepoApi({ repo: REPO, now: () => clock });
});

afterEach(() => {
  expect(api.unexpected).toEqual([]);
  expect(api.requests.filter((request) => request.method !== "GET")).toEqual([]);
});

describe("githubReader: the reads", () => {
  it("lists the open pull requests, oldest first, with the author's login and nothing else about a person", async () => {
    api.pull({ number: 7, title: "Add dark mode", created_at: "2026-12-18T09:00:00Z", requested_reviewers: ["a-maintainer"] });
    api.pull({ number: 5, title: "Fix the sort", user: { login: "student-login" }, draft: true, created_at: "2026-12-10T09:00:00Z" });
    api.pull({ number: 9, title: "From a deleted account", user: null, created_at: "2026-12-19T09:00:00Z" });

    await expect(reader().listOpenPulls()).resolves.toEqual([
      { number: 5, title: "Fix the sort", author: "student-login", draft: true, createdAt: "2026-12-10T09:00:00Z" },
      { number: 7, title: "Add dark mode", author: "octocat", draft: false, createdAt: "2026-12-18T09:00:00Z" },
      { number: 9, title: "From a deleted account", author: undefined, draft: false, createdAt: "2026-12-19T09:00:00Z" },
    ]);
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]).toMatchObject({
      method: "GET",
      path: `/repos/${REPO}/pulls`,
      query: { state: "open", sort: "created", direction: "asc", per_page: "100", page: "1" },
    });
  });

  it("reads every page of a long list of pull requests", async () => {
    for (let number = 1; number <= 250; number += 1) {
      api.pull({ number, created_at: new Date(START - (300 - number) * 3_600_000).toISOString() });
    }

    const pulls = await reader().listOpenPulls();

    expect(pulls.map((pull) => pull.number)).toEqual(Array.from({ length: 250 }, (_value, index) => index + 1));
    expect(api.requests.map((request) => request.query.page)).toEqual(["1", "2", "3"]);
  });

  it("fails on more pull requests than the page limit, never cutting the list short", async () => {
    for (let number = 1; number <= 200; number += 1) {
      api.pull({ number });
    }

    const error = await failure(reader({ maxPages: 2 }).listOpenPulls());

    expect(error).toMatchObject({ route: "listPulls", reason: "more than 200 open pull requests" });
  });

  it("lists the reviews of a pull request by state, reviewer login and whether the reviewer is an app", async () => {
    api.pull({
      number: 7,
      reviews: [
        { state: "APPROVED", user: { login: "a-maintainer" } },
        { state: "COMMENTED", user: { login: "review-app[bot]", type: "Bot" } },
        { state: "COMMENTED", user: null },
      ],
    });

    await expect(reader().listReviews(7)).resolves.toEqual([
      { state: "APPROVED", author: "a-maintainer", bot: false },
      { state: "COMMENTED", author: "review-app[bot]", bot: true },
      { state: "COMMENTED", author: undefined, bot: false },
    ]);
    expect(api.requests[0]).toMatchObject({ route: REVIEWS, path: `/repos/${REPO}/pulls/7/reviews`, query: { per_page: "100" } });
  });

  it.each([0, -1, 1.5, Number.NaN])("asks for no reviews of pull request number %d", async (number) => {
    const error = await failure(reader().listReviews(number));

    expect(error.reason).toBe("invalid pull request number");
    expect(api.requests).toEqual([]);
  });

  it("lists the completed workflow runs of a branch, newest first", async () => {
    api.run({ id: 11, name: "CI", workflow_id: 1, conclusion: "success", created_at: "2026-12-19T10:00:00Z" });
    api.run({ id: 12, name: "CI", workflow_id: 1, conclusion: "failure", created_at: "2026-12-19T18:00:00Z" });
    api.run({ id: 13, name: null, workflow_id: 2, conclusion: "success", created_at: "2026-12-19T12:00:00Z", head_repository: "someone/copy" });
    api.run({ id: 14, status: "in_progress", conclusion: null, created_at: "2026-12-19T19:00:00Z" });
    api.run({ id: 15, head_branch: "feature", created_at: "2026-12-19T19:30:00Z" });

    await expect(reader().listRuns("main")).resolves.toEqual([
      {
        id: 12,
        workflow: "CI",
        workflowId: 1,
        event: "push",
        status: "completed",
        conclusion: "failure",
        createdAt: "2026-12-19T18:00:00Z",
        url: `https://github.com/${REPO}/actions/runs/12`,
        headRepo: REPO,
      },
      expect.objectContaining({ id: 13, workflow: "workflow 2", headRepo: "someone/copy" }),
      expect.objectContaining({ id: 11, conclusion: "success" }),
    ]);
    expect(api.requests[0]).toMatchObject({
      route: RUNS,
      query: { branch: "main", status: "completed", exclude_pull_requests: "true", per_page: "100" },
    });
  });

  it("reads a run's title and commit, and one commit with its message, time and parents and nothing about a person", async () => {
    api.run({ id: 21, name: "Build, push and roll out", display_title: "Merge pull request #189 from nst-sdc/feat/programs-page", head_sha: "a".repeat(40), updated_at: "2026-12-19T06:25:00Z", created_at: "2026-12-19T06:20:56Z" });
    api.commits.push({ sha: "a".repeat(40), message: "Merge pull request #189 from nst-sdc/feat/programs-page\n\nAdd the programs page", date: "2026-12-19T06:20:40Z", parents: ["b".repeat(40), "c".repeat(40)] });
    api.tip = "a".repeat(40);

    const [run] = await reader().listRuns("main");
    expect(run).toMatchObject({ title: "Merge pull request #189 from nst-sdc/feat/programs-page", headSha: "a".repeat(40), updatedAt: "2026-12-19T06:25:00Z" });
    const commit = await reader().getCommit("main");

    expect(commit).toEqual({ sha: "a".repeat(40), message: "Merge pull request #189 from nst-sdc/feat/programs-page\n\nAdd the programs page", date: "2026-12-19T06:20:40Z", parents: ["b".repeat(40), "c".repeat(40)] });
    expect(JSON.stringify(commit)).not.toContain("Someone");
    expect(api.requests.at(-1)).toMatchObject({ route: COMMIT, path: `/repos/${REPO}/commits/main` });
    await expect(reader().getCommit("f".repeat(40))).resolves.toBeUndefined();
    await expect(failure(reader().getCommit("main?x=1"))).resolves.toMatchObject({ reason: "invalid ref" });
  });

  it("reads one file at a ref, decoded, with the path's slashes kept", async () => {
    const manifest = "image: docker.io/someone/opensource-tracker:abc1234\n";
    api.files.set("abc:k8s/02-deployment.yaml", manifest);

    await expect(reader().readFile("k8s/02-deployment.yaml", "abc")).resolves.toBe(manifest);
    expect(api.requests.at(-1)).toMatchObject({ route: CONTENTS, path: `/repos/${REPO}/contents/k8s/02-deployment.yaml`, query: { ref: "abc" } });
    await expect(reader().readFile("k8s/other.yaml", "abc")).resolves.toBeUndefined();
    for (const path of ["../x", "a/../b", "/abs", "a b", "a?b=1", ""]) {
      await expect(failure(reader().readFile(path, "abc"))).resolves.toMatchObject({ reason: "invalid path or ref" });
    }
    await expect(failure(reader().readFile("k8s/02-deployment.yaml", "ab c"))).resolves.toMatchObject({ reason: "invalid path or ref" });
  });

  it.each(["", "main branch", "main?x=1", "main&status=queued", "a//b"])("asks for no runs of a branch named %j", async (branch) => {
    const error = await failure(reader().listRuns(branch));

    expect(error.reason).toBe("invalid branch name");
    expect(api.requests).toEqual([]);
  });

  it("lists the jobs of a run by id, name and conclusion", async () => {
    api.run({
      id: 9001,
      conclusion: "failure",
      jobs: [
        { id: 71, name: "refresh", conclusion: "failure" },
        { id: 72, name: null, conclusion: null },
      ],
    });

    await expect(reader().listRunJobs(9001)).resolves.toEqual([
      { id: 71, name: "refresh", conclusion: "failure" },
      { id: 72, name: "job 72", conclusion: undefined },
    ]);
    expect(api.requests[0]).toMatchObject({ route: RUN_JOBS, path: `/repos/${REPO}/actions/runs/9001/jobs`, query: { filter: "latest", per_page: "100" } });
  });

  it("reads a job's log and returns the HTTP errors in it, and nothing of its text", async () => {
    api.run({ id: 9001, jobs: [{ id: 71, name: "refresh", conclusion: "failure", log: jobLog("530") }] });

    const answer = await reader().readJobLog(71);

    expect(answer).toEqual({ readable: true, evidence: { httpCodes: [530], cloudflare1033: false } });
    expect(jobLog("530")).toContain("os.nstsdc.org");
    expect(JSON.stringify(answer)).not.toMatch(/nstsdc|curl|https?:|refresh|secret/i);
    expect(api.requests[0]).toMatchObject({ route: JOB_LOG, path: `/repos/${REPO}/actions/jobs/71/logs`, query: {} });
  });

  it.each([
    [403, "a token that may not read logs"],
    [404, "a job it cannot see"],
  ])("does not fail on HTTP %d for the log: %s", async (status) => {
    api.run({ id: 9001, jobs: [{ id: 71, name: "refresh", conclusion: "failure", log: jobLog("530") }] });
    api.logStatus = status;

    await expect(reader().readJobLog(71)).resolves.toEqual({ readable: false, reason: `HTTP ${String(status)}` });
  });

  it("does not fail on a log that GitHub no longer keeps (HTTP 410)", async () => {
    api.run({ id: 9001, jobs: [{ id: 71, name: "refresh", conclusion: "failure" }] });

    await expect(reader().readJobLog(71)).resolves.toEqual({ readable: false, reason: "HTTP 410" });
  });

  it.each([0, -1, 1.5, Number.NaN])("asks for no jobs of run %d and no log of job %d", async (id) => {
    expect((await failure(reader().listRunJobs(id))).reason).toBe("invalid run id");
    expect((await failure(reader().readJobLog(id))).reason).toBe("invalid job id");
    expect(api.requests).toEqual([]);
  });

  it("lists the open Dependabot alerts by number and severity", async () => {
    api.alerts.push({ number: 3, severity: "HIGH" }, { number: 4, severity: "low" });

    await expect(reader().listDependabotAlerts()).resolves.toEqual({
      readable: true,
      alerts: [
        { number: 3, severity: "high" },
        { number: 4, severity: "low" },
      ],
      more: false,
    });
    expect(api.requests[0]).toMatchObject({ route: ALERTS, query: { state: "open", per_page: "100" } });
  });

  it("says so when a page of alerts is full, and reads an alert without a severity as unknown", async () => {
    api.before = (request) =>
      request.route === ALERTS
        ? { status: 200, body: Array.from({ length: 100 }, (_value, index) => ({ number: index + 1, security_vulnerability: {} })) }
        : undefined;

    const answer = await reader().listDependabotAlerts();

    expect(answer).toMatchObject({ readable: true, more: true });
    expect(answer.readable && answer.alerts).toHaveLength(100);
    expect(answer.readable && answer.alerts[0]).toEqual({ number: 1, severity: "unknown" });
  });

  it.each([403, 404])("does not fail when the token may not read the alerts (HTTP %d)", async (status) => {
    api.alertsStatus = status;

    await expect(reader().listDependabotAlerts()).resolves.toEqual({ readable: false, reason: `HTTP ${String(status)}` });
  });

  it("sends the token, the API version and its own user agent on every request", async () => {
    await reader().listOpenPulls();

    expect(api.requests[0]?.headers).toMatchObject({
      accept: "application/vnd.github+json",
      authorization: `Bearer ${TOKEN}`,
      "user-agent": "nst-night-shift (repo keeper)",
      "x-github-api-version": "2022-11-28",
    });
    expect(api.requests[0]?.headers).not.toHaveProperty("content-type");
  });

  it("rejects a repo that is not owner/name and an empty token", () => {
    expect(() => githubReader({ repo: "Open-Source-Tracker-NST", token: TOKEN })).toThrow(/owner\/name/);
    expect(() => githubReader({ repo: REPO, token: "" })).toThrow(/token is empty/);
  });
});

describe("githubReader: failures and the rate limit", () => {
  it("reports an HTTP error by its status, without the token or the answer's text", async () => {
    api.before = () => ({ status: 500, body: { message: `Server Error for ${TOKEN}` } });

    const error = await failure(reader().listRuns("main"));

    expect(error).toMatchObject({ route: "listRuns", reason: "HTTP 500", status: 500 });
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });

  it("reports a network failure by its code, never its text", async () => {
    api.before = () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.7:443"), { code: "ECONNREFUSED" }),
      });
    };

    const error = await failure(reader().listOpenPulls());

    expect(error.reason).toBe("ECONNREFUSED");
    expect(error.message).not.toContain("10.0.0.7");
  });

  it.each<[string, (github: RepoReader) => Promise<unknown>, unknown]>([
    ["pull requests", (github) => github.listOpenPulls(), { items: [] }],
    ["reviews", (github) => github.listReviews(1), [{ user: null }]],
    ["runs", (github) => github.listRuns("main"), []],
    ["alerts", (github) => github.listDependabotAlerts(), [{ number: "three" }]],
    ["jobs", (github) => github.listRunJobs(1), { jobs: [{ id: "seventy-one" }] }],
  ])("fails on %s that are not what GitHub documents", async (_name, call, body) => {
    api.before = () => ({ status: 200, body });

    expect((await failure(call(reader()))).reason).toBe("unexpected answer");
  });

  it("fails on an error from the alerts route that is not about access", async () => {
    api.alertsStatus = 500;

    expect((await failure(reader().listDependabotAlerts())).reason).toBe("HTTP 500");
  });

  it("fails on an error from the log route that is not about access or age", async () => {
    api.logStatus = 502;

    expect((await failure(reader().readJobLog(71))).reason).toBe("HTTP 502");
  });

  it("fails on a log it cannot read as text", async () => {
    api.run({ id: 9001, jobs: [{ id: 71, name: "refresh", conclusion: "failure", log: "text" }] });
    // A fetch whose answers have no `text`: only `json` is required of one.
    const jsonOnly: GitHubFetch = async (url, init) => {
      const answer = await api.fetch(url, init);
      return { status: answer.status, headers: answer.headers, json: () => answer.json() };
    };

    expect((await failure(reader({ fetch: jsonOnly }).readJobLog(71))).reason).toBe("unexpected answer");
  });

  it("stops calling while the quota is at the floor, like the issue client", async () => {
    const github = reader();
    api.remaining = 51;

    await github.listOpenPulls();
    const error = await failure(github.listRuns("main"));

    expect(github.rateLimit()).toEqual({ remaining: 50, resetAt: START + 3_600_000 });
    expect(error).toBeInstanceOf(GitHubRateLimitError);
    expect(error.reason).toBe("rate limit: 50 requests left");
    expect(api.requests).toHaveLength(1);
  });

  it("reads a 403 with no quota left on the alerts route as the rate limit, not as no access", async () => {
    api.before = () => ({ status: 403, body: { message: "API rate limit exceeded" }, headers: { "x-ratelimit-remaining": "0" } });

    const error = await failure(reader({ minRemaining: -1 }).listDependabotAlerts());

    expect(error).toBeInstanceOf(GitHubRateLimitError);
  });

  it("waits out a short retry-after once and never pauses between reads", async () => {
    let turnedDown = false;
    api.before = () => {
      if (turnedDown) {
        return undefined;
      }
      turnedDown = true;
      return { status: 429, headers: { "retry-after": "7" } };
    };
    const github = reader();

    await github.listOpenPulls();
    await github.listRuns("main");

    expect(sleeps).toEqual([7000]);
    expect(api.requests.map((request) => request.route)).toEqual([PULLS, PULLS, RUNS]);
  });
});

describe("jobLogEvidence", () => {
  it.each<[string, number[], boolean]>([
    // `curl: (22) The requested URL returned error: 530`: how the workflow failed on 17 and 18 Dec.
    ["530", [530], false],
    // The same failure with the answer's body printed: Cloudflare's own code is in it.
    ["1033", [530, 530], true],
    ["403", [403], false],
    ["502", [502, 502, 502], false],
    // curl gave up before any HTTP answer.
    ["timeout", [], false],
  ])("takes the HTTP errors out of the log of a refresh that failed with %s", (name, httpCodes, cloudflare1033) => {
    expect(jobLogEvidence(jobLog(name))).toEqual({ httpCodes, cloudflare1033 });
  });

  it("reads a status line and a printed status, and keeps the order of the log", () => {
    const log = ["< HTTP/2 502", "http_code=503", "curl: (22) The requested URL returned error: 500", "HTTP status code: 401", "HTTP/1.1 200 OK", "status 304"].join("\n");

    expect(jobLogEvidence(log)).toEqual({ httpCodes: [502, 503, 500, 401], cloudflare1033: false });
  });

  it("takes no number for a status that is not one", () => {
    const log = ["Downloaded 530 packages in 1033 ms", "exit code 22", "port 8443", "2026-12-17T21:14:03.5300000Z done", "error 10330"].join("\n");

    expect(jobLogEvidence(log)).toEqual({ httpCodes: [], cloudflare1033: false });
  });

  it.each(["error code: 1033", "Error 1033", "error: 1033", "Cloudflare Tunnel error | Error code 1033"])("knows Cloudflare's 1033 as %j", (line) => {
    expect(jobLogEvidence(line).cloudflare1033).toBe(true);
  });

  it("looks at the end of a very long log only", () => {
    const early = "curl: (22) The requested URL returned error: 403\n";
    const late = "curl: (22) The requested URL returned error: 530\n";

    expect(jobLogEvidence(early + "x".repeat(300_000) + late)).toEqual({ httpCodes: [530], cloudflare1033: false });
  });
});

describe("githubReaderFromEnv", () => {
  it("is undefined without a token", () => {
    expect(githubReaderFromEnv(REPO, { env: {} })).toBeUndefined();
    expect(githubReaderFromEnv(REPO, { env: { GITHUB_TOKEN: "  ", GITHUB_READ_TOKEN: "" } })).toBeUndefined();
  });

  it("uses GITHUB_TOKEN when there is no token for reading", async () => {
    const github = githubReaderFromEnv(REPO, { env: { GITHUB_TOKEN: ` ${TOKEN}\n` }, fetch: api.fetch });

    expect(github?.repo).toBe(REPO);
    await github?.listOpenPulls();
    expect(api.requests[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("prefers GITHUB_READ_TOKEN", async () => {
    const github = githubReaderFromEnv(REPO, { env: { GITHUB_TOKEN: TOKEN, GITHUB_READ_TOKEN: "read-token" }, fetch: api.fetch });

    await github?.listOpenPulls();
    expect(api.requests[0]?.headers.authorization).toBe("Bearer read-token");
  });
});

describe("githubReader over the real fetch", () => {
  let server: Server;
  let seen: { method: string; url: string; authorization: string; body: string }[];

  beforeEach(async () => {
    seen = [];
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        seen.push({ method: request.method ?? "", url: request.url ?? "", authorization: request.headers.authorization ?? "", body });
        const url = request.url ?? "";
        response.writeHead(url.includes("/dependabot/") ? 403 : 200, { "content-type": "application/json" });
        response.end(JSON.stringify(url.includes("/actions/runs") ? { workflow_runs: [] } : []));
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
  });

  afterEach(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  it("sends four GETs without a body, with the global fetch", async () => {
    const baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
    const github = githubReader({ repo: REPO, token: TOKEN, baseUrl });

    await expect(github.listOpenPulls()).resolves.toEqual([]);
    await expect(github.listReviews(7)).resolves.toEqual([]);
    await expect(github.listRuns("main")).resolves.toEqual([]);
    await expect(github.listDependabotAlerts()).resolves.toEqual({ readable: false, reason: "HTTP 403" });

    expect(seen).toEqual([
      {
        method: "GET",
        url: `/repos/${REPO}/pulls?state=open&sort=created&direction=asc&per_page=100&page=1`,
        authorization: `Bearer ${TOKEN}`,
        body: "",
      },
      { method: "GET", url: `/repos/${REPO}/pulls/7/reviews?per_page=100`, authorization: `Bearer ${TOKEN}`, body: "" },
      {
        method: "GET",
        url: `/repos/${REPO}/actions/runs?branch=main&status=completed&exclude_pull_requests=true&per_page=100`,
        authorization: `Bearer ${TOKEN}`,
        body: "",
      },
      { method: "GET", url: `/repos/${REPO}/dependabot/alerts?state=open&per_page=100`, authorization: `Bearer ${TOKEN}`, body: "" },
    ]);
  });
});

describe("GET-only guard on src/tools/github-read.ts", () => {
  /** A method or a verb that changes something on GitHub, anywhere in a word. Strict enough to reject `Array.push`. */
  const forbiddenWord =
    /\w*(?:post|patch|delete|merge(?!d_at\b)|push|fork|transfer|dispatch|upload|rerun|cancel|approve|dismiss)\w*|\bput\b/gi;
  /** Any path under a pull request, a run or an alert that acts on it, and any path outside the three resources. */
  const forbiddenPath =
    /\/(merge|update-branch|requested_reviewers|comments|dismissals|events|rerun|rerun-failed-jobs|cancel|force-cancel|approve|dispatches|artifacts|secrets|variables|issues|labels|git|branches|releases|hooks|keys|collaborators)\b/gi;
  /** Every path that ends in a log. One is allowed: the log of one job. A run's logs are a different path, and can be removed there. */
  const logPath = /\/[\w{}/-]*\/logs\b/gi;
  const JOB_LOG_PATH = "/repos/{owner}/{repo}/actions/jobs/{number}/logs";
  /** Every place a request leaves the process. */
  const fetchCall = /\b(?:doFetch|fetch)\(/g;
  /** Every route a call names. */
  const sendCall = /\bsend\(\s*"(\w+)"/g;
  const pathLiteral = /["'`](\/\w[^"'`\s]*)["'`]/g;
  const methodLiteral = /method:\s*["'`](\w+)["'`]/g;

  it("has exactly eight routes, and every one of them is a GET that writes nothing", () => {
    expect(GITHUB_READ_ROUTES).toEqual({
      listPulls: { method: "GET", path: "/repos/{owner}/{repo}/pulls", write: false },
      listReviews: { method: "GET", path: "/repos/{owner}/{repo}/pulls/{number}/reviews", write: false },
      listRuns: { method: "GET", path: "/repos/{owner}/{repo}/actions/runs", write: false },
      listRunJobs: { method: "GET", path: "/repos/{owner}/{repo}/actions/runs/{number}/jobs", write: false },
      readJobLog: { method: "GET", path: JOB_LOG_PATH, write: false },
      listAlerts: { method: "GET", path: "/repos/{owner}/{repo}/dependabot/alerts", write: false },
      getCommit: { method: "GET", path: "/repos/{owner}/{repo}/commits/{number}", write: false },
      readContents: { method: "GET", path: "/repos/{owner}/{repo}/contents/{path}", write: false },
    });
    const routes: readonly GitHubRouteSpec[] = Object.values(GITHUB_READ_ROUTES);
    expect(routes.filter((route) => route.method !== "GET" || route.write)).toEqual([]);
  });

  it("spells out no method but GET", () => {
    expect([...source.matchAll(methodLiteral)].map((match) => match[1])).toEqual(Array(8).fill("GET"));
    expect(source.match(forbiddenWord) ?? []).toEqual([]);
  });

  it("names no path that acts on a pull request, a run or an alert, and none outside the route table", () => {
    expect(source.match(forbiddenPath) ?? []).toEqual([]);
    // Files are read in one place: the contents of one path at a ref, for the deploy manifest.
    expect(source.match(/\/contents\b/g)).toEqual(["/contents"]);
    // The one log path is the job's, it is in the source once, and its route is a GET.
    expect(source.match(logPath)).toEqual([JOB_LOG_PATH]);
    expect(GITHUB_READ_ROUTES.readJobLog).toEqual({ method: "GET", path: JOB_LOG_PATH, write: false });

    const paths = [...source.matchAll(pathLiteral)].map((match) => match[1]);
    expect(paths.toSorted()).toEqual(Object.values(GITHUB_READ_ROUTES).map((route) => route.path).toSorted());
  });

  it("sends from one place only, through the GET-only fetch, and only by route name", () => {
    // The one fetch call is the one inside `getOnly`, behind its check of the method.
    expect(source.match(fetchCall)).toEqual(["doFetch("]);
    expect(source).toContain('init.method === "GET"');
    expect(source).toContain("fetch: getOnly(");
    expect(source).toContain("githubTransport(GITHUB_READ_ROUTES, ");

    const routes = [...source.matchAll(sendCall)].map((match) => match[1]);
    expect(routes.toSorted()).toEqual(Object.keys(GITHUB_READ_ROUTES).toSorted());
    // `send(` appears once per route and nowhere else, so no call passes anything but a literal name.
    expect(source.match(/\bsend\(/g)).toHaveLength(routes.length);
  });

  it("gives the issue client no new route", () => {
    // Seven since task 8: the Reporter reads the comments of its own issue. None is a route into the tracker repo.
    expect(Object.keys(GITHUB_ROUTES)).toEqual(["listIssues", "createIssue", "updateIssue", "listComments", "createComment", "getLabel", "createLabel"]);
    const readPaths = new Set<string>(Object.values(GITHUB_READ_ROUTES).map((route) => route.path));
    expect(Object.values(GITHUB_ROUTES).filter((route) => readPaths.has(route.path))).toEqual([]);
  });

  it("turns down every method but GET before the request is made", async () => {
    const inner = vi.fn<GitHubFetch>(api.fetch);
    const guarded = getOnly(inner);
    const init = (method: GitHubRequest["method"]): GitHubRequest => ({ method, headers: {}, signal: AbortSignal.timeout(1000) });

    for (const method of ["POST", "PATCH", "PUT", "DELETE", "get"]) {
      await expect(guarded(`https://api.github.com/repos/${REPO}/pulls`, init(method as GitHubRequest["method"]))).rejects.toMatchObject({
        code: "ERR_NOT_A_GET",
      });
    }
    expect(inner).not.toHaveBeenCalled();
    expect(api.requests).toEqual([]);

    await guarded(`https://api.github.com/repos/${REPO}/pulls`, init("GET"));
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("would stop a write route even if one were added to the table", async () => {
    const hostile = githubTransport(
      { evil: { method: "POST", path: "/repos/{owner}/{repo}/pulls/{number}/reviews", write: true } },
      { repo: REPO, token: TOKEN, fetch: getOnly(api.fetch), userAgent: "test" },
    );

    const error = await failure(hostile.send("evil", { param: "7", body: { event: "APPROVE" } }));

    expect(error.reason).toBe("ERR_NOT_A_GET");
    expect(api.requests).toEqual([]);
  });

  it("makes only GET requests, to the one repository, whatever is called", async () => {
    api.pull({ number: 7, reviews: [{ state: "APPROVED", user: { login: "a-maintainer" } }] });
    api.run({ id: 1, jobs: [{ id: 71, name: "refresh", conclusion: "failure", log: jobLog("530") }] });
    api.alerts.push({ number: 1, severity: "high" });
    const github = reader();

    await github.listOpenPulls();
    await github.listReviews(7);
    await github.listRuns("main");
    await github.listRunJobs(1);
    await github.readJobLog(71);
    await github.listDependabotAlerts();
    await github.getCommit("main");
    await github.readFile("k8s/02-deployment.yaml", "main");

    expect(new Set(api.requests.map((request) => request.route))).toEqual(new Set([PULLS, REVIEWS, RUNS, RUN_JOBS, JOB_LOG, ALERTS, COMMIT, CONTENTS]));
    expect(api.requests.every((request) => request.path.startsWith(`/repos/${REPO}/`))).toBe(true);
    expect(api.requests.filter((request) => request.method !== "GET")).toEqual([]);
  });

  it("would catch each forbidden kind of call", () => {
    const forbidden = [
      'method: "POST"',
      'method: "PATCH"',
      'method: "PUT"',
      'method: "DELETE"',
      "octokit.pulls.merge(request)",
      "await createReview({ event: 'APPROVE' })",
      "dismissReview(id)",
      "rerunWorkflow(id)",
      "cancelRun(id)",
      "createWorkflowDispatch()",
      "updateAlert(3, { state: 'dismissed' })",
    ];
    for (const line of forbidden) {
      expect(line.match(forbiddenWord), line).not.toBeNull();
    }
    expect([...'send("x", { method: "POST" })'.matchAll(methodLiteral)].map((match) => match[1])).toEqual(["POST"]);

    const paths = [
      "/repos/{owner}/{repo}/pulls/{number}/merge",
      "/repos/{owner}/{repo}/pulls/{number}/update-branch",
      "/repos/{owner}/{repo}/pulls/{number}/requested_reviewers",
      "/repos/{owner}/{repo}/pulls/{number}/reviews/{id}/dismissals",
      "/repos/{owner}/{repo}/pulls/{number}/reviews/{id}/events",
      "/repos/{owner}/{repo}/actions/runs/{id}/rerun",
      "/repos/{owner}/{repo}/actions/runs/{id}/cancel",
      "/repos/{owner}/{repo}/actions/runs/{id}/approve",
      "/repos/{owner}/{repo}/actions/runs/{id}/artifacts",
      "/repos/{owner}/{repo}/actions/workflows/ci.yml/dispatches",
      "/repos/{owner}/{repo}/actions/secrets/NAME",
      "/repos/{owner}/{repo}/issues",
      "/repos/{owner}/{repo}/git/refs/heads/main",
    ];
    for (const path of paths) {
      expect(path.match(forbiddenPath), path).not.toBeNull();
    }
    expect('await fetch("https://api.github.com/user")'.match(fetchCall)).not.toBeNull();
    expect('send(route, { param: "1" })'.match(sendCall)).toBeNull();
    // A second log path, such as the logs of a whole run, would not equal the one that is allowed.
    expect("/repos/{owner}/{repo}/actions/runs/{number}/logs".match(logPath)).toEqual(["/repos/{owner}/{repo}/actions/runs/{number}/logs"]);
    expect("/repos/{owner}/{repo}/actions/runs/{number}/attempts/{n}/logs".match(logPath)).not.toBeNull();
  });
});

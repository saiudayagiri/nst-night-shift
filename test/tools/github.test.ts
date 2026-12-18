import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GITHUB_ROUTES,
  GitHubError,
  GitHubRateLimitError,
  githubIssues,
  githubIssuesFromEnv,
  type GitHubClientOptions,
  type GitHubFetch,
  type GitHubIssues,
} from "../../src/tools/github.ts";
import { fakeGitHub, type FakeGitHub } from "../helpers/fake-github.ts";

const source = readFileSync(new URL("../../src/tools/github.ts", import.meta.url), "utf8");
/** Where `send` and the one fetch call live. The read-only client for the tracker repo shares it. */
const transportSource = readFileSync(new URL("../../src/tools/github-transport.ts", import.meta.url), "utf8");

const REPO = "saiudayagiri/nst-night-shift";
const TOKEN = "ghp_test_token_never_real";
const START = Date.parse("2026-12-19T20:00:00.000Z");

let api: FakeGitHub;
let clock: number;
let sleeps: number[];

/** The real client over the fake GitHub, with a clock that only moves when the client sleeps. */
function client(options: Partial<GitHubClientOptions> = {}): GitHubIssues {
  return githubIssues({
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
  api = fakeGitHub({ repo: REPO, now: () => clock });
  api.labels.add("night-shift");
});

afterEach(() => {
  expect(api.unexpected).toEqual([]);
});

describe("githubIssues: the six calls", () => {
  it("lists the open issues with a label, as plain objects", async () => {
    api.seed({ title: "Node not Ready", body: "text", labels: ["night-shift", "severity:critical"], comments: ["a", "b"] });
    api.seed({ title: "Closed long ago", labels: ["night-shift"], state: "closed" });
    api.seed({ title: "Somebody's bug", labels: ["bug"] });

    await expect(client().listIssues({ label: "night-shift" })).resolves.toEqual([
      {
        number: 1,
        title: "Node not Ready",
        body: "text",
        state: "open",
        labels: ["night-shift", "severity:critical"],
        comments: 2,
        url: `https://github.com/${REPO}/issues/1`,
        createdAt: "2026-12-19T20:00:00.000Z",
      },
    ]);
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]).toMatchObject({
      method: "GET",
      path: `/repos/${REPO}/issues`,
      query: { labels: "night-shift", state: "open", sort: "created", direction: "asc", per_page: "100", page: "1" },
    });
  });

  it("reads every page of a long list", async () => {
    for (let index = 0; index < 250; index += 1) {
      api.seed({ title: `Issue ${String(index)}`, labels: ["night-shift"] });
    }

    const issues = await client().listIssues({ label: "night-shift" });

    expect(issues.map((issue) => issue.number)).toEqual(Array.from({ length: 250 }, (_value, index) => index + 1));
    expect(api.requests.map((request) => request.query.page)).toEqual(["1", "2", "3"]);
  });

  it("asks for one more page when the last one was full, and stops on the empty one", async () => {
    for (let index = 0; index < 100; index += 1) {
      api.seed({ title: `Issue ${String(index)}`, labels: ["night-shift"] });
    }

    await expect(client().listIssues({ label: "night-shift" })).resolves.toHaveLength(100);
    expect(api.requests).toHaveLength(2);
  });

  it("fails on a list that is longer than the page limit, never cutting it short", async () => {
    for (let index = 0; index < 200; index += 1) {
      api.seed({ title: `Issue ${String(index)}`, labels: ["night-shift"] });
    }

    const error = await failure(client({ maxPages: 2 }).listIssues({ label: "night-shift" }));

    expect(error.reason).toBe("more than 200 issues");
  });

  it("leaves pull requests out and reads a missing body as empty", async () => {
    api.seed({ title: "A pull request", labels: ["night-shift"], pull_request: true });
    api.seed({ title: "No body", labels: ["night-shift"] });

    const issues = await client().listIssues({ label: "night-shift", state: "all" });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ number: 2, body: "" });
  });

  it("creates an issue", async () => {
    const issue = await client().createIssue({ title: "Site down", body: "It is down.", labels: ["night-shift"] });

    expect(issue).toMatchObject({ number: 1, title: "Site down", body: "It is down.", state: "open", comments: 0 });
    expect(api.requests[0]).toMatchObject({
      route: "POST /repos/{repo}/issues",
      body: { title: "Site down", body: "It is down.", labels: ["night-shift"] },
    });
  });

  it("updates the body, the state and the labels of an issue, and nothing else", async () => {
    api.seed({ title: "Site down", body: "old", labels: ["night-shift"] });
    const smuggled = { body: "new", state: "closed", labels: ["night-shift"], title: "Renamed", assignees: ["someone"] };

    const issue = await client().updateIssue(1, smuggled as never);

    expect(issue).toMatchObject({ body: "new", state: "closed", title: "Site down" });
    expect(api.requests[0]?.route).toBe("PATCH /repos/{repo}/issues/{number}");
    expect(api.requests[0]?.body).toEqual({ body: "new", state: "closed", labels: ["night-shift"] });
  });

  it("sends only the fields an update names", async () => {
    api.seed({ title: "Site down", body: "old", labels: ["night-shift"] });

    await client().updateIssue(1, { body: "new" });

    expect(api.requests[0]?.body).toEqual({ body: "new" });
    expect(api.issues[0]).toMatchObject({ body: "new", state: "open", labels: ["night-shift"] });
  });

  it("adds a comment", async () => {
    api.seed({ title: "Site down", labels: ["night-shift"] });

    const comment = await client().createComment(1, "Still down.");

    expect(comment).toEqual({ id: 1001, url: `https://github.com/${REPO}/issues/1#issuecomment-1001` });
    expect(api.issues[0]?.comments).toEqual(["Still down."]);
  });

  it("lists the comments of an issue since a time, with their text", async () => {
    api.seed({ title: "Morning report", labels: ["night-shift"], comments: ["first", "second"] });

    const comments = await client().listComments(1, { since: new Date(START) });

    expect(comments).toEqual([
      { id: 1001, url: `https://github.com/${REPO}/issues/1#issuecomment-1001`, body: "first" },
      { id: 1002, url: `https://github.com/${REPO}/issues/1#issuecomment-1002`, body: "second" },
    ]);
    expect(api.requests).toMatchObject([
      { method: "GET", path: `/repos/${REPO}/issues/1/comments`, query: { since: "2026-12-19T20:00:00.000Z", per_page: "100", page: "1" } },
    ]);
  });

  it("reads every page of an issue's comments, and fails on more pages than the limit", async () => {
    api.seed({ title: "Morning report", labels: ["night-shift"], comments: Array.from({ length: 205 }, (_, index) => `comment ${String(index + 1)}`) });

    expect(await client().listComments(1, { since: new Date(START) })).toHaveLength(205);
    expect(api.requests.map((request) => request.query.page)).toEqual(["1", "2", "3"]);

    expect((await failure(client({ maxPages: 2 }).listComments(1, { since: new Date(START) }))).reason).toBe("more than 200 comments");
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses issue number %s without sending anything", async (number) => {
    const github = client();

    expect((await failure(github.updateIssue(number, { body: "x" }))).reason).toBe("invalid issue number");
    expect((await failure(github.createComment(number, "x"))).reason).toBe("invalid issue number");
    expect((await failure(github.listComments(number, { since: new Date(START) }))).reason).toBe("invalid issue number");
    expect(api.requests).toEqual([]);
  });

  it("ensures a label that is there with one read", async () => {
    const label = { name: "night-shift", color: "1d76db", description: "Filed by Night Shift" };

    await expect(client().ensureLabel(label)).resolves.toEqual({ created: false });
    expect(api.requests.map((request) => request.route)).toEqual(["GET /repos/{repo}/labels/{name}"]);
  });

  it("creates a label that is missing", async () => {
    const label = { name: "severity:critical", color: "b60205", description: "Something is down" };

    await expect(client().ensureLabel(label)).resolves.toEqual({ created: true });
    expect(api.labels.has("severity:critical")).toBe(true);
    expect(api.requests.map((request) => request.route)).toEqual([
      "GET /repos/{repo}/labels/{name}",
      "POST /repos/{repo}/labels",
    ]);
    expect(api.requests[0]?.path).toBe(`/repos/${REPO}/labels/severity%3Acritical`);
    expect(api.requests[1]?.body).toEqual(label);
  });

  it("takes a label that appeared between the read and the write as there", async () => {
    api.before = (request) => (request.method === "GET" ? { status: 404, body: { message: "Not Found" } } : undefined);

    await expect(
      client().ensureLabel({ name: "night-shift", color: "1d76db", description: "Filed by Night Shift" }),
    ).resolves.toEqual({ created: false });
  });

  it("sends the token, the API version and a user agent on every request", async () => {
    await client().listIssues({ label: "night-shift" });

    expect(api.requests[0]?.headers).toEqual({
      accept: "application/vnd.github+json",
      authorization: `Bearer ${TOKEN}`,
      "user-agent": "nst-night-shift (clerk)",
      "x-github-api-version": "2022-11-28",
    });
  });

  it("rejects a repo that is not owner/name and an empty token", () => {
    expect(() => githubIssues({ repo: "nst-night-shift", token: TOKEN })).toThrow(/owner\/name/);
    expect(() => githubIssues({ repo: "a/b/../../user", token: TOKEN })).toThrow(/owner\/name/);
    expect(() => githubIssues({ repo: REPO, token: "" })).toThrow(/token is empty/);
  });
});

describe("githubIssues: failures", () => {
  it("reports an HTTP error by its status, without the token", async () => {
    api.before = () => ({ status: 500, body: { message: `Server Error for ${TOKEN}` } });

    const error = await failure(client().createIssue({ title: "t", body: "b", labels: [] }));

    expect(error).toMatchObject({ route: "createIssue", reason: "HTTP 500", status: 500 });
    expect(error.message).toBe("github createIssue: HTTP 500");
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });

  it("reports an error page that is not JSON by its status", async () => {
    api.before = () => ({ status: 502 });

    expect((await failure(client().listIssues({ label: "night-shift" }))).reason).toBe("HTTP 502");
  });

  it("reports a network failure by its code, never its text", async () => {
    api.before = () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error(`connect ECONNREFUSED 10.0.0.7:443 with ${TOKEN}`), { code: "ECONNREFUSED" }),
      });
    };

    const error = await failure(client().listIssues({ label: "night-shift" }));

    expect(error).toMatchObject({ reason: "ECONNREFUSED", status: undefined });
    expect(error.message).not.toContain("10.0.0.7");
    expect(error.cause).toBeUndefined();
  });

  it("gives a request 15 s by default and reports a timeout as one", async () => {
    const hanging: GitHubFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          reject(init.signal.reason as Error);
        });
      });

    const error = await failure(client({ fetch: hanging, timeoutMs: 20 }).listIssues({ label: "night-shift" }));

    expect(error.reason).toBe("timeout after 0.02 s");
  });

  it("does not send a write again when its answer was lost", async () => {
    api.after = () => {
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    };

    const error = await failure(client().createIssue({ title: "t", body: "b", labels: [] }));

    expect(error.reason).toBe("ECONNRESET");
    expect(api.requests).toHaveLength(1);
    expect(api.issues).toHaveLength(1);
  });

  it("fails on an answer that is not what GitHub documents", async () => {
    api.before = () => ({ status: 200, body: { items: [] } });

    expect((await failure(client().listIssues({ label: "night-shift" }))).reason).toBe("unexpected answer");
  });

  it("reports a 403 that is about permissions as a plain error", async () => {
    api.before = () => ({ status: 403, body: { message: "Resource not accessible by personal access token" } });

    const error = await failure(client().createIssue({ title: "t", body: "b", labels: [] }));

    expect(error).not.toBeInstanceOf(GitHubRateLimitError);
    expect(error.reason).toBe("HTTP 403");
  });
});

describe("githubIssues: rate limits", () => {
  it("reads the quota from the headers of each answer", async () => {
    const github = client();
    expect(github.rateLimit()).toBeUndefined();
    api.remaining = 4000;

    await github.listIssues({ label: "night-shift" });

    expect(github.rateLimit()).toEqual({ remaining: 3999, resetAt: START + 3_600_000 });
  });

  it("stops calling while the quota is at the floor, and starts again after the reset", async () => {
    const github = client();
    api.remaining = 51;
    await github.listIssues({ label: "night-shift" });
    expect(github.rateLimit()?.remaining).toBe(50);

    const error = await failure(github.createIssue({ title: "t", body: "b", labels: [] }));

    expect(error).toBeInstanceOf(GitHubRateLimitError);
    expect(error).toMatchObject({ route: "createIssue", reason: "rate limit: 50 requests left" });
    expect(error).toMatchObject({ resetAt: START + 3_600_000 });
    expect(api.requests).toHaveLength(1);

    clock = START + 3_600_000;
    api.remaining = 5000;
    await expect(github.createIssue({ title: "t", body: "b", labels: [] })).resolves.toMatchObject({ number: 1 });
  });

  it("takes the floor from the options", async () => {
    const github = client({ minRemaining: 0 });
    api.remaining = 2;
    await github.listIssues({ label: "night-shift" });

    await expect(github.listIssues({ label: "night-shift" })).resolves.toEqual([]);
    expect(await failure(github.listIssues({ label: "night-shift" }))).toBeInstanceOf(GitHubRateLimitError);
    expect(api.requests).toHaveLength(2);
  });

  it.each([429, 403])("waits out a short retry-after on HTTP %s and sends the request once more", async (status) => {
    let turnedDown = 0;
    api.before = () => {
      turnedDown += 1;
      return turnedDown === 1 ? { status, headers: { "retry-after": "7" }, body: { message: "secondary rate limit" } } : undefined;
    };

    await expect(client().createIssue({ title: "t", body: "b", labels: [] })).resolves.toMatchObject({ number: 1 });

    expect(sleeps).toContain(7000);
    expect(api.requests).toHaveLength(2);
    expect(api.issues).toHaveLength(1);
  });

  it("gives up when the second try is turned down too", async () => {
    api.before = () => ({ status: 429, headers: { "retry-after": "7" } });

    const error = await failure(client().createIssue({ title: "t", body: "b", labels: [] }));

    expect(error).toBeInstanceOf(GitHubRateLimitError);
    expect(error).toMatchObject({ reason: "rate limited (HTTP 429)", status: 429 });
    expect(error).toMatchObject({ resetAt: clock + 7000 });
    expect(api.requests).toHaveLength(2);
    expect(api.issues).toEqual([]);
  });

  it("does not wait out a long retry-after", async () => {
    api.before = () => ({ status: 429, headers: { "retry-after": "600" } });

    const error = await failure(client().listIssues({ label: "night-shift" }));

    expect(error).toBeInstanceOf(GitHubRateLimitError);
    expect(error).toMatchObject({ resetAt: START + 600_000 });
    expect(sleeps).toEqual([]);
    expect(api.requests).toHaveLength(1);
  });

  it("reads a 403 with no quota left as the rate limit and says when it resets", async () => {
    api.remaining = 1;
    api.before = () => ({ status: 403, body: { message: "API rate limit exceeded" } });

    const error = await failure(client({ minRemaining: 0 }).listIssues({ label: "night-shift" }));

    expect(error).toBeInstanceOf(GitHubRateLimitError);
    expect(error).toMatchObject({ resetAt: START + 3_600_000 });
  });

  it("leaves a second between two writes and none between reads", async () => {
    const github = client();
    api.seed({ title: "Site down", labels: ["night-shift"] });

    await github.listIssues({ label: "night-shift" });
    await github.listIssues({ label: "night-shift" });
    expect(sleeps).toEqual([]);

    await github.createComment(1, "one");
    await github.createComment(1, "two");
    clock += 400;
    await github.updateIssue(1, { body: "three" });

    expect(sleeps).toEqual([1000, 600]);
  });
});

describe("githubIssuesFromEnv", () => {
  it.each([[{}], [{ GITHUB_TOKEN: "" }], [{ GITHUB_TOKEN: "  " }]])("gives no client for %j", (env) => {
    expect(githubIssuesFromEnv(REPO, { env })).toBeUndefined();
  });

  it("builds the client with the token from GITHUB_TOKEN", async () => {
    const github = githubIssuesFromEnv(REPO, { env: { GITHUB_TOKEN: ` ${TOKEN}\n` }, fetch: api.fetch });

    expect(github?.repo).toBe(REPO);
    await github?.listIssues({ label: "night-shift" });
    expect(api.requests[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });
});

describe("githubIssues over the real fetch", () => {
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
        seen.push({
          method: request.method ?? "",
          url: request.url ?? "",
          authorization: request.headers.authorization ?? "",
          body,
        });
        response.writeHead(request.method === "POST" ? 201 : 200, {
          "content-type": "application/json",
          "x-ratelimit-remaining": "4321",
          "x-ratelimit-reset": "1797710400",
        });
        const issue = {
          number: 7,
          title: "Site down",
          body: "text",
          state: "open",
          labels: [{ name: "night-shift" }],
          comments: 0,
          html_url: `https://github.com/${REPO}/issues/7`,
          created_at: "2026-12-19T20:00:00Z",
        };
        response.end(JSON.stringify(request.method === "POST" ? issue : [issue]));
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

  it("talks JSON to the API with the global fetch", async () => {
    const baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
    const github = githubIssues({ repo: REPO, token: TOKEN, baseUrl, writeDelayMs: 0 });

    const listed = await github.listIssues({ label: "night-shift" });
    const created = await github.createIssue({ title: "Site down", body: "text", labels: ["night-shift"] });

    expect(listed).toHaveLength(1);
    expect(created).toMatchObject({ number: 7, labels: ["night-shift"] });
    expect(github.rateLimit()).toEqual({ remaining: 4321, resetAt: 1_797_710_400_000 });
    expect(seen).toEqual([
      {
        method: "GET",
        url: `/repos/${REPO}/issues?labels=night-shift&state=open&sort=created&direction=asc&per_page=100&page=1`,
        authorization: `Bearer ${TOKEN}`,
        body: "",
      },
      {
        method: "POST",
        url: `/repos/${REPO}/issues`,
        authorization: `Bearer ${TOKEN}`,
        body: JSON.stringify({ title: "Site down", body: "text", labels: ["night-shift"] }),
      },
    ]);
  });
});

describe("endpoint guard on src/tools/github.ts", () => {
  /** A verb or a method the Clerk has no business with, anywhere in a word. Strict enough to reject `Array.push`. */
  const forbiddenWord = /\w*(?:delete|merge|push|fork|transfer|dispatch|upload)\w*|\bput\b/gi;
  /** Any path into the code, the history, the releases, the automation or the settings of a repository. */
  const forbiddenPath =
    /\/(contents|git|pulls|merges?|branches|commits|releases|tags|actions|dispatches|hooks|keys|collaborators|deployments|statuses|pages|forks|transfer|import|secrets|environments|rulesets|teams|invitations)\b/gi;
  /** Every place a request leaves the process. */
  const fetchCall = /\b(?:doFetch|fetch)\(/g;
  /** Every route a call names. */
  const sendCall = /\bsend\(\s*"(\w+)"/g;
  const pathLiteral = /["'`](\/\w[^"'`\s]*)["'`]/g;

  it("has exactly the seven routes: list, create and update issues, read and add comments, and read and create a label", () => {
    expect(GITHUB_ROUTES).toEqual({
      listIssues: { method: "GET", path: "/repos/{owner}/{repo}/issues", write: false },
      createIssue: { method: "POST", path: "/repos/{owner}/{repo}/issues", write: true },
      updateIssue: { method: "PATCH", path: "/repos/{owner}/{repo}/issues/{number}", write: true },
      listComments: { method: "GET", path: "/repos/{owner}/{repo}/issues/{number}/comments", write: false },
      createComment: { method: "POST", path: "/repos/{owner}/{repo}/issues/{number}/comments", write: true },
      getLabel: { method: "GET", path: "/repos/{owner}/{repo}/labels/{name}", write: false },
      createLabel: { method: "POST", path: "/repos/{owner}/{repo}/labels", write: true },
    });
  });

  it("never mentions a method or a verb outside issues, comments and labels", () => {
    expect(source.match(forbiddenWord) ?? []).toEqual([]);
    expect(transportSource.match(forbiddenWord) ?? []).toEqual([]);
  });

  it("names no path into repo contents, pulls, branches, releases or settings", () => {
    expect(source.match(forbiddenPath) ?? []).toEqual([]);
    expect(transportSource.match(forbiddenPath) ?? []).toEqual([]);
  });

  it("spells out no path outside the route table", () => {
    const paths = [...source.matchAll(pathLiteral)].map((match) => match[1]);

    expect(paths.toSorted()).toEqual(Object.values(GITHUB_ROUTES).map((route) => route.path).toSorted());
    // The transport knows no path of its own: it only fills in the ones a route table gives it.
    expect([...transportSource.matchAll(pathLiteral)]).toEqual([]);
  });

  it("sends from one place only, and only by route name", () => {
    // The client has no fetch call of its own. The transport has one, and no method but the route's.
    expect(source.match(fetchCall)).toBeNull();
    expect(transportSource.match(fetchCall)).toEqual(["doFetch("]);
    expect(transportSource).not.toMatch(/method:\s*["'`]/);
    expect(source).toContain("githubTransport(GITHUB_ROUTES, ");

    const routes = [...source.matchAll(sendCall)].map((match) => match[1]);
    expect(routes.toSorted()).toEqual(Object.keys(GITHUB_ROUTES).toSorted());
    // `send(` appears once per route and nowhere else, so no call passes anything but a literal name.
    expect(source.match(/\bsend\(/g)).toHaveLength(routes.length);
  });

  it("makes only those requests, to the one repository, whatever is called", async () => {
    const github = client();
    api.seed({ title: "Site down", body: "old", labels: ["night-shift"] });

    await github.listIssues({ label: "night-shift", state: "all" });
    await github.createIssue({ title: "New", body: "text", labels: ["night-shift"] });
    await github.updateIssue(1, { body: "new", state: "closed", labels: ["night-shift"] });
    await github.createComment(1, "note");
    await github.listComments(1, { since: new Date(START) });
    await github.ensureLabel({ name: "night-shift", color: "1d76db", description: "there" });
    await github.ensureLabel({ name: "severity:warning", color: "fbca04", description: "missing" });

    const allowed = new Set(
      Object.values(GITHUB_ROUTES).map((route) => `${route.method} ${route.path.replace("{owner}/{repo}", "{repo}")}`),
    );
    expect(api.requests.map((request) => request.route).filter((route) => !allowed.has(route))).toEqual([]);
    expect(new Set(api.requests.map((request) => request.route))).toEqual(allowed);
    expect(api.requests.every((request) => request.path.startsWith(`/repos/${REPO}/`))).toBe(true);
    expect(api.requests.filter((request) => !["GET", "POST", "PATCH"].includes(request.method))).toEqual([]);
  });

  it("would catch each forbidden kind of call", () => {
    const forbidden = [
      'method: "DELETE"',
      'method: "PUT"',
      "octokit.pulls.merge(request)",
      "await pushCommit(tree)",
      "deleteIssueComment(id)",
      "createFork()",
      "transferIssue()",
      "createDispatchEvent()",
      "uploadReleaseAsset()",
    ];
    for (const line of forbidden) {
      expect(line.match(forbiddenWord), line).not.toBeNull();
    }

    const paths = [
      "/repos/{owner}/{repo}/contents/{path}",
      "/repos/{owner}/{repo}/git/refs",
      "/repos/{owner}/{repo}/pulls/{number}/merge",
      "/repos/{owner}/{repo}/merges",
      "/repos/{owner}/{repo}/branches/main/protection",
      "/repos/{owner}/{repo}/releases",
      "/repos/{owner}/{repo}/actions/workflows/ci.yml/dispatches",
      "/repos/{owner}/{repo}/hooks",
      "/repos/{owner}/{repo}/keys",
      "/repos/{owner}/{repo}/collaborators/{user}",
      "/repos/{owner}/{repo}/actions/secrets/NAME",
    ];
    for (const path of paths) {
      expect(path.match(forbiddenPath), path).not.toBeNull();
    }
    expect('await fetch("https://api.github.com/user")'.match(fetchCall)).not.toBeNull();
    expect('send(route, { param: "1" })'.match(sendCall)).toBeNull();
  });
});

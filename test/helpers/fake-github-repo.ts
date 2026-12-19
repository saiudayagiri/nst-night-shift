import type { GitHubFetch, GitHubRequest, GitHubResponse } from "../../src/tools/github-transport.ts";

/**
 * The readable side of a GitHub repository, in memory: pull requests with their reviews, workflow
 * runs with their jobs and the jobs' logs, and Dependabot alerts. The real read-only client runs
 * over its `fetch`, so a test covers the check, the client and the requests on the wire together.
 *
 * It answers the eight routes the reader may use, to GET only. Any other method or path gets a 404
 * and is listed in `unexpected`, which the tests assert is empty.
 *
 * Its answers carry more than the reader may use (a pull request's text, the people asked for a
 * review), the way GitHub's do, so a test can show that none of it reaches a Finding.
 */

export interface FakeAccount {
  login: string;
  type?: string;
}

export interface FakeReview {
  state: string;
  user: FakeAccount | null;
}

export interface FakePull {
  number: number;
  title: string;
  user: FakeAccount | null;
  draft: boolean;
  created_at: string;
  /** The description. The reader must not use it. */
  body: string;
  /** Logins of the people asked for a review. The reader must not use them. */
  requested_reviewers: string[];
  reviews: FakeReview[];
}

export interface FakeRun {
  id: number;
  name: string | null;
  workflow_id: number;
  head_branch: string;
  event: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  /** `owner/name` of the repository the commit is in. Default: the repository itself. */
  head_repository?: string;
  display_title?: string;
  head_sha?: string;
  updated_at?: string;
  /** The jobs of the run. Default: none. */
  jobs?: FakeJob[];
}

export interface FakeJob {
  id: number;
  name: string | null;
  conclusion: string | null;
  /** The job's log as plain text, the way GitHub serves it. Undefined: the log is gone (HTTP 410). */
  log?: string;
}

export interface FakeCommit {
  sha: string;
  message: string;
  /** ISO time. */
  date: string;
  parents: string[];
}
export interface FakeAlert {
  number: number;
  severity: string;
}

export interface RecordedRead {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  /** `GET /repos/{repo}/pulls/{number}/reviews`: the route with the repository and the ids taken out. */
  readonly route: string;
}

export interface FakeReadAnswer {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface FakeRepoApi {
  readonly repo: string;
  readonly fetch: GitHubFetch;
  readonly pulls: FakePull[];
  readonly runs: FakeRun[];
  readonly alerts: FakeAlert[];
  /** Commits by sha. The ref `main` is `tip`. The answers carry the author, which the reader must not use. */
  readonly commits: FakeCommit[];
  tip: string | undefined;
  /** File contents by `<ref>:<path>`, served base64-encoded as the contents route does. */
  readonly files: Map<string, string>;
  /** What the alerts route answers with. 403 plays a token that may not read them. */
  alertsStatus: number;
  /** What the job log route answers with. 403 plays a token that may not read logs. */
  logStatus: number;
  /** Every request, in order. */
  readonly requests: RecordedRead[];
  /** Requests that are not a GET to one of the eight routes. */
  readonly unexpected: string[];
  /** What the next answer's `x-ratelimit-remaining` counts down from. */
  remaining: number;
  /** Runs before a request is handled. Return an answer to send it in place of the real one, or throw to play a network failure. */
  before: ((request: RecordedRead) => FakeReadAnswer | undefined) | undefined;
  pull(pull: Partial<FakePull> & { number: number }): FakePull;
  run(run: Partial<FakeRun> & { id: number }): FakeRun;
}

export const PULLS = "GET /repos/{repo}/pulls";
export const REVIEWS = "GET /repos/{repo}/pulls/{number}/reviews";
export const RUNS = "GET /repos/{repo}/actions/runs";
export const RUN_JOBS = "GET /repos/{repo}/actions/runs/{number}/jobs";
export const JOB_LOG = "GET /repos/{repo}/actions/jobs/{number}/logs";
export const ALERTS = "GET /repos/{repo}/dependabot/alerts";
export const COMMIT = "GET /repos/{repo}/commits/{number}";
export const CONTENTS = "GET /repos/{repo}/contents/{path}";

const FIXED_NOW = Date.parse("2026-12-19T20:00:00.000Z");

/** The routes with an id in their path: what is before it, the id, what is after it. */
const NUMBERED_ROUTES = [
  /^(\/pulls\/)(\d+)(\/reviews)$/,
  /^(\/actions\/runs\/)(\d+)(\/jobs)$/,
  /^(\/actions\/jobs\/)(\d+)(\/logs)$/,
  /^(\/commits\/)([\w.-]+)()$/,
];

function answer(status: number, body: unknown, headers: Readonly<Record<string, string>>): GitHubResponse {
  const lower = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  return {
    status,
    headers: { get: (name) => lower.get(name.toLowerCase()) ?? null },
    // A body that is a string is plain text, as a job's log is: it does not parse as JSON.
    json: () =>
      body === undefined || typeof body === "string" ? Promise.reject(new SyntaxError("Unexpected end of JSON input")) : Promise.resolve(body),
    text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body ?? "")),
  };
}

function account(user: FakeAccount | null): unknown {
  return user === null ? null : { login: user.login, id: 1, type: user.type ?? "User", site_admin: false };
}

export function fakeRepoApi(options: { readonly repo?: string; readonly now?: () => number } = {}): FakeRepoApi {
  const repo = options.repo ?? "nst-sdc/Open-Source-Tracker-NST";
  const now = options.now ?? (() => FIXED_NOW);
  const prefix = `/repos/${repo}`;

  const api: FakeRepoApi = {
    repo,
    pulls: [],
    runs: [],
    alerts: [],
    commits: [],
    tip: undefined,
    files: new Map(),
    alertsStatus: 200,
    logStatus: 200,
    requests: [],
    unexpected: [],
    remaining: 5000,
    before: undefined,
    fetch: (url, init) => handle(url, init),
    pull(pull) {
      const added: FakePull = {
        title: `Pull request ${String(pull.number)}`,
        user: { login: "octocat" },
        draft: false,
        created_at: new Date(now()).toISOString(),
        body: "",
        requested_reviewers: [],
        reviews: [],
        ...pull,
      };
      api.pulls.push(added);
      return added;
    },
    run(run) {
      const added: FakeRun = {
        name: "CI",
        workflow_id: 1,
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "success",
        created_at: new Date(now()).toISOString(),
        ...run,
      };
      api.runs.push(added);
      return added;
    },
  };

  function pullJson(pull: FakePull): unknown {
    return {
      number: pull.number,
      title: pull.title,
      state: "open",
      draft: pull.draft,
      created_at: pull.created_at,
      body: pull.body,
      user: account(pull.user),
      requested_reviewers: pull.requested_reviewers.map((login) => account({ login })),
      html_url: `https://github.com/${repo}/pull/${String(pull.number)}`,
    };
  }

  function runJson(run: FakeRun): unknown {
    return {
      id: run.id,
      name: run.name,
      workflow_id: run.workflow_id,
      head_branch: run.head_branch,
      event: run.event,
      status: run.status,
      conclusion: run.conclusion,
      created_at: run.created_at,
      html_url: `https://github.com/${repo}/actions/runs/${String(run.id)}`,
      head_repository: { full_name: run.head_repository ?? repo },
      display_title: run.display_title,
      head_sha: run.head_sha,
      updated_at: run.updated_at,
      actor: account({ login: "somebody-who-ran-it" }),
    };
  }

  function route(method: string, path: string): { name: string; id: string } {
    const rest = path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
    if (rest?.startsWith("/contents/") === true) {
      return { name: `${method} /repos/{repo}/contents/{path}`, id: decodeURIComponent(rest.slice("/contents/".length)) };
    }
    for (const pattern of NUMBERED_ROUTES) {
      const match = rest === undefined ? null : pattern.exec(rest);
      if (match !== null) {
        return { name: `${method} /repos/{repo}${match[1] ?? ""}{number}${match[3] ?? ""}`, id: match[2] ?? "" };
      }
    }
    return { name: `${method} ${rest === undefined ? path : `/repos/{repo}${rest}`}`, id: "" };
  }

  function page<T>(items: readonly T[], query: Readonly<Record<string, string>>): T[] {
    const perPage = Number(query.per_page ?? "30");
    const number = Number(query.page ?? "1");
    return items.slice((number - 1) * perPage, number * perPage);
  }

  function respond(request: RecordedRead, id: string): FakeReadAnswer {
    switch (request.route) {
      case PULLS: {
        const oldestFirst = api.pulls.toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
        return { status: 200, body: page(oldestFirst, request.query).map(pullJson) };
      }
      case REVIEWS: {
        const pull = api.pulls.find((candidate) => String(candidate.number) === id);
        return pull === undefined
          ? { status: 404, body: { message: "Not Found" } }
          : { status: 200, body: pull.reviews.map((review) => ({ id: 1, state: review.state, user: account(review.user) })) };
      }
      case RUNS: {
        const matching = api.runs
          .filter((run) => request.query.branch === undefined || run.head_branch === request.query.branch)
          .filter((run) => request.query.status === undefined || run.status === request.query.status)
          .toSorted((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
        return { status: 200, body: { total_count: matching.length, workflow_runs: page(matching, request.query).map(runJson) } };
      }
      case RUN_JOBS: {
        const run = api.runs.find((candidate) => String(candidate.id) === id);
        const jobs = (run?.jobs ?? []).map((job) => ({ id: job.id, run_id: run?.id, name: job.name, status: "completed", conclusion: job.conclusion, steps: [] }));
        return run === undefined ? { status: 404, body: { message: "Not Found" } } : { status: 200, body: { total_count: jobs.length, jobs } };
      }
      case JOB_LOG: {
        const job = api.runs.flatMap((run) => run.jobs ?? []).find((candidate) => String(candidate.id) === id);
        if (api.logStatus !== 200) {
          return { status: api.logStatus, body: { message: "Must have admin rights to Repository." } };
        }
        if (job === undefined) {
          return { status: 404, body: { message: "Not Found" } };
        }
        return job.log === undefined ? { status: 410, body: { message: "Gone" } } : { status: 200, body: job.log };
      }
      case ALERTS:
        return api.alertsStatus === 200
          ? {
              status: 200,
              body: page(api.alerts, request.query).map((alert) => ({
                number: alert.number,
                state: "open",
                dependency: { package: { ecosystem: "npm", name: "some-package" } },
                security_advisory: { ghsa_id: "GHSA-xxxx-xxxx-xxxx", severity: alert.severity },
              })),
            }
          : { status: api.alertsStatus, body: { message: "Resource not accessible by personal access token" } };
      case COMMIT: {
        const commit = api.commits.find((candidate) => candidate.sha === (id === "main" ? api.tip : id));
        return commit === undefined
          ? { status: 404, body: { message: "Not Found" } }
          : {
              status: 200,
              body: {
                sha: commit.sha,
                commit: { message: commit.message, committer: { name: "Someone", email: "someone@example.org", date: commit.date }, author: { name: "Someone", email: "someone@example.org" } },
                author: account({ login: "somebody-who-wrote-it" }),
                parents: commit.parents.map((sha) => ({ sha })),
              },
            };
      }
      case CONTENTS: {
        const text = api.files.get(`${request.query.ref ?? ""}:${id}`);
        return text === undefined
          ? { status: 404, body: { message: "Not Found" } }
          : { status: 200, body: { type: "file", encoding: "base64", name: id.split("/").at(-1), path: id, content: Buffer.from(text).toString("base64").replace(/(.{60})/g, "$1\n") } };
      }
      default:
        api.unexpected.push(request.route);
        return { status: 404, body: { message: "Not Found" } };
    }
  }

  function handle(url: string, init: GitHubRequest): Promise<GitHubResponse> {
    const parsed = new URL(url);
    const { name, id } = route(init.method, parsed.pathname);
    const request: RecordedRead = {
      method: init.method,
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams),
      headers: init.headers,
      route: name,
    };
    api.requests.push(request);
    if (init.method !== "GET" || init.body !== undefined) {
      api.unexpected.push(`${name} is not a plain GET`);
    }
    if (parsed.origin !== "https://api.github.com") {
      api.unexpected.push(`${name} sent to ${parsed.origin}`);
    }
    try {
      const result = api.before?.(request) ?? respond(request, id);
      api.remaining = Math.max(0, api.remaining - 1);
      return Promise.resolve(
        answer(result.status, result.body, {
          "x-ratelimit-remaining": String(api.remaining),
          "x-ratelimit-reset": String(Math.floor(now() / 1000) + 3600),
          ...result.headers,
        }),
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  return api;
}

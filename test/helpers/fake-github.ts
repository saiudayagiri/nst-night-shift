import type { GitHubFetch, GitHubRequest, GitHubResponse } from "../../src/tools/github.ts";

/**
 * A GitHub that lives in memory and speaks REST. The real client runs over its `fetch`, so a
 * test covers the Clerk, the client and the requests on the wire together.
 *
 * It answers the seven routes the client may use, for one repository. Anything else gets a 404
 * and is listed in `unexpected`, which the tests assert is empty.
 */

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  /** The bodies of the comments, oldest first. */
  comments: string[];
  created_at: string;
  pull_request: boolean;
}

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  /** The parsed JSON body, or undefined when there was none. */
  readonly body: unknown;
  /** `POST /repos/{repo}/issues`: the route with the repository and the ids taken out. */
  readonly route: string;
}

export interface FakeAnswer {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface FakeGitHubOptions {
  /** Default: `saiudayagiri/nst-night-shift`. */
  readonly repo?: string;
  /** Epoch milliseconds, for `created_at` and the rate-limit window. Default: a fixed time. */
  readonly now?: () => number;
}

export interface FakeGitHub {
  readonly repo: string;
  readonly fetch: GitHubFetch;
  readonly issues: FakeIssue[];
  readonly labels: Set<string>;
  /** Every request, in order. */
  readonly requests: RecordedRequest[];
  /** Requests outside the seven routes, and fields an update may not carry. */
  readonly unexpected: string[];
  /** What the next answer's `x-ratelimit-remaining` counts down from. */
  remaining: number;
  /**
   * Runs before a request is handled. Return an answer to send it in place of the real one (the
   * request then changes nothing), or throw to play a network failure.
   */
  before: ((request: RecordedRequest) => FakeAnswer | undefined) | undefined;
  /** Runs after a request was handled and applied. Throw here to play an answer that got lost. */
  after: ((request: RecordedRequest) => void) | undefined;
  /** Adds an issue as if someone had opened it. */
  seed(issue: Partial<FakeIssue> & { title: string }): FakeIssue;
  /** The requests that are not GET. */
  writes(): RecordedRequest[];
  open(): FakeIssue[];
}

const FIXED_NOW = Date.parse("2026-12-19T20:00:00.000Z");

function answer(status: number, body: unknown, headers: Readonly<Record<string, string>>): GitHubResponse {
  const lower = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  return {
    status,
    headers: { get: (name) => lower.get(name.toLowerCase()) ?? null },
    json: () => (body === undefined ? Promise.reject(new SyntaxError("Unexpected end of JSON input")) : Promise.resolve(body)),
  };
}

export function fakeGitHub(options: FakeGitHubOptions = {}): FakeGitHub {
  const repo = options.repo ?? "saiudayagiri/nst-night-shift";
  const now = options.now ?? (() => FIXED_NOW);
  const prefix = `/repos/${repo}`;

  const api: FakeGitHub = {
    repo,
    issues: [],
    labels: new Set<string>(),
    requests: [],
    unexpected: [],
    remaining: 5000,
    before: undefined,
    after: undefined,
    fetch: (url, init) => handle(url, init),
    seed(issue) {
      const seeded: FakeIssue = {
        number: api.issues.length + 1,
        body: "",
        state: "open",
        labels: [],
        comments: [],
        created_at: new Date(now()).toISOString(),
        pull_request: false,
        ...issue,
      };
      for (const label of seeded.labels) {
        api.labels.add(label);
      }
      api.issues.push(seeded);
      return seeded;
    },
    writes: () => api.requests.filter((request) => request.method !== "GET"),
    open: () => api.issues.filter((issue) => issue.state === "open" && !issue.pull_request),
  };

  function json(issue: FakeIssue): unknown {
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body === "" ? null : issue.body,
      state: issue.state,
      labels: issue.labels.map((name) => ({ id: 1, name, color: "ededed" })),
      comments: issue.comments.length,
      html_url: `https://github.com/${repo}/${issue.pull_request ? "pull" : "issues"}/${String(issue.number)}`,
      created_at: issue.created_at,
      user: { login: "night-shift-bot" },
      ...(issue.pull_request ? { pull_request: { url: "https://api.github.com/pulls/1" } } : {}),
    };
  }

  /** The `position`-th comment of an issue, counted from 1. */
  function commentJson(issueNumber: number, position: number): { id: number; html_url: string } {
    const commentId = issueNumber * 1000 + position;
    return { id: commentId, html_url: `https://github.com/${repo}/issues/${String(issueNumber)}#issuecomment-${String(commentId)}` };
  }

  function unknownLabels(labels: unknown): boolean {
    return !Array.isArray(labels) || labels.some((label) => typeof label !== "string" || !api.labels.has(label));
  }

  function route(method: string, path: string): { name: string; id: string } {
    const rest = path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
    const issue = rest === undefined ? null : /^\/issues\/(\d+)(\/comments)?$/.exec(rest);
    const label = rest === undefined ? null : /^\/labels\/([^/]+)$/.exec(rest);
    if (issue !== null) {
      return { name: `${method} /repos/{repo}/issues/{number}${issue[2] ?? ""}`, id: issue[1] ?? "" };
    }
    if (label !== null) {
      return { name: `${method} /repos/{repo}/labels/{name}`, id: decodeURIComponent(label[1] ?? "") };
    }
    return { name: `${method} ${rest === undefined ? path : `/repos/{repo}${rest}`}`, id: "" };
  }

  function respond(request: RecordedRequest, id: string): FakeAnswer {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const issue = api.issues.find((candidate) => String(candidate.number) === id);
    switch (request.route) {
      case "GET /repos/{repo}/issues": {
        const perPage = Number(request.query.per_page ?? "30");
        const page = Number(request.query.page ?? "1");
        const state = request.query.state ?? "open";
        const labels = (request.query.labels ?? "").split(",").filter((label) => label !== "");
        const matching = api.issues
          .filter((candidate) => state === "all" || candidate.state === state)
          .filter((candidate) => labels.every((label) => candidate.labels.includes(label)))
          .sort((a, b) => a.number - b.number);
        return { status: 200, body: matching.slice((page - 1) * perPage, page * perPage).map(json) };
      }
      case "POST /repos/{repo}/issues": {
        if (typeof body.title !== "string" || unknownLabels(body.labels ?? [])) {
          return { status: 422, body: { message: "Validation Failed" } };
        }
        const created = api.seed({
          title: body.title,
          body: typeof body.body === "string" ? body.body : "",
          labels: [...((body.labels ?? []) as string[])],
        });
        return { status: 201, body: json(created) };
      }
      case "PATCH /repos/{repo}/issues/{number}": {
        if (issue === undefined) {
          return { status: 404, body: { message: "Not Found" } };
        }
        const extra = Object.keys(body).filter((key) => !["body", "state", "labels"].includes(key));
        if (extra.length > 0) {
          api.unexpected.push(`${request.route} carries ${extra.join(", ")}`);
        }
        if (body.labels !== undefined && unknownLabels(body.labels)) {
          return { status: 422, body: { message: "Validation Failed" } };
        }
        if (typeof body.body === "string") {
          issue.body = body.body;
        }
        if (body.state === "open" || body.state === "closed") {
          issue.state = body.state;
        }
        if (Array.isArray(body.labels)) {
          issue.labels = [...(body.labels as string[])];
        }
        return { status: 200, body: json(issue) };
      }
      case "GET /repos/{repo}/issues/{number}/comments": {
        if (issue === undefined) {
          return { status: 404, body: { message: "Not Found" } };
        }
        // The comments here carry no time, so `since` leaves none out.
        const perPage = Number(request.query.per_page ?? "30");
        const page = Number(request.query.page ?? "1");
        const listed = issue.comments.map((text, index) => ({ ...commentJson(issue.number, index + 1), body: text }));
        return { status: 200, body: listed.slice((page - 1) * perPage, page * perPage) };
      }
      case "POST /repos/{repo}/issues/{number}/comments": {
        if (issue === undefined || typeof body.body !== "string") {
          return { status: 404, body: { message: "Not Found" } };
        }
        issue.comments.push(body.body);
        return { status: 201, body: commentJson(issue.number, issue.comments.length) };
      }
      case "GET /repos/{repo}/labels/{name}":
        return api.labels.has(id)
          ? { status: 200, body: { name: id, color: "ededed" } }
          : { status: 404, body: { message: "Not Found" } };
      case "POST /repos/{repo}/labels": {
        if (typeof body.name !== "string" || api.labels.has(body.name)) {
          return { status: 422, body: { message: "Validation Failed" } };
        }
        api.labels.add(body.name);
        return { status: 201, body: { name: body.name, color: body.color } };
      }
      default:
        api.unexpected.push(request.route);
        return { status: 404, body: { message: "Not Found" } };
    }
  }

  function handle(url: string, init: GitHubRequest): Promise<GitHubResponse> {
    const parsed = new URL(url);
    const { name, id } = route(init.method, parsed.pathname);
    const request: RecordedRequest = {
      method: init.method,
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams),
      headers: init.headers,
      body: init.body === undefined ? undefined : (JSON.parse(init.body) as unknown),
      route: name,
    };
    api.requests.push(request);
    if (parsed.origin !== "https://api.github.com") {
      api.unexpected.push(`${name} sent to ${parsed.origin}`);
    }
    try {
      const result = api.before?.(request) ?? respond(request, id);
      api.after?.(request);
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

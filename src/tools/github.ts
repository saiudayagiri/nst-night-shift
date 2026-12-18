import { z } from "zod";

/**
 * GitHub issues over REST, for the Clerk. One repository, issues and comments and labels only.
 *
 * Every request leaves through `send`, which takes a route name from `GITHUB_ROUTES` and nothing
 * else: there is no way to hand it a method or a path. The guard in `test/tools/github.test.ts`
 * reads this file and fails when a route is added or a request is made any other way.
 *
 * The client also looks after the rate limit. It reads `x-ratelimit-remaining` from every answer,
 * stops calling while the quota is under a floor, waits out a short `retry-after`, and leaves at
 * least a second between two writes.
 */

export const GITHUB_API = "https://api.github.com";

/** The whole surface: four issue calls, and two label calls that together are "ensure label". */
export const GITHUB_ROUTES = {
  listIssues: { method: "GET", path: "/repos/{owner}/{repo}/issues", write: false },
  createIssue: { method: "POST", path: "/repos/{owner}/{repo}/issues", write: true },
  updateIssue: { method: "PATCH", path: "/repos/{owner}/{repo}/issues/{number}", write: true },
  createComment: { method: "POST", path: "/repos/{owner}/{repo}/issues/{number}/comments", write: true },
  getLabel: { method: "GET", path: "/repos/{owner}/{repo}/labels/{name}", write: false },
  createLabel: { method: "POST", path: "/repos/{owner}/{repo}/labels", write: true },
} as const;

export type GitHubRoute = keyof typeof GITHUB_ROUTES;

const API_VERSION = "2022-11-28";
const USER_AGENT = "nst-night-shift (clerk)";
const REPO = /^[\w.-]+\/[\w.-]+$/;
const PER_PAGE = 100;

// --- what the Clerk sees ---

export interface Issue {
  readonly number: number;
  readonly title: string;
  /** Empty when the issue has no body. */
  readonly body: string;
  readonly state: "open" | "closed";
  /** Label names. */
  readonly labels: readonly string[];
  /** How many comments the issue has. */
  readonly comments: number;
  /** The page a person opens. */
  readonly url: string;
  readonly createdAt: string;
}

export interface IssueQuery {
  /** Only issues that carry this label. */
  readonly label: string;
  /** Default: `open`. */
  readonly state?: "open" | "closed" | "all";
}

export interface NewIssue {
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
}

/** What an update may change. Nothing else is sent, whatever the caller passes. */
export interface IssuePatch {
  readonly body?: string;
  readonly state?: "open" | "closed";
  /** The full list: GitHub replaces the issue's labels with it. */
  readonly labels?: readonly string[];
}

export interface LabelSpec {
  readonly name: string;
  /** Six hex digits, no `#`. */
  readonly color: string;
  readonly description: string;
}

export interface CommentRef {
  readonly id: number;
  readonly url: string;
}

export interface RateLimit {
  /** Requests left in the current window, from `x-ratelimit-remaining`. */
  readonly remaining: number;
  /** When the window ends, in epoch milliseconds, from `x-ratelimit-reset`. */
  readonly resetAt: number;
}

/** The only GitHub calls Night Shift makes to write. Tests run the real client over a fake `fetch`. */
export interface GitHubIssues {
  /** `owner/name`. */
  readonly repo: string;
  /** Every matching issue, all pages. Pull requests are left out. */
  listIssues(query: IssueQuery): Promise<Issue[]>;
  createIssue(issue: NewIssue): Promise<Issue>;
  updateIssue(number: number, patch: IssuePatch): Promise<Issue>;
  createComment(number: number, body: string): Promise<CommentRef>;
  /** Creates the label when the repository does not have it. `created` says whether it wrote. */
  ensureLabel(label: LabelSpec): Promise<{ created: boolean }>;
  /** The quota as of the last answer. Undefined before the first one. */
  rateLimit(): RateLimit | undefined;
}

// --- errors ---

/**
 * A call that failed. `reason` is short and safe to publish (`HTTP 422`, `ECONNREFUSED`,
 * `timeout after 15 s`). It never carries the request, its headers or the raw error text.
 */
export class GitHubError extends Error {
  readonly route: GitHubRoute;
  readonly reason: string;
  /** The HTTP status, when GitHub answered. */
  readonly status: number | undefined;

  constructor(route: GitHubRoute, reason: string, status?: number) {
    super(`github ${route}: ${reason}`);
    this.name = "GitHubError";
    this.route = route;
    this.reason = reason;
    this.status = status;
  }
}

/** The quota is used up, or GitHub asked for a pause longer than the client waits. Try again after `resetAt`. */
export class GitHubRateLimitError extends GitHubError {
  /** Epoch milliseconds. Undefined when GitHub did not say. */
  readonly resetAt: number | undefined;

  constructor(route: GitHubRoute, reason: string, resetAt: number | undefined, status?: number) {
    super(route, reason, status);
    this.name = "GitHubRateLimitError";
    this.resetAt = resetAt;
  }
}

// --- what is injected ---

export interface GitHubRequest {
  readonly method: "GET" | "POST" | "PATCH";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
}

/** The part of a fetch `Response` the client reads. */
export interface GitHubResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

/** The global `fetch` fits. Tests pass a fake. */
export type GitHubFetch = (url: string, init: GitHubRequest) => Promise<GitHubResponse>;

export interface GitHubClientOptions {
  /** `owner/name`. Every request goes to this repository. */
  readonly repo: string;
  readonly token: string;
  /** Default: the global `fetch`. */
  readonly fetch?: GitHubFetch;
  /** Default: `https://api.github.com`. The token is sent here and nowhere else. */
  readonly baseUrl?: string;
  /** Default: a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Epoch milliseconds. Default: `Date.now`. */
  readonly now?: () => number;
  /** Default: 15 s for one request. */
  readonly timeoutMs?: number;
  /** While the quota is at or under this, no request is sent until the window resets. Default: 50. */
  readonly minRemaining?: number;
  /** The gap kept between two writes. Default: 1 s, which is what GitHub asks of integrations. */
  readonly writeDelayMs?: number;
  /** A `retry-after` up to this long is waited out, once. A longer one is an error. Default: 60 s. */
  readonly maxRetryAfterMs?: number;
  /** A list longer than this many pages of 100 is an error, never a short answer. Default: 10. */
  readonly maxPages?: number;
}

// --- answers ---

const issueSchema = z.object({
  number: z.int().positive(),
  title: z.string(),
  body: z.string().nullish(),
  state: z.enum(["open", "closed"]),
  labels: z.array(z.union([z.string(), z.object({ name: z.string().nullish() })])).default([]),
  comments: z.int().nonnegative().default(0),
  html_url: z.string(),
  created_at: z.string(),
  /** Present when the "issue" is a pull request. */
  pull_request: z.unknown().optional(),
});

const commentSchema = z.object({ id: z.int(), html_url: z.string() });

type RawIssue = z.infer<typeof issueSchema>;

function toIssue(raw: RawIssue): Issue {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body ?? "",
    state: raw.state,
    labels: raw.labels.flatMap((label) => {
      const name = typeof label === "string" ? label : label.name;
      return typeof name === "string" && name !== "" ? [name] : [];
    }),
    comments: raw.comments,
    url: raw.html_url,
    createdAt: raw.created_at,
  };
}

// --- small helpers ---

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** A system error code when there is one (`ECONNREFUSED`, also when wrapped as a `cause`), else the error's name. */
function errorCode(error: unknown): string {
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code !== "") {
      return code;
    }
    current = current.cause;
  }
  return error instanceof Error ? error.name : "error";
}

function headerNumber(headers: GitHubResponse["headers"], name: string): number | undefined {
  const text = headers.get(name);
  if (text === null || text.trim() === "") {
    return undefined;
  }
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

interface Answer {
  readonly status: number;
  readonly data: unknown;
}

interface Call {
  /** Fills `{number}` or `{name}` in the route's path. */
  readonly param?: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
  /** Statuses that are an answer and not an error. Default: any 2xx. */
  readonly accept?: readonly number[];
}

// --- the client ---

/** The REST client. Tests pass `fetch`; everything else has a default. */
export function githubIssues(options: GitHubClientOptions): GitHubIssues {
  const { repo, token } = options;
  if (!REPO.test(repo)) {
    throw new TypeError(`github: expected owner/name, got ${JSON.stringify(repo)}`);
  }
  if (token === "") {
    throw new TypeError("github: the token is empty");
  }
  const [owner = "", name = ""] = repo.split("/");
  const baseUrl = (options.baseUrl ?? GITHUB_API).replace(/\/+$/, "");
  const doFetch: GitHubFetch = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? realSleep;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const minRemaining = options.minRemaining ?? 50;
  const writeDelayMs = options.writeDelayMs ?? 1000;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? 60_000;
  const maxPages = options.maxPages ?? 10;

  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": USER_AGENT,
    "x-github-api-version": API_VERSION,
  };

  let limit: RateLimit | undefined;
  let lastWriteAt: number | undefined;

  function urlOf(route: GitHubRoute, call: Call): string {
    const path = GITHUB_ROUTES[route].path
      .replace("{owner}", encodeURIComponent(owner))
      .replace("{repo}", encodeURIComponent(name))
      .replace(/\{(?:number|name)\}/, encodeURIComponent(call.param ?? ""));
    const query = new URLSearchParams(call.query).toString();
    return `${baseUrl}${path}${query === "" ? "" : `?${query}`}`;
  }

  function noteLimit(response: GitHubResponse): void {
    const remaining = headerNumber(response.headers, "x-ratelimit-remaining");
    const reset = headerNumber(response.headers, "x-ratelimit-reset");
    if (remaining !== undefined && reset !== undefined) {
      limit = { remaining, resetAt: reset * 1000 };
    }
  }

  /** One HTTP request. A failure to get an answer is a `GitHubError` with a code, never the raw text. */
  async function request(route: GitHubRoute, call: Call): Promise<{ response: GitHubResponse; data: unknown }> {
    const { method, write } = GITHUB_ROUTES[route];
    if (write) {
      const wait = lastWriteAt === undefined ? 0 : lastWriteAt + writeDelayMs - now();
      if (wait > 0) {
        await sleep(wait);
      }
      lastWriteAt = now();
    }
    const body = call.body === undefined ? {} : { body: JSON.stringify(call.body) };
    const contentType = call.body === undefined ? {} : { "content-type": "application/json" };
    let response: GitHubResponse;
    try {
      response = await doFetch(urlOf(route, call), {
        method,
        headers: { ...headers, ...contentType },
        ...body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const code = errorCode(error);
      const timedOut = code === "TimeoutError" || code === "AbortError";
      throw new GitHubError(route, timedOut ? `timeout after ${String(timeoutMs / 1000)} s` : code);
    }
    noteLimit(response);
    let data: unknown;
    try {
      data = response.status === 204 ? undefined : await response.json();
    } catch {
      // An error page that is not JSON still has a status, and that is what gets reported.
      data = undefined;
    }
    return { response, data };
  }

  /**
   * The one way out. Refuses to call while the quota is under the floor, and waits out one short
   * `retry-after`. GitHub turned that request down without acting on it, so sending it again is safe.
   * Nothing else is sent twice: a write whose answer was lost may have happened.
   */
  async function send(route: GitHubRoute, call: Call = {}): Promise<Answer> {
    for (let attempt = 0; ; attempt += 1) {
      if (limit !== undefined && limit.remaining <= minRemaining && now() < limit.resetAt) {
        throw new GitHubRateLimitError(route, `rate limit: ${String(limit.remaining)} requests left`, limit.resetAt);
      }
      const { response, data } = await request(route, call);
      const { status } = response;
      const retryAfter = headerNumber(response.headers, "retry-after");
      const limited =
        status === 429 || (status === 403 && (retryAfter !== undefined || (limit?.remaining ?? 1) === 0));
      if (limited) {
        const waitMs = retryAfter === undefined ? undefined : retryAfter * 1000;
        if (attempt === 0 && waitMs !== undefined && waitMs <= maxRetryAfterMs) {
          await sleep(waitMs);
          continue;
        }
        const resetAt = waitMs === undefined ? limit?.resetAt : now() + waitMs;
        throw new GitHubRateLimitError(route, `rate limited (HTTP ${String(status)})`, resetAt, status);
      }
      const accepted = call.accept === undefined ? status >= 200 && status < 300 : call.accept.includes(status);
      if (!accepted) {
        throw new GitHubError(route, `HTTP ${String(status)}`, status);
      }
      return { status, data };
    }
  }

  function parse<T>(route: GitHubRoute, schema: z.ZodType<T>, data: unknown): T {
    const result = schema.safeParse(data);
    if (!result.success) {
      throw new GitHubError(route, "unexpected answer");
    }
    return result.data;
  }

  function issueParam(route: GitHubRoute, number: number): string {
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new GitHubError(route, "invalid issue number");
    }
    return String(number);
  }

  return {
    repo,

    async listIssues(query) {
      let issues: Issue[] = [];
      for (let page = 1; ; page += 1) {
        if (page > maxPages) {
          // A short list would make the Clerk open an issue that already exists further down.
          throw new GitHubError("listIssues", `more than ${String(maxPages * PER_PAGE)} issues`);
        }
        const { data } = await send("listIssues", {
          query: {
            labels: query.label,
            state: query.state ?? "open",
            // Oldest first, so an issue opened while the pages are read lands at the end.
            sort: "created",
            direction: "asc",
            per_page: String(PER_PAGE),
            page: String(page),
          },
        });
        const raw = parse("listIssues", z.array(issueSchema), data);
        issues = [...issues, ...raw.filter((issue) => issue.pull_request === undefined).map(toIssue)];
        if (raw.length < PER_PAGE) {
          return issues;
        }
      }
    },

    async createIssue(issue) {
      const { data } = await send("createIssue", {
        body: { title: issue.title, body: issue.body, labels: [...issue.labels] },
      });
      return toIssue(parse("createIssue", issueSchema, data));
    },

    async updateIssue(number, patch) {
      // Field by field: a caller cannot slip a title, an assignee or anything else through.
      const body: Record<string, unknown> = {};
      if (patch.body !== undefined) {
        body.body = patch.body;
      }
      if (patch.state !== undefined) {
        body.state = patch.state;
      }
      if (patch.labels !== undefined) {
        body.labels = [...patch.labels];
      }
      const { data } = await send("updateIssue", { param: issueParam("updateIssue", number), body });
      return toIssue(parse("updateIssue", issueSchema, data));
    },

    async createComment(number, body) {
      const { data } = await send("createComment", { param: issueParam("createComment", number), body: { body } });
      const comment = parse("createComment", commentSchema, data);
      return { id: comment.id, url: comment.html_url };
    },

    async ensureLabel(label) {
      const found = await send("getLabel", { param: label.name, accept: [200, 404] });
      if (found.status === 200) {
        return { created: false };
      }
      // 422: the label appeared between the two calls. It exists, which is all that was asked.
      const made = await send("createLabel", {
        body: { name: label.name, color: label.color, description: label.description },
        accept: [201, 422],
      });
      return { created: made.status === 201 };
    },

    rateLimit: () => limit,
  };
}

/**
 * The client for `repo` with the token from `GITHUB_TOKEN`, or undefined when that is unset or
 * empty. Without a client the Clerk runs dry: it logs what it would do and sends nothing.
 */
export function githubIssuesFromEnv(
  repo: string,
  options: Omit<GitHubClientOptions, "repo" | "token"> & { readonly env?: Readonly<Record<string, string | undefined>> } = {},
): GitHubIssues | undefined {
  const { env = process.env, ...rest } = options;
  const token = env.GITHUB_TOKEN?.trim();
  return token === undefined || token === "" ? undefined : githubIssues({ ...rest, repo, token });
}

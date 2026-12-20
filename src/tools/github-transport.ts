import type { z } from "zod";

/**
 * How Night Shift talks to the GitHub REST API, shared by its two clients: the one that writes
 * issues (`github.ts`) and the one that only reads the tracker repo (`github-read.ts`).
 *
 * A client hands over its route table and gets back `send`, which takes a route name and nothing
 * else: there is no way to give it a method or a path. Each client keeps its own table and its own
 * guard test, so sharing this file gives neither of them a route of the other.
 *
 * The rate limit is looked after here. Every answer's `x-ratelimit-remaining` is read, no request
 * is sent while the quota is under a floor, a short `retry-after` is waited out once, and at least
 * a second is left between two writes.
 */

export const GITHUB_API = "https://api.github.com";

const API_VERSION = "2022-11-28";
const REPO = /^[\w.-]+\/[\w.-]+$/;

/** An HTTP verb. Each client's route table, and its guard test, say which ones that client uses. */
export type GitHubMethod = Uppercase<string>;

/** One endpoint a client may call. `write` routes are spaced out by `writeDelayMs`. */
export interface GitHubRouteSpec {
  readonly method: GitHubMethod;
  /** With `{owner}` and `{repo}`, and at most one of `{number}`, `{name}` and `{path}`. A `{path}` keeps its slashes. */
  readonly path: string;
  readonly write: boolean;
}

export interface RateLimit {
  /** Requests left in the current window, from `x-ratelimit-remaining`. */
  readonly remaining: number;
  /** When the window ends, in epoch milliseconds, from `x-ratelimit-reset`. */
  readonly resetAt: number;
}

// --- errors ---

/**
 * A call that failed. `reason` is short and safe to publish (`HTTP 422`, `ECONNREFUSED`,
 * `timeout after 15 s`). It never carries the request, its headers or the raw error text.
 */
export class GitHubError extends Error {
  /** The name of the route in the client's table. */
  readonly route: string;
  readonly reason: string;
  /** The HTTP status, when GitHub answered. */
  readonly status: number | undefined;

  constructor(route: string, reason: string, status?: number) {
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

  constructor(route: string, reason: string, resetAt: number | undefined, status?: number) {
    super(route, reason, status);
    this.name = "GitHubRateLimitError";
    this.resetAt = resetAt;
  }
}

// --- what is injected ---

export interface GitHubRequest {
  readonly method: GitHubMethod;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
}

/** The part of a fetch `Response` the transport reads. */
export interface GitHubResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  /** The body as text. Only a call that asks for `text` reads it. */
  text?(): Promise<string>;
}

/** The global `fetch` fits. Tests pass a fake. */
export type GitHubFetch = (url: string, init: GitHubRequest) => Promise<GitHubResponse>;

export interface GitHubTransportOptions {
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
}

export interface GitHubAnswer {
  readonly status: number;
  readonly data: unknown;
}

export interface GitHubCall {
  /** Fills `{number}`, `{name}` or `{path}` in the route's path. */
  readonly param?: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
  /** Statuses that are an answer and not an error. Default: any 2xx. */
  readonly accept?: readonly number[];
  /** The answer is plain text, not JSON (a job's log): `data` is then a string. Default: false. */
  readonly text?: boolean;
}

export interface GitHubTransport<Route extends string> {
  /** `owner/name`. */
  readonly repo: string;
  /**
   * The one way out. Refuses to call while the quota is under the floor, and waits out one short
   * `retry-after`. GitHub turned that request down without acting on it, so sending it again is safe.
   * Nothing else is sent twice: a write whose answer was lost may have happened.
   */
  readonly send: (route: Route, call?: GitHubCall) => Promise<GitHubAnswer>;
  /** The quota as of the last answer. Undefined before the first one. */
  readonly rateLimit: () => RateLimit | undefined;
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

/** An answer in the shape GitHub documents, or a `GitHubError` that says it was not. */
export function parseAnswer<T>(route: string, schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new GitHubError(route, "unexpected answer");
  }
  return result.data;
}

// --- the transport ---

/** `send` over one route table, for one repository. `userAgent` names the client to GitHub. */
export function githubTransport<Route extends string>(
  routes: Readonly<Record<Route, GitHubRouteSpec>>,
  options: GitHubTransportOptions & { readonly userAgent: string },
): GitHubTransport<Route> {
  const { repo, token } = options;
  if (!REPO.test(repo)) {
    throw new TypeError(`github: expected owner/name, got ${JSON.stringify(repo)}`);
  }
  if (token === "") {
    throw new TypeError("github: the token is empty");
  }
  const [owner = "", name = ""] = repo.split("/");
  let baseUrl = options.baseUrl ?? GITHUB_API;
  while (baseUrl.endsWith("/")) {
    baseUrl = baseUrl.slice(0, -1);
  }
  const doFetch: GitHubFetch = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? realSleep;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const minRemaining = options.minRemaining ?? 50;
  const writeDelayMs = options.writeDelayMs ?? 1000;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? 60_000;

  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": options.userAgent,
    "x-github-api-version": API_VERSION,
  };

  let limit: RateLimit | undefined;
  let lastWriteAt: number | undefined;

  function urlOf(route: Route, call: GitHubCall): string {
    const path = routes[route].path
      .replace("{owner}", encodeURIComponent(owner))
      .replace("{repo}", encodeURIComponent(name))
      .replace(/\{(?:number|name)\}/, encodeURIComponent(call.param ?? ""))
      .replace("{path}", (call.param ?? "").split("/").map(encodeURIComponent).join("/"));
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
  async function request(route: Route, call: GitHubCall): Promise<{ response: GitHubResponse; data: unknown }> {
    const { method, write } = routes[route];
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
    // A call for text gets text only from a 200: an error answer is JSON, as everywhere else.
    const asText = call.text === true && response.status === 200;
    try {
      data = response.status === 204 ? undefined : await (asText ? response.text?.() : response.json());
    } catch {
      // An error page that is not JSON still has a status, and that is what gets reported.
      data = undefined;
    }
    return { response, data };
  }

  async function send(route: Route, call: GitHubCall = {}): Promise<GitHubAnswer> {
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

  return { repo, send, rateLimit: () => limit };
}

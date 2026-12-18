import { z } from "zod";
import { GitHubError, githubTransport, parseAnswer, type GitHubTransportOptions, type RateLimit } from "./github-transport.ts";

/**
 * GitHub issues over REST, for the Clerk. One repository, issues and comments and labels only.
 *
 * Every request leaves through `send`, which takes a route name from `GITHUB_ROUTES` and nothing
 * else: there is no way to hand it a method or a path. The guard in `test/tools/github.test.ts`
 * reads this file and fails when a route is added or a request is made any other way.
 *
 * `send` itself, with the rate-limit handling, lives in `github-transport.ts`: it reads
 * `x-ratelimit-remaining` from every answer, stops calling while the quota is under a floor, waits
 * out a short `retry-after`, and leaves at least a second between two writes. The read-only client
 * for the tracker repo (`github-read.ts`) uses the same transport with its own route table.
 */

export { GITHUB_API, GitHubError, GitHubRateLimitError } from "./github-transport.ts";
export type { GitHubFetch, GitHubRequest, GitHubResponse, RateLimit } from "./github-transport.ts";

/**
 * The whole surface: four issue calls, one read of an issue's comments (the Reporter asks whether
 * its comment for a date is already there), and two label calls that together are "ensure label".
 */
export const GITHUB_ROUTES = {
  listIssues: { method: "GET", path: "/repos/{owner}/{repo}/issues", write: false },
  createIssue: { method: "POST", path: "/repos/{owner}/{repo}/issues", write: true },
  updateIssue: { method: "PATCH", path: "/repos/{owner}/{repo}/issues/{number}", write: true },
  listComments: { method: "GET", path: "/repos/{owner}/{repo}/issues/{number}/comments", write: false },
  createComment: { method: "POST", path: "/repos/{owner}/{repo}/issues/{number}/comments", write: true },
  getLabel: { method: "GET", path: "/repos/{owner}/{repo}/labels/{name}", write: false },
  createLabel: { method: "POST", path: "/repos/{owner}/{repo}/labels", write: true },
} as const;

export type GitHubRoute = keyof typeof GITHUB_ROUTES;

const USER_AGENT = "nst-night-shift (clerk)";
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

export interface IssueComment extends CommentRef {
  /** Empty when the comment has no body. */
  readonly body: string;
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
  /** The comments of an issue that were written or edited at or after `since`, oldest first, all pages. */
  listComments(number: number, query: { readonly since: Date }): Promise<IssueComment[]>;
  /** Creates the label when the repository does not have it. `created` says whether it wrote. */
  ensureLabel(label: LabelSpec): Promise<{ created: boolean }>;
  /** The quota as of the last answer. Undefined before the first one. */
  rateLimit(): RateLimit | undefined;
}

export interface GitHubClientOptions extends GitHubTransportOptions {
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
const listedCommentSchema = commentSchema.extend({ body: z.string().nullish() });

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

function issueParam(route: GitHubRoute, number: number): string {
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new GitHubError(route, "invalid issue number");
  }
  return String(number);
}

// --- the client ---

/** The REST client. Tests pass `fetch`; everything else has a default. */
export function githubIssues(options: GitHubClientOptions): GitHubIssues {
  const { maxPages = 10, ...transportOptions } = options;
  const { repo, send, rateLimit } = githubTransport(GITHUB_ROUTES, { ...transportOptions, userAgent: USER_AGENT });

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
        const raw = parseAnswer("listIssues", z.array(issueSchema), data);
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
      return toIssue(parseAnswer("createIssue", issueSchema, data));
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
      return toIssue(parseAnswer("updateIssue", issueSchema, data));
    },

    async createComment(number, body) {
      const { data } = await send("createComment", { param: issueParam("createComment", number), body: { body } });
      const comment = parseAnswer("createComment", commentSchema, data);
      return { id: comment.id, url: comment.html_url };
    },

    async listComments(number, query) {
      const param = issueParam("listComments", number);
      let comments: IssueComment[] = [];
      for (let page = 1; ; page += 1) {
        if (page > maxPages) {
          // A short list would hide a comment that is there, and the caller would post it again.
          throw new GitHubError("listComments", `more than ${String(maxPages * PER_PAGE)} comments`);
        }
        const { data } = await send("listComments", {
          param,
          query: { since: query.since.toISOString(), per_page: String(PER_PAGE), page: String(page) },
        });
        const raw = parseAnswer("listComments", z.array(listedCommentSchema), data);
        comments = [...comments, ...raw.map((comment) => ({ id: comment.id, url: comment.html_url, body: comment.body ?? "" }))];
        if (raw.length < PER_PAGE) {
          return comments;
        }
      }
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

    rateLimit,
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

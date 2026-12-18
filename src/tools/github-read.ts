import { z } from "zod";
import {
  GitHubError,
  githubTransport,
  parseAnswer,
  type GitHubFetch,
  type GitHubTransportOptions,
  type RateLimit,
} from "./github-transport.ts";

/**
 * Reads of the tracker repo, for the Repo Keeper. Four endpoints, every one a GET: the open pull
 * requests, the reviews of one pull request, the workflow runs of a branch and the open Dependabot
 * alerts. It changes nothing on GitHub and has no route that could.
 *
 * This is a second client next to the one that writes issues (`github.ts`), on purpose: the two
 * share the transport and its rate-limit handling (`github-transport.ts`) and nothing else, so the
 * issue client gains no route from the checks here. Two things keep this one read-only. The route
 * table holds GET routes only, and `getOnly` wraps the fetch and turns down any other method
 * before it leaves the process. The guard in `test/tools/github-read.test.ts` checks both.
 */

/** The whole surface. */
export const GITHUB_READ_ROUTES = {
  listPulls: { method: "GET", path: "/repos/{owner}/{repo}/pulls", write: false },
  listReviews: { method: "GET", path: "/repos/{owner}/{repo}/pulls/{number}/reviews", write: false },
  listRuns: { method: "GET", path: "/repos/{owner}/{repo}/actions/runs", write: false },
  listAlerts: { method: "GET", path: "/repos/{owner}/{repo}/dependabot/alerts", write: false },
} as const;

export type GitHubReadRoute = keyof typeof GITHUB_READ_ROUTES;

const USER_AGENT = "nst-night-shift (repo keeper)";
const PER_PAGE = 100;
const BRANCH = /^[\w.-]+(?:\/[\w.-]+)*$/;

// --- what the Repo Keeper sees ---

export interface PullRequest {
  readonly number: number;
  readonly title: string;
  /** The author's GitHub login. Undefined when the account is gone. No other detail of a person is read. */
  readonly author: string | undefined;
  readonly draft: boolean;
  readonly createdAt: string;
}

export interface Review {
  /** As GitHub spells it, in capitals: `COMMENTED`, `CHANGES_REQUESTED`, `PENDING`, … */
  readonly state: string;
  /** The reviewer's login, only so the check can tell the author's own replies from a review. */
  readonly author: string | undefined;
  /** The reviewer is an app, not a person. */
  readonly bot: boolean;
}

export interface WorkflowRun {
  readonly id: number;
  /** The workflow's name, for example `CI`. */
  readonly workflow: string;
  readonly workflowId: number;
  /** What started it, as GitHub names the event: `schedule`, `pull_request`, … */
  readonly event: string;
  /** `completed`, `in_progress`, `queued`, … */
  readonly status: string;
  /** `success`, `failure`, `timed_out`, … Undefined while the run is not completed. */
  readonly conclusion: string | undefined;
  readonly createdAt: string;
  /** The page a person opens. */
  readonly url: string;
  /** `owner/name` of the repository the commit is in. It differs from `repo` for a run on someone's copy. */
  readonly headRepo: string | undefined;
}

export interface DependabotAlert {
  readonly number: number;
  /** `low`, `medium`, `high`, `critical`, or `unknown`. */
  readonly severity: string;
}

/** The open alerts, or why they could not be read: the token has no right to them, or they are turned off. */
export type DependabotAnswer =
  | {
      readonly readable: true;
      readonly alerts: DependabotAlert[];
      /** The first page was full, so there are at least this many. */
      readonly more: boolean;
    }
  | { readonly readable: false; readonly reason: string };

/** The only GitHub calls Night Shift makes about the tracker repo. All of them read. */
export interface RepoReader {
  /** `owner/name`. */
  readonly repo: string;
  /** Every open pull request, oldest first, all pages. */
  listOpenPulls(): Promise<PullRequest[]>;
  /** The reviews of one pull request, up to 100. */
  listReviews(number: number): Promise<Review[]>;
  /** The latest completed workflow runs on a branch, newest first, up to 100. */
  listRuns(branch: string): Promise<WorkflowRun[]>;
  /** The open Dependabot alerts, up to 100. It does not reject when the token may not read them. */
  listDependabotAlerts(): Promise<DependabotAnswer>;
  /** The quota as of the last answer. Undefined before the first one. */
  rateLimit(): RateLimit | undefined;
}

export interface GitHubReaderOptions extends Omit<GitHubTransportOptions, "writeDelayMs"> {
  /** More open pull requests than this many pages of 100 is an error, never a short answer. Default: 10. */
  readonly maxPages?: number;
}

// --- answers ---

const account = z.object({ login: z.string(), type: z.string().nullish() }).nullish();

const pullSchema = z.object({
  number: z.int().positive(),
  title: z.string(),
  draft: z.boolean().nullish(),
  created_at: z.string(),
  user: account,
});

const reviewSchema = z.object({ state: z.string(), user: account });

const runSchema = z.object({
  id: z.int(),
  name: z.string().nullish(),
  workflow_id: z.int(),
  event: z.string(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  created_at: z.string(),
  html_url: z.string(),
  head_repository: z.object({ full_name: z.string().nullish() }).nullish(),
});

const runsSchema = z.object({ workflow_runs: z.array(runSchema) });

const severity = z.object({ severity: z.string().nullish() }).nullish();

const alertSchema = z.object({ number: z.int(), security_advisory: severity, security_vulnerability: severity });

// --- the guard ---

/**
 * A fetch that sends GET and nothing else. Any other method is turned down here, before the
 * request exists, whatever the code above it asked for.
 */
export function getOnly(doFetch: GitHubFetch): GitHubFetch {
  return (url, init) =>
    init.method === "GET"
      ? doFetch(url, init)
      : Promise.reject(Object.assign(new Error("the tracker repo is read with GET only"), { code: "ERR_NOT_A_GET" }));
}

// --- the client ---

/** The read-only REST client. Tests pass `fetch`; everything else has a default. */
export function githubReader(options: GitHubReaderOptions): RepoReader {
  const { maxPages = 10, ...transportOptions } = options;
  const { repo, send, rateLimit } = githubTransport(GITHUB_READ_ROUTES, {
    ...transportOptions,
    fetch: getOnly(options.fetch ?? globalThis.fetch),
    userAgent: USER_AGENT,
  });

  return {
    repo,

    async listOpenPulls() {
      let pulls: PullRequest[] = [];
      for (let page = 1; ; page += 1) {
        if (page > maxPages) {
          throw new GitHubError("listPulls", `more than ${String(maxPages * PER_PAGE)} open pull requests`);
        }
        const { data } = await send("listPulls", {
          query: { state: "open", sort: "created", direction: "asc", per_page: String(PER_PAGE), page: String(page) },
        });
        const raw = parseAnswer("listPulls", z.array(pullSchema), data);
        pulls = [
          ...pulls,
          ...raw.map((pull) => ({
            number: pull.number,
            title: pull.title,
            author: pull.user?.login,
            draft: pull.draft === true,
            createdAt: pull.created_at,
          })),
        ];
        if (raw.length < PER_PAGE) {
          return pulls;
        }
      }
    },

    async listReviews(number) {
      if (!Number.isSafeInteger(number) || number <= 0) {
        throw new GitHubError("listReviews", "invalid pull request number");
      }
      const { data } = await send("listReviews", { param: String(number), query: { per_page: String(PER_PAGE) } });
      return parseAnswer("listReviews", z.array(reviewSchema), data).map((review) => ({
        state: review.state,
        author: review.user?.login,
        bot: review.user?.type === "Bot",
      }));
    },

    async listRuns(branch) {
      if (!BRANCH.test(branch)) {
        throw new GitHubError("listRuns", "invalid branch name");
      }
      const { data } = await send("listRuns", {
        query: { branch, status: "completed", exclude_pull_requests: "true", per_page: String(PER_PAGE) },
      });
      return parseAnswer("listRuns", runsSchema, data).workflow_runs.map((run) => ({
        id: run.id,
        workflow: run.name ?? `workflow ${String(run.workflow_id)}`,
        workflowId: run.workflow_id,
        event: run.event,
        status: run.status ?? "unknown",
        conclusion: run.conclusion ?? undefined,
        createdAt: run.created_at,
        url: run.html_url,
        headRepo: run.head_repository?.full_name ?? undefined,
      }));
    },

    async listDependabotAlerts() {
      // 403: the token has no right to the alerts, or the repository has them turned off. 404: it cannot see them at all.
      const { status, data } = await send("listAlerts", {
        query: { state: "open", per_page: String(PER_PAGE) },
        accept: [200, 403, 404],
      });
      if (status !== 200) {
        return { readable: false, reason: `HTTP ${String(status)}` };
      }
      const alerts = parseAnswer("listAlerts", z.array(alertSchema), data).map((alert) => ({
        number: alert.number,
        severity: (alert.security_advisory?.severity ?? alert.security_vulnerability?.severity ?? "unknown").toLowerCase(),
      }));
      return { readable: true, alerts, more: alerts.length >= PER_PAGE };
    },

    rateLimit,
  };
}

/**
 * The reader for `repo`, or undefined when there is no token. The token is `GITHUB_READ_TOKEN`
 * when that is set, else `GITHUB_TOKEN`: the tracker repo belongs to another owner than the issues
 * repo, and a fine-grained token cannot span both. Reading Dependabot alerts needs a token with
 * that right on the tracker repo; without it the alerts are skipped and everything else still works.
 */
export function githubReaderFromEnv(
  repo: string,
  options: Omit<GitHubReaderOptions, "repo" | "token"> & { readonly env?: Readonly<Record<string, string | undefined>> } = {},
): RepoReader | undefined {
  const { env = process.env, ...rest } = options;
  const token = [env.GITHUB_READ_TOKEN, env.GITHUB_TOKEN].map((value) => value?.trim()).find((value) => value !== undefined && value !== "");
  return token === undefined ? undefined : githubReader({ ...rest, repo, token });
}

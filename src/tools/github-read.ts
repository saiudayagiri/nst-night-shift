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
 * Reads of the tracker repo, for the Repo Keeper. Eight endpoints, every one a GET: the open pull
 * requests, the reviews of one pull request, the workflow runs of a branch, the jobs of one run,
 * the log of one job, the open Dependabot alerts, one commit, and one file at a ref (the deploy
 * manifest, for the tag it names). It changes nothing on GitHub and has no route that could.
 *
 * A job's log is read for one thing: which HTTP error a failed refresh got. `jobLogEvidence`
 * takes the status codes out of it and the text goes no further than this module, because a log
 * can hold URLs and names.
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
  listRunJobs: { method: "GET", path: "/repos/{owner}/{repo}/actions/runs/{number}/jobs", write: false },
  readJobLog: { method: "GET", path: "/repos/{owner}/{repo}/actions/jobs/{number}/logs", write: false },
  listAlerts: { method: "GET", path: "/repos/{owner}/{repo}/dependabot/alerts", write: false },
  getCommit: { method: "GET", path: "/repos/{owner}/{repo}/commits/{number}", write: false },
  readContents: { method: "GET", path: "/repos/{owner}/{repo}/contents/{path}", write: false },
} as const;

export type GitHubReadRoute = keyof typeof GITHUB_READ_ROUTES;

const USER_AGENT = "nst-night-shift (repo keeper)";
const PER_PAGE = 100;
const BRANCH = /^[\w.-]+(?:\/[\w.-]+)*$/;
const FILE_PATH = /^[\w.-]+(?:\/[\w.-]+)*$/;
/** Only the end of a long log is looked at: the step that failed is the last one that ran. */
const MAX_LOG_CHARS = 262_144;
/** `curl: (22) The requested URL returned error: 530`, which is what `curl --fail` prints. */
const CURL_HTTP_ERROR = /returned error: (\d{3})\b/gi;
/** A status line or a printed status: `HTTP/2 530`, `HTTP 403`, `http_code=502`, `status code: 500`. */
const PRINTED_STATUS = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|http_code|status(?: code)?)[ :=]{1,3}(\d{3})\b/gi;
/** Cloudflare's code for a tunnel that is not running, as its error page and its plain-text answer spell it. */
const CLOUDFLARE_1033 = /\berror(?: code)?:? 1033\b/i;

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
  /** The title GitHub shows for the run: for a run on a branch, the first line of the commit message. */
  readonly title?: string | undefined;
  /** The commit the run is for. */
  readonly headSha?: string | undefined;
  readonly updatedAt?: string | undefined;
}

/** One commit: its message, when it was committed and its parents. No author or e-mail is read. */
export interface CommitInfo {
  readonly sha: string;
  readonly message: string;
  /** ISO time the commit was made. */
  readonly date: string | undefined;
  /** Parent shas, first parent first. */
  readonly parents: string[];
}

export interface WorkflowJob {
  readonly id: number;
  readonly name: string;
  /** `success`, `failure`, `timed_out`, … Undefined while the job is not completed. */
  readonly conclusion: string | undefined;
}

/** What a job's log says about HTTP errors. Codes only: no line of the log is in here. */
export interface JobLogEvidence {
  /** The HTTP error statuses (400 to 599) the log shows, in the order they appear. */
  readonly httpCodes: number[];
  /** The log shows Cloudflare's error 1033: the tunnel to the origin is not running. */
  readonly cloudflare1033: boolean;
}

/** The evidence from a job's log, or why the log could not be read: no right to it, or GitHub no longer keeps it. */
export type JobLogAnswer =
  | { readonly readable: true; readonly evidence: JobLogEvidence }
  | { readonly readable: false; readonly reason: string };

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

/** A pull request the Fixer opened, as the morning report sees it. */
export interface FixerPull {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: "open" | "closed";
  /** A closed pull request that was taken into the base branch. */
  readonly accepted: boolean;
  /** The text of the body, where the Fixer's hidden markers are. */
  readonly body: string;
  readonly labels: string[];
  /** ISO time of the last change. */
  readonly updatedAt: string;
}

/** The only read of the Fixer repositories: their pull requests with one label, changed since a time. */
export interface FixerPullReader {
  /** `owner/name`. */
  readonly repo: string;
  /** Pull requests of any state that carry `label` and were updated at or after `since`, newest change first. */
  listLabelledPulls(label: string, since: Date): Promise<FixerPull[]>;
}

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
  /** The jobs of the latest attempt of one workflow run, up to 100. */
  listRunJobs(runId: number): Promise<WorkflowJob[]>;
  /** The HTTP errors in one job's log. It does not reject when the log may not be read or is gone, and never returns the log's text. */
  readJobLog(jobId: number): Promise<JobLogAnswer>;
  /** The open Dependabot alerts, up to 100. It does not reject when the token may not read them. */
  listDependabotAlerts(): Promise<DependabotAnswer>;
  /** One commit by sha or branch name. Undefined when there is no such commit. */
  getCommit(ref: string): Promise<CommitInfo | undefined>;
  /** A text file at a ref (sha, branch or tag), decoded. Undefined when there is no such file. */
  readFile(path: string, ref: string): Promise<string | undefined>;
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

const fixerPullSchema = z.object({
  number: z.int().positive(),
  title: z.string(),
  html_url: z.string(),
  state: z.enum(["open", "closed"]),
  body: z.string().nullish(),
  updated_at: z.string(),
  merged_at: z.string().nullish(),
  labels: z.array(z.object({ name: z.string() })).default([]),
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
  display_title: z.string().nullish(),
  head_sha: z.string().nullish(),
  updated_at: z.string().nullish(),
});

const runsSchema = z.object({ workflow_runs: z.array(runSchema) });

const jobsSchema = z.object({
  jobs: z.array(z.object({ id: z.int().positive(), name: z.string().nullish(), conclusion: z.string().nullish() })),
});

const commitSchema = z.object({
  sha: z.string(),
  commit: z.object({
    message: z.string(),
    committer: z.object({ date: z.string().nullish() }).nullish(),
  }),
  parents: z.array(z.object({ sha: z.string() })).nullish(),
});

const contentsSchema = z.object({ type: z.string().nullish(), encoding: z.string(), content: z.string() });

const severity = z.object({ severity: z.string().nullish() }).nullish();

const alertSchema = z.object({ number: z.int(), security_advisory: severity, security_vulnerability: severity });

// --- a job's log ---

/**
 * The HTTP error statuses a job's log shows, and whether it shows Cloudflare's error 1033. This is
 * the only place the log's text is looked at, and nothing of it is returned.
 */
export function jobLogEvidence(log: string): JobLogEvidence {
  const end = log.length > MAX_LOG_CHARS ? log.slice(-MAX_LOG_CHARS) : log;
  const seen = [...end.matchAll(CURL_HTTP_ERROR), ...end.matchAll(PRINTED_STATUS)]
    .map((match) => ({ at: match.index, code: Number(match[1]) }))
    .filter(({ code }) => code >= 400 && code <= 599)
    .toSorted((a, b) => a.at - b.at);
  return { httpCodes: seen.map(({ code }) => code), cloudflare1033: CLOUDFLARE_1033.test(end) };
}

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
export function githubReader(options: GitHubReaderOptions): RepoReader & FixerPullReader {
  const { maxPages = 10, ...transportOptions } = options;
  const { repo, send, rateLimit } = githubTransport(GITHUB_READ_ROUTES, {
    ...transportOptions,
    fetch: getOnly(options.fetch ?? globalThis.fetch),
    userAgent: USER_AGENT,
  });

  /** The one place the pull request list is asked for. */
  async function pullsPage(query: Record<string, string>): Promise<unknown> {
    const { data } = await send("listPulls", { query });
    return data;
  }

  return {
    repo,

    async listLabelledPulls(label, since) {
      let found: FixerPull[] = [];
      for (let page = 1; ; page += 1) {
        if (page > maxPages) {
          throw new GitHubError("listPulls", `more than ${String(maxPages * PER_PAGE)} pull requests changed`);
        }
        const data = await pullsPage({ state: "all", sort: "updated", direction: "desc", per_page: String(PER_PAGE), page: String(page) });
        const raw = parseAnswer("listPulls", z.array(fixerPullSchema), data);
        found = [
          ...found,
          ...raw
            .filter((pull) => Date.parse(pull.updated_at) >= since.getTime() && pull.labels.some((entry) => entry.name === label))
            .map((pull) => ({
              number: pull.number,
              title: pull.title,
              url: pull.html_url,
              state: pull.state,
              accepted: pull.merged_at !== undefined && pull.merged_at !== null,
              body: pull.body ?? "",
              labels: pull.labels.map((entry) => entry.name),
              updatedAt: pull.updated_at,
            })),
        ];
        const oldest = raw.at(-1);
        if (raw.length < PER_PAGE || (oldest !== undefined && Date.parse(oldest.updated_at) < since.getTime())) {
          return found;
        }
      }
    },

    async listOpenPulls() {
      let pulls: PullRequest[] = [];
      for (let page = 1; ; page += 1) {
        if (page > maxPages) {
          throw new GitHubError("listPulls", `more than ${String(maxPages * PER_PAGE)} open pull requests`);
        }
        const data = await pullsPage({ state: "open", sort: "created", direction: "asc", per_page: String(PER_PAGE), page: String(page) });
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
        title: run.display_title ?? undefined,
        headSha: run.head_sha ?? undefined,
        updatedAt: run.updated_at ?? undefined,
      }));
    },

    async listRunJobs(runId) {
      if (!Number.isSafeInteger(runId) || runId <= 0) {
        throw new GitHubError("listRunJobs", "invalid run id");
      }
      const { data } = await send("listRunJobs", { param: String(runId), query: { filter: "latest", per_page: String(PER_PAGE) } });
      return parseAnswer("listRunJobs", jobsSchema, data).jobs.map((job) => ({
        id: job.id,
        name: job.name ?? `job ${String(job.id)}`,
        conclusion: job.conclusion ?? undefined,
      }));
    },

    async readJobLog(jobId) {
      if (!Number.isSafeInteger(jobId) || jobId <= 0) {
        throw new GitHubError("readJobLog", "invalid job id");
      }
      // 403 and 404: the token may not read logs. 410: GitHub keeps a log for a limited time, and this one is gone.
      const { status, data } = await send("readJobLog", { param: String(jobId), text: true, accept: [200, 403, 404, 410] });
      if (status !== 200) {
        return { readable: false, reason: `HTTP ${String(status)}` };
      }
      return { readable: true, evidence: jobLogEvidence(parseAnswer("readJobLog", z.string(), data)) };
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

    async getCommit(ref) {
      if (!BRANCH.test(ref)) {
        throw new GitHubError("getCommit", "invalid ref");
      }
      const { status, data } = await send("getCommit", { param: ref, accept: [200, 404, 422] });
      if (status !== 200) {
        return undefined;
      }
      const commit = parseAnswer("getCommit", commitSchema, data);
      return {
        sha: commit.sha,
        message: commit.commit.message,
        date: commit.commit.committer?.date ?? undefined,
        parents: (commit.parents ?? []).map((parent) => parent.sha),
      };
    },

    async readFile(path, ref) {
      if (!FILE_PATH.test(path) || path.split("/").includes("..") || !BRANCH.test(ref)) {
        throw new GitHubError("readContents", "invalid path or ref");
      }
      const { status, data } = await send("readContents", { param: path, query: { ref }, accept: [200, 404] });
      if (status !== 200) {
        return undefined;
      }
      const file = parseAnswer("readContents", contentsSchema, data);
      if (file.encoding !== "base64") {
        throw new GitHubError("readContents", "unexpected answer");
      }
      return Buffer.from(file.content.replaceAll(/\s+/g, ""), "base64").toString("utf8");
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
): (RepoReader & FixerPullReader) | undefined {
  const { env = process.env, ...rest } = options;
  const token = [env.GITHUB_READ_TOKEN, env.GITHUB_TOKEN].map((value) => value?.trim()).find((value) => value !== undefined && value !== "");
  return token === undefined ? undefined : githubReader({ ...rest, repo, token });
}

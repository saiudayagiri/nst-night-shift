import { z } from "zod";
import { GitHubError, githubTransport, parseAnswer, type GitHubTransportOptions } from "../tools/github-transport.ts";

/**
 * The Fixer's GitHub writer: pull requests, their labels and comments, merge, close, and the check
 * runs of a ref. Nothing else. Every request leaves through `send` with a route name from
 * `FIXER_GITHUB_ROUTES`; `test/fixer/github.test.ts` fails when this table gains a route.
 * One client per repository. The transport spaces writes and respects the rate limit.
 */
export const FIXER_GITHUB_ROUTES = {
  createPull: { method: "POST", path: "/repos/{owner}/{repo}/pulls", write: true },
  listPulls: { method: "GET", path: "/repos/{owner}/{repo}/pulls", write: false },
  getPull: { method: "GET", path: "/repos/{owner}/{repo}/pulls/{number}", write: false },
  updatePull: { method: "PATCH", path: "/repos/{owner}/{repo}/pulls/{number}", write: true },
  mergePull: { method: "PUT", path: "/repos/{owner}/{repo}/pulls/{number}/merge", write: true },
  addLabels: { method: "POST", path: "/repos/{owner}/{repo}/issues/{number}/labels", write: true },
  createComment: { method: "POST", path: "/repos/{owner}/{repo}/issues/{number}/comments", write: true },
  listCheckRuns: { method: "GET", path: "/repos/{owner}/{repo}/commits/{path}/check-runs", write: false },
} as const;

type Route = keyof typeof FIXER_GITHUB_ROUTES;

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly head: string;
  readonly headSha: string;
  readonly body: string;
}

export interface CheckRun {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  /** The title and summary the check wrote, when it did. */
  readonly output?: string;
}

export interface FixerGitHub {
  /** `owner/name`. */
  readonly repo: string;
  /** The pull requests whose head is `branch` (in this repository), in the given state. */
  listPullsByHead(branch: string, state: "open" | "closed" | "all"): Promise<PullRequest[]>;
  createPull(pull: { title: string; body: string; head: string; base: string }): Promise<PullRequest>;
  getPull(number: number): Promise<PullRequest>;
  addLabels(number: number, labels: readonly string[]): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  /** Squash-merges. `sha` makes GitHub refuse when the head moved. */
  merge(number: number, options?: { sha?: string }): Promise<{ merged: boolean }>;
  /** Closes the pull request, and changes its body in the same request when `body` is given. */
  close(number: number, options?: { body?: string }): Promise<void>;
  /** Changes the body (the hidden gate marker). */
  setBody(number: number, body: string): Promise<void>;
  listCheckRuns(ref: string): Promise<CheckRun[]>;
}

const pullSchema = z.object({
  number: z.int().positive(),
  html_url: z.string(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean().optional(),
  merged_at: z.string().nullish(),
  body: z.string().nullish(),
  head: z.object({ ref: z.string(), sha: z.string() }),
});

const checkRunsSchema = z.object({
  check_runs: z.array(z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      output: z.object({ title: z.string().nullish(), summary: z.string().nullish() }).nullish(),
    })),
});

function toPull(raw: z.infer<typeof pullSchema>): PullRequest {
  return {
    number: raw.number,
    url: raw.html_url,
    state: raw.state,
    merged: raw.merged === true || (raw.merged_at !== undefined && raw.merged_at !== null),
    head: raw.head.ref,
    headSha: raw.head.sha,
    body: raw.body ?? "",
  };
}

function outputOf(output: { title?: string | null | undefined; summary?: string | null | undefined } | null | undefined): { output?: string } {
  const text = [output?.title, output?.summary]
    .filter((part): part is string => typeof part === "string" && part.trim() !== "")
    .join(": ")
    .slice(0, 1500);
  return text === "" ? {} : { output: text };
}

function numberParam(route: Route, number: number): string {
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new GitHubError(route, "invalid pull request number");
  }
  return String(number);
}

export function githubFixer(options: GitHubTransportOptions): FixerGitHub {
  const { repo, send } = githubTransport(FIXER_GITHUB_ROUTES, { ...options, userAgent: "nst-night-shift (fixer)" });
  const owner = repo.split("/", 1)[0] ?? "";

  return {
    repo,
    async listPullsByHead(branch, state) {
      const { data } = await send("listPulls", { query: { head: `${owner}:${branch}`, state, per_page: "100" } });
      return parseAnswer("listPulls", z.array(pullSchema), data).map(toPull);
    },
    async createPull(pull) {
      const { data } = await send("createPull", { body: { title: pull.title, body: pull.body, head: pull.head, base: pull.base } });
      return toPull(parseAnswer("createPull", pullSchema, data));
    },
    async getPull(number) {
      const { data } = await send("getPull", { param: numberParam("getPull", number) });
      return toPull(parseAnswer("getPull", pullSchema, data));
    },
    async addLabels(number, labels) {
      await send("addLabels", { param: numberParam("addLabels", number), body: { labels: [...labels] } });
    },
    async comment(number, body) {
      await send("createComment", { param: numberParam("createComment", number), body: { body } });
    },
    async merge(number, mergeOptions = {}) {
      const { status } = await send("mergePull", {
        param: numberParam("mergePull", number),
        body: { merge_method: "squash", ...(mergeOptions.sha === undefined ? {} : { sha: mergeOptions.sha }) },
        accept: [200, 405, 409],
      });
      return { merged: status === 200 };
    },
    async close(number, closeOptions = {}) {
      await send("updatePull", {
        param: numberParam("updatePull", number),
        body: { state: "closed", ...(closeOptions.body === undefined ? {} : { body: closeOptions.body }) },
      });
    },
    async setBody(number, body) {
      await send("updatePull", { param: numberParam("updatePull", number), body: { body } });
    },
    async listCheckRuns(ref) {
      const { data } = await send("listCheckRuns", { param: ref, query: { per_page: "100" } });
      return parseAnswer("listCheckRuns", checkRunsSchema, data).check_runs.map((run) => ({
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
        ...outputOf(run.output),
      }));
    },
  };
}

/** The client for `repo` with `FIXER_GITHUB_TOKEN`, or undefined when that is unset or empty: the Fixer then runs dry. */
export function githubFixerFromEnv(
  repo: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: Omit<GitHubTransportOptions, "repo" | "token"> = {},
): FixerGitHub | undefined {
  const token = env.FIXER_GITHUB_TOKEN?.trim();
  return token === undefined || token === "" ? undefined : githubFixer({ ...options, repo, token });
}

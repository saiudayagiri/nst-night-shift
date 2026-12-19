import type { Thresholds } from "../config.ts";
import { makeFinding, type Finding } from "../findings.ts";
import type { DependabotAlert, JobLogEvidence, PullRequest, RepoReader, Review, WorkflowRun } from "../tools/github-read.ts";
import { GitHubError, GitHubRateLimitError } from "../tools/github-transport.ts";

/**
 * The Repo Keeper. It reads the tracker repo through the read-only client and reports pull requests
 * that have waited too long for a first review, workflows whose latest run on main failed, open
 * Dependabot alerts, and what the workflow that triggers the tracker's cache refresh is doing: why
 * its latest run failed, and how long ago a scheduled run last succeeded. Plain code turns the
 * answers into Findings; no model is involved and nothing is written anywhere.
 *
 * A Finding about a pull request names its number, its title and the author's GitHub login, and
 * nothing else about a person (docs/PLAN.md, hard limit 4). A Finding about the refresh workflow
 * names a cause and an HTTP status, and nothing of the job's log.
 */

export type RepoFindingKind =
  | "pr-unreviewed"
  | "ci-failing"
  | "dependabot-alerts"
  | "refresh-trigger-failing"
  | "refresh-schedule-gap";

/** Repo findings are about no cluster: this is what they carry in `Finding.cluster`. */
export const REPO_SCOPE = "repo";

/** At most this many pull requests are asked for their reviews in one tick, the oldest first. */
export const MAX_REVIEW_LOOKUPS = 50;

/** A scheduled run of the refresh workflow should have succeeded within this many hours. */
export const REFRESH_GAP_HOURS = 2;

const DEFAULT_BRANCH = "main";
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_NAME_CHARS = 120;
/** How a run that did not do its job ends. A run someone stopped, or one that was skipped, is not a failure. */
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);
const ALERT_SEVERITIES = ["critical", "high", "medium", "low"];

export type RepoThresholds = Pick<Thresholds, "prUnreviewedDays">;

export interface RepoCheckContext {
  /** The time of the tick. It becomes `firstSeen`, and ages are counted up to it. */
  readonly now: Date;
  readonly thresholds: RepoThresholds;
  /** The branch whose workflow runs are checked. Default: `main`. */
  readonly branch?: string;
  /**
   * The name of the workflow that triggers the tracker's cache refresh, as GitHub shows it.
   * Unset or null: `refresh-trigger-failing` and `refresh-schedule-gap` are not checked.
   */
  readonly refreshWorkflow?: string | null | undefined;
}

export interface RepoCheckResult {
  readonly findings: Finding[];
  /** What was skipped or could not be read, and why, as codes. For the run log and the report; no issue is filed for these. */
  readonly notes: string[];
  /**
   * False when a read failed, so a finding that is missing may only be unread, not fixed. The
   * caller then names `REPO_SCOPE` in the Clerk's `uncheckedScopes`. Dependabot alerts the token
   * may not read are a skip, not a failure, and leave this true.
   */
  readonly complete: boolean;
}

// --- small helpers ---

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** A name from GitHub as one line of bounded length. */
function oneLine(text: string): string {
  const line = text.replaceAll(/\s+/g, " ").trim();
  return line.length > MAX_NAME_CHARS ? `${line.slice(0, MAX_NAME_CHARS)}…` : line;
}

/** Why a read failed, as a code (`HTTP 502`, `ECONNRESET`, `rate limit: 12 requests left`). Never a raw message. */
function reasonOf(error: unknown): string {
  return error instanceof GitHubError ? error.reason : "unexpected error";
}

/** `pr/<owner>/<repo>/<number>`. The repo is in the subject so that an issue can say where to look. */
export function pullSubject(repo: string, number: number): string {
  return `pr/${repo}/${String(number)}`;
}

/** `ci/<owner>/<repo>/<branch>`. */
export function ciSubject(repo: string, branch: string): string {
  return `ci/${repo}/${branch}`;
}

/** `dependabot/<owner>/<repo>`. */
export function dependabotSubject(repo: string): string {
  return `dependabot/${repo}`;
}

/** `workflow/<owner>/<repo>/<workflow name>`. */
export function workflowSubject(repo: string, workflow: string): string {
  return `workflow/${repo}/${oneLine(workflow)}`;
}

// --- the rules ---

/**
 * Whether anyone has reviewed the pull request. A review counts when it was submitted (not
 * `PENDING`) by someone other than the author and not by an app: an author's replies to their own
 * pull request arrive as reviews too, and an automatic review is not the look a person owes.
 */
export function isReviewed(pull: PullRequest, reviews: readonly Review[]): boolean {
  const author = pull.author?.toLowerCase();
  return reviews.some(
    (review) => review.state !== "PENDING" && !review.bot && (review.author === undefined || review.author.toLowerCase() !== author),
  );
}

/** Whole days the pull request has been open, or undefined when its date cannot be read. */
function daysOpen(pull: PullRequest, now: Date): number | undefined {
  const created = Date.parse(pull.createdAt);
  return Number.isNaN(created) ? undefined : (now.getTime() - created) / DAY_MS;
}

/** The open pull requests that are old enough to owe a review: not drafts, and open for more than the limit. Oldest first. */
export function reviewCandidates(pulls: readonly PullRequest[], context: RepoCheckContext): PullRequest[] {
  return pulls
    .filter((pull) => !pull.draft && (daysOpen(pull, context.now) ?? 0) > context.thresholds.prUnreviewedDays)
    .toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/** `pr-unreviewed` (warning) for a pull request that `reviewCandidates` picked and nobody has reviewed. */
export function unreviewedFinding(repo: string, pull: PullRequest, context: RepoCheckContext): Finding {
  const days = Math.floor(daysOpen(pull, context.now) ?? 0);
  const detail =
    `#${String(pull.number)} "${oneLine(pull.title)}" by ${pull.author ?? "a deleted account"}: ` +
    `open for ${plural(days, "day")} with no review (limit ${plural(context.thresholds.prUnreviewedDays, "day")})`;
  return makeFinding({
    cluster: REPO_SCOPE,
    kind: "pr-unreviewed",
    severity: "warning",
    subject: pullSubject(repo, pull.number),
    detail,
    firstSeen: context.now,
  });
}

/**
 * The workflows whose latest completed run on the branch failed, by name. Runs for pull requests
 * and runs of a commit in another repository are left out: a pull request from someone's own
 * `main` carries the same branch name and says nothing about ours.
 */
export function failingWorkflows(repo: string, runs: readonly WorkflowRun[]): WorkflowRun[] {
  const latest = new Map<number, WorkflowRun>();
  for (const run of runs) {
    const ours = run.headRepo === undefined || run.headRepo.toLowerCase() === repo.toLowerCase();
    if (run.status !== "completed" || run.event.startsWith("pull_request") || !ours) {
      continue;
    }
    const seen = latest.get(run.workflowId);
    if (seen === undefined || Date.parse(run.createdAt) > Date.parse(seen.createdAt)) {
      latest.set(run.workflowId, run);
    }
  }
  return [...latest.values()]
    .filter((run) => FAILED_CONCLUSIONS.has(run.conclusion ?? ""))
    .toSorted((a, b) => a.workflow.localeCompare(b.workflow));
}

/** `ci-failing` (warning) when at least one workflow's latest run on the branch failed. One Finding for the branch. */
export function ciFinding(repo: string, branch: string, runs: readonly WorkflowRun[], context: RepoCheckContext): Finding | undefined {
  const failed = failingWorkflows(repo, runs);
  if (failed.length === 0) {
    return undefined;
  }
  const list = failed.map((run) => `"${oneLine(run.workflow)}" (${run.conclusion ?? "failed"}, ${run.url})`).join("; ");
  return makeFinding({
    cluster: REPO_SCOPE,
    kind: "ci-failing",
    severity: "warning",
    subject: ciSubject(repo, branch),
    detail: `${plural(failed.length, "workflow")} failing on ${branch}: ${list}`,
    firstSeen: context.now,
  });
}

/** `dependabot-alerts` (warning) when there is an open alert. The detail counts them by severity and names no package. */
export function dependabotFinding(
  repo: string,
  alerts: readonly DependabotAlert[],
  more: boolean,
  context: RepoCheckContext,
): Finding | undefined {
  if (alerts.length === 0) {
    return undefined;
  }
  const known = ALERT_SEVERITIES.map((severity) => ({
    severity,
    count: alerts.filter((alert) => alert.severity === severity).length,
  }));
  const other = alerts.length - known.reduce((sum, entry) => sum + entry.count, 0);
  const counts = [...known, { severity: "of another severity", count: other }]
    .filter((entry) => entry.count > 0)
    .map((entry) => `${String(entry.count)} ${entry.severity}`)
    .join(", ");
  const total = `${String(alerts.length)}${more ? " or more" : ""} open Dependabot ${alerts.length === 1 ? "alert" : "alerts"}`;
  return makeFinding({
    cluster: REPO_SCOPE,
    kind: "dependabot-alerts",
    severity: "warning",
    subject: dependabotSubject(repo),
    detail: `${total}: ${counts}`,
    firstSeen: context.now,
  });
}

// --- the refresh workflow ---

/** Why a refresh run failed, as far as its job log tells. */
export type RefreshCause = "tunnel-down" | "auth" | "app-error" | "unknown";

export interface RefreshDiagnosis {
  readonly cause: RefreshCause;
  /** The HTTP status the refresh request got, when the log shows one. */
  readonly httpCode?: number;
}

const CAUSE_WORDS: Readonly<Record<RefreshCause, string>> = {
  "tunnel-down": "tunnel down (Cloudflare could not reach the tracker)",
  auth: "CRON_SECRET or auth (the tracker turned the request down)",
  "app-error": "app error (the tracker answered with a server error)",
  unknown: "unknown",
};

/**
 * The cause of a failed refresh run, from what its job log shows of HTTP:
 * a 530 or Cloudflare's error 1033 is the tunnel, a 401 or 403 is the secret or the auth in front
 * of the tracker, any other 5xx is the tracker itself, and everything else is unknown.
 * Without evidence (the log was not read) the cause is unknown.
 */
export function classifyRefreshFailure(evidence: JobLogEvidence | undefined): RefreshDiagnosis {
  if (evidence === undefined) {
    return { cause: "unknown" };
  }
  const last = evidence.httpCodes.at(-1);
  if (evidence.cloudflare1033 || evidence.httpCodes.includes(530)) {
    return { cause: "tunnel-down", httpCode: evidence.httpCodes.includes(530) || last === undefined ? 530 : last };
  }
  if (last === 401 || last === 403) {
    return { cause: "auth", httpCode: last };
  }
  if (last !== undefined && last >= 500) {
    return { cause: "app-error", httpCode: last };
  }
  return last === undefined ? { cause: "unknown" } : { cause: "unknown", httpCode: last };
}

/** The completed runs of one workflow in our repo that no pull request started, newest first. The name is compared without case. */
export function runsOfWorkflow(repo: string, workflow: string, runs: readonly WorkflowRun[]): WorkflowRun[] {
  const wanted = oneLine(workflow).toLowerCase();
  return runs
    .filter((run) => {
      const ours = run.headRepo === undefined || run.headRepo.toLowerCase() === repo.toLowerCase();
      return ours && run.status === "completed" && !run.event.startsWith("pull_request") && oneLine(run.workflow).toLowerCase() === wanted;
    })
    .toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** `refresh-trigger-failing` (warning): the latest run of the refresh workflow failed. The detail names the cause and the HTTP status, never the log. */
export function refreshFailingFinding(
  repo: string,
  workflow: string,
  run: WorkflowRun,
  diagnosis: RefreshDiagnosis,
  context: RepoCheckContext,
): Finding {
  const code = diagnosis.httpCode === undefined ? "" : `, HTTP ${String(diagnosis.httpCode)}`;
  return makeFinding({
    cluster: REPO_SCOPE,
    kind: "refresh-trigger-failing",
    severity: "warning",
    subject: workflowSubject(repo, workflow),
    detail:
      `the latest run of "${oneLine(workflow)}" (${run.event}, started ${run.createdAt}) ended as ${run.conclusion ?? "failed"}. ` +
      `Cause: ${CAUSE_WORDS[diagnosis.cause]}${code}`,
    firstSeen: context.now,
  });
}

/**
 * `refresh-schedule-gap` (info): no scheduled run of the refresh workflow has succeeded for more
 * than `REFRESH_GAP_HOURS`. `runs` are the workflow's own runs, as `runsOfWorkflow` returns them.
 */
export function scheduleGapFinding(
  repo: string,
  workflow: string,
  runs: readonly WorkflowRun[],
  context: RepoCheckContext,
): Finding | undefined {
  const succeeded = runs.find((run) => run.event === "schedule" && run.conclusion === "success");
  const started = succeeded === undefined ? undefined : Date.parse(succeeded.createdAt);
  const hours = started === undefined || Number.isNaN(started) ? undefined : (context.now.getTime() - started) / HOUR_MS;
  if (hours !== undefined && hours <= REFRESH_GAP_HOURS) {
    return undefined;
  }
  const gap =
    hours === undefined || succeeded === undefined
      ? `none of the latest ${plural(runs.length, "run")} of "${oneLine(workflow)}" is a scheduled run that succeeded`
      : `the last scheduled run of "${oneLine(workflow)}" that succeeded started ${String(Math.floor(hours))} h ago (${succeeded.createdAt})`;
  return makeFinding({
    cluster: REPO_SCOPE,
    kind: "refresh-schedule-gap",
    severity: "info",
    subject: workflowSubject(repo, workflow),
    detail:
      `${gap}, limit ${String(REFRESH_GAP_HOURS)} h. GitHub delays scheduled workflows, often by hours: ` +
      "the in-cluster CronJob is the reliable trigger of the refresh.",
    firstSeen: context.now,
  });
}

// --- the reads ---

type Part = RepoCheckResult;

const NOTHING: Part = { findings: [], notes: [], complete: true };

function unread(what: string, error: unknown): Part {
  return { findings: [], notes: [`${what} not checked: ${reasonOf(error)}`], complete: false };
}

async function checkPulls(reader: RepoReader, context: RepoCheckContext): Promise<Part> {
  let candidates: PullRequest[];
  try {
    candidates = reviewCandidates(await reader.listOpenPulls(), context);
  } catch (error) {
    return unread("pull requests", error);
  }
  const looked = candidates.slice(0, MAX_REVIEW_LOOKUPS);
  const findings: Finding[] = [];
  let failures = 0;
  let firstReason = "";
  for (const [index, pull] of looked.entries()) {
    try {
      if (!isReviewed(pull, await reader.listReviews(pull.number))) {
        findings.push(unreviewedFinding(reader.repo, pull, context));
      }
    } catch (error) {
      firstReason = firstReason === "" ? reasonOf(error) : firstReason;
      if (error instanceof GitHubRateLimitError) {
        // Every later read would be turned down the same way: this one and the rest stay unread.
        failures += looked.length - index;
        break;
      }
      failures += 1;
    }
  }
  const left = candidates.length - looked.length;
  return {
    findings,
    notes: [
      ...(failures > 0 ? [`reviews of ${plural(failures, "pull request")} not checked: ${firstReason}`] : []),
      ...(left > 0
        ? [`${plural(left, "more pull request")} waiting for a review not looked at: one tick reads the oldest ${String(MAX_REVIEW_LOOKUPS)}`]
        : []),
    ],
    complete: failures === 0,
  };
}

/** The CI part, and the runs it read for the refresh part to use. `runs` is undefined when they could not be read. */
async function checkRuns(reader: RepoReader, context: RepoCheckContext): Promise<{ part: Part; runs: WorkflowRun[] | undefined }> {
  const branch = context.branch ?? DEFAULT_BRANCH;
  try {
    const runs = await reader.listRuns(branch);
    const finding = ciFinding(reader.repo, branch, runs, context);
    return { part: finding === undefined ? NOTHING : { ...NOTHING, findings: [finding] }, runs };
  } catch (error) {
    return { part: unread(`workflow runs on ${branch}`, error), runs: undefined };
  }
}

/**
 * Reads why a refresh run failed: its failed job, then that job's log. A log the token may not
 * read, or that GitHub no longer keeps, is a skip with a note. A read that fails is a note and
 * `complete: false`. Either way the cause is then unknown.
 */
async function diagnoseRefresh(reader: RepoReader, run: WorkflowRun): Promise<{ diagnosis: RefreshDiagnosis; notes: string[]; complete: boolean }> {
  const undiagnosed = (note: string, complete: boolean) => ({ diagnosis: classifyRefreshFailure(undefined), notes: [note], complete });
  try {
    const failed = (await reader.listRunJobs(run.id)).find((job) => FAILED_CONCLUSIONS.has(job.conclusion ?? ""));
    if (failed === undefined) {
      return undiagnosed("refresh workflow: the failed run lists no failed job, so no log was read", true);
    }
    const answer = await reader.readJobLog(failed.id);
    if (!answer.readable) {
      return undiagnosed(`refresh workflow: job log skipped: the token cannot read it, or it is gone (${answer.reason})`, true);
    }
    return { diagnosis: classifyRefreshFailure(answer.evidence), notes: [], complete: true };
  } catch (error) {
    return undiagnosed(`refresh workflow: job log not read: ${reasonOf(error)}`, false);
  }
}

/** The two refresh findings, from the runs the CI part already read. Without a configured workflow, or without runs, nothing is checked. */
async function checkRefresh(reader: RepoReader, runs: readonly WorkflowRun[] | undefined, context: RepoCheckContext): Promise<Part> {
  const workflow = context.refreshWorkflow ?? undefined;
  if (workflow === undefined || runs === undefined) {
    return NOTHING;
  }
  const own = runsOfWorkflow(reader.repo, workflow, runs);
  const [latest] = own;
  if (latest === undefined) {
    // No run to go by: the name may be wrong, or the workflow has not run for a long time. Either way it is not a fact about a failure.
    return { ...NOTHING, notes: [`refresh workflow "${oneLine(workflow)}": no run among the latest ${plural(runs.length, "completed run")} on ${context.branch ?? DEFAULT_BRANCH}`] };
  }
  const findings: Finding[] = [];
  let notes: string[] = [];
  let complete = true;
  if (FAILED_CONCLUSIONS.has(latest.conclusion ?? "")) {
    const diagnosed = await diagnoseRefresh(reader, latest);
    findings.push(refreshFailingFinding(reader.repo, workflow, latest, diagnosed.diagnosis, context));
    ({ notes, complete } = diagnosed);
  }
  const gap = scheduleGapFinding(reader.repo, workflow, own, context);
  return { findings: gap === undefined ? findings : [...findings, gap], notes, complete };
}

async function checkAlerts(reader: RepoReader, context: RepoCheckContext): Promise<Part> {
  try {
    const answer = await reader.listDependabotAlerts();
    if (!answer.readable) {
      const why = `the token cannot read them, or they are turned off (${answer.reason})`;
      return { ...NOTHING, notes: [`Dependabot alerts skipped: ${why}`] };
    }
    const finding = dependabotFinding(reader.repo, answer.alerts, answer.more, context);
    return finding === undefined ? NOTHING : { ...NOTHING, findings: [finding] };
  } catch (error) {
    return unread("Dependabot alerts", error);
  }
}

/**
 * Checks the tracker repo and never rejects: a read that fails is a note and `complete: false`.
 * The reads go out one after another, as GitHub asks of integrations.
 *
 * - `pr-unreviewed` (warning): a pull request, not a draft, open for more than `prUnreviewedDays` with no review. One per pull request.
 * - `ci-failing` (warning): the latest completed run of a workflow on `main` failed. One for the branch.
 * - `refresh-trigger-failing` (warning): the latest run of `context.refreshWorkflow` failed. The cause is read from the failed job's log.
 * - `refresh-schedule-gap` (info): no scheduled run of that workflow has succeeded for more than 2 hours.
 * - `dependabot-alerts` (warning): there are open alerts. Skipped with a note when the token may not read them.
 *
 * Without a reader (no token) nothing is read and the result says so.
 */
export async function checkRepo(reader: RepoReader | undefined, context: RepoCheckContext): Promise<RepoCheckResult> {
  if (reader === undefined) {
    return { findings: [], notes: ["repo not checked: no GitHub token (GITHUB_READ_TOKEN or GITHUB_TOKEN)"], complete: false };
  }
  const pulls = await checkPulls(reader, context);
  const ci = await checkRuns(reader, context);
  const refresh = await checkRefresh(reader, ci.runs, context);
  const parts = [pulls, ci.part, refresh, await checkAlerts(reader, context)];
  return {
    findings: parts.flatMap((part) => part.findings),
    notes: parts.flatMap((part) => part.notes),
    complete: parts.every((part) => part.complete),
  };
}

import type { Thresholds } from "../config.ts";
import { makeFinding, type Finding } from "../findings.ts";
import type { DependabotAlert, PullRequest, RepoReader, Review, WorkflowRun } from "../tools/github-read.ts";
import { GitHubError, GitHubRateLimitError } from "../tools/github-transport.ts";

/**
 * The Repo Keeper. It reads the tracker repo through the read-only client and reports three things:
 * pull requests that have waited too long for a first review, workflows whose latest run on main
 * failed, and open Dependabot alerts. Plain code turns the answers into Findings; no model is
 * involved and nothing is written anywhere.
 *
 * A Finding about a pull request names its number, its title and the author's GitHub login, and
 * nothing else about a person (docs/PLAN.md, hard limit 4).
 */

export type RepoFindingKind = "pr-unreviewed" | "ci-failing" | "dependabot-alerts";

/** Repo findings are about no cluster: this is what they carry in `Finding.cluster`. */
export const REPO_SCOPE = "repo";

/** At most this many pull requests are asked for their reviews in one tick, the oldest first. */
export const MAX_REVIEW_LOOKUPS = 50;

const DEFAULT_BRANCH = "main";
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

async function checkRuns(reader: RepoReader, context: RepoCheckContext): Promise<Part> {
  const branch = context.branch ?? DEFAULT_BRANCH;
  try {
    const finding = ciFinding(reader.repo, branch, await reader.listRuns(branch), context);
    return finding === undefined ? NOTHING : { ...NOTHING, findings: [finding] };
  } catch (error) {
    return unread(`workflow runs on ${branch}`, error);
  }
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
 * - `dependabot-alerts` (warning): there are open alerts. Skipped with a note when the token may not read them.
 *
 * Without a reader (no token) nothing is read and the result says so.
 */
export async function checkRepo(reader: RepoReader | undefined, context: RepoCheckContext): Promise<RepoCheckResult> {
  if (reader === undefined) {
    return { findings: [], notes: ["repo not checked: no GitHub token (GITHUB_READ_TOKEN or GITHUB_TOKEN)"], complete: false };
  }
  const parts = [await checkPulls(reader, context), await checkRuns(reader, context), await checkAlerts(reader, context)];
  return {
    findings: parts.flatMap((part) => part.findings),
    notes: parts.flatMap((part) => part.notes),
    complete: parts.every((part) => part.complete),
  };
}

import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  type AgentWorkflow,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type JsonValue,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { z } from "zod";
import type { RunLog } from "../log.ts";
import { pruneCheckpoints, runCrashSafe } from "../workflow/runner.ts";
import { assertFixBranch, assertTargetAllowed, fixBranchOf, sonarOrganizationOf, type FixerConfig, type FixerTarget } from "./config.ts";
import { lastLines, redact, type Exec, type ExecResult } from "./exec.ts";
import type { CheckRun, FixerGitHub, PullRequest } from "./github.ts";
import { FIX_LABEL, prMarkerLine, readGateMarker, withGateMarker, withPrMarker, type GateMarker } from "./marker.ts";
import {
  conditionText,
  effortMinutes,
  fetchGateStatus,
  fetchPullRequestIssues,
  fetchRuleText,
  fetchSonarIssues,
  fileOfComponent,
  selectCandidates,
  type GateStatus,
  type SonarFetch,
} from "./sonar.ts";
import { fileFixerState, pickSchema, type FixerState, type FixPick, type IssueState } from "./state.ts";
import { parseTirionResult, promptFor, retryPromptFor, tirionArgs } from "./tirion.ts";

/**
 * The Fixer's tick, an Omega workflow `fixer-tick` of five tool steps in a row:
 * `gate-watcher` → `sonar-scout` → `tirion-worker` → `change-checker` → `publisher`.
 *
 * Each step goes by `state.json`, never by what an earlier run of the same step did in memory, so a
 * step that was in flight when the process died runs again from its start and does the same thing:
 * the scout keeps the picks of its own tick, the worker re-runs Tirion only for issues still
 * `picked` (from a clean worktree), the checker looks only at `fixed` issues it has not checked,
 * and the publisher commits once, pushes the same commit and reuses a PR that exists for the branch.
 *
 * A dry run (the flag, or no `FIXER_GITHUB_TOKEN`) reads SonarCloud and writes nothing: no state,
 * no clone, no Tirion run, no push, no PR. The run log says what each step would do.
 */

export const FIXER_WORKFLOW_ID = "fixer-tick";
export const FIXER_STEPS = {
  gateWatcher: "gate-watcher",
  scout: "sonar-scout",
  worker: "tirion-worker",
  checker: "change-checker",
  publisher: "publisher",
} as const;
const INPUT = "input";
const FINAL = "final";
export { FIX_LABEL };
/** On a PR whose gate and checks passed when `autoMerge` is off: a person merges it. */
export const READY_LABEL = "night-shift-fix:ready";
const COMMAND_TIMEOUT_MS = 10 * 60_000;
/** An issue whose fix was tried this often without a PR is given up. */
const MAX_ATTEMPTS = 3;

export interface FixerDeps {
  readonly config: FixerConfig;
  readonly dataDir: string;
  readonly log: RunLog;
  /** No push, no PR, no state, no Tirion. */
  readonly dryRun: boolean;
  /** `FIXER_GITHUB_TOKEN`, `SONAR_TOKEN` and the environment the programs run in. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly sonarFetch: SonarFetch;
  /** git, the lint and test commands. */
  readonly exec: Exec;
  /** Only `tirion`. */
  readonly tirion: Exec;
  /** The writer for a repository, or undefined without a token. */
  readonly github: (repo: string) => FixerGitHub | undefined;
}

export interface FixerTickRef {
  readonly id: string;
  readonly now: string;
}

const tickSchema = z.object({ id: z.string(), now: z.string() });
const scoutOutputSchema = z.object({ dryRun: z.boolean(), picks: z.array(pickSchema), skipped: z.record(z.string(), z.number()).default({}) });
const stepsInputSchema = z.object({
  [INPUT]: tickSchema,
  [FIXER_STEPS.scout]: z.object({ content: scoutOutputSchema }),
});

export interface IssueSummary {
  readonly key: string;
  readonly status: string;
  readonly pr?: number;
  readonly reason?: string;
}

const summarySchema = z.object({
  dryRun: z.boolean(),
  picked: z.int(),
  fixed: z.int(),
  rejected: z.int(),
  prs: z.int(),
  issues: z.array(z.object({ key: z.string(), status: z.string(), pr: z.int().optional(), reason: z.string().optional() })),
});
export type FixerTickSummary = z.infer<typeof summarySchema>;

function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

function splitCommand(command: string): string[] {
  return command.split(/\s+/).filter((part) => part !== "");
}

// --- the pieces the steps share ---

/** The setup command failed: not the fix's fault, so the issue is tried again next tick. */
export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

class StepContext {
  readonly state: FixerState;
  readonly token: string | undefined;
  /** The environment programs run in: the process's, without the GitHub token. */
  readonly cleanEnv: Record<string, string | undefined>;

  readonly deps: FixerDeps;

  constructor(deps: FixerDeps) {
    this.deps = deps;
    this.state = fileFixerState(deps.dataDir);
    this.token = deps.env.FIXER_GITHUB_TOKEN?.trim() === "" ? undefined : deps.env.FIXER_GITHUB_TOKEN?.trim();
    this.cleanEnv = Object.fromEntries(Object.entries(deps.env).filter(([name, value]) => name !== "FIXER_GITHUB_TOKEN" && value !== undefined));
  }

  get log(): RunLog {
    return this.deps.log;
  }

  /** The text without the token, for the log and the state. */
  safe(text: string): string {
    return redact(text, [this.token, this.deps.env.SONAR_TOKEN]);
  }

  target(pick: FixPick): FixerTarget {
    const target = this.deps.config.targets[pick.targetIndex];
    if (target?.repo !== pick.repo) {
      throw new Error(`pick ${pick.key} does not belong to a configured target`);
    }
    assertTargetAllowed(this.deps.config, target);
    return target;
  }

  repoDir(repo: string): string {
    return join(this.deps.dataDir, "repos", repo.replace("/", "__"));
  }

  worktreeDir(repo: string, branch: string): string {
    return join(this.deps.dataDir, "worktrees", repo.replace("/", "__"), branch.slice("night-shift/".length));
  }

  /** Environment for git commands that talk to GitHub: a credential helper script, never the token in argv or a URL. */
  gitNetworkEnv(): Record<string, string | undefined> {
    if (this.token === undefined) {
      return { ...this.cleanEnv, GIT_TERMINAL_PROMPT: "0" };
    }
    const dir = join(this.deps.dataDir, "bin");
    const script = join(dir, "askpass.sh");
    mkdirSync(dir, { recursive: true });
    writeFileSync(script, '#!/bin/sh\ncase "$1" in\n  Username*) echo x-access-token ;;\n  *) printf "%s\\n" "$FIXER_GITHUB_TOKEN" ;;\nesac\n');
    chmodSync(script, 0o700);
    return { ...this.cleanEnv, GIT_ASKPASS: script, GIT_TERMINAL_PROMPT: "0", FIXER_GITHUB_TOKEN: this.token };
  }

  async git(cwd: string | undefined, args: readonly string[], network = false): Promise<ExecResult> {
    const env = network ? this.gitNetworkEnv() : this.cleanEnv;
    return this.deps.exec("git", ["-c", "credential.helper=", ...args], {
      ...(cwd === undefined ? {} : { cwd }),
      env,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
  }

  /** Like `git`, but a failure throws with the redacted error text. */
  async gitOk(cwd: string | undefined, args: readonly string[], network = false): Promise<string> {
    const result = await this.git(cwd, args, network);
    if (result.code !== 0) {
      throw new Error(`git ${args[0] ?? ""} failed (${String(result.code)}): ${this.safe(lastLines(result.stderr || result.stdout, 5))}`);
    }
    return result.stdout;
  }

  async prepareWorktree(target: FixerTarget, branch: string): Promise<string> {
    const repoDir = this.repoDir(target.repo);
    const worktree = this.worktreeDir(target.repo, branch);
    if (existsSync(join(repoDir, ".git"))) {
      await this.gitOk(repoDir, ["fetch", "origin", "--prune"], true);
    } else {
      mkdirSync(join(this.deps.dataDir, "repos"), { recursive: true });
      await this.gitOk(undefined, ["clone", `https://github.com/${target.repo}.git`, repoDir], true);
    }
    await this.removeWorktree(target, branch);
    mkdirSync(join(this.deps.dataDir, "worktrees", target.repo.replace("/", "__")), { recursive: true });
    await this.gitOk(repoDir, ["worktree", "add", "-B", branch, worktree, `origin/${target.baseBranch}`]);
    await this.setup(target, worktree);
    return worktree;
  }

  /** The target's `setupCommand` in the worktree, with a shared npm cache. Throws a `SetupError` with the last 30 lines on failure. */
  async setup(target: FixerTarget, worktree: string): Promise<void> {
    if (target.setupCommand === undefined) {
      return;
    }
    const cache = join(this.deps.dataDir, "npm-cache");
    mkdirSync(cache, { recursive: true });
    const [command = "", ...args] = splitCommand(target.setupCommand);
    const run = await this.deps.exec(command, args, {
      cwd: worktree,
      env: { ...this.cleanEnv, npm_config_cache: cache },
      timeoutMs: target.setupTimeoutSeconds * 1000,
    });
    if (run.code !== 0) {
      const output = lastLines([run.stdout, run.stderr].filter((text) => text !== "").join("\n"), 30);
      throw new SetupError(`setup command failed (${run.timedOut === true ? "timed out" : String(run.code)}):\n${this.safe(output)}`);
    }
  }

  /** A worktree on the branch as it is on GitHub (the first fix, already pushed), for a retry. */
  async prepareRetryWorktree(target: FixerTarget, branch: string): Promise<string> {
    assertFixBranch(branch, target.baseBranch);
    const repoDir = this.repoDir(target.repo);
    const worktree = this.worktreeDir(target.repo, branch);
    if (existsSync(join(repoDir, ".git"))) {
      await this.gitOk(repoDir, ["fetch", "origin", "--prune"], true);
    } else {
      mkdirSync(join(this.deps.dataDir, "repos"), { recursive: true });
      await this.gitOk(undefined, ["clone", `https://github.com/${target.repo}.git`, repoDir], true);
    }
    await this.removeWorktree(target, branch);
    mkdirSync(join(this.deps.dataDir, "worktrees", target.repo.replace("/", "__")), { recursive: true });
    await this.gitOk(repoDir, ["worktree", "add", "-B", branch, worktree, `origin/${branch}`]);
    await this.setup(target, worktree);
    return worktree;
  }

  async removeWorktree(target: FixerTarget, branch: string): Promise<void> {
    const repoDir = this.repoDir(target.repo);
    const worktree = this.worktreeDir(target.repo, branch);
    await this.git(repoDir, ["worktree", "remove", "--force", worktree]);
    rmSync(worktree, { recursive: true, force: true });
    await this.git(repoDir, ["worktree", "prune"]);
  }
}

// --- step 0: gate-watcher ---

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]);

function without(entry: IssueState, key: "retry" | "checked"): IssueState {
  const { retry, checked, ...rest } = entry;
  return { ...rest, ...(key === "checked" || checked === undefined ? {} : { checked }), ...(key === "retry" || retry === undefined ? {} : { retry }) };
}

interface Verdict {
  readonly kind: "waiting" | "passed" | "failed";
  readonly conditions: string[];
  readonly failedChecks: CheckRun[];
}

/** Reads the checks of the head commit and SonarCloud's gate and says whether to wait, merge or retry. */
function judge(runs: readonly CheckRun[], gateCheckName: string, sonar: GateStatus | undefined): Verdict {
  const gateRun = runs.find((run) => run.name === gateCheckName);
  if (gateRun === undefined || runs.some((run) => run.status !== "completed")) {
    return { kind: "waiting", conditions: [], failedChecks: [] };
  }
  const failedChecks = runs.filter((run) => FAILED_CONCLUSIONS.has(run.conclusion ?? ""));
  const sonarConditions = (sonar?.conditions ?? []).filter((condition) => condition.status === "ERROR").map(conditionText);
  const gateFailed = FAILED_CONCLUSIONS.has(gateRun.conclusion ?? "") || sonar?.status === "ERROR";
  if (!gateFailed && failedChecks.length === 0) {
    return { kind: "passed", conditions: [], failedChecks: [] };
  }
  const conditions = [
    ...sonarConditions,
    ...failedChecks.filter((run) => run !== gateRun || sonarConditions.length === 0).map((run) => `check ${run.name} failed`),
  ];
  return { kind: "failed", conditions: conditions.length === 0 ? ["the quality gate failed"] : conditions, failedChecks };
}

async function gateWatcher(ctx: StepContext, tick: FixerTickRef): Promise<JsonValue> {
  const { deps, state, log } = ctx;
  const results: { key: string; outcome: string }[] = [];
  // A worktree kept for a look after a failed Tirion run lives for one tick.
  for (const entry of state.all()) {
    if (entry.worktreeKept !== undefined && entry.worktreeKept !== tick.id && !deps.dryRun) {
      try {
        await ctx.removeWorktree(ctx.target(entry.pick), entry.branch);
        state.put(Object.fromEntries(Object.entries(entry).filter(([name]) => name !== "worktreeKept")) as IssueState);
      } catch (error) {
        log.warn("fixer.worktree_cleanup_failed", { tickId: tick.id, key: entry.key, error: ctx.safe(error instanceof Error ? error.message : String(error)) });
      }
    }
  }
  const watching = state.all().filter((entry) => entry.pr !== undefined && (entry.status === "pr-open" || (entry.status === "rejected" && entry.retry !== undefined)));
  for (const entry of watching) {
    if (deps.dryRun) {
      log.info("fixer.would_watch_gate", { tickId: tick.id, key: entry.key, pr: entry.pr });
      continue;
    }
    try {
      const target = ctx.target(entry.pick);
      const github = deps.github(target.repo);
      if (github === undefined) {
        log.warn("fixer.gate.no_token", { tickId: tick.id, key: entry.key });
        continue;
      }
      assertFixBranch(entry.branch, target.baseBranch);
      const outcome = await watchOne(ctx, tick, entry, target, github);
      results.push({ key: entry.key, outcome });
      log.info("fixer.gate", { tickId: tick.id, key: entry.key, pr: entry.pr, outcome });
    } catch (error) {
      log.error("fixer.gate.failed", { tickId: tick.id, key: entry.key, error: ctx.safe(error instanceof Error ? error.message : String(error)) });
    }
  }
  return json({ results });
}

/** The gate marker in the PR body, changed only when it differs. A body that cannot be written does not stop the watcher. */
async function writeGate(ctx: StepContext, github: FixerGitHub, pull: PullRequest, marker: GateMarker): Promise<void> {
  const current = readGateMarker(pull.body);
  if (JSON.stringify(current) === JSON.stringify(marker)) {
    return;
  }
  try {
    await github.setBody(pull.number, withGateMarker(pull.body, marker));
  } catch (error) {
    ctx.log.warn("fixer.gate.body_failed", { pr: pull.number, error: ctx.safe(error instanceof Error ? error.message : String(error)) });
  }
}

async function watchOne(ctx: StepContext, tick: FixerTickRef, entry: IssueState, target: FixerTarget, github: FixerGitHub): Promise<string> {
  const { deps, state } = ctx;
  const number = entry.pr ?? 0;
  const pull = await github.getPull(number);
  const attempt = Math.max(1, entry.attempts);

  // A merge or close that already happened (by a person, or by an earlier run that died before it wrote the state).
  if (pull.merged) {
    const gatePassed = entry.gate?.result === "merging" || entry.gate?.result === "passed";
    state.update(entry.key, {
      status: "merged",
      gate: { result: "passed", conditions: [] },
      reasons: [...entry.reasons, gatePassed ? "merged, gate passed" : "merged by a person"],
    });
    await ctx.removeWorktree(target, entry.branch);
    return "merged";
  }
  if (pull.state === "closed") {
    const ours = entry.gate?.result === "closing";
    state.update(entry.key, { status: ours ? "closed-needs-human" : "closed-by-human", reasons: [...entry.reasons, ours ? "closed by Night Shift" : "closed by a person"] });
    await ctx.removeWorktree(target, entry.branch);
    return ours ? "closed-needs-human" : "closed-by-human";
  }
  if (entry.status === "rejected") {
    // The retry's checks failed: there is nothing to push, the first fix does not pass.
    return closeForHuman(ctx, entry, pull, github, `the retry could not be completed (${oneLine(entry.reasons.at(-1) ?? "rejected").slice(0, 300)})`, entry.gate?.conditions ?? []);
  }

  const runs = await github.listCheckRuns(pull.headSha);
  let sonar: GateStatus | undefined;
  try {
    sonar = await fetchGateStatus(deps.sonarFetch, target.sonarProject, number, deps.env.SONAR_TOKEN);
  } catch (error) {
    ctx.log.warn("fixer.gate.sonar_failed", { tickId: tick.id, key: entry.key, error: ctx.safe(error instanceof Error ? error.message : String(error)) });
  }
  const verdict = judge(runs, target.gateCheckName, sonar);

  if (verdict.kind === "waiting") {
    if (entry.gate?.result !== "waiting" || entry.gate.sha !== pull.headSha) {
      state.update(entry.key, { gate: { result: "waiting", sha: pull.headSha, conditions: [] } });
      await writeGate(ctx, github, pull, { result: "waiting", attempt, conditions: [] });
    }
    return "waiting for gate";
  }

  if (verdict.kind === "passed") {
    if (!target.autoMerge) {
      if (entry.gate?.result !== "ready" || entry.gate.sha !== pull.headSha) {
        await github.addLabels(number, [READY_LABEL]);
        state.update(entry.key, { gate: { result: "ready", sha: pull.headSha, conditions: [] } });
        await writeGate(ctx, github, pull, { result: "ready", attempt, conditions: [] });
      }
      return "ready";
    }
    state.update(entry.key, { gate: { result: "merging", sha: pull.headSha, conditions: [] } });
    await writeGate(ctx, github, pull, { result: "passed", attempt, conditions: [] });
    const merged = await github.merge(number, { sha: pull.headSha });
    if (!merged.merged) {
      ctx.log.warn("fixer.gate.merge_refused", { tickId: tick.id, key: entry.key, pr: number });
      return "merge refused";
    }
    state.update(entry.key, { status: "merged", gate: { result: "passed", sha: pull.headSha, conditions: [] }, reasons: [...entry.reasons, "merged, gate passed"] });
    await ctx.removeWorktree(target, entry.branch);
    return "merged";
  }

  // The gate or the tests failed.
  const session = entry.sessions.at(-1);
  if (entry.attempts < target.maxAttempts && session !== undefined) {
    return retry(ctx, tick, entry, target, github, pull, verdict, session);
  }
  const times = entry.attempts <= 1 ? "" : entry.attempts === 2 ? " twice" : ` ${String(entry.attempts)} times`;
  return closeForHuman(ctx, entry, pull, github, `the quality gate failed${times}: ${verdict.conditions.join("; ")}`, verdict.conditions);
}

async function closeForHuman(ctx: StepContext, entry: IssueState, pull: PullRequest, github: FixerGitHub, why: string, conditions: readonly string[]): Promise<string> {
  const target = ctx.target(entry.pick);
  const attempt = Math.max(1, entry.attempts);
  const text = ctx.safe(why);
  // Written before the act: a rerun that finds the PR closed knows Night Shift closed it.
  ctx.state.update(entry.key, { gate: { result: "closing", conditions: [...conditions] } });
  await github.close(pull.number, { body: withGateMarker(pull.body, { result: "closed", attempt, conditions: conditions.map((condition) => ctx.safe(condition)) }) });
  await github.comment(pull.number, `Closed by Night Shift: ${text}. Needs a human.`);
  ctx.state.update(entry.key, {
    status: "closed-needs-human",
    gate: { result: "closed", conditions: [...conditions] },
    reasons: [...entry.reasons, oneLine(text).slice(0, 300)],
  });
  await ctx.removeWorktree(target, entry.branch);
  return "closed-needs-human";
}

async function retry(
  ctx: StepContext,
  tick: FixerTickRef,
  entry: IssueState,
  target: FixerTarget,
  github: FixerGitHub,
  pull: PullRequest,
  verdict: Verdict,
  session: string,
): Promise<string> {
  const { deps, state, log } = ctx;
  let sonarIssues: string[] = [];
  try {
    const found = await fetchPullRequestIssues(deps.sonarFetch, target.sonarProject, pull.number, deps.env.SONAR_TOKEN);
    sonarIssues = found
      .slice(0, 20)
      .map((issue) => oneLine(`${issue.rule} ${fileOfComponent(issue.component)}${issue.line === undefined ? "" : `:${String(issue.line)}`}: ${issue.message}`));
  } catch (error) {
    log.warn("fixer.gate.sonar_issues_failed", { tickId: tick.id, key: entry.key, error: ctx.safe(error instanceof Error ? error.message : String(error)) });
  }
  const failed = verdict.conditions.join("; ");
  const attempt = entry.attempts + 1;
  const checks = verdict.failedChecks.map((run) => oneLine(`${run.name}: ${run.output ?? run.conclusion ?? "failed"}`));
  const promptDir = join(deps.dataDir, "prompts");
  mkdirSync(promptDir, { recursive: true });
  const promptFile = join(promptDir, `${entry.branch.slice("night-shift/".length)}-attempt${String(attempt)}.md`);
  writeFileSync(promptFile, ctx.safe(retryPromptFor({ attempt, failed: verdict.conditions, sonarIssues, checks }, target.testCommand)));

  const worktree = await ctx.prepareRetryWorktree(target, entry.branch);
  log.info("fixer.tirion.resuming", { tickId: tick.id, key: entry.key, branch: entry.branch, session, attempt });
  const run = await deps.tirion("tirion", tirionArgs(promptFile, deps.config.tirion, session), {
    cwd: worktree,
    env: ctx.cleanEnv,
    timeoutMs: (deps.config.tirion.timeoutSeconds + 120) * 1000,
  });
  const outcome = parseTirionResult(run.stdout, run.stderr);
  log.info("fixer.tirion.finished", { tickId: tick.id, key: entry.key, code: run.code, status: outcome.status, session: outcome.sessionId, cost: outcome.cost, attempt });
  const cost = entry.cost + outcome.cost;
  if (run.code !== 0) {
    state.update(entry.key, { attempts: attempt, cost });
    const why = run.timedOut === true ? "tirion timed out" : `tirion exited with ${String(run.code)}`;
    return closeForHuman(ctx, { ...entry, attempts: attempt }, pull, github, `the quality gate failed: ${failed}, and the retry did not run (${why})`, verdict.conditions);
  }
  const sessions = outcome.sessionId === undefined || entry.sessions.includes(outcome.sessionId) ? entry.sessions : [...entry.sessions, outcome.sessionId];
  // Back to `fixed`, unchecked: the checker and the publisher below finish it, and do the same after a crash.
  state.put({
    ...without(entry, "checked"),
    status: "fixed",
    attempts: attempt,
    sessions,
    cost,
    retry: { attempt, failed },
    gate: { result: "retrying", conditions: verdict.conditions },
  });
  await writeGate(ctx, github, pull, { result: "retrying", attempt, conditions: verdict.conditions.map((condition) => ctx.safe(condition)) });
  return "retrying";
}

// --- step 1: sonar-scout ---

async function scout(ctx: StepContext, tick: FixerTickRef): Promise<JsonValue> {
  const { deps, state, log } = ctx;
  const day = tick.now.slice(0, 10);
  const picks: FixPick[] = [];
  const skipped: Record<string, number> = {};
  const skip = (reason: string, count = 1): void => {
    skipped[reason] = (skipped[reason] ?? 0) + count;
  };

  for (const [targetIndex, target] of deps.config.targets.entries()) {
    assertTargetAllowed(deps.config, target);
    const github = deps.github(target.repo);
    // What an earlier run of this step in this tick already picked (the process died in the middle).
    const existing = deps.dryRun ? [] : state.forTick(target.repo, tick.id);
    picks.push(...existing.map((entry) => entry.pick));
    // Work an earlier tick left half done (a PR that could not be opened, a run that was abandoned): finish it first.
    const leftovers = deps.dryRun ? [] : state.unfinished(target.repo, tick.id);
    for (const entry of leftovers) {
      if (entry.attempts >= MAX_ATTEMPTS) {
        state.update(entry.key, { status: "rejected", reasons: [...entry.reasons, `gave up after ${String(entry.attempts)} attempts`] });
      } else {
        picks.push(entry.pick);
      }
    }
    const doneToday = state.pickedOn(target.repo, day, tick.id);
    const room = Math.max(0, target.maxPerNight - doneToday - existing.length);
    if (room === 0) {
      log.info("fixer.scout.full", { tickId: tick.id, repo: target.repo, doneToday: doneToday + existing.length, maxPerNight: target.maxPerNight });
      continue;
    }

    let issues;
    try {
      issues = await fetchSonarIssues(deps.sonarFetch, target, deps.env.SONAR_TOKEN);
    } catch (error) {
      log.error("fixer.scout.sonar_failed", { tickId: tick.id, repo: target.repo, error: ctx.safe(error instanceof Error ? error.message : String(error)) });
      continue;
    }
    const usedFiles = new Set([...existing, ...leftovers].map((entry) => entry.pick.file));
    const open = issues.filter((issue) => !usedFiles.has(fileOfComponent(issue.component)));
    const candidates = selectCandidates(open, target, (key) => state.get(key) !== undefined);
    skip("filtered", issues.length - candidates.length);

    let taken = 0;
    for (const { issue, file, effort } of candidates) {
      if (taken >= room) {
        break;
      }
      const branch = fixBranchOf(issue.key);
      if (github !== undefined) {
        try {
          if ((await github.listPullsByHead(branch, "open")).length > 0) {
            skip("open-pr");
            continue;
          }
        } catch (error) {
          log.warn("fixer.scout.pr_check_failed", { tickId: tick.id, key: issue.key, error: ctx.safe(error instanceof Error ? error.message : String(error)) });
          skip("pr-check-failed");
          continue;
        }
      }
      const rule = await fetchRuleText(deps.sonarFetch, issue.rule, deps.env.SONAR_TOKEN, undefined, sonarOrganizationOf(target));
      const pick: FixPick = {
        key: issue.key,
        repo: target.repo,
        targetIndex,
        rule: issue.rule,
        ruleName: rule.name,
        description: rule.description,
        severity: issue.severity,
        file,
        ...(issue.line === undefined ? {} : { line: issue.line }),
        message: oneLine(issue.message),
        effort: effortMinutes(issue.effort) ?? effort,
      };
      if (!deps.dryRun) {
        state.put({
          key: pick.key,
          repo: pick.repo,
          status: "picked",
          branch,
          attempts: 0,
          sessions: [],
          cost: 0,
          reasons: [],
          pickedAt: tick.now,
          pickedTick: tick.id,
          pick,
        });
      }
      picks.push(pick);
      taken += 1;
    }
    log.info("fixer.scout.done", { tickId: tick.id, repo: target.repo, found: issues.length, candidates: candidates.length, picked: taken + existing.length });
  }
  for (const pick of picks) {
    log.info(deps.dryRun ? "fixer.would_pick" : "fixer.picked", { tickId: tick.id, key: pick.key, rule: pick.rule, file: pick.file, line: pick.line });
  }
  return json({ dryRun: deps.dryRun, picks, skipped });
}

// --- step 2: tirion-worker ---

async function worker(ctx: StepContext, tick: FixerTickRef, picks: readonly FixPick[]): Promise<JsonValue> {
  const { deps, state, log } = ctx;
  const results: { key: string; status: string }[] = [];
  for (const pick of picks) {
    const target = ctx.target(pick);
    const branch = fixBranchOf(pick.key);
    const entry = state.get(pick.key);
    if (deps.dryRun) {
      log.info("fixer.would_run_tirion", { tickId: tick.id, key: pick.key, branch, model: deps.config.tirion.model });
      continue;
    }
    if (entry?.status !== "picked" && entry?.status !== "setup-failed") {
      results.push({ key: pick.key, status: entry?.status ?? "missing" });
      continue;
    }
    assertFixBranch(branch, target.baseBranch);
    state.update(pick.key, { attempts: entry.attempts + 1, status: "picked" });
    try {
      const worktree = await ctx.prepareWorktree(target, branch);
      const promptDir = join(deps.dataDir, "prompts");
      mkdirSync(promptDir, { recursive: true });
      const promptFile = join(promptDir, `${branch.slice("night-shift/".length)}.md`);
      writeFileSync(promptFile, promptFor(pick, target.testCommand));
      log.info("fixer.tirion.started", { tickId: tick.id, key: pick.key, branch });
      const run = await deps.tirion("tirion", tirionArgs(promptFile, deps.config.tirion), {
        cwd: worktree,
        env: ctx.cleanEnv,
        timeoutMs: (deps.config.tirion.timeoutSeconds + 120) * 1000,
      });
      const outcome = parseTirionResult(run.stdout, run.stderr);
      const sessions = outcome.sessionId === undefined ? entry.sessions : [...entry.sessions, outcome.sessionId];
      const base = { sessions, cost: entry.cost + outcome.cost, ...(outcome.status === undefined ? {} : { tirionStatus: outcome.status }) };
      log.info("fixer.tirion.finished", { tickId: tick.id, key: pick.key, code: run.code, status: outcome.status, session: outcome.sessionId, cost: outcome.cost });
      if (run.code === 0) {
        state.update(pick.key, { ...base, status: "fixed" });
        results.push({ key: pick.key, status: "fixed" });
      } else {
        const exit = run.timedOut === true ? "tirion timed out" : `tirion exited with ${String(run.code)}`;
        const why = ctx.safe(outcome.summary === "" ? exit : `${exit}: ${outcome.summary}`);
        log.warn("fixer.tirion.failed", { tickId: tick.id, key: pick.key, code: run.code, status: outcome.status, session: outcome.sessionId, summary: ctx.safe(outcome.summary), worktree });
        // The worktree stays for one tick (the next gate-watcher removes it), so the reason can be looked at.
        state.update(pick.key, { ...base, status: "rejected", reasons: [...entry.reasons, why], tirionSummary: ctx.safe(outcome.summary), worktreeKept: tick.id });
        results.push({ key: pick.key, status: "rejected" });
      }
    } catch (error) {
      if (error instanceof SetupError) {
        log.error("fixer.setup_failed", { tickId: tick.id, key: pick.key, error: error.message });
        state.update(pick.key, { status: "setup-failed", reasons: [...entry.reasons, oneLine(error.message).slice(0, 300)] });
        await ctx.removeWorktree(target, branch);
        results.push({ key: pick.key, status: "setup-failed" });
        continue;
      }
      const why = `worker failed: ${ctx.safe(error instanceof Error ? error.message : String(error))}`;
      log.error("fixer.worker.failed", { tickId: tick.id, key: pick.key, error: why });
      state.update(pick.key, { status: "rejected", reasons: [...entry.reasons, why] });
      results.push({ key: pick.key, status: "rejected" });
    }
  }
  return json({ results });
}

// --- step 3: change-checker ---

interface Numstat {
  readonly files: string[];
  readonly lines: number;
}

function parseNumstat(text: string): Numstat {
  const files: string[] = [];
  let lines = 0;
  for (const row of text.split("\n")) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(row);
    if (match !== null) {
      files.push(match[3] ?? "");
      lines += (match[1] === "-" ? 0 : Number(match[1])) + (match[2] === "-" ? 0 : Number(match[2]));
    }
  }
  return { files, lines };
}

function underPaths(file: string, allowed: readonly string[]): boolean {
  return !file.split("/").includes("..") && !file.startsWith("/") && allowed.some((prefix) => (prefix.endsWith("/") ? file.startsWith(prefix) : file === prefix || file.startsWith(`${prefix}/`)));
}

async function checker(ctx: StepContext, tick: FixerTickRef, picks: readonly FixPick[]): Promise<JsonValue> {
  const { deps, state, log } = ctx;
  const results: { key: string; ok: boolean; reason?: string }[] = [];
  for (const pick of picks) {
    const target = ctx.target(pick);
    const branch = fixBranchOf(pick.key);
    if (deps.dryRun) {
      log.info("fixer.would_check", { tickId: tick.id, key: pick.key, maxFiles: target.maxFilesChanged, maxLines: target.maxLinesChanged });
      continue;
    }
    const entry = state.get(pick.key);
    if (entry?.status !== "fixed" || entry.checked !== undefined) {
      continue;
    }
    const worktree = ctx.worktreeDir(target.repo, branch);
    const reject = async (reason: string): Promise<void> => {
      log.warn("fixer.rejected", { tickId: tick.id, key: pick.key, reason: oneLine(reason).slice(0, 300) });
      state.update(pick.key, { status: "rejected", reasons: [...entry.reasons, ctx.safe(reason)] });
      await ctx.removeWorktree(target, branch);
      results.push({ key: pick.key, ok: false, reason });
    };
    try {
      const base = `origin/${target.baseBranch}`;
      // Staged, so that files Tirion created are part of the diff.
      await ctx.gitOk(worktree, ["add", "-A"]);
      const { files, lines } = parseNumstat(await ctx.gitOk(worktree, ["diff", "--cached", "--numstat", "--no-renames", base]));
      if (files.length === 0) {
        await reject("nothing changed");
        continue;
      }
      const outside = files.filter((file) => !underPaths(file, target.allowedPaths));
      if (outside.length > 0) {
        await reject(`files outside allowedPaths: ${outside.slice(0, 5).join(", ")}`);
        continue;
      }
      if (files.length > target.maxFilesChanged) {
        await reject(`${String(files.length)} files changed, the limit is ${String(target.maxFilesChanged)}`);
        continue;
      }
      if (lines > target.maxLinesChanged) {
        await reject(`${String(lines)} lines changed, the limit is ${String(target.maxLinesChanged)}`);
        continue;
      }
      const present = (await ctx.gitOk(worktree, ["diff", "--cached", "--name-only", "--diff-filter=d", "--no-renames", base]))
        .split("\n")
        .filter((file) => file !== "");
      let lint = "skipped";
      if (target.lintCommand !== undefined && present.length > 0) {
        const [command = "", ...args] = splitCommand(target.lintCommand);
        const run = await deps.exec(command, [...args, ...present], { cwd: worktree, env: ctx.cleanEnv, timeoutMs: COMMAND_TIMEOUT_MS });
        if (run.code !== 0) {
          await reject(`lint failed:\n${lastLines([run.stdout, run.stderr].filter((text) => text !== "").join("\n"), 30)}`);
          continue;
        }
        lint = "passed";
      }
      let test = "skipped";
      if (target.testCommand !== undefined) {
        const [command = "", ...args] = splitCommand(target.testCommand);
        const run = await deps.exec(command, args, { cwd: worktree, env: ctx.cleanEnv, timeoutMs: COMMAND_TIMEOUT_MS });
        if (run.code !== 0) {
          await reject(`tests failed:\n${lastLines([run.stdout, run.stderr].filter((text) => text !== "").join("\n"), 30)}`);
          continue;
        }
        test = "passed";
      }
      const diffstat = (await ctx.gitOk(worktree, ["diff", "--cached", "--stat", "--no-renames", base])).trimEnd();
      state.update(pick.key, { checked: { files, lines, diffstat, lint, test } });
      log.info("fixer.checked", { tickId: tick.id, key: pick.key, files: files.length, lines, lint, test });
      results.push({ key: pick.key, ok: true });
    } catch (error) {
      await reject(`check failed: ${ctx.safe(error instanceof Error ? error.message : String(error))}`);
    }
  }
  return json({ results });
}

// --- step 4: publisher ---

export function prBody(entry: IssueState, pick: FixPick, target: FixerTarget): string {
  const checked = entry.checked;
  const session = entry.sessions.at(-1) ?? "unknown";
  return [
    `## What SonarQube said`,
    ``,
    `- Rule: \`${pick.rule}\`${pick.ruleName === "" ? "" : ` (${pick.ruleName})`}, ${pick.severity}`,
    `- Location: \`${pick.file}${pick.line === undefined ? "" : `:${String(pick.line)}`}\``,
    `- Message: ${pick.message}`,
    `- Issue: https://sonarcloud.io/project/issues?id=${encodeURIComponent(target.sonarProject)}&open=${encodeURIComponent(pick.key)}`,
    ``,
    `## What Tirion changed`,
    ``,
    "```",
    checked?.diffstat ?? "(no diffstat)",
    "```",
    ``,
    `## Checks`,
    ``,
    `- Lint: ${checked?.lint ?? "not run"}`,
    `- Tests: ${checked?.test ?? "not run"}`,
    ``,
    `Tirion session: \`${session}\`, cost: $${entry.cost.toFixed(2)}`,
    ``,
    prMarkerLine({ issueKey: pick.key, rule: pick.rule, session, attempt: 1 }),
    ``,
  ].join("\n");
}

/** After a retry's push: say what happened on the same PR and hand it back to the gate watcher. */
async function publishRetry(
  ctx: StepContext,
  tick: FixerTickRef,
  entry: IssueState,
  retryInfo: { attempt: number; failed: string },
  github: FixerGitHub,
  worktree: string,
  sha: string,
): Promise<void> {
  const number = entry.pr ?? 0;
  const pull = await github.getPull(number);
  if (pull.state !== "open") {
    ctx.state.update(entry.key, pull.merged ? { status: "merged", reasons: [...entry.reasons, "merged by a person"] } : { status: "closed-by-human", reasons: [...entry.reasons, "closed by a person"] });
    return;
  }
  const names = (await ctx.gitOk(worktree, ["diff", "--name-only", "--no-renames", "HEAD~1", "HEAD"])).split("\n").filter((name) => name !== "");
  const changed = names.length === 0 ? "Tirion changed the code" : `Tirion changed ${names.join(", ")}`;
  await github.comment(number, `Attempt ${String(retryInfo.attempt)}: ${ctx.safe(retryInfo.failed)} → ${ctx.safe(changed)}`);
  const session = entry.sessions.at(-1) ?? "unknown";
  const body = withGateMarker(withPrMarker(pull.body, { attempt: retryInfo.attempt, session }), { result: "waiting", attempt: retryInfo.attempt, conditions: [] });
  try {
    await github.setBody(number, body);
  } catch (error) {
    ctx.log.warn("fixer.publish.body_failed", { tickId: tick.id, key: entry.key, error: ctx.safe(error instanceof Error ? error.message : String(error)) });
  }
  ctx.state.put({ ...without(entry, "retry"), status: "pr-open", gate: { result: "waiting", sha, conditions: [] } });
  ctx.log.info("fixer.pr_retried", { tickId: tick.id, key: entry.key, pr: number, attempt: retryInfo.attempt, sha });
}

async function publisher(ctx: StepContext, tick: FixerTickRef, picks: readonly FixPick[]): Promise<JsonValue> {
  const { deps, state, log } = ctx;
  for (const pick of picks) {
    const target = ctx.target(pick);
    const branch = fixBranchOf(pick.key);
    const retrying = state.get(pick.key)?.retry;
    const subject = oneLine(`fix(sonar): ${pick.rule} in ${pick.file}${retrying === undefined ? "" : ` (attempt ${String(retrying.attempt)})`}`);
    if (deps.dryRun) {
      log.info("fixer.would_publish", { tickId: tick.id, key: pick.key, branch, base: target.baseBranch, title: subject });
      continue;
    }
    const entry = state.get(pick.key);
    const github = deps.github(target.repo);
    if (entry?.status !== "fixed" || entry.checked === undefined) {
      continue;
    }
    if (github === undefined) {
      log.warn("fixer.publish.no_token", { tickId: tick.id, key: pick.key });
      continue;
    }
    assertFixBranch(branch, target.baseBranch);
    const worktree = ctx.worktreeDir(target.repo, branch);
    try {
      const ahead = Number((await ctx.gitOk(worktree, ["rev-list", "--count", `origin/${target.baseBranch}..HEAD`])).trim());
      const dirty = (await ctx.gitOk(worktree, ["status", "--porcelain"])).trim() !== "";
      if (!(ahead > 0) || dirty) {
        const session = entry.sessions.at(-1) ?? "unknown";
        await ctx.gitOk(worktree, ["add", "-A"]);
        await ctx.gitOk(worktree, [
          "-c",
          "user.name=Night Shift Fixer",
          "-c",
          "user.email=night-shift@users.noreply.github.com",
          "-c",
          "core.hooksPath=/dev/null",
          "commit",
          "-m",
          subject,
          "-m",
          `Sonar-Issue: ${pick.key}\nTirion-Session: ${session}`,
        ]);
      }
      const sha = (await ctx.gitOk(worktree, ["rev-parse", "HEAD"])).trim();
      await ctx.gitOk(worktree, ["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`], true);
      if (entry.retry !== undefined && entry.pr !== undefined) {
        await publishRetry(ctx, tick, entry, entry.retry, github, worktree, sha);
        continue;
      }
      const found = await github.listPullsByHead(branch, "open");
      const pull = found[0] ?? (await github.createPull({ title: subject, body: prBody(entry, pick, target), head: branch, base: target.baseBranch }));
      await github.addLabels(pull.number, [FIX_LABEL]);
      state.update(pick.key, { status: "pr-open", pr: pull.number });
      log.info("fixer.pr_open", { tickId: tick.id, key: pick.key, pr: pull.number, reused: found.length > 0, sha });
    } catch (error) {
      // Not "rejected": the fix is good and the commit is in the worktree, so the next tick publishes it again.
      log.error("fixer.publish.failed", { tickId: tick.id, key: pick.key, error: ctx.safe(error instanceof Error ? error.message : String(error)) });
    }
  }
  const issues: IssueSummary[] = picks.map((pick) => {
    const entry = state.get(pick.key);
    const reason = entry?.reasons.at(-1);
    return {
      key: pick.key,
      status: deps.dryRun ? "dry-run" : (entry?.status ?? "missing"),
      ...(entry?.pr === undefined ? {} : { pr: entry.pr }),
      ...(reason === undefined || entry?.status !== "rejected" ? {} : { reason: oneLine(reason).slice(0, 200) }),
    };
  });
  return json({
    dryRun: deps.dryRun,
    picked: picks.length,
    fixed: issues.filter((issue) => issue.status === "fixed" || issue.status === "pr-open").length,
    rejected: issues.filter((issue) => issue.status === "rejected").length,
    prs: issues.filter((issue) => issue.status === "pr-open").length,
    issues,
  } satisfies FixerTickSummary);
}

// --- the workflow ---

export interface FixerCrew {
  readonly workflow: AgentWorkflow;
  runTick(tick: FixerTickRef): Promise<{ status: AgentWorkflowRunOutput["status"]; summary?: FixerTickSummary; error?: string; resumed: boolean }>;
}

export function buildFixer(deps: FixerDeps): FixerCrew {
  const ctx = new StepContext(deps);
  const codeStep = (name: string, description: string, execute: (input: JsonObject) => Promise<JsonValue>): ToolDefinition =>
    tool({ name, description, inputSchema: { type: "object", additionalProperties: true }, execute });

  const picksOf = (input: JsonObject) => {
    const nodes = stepsInputSchema.parse(input);
    return { tick: nodes[INPUT], picks: nodes[FIXER_STEPS.scout].content.picks };
  };

  const tools = {
    [FIXER_STEPS.gateWatcher]: codeStep("watch_gate", "Merge, label, retry or close each open Fixer pull request by its quality gate.", (input) => gateWatcher(ctx, tickSchema.parse(input))),
    [FIXER_STEPS.scout]: codeStep("scout_sonar", "Find SonarQube issues the Fixer may work on.", (input) => scout(ctx, tickSchema.parse(input))),
    [FIXER_STEPS.worker]: codeStep("run_tirion", "Have Tirion fix each picked issue in its own worktree.", (input) => {
      const { tick, picks } = picksOf(input);
      return worker(ctx, tick, picks);
    }),
    [FIXER_STEPS.checker]: codeStep("check_changes", "Check each fix's diff, lint and tests.", (input) => {
      const { tick, picks } = picksOf(input);
      return checker(ctx, tick, picks);
    }),
    [FIXER_STEPS.publisher]: codeStep("publish_fixes", "Commit, push and open a pull request for each good fix.", (input) => {
      const { tick, picks } = picksOf(input);
      return publisher(ctx, tick, picks);
    }),
  };

  const { workflow } = defineWorkflow({
    id: FIXER_WORKFLOW_ID,
    name: "Night Shift Fixer tick",
    steps: [
      inputStep(INPUT),
      toolStep(FIXER_STEPS.gateWatcher, tools[FIXER_STEPS.gateWatcher], { inputFrom: INPUT }),
      toolStep(FIXER_STEPS.scout, tools[FIXER_STEPS.scout], { inputFrom: INPUT }),
      toolStep(FIXER_STEPS.worker, tools[FIXER_STEPS.worker], { inputFrom: "nodes" }),
      toolStep(FIXER_STEPS.checker, tools[FIXER_STEPS.checker], { inputFrom: "nodes" }),
      toolStep(FIXER_STEPS.publisher, tools[FIXER_STEPS.publisher], { inputFrom: "nodes" }),
      outputStep(FINAL),
    ],
    edges: [
      workflowEdge(INPUT, FIXER_STEPS.gateWatcher),
      workflowEdge(FIXER_STEPS.gateWatcher, FIXER_STEPS.scout),
      workflowEdge(FIXER_STEPS.scout, FIXER_STEPS.worker),
      workflowEdge(FIXER_STEPS.worker, FIXER_STEPS.checker),
      workflowEdge(FIXER_STEPS.checker, FIXER_STEPS.publisher),
      workflowEdge(FIXER_STEPS.publisher, FINAL),
    ],
  });

  const registry = new ToolRegistry();
  for (const definition of Object.values(tools)) {
    registry.register(definition);
  }
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), tools: registry, modelRetry: false });

  return {
    workflow,
    async runTick(tick) {
      const { run, resumedFrom } = await runCrashSafe({
        runId: tick.id,
        workflow,
        input: { id: tick.id, now: tick.now },
        runner: { runtime, agents: [], journal: false },
        dataDir: deps.dataDir,
        log: deps.log,
      });
      pruneCheckpoints({ dataDir: deps.dataDir, current: tick.id });
      const parsed = run.status === "succeeded" ? z.object({ content: summarySchema }).safeParse(run.output) : undefined;
      const resumed = resumedFrom !== undefined;
      if (parsed?.success === true) {
        deps.log.info("fixer.tick.finished", { tickId: tick.id, resumed, ...parsed.data.content });
        return { status: run.status, summary: parsed.data.content, resumed };
      }
      const error = typeof run.output === "object" && run.output !== null && !Array.isArray(run.output) && typeof run.output.error === "string" ? run.output.error : "no result";
      deps.log.error("fixer.tick.failed", { tickId: tick.id, status: run.status, error });
      return { status: run.status === "succeeded" ? "failed" : run.status, error, resumed };
    },
  };
}

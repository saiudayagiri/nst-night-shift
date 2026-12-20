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
import { assertFixBranch, assertTargetAllowed, fixBranchOf, type FixerConfig, type FixerTarget } from "./config.ts";
import { lastLines, redact, type Exec, type ExecResult } from "./exec.ts";
import type { FixerGitHub } from "./github.ts";
import { effortMinutes, fetchRuleText, fetchSonarIssues, fileOfComponent, selectCandidates, type SonarFetch } from "./sonar.ts";
import { fileFixerState, pickSchema, type FixerState, type FixPick, type IssueState } from "./state.ts";
import { parseTirionResult, promptFor, tirionArgs } from "./tirion.ts";

/**
 * The Fixer's tick, an Omega workflow `fixer-tick` of four tool steps in a row:
 * `sonar-scout` → `tirion-worker` → `change-checker` → `publisher`.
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
  scout: "sonar-scout",
  worker: "tirion-worker",
  checker: "change-checker",
  publisher: "publisher",
} as const;
const INPUT = "input";
const FINAL = "final";
export const FIX_LABEL = "night-shift-fix";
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
      const rule = await fetchRuleText(deps.sonarFetch, issue.rule, deps.env.SONAR_TOKEN);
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
    if (entry?.status !== "picked") {
      results.push({ key: pick.key, status: entry?.status ?? "missing" });
      continue;
    }
    assertFixBranch(branch, target.baseBranch);
    state.update(pick.key, { attempts: entry.attempts + 1 });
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
        const why = run.timedOut === true ? "tirion timed out" : `tirion exited with ${String(run.code)}`;
        state.update(pick.key, { ...base, status: "rejected", reasons: [...entry.reasons, why] });
        await ctx.removeWorktree(target, branch);
        results.push({ key: pick.key, status: "rejected" });
      }
    } catch (error) {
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
  const marker = JSON.stringify({ issueKey: pick.key, rule: pick.rule, session, attempt: 1 }).replaceAll(">", "\\u003e");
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
    `<!-- night-shift-fix ${marker} -->`,
    ``,
  ].join("\n");
}

async function publisher(ctx: StepContext, tick: FixerTickRef, picks: readonly FixPick[]): Promise<JsonValue> {
  const { deps, state, log } = ctx;
  for (const pick of picks) {
    const target = ctx.target(pick);
    const branch = fixBranchOf(pick.key);
    const subject = oneLine(`fix(sonar): ${pick.rule} in ${pick.file}`);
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
      if (!(ahead > 0)) {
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
      toolStep(FIXER_STEPS.scout, tools[FIXER_STEPS.scout], { inputFrom: INPUT }),
      toolStep(FIXER_STEPS.worker, tools[FIXER_STEPS.worker], { inputFrom: "nodes" }),
      toolStep(FIXER_STEPS.checker, tools[FIXER_STEPS.checker], { inputFrom: "nodes" }),
      toolStep(FIXER_STEPS.publisher, tools[FIXER_STEPS.publisher], { inputFrom: "nodes" }),
      outputStep(FINAL),
    ],
    edges: [
      workflowEdge(INPUT, FIXER_STEPS.scout),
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

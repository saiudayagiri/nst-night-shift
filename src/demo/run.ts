import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { safePath, safePathIn } from "../paths.ts";
import { setTimeout as timer } from "node:timers/promises";
import { reportNow } from "../agents/reporter.ts";
import type { Config } from "../config.ts";
import { buildCrew, type Crew, type StepHook, type TickResult } from "../crew.ts";
import { acquireLock, LOCK_FILE, LockHeldError } from "../lock.ts";
import { createRunLog, type RunLog } from "../log.ts";
import { fileTickStore, pickTick } from "../ticks.ts";
import { githubIssues } from "../tools/github.ts";
import { demoGitHub, readDemoIssues, type DemoIssue } from "./fake-github.ts";
import { DEMO_ISSUES_REPO, demoConfig, demoWorld } from "./world.ts";

/**
 * The demo: the real crew (same workflow, Verifier, Diagnostician, Clerk and Reporter) over
 * simulated inputs, with GitHub kept in `<dataDir>/github.json`. Nothing here is used by the real
 * process. The one thing added to the crew is `CrewOptions.stepHook`, which prints a line per step
 * and waits a little, so a person has time to kill the process in the middle of a round.
 */

export const DEMO_DATA_DIR = "demo-data";
export const DEMO_STEP_DELAY_MS = 2000;
/** The Clerk closes an issue after this many ticks without its problem (`CLOSE_AFTER_ABSENT_TICKS`). */
const CLEAN_ROUNDS_TO_CLOSE = 3;
/** Each round is one simulated tick: the demo's world is 30 minutes older than in the round before, with no waiting. */
const TICK_MS = 30 * 60_000;
/** A round that was cut off is continued for this long: long enough for a person to come back. */
const RESUME_WINDOW_MS = 12 * 3_600_000;

export interface DemoOptions {
  /** Default: `demo-data`. `--reset` deletes it. */
  readonly dataDir?: string;
  /** Rounds to run, back to back. Default: 1. */
  readonly rounds?: number;
  /** The simulated problems clear after this round. Default: never. */
  readonly fixAfter?: number | undefined;
  /** Print the morning report for the data and exit. */
  readonly report?: boolean;
  /** Delete the data directory and exit. */
  readonly reset?: boolean;
  /** How long each step takes (demo only). Default: 2 s. */
  readonly stepDelayMs?: number;
  /** The wait itself. It gets the step. Tests replace it to stop the process in a step. */
  readonly pause?: (step: string, ms: number) => Promise<void>;
  /** Default: `console.log`. */
  readonly print?: (line: string) => void;
  /** Wall clock in milliseconds. Default: `Date.now`. */
  readonly clock?: () => number;
  /** Stops the process between steps, like a kill: the next start continues the round. */
  readonly signal?: AbortSignal;
}

interface DemoState {
  /** The round that was started last. */
  rounds: number;
}

function readState(file: string): DemoState {
  try {
    const parsed = JSON.parse(readFileSync(safePath(dirname(file), basename(file)), "utf8")) as Partial<DemoState>;
    return { rounds: typeof parsed.rounds === "number" ? parsed.rounds : 0 };
  } catch {
    return { rounds: 0 };
  }
}

function writeState(target: string, state: DemoState): void {
  const file = safePath(dirname(target), basename(target));
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { flush: true });
  renameSync(tmp, file);
}

function clockTime(ms: number): string {
  const date = new Date(ms);
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

function count(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

/** What a finished step says in its line. */
export function describeStep(step: string, output: unknown): string {
  const content = typeof output === "object" && output !== null ? (output as Record<string, unknown>) : {};
  switch (step) {
    case "shift-lead":
      return "checklist ready";
    case "verifier":
      return `${String(count(content.findings))} findings confirmed${count(content.dropped) > 0 ? `, ${String(count(content.dropped))} dropped` : ""}`;
    case "clerk": {
      const clerk = (content.clerk ?? {}) as Record<string, unknown>;
      return `${String(count(clerk.created))} issues opened, ${String(count(clerk.updated))} updated, ${String(count(clerk.closed))} closed`;
    }
    default:
      return `${String(count(content.findings))} candidate findings`;
  }
}

/**
 * What the pulse loop would have written in the 25 minutes before a tick: six timed GETs of the docs
 * site, slow while the problems are there. (The real pulse runs in `main`'s process, which the demo does not start.)
 */
function simulatePulse(dataDir: string, tickNow: number, slow: boolean): void {
  const lines = [0, 1, 2, 3, 4, 5].map((index) => {
    const ms = slow ? 4200 + index * 150 : 180 + index * 10;
    return JSON.stringify({ journey: "docs-home", ts: new Date(tickNow - (5 + index * 4) * 60_000).toISOString(), status: 200, ms, ttfbMs: Math.round(ms * 0.8) });
  });
  const day = new Date(tickNow).toISOString().slice(0, 10);
  mkdirSync(join(dataDir, "pulse"), { recursive: true });
  appendFileSync(join(dataDir, "pulse", `${day}.jsonl`), `${lines.join("\n")}\n`);
}

function describeRound(round: number, result: TickResult): string {
  return `round ${String(round)} ${result.status}${result.error === undefined ? "" : `: ${result.error}`}`;
}

/** The note the Clerk left in the body of a closed issue. */
function closeNote(issue: DemoIssue): string | undefined {
  const line = issue.body.split("\n").find((text) => text.includes("Closed by Night Shift"));
  return line?.replace(/^>\s*/, "").replaceAll("**", "");
}

function printIssues(file: string, issues: readonly DemoIssue[], print: (line: string) => void): void {
  print("");
  print(`Issues in ${file}`);
  print("  number  state   title");
  for (const issue of issues) {
    print(`  #${String(issue.number).padEnd(6)} ${issue.state.padEnd(7)} ${issue.title}`);
  }
  const open = issues.filter((issue) => issue.state === "open").length;
  print(`${String(issues.length)} issues (${String(open)} open, ${String(issues.length - open)} closed)`);
  for (const issue of issues) {
    const note = issue.state === "closed" ? closeNote(issue) : undefined;
    if (note !== undefined) {
      print(`  #${String(issue.number)} close note: ${note}`);
    }
  }
}

/** Builds the crew over the simulated world. `round` says which round the world is in. */
function demoCrew(
  config: Config,
  options: { dataDir: string; log: RunLog; clock: () => number; broken: () => boolean; stepHook: StepHook },
): Crew {
  const { dataDir, clock } = options;
  const tracker = demoGitHub({ file: join(dataDir, "github.json"), repo: DEMO_ISSUES_REPO, now: clock });
  let githubClock = clock();
  return buildCrew({
    config,
    dataDir,
    log: options.log,
    now: () => new Date(clock()),
    ...demoWorld({ broken: options.broken, clock }),
    // A warning is filed after one round here, so a one-round demo shows all six problems.
    clerkRules: { openAfterPresentTicks: 1, commentAfterSeverityTicks: 1 },
    github: githubIssues({
      repo: DEMO_ISSUES_REPO,
      token: "demo-token",
      fetch: tracker.fetch,
      // The client leaves a second between two writes: here that second passes at once.
      now: () => githubClock,
      sleep: (ms) => {
        githubClock += ms;
        return Promise.resolve();
      },
    }),
    stepHook: options.stepHook,
  });
}

/** Returns the process exit code. */
export async function runDemo(options: DemoOptions = {}): Promise<number> {
  // The data directory may come from argv: it must stay under the working directory or the temp directory.
  const dataDir = safePathIn([process.cwd(), tmpdir()], options.dataDir ?? DEMO_DATA_DIR);
  const print = options.print ?? console.log;
  const realClock = options.clock ?? Date.now;
  const stepDelayMs = options.stepDelayMs ?? DEMO_STEP_DELAY_MS;
  const pause = options.pause ?? ((_step: string, ms: number) => timer(ms).then(() => undefined));
  const say = (line: string): void => {
    print(`[${clockTime(realClock())}] ${line}`);
  };

  if (options.reset === true) {
    rmSync(dataDir, { recursive: true, force: true });
    print(`deleted the demo data directory (${basename(dataDir)})`);
    return 0;
  }

  mkdirSync(dataDir, { recursive: true });
  const stateFile = join(dataDir, "demo-state.json");
  const state = readState(stateFile);
  const fixAfter = options.fixAfter;
  let rounds = Math.max(1, options.rounds ?? 1);
  if (fixAfter !== undefined && rounds < fixAfter + CLEAN_ROUNDS_TO_CLOSE) {
    const needed = fixAfter + CLEAN_ROUNDS_TO_CLOSE;
    print(
      `note: Night Shift closes an issue after ${String(CLEAN_ROUNDS_TO_CLOSE)} clean rounds in a row, ` +
        `so with --fix-after ${String(fixAfter)} it needs ${String(needed)} rounds: running ${String(needed)}.`,
    );
    rounds = needed;
  }

  const config = demoConfig();
  let round = state.rounds;
  /** The world's time: the real time, plus the 30 minutes that each earlier round stands for. */
  const clock = (): number => realClock() + Math.max(0, round - 1) * TICK_MS;
  const baseLog = createRunLog({ dataDir, now: () => new Date(clock()) });
  // The line that says a round continued is for the person at the terminal, not only for the log.
  const log: RunLog = {
    ...baseLog,
    info(event, fields) {
      baseLog.info(event, fields);
      if (event === "run.resumed" && typeof fields?.message === "string") {
        say(fields.message);
      }
    },
  };

  const isBroken = (): boolean => fixAfter === undefined || round <= fixAfter;
  const stepHook: StepHook = async (step, run) => {
    say(`step ${step} ...`);
    if (stepDelayMs > 0) {
      await pause(step, stepDelayMs);
    }
    const output = await run();
    say(`step ${step} ... done (${describeStep(step, output)})`);
    return output;
  };
  const crew = demoCrew(config, { dataDir, log, clock, broken: isBroken, stepHook });

  if (options.report === true) {
    const report = await crew.runReport(reportNow(new Date(clock()), config.schedule.timeZone), { preview: true });
    print(report.text);
    return 0;
  }

  const stop = options.signal;
  const stopped = new Promise<undefined>((resolve) => {
    stop?.addEventListener("abort", () => {
      resolve(undefined);
    });
  });
  let lock;
  try {
    lock = await acquireLock(join(dataDir, LOCK_FILE), {});
  } catch (error) {
    if (error instanceof LockHeldError) {
      print(error.message);
      return 1;
    }
    throw error;
  }

  const store = fileTickStore(dataDir, log);
  try {
    print(`Night Shift demo: simulated cluster, sites, repo and GitHub (${dataDir}/github.json). Ctrl-C any time; run it again to resume.`);
    for (let index = 0; index < rounds; index += 1) {
      const lastMs = Date.parse(store.last()?.now ?? "");
      const { tick, resumed } = pickTick(
        store,
        Math.max(realClock() + round * TICK_MS, Number.isNaN(lastMs) ? 0 : lastMs + 1000),
        RESUME_WINDOW_MS,
      );
      if (!resumed) {
        round += 1;
        writeState(stateFile, { rounds: round });
        simulatePulse(dataDir, Date.parse(tick.now), isBroken());
        store.begin(tick);
      }
      say(`round ${String(round)}${resumed ? " (continuing the round that was cut off)" : ""}, tick ${tick.id}`);
      const result = await Promise.race([crew.runTick(tick), stopped]);
      if (result === undefined) {
        say(`stopped in round ${String(round)}; run it again to continue`);
        return 130;
      }
      store.finish(tick, result.status, new Date(clock()));
      say(describeRound(round, result));
      if (result.status !== "succeeded") {
        return 1;
      }
    }
    const issuesFile = join(dataDir, "github.json");
    printIssues(issuesFile, readDemoIssues(issuesFile), print);
    return 0;
  } finally {
    lock.release();
  }
}

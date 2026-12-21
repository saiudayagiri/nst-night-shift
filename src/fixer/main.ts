import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { acquireLock, LockHeldError, type LockOptions } from "../lock.ts";
import { createRunLog, type RunLog } from "../log.ts";
import { fileTickStore, newTick } from "../ticks.ts";
import { FixerConfigError, loadFixerConfig, type FixerConfig } from "./config.ts";
import { realExec, type Exec } from "./exec.ts";
import { githubFixerFromEnv, type FixerGitHub } from "./github.ts";
import type { SonarFetch } from "./sonar.ts";
import { buildFixer, type FixerCrew, type FixerDeps } from "./tick.ts";

/**
 * The Fixer: works through SonarQube issues of the configured repositories and opens a pull request
 * for each fix.
 *
 * ```
 * node src/fixer/main.ts [--config <file>] [--once] [--dry-run]
 * ```
 *
 * Environment: FIXER_DATA_DIR (default data/fixer), FIXER_GITHUB_TOKEN (without it, always a dry
 * run), SONAR_TOKEN (optional), DRY_RUN=1. It needs the `tirion` CLI, installed and logged in.
 */

export const DEFAULT_FIXER_CONFIG = "config/fixer.yaml";
const USAGE = [
  "Usage: node src/fixer/main.ts [--config <file>] [--once] [--dry-run]",
  "",
  "  --config <file>  Default: $FIXER_CONFIG, else config/fixer.yaml.",
  "  --once           Run one tick and exit: 0 when it succeeded, 1 when it did not.",
  "  --dry-run        Read SonarCloud and log what would be done; run no Tirion, push nothing, open nothing,",
  "                   write no state. Also on with DRY_RUN=1 and whenever FIXER_GITHUB_TOKEN is not set.",
  "",
  "Environment: FIXER_DATA_DIR (default data/fixer), FIXER_GITHUB_TOKEN, SONAR_TOKEN (optional).",
].join("\n");

export interface FixerMainOptions {
  readonly argv?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly print?: (line: string) => void;
  readonly signal?: AbortSignal;
  readonly lock?: LockOptions;
  /** Directories the config file may be in. Default: the working directory. */
  readonly configDirs?: readonly string[];
  readonly sonarFetch?: SonarFetch;
  readonly exec?: Exec;
  readonly tirion?: Exec;
  readonly github?: (repo: string) => FixerGitHub | undefined;
  /** Tests build the crew themselves. */
  readonly crew?: (deps: FixerDeps) => FixerCrew;
  /** Default: wait with a timer. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now?: () => number;
}

export async function runFixerMain(options: FixerMainOptions = {}): Promise<number> {
  const print = options.print ?? ((line: string) => {
    console.log(line);
  });
  const env = options.env ?? process.env;

  let flags: { config?: string; once?: boolean; "dry-run"?: boolean; help?: boolean };
  try {
    flags = parseArgs({
      args: [...(options.argv ?? process.argv.slice(2))],
      options: { config: { type: "string" }, once: { type: "boolean" }, "dry-run": { type: "boolean" }, help: { type: "boolean" } },
      strict: true,
    }).values;
  } catch (error) {
    print(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  if (flags.help === true) {
    print(USAGE);
    return 0;
  }

  let config: FixerConfig;
  try {
    config = loadFixerConfig(flags.config ?? env.FIXER_CONFIG ?? DEFAULT_FIXER_CONFIG, options.configDirs);
  } catch (error) {
    print(error instanceof FixerConfigError ? error.message : String(error));
    return 2;
  }

  const dataDir = env.FIXER_DATA_DIR === undefined || env.FIXER_DATA_DIR === "" ? "data/fixer" : env.FIXER_DATA_DIR;
  const token = env.FIXER_GITHUB_TOKEN?.trim() ?? "";
  const dryRun = flags["dry-run"] === true || env.DRY_RUN === "1" || token === "";
  const once = flags.once === true;
  const log: RunLog = createRunLog({ dataDir });
  const github = options.github ?? ((repo: string) => (dryRun ? undefined : githubFixerFromEnv(repo, env)));
  const deps: FixerDeps = {
    config,
    dataDir,
    log,
    dryRun,
    env,
    sonarFetch: options.sonarFetch ?? ((url, init) => fetch(url, init)),
    exec: options.exec ?? realExec,
    tirion: options.tirion ?? realExec,
    github,
  };
  const crew = (options.crew ?? buildFixer)(deps);

  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  const signal = options.signal ?? controller.signal;
  if (options.signal === undefined) {
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }

  let lock;
  try {
    lock = await acquireLock(join(dataDir, "fixer.lock"), options.lock);
  } catch (error) {
    if (error instanceof LockHeldError) {
      print(error.message);
      return 1;
    }
    throw error;
  }

  const intervalMs = config.tickMinutes * 60_000;
  const now = options.now ?? Date.now;
  const store = fileTickStore(dataDir, log);
  const sleep = options.sleep ?? ((ms: number, abort: AbortSignal) => delay(ms, undefined, { signal: abort }).catch(() => undefined));
  const stopped = (): boolean => signal.aborted;
  let failed: boolean;
  try {
    print(dryRun ? "fixer: dry run, nothing is pushed or opened" : "fixer: live");
    do {
      // An unfinished tick (the process died) is continued with its id and time, if it is younger than one interval.
      const current = store.current();
      const resuming = current !== undefined && now() - Date.parse(current.now) < intervalMs;
      const tick = resuming ? current : newTick(now());
      if (current !== undefined && !resuming) {
        log.warn("fixer.tick.abandoned", { tickId: current.id, now: current.now });
      }
      if (!resuming) {
        store.begin(tick);
      }
      log.info(resuming ? "fixer.tick.resuming" : "fixer.tick.starting", { tickId: tick.id, now: tick.now, dryRun });
      let status = "failed";
      try {
        const result = await crew.runTick(tick);
        status = result.status;
        print(
          result.summary === undefined
            ? `fixer tick ${tick.id} ${result.status}: ${result.error ?? "no result"}`
            : `fixer tick ${tick.id} ${result.status}: ${String(result.summary.picked)} picked, ${String(result.summary.fixed)} fixed, ${String(result.summary.rejected)} rejected, ${String(result.summary.prs)} PRs`,
        );
      } catch (error) {
        log.error("fixer.tick.crashed", { tickId: tick.id, error: error instanceof Error ? error.message : String(error) });
        print(`fixer tick ${tick.id} crashed`);
      }
      failed = status !== "succeeded";
      if (stopped()) {
        break;
      }
      store.finish(tick, status, new Date(now()));
      if (!once) {
        await sleep(intervalMs, signal);
      }
    } while (!once && !stopped());
  } finally {
    lock.release();
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
  return once && failed ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = await runFixerMain();
}

import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { fileReporterStore, pendingReport, reportNow, scheduleReport, type ReporterStore, type ReportResult } from "./agents/reporter.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { crewFromEnv, type Crew, type TickResult } from "./crew.ts";
import { createRunLog, type RunLog } from "./log.ts";
import { acquireLock, LOCK_FILE, LockHeldError, type FileLock, type LockOptions } from "./lock.ts";
import { startPulse, type Pulse } from "./pulse.ts";
import { nextSlotStart, reportDue, slotOf, tickIntervalMs } from "./schedule.ts";
import { fileTickStore, pickTick, type TickStore } from "./ticks.ts";

/**
 * The Night Shift process: one tick now, then one at the start of every slot (every 30 minutes by
 * default), for as long as it runs.
 *
 * ```
 * node src/main.ts [--config <file>] [--once] [--dry-run] [--report-now]
 * ```
 *
 * The first tick at or after the end of the quiet hours (07:00 IST) makes the morning report due.
 * That is written down before the tick is recorded as over, and the Reporter runs right after: a
 * process that dies in between finds the report still due when it starts again, and a report that
 * could not be posted is tried again after every tick until it is.
 *
 * It holds a file lock in `$DATA_DIR`, so a second process on the same directory waits and then
 * gives up. A process that starts while a tick is unfinished continues that tick with the same id
 * and time, from its checkpoint. That is the pull-the-plug case: kill the pod in the middle of a
 * tick, and the next pod prints `resumed from checkpoint <id> at step <name>`.
 */

export const DEFAULT_CONFIG_FILE = "config/night-shift.yaml";

const USAGE = [
  "Usage: node src/main.ts [--config <file>] [--once] [--dry-run] [--report-now]",
  "",
  "  --config <file>  The config, YAML or JSON. Default: $NIGHT_SHIFT_CONFIG, else config/night-shift.yaml.",
  "  --once           Run one tick and exit: 0 when it succeeded, 1 when it did not.",
  "  --dry-run        Read everything, write nothing to GitHub: the run log shows the issues it would open",
  "                   and the full morning report. Also on with DRY_RUN=1, and whenever GITHUB_TOKEN is not set.",
  "  --report-now     Print a report for the last 12 hours from what is in $DATA_DIR, and exit. No tick runs,",
  "                   no file is written and nothing is posted, with or without --dry-run, so it is safe",
  "                   next to a running loop.",
  "",
  "Environment: DATA_DIR (default ./data), MODEL_BASE_URL and MODEL_NAME (the triage model; optional",
  "MODEL_API_KEY and MODEL_TIMEOUT_SECONDS), GITHUB_TOKEN (issues), GITHUB_READ_TOKEN (the tracker repo).",
].join("\n");

export type CrewFactory = (
  config: Config,
  options: { readonly dryRun: boolean; readonly dataDir: string; readonly log: RunLog; readonly env: Readonly<Record<string, string | undefined>> },
) => Crew;

export interface MainOptions {
  /** Default: `process.argv.slice(2)`. */
  readonly argv?: readonly string[];
  /** Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Where the lines for a person go. Default: `console.log`. */
  readonly print?: (line: string) => void;
  /** Stops the loop: between ticks at once, and in a tick by leaving it for the next start to continue. */
  readonly signal?: AbortSignal;
  /** Builds the crew. Default: `crewFromEnv`. Tests pass a crew over fakes. */
  readonly crew?: CrewFactory;
  /** Wall clock in milliseconds. Default: `Date.now`. */
  readonly clock?: () => number;
  /** Waits between ticks. It must return early when the signal aborts. Default: a timer. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Starts the pulse loop (not with `--once`). Default: `startPulse`. `null`: no pulse. */
  readonly pulse?: ((config: Config, options: { readonly dataDir: string; readonly log: RunLog }) => Pulse) | null;
  /** Passed to the file lock. */
  readonly lock?: Omit<LockOptions, "onLost">;
}

function setting(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function isOn(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(setting(value)?.toLowerCase() ?? "");
}

async function timerSleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // Aborted: the caller looks at the signal.
  }
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** One line a person can read in the pod's log. */
function describe(result: TickResult): string {
  const { outcome } = result;
  if (outcome === undefined) {
    return `tick ${result.tick.id} ${result.status}: ${result.error ?? "no result"}`;
  }
  const { clerk, triage } = outcome;
  const filed =
    clerk.mode === "dry-run"
      ? "dry run, nothing written"
      : `${String(clerk.created.length)} opened, ${String(clerk.updated.length)} updated, ${String(clerk.closed.length)} closed` +
        (clerk.ok ? "" : ", the issues could not be listed");
  const unchecked = outcome.uncheckedScopes.length > 0 ? `; not checked in full: ${outcome.uncheckedScopes.join(", ")}` : "";
  return (
    `tick ${result.tick.id} ${result.status}: ${plural(outcome.findings.length, "finding")}, ` +
    `${String(outcome.dropped.length)} dropped by the Verifier, triage ${triage.status}, issues: ${filed}${unchecked}`
  );
}

/** One line a person can read in the pod's log. */
function describeReport(result: ReportResult): string {
  const where = result.file === undefined ? "" : `: written to ${result.file}`;
  const outcome: Record<ReportResult["outcome"], string> = {
    posted: `posted as ${result.comment ?? "a comment"}`,
    "already-posted": `its comment was already there (${result.comment ?? "found by its date"}): nothing posted`,
    "dry-run": "dry run: the text is in the run log, nothing posted",
    "not-posted": `not posted (${result.error ?? "GitHub did not answer"}): it is tried again after the next tick`,
    preview: "a preview: nothing written, nothing posted",
  };
  return `morning report ${result.date}${where}, ${outcome[result.outcome]}`;
}

interface Loop {
  readonly config: Config;
  readonly crew: Crew;
  readonly store: TickStore;
  readonly reports: ReporterStore;
  readonly log: RunLog;
  readonly once: boolean;
  readonly print: (line: string) => void;
  readonly clock: () => number;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
}

/** Runs the tick that is due: the unfinished one when it is fresh, else a new one. Undefined when the signal stopped it. */
async function runDueTick(loop: Loop): Promise<TickResult | undefined> {
  const { config, crew, store, log, print } = loop;
  const previous = store.last();
  const { tick, resumed, abandoned } = pickTick(store, loop.clock(), tickIntervalMs(config.schedule));
  if (abandoned !== undefined) {
    log.warn("tick.abandoned", { tickId: abandoned.id, now: abandoned.now, reason: "unfinished for longer than one tick interval" });
  }
  if (!resumed) {
    store.begin(tick);
  }
  log.info(resumed ? "tick.resuming" : "tick.starting", { tickId: tick.id, now: tick.now });

  const stopped = new Promise<undefined>((resolve) => {
    loop.signal.addEventListener(
      "abort",
      () => {
        resolve(undefined);
      },
      { once: true },
    );
  });
  let result: TickResult | undefined;
  try {
    result = await Promise.race([crew.runTick(tick), stopped]);
  } catch (error) {
    // Not a failed step, which is a result: something around the run broke. The next slot starts a new tick.
    log.error("tick.crashed", { tickId: tick.id, now: tick.now, error });
    result = { tick, status: "failed", error: error instanceof Error ? error.message : String(error) };
  }
  if (result === undefined) {
    // Stopped in the middle. `current` stays, and the next start continues this tick from its checkpoint.
    log.warn("tick.interrupted", { tickId: tick.id, now: tick.now });
    return undefined;
  }

  if (reportDue(new Date(tick.now), previous === undefined ? undefined : new Date(previous.now), config.schedule)) {
    log.info("report.due", { tickId: tick.id, now: tick.now, reportTime: config.schedule.quietHours.end, timeZone: config.schedule.timeZone });
    // Before the tick is recorded as over: from here on a process that dies still finds the report due.
    scheduleReport(loop.reports, new Date(tick.now), config.schedule.timeZone);
  }
  store.finish(tick, result.status, new Date(loop.clock()));
  if (result.resumedFrom !== undefined) {
    print(result.resumedFrom.message);
  }
  if (result.quarantined !== undefined) {
    print(`the checkpoint of ${tick.id} could not be used and was moved to ${result.quarantined}: the tick started again`);
  }
  print(describe(result));
  await runPendingReport(loop);
  return result;
}

/**
 * Runs the report that is due, if one is: the one the tick just made due, or one an earlier process
 * or an earlier tick could not finish. Nothing the Reporter does stops the loop.
 */
async function runPendingReport(loop: Loop): Promise<void> {
  const request = pendingReport(loop.reports);
  if (request === undefined || loop.signal.aborted) {
    return;
  }
  try {
    loop.print(describeReport(await loop.crew.runReport(request)));
  } catch (error) {
    loop.log.error("report.crashed", { date: request.date, error });
    loop.print(`morning report ${request.date} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function runLoop(loop: Loop): Promise<number> {
  const { config, store, log } = loop;
  if (store.current() === undefined) {
    // A process died after a tick made the report due and before the report was finished. With a
    // tick still unfinished the report waits for it: that tick belongs in it.
    await runPendingReport(loop);
  }
  for (;;) {
    if (loop.signal.aborted) {
      return 0;
    }
    // One tick per slot. A process that restarts right after a tick finished waits for the next slot.
    const now = loop.clock();
    const last = store.last();
    const ranThisSlot = last !== undefined && slotOf(Date.parse(last.now), config.schedule) === slotOf(now, config.schedule);
    if (loop.once || store.current() !== undefined || !ranThisSlot) {
      const result = await runDueTick(loop);
      if (loop.once) {
        return result?.status === "succeeded" ? 0 : 1;
      }
    }
    const wait = nextSlotStart(loop.clock(), config.schedule) - loop.clock();
    log.info("loop.sleeping", { ms: wait });
    await loop.sleep(wait, loop.signal);
  }
}

function defaultPulse(config: Config, { dataDir, log }: { readonly dataDir: string; readonly log: RunLog }): Pulse {
  return startPulse({ urls: config.pulseUrls, intervalMs: config.pulseSeconds * 1000, dataDir, log, journeys: config.journeys });
}

/** Returns the process exit code. */
export async function main(options: MainOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const print = options.print ?? console.log;

  let flags: { config?: string; once?: boolean; "dry-run"?: boolean; "report-now"?: boolean; help?: boolean };
  try {
    flags = parseArgs({
      args: [...(options.argv ?? process.argv.slice(2))],
      options: {
        config: { type: "string" },
        once: { type: "boolean" },
        "dry-run": { type: "boolean" },
        "report-now": { type: "boolean" },
        help: { type: "boolean" },
      },
    }).values;
  } catch (error) {
    print(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  if (flags.help === true) {
    print(USAGE);
    return 0;
  }

  let config: Config;
  try {
    config = await loadConfig(flags.config ?? setting(env.NIGHT_SHIFT_CONFIG) ?? DEFAULT_CONFIG_FILE);
  } catch (error) {
    if (!(error instanceof ConfigError)) {
      throw error;
    }
    print(error.message);
    return 2;
  }

  const dataDir = setting(env.DATA_DIR) ?? "data";
  const clock = options.clock ?? Date.now;
  // The run log goes by the same clock as the ticks, so a line's day file is the day of its tick.
  const log = createRunLog({ dataDir, now: () => new Date(clock()) });
  const once = flags.once === true;
  const dryRun = flags["dry-run"] === true || isOn(env.DRY_RUN);

  if (flags["report-now"] === true) {
    // No lock and no tick: it only reads what the loop wrote, so it can run beside the loop. The crew
    // is built dry whatever the flags say: a comment made now would take the date's place from the
    // morning report.
    const crew = (options.crew ?? crewFromEnv)(config, { dryRun: true, dataDir, log, env });
    const now = new Date(Math.floor(clock() / 1000) * 1000);
    const report = await crew.runReport(reportNow(now, config.schedule.timeZone), { preview: true });
    print(report.text);
    return 0;
  }

  // One signal for both ways to stop: the caller's, and a lock that was taken from under this process.
  const stop = new AbortController();
  options.signal?.addEventListener("abort", () => {
    stop.abort();
  });
  if (options.signal?.aborted === true) {
    stop.abort();
  }
  const lockState = { lost: false };

  let lock: FileLock;
  try {
    lock = await acquireLock(join(dataDir, LOCK_FILE), {
      ...options.lock,
      onLost: () => {
        lockState.lost = true;
        log.error("lock.lost", { message: "another process took the lock: stopping" });
        stop.abort();
      },
    });
  } catch (error) {
    if (!(error instanceof LockHeldError)) {
      throw error;
    }
    log.error("lock.held", { message: error.message });
    print(error.message);
    return 1;
  }

  let pulse: Pulse | undefined;
  try {
    const crew = (options.crew ?? crewFromEnv)(config, { dryRun, dataDir, log, env });
    if (!once && (config.pulseUrls.length > 0 || config.journeys.length > 0) && options.pulse !== null) {
      pulse = (options.pulse ?? defaultPulse)(config, { dataDir, log });
    }
    log.info("loop.started", { pid: process.pid, once, dryRun, tickMinutes: config.schedule.tickMinutes, dataDir });
    const code = await runLoop({
      config,
      crew,
      store: fileTickStore(dataDir, log),
      reports: fileReporterStore(dataDir, log),
      log,
      once,
      print,
      clock,
      sleep: options.sleep ?? timerSleep,
      signal: stop.signal,
    });
    log.info("loop.stopped", { pid: process.pid, code });
    return lockState.lost ? 1 : code;
  } finally {
    pulse?.stop();
    lock.release();
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      controller.abort();
    });
  }
  // A tick that was stopped half way is still running its step: exit, and the next start continues it.
  process.exit(await main({ signal: controller.signal }));
}

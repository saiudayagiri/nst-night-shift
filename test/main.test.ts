import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileReporterStore, pendingReport, scheduleReport, type ReportRequest, type ReportResult } from "../src/agents/reporter.ts";
import { buildCrew, MODEL_ID, type Crew, type TickResult } from "../src/crew.ts";
import { LOCK_FILE } from "../src/lock.ts";
import { main, type CrewFactory, type MainOptions } from "../src/main.ts";
import { fileTickStore, newTick, type TickRef } from "../src/ticks.ts";
import { fakeWorld, ISSUES_REPO, SITE_URLS, T0, TICK_MS, TRACKER_REPO, type FakeWorld } from "./helpers/fake-world.ts";
import { readRunLog, type LogEntry } from "./workflow/helpers.ts";

let dir: string;
let dataDir: string;
let configFile: string;
let printed: string[];
/** The wall clock. A fake sleep moves it. */
let now: number;
/** Every tick the stub crew was asked to run. */
let ran: TickRef[];
/** What `factory` was called with. */
let built: { dryRun: boolean; dataDir: string }[];
/** Every report the stub crew was asked for. */
let reported: { request: ReportRequest; preview: boolean }[];

const config = { clusters: [{ name: "pune", kubeconfig: "/secrets/pune.kubeconfig" }], urls: SITE_URLS, repo: TRACKER_REPO, issuesRepo: ISSUES_REPO };

/** A tick as the crew reports it when nothing was found. */
function quiet(tick: TickRef, extra: Partial<TickResult> = {}): TickResult {
  return {
    tick,
    status: "succeeded",
    outcome: {
      findings: [],
      dropped: [],
      uncheckedScopes: [],
      triage: { status: "skipped", reason: "nothing to triage", severityChanges: 0, causes: 0 },
      clerk: { tickId: tick.id, mode: "dry-run", ok: true, created: [], updated: [], commented: [], closed: [], unchanged: 0, deferred: 0, writes: 0, errors: [], open: [] },
    },
    ...extra,
  };
}

/** A report as the crew gives it back when it was posted. */
function posted(request: ReportRequest, extra: Partial<ReportResult> = {}): ReportResult {
  return {
    date: request.date,
    text: `report ${request.date}`,
    file: join(dataDir, "reports", `${request.date}.md`),
    summary: "plain",
    outcome: "posted",
    comment: `https://github.com/${ISSUES_REPO}/issues/1#issuecomment-1001`,
    ...extra,
  };
}

/**
 * A crew whose ticks are answered by `runTick` and whose reports by `runReport`. Default: every
 * tick is quiet and every report is posted. As the real Reporter does, the stub records a report
 * that was posted as finished.
 */
function factory(
  runTick: (tick: TickRef) => Promise<TickResult> | TickResult = quiet,
  runReport: (request: ReportRequest) => Promise<ReportResult> | ReportResult = posted,
): CrewFactory {
  return (_config, options) => {
    built.push({ dryRun: options.dryRun, dataDir: options.dataDir });
    const crew: Crew = {
      workflow: { id: "stub", name: "stub", nodes: [], edges: [] },
      runTick: async (tick) => {
        ran.push(tick);
        return runTick(tick);
      },
      runReport: async (request, reportOptions) => {
        reported.push({ request, preview: reportOptions?.preview === true });
        const result = await runReport(request);
        if (result.outcome === "posted" && reportOptions?.preview !== true) {
          fileReporterStore(options.dataDir).save({ version: 1, last: { ...request, outcome: "posted" } });
        }
        return result;
      },
    };
    return crew;
  };
}

function run(argv: readonly string[], options: Partial<MainOptions> = {}): Promise<number> {
  return main({
    argv: ["--config", configFile, ...argv],
    env: { DATA_DIR: dataDir },
    print: (line) => void printed.push(line),
    clock: () => now,
    crew: factory(),
    lock: { waitMs: 50, pollMs: 10 },
    ...options,
  });
}

function logged(event: string): LogEntry[] {
  return readRunLog(dataDir).filter((entry) => entry.event === event);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "night-shift-main-"));
  dataDir = join(dir, "data");
  configFile = join(dir, "night-shift.json");
  writeFileSync(configFile, JSON.stringify(config));
  printed = [];
  now = T0 + 7 * 60_000;
  ran = [];
  built = [];
  reported = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("main, before any tick", () => {
  it("prints the usage for --help and exits 0", async () => {
    expect(await main({ argv: ["--help"], env: {}, print: (line) => void printed.push(line) })).toBe(0);
    expect(printed.join("\n")).toContain("Usage: node src/main.ts [--config <file>] [--once] [--dry-run]");
    expect(printed.join("\n")).toContain("MODEL_BASE_URL and MODEL_NAME");
  });

  it("exits 2 with the usage for a flag it does not know", async () => {
    expect(await run(["--force"])).toBe(2);
    expect(printed.join("\n")).toMatch(/Unknown option '--force'[\s\S]*Usage:/);
    expect(ran).toEqual([]);
  });

  it("exits 2 with the config's error when the config cannot be used", async () => {
    writeFileSync(configFile, JSON.stringify({ ...config, clusters: [] }));

    expect(await run(["--once"])).toBe(2);
    expect(printed.join("\n")).toMatch(/night-shift\.json: invalid config[\s\S]*at least one cluster/);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("takes the config from $NIGHT_SHIFT_CONFIG, and from config/night-shift.yaml when nothing names one", async () => {
    const env = { DATA_DIR: dataDir, NIGHT_SHIFT_CONFIG: configFile };
    expect(await main({ argv: ["--once"], env, print: (line) => void printed.push(line), clock: () => now, crew: factory() })).toBe(0);

    expect(await main({ argv: ["--once"], env: { DATA_DIR: dataDir }, print: (line) => void printed.push(line), crew: factory() })).toBe(2);
    expect(printed.at(-1)).toMatch(/^config\/night-shift\.yaml: cannot read config file/);
  });

  it("exits 1 when another process holds the lock, and runs nothing", async () => {
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, LOCK_FILE), JSON.stringify({ pid: 1, host: "another-pod", token: "theirs", acquiredAt: new Date().toISOString() }));

    expect(await run(["--once"])).toBe(1);

    expect(printed).toEqual([expect.stringMatching(/another Night Shift holds the lock \(pid 1 on another-pod\)$/)]);
    expect(ran).toEqual([]);
    expect(logged("lock.held")).toHaveLength(1);
    expect(existsSync(join(dataDir, LOCK_FILE))).toBe(true);
  });
});

describe("main --once", () => {
  it("runs one tick at the present time, prints what came of it, and exits 0", async () => {
    expect(await run(["--once"])).toBe(0);

    const tick = newTick(now);
    expect(ran).toEqual([tick]);
    expect(printed).toEqual([`tick ${tick.id} succeeded: 0 findings, 0 dropped by the Verifier, triage skipped, issues: dry run, nothing written`]);
    expect(logged("loop.started")).toMatchObject([{ once: true, dryRun: false, tickMinutes: 30, dataDir }]);
    expect(logged("tick.starting")).toMatchObject([{ tickId: tick.id, now: tick.now }]);
  });

  it("records the tick as in flight while it runs and as the last one when it is over, and lets go of the lock", async () => {
    const store = fileTickStore(dataDir);
    let during: { current: TickRef | undefined; locked: boolean } | undefined;

    await run(["--once"], {
      crew: factory((tick) => {
        during = { current: store.current(), locked: existsSync(join(dataDir, LOCK_FILE)) };
        now += 42_000;
        return quiet(tick);
      }),
    });

    const tick = newTick(T0 + 7 * 60_000);
    expect(during).toEqual({ current: tick, locked: true });
    expect(store.current()).toBeUndefined();
    expect(store.last()).toEqual({ ...tick, status: "succeeded", finishedAt: new Date(T0 + 7 * 60_000 + 42_000).toISOString() });
    expect(existsSync(join(dataDir, LOCK_FILE))).toBe(false);
  });

  it("exits 1 when the tick fails, and the tick is over: the next start begins a new one", async () => {
    const code = await run(["--once"], { crew: factory((tick) => ({ tick, status: "failed", error: "clerk: cannot save state" })) });

    expect(code).toBe(1);
    expect(printed).toEqual([`tick ${newTick(now).id} failed: clerk: cannot save state`]);
    expect(fileTickStore(dataDir).current()).toBeUndefined();
    expect(fileTickStore(dataDir).last()).toMatchObject({ status: "failed" });
  });

  it("exits 1 when the crew throws, and logs it", async () => {
    const code = await run(["--once"], {
      crew: factory(() => {
        throw new Error("checkpoint directory is read-only");
      }),
    });

    expect(code).toBe(1);
    expect(printed).toEqual([`tick ${newTick(now).id} failed: checkpoint directory is read-only`]);
    expect(logged("tick.crashed")).toMatchObject([{ level: "error", tickId: newTick(now).id }]);
    expect(existsSync(join(dataDir, LOCK_FILE))).toBe(false);
  });

  it("tells the crew to run dry for --dry-run and for DRY_RUN=1, and not otherwise", async () => {
    await run(["--once", "--dry-run"]);
    await run(["--once"], { env: { DATA_DIR: dataDir, DRY_RUN: "1" } });
    await run(["--once"], { env: { DATA_DIR: dataDir, DRY_RUN: "true" } });
    await run(["--once"], { env: { DATA_DIR: dataDir, DRY_RUN: "0" } });
    await run(["--once"]);

    expect(built.map((options) => options.dryRun)).toEqual([true, true, true, false, false]);
    expect(built.every((options) => options.dataDir === dataDir)).toBe(true);
  });

  it("continues an unfinished tick with the same id and time, and prints the resume line", async () => {
    const cutOff = newTick(T0 + 60_000);
    fileTickStore(dataDir).begin(cutOff);
    const resumedFrom = { checkpointId: "workflow_checkpoint_7", phase: "after_superstep" as const, steps: ["verifier"], message: "resumed from checkpoint workflow_checkpoint_7 at step verifier" };

    const code = await run(["--once"], { crew: factory((tick) => quiet(tick, { resumedFrom })) });

    expect(code).toBe(0);
    expect(ran).toEqual([cutOff]);
    expect(printed[0]).toBe("resumed from checkpoint workflow_checkpoint_7 at step verifier");
    expect(printed[1]).toMatch(new RegExp(`^tick ${cutOff.id} succeeded: `));
    expect(logged("tick.resuming")).toMatchObject([{ tickId: cutOff.id, now: cutOff.now }]);
    expect(logged("tick.starting")).toEqual([]);
  });

  it("gives up an unfinished tick that is older than one interval and starts a new one", async () => {
    const old = newTick(now - TICK_MS - 1000);
    fileTickStore(dataDir).begin(old);

    await run(["--once"]);

    expect(ran).toEqual([newTick(now)]);
    expect(logged("tick.abandoned")).toMatchObject([{ level: "warn", tickId: old.id, now: old.now }]);
  });

  it("says where a checkpoint that could not be used went", async () => {
    await run(["--once"], { crew: factory((tick) => quiet(tick, { quarantined: "data/checkpoints/bad/x.json" })) });

    expect(printed[0]).toBe(`the checkpoint of ${newTick(now).id} could not be used and was moved to data/checkpoints/bad/x.json: the tick started again`);
  });

  it("marks the first tick at or after 07:00 IST as the one the morning report is due at", async () => {
    // 01:25 UTC is 06:55 IST, 01:31 UTC is 07:01 IST.
    now = Date.parse("2026-12-23T01:25:00.000Z");
    await run(["--once"]);
    expect(logged("report.due")).toEqual([]);

    now = Date.parse("2026-12-23T01:31:00.000Z");
    await run(["--once"]);
    now = Date.parse("2026-12-23T02:00:00.000Z");
    await run(["--once"]);

    expect(logged("report.due")).toMatchObject([{ tickId: "tick-2026-12-23T01-31-00Z", reportTime: "07:00", timeZone: "Asia/Kolkata" }]);
  });

  it("has the Reporter write the report right after the tick that makes it due, once for the date", async () => {
    now = Date.parse("2026-12-23T01:25:00.000Z");
    await run(["--once"]);
    expect(reported).toEqual([]);

    now = Date.parse("2026-12-23T01:31:00.000Z");
    expect(await run(["--once"])).toBe(0);
    now = Date.parse("2026-12-23T02:00:00.000Z");
    await run(["--once"]);

    // No earlier report: the last 12 hours, up to the tick that was due.
    expect(reported).toEqual([{ request: { date: "2026-12-23", from: "2026-12-22T13:31:00.000Z", to: "2026-12-23T01:31:00.000Z" }, preview: false }]);
    expect(printed.filter((line) => line.startsWith("morning report"))).toEqual([
      `morning report 2026-12-23: written to ${join(dataDir, "reports", "2026-12-23.md")}, posted as https://github.com/${ISSUES_REPO}/issues/1#issuecomment-1001`,
    ]);
    // The tick is reported on first: its own line comes before the report's.
    expect(printed.findIndex((line) => line.startsWith("tick tick-2026-12-23T01-31-00Z"))).toBe(printed.findIndex((line) => line.startsWith("morning report")) - 1);

    // The next morning's report starts where this one ended.
    now = Date.parse("2026-12-24T01:30:00.000Z");
    await run(["--once"]);
    expect(reported.at(-1)).toEqual({ request: { date: "2026-12-24", from: "2026-12-23T01:31:00.000Z", to: "2026-12-24T01:30:00.000Z" }, preview: false });
  });

  it("tries a report that could not be posted again at the next start and after the next tick, until it is posted", async () => {
    let tries = 0;
    const crew = factory(quiet, (request) => {
      tries += 1;
      return tries < 3 ? posted(request, { outcome: "not-posted", error: "HTTP 502" }) : posted(request);
    });

    now = Date.parse("2026-12-23T01:31:00.000Z");
    expect(await run(["--once"], { crew })).toBe(0);
    expect(printed.at(-1)).toBe(
      `morning report 2026-12-23: written to ${join(dataDir, "reports", "2026-12-23.md")}, not posted (HTTP 502): it is tried again after the next tick`,
    );

    now = Date.parse("2026-12-23T02:00:00.000Z");
    await run(["--once"], { crew });
    now = Date.parse("2026-12-23T02:30:00.000Z");
    await run(["--once"], { crew });

    // After the tick at 07:01, at the start at 07:30, and after that tick. Then it is done.
    expect(reported).toHaveLength(3);
    expect(new Set(reported.map(({ request }) => JSON.stringify(request)))).toEqual(new Set([JSON.stringify(reported[0]?.request)]));
    expect(printed.filter((line) => line.startsWith("morning report")).at(-1)).toMatch(/posted as https:/);
    expect(logged("report.due")).toHaveLength(1);
  });

  it.each([
    ["already-posted", "its comment was already there (https://github.com/saiudayagiri/nst-night-shift/issues/1#issuecomment-1001): nothing posted"],
    ["dry-run", "dry run: the text is in the run log, nothing posted"],
  ] as const)("says in its line when the report was %s", async (outcome, words) => {
    now = Date.parse("2026-12-23T01:31:00.000Z");
    await run(["--once"], { crew: factory(quiet, (request) => posted(request, { outcome })) });

    expect(printed.at(-1)).toBe(`morning report 2026-12-23: written to ${join(dataDir, "reports", "2026-12-23.md")}, ${words}`);
  });

  it("finds the report still due when the process died right after the tick that made it due", async () => {
    // What that process left: the tick is over, the report is marked and was never run.
    const tick = newTick(Date.parse("2026-12-23T01:31:00.000Z"));
    fileTickStore(dataDir).finish(tick, "succeeded", new Date(tick.now));
    const request = scheduleReport(fileReporterStore(dataDir), new Date(tick.now), "Asia/Kolkata");
    const order: string[] = [];
    const crew = factory(
      (next) => {
        order.push("tick");
        return quiet(next);
      },
      (due) => {
        order.push("report");
        return posted(due);
      },
    );

    now = Date.parse("2026-12-23T01:40:00.000Z");
    await run(["--once"], { crew });

    expect(reported).toEqual([{ request, preview: false }]);
    expect(order).toEqual(["report", "tick"]);
  });

  it("lets a tick that is unfinished at the start end before the report that is due", async () => {
    const tick = newTick(Date.parse("2026-12-23T01:31:00.000Z"));
    fileTickStore(dataDir).begin(tick);
    scheduleReport(fileReporterStore(dataDir), new Date(tick.now), "Asia/Kolkata");
    const order: string[] = [];
    const crew = factory(
      (next) => {
        order.push(`tick ${next.id}`);
        return quiet(next);
      },
      (due) => {
        order.push("report");
        return posted(due);
      },
    );

    now = Date.parse("2026-12-23T01:40:00.000Z");
    await run(["--once"], { crew });

    expect(order).toEqual([`tick ${tick.id}`, "report"]);
  });

  it("goes on when the Reporter throws: the tick's result stands and the report stays due", async () => {
    const crew = factory(quiet, () => {
      throw new Error("disk full");
    });

    now = Date.parse("2026-12-23T01:31:00.000Z");
    expect(await run(["--once"], { crew })).toBe(0);

    expect(printed.at(-1)).toBe("morning report 2026-12-23 failed: disk full");
    expect(logged("report.crashed")).toMatchObject([{ level: "error", date: "2026-12-23" }]);
    expect(pendingReport(fileReporterStore(dataDir))).toMatchObject({ date: "2026-12-23" });
  });
});

describe("main --report-now", () => {
  it("prints a report for the last 12 hours and exits 0, without a tick, a lock or a write", async () => {
    // The loop is running in another process and holds the lock.
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, LOCK_FILE), JSON.stringify({ pid: 1, host: "another-pod", token: "theirs", acquiredAt: new Date().toISOString() }));
    now = Date.parse("2026-12-23T09:10:07.400Z");

    expect(await run(["--report-now", "--dry-run"])).toBe(0);

    expect(reported).toEqual([{ request: { date: "2026-12-23", from: "2026-12-22T21:10:07.000Z", to: "2026-12-23T09:10:07.000Z" }, preview: true }]);
    expect(printed).toEqual(["report 2026-12-23"]);
    expect(ran).toEqual([]);
    expect(logged("loop.started")).toEqual([]);
    expect(existsSync(join(dataDir, "reporter"))).toBe(false);
    expect(JSON.parse(readFileSync(join(dataDir, LOCK_FILE), "utf8"))).toMatchObject({ token: "theirs" });
  });

  it("builds the crew dry whether or not --dry-run is given: a report on demand is never posted", async () => {
    await run(["--report-now"]);
    await run(["--report-now", "--dry-run"]);

    expect(built).toEqual([
      { dryRun: true, dataDir },
      { dryRun: true, dataDir },
    ]);
    expect(reported.map(({ preview }) => preview)).toEqual([true, true]);
  });

  it("is in the usage", async () => {
    await main({ argv: ["--help"], env: {}, print: (line) => void printed.push(line) });

    expect(printed.join("\n")).toContain("--report-now     Print a report for the last 12 hours");
  });

  it("renders the night from what the loop left under the data dir, over the real crew", async () => {
    const world = fakeWorld();
    const crew: CrewFactory = (loaded, options) => {
      const { github, ...readers } = world.options();
      return buildCrew({ ...readers, config: loaded, dataDir: options.dataDir, log: options.log, github: options.dryRun ? undefined : github });
    };
    now = T0;
    await run(["--once"], { crew });
    now = T0 + TICK_MS;
    await run(["--once"], { crew });
    const requests = world.github.requests.length;
    printed = [];

    now = T0 + TICK_MS + 5 * 60_000;
    expect(await run(["--report-now", "--dry-run"], { crew })).toBe(0);

    const [text = ""] = printed;
    expect(printed).toHaveLength(1);
    expect(text).toContain("# Night Shift morning report: Fri 18 Dec 2026");
    expect(text).toContain("Covers 18 Dec, 06:05 to 18 Dec, 18:05 IST.");
    expect(text).toContain(`- **critical** [#1](https://github.com/${ISSUES_REPO}/issues/1) \`Node not Ready: node/pune-w-2 (pune)\`, since 18 Dec, 17:30 IST (new tonight)`);
    expect(text).toContain("| Site `os.nstsdc.org` | 100% up | p95 ");
    expect(text).toContain("| Cluster `pune` | 2/2 ticks read OK |  |");
    expect(text).toContain("Night Shift ran 2 ticks unattended from 17:30 to 18:00 IST.");
    expect(logged("reporter.dry_run")).toMatchObject([{ body: text }]);
    expect(world.github.requests).toHaveLength(requests);
    expect(existsSync(join(dataDir, "reports"))).toBe(false);
  });
});

describe("main --once, the tick's line", () => {
  it("names what a tick found, dropped and filed in its line", async () => {
    const world = fakeWorld();
    const crew: CrewFactory = (loaded, options) =>
      buildCrew({
        ...world.options(),
        config: loaded,
        dataDir: options.dataDir,
        log: options.log,
        model: functionModel({ id: MODEL_ID, respond: () => new Error("down") }),
      });
    world.sites.answers.set(SITE_URLS[1] ?? "", (request) => (request <= 2 ? { status: 502 } : { status: 200 }));
    world.tracker.healthy = false;

    expect(await run(["--once"], { crew })).toBe(0);

    expect(printed).toEqual([
      `tick ${newTick(now).id} succeeded: 4 findings, 1 dropped by the Verifier, triage unavailable, issues: 4 opened, 0 updated, 0 closed; not checked in full: tracker`,
    ]);
  });
});

describe("main, as a loop", () => {
  /** A sleep that moves the clock and stops the loop once `ticks` ticks have run. */
  function sleeper(ticks: number, stop: AbortController): { sleep: NonNullable<MainOptions["sleep"]>; slept: number[] } {
    const slept: number[] = [];
    return {
      slept,
      sleep: (ms) => {
        slept.push(ms);
        now += ms;
        if (ran.length >= ticks) {
          stop.abort();
        }
        return Promise.resolve();
      },
    };
  }

  it("runs a tick at once, then one at the start of every slot, until it is told to stop", async () => {
    const stop = new AbortController();
    const { sleep, slept } = sleeper(3, stop);

    const code = await run([], {
      signal: stop.signal,
      sleep,
      crew: factory((tick) => {
        now += 65_000;
        return quiet(tick);
      }),
    });

    expect(code).toBe(0);
    expect(ran.map((tick) => tick.now)).toEqual(["2026-12-18T12:07:00.000Z", "2026-12-18T12:30:00.000Z", "2026-12-18T13:00:00.000Z"]);
    // To the next slot start from wherever the tick ended: 12:08:05, then 12:31:05, then 13:01:05.
    expect(slept).toEqual([21 * 60_000 + 55_000, 28 * 60_000 + 55_000, 28 * 60_000 + 55_000]);
    expect(logged("loop.stopped")).toMatchObject([{ code: 0 }]);
    expect(existsSync(join(dataDir, LOCK_FILE))).toBe(false);
  });

  it("skips to the next slot start when a tick ran longer than its slot", async () => {
    const stop = new AbortController();
    const { sleep } = sleeper(2, stop);

    await run([], {
      signal: stop.signal,
      sleep,
      crew: factory((tick) => {
        now += ran.length === 1 ? 40 * 60_000 : 1000;
        return quiet(tick);
      }),
    });

    // The first tick ran from 12:07 to 12:47. The 12:30 slot has no tick of its own.
    expect(ran.map((tick) => tick.now)).toEqual(["2026-12-18T12:07:00.000Z", "2026-12-18T13:00:00.000Z"]);
  });

  it("waits for the next slot when it starts in a slot that already had its tick", async () => {
    const earlier = newTick(T0 + 60_000);
    fileTickStore(dataDir).finish(earlier, "succeeded", new Date(T0 + 90_000));
    const stop = new AbortController();
    const { sleep, slept } = sleeper(1, stop);

    await run([], { signal: stop.signal, sleep });

    expect(slept[0]).toBe(23 * 60_000);
    expect(ran.map((tick) => tick.now)).toEqual(["2026-12-18T12:30:00.000Z"]);
  });

  it("continues an unfinished tick at once, even in a slot that already had a tick", async () => {
    const store = fileTickStore(dataDir);
    store.finish(newTick(T0 + 60_000), "succeeded", new Date(T0 + 90_000));
    const cutOff = newTick(T0 + 5 * 60_000);
    store.begin(cutOff);
    const stop = new AbortController();
    const { sleep } = sleeper(1, stop);

    await run([], { signal: stop.signal, sleep });

    expect(ran).toEqual([cutOff]);
  });

  it("goes on with the next slot after a tick that failed or threw", async () => {
    const stop = new AbortController();
    const { sleep } = sleeper(3, stop);

    const code = await run([], {
      signal: stop.signal,
      sleep,
      crew: factory((tick) => {
        if (ran.length === 1) {
          throw new Error("disk full");
        }
        return ran.length === 2 ? { tick, status: "failed", error: "step clerk failed" } : quiet(tick);
      }),
    });

    expect(code).toBe(0);
    expect(ran.map((tick) => tick.now)).toEqual(["2026-12-18T12:07:00.000Z", "2026-12-18T12:30:00.000Z", "2026-12-18T13:00:00.000Z"]);
    expect(printed.map((line) => line.split(":")[0])).toEqual([
      "tick tick-2026-12-18T12-07-00Z failed",
      "tick tick-2026-12-18T12-30-00Z failed",
      "tick tick-2026-12-18T13-00-00Z succeeded",
    ]);
  });

  it("leaves a tick it is stopped in as unfinished, for the next start to continue", async () => {
    const stop = new AbortController();

    const code = await run([], {
      signal: stop.signal,
      crew: factory(() => {
        stop.abort();
        return new Promise<TickResult>(() => undefined);
      }),
    });

    expect(code).toBe(0);
    expect(fileTickStore(dataDir).current()).toEqual(newTick(now));
    expect(fileTickStore(dataDir).last()).toBeUndefined();
    expect(logged("tick.interrupted")).toHaveLength(1);
    expect(printed).toEqual([]);
    expect(existsSync(join(dataDir, LOCK_FILE))).toBe(false);
  });

  it("does not start a tick when it is stopped before the first one", async () => {
    const stop = new AbortController();
    stop.abort();

    expect(await run([], { signal: stop.signal })).toBe(0);
    expect(ran).toEqual([]);
  });

  it("stops and exits 1 when its lock is taken from under it", async () => {
    const stop = new AbortController();
    const lockFile = join(dataDir, LOCK_FILE);

    const code = await run([], {
      signal: stop.signal,
      lock: { heartbeatMs: 10, waitMs: 50, pollMs: 10 },
      crew: factory(() => {
        // Another process decided this one was dead and took the lock.
        writeFileSync(lockFile, JSON.stringify({ pid: 9999, host: "pod-c", token: "theirs", acquiredAt: new Date().toISOString() }));
        return new Promise<TickResult>(() => undefined);
      }),
    });

    expect(code).toBe(1);
    expect(logged("lock.lost")).toHaveLength(1);
    expect(JSON.parse(readFileSync(lockFile, "utf8"))).toMatchObject({ token: "theirs" });
  });
});

describe("main over the real crew, dry", () => {
  let world: FakeWorld;

  beforeEach(() => {
    world = fakeWorld();
  });

  it("reads everything, writes nothing to GitHub, and logs the issues it would open", async () => {
    const crew: CrewFactory = (loaded, options) => {
      const { github: _client, ...readers } = world.options();
      return buildCrew({ ...readers, config: loaded, dataDir: options.dataDir, log: options.log, github: options.dryRun ? undefined : _client });
    };

    expect(await run(["--once", "--dry-run"], { crew })).toBe(0);

    expect(printed).toEqual([`tick ${newTick(now).id} succeeded: 5 findings, 0 dropped by the Verifier, triage skipped, issues: dry run, nothing written`]);
    expect(world.github.requests).toEqual([]);
    expect(logged("clerk.dry_run").map((entry) => entry.title)).toEqual([
      "Node not Ready: node/pune-w-2 (pune)",
      expect.stringMatching(/ \((repo|tracker)\)$/),
      expect.stringMatching(/ \((repo|tracker)\)$/),
      expect.stringMatching(/ \((repo|tracker)\)$/),
      expect.stringMatching(/ \((repo|tracker)\)$/),
    ]);
    expect(logged("tick.opened")).toMatchObject([{ issues: "dry run", triage: "off: no model configured" }]);
  });
});

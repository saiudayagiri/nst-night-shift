import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteMeasurement } from "../src/checks/sites.ts";
import type { TrackerMeasurement } from "../src/checks/tracker.ts";
import { fileHistory, HISTORY_KEEP_DAYS, type History } from "../src/history.ts";
import { createRunLog } from "../src/log.ts";
import { readRunLog } from "./workflow/helpers.ts";

const T0 = Date.parse("2026-12-18T12:00:00.000Z");
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

function at(minutes: number): Date {
  return new Date(T0 + minutes * MINUTE_MS);
}

function site(minutes: number, latencyMs: number, url = "https://os.nstsdc.org"): SiteMeasurement {
  return { url, timestamp: at(minutes).toISOString(), status: 200, latencyMs, tlsDaysLeft: 60, ok: true };
}

function period(minutes: number, count: number, name = "all"): TrackerMeasurement {
  return { period: name, timestamp: at(minutes).toISOString(), cachedAt: at(minutes - 20).toISOString(), count };
}

describe("fileHistory", () => {
  let dataDir: string;
  let history: History;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "night-shift-history-"));
    history = fileHistory({ dataDir, log: createRunLog({ dataDir }) });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function files(series: string): string[] {
    const dir = join(dataDir, "history", series);
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  }

  it("keeps everything under <dataDir>/history, and under $DATA_DIR when no data dir is given", () => {
    vi.stubEnv("DATA_DIR", dataDir);

    expect(history.dir).toBe(join(dataDir, "history"));
    expect(fileHistory().dir).toBe(join(dataDir, "history"));
  });

  it("has no history before the first tick", () => {
    expect(history.sitesBefore(at(0))).toEqual([]);
    expect(history.trackerBefore(at(0))).toEqual([]);
    expect(history.restartsAnHourAgo(at(0), "pune")).toBeUndefined();
    expect(history.prune(at(0))).toEqual([]);
  });

  it("gives back the site measurements of earlier ticks, oldest first, and not the tick's own", () => {
    history.saveSites(at(30), [site(30, 210), site(30, 95, "https://cluster.nstsdc.org")]);
    history.saveSites(at(0), [site(0, 180)]);
    history.saveSites(at(60), [site(60, 4000)]);

    expect(history.sitesBefore(at(60))).toEqual([site(0, 180), site(30, 210), site(30, 95, "https://cluster.nstsdc.org")]);
    expect(history.sitesBefore(at(61))).toHaveLength(4);
    expect(history.sitesBefore(at(0))).toEqual([]);
  });

  it("gives back the tracker measurements of earlier ticks the same way", () => {
    history.saveTracker(at(0), [period(0, 3024), period(0, 412, "week")]);
    history.saveTracker(at(30), [period(30, 3010)]);

    expect(history.trackerBefore(at(30))).toEqual([period(0, 3024), period(0, 412, "week")]);
    expect(history.trackerBefore(at(60)).map((measurement) => measurement.count)).toEqual([3024, 412, 3010]);
  });

  it("gives back the measurements of the ticks after one time up to and with another, for the Reporter", () => {
    history.saveSites(at(0), [site(0, 180)]);
    history.saveSites(at(30), [site(30, 210), site(30, 95, "https://cluster.nstsdc.org")]);
    history.saveSites(at(60), [site(60, 4000)]);
    history.saveSites(at(90), [site(90, 200)]);
    history.saveTracker(at(0), [period(0, 3024)]);
    history.saveTracker(at(30), [period(30, 3010), period(30, 412, "week")]);
    history.saveTracker(at(60), [period(60, 3011)]);

    expect(history.sitesBetween(at(0), at(60))).toEqual([site(30, 210), site(30, 95, "https://cluster.nstsdc.org"), site(60, 4000)]);
    expect(history.trackerBetween(at(0), at(30))).toEqual([period(30, 3010), period(30, 412, "week")]);
    expect(history.sitesBetween(at(90), at(120))).toEqual([]);
    // Over midnight, into the next day's file.
    history.saveSites(at(13 * 60), [site(13 * 60, 220)]);
    expect(history.sitesBetween(at(60), at(13 * 60))).toEqual([site(90, 200), site(13 * 60, 220)]);
  });

  it("writes one line per tick into the day file of the tick's UTC day", () => {
    history.saveSites(new Date("2026-12-18T23:30:00.000Z"), [site(690, 200)]);
    history.saveSites(new Date("2026-12-19T00:00:00.000Z"), [site(720, 200)]);

    expect(files("sites")).toEqual(["2026-12-18.jsonl", "2026-12-19.jsonl"]);
    const lines = readFileSync(join(dataDir, "history", "sites", "2026-12-18.jsonl"), "utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([{ timestamp: "2026-12-18T23:30:00.000Z", measurements: [site(690, 200)] }]);
    expect(history.sitesBefore(new Date("2026-12-19T00:30:00.000Z"))).toHaveLength(2);
  });

  it("writes nothing for a tick that measured nothing", () => {
    history.saveSites(at(0), []);
    history.saveTracker(at(0), []);

    expect(files("sites")).toEqual([]);
    expect(files("tracker")).toEqual([]);
  });

  it("takes the later line when a tick ran twice after a crash", () => {
    history.saveSites(at(0), [site(0, 180)]);
    history.saveSites(at(0), [site(0, 950)]);
    history.saveRestarts(at(0), "pune", { "tracker/api-1/api": 3 });
    history.saveRestarts(at(0), "pune", { "tracker/api-1/api": 4 });

    expect(history.sitesBefore(at(30))).toEqual([site(0, 950)]);
    expect(history.restartsAnHourAgo(at(60), "pune")).toEqual({ timestamp: at(0).toISOString(), counts: { "tracker/api-1/api": 4 } });
  });

  it("skips a line that a kill cut short, reads the lines around it, and says so", () => {
    history.saveSites(at(0), [site(0, 180)]);
    appendFileSync(join(dataDir, "history", "sites", "2026-12-18.jsonl"), '\n{"timestamp":"2026-12-18T12:30:00.000Z","measurem');
    history.saveSites(at(60), [site(60, 220)]);
    appendFileSync(join(dataDir, "history", "sites", "2026-12-18.jsonl"), '{"timestamp":"not a time","measurements":[]}\n{"measurements":[]}\n');

    expect(history.sitesBefore(at(90))).toEqual([site(0, 180), site(60, 220)]);
    expect(readRunLog(dataDir)).toMatchObject([{ event: "history.lines_skipped", level: "warn", series: "sites", file: "2026-12-18.jsonl", lines: 3 }]);
  });

  it("goes on when a day file cannot be read, and leaves other files in the directory alone", () => {
    history.saveSites(at(0), [site(0, 180)]);
    mkdirSync(join(dataDir, "history", "sites", "2026-12-17.jsonl"));
    writeFileSync(join(dataDir, "history", "sites", "notes.txt"), "not a day file");

    expect(history.sitesBefore(at(30))).toEqual([site(0, 180)]);
    expect(readRunLog(dataDir)).toMatchObject([{ event: "history.unreadable", series: "sites", file: "2026-12-17.jsonl" }]);
    expect(history.prune(at(30 * 24 * 60))).toEqual(["sites/2026-12-17.jsonl", "sites/2026-12-18.jsonl"]);
    expect(files("sites")).toEqual(["notes.txt"]);
  });

  it(`reads back ${String(HISTORY_KEEP_DAYS)} days and no more`, () => {
    history.saveSites(new Date(T0 - 7 * DAY_MS - MINUTE_MS), [site(-7 * 24 * 60 - 1, 111)]);
    history.saveSites(new Date(T0 - 7 * DAY_MS), [site(-7 * 24 * 60, 222)]);

    expect(history.sitesBefore(at(0)).map((measurement) => measurement.latencyMs)).toEqual([222]);
  });

  describe("restartsAnHourAgo", () => {
    it("is the snapshot of the tick an hour back, for the cluster that is asked for", () => {
      history.saveRestarts(at(0), "pune", { "tracker/api-1/api": 3 });
      history.saveRestarts(at(0), "rishihood", { "ollama/ollama-0/ollama": 1 });
      history.saveRestarts(at(30), "pune", { "tracker/api-1/api": 6 });

      expect(history.restartsAnHourAgo(at(60), "pune")).toEqual({ timestamp: at(0).toISOString(), counts: { "tracker/api-1/api": 3 } });
      expect(history.restartsAnHourAgo(at(60), "rishihood")?.counts).toEqual({ "ollama/ollama-0/ollama": 1 });
      expect(history.restartsAnHourAgo(at(60), "mumbai")).toBeUndefined();
    });

    it("takes the snapshot nearest to the hour among those 50 to 90 minutes old", () => {
      for (const minutes of [0, 20, 40, 60, 80, 100]) {
        history.saveRestarts(at(minutes), "pune", { "tracker/api-1/api": minutes });
      }

      // Asked at minute 120: the snapshots of minutes 40 and 60 are in range, and 60 is the hour.
      expect(history.restartsAnHourAgo(at(120), "pune")?.counts).toEqual({ "tracker/api-1/api": 60 });
      // Asked at minute 125: 40 and 60 again. The hour is minute 65, so 60 is nearer.
      expect(history.restartsAnHourAgo(at(125), "pune")?.counts).toEqual({ "tracker/api-1/api": 60 });
      // Asked at minute 150: 60 and 80 are in range, and 80 is nearer to minute 90.
      expect(history.restartsAnHourAgo(at(150), "pune")?.counts).toEqual({ "tracker/api-1/api": 80 });
    });

    it("uses nothing younger than 50 minutes or older than 90: restarts of 30 minutes are not restarts per hour", () => {
      history.saveRestarts(at(0), "pune", { "tracker/api-1/api": 3 });

      expect(history.restartsAnHourAgo(at(49), "pune")).toBeUndefined();
      expect(history.restartsAnHourAgo(at(50), "pune")).toBeDefined();
      expect(history.restartsAnHourAgo(at(90), "pune")).toBeDefined();
      expect(history.restartsAnHourAgo(at(91), "pune")).toBeUndefined();
    });

    it("finds a snapshot on the other side of midnight", () => {
      history.saveRestarts(new Date("2026-12-18T23:30:00.000Z"), "pune", { "tracker/api-1/api": 9 });

      expect(history.restartsAnHourAgo(new Date("2026-12-19T00:30:00.000Z"), "pune")?.counts).toEqual({ "tracker/api-1/api": 9 });
    });
  });

  describe("prune", () => {
    it("deletes the day files of days that ended more than 7 days ago, in every series", () => {
      for (const day of [8, 10, 11, 12, 18]) {
        const when = new Date(`2026-12-${String(day).padStart(2, "0")}T06:00:00.000Z`);
        history.saveSites(when, [{ ...site(0, 200), timestamp: when.toISOString() }]);
        history.saveTracker(when, [{ ...period(0, 3000), timestamp: when.toISOString() }]);
        history.saveRestarts(when, "pune", {});
      }

      // 18 Dec, 12:00. The 10th ended at midnight, more than 7 days ago. The 11th ended 6.5 days ago.
      const deleted = history.prune(at(0));

      expect(deleted).toEqual([
        "sites/2026-12-08.jsonl",
        "sites/2026-12-10.jsonl",
        "tracker/2026-12-08.jsonl",
        "tracker/2026-12-10.jsonl",
        "restarts/2026-12-08.jsonl",
        "restarts/2026-12-10.jsonl",
      ]);
      for (const series of ["sites", "tracker", "restarts"]) {
        expect(files(series)).toEqual(["2026-12-11.jsonl", "2026-12-12.jsonl", "2026-12-18.jsonl"]);
      }
      expect(history.prune(at(0))).toEqual([]);
    });

    it("keeps as many days as it is told to", () => {
      const short = fileHistory({ dataDir, keepDays: 1 });
      short.saveSites(new Date(T0 - 2 * DAY_MS), [site(-2 * 24 * 60, 200)]);
      short.saveSites(at(0), [site(0, 200)]);

      expect(short.prune(at(0))).toEqual(["sites/2026-12-16.jsonl"]);
      expect(short.sitesBefore(at(1))).toHaveLength(1);
    });
  });
});

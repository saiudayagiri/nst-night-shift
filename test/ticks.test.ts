import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunLog } from "../src/log.ts";
import { fileTickStore, newTick, pickTick, tickIdOf, type TickStore } from "../src/ticks.ts";
import { checkpointFile } from "../src/workflow/runner.ts";
import { readRunLog } from "./workflow/helpers.ts";

const T0 = Date.parse("2026-12-18T12:00:00.000Z");
const INTERVAL = 30 * 60_000;

describe("tick ids", () => {
  it("are the tick's time to the second, in a form that is a file name", () => {
    expect(tickIdOf(new Date("2026-12-19T20:30:07.000Z"))).toBe("tick-2026-12-19T20-30-07Z");
    expect(() => checkpointFile("data", tickIdOf(new Date(T0)))).not.toThrow();
  });

  it("sort by time", () => {
    const ids = [T0 + 86_400_000, T0, T0 + INTERVAL].map((ms) => tickIdOf(new Date(ms)));

    expect(ids.toSorted()).toEqual([T0, T0 + INTERVAL, T0 + 86_400_000].map((ms) => tickIdOf(new Date(ms))));
  });

  it("cut a new tick's time to the whole second, so the id says all of it", () => {
    expect(newTick(T0 + 4321)).toEqual({ id: "tick-2026-12-18T12-00-04Z", now: "2026-12-18T12:00:04.000Z" });
  });
});

describe("fileTickStore", () => {
  let dataDir: string;
  let store: TickStore;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "night-shift-ticks-"));
    store = fileTickStore(dataDir, createRunLog({ dataDir }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("has no tick in flight and no last tick at first", () => {
    expect(store.current()).toBeUndefined();
    expect(store.last()).toBeUndefined();
  });

  it("remembers the tick in flight across processes, under <dataDir>/ticks", () => {
    const tick = newTick(T0);

    store.begin(tick);

    expect(fileTickStore(dataDir).current()).toEqual(tick);
    expect(JSON.parse(readFileSync(join(dataDir, "ticks", "current.json"), "utf8"))).toEqual(tick);
  });

  it("clears the tick in flight when it finishes and remembers it as the last one, with its status", () => {
    const tick = newTick(T0);
    store.begin(tick);

    store.finish(tick, "succeeded", new Date(T0 + 42_000));

    expect(store.current()).toBeUndefined();
    expect(existsSync(join(dataDir, "ticks", "current.json"))).toBe(false);
    expect(fileTickStore(dataDir).last()).toEqual({ ...tick, status: "succeeded", finishedAt: "2026-12-18T12:00:42.000Z" });
  });

  it("uses $DATA_DIR when no data dir is given", () => {
    vi.stubEnv("DATA_DIR", dataDir);

    fileTickStore().begin(newTick(T0));

    expect(store.current()).toEqual(newTick(T0));
  });

  it.each([
    ["is not JSON", '{"id":"tick-2026'],
    ["is not a tick", '{"id":"../../etc/passwd","now":"2026-12-18T12:00:00.000Z"}'],
    ["has a time that is not a time", '{"id":"tick-1","now":"noon"}'],
  ])("treats a current.json that %s as no tick, and says so", (_name, text) => {
    mkdirSync(join(dataDir, "ticks"));
    writeFileSync(join(dataDir, "ticks", "current.json"), text);

    expect(store.current()).toBeUndefined();
    expect(readRunLog(dataDir)).toMatchObject([{ event: "tick.state_unreadable", level: "warn" }]);
  });
});

describe("pickTick", () => {
  let dataDir: string;
  let store: TickStore;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "night-shift-pick-"));
    store = fileTickStore(dataDir);
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("starts a new tick at the present time when none is in flight", () => {
    expect(pickTick(store, T0 + 250, INTERVAL)).toEqual({ tick: newTick(T0), resumed: false });
  });

  it("continues the tick in flight, with its own id and time, while it is younger than one interval", () => {
    const tick = newTick(T0);
    store.begin(tick);

    expect(pickTick(store, T0 + 90_000, INTERVAL)).toEqual({ tick, resumed: true });
    expect(pickTick(store, T0 + INTERVAL - 1, INTERVAL)).toEqual({ tick, resumed: true });
  });

  it("gives up a tick that was cut off an interval ago or more, and starts a new one", () => {
    const stale = newTick(T0);
    store.begin(stale);

    expect(pickTick(store, T0 + INTERVAL, INTERVAL)).toEqual({ tick: newTick(T0 + INTERVAL), resumed: false, abandoned: stale });
  });

  it("gives up a tick from the future: the clock was set back", () => {
    const future = newTick(T0 + 5 * INTERVAL);
    store.begin(future);

    expect(pickTick(store, T0, INTERVAL)).toEqual({ tick: newTick(T0), resumed: false, abandoned: future });
  });
});

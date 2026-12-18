import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunLog } from "../src/log.js";

function readLines(file: string): unknown[] {
  return readFileSync(file, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}

describe("createRunLog", () => {
  let dataDir: string;
  let clock: Date;
  const now = () => clock;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "night-shift-log-"));
    clock = new Date("2026-12-22T18:30:00.000Z");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("writes one JSON line to runlog/YYYY-MM-DD.jsonl", () => {
    const log = createRunLog({ dataDir, now });

    const file = log.write("info", "tick.started", { tick: 1 });

    expect(file).toBe(join(dataDir, "runlog", "2026-12-22.jsonl"));
    expect(readFileSync(file, "utf8")).toBe(
      '{"tick":1,"ts":"2026-12-22T18:30:00.000Z","level":"info","event":"tick.started"}\n',
    );
  });

  it("appends, one line per event, with the level of the helper used", () => {
    const log = createRunLog({ dataDir, now });

    log.info("tick.started");
    log.warn("site.slow", { url: "https://os.nstsdc.org", latencyMs: 4200 });
    log.error("tick.failed");

    expect(readLines(join(log.dir, "2026-12-22.jsonl"))).toEqual([
      { ts: "2026-12-22T18:30:00.000Z", level: "info", event: "tick.started" },
      {
        ts: "2026-12-22T18:30:00.000Z",
        level: "warn",
        event: "site.slow",
        url: "https://os.nstsdc.org",
        latencyMs: 4200,
      },
      { ts: "2026-12-22T18:30:00.000Z", level: "error", event: "tick.failed" },
    ]);
  });

  it("starts a new file when the UTC date changes", () => {
    const log = createRunLog({ dataDir, now });

    log.info("before midnight");
    clock = new Date("2026-12-23T00:00:00.000Z");
    log.info("after midnight");

    expect(readdirSync(log.dir).sort()).toEqual(["2026-12-22.jsonl", "2026-12-23.jsonl"]);
    expect(readLines(join(log.dir, "2026-12-23.jsonl"))).toEqual([
      { ts: "2026-12-23T00:00:00.000Z", level: "info", event: "after midnight" },
    ]);
  });

  it("does not let a field overwrite ts, level or event", () => {
    const log = createRunLog({ dataDir, now });

    const file = log.write("info", "tick.started", { ts: "never", level: "error", event: "other" });

    expect(readLines(file)).toEqual([{ ts: "2026-12-22T18:30:00.000Z", level: "info", event: "tick.started" }]);
  });

  it("writes errors and bigints in a readable form", () => {
    const log = createRunLog({ dataDir, now });

    const file = log.write("error", "check.failed", { cause: new TypeError("fetch failed"), bytes: 2n ** 64n });

    expect(readLines(file)).toEqual([
      expect.objectContaining({
        cause: expect.objectContaining({ name: "TypeError", message: "fetch failed" }) as unknown,
        bytes: "18446744073709551616",
      }),
    ]);
  });

  it("still logs the event when the fields cannot be serialized", () => {
    const log = createRunLog({ dataDir, now });
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const file = log.write("warn", "check.odd", { circular });

    expect(readLines(file)).toEqual([
      {
        ts: "2026-12-22T18:30:00.000Z",
        level: "warn",
        event: "check.odd",
        logError: expect.stringMatching(/circular/i) as unknown,
      },
    ]);
  });

  it("uses the real clock by default", () => {
    const before = Date.now();

    const file = createRunLog({ dataDir }).write("info", "tick.started");

    const [entry] = readLines(file);
    const ts = Date.parse((entry as { ts: string }).ts);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(Date.now());
  });

  it("writes under $DATA_DIR when no dataDir is given", () => {
    vi.stubEnv("DATA_DIR", dataDir);

    expect(createRunLog().dir).toBe(join(dataDir, "runlog"));
  });

  it("falls back to ./data when $DATA_DIR is empty", () => {
    vi.stubEnv("DATA_DIR", "");

    expect(createRunLog().dir).toBe(join("data", "runlog"));
  });
});

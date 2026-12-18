import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, runSpike } from "../../src/workflow/spike.ts";
import { eventNames, readRunLog } from "./helpers.ts";

describe("the checkpoint spike", () => {
  let dataDir: string;
  let printed: string[];
  const print = (line: string) => void printed.push(line);

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "night-shift-spike-"));
    printed = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("runs scout then verifier on the fake model and exits 0", async () => {
    const code = await main({ DATA_DIR: dataDir }, print);

    expect(code).toBe(0);
    expect(printed).toEqual([`run spike succeeded: "verified (Verify: 1 candidate from pid ${String(process.pid)})"`]);
    expect(eventNames(readRunLog(dataDir)).filter((name) => name.startsWith("model."))).toEqual([
      "model.called:scout",
      "model.called:verifier",
    ]);
  });

  it("prints the resume line when it starts again with the same run id", async () => {
    await main({ DATA_DIR: dataDir, RUN_ID: "tick-7" }, print);
    printed = [];

    const code = await main({ DATA_DIR: dataDir, RUN_ID: "tick-7" }, print);

    expect(code).toBe(0);
    expect(printed).toEqual([
      expect.stringMatching(/^resumed from checkpoint workflow_checkpoint_\S+ with nothing left to run$/),
      expect.stringMatching(/^run tick-7 succeeded: /),
    ]);
  });

  it("holds step 2 inside its model call while the hold file exists", async () => {
    const holdFile = join(dataDir, "hold");
    writeFileSync(holdFile, "");
    let settled = false;

    const pending = main({ DATA_DIR: dataDir, SPIKE_HOLD_FILE: holdFile }, print).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => {
      expect(eventNames(readRunLog(dataDir))).toContain("model.holding:verifier");
    });

    expect(settled).toBe(false);
    expect(eventNames(readRunLog(dataDir))).not.toContain("step.finished:verifier");
    rmSync(holdFile);
    expect(await pending).toBe(0);
    expect(eventNames(readRunLog(dataDir))).toContain("step.finished:verifier");
  });

  it("does not hold when the hold file is not there", async () => {
    const code = await main({ DATA_DIR: dataDir, SPIKE_HOLD_FILE: join(dataDir, "hold") }, print);

    expect(code).toBe(0);
    expect(eventNames(readRunLog(dataDir))).not.toContain("model.holding:verifier");
  });

  it("writes under $DATA_DIR when no data dir is given", async () => {
    vi.stubEnv("DATA_DIR", dataDir);

    const { run } = await runSpike({ runId: "tick-1" });

    expect(run.status).toBe("succeeded");
    expect(readRunLog(dataDir).at(-1)).toMatchObject({ event: "run.finished", runId: "tick-1" });
  });
});

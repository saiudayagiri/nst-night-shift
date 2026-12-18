import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkpointFile, loadCheckpoint } from "../../src/workflow/runner.ts";
import { SCOUT, VERIFIER } from "../../src/workflow/spike.ts";
import { readRunLog, type LogEntry } from "./helpers.ts";

const SPIKE = fileURLToPath(new URL("../../src/workflow/spike.ts", import.meta.url));
const RUN_ID = "pull-the-plug";

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface Started {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly exited: Promise<Exit>;
  readonly output: () => string;
}

/**
 * The pull-the-plug test: the spike runs in a real child process (plain `node`, which strips the
 * types), is killed with SIGKILL while step 2 is in flight, and is started again.
 * No network and no key: the model is the fake one in src/workflow/spike.ts.
 */
describe("a run whose process is killed with SIGKILL during step 2", () => {
  let dataDir: string;
  let holdFile: string;
  let children: ChildProcess[];

  /** Starts the spike the way the pod would: same run id, same data dir. */
  function startSpike(): Started {
    const child = spawn(process.execPath, [SPIKE], {
      env: { ...process.env, DATA_DIR: dataDir, RUN_ID, SPIKE_HOLD_FILE: holdFile },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        output += chunk;
      });
    }
    const exited = new Promise<Exit>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        resolve({ code, signal });
      });
    });
    if (child.pid === undefined) {
      throw new Error("the spike did not start");
    }
    return { child, pid: child.pid, exited, output: () => output };
  }

  /** Polls the run log until the line shows up. The step waits on the hold file, so there is no race to lose. */
  async function untilLogged(started: Started, wanted: (entry: LogEntry) => boolean): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (!readRunLog(dataDir).some(wanted)) {
      if (started.child.exitCode !== null || Date.now() > deadline) {
        throw new Error(`the spike never got there. Output:\n${started.output()}`);
      }
      await sleep(20);
    }
  }

  function logged(event: string, step?: string): LogEntry[] {
    return readRunLog(dataDir).filter((entry) => entry.event === event && (step === undefined || entry.step === step));
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "night-shift-crash-"));
    holdFile = join(dataDir, "hold-step-2");
    children = [];
  });

  afterEach(() => {
    for (const child of children) {
      child.kill("SIGKILL");
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("finishes after a restart without running step 1 again", { timeout: 30_000 }, async () => {
    // First process: step 2 waits inside its model call for as long as the hold file exists.
    writeFileSync(holdFile, "");
    const first = startSpike();
    await untilLogged(first, (entry) => entry.event === "model.holding" && entry.step === VERIFIER);

    // At this moment the newest checkpoint on disk is the one taken after step 1.
    const atKill = loadCheckpoint(checkpointFile(dataDir, RUN_ID));
    expect(atKill?.checkpoint).toMatchObject({
      phase: "after_superstep",
      completedNodeIds: ["input", SCOUT],
      nextNodeIds: [VERIFIER],
    });

    first.child.kill("SIGKILL");
    expect(await first.exited).toEqual({ code: null, signal: "SIGKILL" });
    expect(logged("step.finished", VERIFIER)).toEqual([]);
    expect(logged("run.finished")).toEqual([]);

    // Second process: same run id and data dir, and nothing holds step 2 any more.
    rmSync(holdFile);
    const second = startSpike();
    expect(await second.exited, second.output()).toEqual({ code: 0, signal: null });

    // Step 1 ran once, in the first process. Its step record and its model call were never repeated.
    expect(logged("step.started", SCOUT)).toHaveLength(1);
    expect(logged("step.finished", SCOUT)).toHaveLength(1);
    expect(logged("model.called", SCOUT).map((entry) => entry.pid)).toEqual([first.pid]);

    // Step 2 was in flight at the kill, so it ran again from its start, in the second process.
    expect(logged("model.called", VERIFIER).map((entry) => entry.pid)).toEqual([first.pid, second.pid]);
    expect(logged("step.finished", VERIFIER)).toMatchObject([{ status: "succeeded" }]);

    // The run log and the process output both carry the resume line, naming the checkpoint from before the kill.
    const message = `resumed from checkpoint ${String(atKill?.checkpoint.id)} at step verifier`;
    expect(logged("run.resumed")).toMatchObject([
      { runId: RUN_ID, checkpointId: atKill?.checkpoint.id, steps: [VERIFIER], message },
    ]);
    expect(second.output()).toContain(message);

    // The run finished, and its output quotes step 1's answer from the first process.
    expect(logged("run.finished")).toMatchObject([{ runId: RUN_ID, status: "succeeded", level: "info" }]);
    expect(second.output()).toContain(
      `run ${RUN_ID} succeeded: "verified (Verify: 1 candidate from pid ${String(first.pid)})"`,
    );
    expect(loadCheckpoint(checkpointFile(dataDir, RUN_ID))?.checkpoint.phase).toBe("finished");
  });
});

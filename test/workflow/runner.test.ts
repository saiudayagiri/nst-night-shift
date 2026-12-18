import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OmegaRuntime, ProviderRegistry, agentStep, defineWorkflow, type AgentWorkflow } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunLog, type RunLog } from "../../src/log.ts";
import {
  CheckpointError,
  checkpointFile,
  loadCheckpoint,
  pruneCheckpoints,
  quarantineCheckpoint,
  runCrashSafe,
  saveCheckpoint,
  type CrashSafeRunResult,
  type SavedCheckpoint,
} from "../../src/workflow/runner.ts";
import { FAKE_MODEL_ID, SCOUT, VERIFIER, scoutAgent, spikeAgents, spikeWorkflow, verifierAgent } from "../../src/workflow/spike.ts";
import { eventNames, readRunLog } from "./helpers.ts";

describe("runCrashSafe", () => {
  let dataDir: string;
  /** The step of every model call, in order. */
  let calls: string[];
  /** How many model calls still fail, per step. */
  let failures: Record<string, number>;
  /** Runs inside the verifier's model call, while step 2 is in flight. */
  let duringVerifier: () => void;

  const model = functionModel({
    id: FAKE_MODEL_ID,
    respond: (request) => {
      const step = request.agent.id;
      calls.push(step);
      if (step === VERIFIER) {
        duringVerifier();
      }
      const left = failures[step] ?? 0;
      if (left > 0) {
        failures[step] = left - 1;
        throw new Error(`${step} is down`);
      }
      return `${step} answer ${String(calls.length)}`;
    },
  });

  interface StartOptions {
    workflow?: AgentWorkflow;
    tick?: number;
    log?: RunLog;
  }

  /** What a process does on start: the same runner options every time. */
  function start(runId: string, options: StartOptions = {}): Promise<CrashSafeRunResult> {
    return runCrashSafe({
      runId,
      workflow: options.workflow ?? spikeWorkflow(),
      input: { tick: options.tick ?? 1 },
      runner: { runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }), agents: spikeAgents },
      dataDir,
      ...(options.log === undefined ? {} : { log: options.log }),
    });
  }

  function saved(runId: string): SavedCheckpoint {
    const found = loadCheckpoint(checkpointFile(dataDir, runId));
    if (found === undefined) {
      throw new Error(`no checkpoint for ${runId}`);
    }
    return found;
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "night-shift-runner-"));
    calls = [];
    failures = {};
    duringVerifier = () => undefined;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("runs a new run and logs every step start and finish", async () => {
    const { run, resumedFrom } = await start("tick-1");

    expect(run.status).toBe("succeeded");
    expect(run.output).toBe("verifier answer 2");
    expect(resumedFrom).toBeUndefined();
    expect(calls).toEqual([SCOUT, VERIFIER]);
    expect(eventNames(readRunLog(dataDir))).toEqual([
      "run.started",
      "step.started:input",
      "step.finished:input",
      "checkpoint.saved",
      "step.started:scout",
      "step.finished:scout",
      "checkpoint.saved",
      "step.started:verifier",
      "step.finished:verifier",
      "checkpoint.saved",
      "step.started:final",
      "step.finished:final",
      "checkpoint.saved",
      "checkpoint.saved",
      "run.finished",
    ]);
    expect(readRunLog(dataDir).at(-1)).toMatchObject({
      level: "info",
      runId: "tick-1",
      workflowId: "checkpoint-spike",
      workflowRunId: run.id,
      status: "succeeded",
    });
  });

  it("keeps the newest checkpoint in checkpoints/<runId>.json and leaves no tmp file", async () => {
    const { run } = await start("tick-1");

    expect(readdirSync(join(dataDir, "checkpoints"))).toEqual(["tick-1.json"]);
    expect(saved("tick-1")).toMatchObject({
      runId: "tick-1",
      workflowId: "checkpoint-spike",
      workflowRunId: run.id,
      checkpoint: { id: run.checkpoints.at(-1)?.id, phase: "finished" },
    });
  });

  it("has each checkpoint on disk before the next step starts", async () => {
    let onDisk: SavedCheckpoint | undefined;
    duringVerifier = () => {
      onDisk = saved("tick-1");
    };

    await start("tick-1");

    expect(onDisk?.checkpoint).toMatchObject({
      phase: "after_superstep",
      completedNodeIds: ["input", SCOUT],
      nextNodeIds: [VERIFIER],
    });
  });

  it("continues from the checkpoint a killed process left behind, without running step 1 again", async () => {
    // What is on disk while step 2 is in flight is what a SIGKILL at that moment leaves behind.
    duringVerifier = () => {
      saveCheckpoint(checkpointFile(dataDir, "tick-2"), { ...saved("tick-1"), runId: "tick-2" });
    };
    await start("tick-1");
    const left = saved("tick-2").checkpoint;
    duringVerifier = () => undefined;
    calls = [];

    const { run, resumedFrom } = await start("tick-2");

    const message = `resumed from checkpoint ${left.id} at step verifier`;
    expect(resumedFrom).toEqual({ checkpointId: left.id, phase: "after_superstep", steps: [VERIFIER], message });
    expect(calls).toEqual([VERIFIER]);
    expect(run.status).toBe("succeeded");
    // Step 1's answer came from the checkpoint: the verifier was shown it and the run kept its record.
    expect(run.steps.find((step) => step.nodeId === SCOUT)?.output).toMatchObject({ content: "scout answer 1" });
    const log = readRunLog(dataDir).filter((entry) => entry.runId === "tick-2");
    expect(eventNames(log)).toEqual([
      "run.resumed",
      "step.started:verifier",
      "step.finished:verifier",
      "checkpoint.saved",
      "step.started:final",
      "step.finished:final",
      "checkpoint.saved",
      "checkpoint.saved",
      "run.finished",
    ]);
    expect(log[0]).toMatchObject({ level: "info", workflowId: "checkpoint-spike", checkpointId: left.id, message });
    expect(saved("tick-2").checkpoint.phase).toBe("finished");
  });

  it("re-runs only the failed step when the saved run failed, with the input it started with", async () => {
    failures = { [VERIFIER]: 1 };

    const failed = await start("tick-1");

    expect(failed.run.status).toBe("failed");
    expect(saved("tick-1").checkpoint.phase).toBe("failed");
    const firstLog = readRunLog(dataDir);
    expect(firstLog.find((entry) => entry.event === "step.failed")).toMatchObject({
      level: "error",
      step: VERIFIER,
      error: "verifier is down",
    });
    expect(firstLog.at(-1)).toMatchObject({
      event: "run.finished",
      level: "error",
      status: "failed",
      error: "verifier is down",
    });
    const failedCheckpointId = saved("tick-1").checkpoint.id;
    calls = [];

    const { run, resumedFrom } = await start("tick-1", { tick: 2 });

    expect(resumedFrom).toMatchObject({
      phase: "failed",
      steps: [VERIFIER],
      message: `resumed from checkpoint ${failedCheckpointId} at step verifier`,
    });
    expect(calls).toEqual([VERIFIER]);
    expect(run.status).toBe("succeeded");
    expect(run.steps.find((step) => step.nodeId === "input")?.input).toEqual({ tick: 1 });
  });

  it("runs nothing when the saved run had already finished", async () => {
    const first = await start("tick-1");
    calls = [];

    const { run, resumedFrom } = await start("tick-1");

    const checkpointId = first.run.checkpoints.at(-1)?.id;
    expect(resumedFrom).toMatchObject({
      phase: "finished",
      steps: [],
      message: `resumed from checkpoint ${String(checkpointId)} with nothing left to run`,
    });
    expect(calls).toEqual([]);
    expect(run.status).toBe("succeeded");
    expect(run.output).toBe(first.run.output);
  });

  it("logs a retry of a step as a warning", async () => {
    const workflow = defineWorkflow({
      id: "retrying",
      name: "Retrying",
      steps: [agentStep(SCOUT, scoutAgent, { input: "go", retry: { maxAttempts: 2 } })],
    }).workflow;
    failures = { [SCOUT]: 1 };

    const { run } = await start("tick-1", { workflow });

    expect(run.status).toBe("succeeded");
    expect(calls).toEqual([SCOUT, SCOUT]);
    expect(readRunLog(dataDir).find((entry) => entry.event === "step.retrying")).toMatchObject({
      level: "warn",
      step: SCOUT,
      error: "scout is down",
    });
  });

  it("fails the run instead of running a step ahead of a checkpoint that was not recorded", async () => {
    const real = createRunLog({ dataDir });
    let broken = true;
    const log: RunLog = {
      ...real,
      info: (event, fields) => {
        if (broken && event === "checkpoint.saved" && JSON.stringify(fields?.next) === JSON.stringify([VERIFIER])) {
          broken = false;
          throw new Error("disk full");
        }
        real.info(event, fields);
      },
    };

    const { run } = await start("tick-1", { log });

    expect(run.status).toBe("failed");
    expect(run.output).toEqual({ error: "disk full" });
    expect(calls).toEqual([SCOUT]);
  });

  it("uses $DATA_DIR and its run log by default", async () => {
    vi.stubEnv("DATA_DIR", dataDir);

    const { run } = await runCrashSafe({
      runId: "tick-1",
      workflow: spikeWorkflow(),
      input: { tick: 1 },
      runner: { runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }), agents: spikeAgents },
    });

    expect(run.status).toBe("succeeded");
    expect(saved("tick-1").checkpoint.phase).toBe("finished");
    expect(readRunLog(dataDir).at(-1)).toMatchObject({ event: "run.finished", runId: "tick-1" });
  });

  it.each(["", "../tick-1", "a/b", ".hidden", "x".repeat(129)])("rejects the run id %j", async (runId) => {
    await expect(start(runId)).rejects.toThrow(CheckpointError);
    expect(calls).toEqual([]);
  });

  describe("with a checkpoint file it cannot use", () => {
    let file: string;

    beforeEach(() => {
      file = checkpointFile(dataDir, "tick-1");
      mkdirSync(join(dataDir, "checkpoints"));
    });

    /** The run started from its first step, finished, and the unusable file is in `checkpoints/bad`. */
    function expectFreshRun(result: CrashSafeRunResult, reason: RegExp): void {
      expect(result.run.status).toBe("succeeded");
      expect(result.resumedFrom).toBeUndefined();
      expect(calls).toEqual([SCOUT, VERIFIER]);
      const bad = readdirSync(join(dataDir, "checkpoints", "bad"));
      expect(bad).toEqual([expect.stringMatching(/^tick-1\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/)]);
      expect(result.quarantined).toBe(join(dataDir, "checkpoints", "bad", bad[0] ?? ""));
      const entries = readRunLog(dataDir);
      expect(entries.filter((entry) => entry.event === "checkpoint.quarantined")).toMatchObject([
        { level: "error", runId: "tick-1", movedTo: result.quarantined, reason: expect.stringMatching(reason) as string },
      ]);
      expect(eventNames(entries)).toContain("run.started");
      expect(eventNames(entries)).not.toContain("run.resumed");
      expect(saved("tick-1").checkpoint.phase).toBe("finished");
    }

    it("moves a file that is not JSON aside and starts the run from its first step", async () => {
      writeFileSync(file, '{"runId":');

      expectFreshRun(await start("tick-1"), /tick-1\.json: cannot parse checkpoint/);
      expect(readFileSync(join(dataDir, "checkpoints", "bad", readdirSync(join(dataDir, "checkpoints", "bad"))[0] ?? ""), "utf8")).toBe('{"runId":');
    });

    it("moves JSON that is not a saved checkpoint aside", async () => {
      writeFileSync(file, JSON.stringify({ runId: "tick-1", checkpoint: { id: 7 } }));

      expectFreshRun(await start("tick-1"), /tick-1\.json: not a saved checkpoint/);
    });

    it("moves a checkpoint that belongs to another run aside", async () => {
      await start("tick-2");
      saveCheckpoint(file, saved("tick-2"));
      calls = [];
      rmSync(join(dataDir, "runlog"), { recursive: true });

      expectFreshRun(await start("tick-1"), /tick-1\.json: checkpoint belongs to run "tick-2"/);
    });

    it("moves a file it cannot read aside", async () => {
      mkdirSync(file);

      expectFreshRun(await start("tick-1"), /tick-1\.json: cannot read checkpoint/);
    });

    it("does not crash-loop: the start after the bad one resumes like any other", async () => {
      writeFileSync(file, "not a checkpoint");
      await start("tick-1");
      calls = [];

      const { run, resumedFrom, quarantined } = await start("tick-1");

      expect(run.status).toBe("succeeded");
      expect(resumedFrom?.phase).toBe("finished");
      expect(quarantined).toBeUndefined();
      expect(calls).toEqual([]);
      expect(readdirSync(join(dataDir, "checkpoints", "bad"))).toHaveLength(1);
    });

    it("starts afresh when the workflow's steps changed since the checkpoint was taken", async () => {
      failures[VERIFIER] = 1;
      expect((await start("tick-1")).run.status).toBe("failed");
      calls = [];
      rmSync(join(dataDir, "runlog"), { recursive: true });
      const changed = defineWorkflow({
        id: "checkpoint-spike",
        name: "Checkpoint spike",
        steps: [
          agentStep(SCOUT, scoutAgent, { input: "Tick {{input.tick}}: list candidate findings." }),
          agentStep(VERIFIER, verifierAgent, { input: "Verify twice: {{nodes.scout.content}}" }),
        ],
      }).workflow;

      const result = await start("tick-1", { workflow: changed });

      expect(result.run.status).toBe("succeeded");
      expect(result.resumedFrom).toBeUndefined();
      expect(calls).toEqual([SCOUT, VERIFIER]);
      expect(result.quarantined).toContain(join("checkpoints", "bad", "tick-1."));
      expect(readRunLog(dataDir).find((entry) => entry.event === "checkpoint.quarantined")).toMatchObject({
        reason: "the workflow's steps changed since the checkpoint was taken",
      });
    });
  });
});

describe("quarantineCheckpoint", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "night-shift-quarantine-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("moves the file to checkpoints/bad under the run id and the time", () => {
    const file = checkpointFile(dataDir, "tick-1");
    mkdirSync(join(dataDir, "checkpoints"));
    writeFileSync(file, "broken");

    const moved = quarantineCheckpoint(file, new Date("2026-12-22T18:30:00.123Z"));

    expect(moved).toBe(join(dataDir, "checkpoints", "bad", "tick-1.2026-12-22T18-30-00-123Z.json"));
    expect(readFileSync(moved, "utf8")).toBe("broken");
    expect(readdirSync(join(dataDir, "checkpoints"))).toEqual(["bad"]);
  });

  it("throws a CheckpointError when there is nothing to move", () => {
    expect(() => quarantineCheckpoint(checkpointFile(dataDir, "tick-1"))).toThrow(CheckpointError);
    expect(() => quarantineCheckpoint(checkpointFile(dataDir, "tick-1"))).toThrow(/cannot move the unusable checkpoint aside/);
  });
});

describe("pruneCheckpoints", () => {
  let dataDir: string;
  let dir: string;

  /** Writes a file whose modification time is `minutes` after a fixed start. */
  function touch(name: string, minutes: number): void {
    const path = join(dir, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "{}");
    const seconds = Date.parse("2026-12-22T18:00:00.000Z") / 1000 + minutes * 60;
    utimesSync(path, seconds, seconds);
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "night-shift-prune-"));
    dir = join(dataDir, "checkpoints");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("does nothing when there is no checkpoint directory", () => {
    expect(pruneCheckpoints({ dataDir })).toEqual([]);
  });

  it("keeps the 10 newest checkpoints of earlier runs and the current run's, and deletes the rest", () => {
    for (let n = 1; n <= 14; n += 1) {
      touch(`tick-${String(n).padStart(2, "0")}.json`, n);
    }
    // The run in flight is the oldest file here: a tick that was resumed.
    touch("tick-00.json", 0);

    const deleted = pruneCheckpoints({ dataDir, current: "tick-00" });

    expect(deleted.toSorted()).toEqual(["tick-01.json", "tick-02.json", "tick-03.json", "tick-04.json"]);
    expect(readdirSync(dir).sort()).toEqual(["tick-00.json", ...Array.from({ length: 10 }, (_, index) => `tick-${String(index + 5).padStart(2, "0")}.json`)]);
  });

  it("takes the number to keep, and the data dir from $DATA_DIR", () => {
    vi.stubEnv("DATA_DIR", dataDir);
    touch("a.json", 1);
    touch("b.json", 2);
    touch("c.json", 3);

    expect(pruneCheckpoints({ keep: 1 }).toSorted()).toEqual(["a.json", "b.json"]);
    expect(readdirSync(dir)).toEqual(["c.json"]);
  });

  it("removes the tmp file a killed write of an earlier run left, and not the current run's", () => {
    touch("tick-1.json", 1);
    touch("tick-1.json.tmp", 1);
    touch("tick-2.json.tmp", 2);

    expect(pruneCheckpoints({ dataDir, current: "tick-2" })).toEqual(["tick-1.json.tmp"]);
    expect(readdirSync(dir).sort()).toEqual(["tick-1.json", "tick-2.json.tmp"]);
  });

  it("thins checkpoints/bad the same way and leaves anything else alone", () => {
    for (let n = 1; n <= 12; n += 1) {
      touch(join("bad", `tick-${String(n).padStart(2, "0")}.2026.json`), n);
    }
    touch("notes.txt", 1);

    expect(pruneCheckpoints({ dataDir }).toSorted()).toEqual([join("bad", "tick-01.2026.json"), join("bad", "tick-02.2026.json")]);
    expect(readdirSync(join(dir, "bad"))).toHaveLength(10);
    expect(readdirSync(dir).sort()).toEqual(["bad", "notes.txt"]);
  });
});

describe("saveCheckpoint", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "night-shift-checkpoint-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const example: SavedCheckpoint = {
    runId: "tick-1",
    workflowId: "checkpoint-spike",
    workflowRunId: "workflow_run_1",
    savedAt: "2026-12-22T18:30:00.000Z",
    checkpoint: {
      id: "workflow_checkpoint_1",
      phase: "after_superstep",
      superstep: 1,
      createdAt: "2026-12-22T18:30:00.000Z",
      completedNodeIds: ["input", SCOUT],
      scheduledNodeIds: ["input", SCOUT],
      matchedEdgeIds: ["input-scout", "scout-verifier"],
      nextNodeIds: [VERIFIER],
      state: { input: { tick: 1 } },
    },
  };

  it("returns undefined when the run has no checkpoint yet", () => {
    expect(loadCheckpoint(checkpointFile(dataDir, "tick-1"))).toBeUndefined();
  });

  it("writes a checkpoint that loads back unchanged", () => {
    const file = checkpointFile(dataDir, "tick-1");

    saveCheckpoint(file, example);

    expect(file).toBe(join(dataDir, "checkpoints", "tick-1.json"));
    expect(loadCheckpoint(file)).toEqual(example);
  });

  it("replaces the previous checkpoint and a tmp file left by a killed write", () => {
    const file = checkpointFile(dataDir, "tick-1");
    saveCheckpoint(file, example);
    writeFileSync(`${file}.tmp`, '{"runId":"tick-1","checkp');
    const next: SavedCheckpoint = { ...example, checkpoint: { ...example.checkpoint, id: "workflow_checkpoint_2" } };

    saveCheckpoint(file, next);

    expect(loadCheckpoint(file)).toEqual(next);
    expect(readdirSync(join(dataDir, "checkpoints"))).toEqual(["tick-1.json"]);
  });

  it("still reads the previous checkpoint while a half-written tmp file sits next to it", () => {
    const file = checkpointFile(dataDir, "tick-1");
    saveCheckpoint(file, example);
    writeFileSync(`${file}.tmp`, '{"runId":"tick-1","checkp');

    expect(loadCheckpoint(file)).toEqual(example);
  });
});

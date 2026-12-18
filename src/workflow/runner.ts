import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  AgentWorkflowRunner,
  WorkflowGraphChangedError,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowRunnerOptions,
  type AgentWorkflowStreamEvent,
  type JsonValue,
} from "@future-agi/omega-core";
import { z } from "zod";
import { createRunLog, defaultDataDir, type LogLevel, type RunLog } from "../log.ts";

/**
 * Thrown when a run id cannot name a checkpoint file, by `loadCheckpoint` for a file it cannot use,
 * and when such a file cannot be moved aside. `runCrashSafe` itself does not fail on an unusable
 * checkpoint: it moves the file to `checkpoints/bad` and starts the run from its first step.
 * A step that fails is not an error here: the run comes back with status `failed`.
 */
export class CheckpointError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CheckpointError";
  }
}

/** What is in `<dataDir>/checkpoints/<runId>.json`: the newest checkpoint of the run and where it came from. */
export interface SavedCheckpoint {
  /** Night Shift's id for the run, which is also the file name. It stays the same across restarts. */
  readonly runId: string;
  readonly workflowId: string;
  /** Omega's id of the run or resume that took the checkpoint. Every resume gets a new one. */
  readonly workflowRunId: string;
  readonly savedAt: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
}

/** Set on the result when the run continued from a saved checkpoint instead of starting. */
export interface ResumedFrom {
  readonly checkpointId: string;
  readonly phase: AgentWorkflowCheckpoint["phase"];
  /** The steps the resume starts with. Empty when the saved run had already finished. */
  readonly steps: readonly string[];
  /** The run log line: `resumed from checkpoint <id> at step <name>`. */
  readonly message: string;
}

export interface CrashSafeRunOptions {
  /**
   * Names the run across restarts, for example one id per tick. The process that starts again with
   * the same id continues the run. Letters, digits, dot, dash and underscore only.
   */
  readonly runId: string;
  readonly workflow: AgentWorkflow;
  /** The workflow input for a new run. A resumed run keeps the input its checkpoint holds. */
  readonly input: JsonValue;
  /**
   * How to build the Omega runner: the runtime (models and tools) and the agents. A checkpoint holds
   * data, not code, so this must be the same in the process that starts a run and the one that resumes it.
   */
  readonly runner: Omit<AgentWorkflowRunnerOptions, "onEvent">;
  /** Defaults to `$DATA_DIR`, or `./data` when that is unset or empty. */
  readonly dataDir?: string;
  /** Defaults to the run log under `dataDir`. */
  readonly log?: RunLog;
}

export interface CrashSafeRunResult {
  readonly run: AgentWorkflowRunOutput;
  readonly resumedFrom?: ResumedFrom;
  /** Set when a checkpoint was there and could not be used: where it was moved to. The run then started from its first step. */
  readonly quarantined?: string;
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** How many checkpoint files of earlier runs are kept, and how many unusable ones. */
export const CHECKPOINTS_KEPT = 10;
const BAD_DIR = "bad";

/** Only what this module reads. Omega's `resume` checks the rest against the workflow. */
const savedCheckpointSchema = z.object({
  runId: z.string(),
  workflowId: z.string(),
  workflowRunId: z.string(),
  savedAt: z.string(),
  checkpoint: z.looseObject({
    id: z.string(),
    phase: z.enum(["after_superstep", "waiting", "failed", "finished"]),
    completedNodeIds: z.array(z.string()),
    scheduledNodeIds: z.array(z.string()),
    nextNodeIds: z.array(z.string()),
    state: z.record(z.string(), z.unknown()),
  }),
});

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** `<dataDir>/checkpoints/<runId>.json`. Throws when the run id could not be a plain file name. */
export function checkpointFile(dataDir: string, runId: string): string {
  if (!RUN_ID.test(runId)) {
    throw new CheckpointError(`invalid run id ${JSON.stringify(runId)}: use letters, digits, dot, dash and underscore`);
  }
  return join(dataDir, "checkpoints", `${runId}.json`);
}

/**
 * Replaces the checkpoint file in one step: write `<file>.tmp`, flush it to disk, then rename it over
 * the file. A kill at any point leaves either the previous checkpoint or the new one, never half of one.
 * One process writes a run at a time, so the tmp name is fixed and a leftover is simply overwritten.
 */
export function saveCheckpoint(file: string, saved: SavedCheckpoint): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(saved), { flush: true });
  renameSync(tmp, file);
}

/** The saved checkpoint, or `undefined` when the run has none yet. Throws when the file is there but unusable. */
export function loadCheckpoint(file: string): SavedCheckpoint | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return undefined;
    }
    throw new CheckpointError(`${file}: cannot read checkpoint: ${reason(cause)}`, { cause });
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new CheckpointError(`${file}: cannot parse checkpoint: ${reason(cause)}`, { cause });
  }
  const result = savedCheckpointSchema.safeParse(raw);
  if (!result.success) {
    throw new CheckpointError(`${file}: not a saved checkpoint\n${z.prettifyError(result.error)}`, {
      cause: result.error,
    });
  }
  return raw as SavedCheckpoint;
}

/**
 * Moves a checkpoint file that cannot be used to `checkpoints/bad/<runId>.<time>.json` and returns
 * the new path. The file is kept for a person to look at, and it is out of the way: the run can
 * start again from its first step, where it would otherwise fail on the same file at every start.
 */
export function quarantineCheckpoint(file: string, now: Date = new Date()): string {
  const badDir = join(dirname(file), BAD_DIR);
  const stamp = now.toISOString().replaceAll(/[:.]/g, "-");
  const moved = join(badDir, `${basename(file, ".json")}.${stamp}.json`);
  try {
    mkdirSync(badDir, { recursive: true });
    renameSync(file, moved);
  } catch (cause) {
    throw new CheckpointError(`${file}: cannot move the unusable checkpoint aside: ${reason(cause)}`, { cause });
  }
  return moved;
}

interface DatedFile {
  readonly path: string;
  readonly name: string;
  readonly modified: number;
}

/** The files of a directory that match, newest first. Empty when the directory is not there. */
function filesNewestFirst(dir: string, wanted: (name: string) => boolean): DatedFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter(wanted)
    .flatMap((name): DatedFile[] => {
      const path = join(dir, name);
      try {
        const stats = statSync(path);
        return stats.isFile() ? [{ path, name, modified: stats.mtimeMs }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.modified - a.modified || b.name.localeCompare(a.name));
}

export interface PruneCheckpointsOptions {
  /** Defaults to `$DATA_DIR`, or `./data` when that is unset or empty. */
  readonly dataDir?: string;
  /** The run that is in flight or about to be resumed. Its checkpoint is never deleted. */
  readonly current?: string;
  /** How many earlier checkpoints stay, and how many unusable ones. Default: 10. */
  readonly keep?: number;
}

/**
 * Deletes the checkpoint files of earlier runs, all but the newest `keep`. Every file other than
 * the current run's belongs to a run that is over: it finished, it failed, or it was given up for
 * a newer tick. The unusable files in `checkpoints/bad` are thinned the same way, and a tmp file
 * that a killed write of an earlier run left behind is removed. Returns the names it deleted.
 */
export function pruneCheckpoints(options: PruneCheckpointsOptions = {}): string[] {
  const dir = join(options.dataDir ?? defaultDataDir(), "checkpoints");
  const keep = options.keep ?? CHECKPOINTS_KEPT;
  const current = options.current === undefined ? undefined : `${options.current}.json`;
  const earlier = filesNewestFirst(dir, (name) => name.endsWith(".json") && name !== current);
  const leftovers = filesNewestFirst(dir, (name) => name.endsWith(".json.tmp") && name !== `${current ?? ""}.tmp`);
  const bad = filesNewestFirst(join(dir, BAD_DIR), (name) => name.endsWith(".json"));
  const doomed = [...earlier.slice(keep), ...leftovers, ...bad.slice(keep)];
  for (const { path } of doomed) {
    rmSync(path, { force: true });
  }
  return doomed.map(({ path }) => (dirname(path) === dir ? basename(path) : join(BAD_DIR, basename(path))));
}

/**
 * The steps a resume from this checkpoint runs first. A `failed` checkpoint lists no next steps:
 * Omega re-runs the steps that were scheduled and did not complete.
 */
function stepsToRun(checkpoint: AgentWorkflowCheckpoint): string[] {
  if (checkpoint.nextNodeIds.length > 0) {
    return [...checkpoint.nextNodeIds];
  }
  const completed = new Set(checkpoint.completedNodeIds);
  return checkpoint.scheduledNodeIds.filter((id) => !completed.has(id));
}

function describeResume(checkpoint: AgentWorkflowCheckpoint): ResumedFrom {
  const steps = stepsToRun(checkpoint);
  const where = steps.length > 0 ? `at step ${steps.join(", ")}` : "with nothing left to run";
  return {
    checkpointId: checkpoint.id,
    phase: checkpoint.phase,
    steps,
    message: `resumed from checkpoint ${checkpoint.id} ${where}`,
  };
}

function finishLevel(status: AgentWorkflowRunOutput["status"]): LogLevel {
  if (status === "succeeded") {
    return "info";
  }
  return status === "waiting" ? "warn" : "error";
}

/** A failed run's output is `{ error }`. */
function runError(output: AgentWorkflowRunOutput["output"]): string | undefined {
  if (typeof output === "object" && output !== null && !Array.isArray(output) && typeof output.error === "string") {
    return output.error;
  }
  return undefined;
}

/**
 * Runs a workflow so that a killed process can continue it.
 *
 * Omega takes a checkpoint after every superstep and awaits `onEvent` before it starts the next one,
 * so each checkpoint is on disk before the next step's side effect happens. When a checkpoint for
 * `runId` is already there, the run continues from it with `runner.resume`: finished steps do not run
 * again, and the step that was in flight runs again from its start (so its writes must be idempotent).
 *
 * Every step start and finish goes to the run log, and a resume logs
 * `resumed from checkpoint <id> at step <name>`.
 */
export async function runCrashSafe(options: CrashSafeRunOptions): Promise<CrashSafeRunResult> {
  const { runId, workflow } = options;
  const dataDir = options.dataDir ?? defaultDataDir();
  const log = options.log ?? createRunLog({ dataDir });
  const file = checkpointFile(dataDir, runId);

  let quarantined: string | undefined;
  /** The checkpoint cannot be used: out of the way with it, and the run starts from its first step. */
  function setAside(why: string): void {
    quarantined = quarantineCheckpoint(file);
    log.error("checkpoint.quarantined", {
      runId,
      movedTo: quarantined,
      reason: why.split("\n", 1)[0],
      message: `the checkpoint of run ${runId} cannot be used and was moved aside: the run starts again from its first step`,
    });
  }

  let saved: SavedCheckpoint | undefined;
  try {
    saved = loadCheckpoint(file);
    if (saved !== undefined && saved.runId !== runId) {
      throw new CheckpointError(`${file}: checkpoint belongs to run ${JSON.stringify(saved.runId)}`);
    }
  } catch (error) {
    if (!(error instanceof CheckpointError)) {
      throw error;
    }
    // Throwing here would fail every start of the process on the same file: a crash loop in a pod.
    saved = undefined;
    setAside(error.message);
  }

  function persist(event: AgentWorkflowStreamEvent, checkpoint: AgentWorkflowCheckpoint): void {
    saveCheckpoint(file, {
      runId,
      workflowId: event.workflowId,
      workflowRunId: event.workflowRunId,
      savedAt: event.timestamp,
      checkpoint,
    });
    log.info("checkpoint.saved", {
      runId,
      workflowRunId: event.workflowRunId,
      checkpointId: checkpoint.id,
      phase: checkpoint.phase,
      superstep: checkpoint.superstep,
      next: checkpoint.nextNodeIds,
    });
  }

  // Omega awaits this for every event. A throw here (a full disk, say) fails the run at that point,
  // so no step ever runs ahead of a checkpoint that did not reach the disk.
  function onEvent(event: AgentWorkflowStreamEvent): void {
    const step = {
      runId,
      workflowRunId: event.workflowRunId,
      step: event.nodeId,
      kind: event.nodeKind,
      superstep: event.superstep,
      attempt: event.attempt,
    };
    switch (event.kind) {
      case "workflow.checkpointed":
        if (event.checkpoint !== undefined) {
          persist(event, event.checkpoint);
        }
        break;
      case "workflow.step.started":
        log.info("step.started", step);
        break;
      case "workflow.step.finished":
        log.info("step.finished", { ...step, status: event.step?.status });
        break;
      case "workflow.step.retrying":
        log.warn("step.retrying", { ...step, error: event.error });
        break;
      case "workflow.step.failed":
        log.error("step.failed", { ...step, error: event.error });
        break;
      default:
        break;
    }
  }

  const runner = new AgentWorkflowRunner({ ...options.runner, onEvent });
  const base = { runId, workflowId: workflow.id };

  let run: AgentWorkflowRunOutput;
  let resumedFrom: ResumedFrom | undefined;
  if (saved === undefined) {
    log.info("run.started", base);
    run = await runner.run(workflow, { input: options.input });
  } else {
    const { checkpoint } = saved;
    resumedFrom = describeResume(checkpoint);
    log.info("run.resumed", { ...base, ...resumedFrom });
    try {
      run = await runner.resume(workflow, { input: checkpoint.state.input ?? options.input }, { checkpoint });
    } catch (error) {
      if (!(error instanceof WorkflowGraphChangedError)) {
        throw error;
      }
      // A deploy changed the steps in the middle of this run. Omega refuses before anything runs.
      resumedFrom = undefined;
      setAside("the workflow's steps changed since the checkpoint was taken");
      log.info("run.started", base);
      run = await runner.run(workflow, { input: options.input });
    }
  }

  log.write(finishLevel(run.status), "run.finished", {
    ...base,
    workflowRunId: run.id,
    status: run.status,
    error: runError(run.output),
  });
  return {
    run,
    ...(resumedFrom === undefined ? {} : { resumedFrom }),
    ...(quarantined === undefined ? {} : { quarantined }),
  };
}

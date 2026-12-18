import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  OmegaRuntime,
  ProviderRegistry,
  agentStep,
  defineWorkflow,
  type AgentSpec,
  type AgentWorkflow,
  type ModelProvider,
} from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import { createRunLog, defaultDataDir, type RunLog } from "../log.ts";
import { runCrashSafe, type CrashSafeRunResult } from "./runner.ts";

/**
 * The checkpoint spike (task 2): a two-step workflow, `scout` then `verifier`, on a fake model.
 * It exists to prove that a killed process continues its run; the real crew replaces it in task 7.
 *
 * Run it with `node src/workflow/spike.ts`. It reads `DATA_DIR`, `RUN_ID` (default `spike`) and
 * `SPIKE_HOLD_FILE`: while that file exists, step 2 waits inside its model call, which gives a test
 * (or a person with `kill -9`) a known moment to stop the process.
 */

export const FAKE_MODEL_ID = "fake";
export const SCOUT = "scout";
export const VERIFIER = "verifier";

const HOLD_POLL_MS = 20;

function spikeAgent(id: string, instructions: string): AgentSpec {
  // `tools: []` puts the step under Omega's strict allowlist: the agent is offered no tools at all.
  return { id, name: id, instructions, model: FAKE_MODEL_ID, tools: [] };
}

export const scoutAgent = spikeAgent(SCOUT, "List candidate findings.");
export const verifierAgent = spikeAgent(VERIFIER, "Check each candidate finding once.");
export const spikeAgents: readonly AgentSpec[] = [scoutAgent, verifierAgent];

/** `input → scout → verifier → final`. With no edges given, each step is its own superstep and so its own checkpoint. */
export function spikeWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: "checkpoint-spike",
    name: "Checkpoint spike",
    steps: [
      agentStep(SCOUT, scoutAgent, { input: "Tick {{input.tick}}: list candidate findings." }),
      agentStep(VERIFIER, verifierAgent, { input: "Verify: {{nodes.scout.content}}" }),
    ],
  }).workflow;
}

export interface FakeModelOptions {
  readonly log: RunLog;
  /** While this file exists, the verifier's model call does not return. */
  readonly holdFile?: string;
}

/**
 * A model that needs no network and no key. It logs every call, so the run log shows how often each
 * step really ran. The scout's answer names the process that produced it, and the verifier's answer
 * quotes what it was shown: after a resume, the output proves where step 1's result came from.
 */
export function createFakeModel({ log, holdFile }: FakeModelOptions): ModelProvider {
  return functionModel({
    id: FAKE_MODEL_ID,
    respond: async (request) => {
      const step = request.agent.id;
      log.info("model.called", { step, pid: process.pid });
      if (step === SCOUT) {
        return `1 candidate from pid ${String(process.pid)}`;
      }
      if (holdFile !== undefined && existsSync(holdFile)) {
        log.info("model.holding", { step, pid: process.pid, holdFile });
        while (existsSync(holdFile)) {
          await sleep(HOLD_POLL_MS);
        }
      }
      const shown = request.messages.at(-1)?.content;
      return `verified (${typeof shown === "string" ? shown : ""})`;
    },
  });
}

export interface SpikeOptions {
  readonly runId: string;
  readonly dataDir?: string;
  readonly holdFile?: string;
}

export async function runSpike(options: SpikeOptions): Promise<CrashSafeRunResult> {
  const dataDir = options.dataDir ?? defaultDataDir();
  const log = createRunLog({ dataDir });
  const model = createFakeModel(options.holdFile === undefined ? { log } : { log, holdFile: options.holdFile });
  // Built the same way on every start: a checkpoint holds data, and the model and agents come from here.
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return runCrashSafe({
    runId: options.runId,
    workflow: spikeWorkflow(),
    input: { tick: 1 },
    runner: { runtime, agents: spikeAgents },
    dataDir,
    log,
  });
}

function setting(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

/** Returns the process exit code: 0 when the run succeeded. */
export async function main(
  env: NodeJS.ProcessEnv = process.env,
  print: (line: string) => void = console.log,
): Promise<number> {
  const runId = setting(env.RUN_ID) ?? "spike";
  const dataDir = setting(env.DATA_DIR);
  const holdFile = setting(env.SPIKE_HOLD_FILE);
  const { run, resumedFrom } = await runSpike({
    runId,
    ...(dataDir === undefined ? {} : { dataDir }),
    ...(holdFile === undefined ? {} : { holdFile }),
  });
  if (resumedFrom !== undefined) {
    print(resumedFrom.message);
  }
  print(`run ${runId} ${run.status}: ${JSON.stringify(run.output)}`);
  return run.status === "succeeded" ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await main();
}

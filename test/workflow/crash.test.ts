import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STEPS } from "../../src/crew.ts";
import { tickIdOf } from "../../src/ticks.ts";
import { checkpointFile, loadCheckpoint } from "../../src/workflow/runner.ts";
import { SCOUT, VERIFIER } from "../../src/workflow/spike.ts";
import type { FakeIssue } from "../helpers/fake-github.ts";
import { ISSUES_REPO, SITE_URLS, T0, TICK_MS, TRACKER_REPO } from "../helpers/fake-world.ts";
import { readRunLog, type LogEntry } from "./helpers.ts";

const SPIKE = fileURLToPath(new URL("../../src/workflow/spike.ts", import.meta.url));
const TICK = fileURLToPath(new URL("./tick-fixture.ts", import.meta.url));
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

/** Starts a script with plain `node`, which strips the types, the way the pod starts Night Shift. */
function startNode(script: string, env: NodeJS.ProcessEnv, children: ChildProcess[]): Started {
  const child = spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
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
    throw new Error(`${script} did not start`);
  }
  return { child, pid: child.pid, exited, output: () => output };
}

/** Polls the run log until the line shows up. The step waits on a hold file, so there is no race to lose. */
async function untilLogged(dataDir: string, started: Started, wanted: (entry: LogEntry) => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!readRunLog(dataDir).some(wanted)) {
    if (started.child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`the process never got there. Output:\n${started.output()}`);
    }
    await sleep(20);
  }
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
    return startNode(SPIKE, { DATA_DIR: dataDir, RUN_ID, SPIKE_HOLD_FILE: holdFile }, children);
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
    await untilLogged(dataDir, first, (entry) => entry.event === "model.holding" && entry.step === VERIFIER);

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

/**
 * The same test on the real thing: `src/main.ts --once` with the real crew, the real Clerk and the
 * real GitHub client, over the fake world of test/helpers/fake-world.ts. The fake GitHub keeps its
 * issues in a file, so a second process sees what the first one opened.
 */
describe("a tick whose process is killed with SIGKILL during the Verifier step", () => {
  let dataDir: string;
  let holdFile: string;
  let children: ChildProcess[];

  /** Starts Night Shift for one tick, with the wall clock at `now`. */
  function startTick(now: number): Started {
    return startNode(TICK, { DATA_DIR: dataDir, FIXTURE_HOLD_FILE: holdFile, FIXTURE_NOW: String(now) }, children);
  }

  function logged(event: string, step?: string): LogEntry[] {
    return readRunLog(dataDir).filter((entry) => entry.event === event && (step === undefined || entry.step === step));
  }

  function openIssues(): FakeIssue[] {
    const file = join(dataDir, "fake-github.json");
    if (!existsSync(file)) {
      return [];
    }
    return (JSON.parse(readFileSync(file, "utf8")) as { issues: FakeIssue[] }).issues.filter((issue) => issue.state === "open");
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "night-shift-crash-tick-"));
    holdFile = join(dataDir, "hold-verifier");
    children = [];
    const config = { clusters: [{ name: "pune", kubeconfig: "/secrets/pune.kubeconfig" }], urls: SITE_URLS, repo: TRACKER_REPO, issuesRepo: ISSUES_REPO };
    writeFileSync(join(dataDir, "config.json"), JSON.stringify(config));
  });

  afterEach(() => {
    for (const child of children) {
      child.kill("SIGKILL");
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("continues at the Verifier with the same tick id, and the Clerk opens each issue once", { timeout: 60_000 }, async () => {
    const tickId = tickIdOf(new Date(T0));

    // First process: the Verifier's second look at the repo waits for as long as the hold file exists.
    writeFileSync(holdFile, "");
    const first = startTick(T0);
    await untilLogged(dataDir, first, (entry) => entry.event === "fixture.holding");

    // The checks are done and checkpointed, the Verifier is in flight, and nothing was filed yet.
    const atKill = loadCheckpoint(checkpointFile(dataDir, tickId));
    expect(atKill?.checkpoint.phase).toBe("after_superstep");
    expect(atKill?.checkpoint.nextNodeIds).toEqual([STEPS.verifier]);
    expect(logged("step.started", STEPS.verifier)).toHaveLength(1);
    expect(openIssues()).toEqual([]);

    first.child.kill("SIGKILL");
    expect(await first.exited).toEqual({ code: null, signal: "SIGKILL" });
    expect(logged("step.finished", STEPS.verifier)).toEqual([]);
    expect(logged("tick.finished")).toEqual([]);

    // Second process, a few seconds later by its clock: same data dir, nothing holds the Verifier.
    rmSync(holdFile);
    const second = startTick(T0 + 5000);
    expect(await second.exited, second.output()).toEqual({ code: 0, signal: null });

    // It took over the dead process's lock and continued the same tick: same id, same time.
    const message = `resumed from checkpoint ${String(atKill?.checkpoint.id)} at step verifier`;
    expect(second.output()).toContain(message);
    expect(logged("run.resumed")).toMatchObject([{ runId: tickId, steps: [STEPS.verifier], message }]);
    expect(logged("tick.starting")).toMatchObject([{ tickId, now: new Date(T0).toISOString() }]);
    expect(logged("tick.resuming")).toMatchObject([{ tickId, now: new Date(T0).toISOString() }]);

    // The checks ran once, in the first process. The Verifier ran in both: it was in flight at the kill.
    for (const step of [STEPS.shiftLead, STEPS.clusterScout, STEPS.siteProber, STEPS.repoKeeper, STEPS.dataChecker]) {
      expect(logged("step.started", step), step).toHaveLength(1);
    }
    expect(logged("step.started", STEPS.verifier)).toHaveLength(2);
    expect(logged("step.finished", STEPS.verifier)).toMatchObject([{ status: "succeeded" }]);
    expect(logged("fixture.pulls_listed").map((entry) => [entry.pid, entry.listing])).toEqual([
      [first.pid, 1],
      [first.pid, 2],
      [second.pid, 1],
    ]);
    expect(logged("fixture.model_called").map((entry) => entry.pid)).toEqual([second.pid]);

    // The tick finished, and every problem has exactly one issue.
    expect(logged("tick.finished")).toMatchObject([{ tickId, status: "succeeded", resumed: true }]);
    const afterResume = openIssues().map((issue) => issue.title);
    expect(afterResume.toSorted()).toEqual([
      `CI failing: ci/${TRACKER_REPO}/main (repo)`,
      "Node not Ready: node/pune-w-2 (pune)",
      `PRs waiting for a review: ${TRACKER_REPO} (repo)`,
      "Tracker data stale: tracker/os.nstsdc.org/all (tracker)",
      "Tracker data stale: tracker/os.nstsdc.org/month (tracker)",
    ]);
    expect(logged("clerk.issue_created").map((entry) => entry.tickId)).toEqual([tickId, tickId, tickId, tickId, tickId]);

    // Third process: started again in the same slot, it starts a second tick, and that one opens nothing.
    const third = startTick(T0 + 10_000);
    expect(await third.exited, third.output()).toEqual({ code: 0, signal: null });
    expect(third.output()).not.toContain("resumed from checkpoint");
    expect(openIssues().map((issue) => issue.title)).toEqual(afterResume);
    expect(logged("clerk.issue_created")).toHaveLength(5);

    // And the next slot's tick, half an hour later, finds the same problems and the same five issues.
    const fourth = startTick(T0 + TICK_MS);
    expect(await fourth.exited, fourth.output()).toEqual({ code: 0, signal: null });
    expect(openIssues().map((issue) => issue.title)).toEqual(afterResume);
    expect(logged("clerk.issue_created")).toHaveLength(5);
  });
});

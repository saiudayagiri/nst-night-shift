import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CheckRun } from "../../src/fixer/github.ts";
import { readGateMarker, readPrMarker } from "../../src/fixer/marker.ts";
import { fileFixerState } from "../../src/fixer/state.ts";
import { buildFixer } from "../../src/fixer/tick.ts";
import { config, issue, REPO, TICK, TOKEN, world, type World } from "./helpers.ts";

const TICK2 = { id: "tick-2026-12-20T02-00-00Z", now: "2026-12-20T02:00:00.000Z" };
const TICK3 = { id: "tick-2026-12-20T03-00-00Z", now: "2026-12-20T03:00:00.000Z" };
const KEY = "AZ-key-0001";

const run = (name: string, conclusion: string | null, status = "completed", output?: string): CheckRun => ({
  name,
  status,
  conclusion,
  ...(output === undefined ? {} : { output }),
});
const GREEN = [run("SonarQube", "success"), run("test", "success")];
const RED = [run("SonarQube", "failure"), run("test", "success")];
const FAILED_GATE = { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "40" }] };

/** A world where tick 1 has opened PR 1. The checker and the publisher see a changed worktree. */
async function openPull(target: Record<string, unknown> = {}): Promise<World> {
  const w = world({ config: config(target), exec: { status: " M app/x.ts\n" } });
  expect((await w.crew.runTick(TICK)).status).toBe("succeeded");
  expect(fileFixerState(w.dataDir).get(KEY)).toMatchObject({ status: "pr-open", pr: 1 });
  w.github.writes.length = 0;
  return w;
}

const state = (w: World) => fileFixerState(w.dataDir).get(KEY);
const gateOf = (w: World) => readGateMarker(w.github.pulls[0]?.body ?? "");

describe("the gate watcher", () => {
  it("merges (squash) when the gate and every check passed, and records it", async () => {
    const w = await openPull({ autoMerge: true });
    w.github.runs = GREEN;
    expect((await w.crew.runTick(TICK2)).status).toBe("succeeded");
    expect(w.github.writes).toEqual(["body 1", "merge 1"]);
    expect(state(w)).toMatchObject({ status: "merged", gate: { result: "passed" } });
    expect(gateOf(w)).toMatchObject({ result: "passed" });
    expect(w.sonar.urls.some((url) => url.includes("project_status") && url.includes("projectKey=saiudayagiri_Open-Source-Tracker-NST") && url.includes("pullRequest=1"))).toBe(true);
  });

  it("labels the PR ready, once, when autoMerge is off", async () => {
    const w = await openPull();
    w.github.runs = GREEN;
    await w.crew.runTick(TICK2);
    expect(w.github.writes).toEqual(["labels 1 night-shift-fix:ready", "body 1"]);
    expect(state(w)).toMatchObject({ status: "pr-open", gate: { result: "ready" } });
    expect(gateOf(w)).toMatchObject({ result: "ready" });
    w.github.writes.length = 0;
    await w.crew.runTick(TICK3);
    expect(w.github.writes).toEqual([]);
  });

  it("leaves a PR whose checks are still running", async () => {
    const w = await openPull({ autoMerge: true });
    w.github.runs = [run("SonarQube", null, "in_progress"), run("test", "success")];
    await w.crew.runTick(TICK2);
    expect(w.github.writes).toEqual(["body 1"]);
    expect(state(w)).toMatchObject({ status: "pr-open", gate: { result: "waiting" } });
    expect(gateOf(w)).toMatchObject({ result: "waiting" });
    // no check run for the gate yet: still waiting
    w.github.writes.length = 0;
    w.github.runs = [];
    await w.crew.runTick(TICK3);
    expect(w.github.writes).toEqual([]);
  });

  it("records a PR a person merged or closed, and does nothing else", async () => {
    const merged = await openPull({ autoMerge: true });
    await merged.github.merge(1);
    merged.github.writes.length = 0;
    await merged.crew.runTick(TICK2);
    expect(state(merged)).toMatchObject({ status: "merged" });
    expect(state(merged)?.reasons.at(-1)).toBe("merged by a person");
    expect(merged.github.writes).toEqual([]);

    const closed = await openPull({ autoMerge: true });
    await closed.github.close(1);
    closed.github.writes.length = 0;
    await closed.crew.runTick(TICK2);
    expect(state(closed)).toMatchObject({ status: "closed-by-human" });
    expect(closed.github.writes).toEqual([]);
  });

  it("merges once when the process died between the merge and the state write", async () => {
    const w = await openPull({ autoMerge: true });
    w.github.runs = GREEN;
    await w.crew.runTick(TICK2);
    expect(w.github.writes.filter((write) => write.startsWith("merge"))).toEqual(["merge 1"]);
    // The crash: GitHub has the merge, the state has the step before it.
    fileFixerState(w.dataDir).update(KEY, { status: "pr-open", gate: { result: "merging", sha: "abc", conditions: [] } });
    await w.crew.runTick(TICK3);
    expect(w.github.writes.filter((write) => write.startsWith("merge"))).toEqual(["merge 1"]);
    expect(state(w)).toMatchObject({ status: "merged" });
    expect(state(w)?.reasons.at(-1)).toBe("merged, gate passed");
  });

  it("resumes the same Tirion session with the new Sonar issues when the gate fails, and pushes to the same branch", async () => {
    const w = await openPull({ autoMerge: true });
    w.github.runs = [run("SonarQube", "failure", "completed", "Quality Gate failed"), run("test", "success")];
    w.sonar.gate = FAILED_GATE;
    w.sonar.prIssues = [issue("AZ-new-1", { rule: "typescript:S3358", message: "Extract this nested ternary.", file: "app/x.ts", line: 9 })];
    await w.crew.runTick(TICK2);

    expect(w.tirion.calls).toHaveLength(2);
    const second = w.tirion.calls[1];
    expect(second?.args.slice(0, 2)).toEqual(["--resume", "sess_fake1"]);
    expect(second?.cwd).toContain("worktrees");
    const prompt = readFileSync(second?.args[3]?.slice(1) ?? "", "utf8");
    expect(prompt).toContain("Attempt 2");
    expect(prompt).toContain("new_coverage is 40");
    expect(prompt).toContain("typescript:S3358 app/x.ts:9: Extract this nested ternary.");
    expect(prompt).toContain("Do NOT commit");

    const git = w.exec.gitCalls().map((args) => args.join(" "));
    expect(git.some((line) => line.startsWith("worktree add -B night-shift/fix-AZ-key-0001") && line.endsWith("origin/night-shift/fix-AZ-key-0001"))).toBe(true);
    expect(git.filter((line) => line.includes(" commit -m ")).at(-1)).toContain("(attempt 2)");
    expect(w.exec.pushes()).toEqual(Array(2).fill("push origin refs/heads/night-shift/fix-AZ-key-0001:refs/heads/night-shift/fix-AZ-key-0001"));

    expect(w.github.writes).toEqual(["body 1", "body 1"]);
    expect(w.github.pulls).toHaveLength(1);
    expect(w.github.comments).toEqual(["#1: Attempt 2: new_coverage is 40 (limit LT 80) → Tirion changed app/x.ts"]);
    expect(state(w)).toMatchObject({ status: "pr-open", pr: 1, attempts: 2, sessions: ["sess_fake1", "sess_fake2"], gate: { result: "waiting" } });
    expect(state(w)?.retry).toBeUndefined();
    expect(readPrMarker(w.github.pulls[0]?.body ?? "")).toMatchObject({ issueKey: KEY, attempt: 2, session: "sess_fake2" });
    expect(gateOf(w)).toMatchObject({ result: "waiting", attempt: 2 });
  });

  it("retries when a test check fails and the gate passed, with the check's text", async () => {
    const w = await openPull();
    w.github.runs = [run("SonarQube", "success"), run("test", "failure", "completed", "2 tests failed")];
    await w.crew.runTick(TICK2);
    const prompt = readFileSync(w.tirion.calls[1]?.args[3]?.slice(1) ?? "", "utf8");
    expect(prompt).toContain("check test failed");
    expect(prompt).toContain("test: 2 tests failed");
  });

  it("closes the PR with a comment when the gate fails a second time, and does not run Tirion again", async () => {
    const w = await openPull({ autoMerge: true });
    w.github.runs = RED;
    w.sonar.gate = FAILED_GATE;
    await w.crew.runTick(TICK2);
    expect(state(w)).toMatchObject({ status: "pr-open", attempts: 2 });
    w.github.writes.length = 0;
    w.github.comments.length = 0;
    await w.crew.runTick(TICK3);

    expect(w.tirion.calls).toHaveLength(2);
    expect(w.github.writes).toEqual(["close 1"]);
    expect(w.github.comments).toEqual(["#1: Closed by Night Shift: the quality gate failed twice: new_coverage is 40 (limit LT 80). Needs a human."]);
    expect(state(w)).toMatchObject({ status: "closed-needs-human", gate: { result: "closed", conditions: ["new_coverage is 40 (limit LT 80)"] } });
    expect(gateOf(w)).toEqual({ result: "closed", attempt: 2, conditions: ["new_coverage is 40 (limit LT 80)"] });
    expect(w.github.pulls[0]?.state).toBe("closed");
  });

  it("closes right away when maxAttempts is 1", async () => {
    const w = await openPull({ maxAttempts: 1 });
    w.github.runs = RED;
    await w.crew.runTick(TICK2);
    expect(w.tirion.calls).toHaveLength(1);
    expect(state(w)).toMatchObject({ status: "closed-needs-human" });
    expect(w.github.comments[0]).toContain("Closed by Night Shift: the quality gate failed: check SonarQube failed. Needs a human.");
  });

  it("uses the configured name of the gate check", async () => {
    const w = await openPull({ autoMerge: true, gateCheckName: "Sonar gate" });
    w.github.runs = [run("SonarQube", "failure"), run("Sonar gate", "success")];
    // the other job failed, so this is a failure of the checks, not of the gate
    await w.crew.runTick(TICK2);
    expect(w.tirion.calls).toHaveLength(2);
    w.github.runs = [run("Sonar gate", "success"), run("test", "success")];
    await w.crew.runTick(TICK3);
    expect(state(w)).toMatchObject({ status: "merged" });
  });

  it("closes the PR as needing a human when the resumed Tirion run fails", async () => {
    const w = await openPull();
    w.github.runs = RED;
    w.sonar.gate = FAILED_GATE;
    const failing = buildFixer({ ...w.deps, tirion: () => Promise.resolve({ code: 1, stdout: "", stderr: "boom" }) });
    await failing.runTick(TICK2);
    expect(state(w)).toMatchObject({ status: "closed-needs-human", attempts: 2 });
    expect(w.github.comments[0]).toContain("the retry did not run (tirion exited with 1)");
    expect(w.github.writes).toEqual(["close 1"]);
  });

  it("closes the PR when the retry's diff is rejected by the checker", async () => {
    const w = await openPull();
    w.github.runs = RED;
    const rejecting = buildFixer({ ...w.deps, exec: world({ exec: { numstat: "1\t1\tsecrets/key.ts\n", status: " M app/x.ts\n" } }).deps.exec });
    await rejecting.runTick(TICK2);
    expect(state(w)).toMatchObject({ status: "rejected" });
    w.github.writes.length = 0;
    await w.crew.runTick(TICK3);
    expect(state(w)).toMatchObject({ status: "closed-needs-human" });
    expect(w.github.comments.at(-1)).toContain("the retry could not be completed (files outside allowedPaths");
    expect(w.github.writes).toEqual(["close 1"]);
  });

  it("writes nothing in a dry run, and the token never reaches a comment or a body", async () => {
    const w = await openPull({ autoMerge: true });
    const before = readFileSync(`${w.dataDir}/state.json`, "utf8");
    const dry = world({ config: config({ autoMerge: true }), dryRun: true, dataDir: w.dataDir, github: w.github });
    w.github.runs = RED;
    await dry.crew.runTick(TICK2);
    expect(readFileSync(`${w.dataDir}/state.json`, "utf8")).toBe(before);
    expect(w.github.writes).toEqual([]);
    expect(dry.tirion.calls).toEqual([]);

    w.github.runs = RED;
    w.sonar.gate = FAILED_GATE;
    await w.crew.runTick(TICK3);
    for (const text of [...w.github.comments, ...w.github.pulls.map((pull) => pull.body)]) {
      expect(text).not.toContain(TOKEN);
    }
    expect(REPO).toContain("/");
  });
});

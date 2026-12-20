import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { demoGitHub, readDemoIssues } from "../../src/demo/fake-github.ts";
import { main as demoMain } from "../../src/demo/main.ts";
import { runPlug, type PlugChild, type PlugSpawn } from "../../src/demo/plug.ts";
import { describeStep, runDemo } from "../../src/demo/run.ts";
import { STUDENT_NAMESPACE } from "../../src/demo/world.ts";
import type { GitHubRequest } from "../../src/tools/github.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "demo-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function capture(): { lines: string[]; print: (line: string) => void } {
  const lines: string[] = [];
  return { lines, print: (line) => lines.push(line) };
}

function logLines(dataDir: string): Record<string, unknown>[] {
  const folder = join(dataDir, "runlog");
  return readdirSync(folder).flatMap((name) =>
    readFileSync(join(folder, name), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  );
}

describe("the demo pipeline, in process", () => {
  it("runs the real crew over the simulated world and files one issue per root problem", async () => {
    const out = capture();
    const code = await runDemo({ dataDir: dir, stepDelayMs: 0, print: out.print });

    expect(code).toBe(0);
    const issues = readDemoIssues(join(dir, "github.json"));
    expect(issues.map((issue) => issue.title)).toEqual([
      "Crash loop: deployment/shop/checkout-api (demo)",
      "Volumes cannot be mounted: node/demo-w-2/volumes (demo)",
      "PRs waiting for a review: demo/demo-app (repo)",
      "User runs stopped: user-runs/demo (demo)",
      "Slow request: host/docs.demo.example (sites)",
    ]);
    expect(issues.every((issue) => issue.state === "open")).toBe(true);
    // Each step prints a line as it starts and one as it ends.
    expect(out.lines.some((line) => line.endsWith("] step verifier ..."))).toBe(true);
    expect(out.lines.some((line) => /\] step verifier \.\.\. done \(\d+ findings confirmed\)$/.test(line))).toBe(true);
    expect(out.lines.at(-1)).toBe("5 issues (5 open, 0 closed)");
  });

  it("puts the three stuck pods and the site under their roots, and the timeout is a finding", async () => {
    await runDemo({ dataDir: dir, stepDelayMs: 0, print: () => undefined });
    const finished = logLines(dir).find((line) => line.event === "tick.finished");
    const findings = finished?.findings as { kind: string; subject: string; fingerprint: string; root?: string }[];
    const volume = findings.find((finding) => finding.kind === "volume-mount-failed");
    const pending = findings.filter((finding) => finding.kind === "pod-pending");

    expect(pending).toHaveLength(3);
    expect(new Set(pending.map((finding) => finding.root))).toEqual(new Set([volume?.fingerprint]));
    expect(findings.some((finding) => finding.kind === "site-down" && finding.subject === "site/shop.demo.example")).toBe(true);
  });

  it("keeps the student's namespace out of every issue and comment (counts only)", async () => {
    await runDemo({ dataDir: dir, stepDelayMs: 0, print: () => undefined });
    const file = readFileSync(join(dir, "github.json"), "utf8");

    expect(file).not.toContain(STUDENT_NAMESPACE);
    expect(file).toContain("User runs stopped");
  });
});

describe("resume after a crash", () => {
  it("continues the round at the step that was running, without re-running finished steps or filing twice", async () => {
    const controller = new AbortController();
    const first = capture();
    const code = await runDemo({
      dataDir: dir,
      stepDelayMs: 1,
      print: first.print,
      signal: controller.signal,
      // The process "dies" in the Verifier: it never comes back from the wait.
      pause: (step) => {
        if (step === "verifier") {
          controller.abort();
          return new Promise<void>(() => undefined);
        }
        return Promise.resolve();
      },
    });
    expect(code).toBe(130);
    expect(readDemoIssues(join(dir, "github.json"))).toEqual([]);
    expect(existsSync(join(dir, "ticks", "current.json"))).toBe(true);

    const second = capture();
    expect(await runDemo({ dataDir: dir, stepDelayMs: 0, print: second.print })).toBe(0);

    expect(second.lines.some((line) => /resumed from checkpoint \S+ at step verifier$/.test(line))).toBe(true);
    // Finished steps are not run again.
    expect(second.lines.filter((line) => /step (shift-lead|cluster-scout|site-prober) \.\.\./.test(line))).toEqual([]);
    expect(second.lines.some((line) => line.includes("step clerk ... done"))).toBe(true);
    const titles = readDemoIssues(join(dir, "github.json")).map((issue) => issue.title);
    expect(titles).toHaveLength(5);
    expect(new Set(titles).size).toBe(5);
  });

  it("does not file again when a round that already ran the Clerk is run once more", async () => {
    await runDemo({ dataDir: dir, stepDelayMs: 0, print: () => undefined, rounds: 2 });

    expect(readDemoIssues(join(dir, "github.json"))).toHaveLength(5);
  });
});

describe("--fix-after", () => {
  it("clears the problems after round 1 and closes the issues after 3 clean rounds, with the close note", async () => {
    const out = capture();
    const code = await runDemo({ dataDir: dir, stepDelayMs: 0, print: out.print, rounds: 3, fixAfter: 1 });

    expect(code).toBe(0);
    // 3 rounds leave only 2 clean ones, so the demo adds the round the Clerk needs.
    expect(out.lines.some((line) => line.startsWith("note: Night Shift closes an issue after 3 clean rounds"))).toBe(true);
    expect(out.lines.filter((line) => / round \d succeeded$/.test(line))).toHaveLength(4);
    const issues = readDemoIssues(join(dir, "github.json"));
    expect(issues).toHaveLength(5);
    expect(issues.every((issue) => issue.state === "closed")).toBe(true);
    expect(out.lines.some((line) => line.includes("close note: Closed by Night Shift") && line.includes("absent for 3 ticks"))).toBe(true);
    expect(out.lines.at(-6)).toBe("5 issues (0 open, 5 closed)");
  });
});

describe("--report and --reset", () => {
  it("prints the morning report for the demo data", async () => {
    await runDemo({ dataDir: dir, stepDelayMs: 0, print: () => undefined });
    const out = capture();

    expect(await runDemo({ dataDir: dir, report: true, print: out.print })).toBe(0);
    expect(out.lines.join("\n")).toContain("# Night Shift morning report");
    expect(out.lines.join("\n")).toContain("Crash loop");
  });

  it("deletes the data directory", async () => {
    await runDemo({ dataDir: dir, stepDelayMs: 0, print: () => undefined });
    const out = capture();

    expect(await runDemo({ dataDir: dir, reset: true, print: out.print })).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });

  it("rejects a flag that is not a whole number", async () => {
    const out = capture();

    expect(await demoMain(["--rounds", "many"], out.print)).toBe(2);
    expect(out.lines.join("\n")).toContain("--rounds needs a whole number");
  });
});

describe("describeStep", () => {
  it("says what each step found", () => {
    expect(describeStep("verifier", { findings: [1, 2, 3], dropped: [1] })).toBe("3 findings confirmed, 1 dropped");
    expect(describeStep("cluster-scout", { findings: [1] })).toBe("1 candidate findings");
    expect(describeStep("clerk", { clerk: { created: [1, 2], updated: [], closed: [1] } })).toBe("2 issues opened, 0 updated, 1 closed");
  });
});

describe("the fake GitHub", () => {
  const request = (method: GitHubRequest["method"], body?: unknown): GitHubRequest => ({
    method,
    headers: {},
    signal: new AbortController().signal,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const base = "https://api.github.com/repos/demo/x";

  it("creates, comments, closes and keeps all of it in the file for the next process", async () => {
    const file = join(dir, "github.json");
    const github = demoGitHub({ file, repo: "demo/x" });
    expect((await github.fetch(`${base}/issues`, request("POST", { title: "t", labels: ["a"] }))).status).toBe(422);
    expect((await github.fetch(`${base}/labels`, request("POST", { name: "a" }))).status).toBe(201);
    expect((await github.fetch(`${base}/issues`, request("POST", { title: "t", body: "b", labels: ["a"] }))).status).toBe(201);
    expect((await github.fetch(`${base}/issues/1/comments`, request("POST", { body: "hello" }))).status).toBe(201);
    expect((await github.fetch(`${base}/issues/1`, request("PATCH", { state: "closed" }))).status).toBe(200);
    expect((await github.fetch(`${base}/issues/9`, request("PATCH", { state: "closed" }))).status).toBe(404);

    const again = demoGitHub({ file, repo: "demo/x" });
    expect(again.issues()).toMatchObject([{ number: 1, title: "t", state: "closed", comments: ["hello"] }]);
    const listed = await (await again.fetch(`${base}/issues?state=open&labels=a`, request("GET"))).json();
    expect(listed).toEqual([]);
  });
});

describe("demo:plug logic", () => {
  /** A child that prints what it is told to and ends when it is killed or told to end. */
  function fakeChild(script: { lines: string[]; exitCode: number | null; endsBy?: "kill" | "itself" }): PlugChild & { killed: boolean } {
    const listeners: ((line: string) => void)[] = [];
    const seen: string[] = [];
    let end: (code: number | null) => void = () => undefined;
    const exited = new Promise<number | null>((resolve) => {
      end = resolve;
    });
    const child = {
      killed: false,
      onLine(listener: (line: string) => void) {
        for (const line of seen) {
          listener(line);
        }
        listeners.push(listener);
      },
      kill() {
        child.killed = true;
        end(null);
      },
      exited,
    };
    queueMicrotask(() => {
      for (const line of script.lines) {
        seen.push(line);
        for (const listener of listeners) {
          listener(line);
        }
      }
      if (script.endsBy === "itself") {
        end(script.exitCode);
      }
    });
    return child;
  }

  function plug(children: ReturnType<typeof fakeChild>[], issues: Record<string, string[]>, extra: { timeoutMs?: number } = {}) {
    const spawned: (readonly string[])[] = [];
    const spawn: PlugSpawn = (args) => {
      spawned.push(args);
      const child = children.shift();
      if (child === undefined) {
        throw new Error("more processes than the test planned");
      }
      return child;
    };
    const removed: string[] = [];
    const out = capture();
    const run = runPlug({
      spawn,
      readIssues: (where) => (issues[where.split("/").at(-1) ?? ""] ?? []).map((title) => ({ title })),
      remove: (where) => removed.push(where),
      root: "root",
      print: out.print,
      timeoutMs: extra.timeoutMs ?? 1000,
    });
    return { run, spawned, removed, out };
  }

  const reference = (): ReturnType<typeof fakeChild> => fakeChild({ lines: ["round 1 succeeded"], exitCode: 0, endsBy: "itself" });
  const killedRun = (): ReturnType<typeof fakeChild> => fakeChild({ lines: ["[10:00:00] step shift-lead ... done (checklist ready)", "[10:00:02] step verifier ..."], exitCode: null });
  const resumedRun = (extra: string[] = ["[10:00:09] resumed from checkpoint workflow_checkpoint_1 at step verifier"], code = 0): ReturnType<typeof fakeChild> =>
    fakeChild({ lines: [...extra, "[10:00:11] round 1 succeeded"], exitCode: code, endsBy: "itself" });

  it("PASSes when the second run resumed and the issues equal an uninterrupted run's", async () => {
    const killed = killedRun();
    const { run, spawned, removed } = plug([reference(), killed, resumedRun()], { killed: ["a", "b"], reference: ["b", "a"] });
    const result = await run;

    expect(result.pass).toBe(true);
    expect(result.reason).toContain("resumed from checkpoint workflow_checkpoint_1 at step verifier");
    expect(killed.killed).toBe(true);
    expect(spawned.map((args) => args.join(" "))).toEqual(["--data-dir root/reference", "--data-dir root/killed", "--data-dir root/killed"]);
    expect(removed).toEqual(["root/killed", "root/reference"]);
  });

  it("FAILs when the second run did not resume from a checkpoint", async () => {
    const { run } = plug([reference(), killedRun(), resumedRun(["[10:00:09] round 1, tick t"])], { killed: ["a"], reference: ["a"] });

    const result = await run;
    expect(result.pass).toBe(false);
    expect(result.reason).toContain("did not print 'resumed from checkpoint'");
  });

  it("FAILs when an issue was created twice", async () => {
    const { run } = plug([reference(), killedRun(), resumedRun()], { killed: ["a", "a"], reference: ["a", "b"] });

    const result = await run;
    expect(result.pass).toBe(false);
    expect(result.reason).toContain("created twice");
  });

  it("FAILs when the issues differ from an uninterrupted run", async () => {
    const { run } = plug([reference(), killedRun(), resumedRun()], { killed: ["a"], reference: ["a", "b"] });

    const result = await run;
    expect(result.pass).toBe(false);
    expect(result.reason).toContain("1 instead of 2");
  });

  it("FAILs when the second run exits with an error", async () => {
    const { run } = plug([reference(), killedRun(), resumedRun(undefined, 1)], { killed: ["a"], reference: ["a"] });

    expect(await run).toEqual({ pass: false, reason: "the second run exited with code 1" });
  });

  it("FAILs when the step never starts", async () => {
    const silent = fakeChild({ lines: ["Night Shift demo"], exitCode: null });
    const { run } = plug([reference(), silent], {}, { timeoutMs: 20 });

    const result = await run;
    expect(result.pass).toBe(false);
    expect(result.reason).toContain("did not start");
    expect(silent.killed).toBe(true);
  });
});

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertFixBranch, FixerConfigError, parseFixerConfig } from "../../src/fixer/config.ts";
import { fileFixerState } from "../../src/fixer/state.ts";
import { prBody } from "../../src/fixer/tick.ts";
import { readRunLog } from "../workflow/helpers.ts";
import { config, fakeGitHub, firstTarget, issue, REPO, TICK, TOKEN, world } from "./helpers.ts";

function allFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

describe("the fixer tick, live", () => {
  it("picks, fixes, checks, commits, pushes a fix branch and opens one labelled PR", async () => {
    const w = world();
    const result = await w.crew.runTick(TICK);
    expect(result.status).toBe("succeeded");
    expect(result.summary).toMatchObject({ picked: 1, fixed: 1, rejected: 0, prs: 1 });

    const state = fileFixerState(w.dataDir).get("AZ-key-0001");
    expect(state).toMatchObject({ status: "pr-open", pr: 1, branch: "night-shift/fix-AZ-key-0001", attempts: 1, sessions: ["sess_fake1"], cost: 0.42 });
    expect(state?.checked).toMatchObject({ lint: "passed", test: "passed", files: ["app/x.ts"] });

    // tirion: prompt file, workspace access, the config's limits, cwd is the worktree
    const [tirion] = w.tirion.calls;
    expect(tirion?.args).toEqual(expect.arrayContaining(["--access", "workspace", "--allow-network=registry.npmjs.org", "--format", "result-json", "--max-model-requests", "30"]));
    expect(tirion?.args[1]).toMatch(/^@.*AZ-key-0001\.md$|^@.*night-shift.*\.md$|^@.*fix-AZ-key-0001\.md$/);
    expect(tirion?.cwd).toContain("worktrees");
    const prompt = readFileSync(tirion?.args[1]?.slice(1) ?? "", "utf8");
    expect(prompt).toContain("typescript:S1481");
    expect(prompt).toContain("Dead code is bad.");
    expect(prompt).toContain("Do NOT commit");

    const git = w.exec.gitCalls().map((args) => args.join(" "));
    expect(git.some((line) => line.startsWith("worktree add -B night-shift/fix-AZ-key-0001"))).toBe(true);
    expect(git.some((line) => line.includes("commit -m fix(sonar): typescript:S1481 in app/x.ts -m Sonar-Issue: AZ-key-0001\nTirion-Session: sess_fake1"))).toBe(true);
    expect(w.exec.pushes()).toEqual(["push origin refs/heads/night-shift/fix-AZ-key-0001:refs/heads/night-shift/fix-AZ-key-0001"]);
    expect(w.github.writes).toEqual(["createPull night-shift/fix-AZ-key-0001->main", "labels 1 night-shift-fix"]);
    const body = w.github.pulls[0]?.body ?? "";
    expect(body).toContain("https://sonarcloud.io/project/issues?id=saiudayagiri_Open-Source-Tracker-NST&open=AZ-key-0001");
    expect(body).toContain("sess_fake1");
    expect(body).toMatch(/<!-- night-shift-fix \{"issueKey":"AZ-key-0001","rule":"typescript:S1481","session":"sess_fake1","attempt":1\} -->/);
  });

  it("never lets the token into argv, the run log, the state or tirion's environment", async () => {
    const w = world();
    await w.crew.runTick(TICK);
    for (const call of [...w.exec.calls, ...w.tirion.calls]) {
      expect(JSON.stringify(call.args)).not.toContain(TOKEN);
      if (call.env?.GIT_ASKPASS === undefined) {
        expect(call.env?.FIXER_GITHUB_TOKEN).toBeUndefined();
      }
    }
    const push = w.exec.calls.find((call) => call.args.includes("push"));
    expect(push?.env?.GIT_ASKPASS).toMatch(/askpass\.sh$/);
    expect(readFileSync(push?.env?.GIT_ASKPASS ?? "", "utf8")).not.toContain(TOKEN);
    for (const file of allFiles(w.dataDir)) {
      if (!file.endsWith("askpass.sh")) {
        expect(readFileSync(file, "utf8"), file).not.toContain(TOKEN);
      }
    }
  });

  it("redacts the token from a git error before it is stored or logged", async () => {
    const w = world({
      exec: { fail: (call) => (call.args.includes("clone") ? { code: 128, stdout: "", stderr: `fatal: unable to access https://x:${TOKEN}@github.com/` } : undefined) },
    });
    const result = await w.crew.runTick(TICK);
    expect(result.summary).toMatchObject({ rejected: 1, prs: 0 });
    for (const file of allFiles(w.dataDir)) {
      expect(readFileSync(file, "utf8"), file).not.toContain(TOKEN);
    }
    expect(fileFixerState(w.dataDir).get("AZ-key-0001")?.reasons.join()).toContain("[redacted]");
  });
});

describe("what the scout picks", () => {
  it("applies every filter, one issue per file, most severe first, up to maxPerNight", async () => {
    const issues = [
      issue("k-minor", { severity: "MINOR", file: "lib/a.ts" }),
      issue("k-major-slow", { file: "app/b.ts", effort: "20min" }),
      issue("k-major-quick", { file: "app/b.ts", effort: "5min" }),
      issue("k-blocker", { severity: "BLOCKER", file: "lib/c.ts" }),
      issue("k-critical", { severity: "CRITICAL", file: "app/d.ts" }),
      issue("k-test-file", { file: "app/x.test.ts" }),
      issue("k-tests-dir", { file: "app/tests/y.ts" }),
      issue("k-outside", { file: "scripts/z.ts" }),
      issue("k-effort", { file: "app/e.ts", effort: "1h" }),
      issue("k-complexity", { file: "app/f.ts", rule: "typescript:S3776" }),
      issue("k-vuln", { file: "app/g.ts", type: "VULNERABILITY" }),
      issue("k-hotspot", { file: "app/h.ts", type: "SECURITY_HOTSPOT" }),
      issue("k-handled", { file: "app/i.ts", severity: "BLOCKER" }),
      issue("k-pr", { file: "app/j.ts", severity: "BLOCKER" }),
    ];
    const github = fakeGitHub();
    await github.createPull({ title: "t", body: "", head: "night-shift/fix-k-pr", base: "main" });
    const w = world({ issues, github, config: config({ maxPerNight: 4 }) });
    fileFixerState(w.dataDir).put({
      key: "k-handled",
      repo: REPO,
      status: "merged",
      branch: "night-shift/fix-k-handled",
      attempts: 1,
      sessions: [],
      cost: 0,
      reasons: [],
      pickedAt: "2026-12-10T00:00:00.000Z",
      pickedTick: "tick-old",
      pick: { key: "k-handled", repo: REPO, targetIndex: 0, rule: "r", ruleName: "", description: "", severity: "MAJOR", file: "app/i.ts", message: "m", effort: 5 },
    });
    const result = await w.crew.runTick(TICK);
    expect(result.summary?.issues.map((entry) => entry.key)).toEqual(["k-blocker", "k-critical", "k-major-quick", "k-minor"]);
    expect(w.sonar.urls[0]).toContain("componentKeys=saiudayagiri_Open-Source-Tracker-NST");
    expect(w.sonar.urls[0]).toContain("branch=main");
    expect(w.sonar.urls[0]).toContain("resolved=false");
    expect(w.sonar.urls[0]).toContain("types=BUG%2CCODE_SMELL");
    expect(w.sonar.urls[0]).toContain("ps=100");
  });

  it("counts what was picked today against maxPerNight", async () => {
    const w = world({ issues: [issue("a1", { file: "app/a.ts" }), issue("a2", { file: "app/b.ts" })], config: config({ maxPerNight: 1 }) });
    const first = await w.crew.runTick(TICK);
    expect(first.summary?.picked).toBe(1);
    const later = { id: "tick-2026-12-20T02-00-00Z", now: "2026-12-20T02:00:00.000Z" };
    const second = await w.crew.runTick(later);
    expect(second.summary?.picked).toBe(0);
    const nextDay = { id: "tick-2026-12-21T02-00-00Z", now: "2026-12-21T02:00:00.000Z" };
    expect((await w.crew.runTick(nextDay)).summary?.picked).toBe(1);
  });
});

describe("hard rules", () => {
  it("refuses a config whose owner is not allowed, and the default allows only saiudayagiri", () => {
    expect(() => parseFixerConfig({ targets: [{ repo: "someone/else", sonarProject: "p", allowedPaths: ["app/"] }] })).toThrow(FixerConfigError);
    expect(() => config({ repo: "someone/else" }, { allowedOwners: ["saiudayagiri"] })).toThrow(/not in allowedOwners/);
    expect(config({ repo: "acme/tool" }, { allowedOwners: ["acme"] }).targets[0]?.repo).toBe("acme/tool");
  });

  it("refuses at run time too, before reading Sonar or touching git", async () => {
    const good = config();
    const bad = { ...good, targets: [{ ...firstTarget(good), repo: "someone/else" }] };
    const w = world({ config: bad });
    const result = await w.crew.runTick(TICK);
    expect(result.status).toBe("failed");
    expect(w.sonar.urls).toEqual([]);
    expect(w.exec.calls).toEqual([]);
    expect(w.tirion.calls).toEqual([]);
  });

  it("only pushes night-shift/fix-<key> branches and never the base branch", async () => {
    expect(() => {
      assertFixBranch("main", "main");
    }).toThrow();
    expect(() => {
      assertFixBranch("night-shift/fix-main", "night-shift/fix-main");
    }).toThrow();
    expect(() => {
      assertFixBranch("feature/x", "main");
    }).toThrow();
    expect(() => {
      assertFixBranch("night-shift/fix-ab;rm", "main");
    }).toThrow();
    expect(() => {
      assertFixBranch("night-shift/fix-AZabc123", "main");
    }).not.toThrow();
    const w = world({ issues: [issue("k1", { file: "app/a.ts" }), issue("k2", { file: "app/b.ts" })] });
    await w.crew.runTick(TICK);
    const pushes = w.exec.pushes();
    expect(pushes).toHaveLength(2);
    for (const push of pushes) {
      expect(push).toMatch(/^push origin refs\/heads\/night-shift\/fix-\w+:refs\/heads\/night-shift\/fix-\w+$/);
      expect(push).not.toMatch(/\bmain\b/);
    }
  });
});

describe("the change checker", () => {
  const cases: [string, Parameters<typeof world>[0], RegExp][] = [
    ["nothing changed", { exec: { numstat: "" } }, /nothing changed/],
    ["files outside allowedPaths", { exec: { numstat: "1\t1\tapp/x.ts\n2\t0\tpackage.json\n" } }, /outside allowedPaths: package\.json/],
    ["too many files", { exec: { numstat: Array.from({ length: 6 }, (_, i) => `1\t1\tapp/f${String(i)}.ts\n`).join("") } }, /6 files changed, the limit is 5/],
    ["too many lines", { exec: { numstat: "100\t60\tapp/x.ts\n" } }, /160 lines changed, the limit is 150/],
    [
      "lint failing",
      { exec: { fail: (call) => (call.command === "npx" && call.args[0] === "eslint" ? { code: 1, stdout: "", stderr: "bad style" } : undefined) } },
      /lint failed:\nbad style/,
    ],
    [
      "tests failing",
      { exec: { fail: (call) => (call.command === "npx" && call.args[0] === "vitest" ? { code: 1, stdout: Array.from({ length: 50 }, (_, i) => `line ${String(i)}`).join("\n"), stderr: "" } : undefined) } },
      /tests failed:\nline 20\n/,
    ],
  ];
  it.each(cases)("rejects: %s, with no push and no PR", async (_name, options, reason) => {
    const w = world(options);
    const result = await w.crew.runTick(TICK);
    expect(result.summary).toMatchObject({ rejected: 1, prs: 0 });
    expect(fileFixerState(w.dataDir).get("AZ-key-0001")).toMatchObject({ status: "rejected" });
    expect(fileFixerState(w.dataDir).get("AZ-key-0001")?.reasons.join("\n")).toMatch(reason);
    expect(w.exec.pushes()).toEqual([]);
    expect(w.github.writes).toEqual([]);
    expect(w.exec.gitCalls().some((args) => args[0] === "worktree" && args[1] === "remove")).toBe(true);
  });

  it("lints only the changed files that still exist", async () => {
    const w = world({ exec: { numstat: "1\t1\tapp/x.ts\n3\t0\tlib/y.ts\n", names: "app/x.ts\nlib/y.ts\n" } });
    await w.crew.runTick(TICK);
    const lint = w.exec.calls.find((call) => call.command === "npx" && call.args[0] === "eslint");
    expect(lint?.args).toEqual(["eslint", "app/x.ts", "lib/y.ts"]);
  });

  it("rejects when tirion fails", async () => {
    const w = world();
    const failing = { ...w.deps, tirion: () => Promise.resolve({ code: 3, stdout: "", stderr: "boom" }) };
    const crew = (await import("../../src/fixer/tick.ts")).buildFixer(failing);
    const result = await crew.runTick(TICK);
    expect(result.summary).toMatchObject({ rejected: 1, prs: 0 });
    const entry = fileFixerState(w.dataDir).get("AZ-key-0001");
    expect(entry?.reasons).toContain("tirion exited with 3: boom");
    expect(entry?.tirionSummary).toBe("boom");
    expect(entry?.worktreeKept).toBe(TICK.id);
    expect(w.exec.gitCalls().some((args) => args[0] === "worktree" && args[1] === "remove" && args.some((arg) => arg.includes("fix-AZ-key-0001")))).toBe(true);
    // Only the removal that prepares the worktree ran: the failed run's worktree is kept.
    expect(w.exec.gitCalls().filter((args) => args[0] === "worktree" && args[1] === "remove")).toHaveLength(1);
  });

  it("runs the setup command before tirion, with a shared npm cache", async () => {
    const w = world({ config: config({ setupCommand: "npm ci --no-audit" }) });
    await w.crew.runTick(TICK);
    const names = w.exec.calls.map((call) => `${call.command} ${call.args[0] ?? ""}`);
    const setup = w.exec.calls.find((call) => call.command === "npm");
    expect(setup?.args).toEqual(["ci", "--no-audit"]);
    expect(setup?.env?.npm_config_cache).toBe(join(w.dataDir, "npm-cache"));
    expect(names.indexOf("npm ci")).toBeGreaterThan(names.indexOf("git -c"));
    expect(w.tirion.calls).toHaveLength(1);
  });

  it("keeps npm's script variables out of setup, checks and tirion", async () => {
    const w = world({
      config: config({ setupCommand: "npm ci" }),
      env: { PATH: "/usr/bin", HOME: "/home/x", FIXER_GITHUB_TOKEN: TOKEN, npm_config_local_prefix: "/repo", npm_config_loglevel: "silent", INIT_CWD: "/repo" },
    });
    await w.crew.runTick(TICK);
    const all = [...w.exec.calls, ...w.tirion.calls];
    expect(w.exec.calls.some((call) => call.command === "npm")).toBe(true);
    expect(w.exec.calls.some((call) => call.command === "npx")).toBe(true);
    expect(w.tirion.calls).toHaveLength(1);
    for (const call of all) {
      expect(call.env?.npm_config_local_prefix).toBeUndefined();
      expect(call.env?.npm_config_loglevel).toBeUndefined();
      expect(call.env?.INIT_CWD).toBeUndefined();
      expect(call.env?.PATH).toBe("/usr/bin");
    }
  });

  it("says (no output) when the setup command fails silently", async () => {
    const w = world({
      config: config({ setupCommand: "npm ci" }),
      exec: { fail: (call) => (call.command === "npm" ? { code: 1, stdout: "", stderr: "" } : undefined) },
    });
    await w.crew.runTick(TICK);
    expect(fileFixerState(w.dataDir).get("AZ-key-0001")?.reasons.join("")).toContain("(no output)");
  });

  it("marks the issue setup-failed, without running tirion, and tries it again next tick", async () => {
    let fail = true;
    const w = world({
      config: config({ setupCommand: "npm ci" }),
      exec: { fail: (call) => (fail && call.command === "npm" ? { code: 1, stdout: "", stderr: "ENOTFOUND registry" } : undefined) },
    });
    const first = await w.crew.runTick(TICK);
    expect(first.status).toBe("succeeded");
    expect(w.tirion.calls).toHaveLength(0);
    const entry = fileFixerState(w.dataDir).get("AZ-key-0001");
    expect(entry?.status).toBe("setup-failed");
    expect(entry?.reasons.join("")).toContain("ENOTFOUND registry");
    fail = false;
    await w.crew.runTick({ id: "tick-2026-12-20T02-00-00Z", now: "2026-12-20T02:00:00.000Z" });
    expect(w.tirion.calls).toHaveLength(1);
    expect(fileFixerState(w.dataDir).get("AZ-key-0001")?.status).not.toBe("setup-failed");
  });
});

describe("dry run", () => {
  it("reads Sonar and logs what it would do, and writes nothing else", async () => {
    const w = world({ dryRun: true });
    const result = await w.crew.runTick(TICK);
    expect(result.status).toBe("succeeded");
    expect(result.summary).toMatchObject({ dryRun: true, picked: 1, prs: 0 });
    expect(w.exec.calls).toEqual([]);
    expect(w.tirion.calls).toEqual([]);
    expect(w.github.writes).toEqual([]);
    expect(existsSync(join(w.dataDir, "state.json"))).toBe(false);
    for (const dir of ["repos", "worktrees", "prompts", "bin"]) {
      expect(existsSync(join(w.dataDir, dir))).toBe(false);
    }
    const events = readRunLog(w.dataDir).map((entry) => entry.event);
    expect(events).toEqual(expect.arrayContaining(["fixer.would_pick", "fixer.would_run_tirion", "fixer.would_check", "fixer.would_publish"]));
  });
});

describe("crashes", () => {
  it("resumes the same tick from its checkpoint and creates one PR, running tirion once", async () => {
    let calls = 0;
    const github = fakeGitHub();
    const w = world({
      github,
      githubFor: () => {
        calls += 1;
        // The scout asks once, the publisher twice (before and after its own work). The third ask is the publisher: it dies.
        if (calls === 2) {
          throw new Error("process died");
        }
        return github;
      },
    });
    const first = await w.crew.runTick(TICK);
    expect(first.status).toBe("failed");
    expect(w.tirion.calls).toHaveLength(1);
    expect(github.pulls).toHaveLength(0);

    const second = await w.crew.runTick(TICK);
    expect(second.resumed).toBe(true);
    expect(second.status).toBe("succeeded");
    expect(w.tirion.calls).toHaveLength(1);
    expect(github.pulls).toHaveLength(1);
    expect(fileFixerState(w.dataDir).get("AZ-key-0001")?.status).toBe("pr-open");
  });

  it("a later tick publishes a fix whose PR could not be finished, reusing the PR that exists", async () => {
    const github = fakeGitHub();
    const w = world({ github });
    github.failLabelsOnce = true;
    const first = await w.crew.runTick(TICK);
    expect(first.summary).toMatchObject({ fixed: 1, prs: 0 });
    expect(github.pulls).toHaveLength(1);
    expect(fileFixerState(w.dataDir).get("AZ-key-0001")?.status).toBe("fixed");

    const second = await w.crew.runTick({ id: "tick-2026-12-20T02-00-00Z", now: "2026-12-20T02:00:00.000Z" });
    expect(second.summary).toMatchObject({ prs: 1 });
    expect(github.pulls).toHaveLength(1);
    expect(w.tirion.calls).toHaveLength(1);
    expect(w.exec.gitCalls().filter((args) => args.includes("commit"))).toHaveLength(1);
    expect(github.writes.filter((line) => line.startsWith("createPull"))).toHaveLength(1);
  });

  it("re-runs tirion from a clean worktree for an issue still picked when the process died", async () => {
    const w = world();
    // The scout ran and the state says picked: the worker was in flight.
    const first = await w.crew.runTick(TICK);
    expect(first.summary?.prs).toBe(1);
    fileFixerState(w.dataDir).update("AZ-key-0001", { status: "picked", checked: undefined, pr: undefined });
    const again = await w.crew.runTick({ id: "tick-2026-12-20T02-00-00Z", now: "2026-12-20T02:00:00.000Z" });
    expect(w.tirion.calls).toHaveLength(2);
    expect(again.summary).toMatchObject({ picked: 1 });
    const adds = w.exec.gitCalls().filter((args) => args[0] === "worktree" && args[1] === "add");
    expect(adds).toHaveLength(2);
  });
});

describe("the pull request body", () => {
  it("has the marker on its own line and no raw > in it", () => {
    const entry = fileFixerState(world().dataDir);
    expect(entry.all()).toEqual([]);
    const body = prBody(
      {
        key: "k",
        repo: REPO,
        status: "fixed",
        branch: "b",
        attempts: 1,
        sessions: ["s1"],
        cost: 1.5,
        reasons: [],
        pickedAt: "",
        pickedTick: "",
        pick: { key: "k", repo: REPO, targetIndex: 0, rule: "r-->x", ruleName: "", description: "", severity: "MAJOR", file: "app/a.ts", message: "m", effort: 1 },
      },
      { key: "k", repo: REPO, targetIndex: 0, rule: "r-->x", ruleName: "", description: "", severity: "MAJOR", file: "app/a.ts", message: "m", effort: 1 },
      firstTarget(),
    );
    const marker = body.split("\n").find((line) => line.startsWith("<!-- night-shift-fix"));
    expect(marker).toBeDefined();
    expect(marker?.slice(0, -3)).not.toContain(">");
    expect(body).toContain("$1.50");
  });
});

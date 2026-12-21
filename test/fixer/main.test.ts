import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runFixerMain } from "../../src/fixer/main.ts";
import { sonarOrganizationOf } from "../../src/fixer/config.ts";
import { effortMinutes, fetchRuleText, fetchSonarIssues, SonarError } from "../../src/fixer/sonar.ts";
import { parseTirionResult } from "../../src/fixer/tirion.ts";
import { fakeExec, fakeTirion, firstTarget, issue, sonar } from "./helpers.ts";

const YAML = `
targets:
  - repo: saiudayagiri/Open-Source-Tracker-NST
    sonarProject: saiudayagiri_Open-Source-Tracker-NST
    allowedPaths: [app/, lib/]
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "fixer-main-"));
  const file = join(dir, "fixer.yaml");
  writeFileSync(file, YAML);
  return { dir, file };
}

describe("main", () => {
  it("--once --dry-run runs one tick, pushes nothing and exits 0", async () => {
    const { dir, file } = setup();
    const lines: string[] = [];
    const s = sonar([issue("k1")]);
    const exec = fakeExec();
    const code = await runFixerMain({
      configDirs: [tmpdir()],
      argv: ["--config", file, "--once", "--dry-run"],
      env: { FIXER_DATA_DIR: dir, FIXER_GITHUB_TOKEN: "tok_abcdef" },
      print: (line) => lines.push(line),
      sonarFetch: s.fetch,
      exec: exec.exec,
      tirion: fakeTirion().exec,
    });
    expect(code).toBe(0);
    expect(lines.join("\n")).toMatch(/dry run/);
    expect(lines.join("\n")).toMatch(/1 picked/);
    expect(exec.calls).toEqual([]);
  });

  it("is a dry run without FIXER_GITHUB_TOKEN", async () => {
    const { dir, file } = setup();
    const lines: string[] = [];
    await runFixerMain({ configDirs: [tmpdir()], argv: ["--config", file, "--once"], env: { FIXER_DATA_DIR: dir }, print: (line) => lines.push(line), sonarFetch: sonar([]).fetch });
    expect(lines[0]).toMatch(/dry run/);
  });

  it("loops until stopped, sleeping a tick interval between ticks", async () => {
    const { dir, file } = setup();
    const controller = new AbortController();
    const sleeps: number[] = [];
    let ticks = 0;
    const code = await runFixerMain({
      configDirs: [tmpdir()],
      argv: ["--config", file],
      env: { FIXER_DATA_DIR: dir },
      print: () => undefined,
      signal: controller.signal,
      crew: () => ({
        workflow: undefined as never,
        runTick: () => {
          ticks += 1;
          return Promise.resolve({ status: "succeeded" as const, resumed: false });
        },
      }),
      sleep: (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 2) {
          controller.abort();
        }
        return Promise.resolve();
      },
      now: () => Date.parse("2026-12-20T01:00:00Z") + ticks * 3_600_000,
    });
    expect(code).toBe(0);
    expect(ticks).toBe(2);
    expect(sleeps).toEqual([3_600_000, 3_600_000]);
  });

  it("exits 1 for a failed --once tick, 2 for a bad config or flag", async () => {
    const { dir, file } = setup();
    const failing = { workflow: undefined as never, runTick: () => Promise.resolve({ status: "failed" as const, error: "x", resumed: false }) };
    expect(await runFixerMain({ configDirs: [tmpdir()], argv: ["--config", file, "--once"], env: { FIXER_DATA_DIR: dir }, print: () => undefined, crew: () => failing })).toBe(1);
    expect(await runFixerMain({ configDirs: [tmpdir()], argv: ["--config", join(dir, "missing.yaml")], print: () => undefined })).toBe(2);
    expect(await runFixerMain({ configDirs: [tmpdir()], argv: ["--nope"], print: () => undefined })).toBe(2);
    expect(await runFixerMain({ configDirs: [tmpdir()], argv: ["--help"], print: () => undefined })).toBe(0);
    const bad = join(dir, "bad.yaml");
    writeFileSync(bad, YAML.replace("saiudayagiri/Open", "other/Open"));
    expect(await runFixerMain({ configDirs: [tmpdir()], argv: ["--config", bad], print: () => undefined })).toBe(2);
  });
});

describe("sonar and tirion readers", () => {
  it("reads efforts", () => {
    expect([effortMinutes("10min"), effortMinutes("1h30min"), effortMinutes("2d"), effortMinutes("x"), effortMinutes(undefined)]).toEqual([10, 90, 960, undefined, undefined]);
  });

  it("sends the token only when set, and reports HTTP errors without a body", async () => {
    const headers: Record<string, string>[] = [];
    const bad = (status: number) => (_url: string, init: { headers: Record<string, string> }) => {
      headers.push(init.headers);
      return Promise.resolve({ ok: false, status, json: () => Promise.resolve({}) });
    };
    await expect(fetchSonarIssues(bad(503), firstTarget(), "sonar-token")).rejects.toThrow(SonarError);
    expect(headers[0]?.authorization).toBe("Bearer sonar-token");
    await expect(fetchSonarIssues(bad(503), firstTarget(), undefined)).rejects.toThrow(/HTTP 503/);
    expect(headers[1]?.authorization).toBeUndefined();
    expect(await fetchRuleText(bad(500), "typescript:S1", undefined)).toEqual({ name: "", description: "" });
    const odd = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ nope: 1 }) });
    await expect(fetchSonarIssues(odd, firstTarget(), undefined)).rejects.toThrow(/unexpected/);
  });

  it("trims long rule descriptions", async () => {
    const long = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ rule: { name: "n", descriptionSections: [{ content: `<p>${"x".repeat(3000)}</p>` }] } }) });
    expect((await fetchRuleText(long, "r", undefined, 100)).description).toHaveLength(101);
  });

  it("reads tirion's result JSON, and falls back to the stderr summary", () => {
    expect(parseTirionResult(JSON.stringify({ session_id: "sess_a", outcome: { status: "completed" }, cost: 1.25, summary: "all done" }), "")).toEqual({ sessionId: "sess_a", status: "completed", cost: 1.25, summary: "all done" });
    expect(parseTirionResult(`log line\n${JSON.stringify({ session_id: "sess_b", cost: { total_usd: 2 } })}`, "")).toMatchObject({ sessionId: "sess_b", cost: 2 });
    expect(parseTirionResult("not json", "x\ntirion: completed in 3m, $0.42, session sess_c\n")).toEqual({
      sessionId: "sess_c",
      status: undefined,
      cost: 0.42,
      summary: "tirion: completed in 3m, $0.42, session sess_c",
    });
    expect(parseTirionResult("", "")).toEqual({ sessionId: undefined, status: undefined, cost: 0, summary: "" });
    expect(parseTirionResult(JSON.stringify({ final_text: "tests\nfailed" }), "err").summary).toBe("tests failed");
  });

  it("asks for the rule with the organization", async () => {
    const urls: string[] = [];
    const fetchFn = (url: string) => {
      urls.push(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ rule: { name: "n", htmlDesc: "<p>d</p>" } }) });
    };
    await fetchRuleText(fetchFn, "typescript:S1", undefined, 100, "saiudayagiri");
    expect(urls[0]).toContain("key=typescript%3AS1&organization=saiudayagiri");
    expect(sonarOrganizationOf(firstTarget())).toBe("saiudayagiri");
    expect(sonarOrganizationOf({ sonarProject: "x", sonarOrganization: "o" })).toBe("o");
    expect(sonarOrganizationOf({ sonarProject: "nounderscore" })).toBeUndefined();
  });
});

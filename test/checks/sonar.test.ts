import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkSonar, sonarSubject, SONAR_SCOPE, type SonarProjectConfig } from "../../src/checks/sonar.ts";
import type { TrackerFetch, TrackerRequest } from "../../src/checks/tracker.ts";
import { parseConfig } from "../../src/config.ts";
import { readSonarStatuses, saveSonarStatuses } from "../../src/sonar-state.ts";

const now = new Date("2026-12-20T03:00:00.000Z");
const NIGHT: SonarProjectConfig = { key: "saiudayagiri_nst-night-shift", branch: "main", repo: "saiudayagiri/nst-night-shift" };
const TRACKER: SonarProjectConfig = { key: "saiudayagiri_Open-Source-Tracker-NST", branch: "main", repo: "saiudayagiri/Open-Source-Tracker-NST" };

interface Body {
  status?: number;
  json?: unknown;
}
interface Call {
  readonly url: string;
  readonly init: TrackerRequest;
}

/** A fake SonarCloud. `answers` is by project key and route name; a missing entry is a healthy default. */
function fakeSonar(answers: Record<string, Partial<Record<"gate" | "issues" | "measures", Body | Error>>> = {}): { fetch: TrackerFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: TrackerFetch = (url, init) => {
    calls.push({ url, init });
    const parsed = new URL(url);
    const key = parsed.searchParams.get("projectKey") ?? parsed.searchParams.get("componentKeys") ?? parsed.searchParams.get("component") ?? "";
    const route = parsed.pathname.endsWith("project_status") ? "gate" : parsed.pathname.endsWith("search") ? "issues" : "measures";
    const given = answers[key]?.[route];
    if (given instanceof Error) {
      return Promise.reject(given);
    }
    const defaults: Record<string, unknown> = {
      gate: { projectStatus: { status: "OK", conditions: [] } },
      issues: { total: 0, issues: [] },
      measures: { component: { measures: [{ metric: "bugs", value: "0" }, { metric: "vulnerabilities", value: "0" }, { metric: "security_hotspots", value: "1" }, { metric: "coverage", value: "81.5" }] } },
    };
    return Promise.resolve({ status: given?.status ?? 200, json: () => Promise.resolve(given?.json ?? defaults[route]) });
  };
  return { fetch, calls };
}

const failedGate = {
  projectStatus: {
    status: "ERROR",
    conditions: [
      { status: "OK", metricKey: "new_bugs", comparator: "GT", errorThreshold: "0", actualValue: "0" },
      { status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "45.2" },
      { status: "ERROR", metricKey: "new_bugs", comparator: "GT", errorThreshold: "0", actualValue: "3" },
    ],
  },
};

function issue(rule: string, path: string, line: number): unknown {
  return { rule, component: `${NIGHT.key}:${path}`, line, message: "SECRET MESSAGE" };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("checkSonar", () => {
  it("finds nothing for a healthy project, and reads gate, issues and measures with GET only", async () => {
    const api = fakeSonar();
    const result = await checkSonar([NIGHT], { now }, { fetch: api.fetch });

    expect(result.findings).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.projects).toEqual([
      { key: NIGHT.key, repo: NIGHT.repo, branch: "main", analysed: true, gate: "OK", bugs: 0, vulnerabilities: 0, hotspots: 1, coverage: 81.5, readAt: now.toISOString() },
    ]);
    expect(api.calls.map((call) => `${call.init.method} ${call.url}`).sort()).toEqual([
      `GET https://sonarcloud.io/api/issues/search?componentKeys=${NIGHT.key}&branch=main&resolved=false&types=BUG%2CVULNERABILITY&ps=50`,
      `GET https://sonarcloud.io/api/measures/component?component=${NIGHT.key}&branch=main&metricKeys=bugs%2Cvulnerabilities%2Csecurity_hotspots%2Ccoverage`,
      `GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=${NIGHT.key}&branch=main`,
    ]);
    expect(api.calls.every((call) => call.init.headers.authorization === undefined)).toBe(true);
  });

  it("files sonar-gate-failed as critical with the failed conditions, actual against threshold", async () => {
    const result = await checkSonar([NIGHT], { now }, { fetch: fakeSonar({ [NIGHT.key]: { gate: { json: failedGate } } }).fetch });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ cluster: SONAR_SCOPE, kind: "sonar-gate-failed", severity: "critical", subject: sonarSubject(NIGHT.key), firstSeen: now.toISOString() });
    const detail = result.findings[0]?.detail ?? "";
    expect(detail).toContain("new_coverage is 45.2, needs at least 80");
    expect(detail).toContain("new_bugs is 3, allows at most 0");
    expect(detail).not.toContain("new_bugs is 0");
    expect(detail).toContain(`https://sonarcloud.io/dashboard?id=${NIGHT.key}&branch=main`);
  });

  it("files sonar-new-bugs as a warning with the count and the top 5 rule and file:line, never the message", async () => {
    const issues = Array.from({ length: 7 }, (_, index) => issue(`typescript:S${String(100 + index)}`, `src/file${String(index)}.ts`, index + 1));
    const result = await checkSonar([NIGHT], { now }, { fetch: fakeSonar({ [NIGHT.key]: { issues: { json: { total: 7, issues } } } }).fetch });

    expect(result.findings).toHaveLength(1);
    const [found] = result.findings;
    expect(found).toMatchObject({ kind: "sonar-new-bugs", severity: "warning" });
    expect(found?.detail).toContain("7 open bugs and vulnerabilities on main");
    expect(found?.detail).toContain("typescript:S100 src/file0.ts:1");
    expect(found?.detail).toContain("typescript:S104 src/file4.ts:5");
    expect(found?.detail).not.toContain("S105");
    expect(found?.detail).not.toContain("SECRET");
  });

  it("reports an unreachable project as info, keeps the others, and says the scope is incomplete", async () => {
    const down = Object.assign(new Error("boom with details"), { code: "ECONNRESET" });
    const result = await checkSonar([NIGHT, TRACKER], { now }, { fetch: fakeSonar({ [NIGHT.key]: { gate: down } }).fetch });

    expect(result.findings.map((found) => [found.kind, found.severity, found.subject])).toEqual([["sonar-unreachable", "info", sonarSubject(NIGHT.key)]]);
    expect(result.findings[0]?.detail).toContain("ECONNRESET");
    expect(result.findings[0]?.detail).not.toContain("boom");
    expect(result.complete).toBe(false);
    expect(result.projects.map((project) => project.key)).toEqual([TRACKER.key]);
  });

  it("treats an HTTP error as unreachable", async () => {
    const result = await checkSonar([NIGHT], { now }, { fetch: fakeSonar({ [NIGHT.key]: { issues: { status: 503, json: {} } } }).fetch });

    expect(result.findings[0]).toMatchObject({ kind: "sonar-unreachable", severity: "info" });
    expect(result.findings[0]?.detail).toContain("HTTP 503");
    expect(result.complete).toBe(false);
  });

  it.each<[string, Body]>([
    ["a 404", { status: 404, json: { errors: [{ msg: "Project not found" }] } }],
    ["status NONE", { json: { projectStatus: { status: "NONE", conditions: [] } } }],
  ])("says a project with no analysis (%s) is not analysed yet, with no finding", async (_name, gate) => {
    const result = await checkSonar([NIGHT], { now }, { fetch: fakeSonar({ [NIGHT.key]: { gate } }).fetch });

    expect(result.findings).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.notes).toEqual([`sonar: ${NIGHT.key}: not analysed yet`]);
    expect(result.projects[0]).toMatchObject({ analysed: false, gate: null, bugs: null, coverage: null });
  });

  it("sends SONAR_TOKEN as basic auth (token as user, empty password) and nothing else", async () => {
    const api = fakeSonar();
    await checkSonar([NIGHT], { now, token: "squ_abc" }, { fetch: api.fetch });

    expect(api.calls).toHaveLength(3);
    for (const call of api.calls) {
      expect(call.init.headers.authorization).toBe(`Basic ${Buffer.from("squ_abc:").toString("base64")}`);
    }
  });

  it("only ever sends GET to sonarcloud.io", async () => {
    const api = fakeSonar({ [NIGHT.key]: { gate: { json: failedGate } } });
    await checkSonar([NIGHT, TRACKER], { now, token: "t" }, { fetch: api.fetch });

    expect(api.calls).toHaveLength(6);
    for (const call of api.calls) {
      expect(call.init.method).toBe("GET");
      expect(call.url).toMatch(/^https:\/\/sonarcloud\.io\/api\/(?:qualitygates\/project_status|issues\/search|measures\/component)\?/);
    }
  });

  it("gives up on a request that never answers", async () => {
    const hang: TrackerFetch = () => new Promise(() => undefined);
    const result = await checkSonar([NIGHT], { now }, { fetch: hang, timeoutMs: 20 });

    expect(result.findings[0]).toMatchObject({ kind: "sonar-unreachable" });
    expect(result.findings[0]?.detail).toContain("timeout");
  });
});

describe("sonar state and config", () => {
  it("keeps the last reading of a project that could not be read this time, and only configured keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "sonar-"));
    dirs.push(dir);
    const status = (key: string, coverage: number): Parameters<typeof saveSonarStatuses>[2][number] => ({
      key, repo: "a/b", branch: "main", analysed: true, gate: "OK", bugs: 0, vulnerabilities: 0, hotspots: 0, coverage, readAt: now.toISOString(),
    });
    saveSonarStatuses(dir, ["a", "b"], [status("a", 70), status("b", 80)]);
    saveSonarStatuses(dir, ["a", "b"], [status("b", 90)]);

    expect(readSonarStatuses(dir).map((entry) => [entry.key, entry.coverage])).toEqual([["a", 70], ["b", 90]]);
    saveSonarStatuses(dir, ["b"], []);
    expect(readSonarStatuses(dir).map((entry) => entry.key)).toEqual(["b"]);
    expect(readSonarStatuses(join(dir, "missing"))).toEqual([]);
  });

  it("parses sonarProjects with branch main by default", () => {
    const base = { clusters: [{ name: "pune", kubeconfig: "in-cluster" }], urls: ["https://example.org"], repo: "nst-sdc/Open-Source-Tracker-NST" };
    expect(parseConfig({ ...base, sonarProjects: [{ key: "k", repo: "o/r" }] }).sonarProjects).toEqual([{ key: "k", branch: "main", repo: "o/r" }]);
    expect(parseConfig(base).sonarProjects).toEqual([]);
    expect(() => parseConfig({ ...base, sonarProjects: [{ key: "k" }] })).toThrow();
  });
});

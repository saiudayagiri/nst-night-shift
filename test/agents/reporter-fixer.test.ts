import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixerLineOf, runReporter, type ReporterDeps, type ReportRequest } from "../../src/agents/reporter.ts";
import { parseConfig } from "../../src/config.ts";
import { gateMarkerLine, prMarkerLine, withGateMarker } from "../../src/fixer/marker.ts";
import { createRunLog, type RunLog } from "../../src/log.ts";
import { githubReader, type FixerPull, type FixerPullReader } from "../../src/tools/github-read.ts";
import type { GitHubFetch } from "../../src/tools/github-transport.ts";

const FORK = "saiudayagiri/Open-Source-Tracker-NST";
const REQUEST: ReportRequest = { date: "2026-12-20", from: "2026-12-19T13:00:00.000Z", to: "2026-12-20T01:30:00.000Z" };

const config = parseConfig({
  clusters: [{ name: "pune", kubeconfig: "/secrets/pune.kubeconfig" }],
  urls: ["https://os.nstsdc.org"],
  repo: "nst-sdc/Open-Source-Tracker-NST",
  fixerRepos: [FORK],
});

let dataDir: string;
let log: RunLog;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-reporter-fixer-"));
  log = createRunLog({ dataDir, now: () => new Date("2026-12-20T01:30:00.000Z") });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function body(key: string, rule: string, session: string, gate?: Parameters<typeof gateMarkerLine>[0]): string {
  const base = `## What SonarQube said\n\n${prMarkerLine({ issueKey: key, rule, session, attempt: 1 })}\n`;
  return gate === undefined ? base : withGateMarker(base, gate);
}

function pull(number: number, over: Partial<FixerPull> & { body: string }): FixerPull {
  return {
    number,
    title: `fix(sonar): rule ${String(number)}`,
    url: `https://github.com/${FORK}/pull/${String(number)}`,
    state: "open",
    accepted: false,
    labels: ["night-shift-fix"],
    updatedAt: "2026-12-20T00:10:00.000Z",
    ...over,
  };
}

const PULLS: FixerPull[] = [
  pull(11, { state: "closed", accepted: true, body: body("AZ-1", "typescript:S1481", "sess_a1", { result: "passed", attempt: 1, conditions: [] }) }),
  pull(12, { state: "closed", accepted: true, body: body("AZ-2", "typescript:S1186", "sess_a2", { result: "passed", attempt: 2, conditions: [] }) }),
  pull(13, { body: body("AZ-3", "typescript:S3358", "sess_a3", { result: "waiting", attempt: 1, conditions: [] }) }),
  pull(14, { state: "closed", body: body("AZ-4", "typescript:S4144", "sess_a4", { result: "closed", attempt: 2, conditions: ["new_coverage is 40 (limit LT 80)", "check test failed"] }) }),
  pull(15, { body: body("AZ-5", "typescript:S1854", "sess_a5") }),
];

function deps(pulls: FixerPull[] | Error | undefined, extra: Partial<ReporterDeps> = {}): ReporterDeps {
  const reader: FixerPullReader = {
    repo: FORK,
    listLabelledPulls: (_label, since) =>
      pulls instanceof Error ? Promise.reject(pulls) : Promise.resolve((pulls ?? []).filter((entry) => Date.parse(entry.updatedAt) >= since.getTime())),
  };
  return { config, dataDir, log, fixerReader: (repo) => (repo === FORK ? reader : undefined), ...extra };
}

describe("the report's Fixer section", () => {
  it("lists merged, waiting and needs-a-human PRs with rule, session and link, and totals", async () => {
    const { text } = await runReporter(REQUEST, deps(PULLS), { preview: true });
    const section = text.slice(text.indexOf("## Fixer"), text.indexOf("## Compared with last night"));
    expect(section).toContain("Totals: 2 merged · 2 waiting for the gate · 1 needs a human");
    expect(section).toContain(
      `- ⚠️ Closed, needs a human: [${FORK}#14](https://github.com/${FORK}/pull/14), rule \`typescript:S4144\`, Tirion session \`sess_a4\`, attempt 2. Failed: \`new_coverage is 40 (limit LT 80)\`, \`check test failed\``,
    );
    expect(section).toContain(`- ✅ Merged, gate passed: [${FORK}#11](https://github.com/${FORK}/pull/11), rule \`typescript:S1481\`, Tirion session \`sess_a1\``);
    expect(section).toContain("rule `typescript:S1186`, Tirion session `sess_a2`, attempt 2");
    expect(section).toContain(`- ⏳ Waiting for the gate: [${FORK}#13]`);
    expect(section).toContain(`- ⏳ Waiting for the gate: [${FORK}#15]`);
    expect(section.indexOf("needs a human")).toBeLessThan(section.indexOf("Merged"));
    // one line in the status row
    expect(text.split("\n")[2]).toContain("Fixer ✅ 2 merged · ⚠️ 1 needs a human · ⏳ 2 waiting");
  });

  it("has the status row `Fixer ✅ 2 merged · ⚠️ 1 needs a human` when nothing waits", async () => {
    const { text } = await runReporter(REQUEST, deps([0, 1, 3].map((index) => PULLS[index]).filter((entry) => entry !== undefined)), { preview: true });
    expect(text.split("\n")[2]).toMatch(/Fixer ✅ 2 merged · ⚠️ 1 needs a human$/);
  });

  it("is absent when there were no Fixer PRs in the window, or no fixerRepos", async () => {
    for (const reportDeps of [deps([]), deps(PULLS.map((entry) => ({ ...entry, updatedAt: "2026-12-01T00:00:00.000Z" }))), deps(PULLS, { config: parseConfig({ ...config, fixerRepos: [] }) })]) {
      const { text } = await runReporter(REQUEST, reportDeps, { preview: true });
      expect(text).not.toContain("## Fixer");
      expect(text.split("\n")[2]).not.toContain("Fixer");
    }
  });

  it("leaves a repository out, and logs why, when it cannot be read", async () => {
    const { text } = await runReporter(REQUEST, deps(undefined, { fixerReader: () => undefined }), { preview: true });
    expect(text).not.toContain("## Fixer");
    const failing = deps(new Error("x"));
    await expect(runReporter(REQUEST, failing, { preview: true })).rejects.toThrow("x");
  });

  it("shows a PR closed by a person as closed, and a merge by a person without the gate", () => {
    expect(fixerLineOf(FORK, pull(1, { state: "closed", body: body("k", "r", "s") }))).toMatchObject({ outcome: "closed", gatePassed: false });
    expect(fixerLineOf(FORK, pull(2, { state: "closed", accepted: true, body: body("k", "r", "s") }))).toMatchObject({ outcome: "merged", gatePassed: false });
    expect(fixerLineOf(FORK, pull(3, { body: body("k", "r", "s", { result: "ready", attempt: 1, conditions: [] }) }))).toMatchObject({ outcome: "ready", gatePassed: true });
    expect(fixerLineOf(FORK, pull(4, { body: "no marker" }))).toMatchObject({ outcome: "waiting", rule: "unknown", session: "unknown" });
  });
});

describe("reading the Fixer's PRs", () => {
  const raw = (number: number, updated: string, labels: string[], merged: string | null = null) => ({
    number,
    title: "t",
    html_url: `https://github.com/${FORK}/pull/${String(number)}`,
    state: merged === null ? "open" : "closed",
    body: body("k", "r", "s"),
    updated_at: updated,
    merged_at: merged,
    labels: labels.map((name) => ({ name })),
  });

  it("asks for pull requests with GET only, keeps those with the label updated since the time, and stops at the first older page", async () => {
    const seen: { method: string; url: string }[] = [];
    const fetchFn: GitHubFetch = (url, init) => {
      seen.push({ method: init.method, url });
      const page = Number(new URL(url).searchParams.get("page"));
      const first = Array.from({ length: 100 }, (_, index) => raw(1000 - index, "2026-12-20T00:00:00.000Z", index === 0 ? ["night-shift-fix"] : ["bug"]));
      const second = [raw(7, "2026-12-19T20:00:00.000Z", ["night-shift-fix"], "2026-12-19T20:00:00.000Z"), raw(6, "2026-12-01T00:00:00.000Z", ["night-shift-fix"])];
      return Promise.resolve({ status: 200, headers: { get: () => null }, json: () => Promise.resolve(page === 1 ? first : second) });
    };
    const reader = githubReader({ repo: FORK, token: "t0ken", fetch: fetchFn });
    const found = await reader.listLabelledPulls("night-shift-fix", new Date("2026-12-19T13:00:00.000Z"));
    expect(found.map((entry) => [entry.number, entry.accepted, entry.state])).toEqual([
      [1000, false, "open"],
      [7, true, "closed"],
    ]);
    expect(seen.map((request) => request.method)).toEqual(["GET", "GET"]);
    expect(seen[0]?.url).toContain(`/repos/${FORK}/pulls?`);
    expect(seen[0]?.url).toContain("state=all");
    expect(seen[0]?.url).toContain("sort=updated");
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runReporter, type ReportRequest } from "../../src/agents/reporter.ts";
import type { SonarProjectStatus } from "../../src/checks/sonar.ts";
import { parseConfig } from "../../src/config.ts";
import { createRunLog, type RunLog } from "../../src/log.ts";
import { saveSonarStatuses } from "../../src/sonar-state.ts";

const REQUEST: ReportRequest = { date: "2026-12-20", from: "2026-12-19T13:00:00.000Z", to: "2026-12-20T01:30:00.000Z" };
const NIGHT = "saiudayagiri_nst-night-shift";
const TRACKER = "saiudayagiri_Open-Source-Tracker-NST";

const config = parseConfig({
  clusters: [{ name: "pune", kubeconfig: "/secrets/pune.kubeconfig" }],
  urls: ["https://os.nstsdc.org"],
  repo: "nst-sdc/Open-Source-Tracker-NST",
  sonarProjects: [
    { key: NIGHT, repo: "saiudayagiri/nst-night-shift" },
    { key: TRACKER, repo: "saiudayagiri/Open-Source-Tracker-NST" },
  ],
});

let dataDir: string;
let log: RunLog;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-reporter-quality-"));
  log = createRunLog({ dataDir, now: () => new Date("2026-12-20T01:30:00.000Z") });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function status(key: string, repo: string, over: Partial<SonarProjectStatus> = {}): SonarProjectStatus {
  return { key, repo, branch: "main", analysed: true, gate: "OK", bugs: 2, vulnerabilities: 0, hotspots: 1, coverage: 81.5, readAt: "2026-12-20T01:00:00.000Z", ...over };
}

describe("the report's Code quality lines", () => {
  it("shows gate, bugs, vulnerabilities and coverage per project, and a status-row entry", async () => {
    saveSonarStatuses(dataDir, [NIGHT, TRACKER], [status(NIGHT, "saiudayagiri/nst-night-shift"), status(TRACKER, "saiudayagiri/Open-Source-Tracker-NST", { gate: "ERROR", bugs: 1, coverage: 40 })]);
    const { text } = await runReporter(REQUEST, { config, dataDir, log }, { preview: true });

    expect(text).toContain("| Code quality, saiudayagiri/nst-night-shift | gate passed · 2 bugs · 0 vulnerabilities · 81.5% coverage |");
    expect(text).toContain("| Code quality, saiudayagiri/Open-Source-Tracker-NST | gate FAILED · 1 bug · 0 vulnerabilities · 40% coverage |");
    expect(text.split("\n")[2]).toContain("Code quality ⚠️ 1 gate failed");
  });

  it("says all gates passed, says not analysed yet, and is absent without data or projects", async () => {
    saveSonarStatuses(dataDir, [NIGHT, TRACKER], [status(NIGHT, "saiudayagiri/nst-night-shift"), status(TRACKER, "saiudayagiri/Open-Source-Tracker-NST", { analysed: false, gate: null, bugs: null, vulnerabilities: null, hotspots: null, coverage: null })]);
    const { text } = await runReporter(REQUEST, { config, dataDir, log }, { preview: true });
    expect(text.split("\n")[2]).toContain("Code quality ✅ 1 gate passed");
    expect(text).toContain("| Code quality, saiudayagiri/Open-Source-Tracker-NST | not analysed yet |");

    const none = await runReporter(REQUEST, { config: parseConfig({ ...config, sonarProjects: [] }), dataDir, log }, { preview: true });
    expect(none.text).not.toContain("Code quality");
  });
});

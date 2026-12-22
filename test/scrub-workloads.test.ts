import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderIssue } from "../src/agents/clerk.ts";
import { runReporter, type ReportRequest } from "../src/agents/reporter.ts";
import { parseConfig } from "../src/config.ts";
import { makeFinding } from "../src/findings.ts";
import { createRunLog } from "../src/log.ts";
import {
  DEFAULT_PERSONAL_NAMESPACE_PATTERNS,
  loadPersonalNames,
  quoteIssueTitle,
  rememberPersonalNames,
  scrubContextOf,
  scrubPublic,
  withRememberedNames,
} from "../src/scrub.ts";

const SCOPE = { patterns: DEFAULT_PERSONAL_NAMESPACE_PATTERNS, workloadNamespaces: ["ai-platform", "apps"] };
const NAME = "alice-rpc-soul01";
const TITLE = `Deployment degraded: deployment/ai-platform/${NAME} (rishihood)`;
const AFTER = "deployment/ai-platform/(personal workload)";
const T0 = Date.parse("2026-12-21T20:00:00.000Z");

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-workloads-"));
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("shared namespaces with personal workloads", () => {
  it("keeps the namespace and drops the name in `<kind>/<ns>/<name>` and `<ns>/<name>`", () => {
    expect(scrubPublic(`see ${TITLE}.`, { ...SCOPE })).toBe(`see Deployment degraded: ${AFTER} (rishihood).`);
    expect(scrubPublic("pod apps/bob-notebook-1 is down", { ...SCOPE })).toBe("pod apps/(personal workload) is down");
    expect(scrubPublic("namespace ai-platform is busy", { ...SCOPE })).toBe("namespace ai-platform is busy");
  });

  it("quoteIssueTitle scrubs", () => {
    expect(quoteIssueTitle(TITLE, SCOPE)).not.toContain(NAME);
  });

  it("a Related line quoting such a title comes out without the name", () => {
    const finding = makeFinding({ cluster: "pune", kind: "node-not-ready", severity: "critical", subject: "node/pune-w-2", detail: "x", firstSeen: new Date(T0) });
    const body = renderIssue({ ...finding, likelyCause: "a guess", related: ["0123456789abcdef"] }, { since: finding.firstSeen, related: [{ title: TITLE, number: 184 }] }).body;
    expect(body).toContain(`#184 \`Deployment degraded: ${AFTER} (rishihood)\``);
    expect(body).not.toContain(NAME);
  });

  it("findings in such a namespace are personal for the counts, and their namespace stays public", () => {
    const ctx = scrubContextOf([{ subject: `deployment/ai-platform/${NAME}` }], SCOPE);
    expect(ctx.found).toEqual([]);
    expect(ctx.names).toEqual([NAME]);
  });
});

describe("remembered names", () => {
  it("keeps newest first, without repeats, at most 500", () => {
    rememberPersonalNames(dataDir, ["a1", "b1"]);
    rememberPersonalNames(dataDir, ["c1", "a1"]);
    expect(loadPersonalNames(dataDir)).toEqual(["c1", "a1", "b1"]);
    rememberPersonalNames(
      dataDir,
      Array.from({ length: 600 }, (_, i) => `name-${String(i)}`),
    );
    const all = loadPersonalNames(dataDir);
    expect(all).toHaveLength(500);
    expect(all[0]).toBe("name-0");
  });

  it("a name seen in an earlier tick is scrubbed from a later text", () => {
    withRememberedNames(scrubContextOf([{ subject: "deployment/s-x/old-bob-job" }], SCOPE), dataDir);
    const later = withRememberedNames(scrubContextOf([], SCOPE), dataDir);
    expect(scrubPublic("Closed: old-bob-job-7d9f8b6c5 is gone", later)).not.toContain("old-bob-job");
    expect(readFileSync(join(dataDir, "scrub", "personal-names.json"), "utf8")).toContain("old-bob-job");
  });
});

describe("the morning report", () => {
  const request: ReportRequest = { date: "2026-12-22", from: "2026-12-21T16:30:00.000Z", to: "2026-12-22T01:30:00.000Z" };
  const config = parseConfig({ clusters: [{ name: "pune", kubeconfig: "/k" }], urls: ["https://os.nstsdc.org"], repo: "nst-sdc/Open-Source-Tracker-NST", issuesRepo: "saiudayagiri/nst-night-shift" });

  function night(title: string): ReturnType<typeof createRunLog> {
    const log = createRunLog({ dataDir, now: () => new Date(request.to) });
    const first = "2026-12-21T18:00:00.000Z";
    const second = "2026-12-21T19:00:00.000Z";
    const id = (clock: string): string => `tick-${clock.slice(0, 19).replaceAll(":", "-")}Z`;
    for (const clock of [first, second]) {
      log.info("tick.finished", {
        tickId: id(clock),
        now: clock,
        status: "succeeded",
        findings: [],
        dropped: 0,
        uncheckedScopes: [],
        triage: { status: "skipped", severityChanges: 0, causes: 0 },
        clerk: { mode: "live", ok: true, writes: 0, errors: 0 },
      });
    }
    log.info("clerk.issue_created", { tickId: id(first), fingerprint: "bbbbbbbbbbbbbbbb", number: 9, url: "https://example.test/9", severity: "critical", title });
    log.info("clerk.issue_closed", { tickId: id(second), fingerprint: "bbbbbbbbbbbbbbbb", number: 9, url: "https://example.test/9", reason: "absent" });
    return log;
  }

  it("shows a shared-namespace workload in the Fixed list without its name", async () => {
    const log = night(TITLE);
    const result = await runReporter(request, { config, dataDir, log }, { preview: true });
    expect(result.text).toContain(AFTER);
    expect(result.text).not.toContain(NAME);
  });

  it("scrubs a name remembered from an earlier tick", async () => {
    rememberPersonalNames(dataDir, ["carol-train-job"]);
    const log = night("Pod crash-looping: deployment/misc/carol-train-job (pune)");
    const result = await runReporter(request, { config, dataDir, log }, { preview: true });
    expect(result.text).toContain("(personal workload)");
    expect(result.text).not.toContain("carol-train-job");
  });
});

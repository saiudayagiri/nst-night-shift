import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileClerkStore, type ClerkState } from "../../src/agents/clerk.ts";
import {
  checkSummary,
  DEFAULT_WINDOW_HOURS,
  fileReporterStore,
  gatherFacts,
  localDate,
  MORNING_REPORT_MARKER,
  numbersIn,
  pendingReport,
  plainSummary,
  renderReport,
  reportFile,
  reportMarker,
  reportNow,
  runReporter,
  scheduleReport,
  summaryPrompt,
  type NightFacts,
  type ReporterDeps,
  type ReportRequest,
} from "../../src/agents/reporter.ts";
import type { SiteMeasurement } from "../../src/checks/sites.ts";
import { parseConfig } from "../../src/config.ts";
import { fileDeployStore, type TrackedDeploy } from "../../src/deploy-state.ts";
import { fileHistory } from "../../src/history.ts";
import { createRunLog, type RunLog } from "../../src/log.ts";
import { githubIssues } from "../../src/tools/github.ts";
import { fakeGitHub, type FakeGitHub } from "../helpers/fake-github.ts";
import { readRunLog, type LogEntry } from "../workflow/helpers.ts";

const REPO = "saiudayagiri/nst-night-shift";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const IST = "Asia/Kolkata";
const [OS, CLUSTER, MEMORY] = ["https://os.nstsdc.org", "https://cluster.nstsdc.org", "https://memory.airis.org.in/health"] as const;

const config = parseConfig({
  clusters: [
    { name: "pune", kubeconfig: "/secrets/pune.kubeconfig" },
    { name: "rishihood", kubeconfig: "/secrets/rishihood.kubeconfig" },
  ],
  urls: [
    { url: OS, cluster: "pune", label: "Tracker" },
    { url: CLUSTER, cluster: "pune", label: "Pune dashboard" },
    { url: MEMORY, cluster: "rishihood", label: "Team Memory" },
  ],
  repo: "nst-sdc/Open-Source-Tracker-NST",
  issuesRepo: REPO,
});

/** A time of the night of 19 to 20 Dec 2026 as an ISO string: `HH:MM` IST, on the 19th from noon and on the 20th before. */
function ist(clockTime: string): string {
  const [hours = 0, minutes = 0] = clockTime.split(":").map(Number);
  const day = hours >= 12 ? "2026-12-19" : "2026-12-20";
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + (hours * 60 + minutes - 330) * MINUTE_MS).toISOString();
}

/** The night the tests report on: the ticks after 22:00 IST up to the one at 07:00 IST. */
const NIGHT: ReportRequest = { date: "2026-12-20", from: ist("22:00"), to: ist("07:00") };

let dataDir: string;
let clock: number;
let log: RunLog;
let api: FakeGitHub;

function tickId(at: string): string {
  return `tick-${at.slice(0, 19).replaceAll(":", "-")}Z`;
}

interface TickParts {
  findings?: { fingerprint: string; scope: string; kind: string; severity: string; subject: string }[];
  dropped?: number;
  uncheckedScopes?: string[];
  triage?: string;
  clerk?: { mode: string; ok: boolean; writes: number; errors: number };
}

/** Logs a tick that ran to its end, as `main` and the crew log one. */
function tick(clockTime: string, parts: TickParts = {}): string {
  const now = ist(clockTime);
  const id = tickId(now);
  clock = Date.parse(now);
  log.info("tick.starting", { tickId: id, now });
  log.info("tick.opened", { tickId: id, now, triage: "on" });
  log.info("tick.finished", {
    tickId: id,
    now,
    status: "succeeded",
    resumed: false,
    findings: parts.findings ?? [],
    dropped: parts.dropped ?? 0,
    uncheckedScopes: parts.uncheckedScopes ?? [],
    triage: { status: parts.triage ?? "skipped", severityChanges: 0, causes: 0 },
    clerk: parts.clerk ?? { mode: "live", ok: true, writes: 0, errors: 0 },
  });
  return id;
}

function probe(clockTime: string, url: string, latencyMs: number | null, ok = true): SiteMeasurement {
  return { url, timestamp: ist(clockTime), status: latencyMs === null ? null : ok ? 200 : 502, latencyMs, tlsDaysLeft: 60, ok };
}

function issueUrl(number: number): string {
  return `https://github.com/${REPO}/issues/${String(number)}`;
}

function clerkState(issues: ClerkState["issues"], absent: ClerkState["absent"] = {}): void {
  fileClerkStore(dataDir).save({ version: 1, tick: { id: "tick-x", writes: 0 }, issues, absent, applied: {} });
}

function logged(event: string): LogEntry[] {
  return readRunLog(dataDir).filter((entry) => entry.event === event);
}

function facts(): NightFacts {
  return gatherFacts(NIGHT, { config, dataDir, log });
}

/** What a process has: a fresh client over the same GitHub, and the files under the data dir. */
function deps(extra: Partial<ReporterDeps> = {}): ReporterDeps {
  let githubClock = clock;
  return {
    config,
    dataDir,
    log,
    github: githubIssues({
      repo: REPO,
      token: "test-token",
      fetch: api.fetch,
      now: () => githubClock,
      sleep: (ms) => {
        githubClock += ms;
        return Promise.resolve();
      },
    }),
    ...extra,
  };
}

function reportIssues(): FakeGitHub["issues"] {
  return api.issues.filter((issue) => issue.body.includes(MORNING_REPORT_MARKER));
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-reporter-"));
  clock = Date.parse(NIGHT.to);
  log = createRunLog({ dataDir, now: () => new Date(clock) });
  api = fakeGitHub({ repo: REPO, now: () => clock });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  expect(api.unexpected).toEqual([]);
});

/** A night with a bit of everything, for the tests that need whole facts. */
function busyNight(): void {
  const history = fileHistory({ dataDir });
  const node = { fingerprint: "aaaaaaaaaaaaaaaa", scope: "pune", kind: "node-not-ready", severity: "critical", subject: "node/pune-w-2" };
  const ci = { fingerprint: "cccccccccccccccc", scope: "repo", kind: "ci-failing", severity: "warning", subject: "ci/nst-sdc/Open-Source-Tracker-NST/main" };
  // The node was seen before the window and by every tick of it; the CI failure from 23:00.
  tick("17:30", { findings: [node] });
  for (const [index, clockTime] of ["22:30", "23:00", "23:30", "00:00"].entries()) {
    const id = tick(clockTime, { findings: index === 0 ? [node] : [node, ci], dropped: index === 1 ? 2 : 0, triage: index === 0 ? "applied" : "skipped" });
    history.saveSites(new Date(ist(clockTime)), [probe(clockTime, OS, 100 + index * 50), probe(clockTime, CLUSTER, index === 2 ? null : 300, index !== 2)]);
    history.saveTracker(new Date(ist(clockTime)), [{ period: "all", timestamp: ist(clockTime), cachedAt: ist("13:00"), count: 3024 }]);
    if (index === 0) {
      log.info("clerk.issue_created", { tickId: id, fingerprint: "bbbbbbbbbbbbbbbb", number: 4, url: issueUrl(4), severity: "critical", title: "Site error: site/cluster.nstsdc.org (sites)" });
    }
    if (index === 3) {
      log.info("clerk.issue_closed", { tickId: id, fingerprint: "bbbbbbbbbbbbbbbb", number: 4, url: issueUrl(4), reason: "absent" });
    }
  }
  clerkState({
    aaaaaaaaaaaaaaaa: { number: 2, url: issueUrl(2), title: "Node not Ready: node/pune-w-2 (pune)", severity: "critical", since: ist("17:30") },
    cccccccccccccccc: { number: 3, url: issueUrl(3), title: "CI failing: ci/nst-sdc/Open-Source-Tracker-NST/main (repo)", severity: "warning", since: ist("23:00") },
  });
}

/** The problems as the tests below compare them: the fingerprint is only there for grouping. */
function withoutFingerprints(problems: readonly object[]): object[] {
  return problems.map((problem) => Object.fromEntries(Object.entries(problem).filter(([key]) => key !== "fingerprint")));
}

describe("gatherFacts: the ticks of the window", () => {
  it("counts the ticks after `from` up to and with `to`, by the tick's own time", () => {
    tick("22:00");
    tick("22:30", { dropped: 1 });
    tick("23:00", { dropped: 2 });
    tick("07:00");
    // Logged late, after a restart: the line's `ts` is the next day's, the tick's time is not.
    clock = Date.parse(ist("07:00")) + 26 * HOUR_MS;
    log.info("tick.finished", { tickId: tickId(ist("07:30")), now: ist("07:30"), findings: [], dropped: 9, uncheckedScopes: [] });

    expect(facts().run).toMatchObject({ ticks: 3, done: 3, failed: 0, unfinished: 0, verifierDrops: 3, firstTick: ist("22:30"), lastTick: ist("07:00") });
  });

  it("tells ticks that failed, ticks that were never finished and resumes after a crash apart", () => {
    tick("22:30");
    const failed = tickId(ist("23:00"));
    log.info("tick.starting", { tickId: failed, now: ist("23:00") });
    log.error("tick.failed", { tickId: failed, now: ist("23:00"), status: "failed", error: "boom" });
    const crashed = tickId(ist("23:30"));
    log.info("tick.starting", { tickId: crashed, now: ist("23:30") });
    log.error("tick.crashed", { tickId: crashed, now: ist("23:30"), error: "boom" });
    const lost = tickId(ist("00:00"));
    log.info("tick.starting", { tickId: lost, now: ist("00:00") });
    const resumed = tickId(ist("00:30"));
    log.info("tick.starting", { tickId: resumed, now: ist("00:30") });
    log.info("tick.resuming", { tickId: resumed, now: ist("00:30") });
    log.info("tick.resuming", { tickId: resumed, now: ist("00:30") });
    log.info("tick.finished", { tickId: resumed, now: ist("00:30"), findings: [], dropped: 0, uncheckedScopes: [] });

    expect(facts().run).toMatchObject({ ticks: 5, done: 2, failed: 2, unfinished: 1, resumes: 2 });
  });

  it("says whether the model was configured and how its triage went", () => {
    tick("22:30", { triage: "applied" });
    tick("23:00", { triage: "applied" });
    tick("23:30", { triage: "unavailable" });
    tick("00:00", { triage: "rejected" });
    tick("00:30", { triage: "skipped" });

    expect(facts().run.triage).toEqual({ on: true, applied: 2, partial: 0, rejected: 1, unavailable: 1 });

    log.info("tick.opened", { tickId: tickId(ist("00:30")), now: ist("00:30"), triage: "off: no model configured" });
    expect(facts().run.triage.on).toBe(false);
  });

  it("counts the ticks in which the Clerk could not list or write, and sees a dry run", () => {
    tick("22:30", { clerk: { mode: "live", ok: false, writes: 0, errors: 1 } });
    tick("23:00", { clerk: { mode: "live", ok: true, writes: 2, errors: 1 } });
    tick("23:30");
    expect(facts().run).toMatchObject({ clerkTroubles: 2, dryRun: false });

    tick("00:00", { clerk: { mode: "dry-run", ok: true, writes: 0, errors: 0 } });
    expect(facts().run).toMatchObject({ clerkTroubles: 2, dryRun: true });
  });

  it("reports a night nobody watched as one: no ticks, nothing probed, nothing read", () => {
    const night = facts();

    expect(night.run).toEqual({
      ticks: 0,
      done: 0,
      failed: 0,
      unfinished: 0,
      resumes: 0,
      verifierDrops: 0,
      triage: { on: false, applied: 0, partial: 0, rejected: 0, unavailable: 0 },
      dryRun: false,
      clerkTroubles: 0,
      firstTick: null,
      lastTick: null,
    });
    expect(night.needsHuman).toEqual([]);
    expect(night.fixedItself).toEqual([]);
    expect(night.sites).toEqual(
      [
        [OS, "Tracker"],
        [CLUSTER, "Pune dashboard"],
        [MEMORY, "Team Memory"],
      ].map(([url, label]) => ({ url, label, probes: 0, up: 0, uptimePercent: null, p95Ms: null })),
    );
    expect(night.clusters).toEqual([
      { cluster: "pune", readOk: 0, ticks: 0 },
      { cluster: "rishihood", readOk: 0, ticks: 0 },
    ]);
    expect(night.caches).toEqual(["all", "week", "month"].map((period) => ({ period, cachedAt: null, ageMinutes: null, readAt: null })));
    expect(readRunLog(dataDir)).toEqual([]);
  });

  it("skips a line of the run log that a kill cut short", () => {
    tick("22:30");
    writeFileSync(join(dataDir, "runlog", "2026-12-19.jsonl"), '{"event":"tick.finished","tickId":"tick-cut","now":"2026-12-19T17:3', { flag: "a" });

    expect(facts().run.ticks).toBe(1);
  });
});

describe("gatherFacts: the quiet stats", () => {
  it("computes each site's uptime and p95 latency from the window's probes", () => {
    const history = fileHistory({ dataDir });
    history.saveSites(new Date(ist("22:00")), [probe("22:00", OS, 9000)]);
    const latencies = [120, 180, 150, 400, 130, 140, 160, 170, 110, 100];
    for (const [index, latencyMs] of latencies.entries()) {
      const clockTime = `${String(Math.floor(index / 2)).padStart(2, "0")}:${index % 2 === 0 ? "00" : "30"}`;
      history.saveSites(new Date(ist(clockTime)), [probe(clockTime, OS, latencyMs), probe(clockTime, CLUSTER, index < 3 ? 50 : null, index < 2)]);
    }

    const { sites } = facts();

    // The probe at 22:00 is the previous report's. p95 by nearest rank of ten values is the largest.
    expect(sites[0]).toEqual({ url: OS, label: "Tracker", probes: 10, up: 10, uptimePercent: 100, p95Ms: 400 });
    // A fast error page is not a fast site: only the answered probes count for the latency.
    expect(sites[1]).toEqual({ url: CLUSTER, label: "Pune dashboard", probes: 10, up: 2, uptimePercent: 20, p95Ms: 50 });
    expect(sites[2]).toEqual({ url: MEMORY, label: "Team Memory", probes: 0, up: 0, uptimePercent: null, p95Ms: null });
  });

  it("cuts the uptime to one decimal and never rounds it up to 100", () => {
    const history = fileHistory({ dataDir });
    for (let minute = 1; minute <= 300; minute += 1) {
      const at = new Date(Date.parse(NIGHT.from) + minute * MINUTE_MS);
      history.saveSites(at, [{ url: OS, timestamp: at.toISOString(), status: 200, latencyMs: 100, tlsDaysLeft: 60, ok: minute !== 7 }]);
    }

    expect(facts().sites[0]).toMatchObject({ probes: 300, up: 299, uptimePercent: 99.6 });
  });

  it("counts for each cluster the ticks that read it in full", () => {
    tick("22:30");
    tick("23:00", { uncheckedScopes: ["pune", "repo"] });
    tick("23:30", { uncheckedScopes: ["tracker"] });
    log.info("tick.starting", { tickId: tickId(ist("00:00")), now: ist("00:00") });

    expect(facts().clusters).toEqual([
      { cluster: "pune", readOk: 2, ticks: 4 },
      { cluster: "rishihood", readOk: 3, ticks: 4 },
    ]);
  });

  it("gives each tracker period's cache age at the end of the night, from the last tick that read it", () => {
    const history = fileHistory({ dataDir });
    history.saveTracker(new Date(ist("23:00")), [
      { period: "all", timestamp: ist("23:00"), cachedAt: ist("13:00"), count: 3024 },
      { period: "week", timestamp: ist("23:00"), cachedAt: ist("22:40"), count: 412 },
      { period: "month", timestamp: ist("23:00"), cachedAt: null, count: 0 },
    ]);
    history.saveTracker(new Date(ist("07:00")), [{ period: "week", timestamp: ist("07:00"), cachedAt: ist("06:25"), count: 412 }]);

    expect(facts().caches).toEqual([
      { period: "all", cachedAt: ist("13:00"), ageMinutes: 18 * 60, readAt: ist("23:00") },
      { period: "week", cachedAt: ist("06:25"), ageMinutes: 35, readAt: ist("07:00") },
      { period: "month", cachedAt: null, ageMinutes: null, readAt: ist("23:00") },
    ]);
  });
});

describe("gatherFacts: what needs a human and what fixed itself", () => {
  it("takes the open critical and warning issues from the Clerk's state: critical first, then the oldest", () => {
    const slow = { fingerprint: "a", scope: "sites", kind: "site-slow", severity: "warning", subject: "site/os.nstsdc.org" };
    const tunnel = { fingerprint: "b", scope: "pune", kind: "tunnel-down", severity: "critical", subject: "deployment/edge/cloudflared" };
    const node = { fingerprint: "c", scope: "pune", kind: "node-not-ready", severity: "critical", subject: "node/pune-w-2" };
    tick("17:30", { findings: [node] });
    tick("22:30", { findings: [node] });
    tick("23:00", { findings: [node, slow] });
    tick("01:00", { findings: [node, slow, tunnel] });
    // The issues' own dates say 17:30 for everything: Night Shift's ticks are what the report goes by.
    clerkState({
      a: { number: 5, url: issueUrl(5), title: "Site slow: site/os.nstsdc.org (sites)", severity: "warning", since: ist("17:30") },
      b: { number: 6, url: issueUrl(6), title: "Tunnel down: deployment/edge/cloudflared (pune)", severity: "critical", since: ist("17:30") },
      c: { number: 2, url: issueUrl(2), title: "Node not Ready: node/pune-w-2 (pune)", severity: "critical", since: ist("17:30") },
      d: { number: 7, url: issueUrl(7), title: "Dependabot alerts: dependabot/nst-sdc/Open-Source-Tracker-NST (repo)", severity: "info", since: ist("17:30") },
      e: { number: 8, url: issueUrl(8), title: "An issue whose hidden line was edited away", since: ist("17:30") },
      f: { number: 9, url: issueUrl(9) },
    });

    expect(withoutFingerprints(facts().needsHuman)).toMatchObject([
      { severity: "critical", title: "Node not Ready: node/pune-w-2 (pune)", issue: { number: 2, url: issueUrl(2) }, since: ist("17:30"), newTonight: false },
      { severity: "critical", title: "Tunnel down: deployment/edge/cloudflared (pune)", issue: { number: 6, url: issueUrl(6) }, since: ist("01:00"), newTonight: true },
      { severity: "warning", title: "Site slow: site/os.nstsdc.org (sites)", issue: { number: 5, url: issueUrl(5) }, since: ist("23:00"), newTonight: true },
    ]);
  });

  it("says of an open issue that the last ticks did not see its problem any more", () => {
    const error = { fingerprint: "a", scope: "sites", kind: "site-error", severity: "critical", subject: "site/cluster.nstsdc.org" };
    const slow = { fingerprint: "b", scope: "sites", kind: "site-slow", severity: "warning", subject: "site/os.nstsdc.org" };
    tick("17:30", { findings: [slow] });
    tick("22:30", { findings: [slow] });
    tick("23:00", { findings: [error, slow] });
    tick("23:30", { findings: [slow] });
    tick("00:00", { findings: [slow] });
    clerkState(
      {
        a: { number: 5, url: issueUrl(5), title: "Site error: site/cluster.nstsdc.org (sites)", severity: "critical", since: ist("23:00") },
        b: { number: 6, url: issueUrl(6), title: "Site slow: site/os.nstsdc.org (sites)", severity: "warning", since: ist("17:30") },
      },
      { a: { ticks: 2, lastTick: "tick-x" }, b: { ticks: 0, lastTick: "tick-x" } },
    );

    const night = facts();

    expect(night.needsHuman.map((problem) => problem.absentTicks)).toEqual([2, undefined]);
    expect(renderReport(night, "Summary.")).toContain(
      `1. **Site error: Pune dashboard** (critical, new tonight) · open since 19 Dec, 23:00 IST · not seen in the last 2 ticks · [#5](${issueUrl(5)})\n`,
    );
    expect(JSON.parse(summaryPrompt(night))).toMatchObject({ needsHuman: { problems: [{ issue: 5, notSeenInTheLastTicks: 2 }, { issue: 6 }] } });
  });

  it("takes an e-mail address out of a title, and anything that would end its code span", () => {
    tick("22:30");
    clerkState({ a: { number: 5, url: issueUrl(5), title: "Crash loop: pod/asha.rao@nst.example/`api`\n(pune)", severity: "critical", since: ist("23:00") } });

    expect(facts().needsHuman[0]?.title).toBe("Crash loop: pod/[e-mail removed]/'api' (pune)");
  });

  it("lists the issues that were opened and closed again inside the window, and no others", () => {
    const before = tick("22:00");
    const first = tick("22:30");
    const second = tick("01:00");
    const third = tick("03:00");
    const created = (id: string, number: number, title: string): void => {
      log.info("clerk.issue_created", { tickId: id, fingerprint: String(number).padStart(16, "0"), number, url: issueUrl(number), severity: "warning", title });
    };
    const closedIn = (id: string, number: number, reason: string): void => {
      log.info("clerk.issue_closed", { tickId: id, fingerprint: String(number).padStart(16, "0"), number, url: issueUrl(number), reason });
    };
    created(before, 1, "Opened before the window");
    closedIn(second, 1, "absent");
    created(first, 2, "Site error: site/cluster.nstsdc.org (sites)");
    closedIn(third, 2, "absent");
    created(first, 3, "Still open");
    created(second, 4, "A duplicate");
    closedIn(third, 4, "duplicate");

    expect(facts().fixedItself).toEqual([
      { fingerprint: "0000000000000002", system: "cluster:pune", what: "Site error: Pune dashboard", title: "Site error: site/cluster.nstsdc.org (sites)", issue: { number: 2, url: issueUrl(2) }, opened: ist("22:30"), closed: ist("03:00"), scope: "sites" },
    ]);
  });

  it("goes by the last tick's findings after a dry-run night, with the titles the dry run logged", () => {
    const node = { fingerprint: "aaaaaaaaaaaaaaaa", scope: "pune", kind: "node-not-ready", severity: "critical", subject: "node/pune-w-2" };
    const stale = { fingerprint: "bbbbbbbbbbbbbbbb", scope: "tracker", kind: "tracker-stale", severity: "warning", subject: "tracker/os.nstsdc.org/all" };
    const info = { fingerprint: "cccccccccccccccc", scope: "repo", kind: "dependabot-alerts", severity: "info", subject: "dependabot/x/y" };
    const gone = { fingerprint: "dddddddddddddddd", scope: "sites", kind: "site-down", severity: "critical", subject: "site/os.nstsdc.org" };
    const dry = { mode: "dry-run", ok: true, writes: 0, errors: 0 };
    tick("22:30", { findings: [node, gone], clerk: dry });
    tick("23:00", { findings: [node, stale], clerk: dry });
    const last = tick("23:30", { findings: [stale, node, info], clerk: dry });
    log.info("clerk.dry_run", { tickId: last, would: "create issue", fingerprint: node.fingerprint, title: "Node not Ready: node/pune-w-2 (pune)", body: "…" });
    // A state file from an earlier, live day is not what this night is about.
    clerkState({ z: { number: 1, url: issueUrl(1), title: "Old", severity: "critical", since: ist("17:30") } });

    const night = facts();

    expect(night.run.dryRun).toBe(true);
    expect(withoutFingerprints(night.needsHuman)).toMatchObject([
      { severity: "critical", title: "Node not Ready: node/pune-w-2 (pune)", since: ist("22:30"), newTonight: false },
      { severity: "warning", title: "tracker-stale: tracker/os.nstsdc.org/all (tracker)", since: ist("23:00"), newTonight: true },
    ]);
    const text = renderReport(night, "Summary.");
    expect(text).toContain("1. **Node not Ready: node pune-w-2** (critical) · open since 19 Dec, 22:30 IST\n");
    expect(text).toContain("2. **Tracker data stale: tracker data (all)** (warning, new tonight) · open since 19 Dec, 23:00 IST\n");
  });

  it("goes on without the Clerk's state when the file cannot be used, and says so in the log", () => {
    const node = { fingerprint: "aaaaaaaaaaaaaaaa", scope: "pune", kind: "node-not-ready", severity: "critical", subject: "node/pune-w-2" };
    tick("22:30", { findings: [node] });
    mkdirSync(join(dataDir, "clerk"), { recursive: true });
    writeFileSync(join(dataDir, "clerk", "state.json"), "{ not json");

    expect(facts().needsHuman).toMatchObject([{ severity: "critical", title: "node-not-ready: node/pune-w-2 (pune)" }]);
    expect(logged("reporter.clerk_state_unreadable")).toHaveLength(1);
  });
});

describe("Night Shift v2: Acknowledged and Notes", () => {
  it("lists an acknowledged issue under Acknowledged, not Needs a human, one line each", () => {
    busyNight();
    clerkState({
      aaaaaaaaaaaaaaaa: { number: 2, url: issueUrl(2), title: "Node not Ready: node/pune-w-2 (pune)", severity: "critical", since: ist("17:30") },
      cccccccccccccccc: { number: 3, url: issueUrl(3), title: "CI failing: ci/nst-sdc/Open-Source-Tracker-NST/main (repo)", severity: "warning", since: ist("23:00"), ack: true },
    });

    const night = facts();
    const text = renderReport(night, plainSummary(night));

    expect(night.needsHuman.map((problem) => problem.issue?.number)).toEqual([2]);
    expect(night.acknowledged.map((problem) => problem.issue?.number)).toEqual([3]);
    const [needs = "", rest = ""] = text.split("<summary>Acknowledged and notes</summary>");
    expect(needs).toContain("issues/2");
    expect(needs).not.toContain("issues/3");
    expect(rest.split("</details>")[0]).toBe(`\n\nAcknowledged:\n\n- [#3](${issueUrl(3)}) \`CI failing: ci/nst-sdc/Open-Source-Tracker-NST/main (repo)\` (warning)\n\n`);
    expect(plainSummary(night)).toContain("1 problem needs a person this morning (1 critical): Node not Ready: node pune-w-2.");
  });

  it("has no Acknowledged or Notes section when there is nothing for them", () => {
    busyNight();
    const text = renderReport(facts(), "x");

    expect(text).not.toContain("Acknowledged and notes");
  });

  it("puts the info findings of the last tick in a short Notes section, and never in Needs a human", () => {
    const gap = { fingerprint: "dddddddddddddddd", scope: "repo", kind: "refresh-schedule-gap", severity: "info", subject: "workflow/nst-sdc/Open-Source-Tracker-NST/Incremental Cache Refresh" };
    tick("22:30", { findings: [{ ...gap, fingerprint: "eeeeeeeeeeeeeeee", subject: "workflow/old" }] });
    tick("07:00", { findings: [gap] });

    const night = facts();
    const text = renderReport(night, plainSummary(night));

    expect(night.notes).toEqual(["Refresh schedule gap: workflow/nst-sdc/Open-Source-Tracker-NST/Incremental Cache Refresh (repo)"]);
    expect(night.needsHuman).toEqual([]);
    expect(text).toContain("Notes:\n\n- `Refresh schedule gap: workflow/nst-sdc/Open-Source-Tracker-NST/Incremental Cache Refresh (repo)`\n");
    expect(text.indexOf("Notes:")).toBeGreaterThan(text.indexOf("## Compared with last night"));
  });
});

describe("the summary on top", () => {
  it("shows the model the facts as compact JSON with local times, and no detail of any finding", () => {
    busyNight();

    expect(JSON.parse(summaryPrompt(facts()))).toEqual({
      night: { from: "19 Dec, 22:00 IST", to: "20 Dec, 07:00 IST" },
      needsHuman: {
        count: 2,
        critical: 1,
        warning: 1,
        problems: [
          { severity: "critical", what: "Node not Ready: node pune-w-2", issue: 2, since: "19 Dec, 17:30", newTonight: false },
          { severity: "warning", what: "CI failing: ci/nst-sdc/Open-Source-Tracker-NST/main", issue: 3, since: "19 Dec, 23:00", newTonight: true },
        ],
      },
      fixedItself: { count: 1, problems: [{ what: "Site error: Pune dashboard", issue: 4, opened: "22:30", closed: "00:00" }] },
      systems: [
        { system: "Tracker", status: "ok" },
        { system: "Pune cluster", status: "down", note: "critical all night" },
        { system: "Rishihood cluster", status: "ok" },
        { system: "Team Memory", status: "ok" },
        { system: "Student runs", status: "ok" },
        { system: "Tracker repo & deploys", status: "warn", note: "1 open problem" },
      ],
      sites: [
        { site: "Tracker", uptimePercent: 100, p95LatencyMs: 250, probes: 4 },
        { site: "Pune dashboard", uptimePercent: 75, p95LatencyMs: 300, probes: 4 },
        { site: "Team Memory", uptimePercent: null, p95LatencyMs: null, probes: 0 },
      ],
      clusters: [
        { cluster: "pune", ticksReadOk: 4, ticks: 4 },
        { cluster: "rishihood", ticksReadOk: 4, ticks: 4 },
      ],
      trackerCaches: [
        { period: "all", age: "18 h" },
        { period: "week", age: "unknown" },
        { period: "month", age: "unknown" },
      ],
      run: { ticks: 4, ticksDone: 4, ticksFailed: 0, resumesAfterCrash: 0, verifierDrops: 2, modelTriage: "on", triageApplied: 1, triagePartial: 0, triageUnavailable: 0 },
    });
  });

  it("is written by code as two or three plain sentences", () => {
    busyNight();
    expect(plainSummary(facts())).toBe(
      "2 problems need a person this morning (1 critical and 1 warning): Node not Ready: node pune-w-2 and 1 more. 1 problem came and went on its own overnight. All 4 ticks ran to the end, and the lowest site uptime was 75% (Pune dashboard).",
    );
  });

  it("says so when nothing needs a human, when every site answered and when no tick ran", () => {
    expect(plainSummary(facts())).toBe("Nothing needs a human this morning. No tick ran in this window.");

    tick("22:30");
    expect(plainSummary(facts())).toBe("Nothing needs a human this morning. The only tick ran to the end.");

    log.info("tick.starting", { tickId: tickId(ist("23:00")), now: ist("23:00") });
    fileHistory({ dataDir }).saveSites(new Date(ist("22:30")), [probe("22:30", OS, 100)]);
    clerkState({ a: { number: 5, url: issueUrl(5), title: "Site slow: site/os.nstsdc.org (sites)", severity: "warning", since: ist("23:00") } });
    expect(plainSummary(facts())).toBe("1 problem needs a person this morning (1 warning): Site slow: Tracker. 1 of 2 ticks ran to the end, and every site answered every probe. The run itself had trouble: 1 tick not finished.");
  });

  it("reads the numbers a text mentions: digits, decimals, thousands, times of day and the words two to twelve", () => {
    expect(numbersIn("2 problems, 97.9% up, 1,290 entries, issue #14, at 07:00 and 7:30, pune-w-2, 02 nodes")).toEqual(["2", "97.9", "1290", "14", "07:00", "07:30", "2", "2"]);
    expect(numbersIn("Three sites and twelve ticks, but only one node")).toEqual(["3", "12"]);
    expect(numbersIn("Nothing needs a human.")).toEqual([]);
  });

  it("lets a model's summary stand when every number in it is one of the facts", () => {
    busyNight();

    expect(checkSummary("  2 problems need a human, 1 of them critical: a node in pune.\n\n1 problem fixed itself. All four ticks ran.  ", facts())).toEqual({
      ok: true,
      text: "2 problems need a human, 1 of them critical: a node in pune. 1 problem fixed itself. All four ticks ran.",
    });
  });

  it.each([
    ["9 problems need a human.", "the answer mentions a number that is not in the facts: 9"],
    // 07:00 is in the facts as a time of day. That does not make 7 a count.
    ["7 problems need a human by 07:00.", "the answer mentions a number that is not in the facts: 7"],
    ["Two problems need a human and the sites were up 99.5% of the night, over 48 ticks.", "the answer mentions a number that is not in the facts: 99.5, 48"],
    ["Five problems need a human.", "the answer mentions a number that is not in the facts: 5"],
    ["", "the answer is empty"],
    [" \n ", "the answer is empty"],
    [`2 problems need a human. ${"All is well. ".repeat(50)}`, "the answer is longer than 500 characters"],
    ["# Summary 2 problems need a human.", "the answer is not plain sentences"],
    ["- 2 problems need a human", "the answer is not plain sentences"],
    ["| problems | 2 |", "the answer is not plain sentences"],
    ["2 problems, see [the issue](x).", "the answer is not plain sentences"],
    ["2 problems need a human <!-- night-shift:report 2026-12-20 -->", "the answer is not plain sentences"],
    ["2 problems need a human, ask @asha.", "the answer names a person, an address or a link"],
    ["2 problems need a human, write to asha.rao@nst.example.", "the answer names a person, an address or a link"],
    ["2 problems need a human, see https://example.org/x.", "the answer names a person, an address or a link"],
  ])("rejects the answer %j", (answer, reason) => {
    busyNight();

    expect(checkSummary(answer, facts())).toEqual({ ok: false, reason });
  });
});

describe("renderReport", () => {
  it("renders a busy night", () => {
    busyNight();
    const night = facts();

    expect(renderReport(night, plainSummary(night))).toMatchInlineSnapshot(`
      "# Night Shift morning report: Sun 20 Dec 2026

      Tracker ✅ · Pune cluster ❌ critical all night · Rishihood cluster ✅ · Team Memory ✅ · Student runs ✅ · Tracker repo & deploys ⚠️ 1 open problem

      Covers 19 Dec, 22:00 to 20 Dec, 07:00 IST.

      ## Headline

      2 problems need a person this morning (1 critical and 1 warning): Node not Ready: node pune-w-2 and 1 more. 1 problem came and went on its own overnight. All 4 ticks ran to the end, and the lowest site uptime was 75% (Pune dashboard).

      ## Do these first

      1. **Node not Ready: node pune-w-2** (critical) · open since 19 Dec, 17:30 IST · [#2](https://github.com/saiudayagiri/nst-night-shift/issues/2)
         - What it means: A node is not Ready. Its pods may be stopped and nothing new is scheduled on it.
         - Start with: \`sudo kubectl get nodes -o wide\`
      2. **CI failing: ci/nst-sdc/Open-Source-Tracker-NST/main** (warning, new tonight) · open since 19 Dec, 23:00 IST · [#3](https://github.com/saiudayagiri/nst-night-shift/issues/3)
         - What it means: The latest run of a workflow on the tracker repo's main branch failed.
         - Start with: \`gh run list --repo nst-sdc/Open-Source-Tracker-NST --branch main --limit 10\`

      ## The night at a glance

      \`\`\`mermaid
      gantt
          title Incidents, IST
          dateFormat YYYY-MM-DD HH:mm
          axisFormat %H:%M
          section Pune cluster
          Node not Ready node pune-w-2 :crit, 2026-12-19 22:00, 2026-12-20 07:00
          Site error Pune dashboard :done, 2026-12-19 22:30, 2026-12-20 00:00
          section Tracker repo and deploys
          CI failing ci/nst-sdc/Open-Source-Tracker-NST/main :active, 2026-12-19 23:00, 2026-12-20 07:00
      \`\`\`
      Red: critical and still open. Blue: warning and still open. Grey: fixed itself.

      ## Systems

      ### Tracker ✅

      | What | Overnight |
      |---|---|
      | Uptime, Tracker | 100% (4/4 probes, p95 250 ms) |
      | Cache age, all | 18 h (rebuilt 19 Dec, 13:00 IST) |
      | Refresh runs | 0 cache rebuilds seen |

      ### Pune cluster ❌

      | What | Overnight |
      |---|---|
      | Uptime, Pune dashboard | 75% (3/4 probes, p95 300 ms) |
      | Cluster reads | 4/4 ticks read OK |

      ### Rishihood cluster ✅

      | What | Overnight |
      |---|---|
      | Cluster reads | 4/4 ticks read OK |

      ## Compared with last night

      No earlier report to compare with.

      <details>
      <summary>Fixed itself overnight</summary>

      - [#4](https://github.com/saiudayagiri/nst-night-shift/issues/4) Site error: Pune dashboard (opened 22:30, closed 00:00 IST)

      </details>

      <details>
      <summary>How the night ran</summary>

      - Ticks done: 4 of 4
      - Resumes after a crash: 0
      - Verifier drops: 2
      - Model triage, ticks: applied 1, partial 0, unavailable 0

      Night Shift ran 4 ticks unattended from 22:30 to 00:00 IST.

      </details>

      <!-- night-shift:report 2026-12-20 -->
      "
    `);
  });

  it("renders a night nobody watched without making anything up", () => {
    const night = facts();

    expect(renderReport(night, plainSummary(night))).toMatchInlineSnapshot(`
      "# Night Shift morning report: Sun 20 Dec 2026

      Tracker ✅ · Pune cluster ✅ · Rishihood cluster ✅ · Team Memory ✅ · Student runs ✅ · Tracker repo & deploys ✅

      Covers 19 Dec, 22:00 to 20 Dec, 07:00 IST.

      ## Headline

      Nothing needs a human this morning. No tick ran in this window.

      ## Do these first

      Nothing needs you this morning.

      ## The night at a glance

      No incident, open or closed, in this window.

      ## Systems

      Nothing was measured in this window.

      ## Compared with last night

      No earlier report to compare with.

      <details>
      <summary>Fixed itself overnight</summary>

      Nothing was opened and closed again in this window.

      </details>

      <details>
      <summary>How the night ran</summary>

      - Ticks done: 0 of 0
      - Resumes after a crash: 0
      - Verifier drops: 0
      - Model triage, ticks: off (no model configured)

      Night Shift ran 0 ticks unattended from 22:00 to 07:00 IST.

      </details>

      <!-- night-shift:report 2026-12-20 -->
      "
    `);
  });

  it("does the open ones first: at most three actions, roots and not their symptoms, most severe and longest open first", () => {
    const seenFrom: [string, string, string, string, string, string][] = [
      ["0000000000000001", "pune", "node-not-ready", "critical", "node/pune-w-2", "20:00"],
      ["0000000000000002", "sites", "site-error", "critical", "site/os.nstsdc.org", "20:30"],
      ["0000000000000003", "sites", "site-error", "critical", "site/cluster.nstsdc.org", "20:45"],
      ["0000000000000004", "rishihood", "tunnel-down", "critical", "deployment/edge/cloudflared", "18:00"],
      ["0000000000000005", "repo", "ci-failing", "warning", "ci/nst-sdc/Open-Source-Tracker-NST/main", "17:00"],
      ["0000000000000006", "repo", "pr-unreviewed", "warning", "pulls/nst-sdc/Open-Source-Tracker-NST", "19:00"],
      ["0000000000000007", "repo", "dependabot-alerts", "warning", "dependabot/nst-sdc/Open-Source-Tracker-NST", "21:00"],
    ];
    // Night Shift's own ticks say since when: one tick for each of the times, each seeing what was first seen by then.
    for (const at of [...new Set(seenFrom.map((entry) => entry[5]))].sort()) {
      tick(at, { findings: seenFrom.filter((entry) => entry[5] <= at).map(([fingerprint, scope, kind, severity, subject]) => ({ fingerprint, scope, kind, severity, subject })) });
    }
    tick("22:30", { findings: seenFrom.map(([fingerprint, scope, kind, severity, subject]) => ({ fingerprint, scope, kind, severity, subject })) });
    const issue = (number: number, title: string, severity: "critical" | "warning", since: string, root?: string): ClerkState["issues"][string] => ({
      number,
      url: issueUrl(number),
      title,
      severity,
      since: ist(since),
      ...(root === undefined ? {} : { root }),
    });
    clerkState({
      "0000000000000001": issue(1, "Node not Ready: node/pune-w-2 (pune)", "critical", "20:00"),
      "0000000000000002": issue(2, "Site error: site/os.nstsdc.org (sites)", "critical", "20:30", "0000000000000001"),
      "0000000000000003": issue(3, "Site error: site/cluster.nstsdc.org (sites)", "critical", "20:45", "0000000000000001"),
      "0000000000000004": issue(4, "Tunnel down: deployment/edge/cloudflared (rishihood)", "critical", "18:00"),
      "0000000000000005": issue(5, "CI failing: ci/nst-sdc/Open-Source-Tracker-NST/main (repo)", "warning", "17:00"),
      "0000000000000006": issue(6, "PRs waiting for a review: nst-sdc/Open-Source-Tracker-NST (repo)", "warning", "19:00"),
      "0000000000000007": issue(7, "Dependabot alerts: dependabot/nst-sdc/Open-Source-Tracker-NST (repo)", "warning", "21:00"),
    });

    const night = facts();

    expect(night.actions.map((action) => [action.problem.issue?.number, action.symptoms])).toEqual([
      [4, 0],
      [1, 2],
      [5, 0],
    ]);
    const text = renderReport(night, "Summary.");
    expect(text).toContain("1. **Tunnel down: deployment/edge/cloudflared** (critical)");
    expect(text).toContain("2. **Node not Ready: node pune-w-2** (critical) \u00b7 open since 19 Dec, 20:00 IST \u00b7 explains 2 other problems");
    expect(text).not.toContain("4. **");
    expect(text).not.toContain("**Site error: Tracker**");
  });

  it("gives an action its why, the runbook's first command and how to get a shell", () => {
    const down = { fingerprint: "aaaaaaaaaaaaaaaa", scope: "pune", kind: "node-not-ready", severity: "critical", subject: "node/pune-w-2", why: "The node lost its network" };
    tick("22:30", { findings: [down] });
    clerkState({ aaaaaaaaaaaaaaaa: { number: 2, url: issueUrl(2), title: "Node not Ready: node/pune-w-2 (pune)", severity: "critical", since: ist("22:30") } });
    const withAccess = parseConfig({ ...config, access: { pune: "ssh nst-cluster" } });

    const text = renderReport(gatherFacts(NIGHT, { config: withAccess, dataDir, log }), "Summary.");

    expect(text).toContain("   - What it means: A node is not Ready.");
    expect(text).toContain("   - Why: The node lost its network");
    expect(text).toContain("   - Start with: `sudo kubectl get nodes -o wide` (shell: ssh nst-cluster)");
    expect(renderReport(facts(), "x")).toContain("   - Why: The node lost its network");
  });

  it("says that nothing needs you when no root problem is open", () => {
    tick("22:30");

    expect(facts().actions).toEqual([]);
    expect(renderReport(facts(), "x")).toContain("## Do these first\n\nNothing needs you this morning.\n");
  });

  it("draws at most 15 incidents in a Mermaid chart in IST, by system, and counts the rest", () => {
    tick("22:30");
    clerkState(
      Object.fromEntries(
        Array.from({ length: 18 }, (_, index) => [
          `fp-${String(index)}`,
          { number: index + 1, url: issueUrl(index + 1), title: `Crash loop: deployment/app/api-${String(index + 1)} (pune)`, severity: "critical" as const, since: ist("17:30") },
        ]),
      ),
    );

    const text = renderReport(facts(), "Summary.");
    const chart = text.split("```mermaid\n")[1]?.split("```")[0] ?? "";

    expect(chart.startsWith("gantt\n    title Incidents, IST\n    dateFormat YYYY-MM-DD HH:mm\n")).toBe(true);
    expect(chart).toContain("    section Pune cluster\n");
    expect(chart.split("\n").filter((line) => line.includes(":crit, "))).toHaveLength(15);
    expect(chart).toContain("Crash loop deployment/app/api-1 :crit, 2026-12-19 22:00, 2026-12-20 07:00");
    expect(text).toContain("and 3 more incidents not drawn.");
  });

  it("says what went wrong with the ticks, the model and GitHub, and marks a cache that was last read earlier", () => {
    tick("22:30", { triage: "unavailable", clerk: { mode: "live", ok: false, writes: 0, errors: 1 } });
    tick("23:00", { triage: "rejected" });
    log.info("tick.starting", { tickId: tickId(ist("23:30")), now: ist("23:30") });
    log.error("tick.failed", { tickId: tickId(ist("23:30")), now: ist("23:30") });
    log.info("tick.starting", { tickId: tickId(ist("00:00")), now: ist("00:00") });
    const history = fileHistory({ dataDir });
    history.saveTracker(new Date(ist("22:30")), [
      { period: "all", timestamp: ist("22:30"), cachedAt: ist("13:00"), count: 3024 },
      { period: "month", timestamp: ist("22:30"), cachedAt: null, count: 0 },
    ]);
    history.saveSites(new Date(ist("22:30")), [probe("22:30", OS, null, false)]);

    const text = renderReport(facts(), "Summary.");

    expect(text).toContain("- Ticks done: 2 of 4 (1 failed, 1 not finished)");
    expect(text).toContain("- Model triage, ticks: applied 0, partial 0, unavailable 1, rejected 1");
    expect(text).toContain("- GitHub trouble: the Clerk could not list or write issues in 1 tick");
    expect(text).toContain("| Uptime, Tracker | 0% (0/1 probes) |");
    expect(text).toContain("| Cache age, all | 18 h (rebuilt 19 Dec, 13:00 IST, last read 22:30) |");
    expect(text).not.toContain("Cache age, week");
    expect(text).toContain("| Cache age, month | no cache |");
    expect(text).toContain("Night Shift ran 4 ticks unattended from 22:30 to 00:00 IST.");
  });

  it("writes the times in the schedule's zone and names the zone", () => {
    tick("22:30");
    const utc = gatherFacts(NIGHT, { config: parseConfig({ ...config, schedule: { timeZone: "UTC" } }), dataDir });

    const text = renderReport(utc, "Summary.");

    expect(text).toContain("Covers 19 Dec, 16:30 to 20 Dec, 01:30 UTC.");
    expect(text).toContain("Night Shift ran 1 tick unattended from 17:00 to 17:00 UTC.");
    expect(localDate(new Date("2026-12-19T19:00:00.000Z"), IST)).toBe("2026-12-20");
    expect(localDate(new Date("2026-12-19T19:00:00.000Z"), "UTC")).toBe("2026-12-19");
  });
});

describe("runReporter: who writes the summary", () => {
  const GOOD = "2 problems need a human, 1 of them critical. 1 more fixed itself. All 4 ticks ran.";

  it("uses the model's sentences when every number in them is a fact", async () => {
    busyNight();
    const prompts: string[] = [];

    const result = await runReporter(
      NIGHT,
      deps({
        summarize: (prompt) => {
          prompts.push(prompt);
          return Promise.resolve(GOOD);
        },
      }),
    );

    expect(result).toMatchObject({ summary: "model", outcome: "posted" });
    expect(result.summaryReason).toBeUndefined();
    expect(result.text.split("\n")[8]).toBe(GOOD);
    expect(prompts).toEqual([summaryPrompt(facts())]);
  });

  it("writes the summary by code when there is no model", async () => {
    busyNight();

    const result = await runReporter(NIGHT, deps());

    expect(result).toMatchObject({ summary: "plain", summaryReason: "no model configured" });
    expect(result.text.split("\n")[8]).toBe(plainSummary(facts()));
  });

  it("writes the summary by code when the model mentions a number that is not in the facts, and logs why without the text", async () => {
    busyNight();
    const invented = "5 problems need a human and the sites were up 99.9% of the night. Ask Asha.";

    const result = await runReporter(NIGHT, deps({ summarize: () => Promise.resolve(invented) }));

    expect(result).toMatchObject({ summary: "plain", summaryReason: "the answer mentions a number that is not in the facts: 5, 99.9" });
    expect(result.text.split("\n")[8]).toBe(plainSummary(facts()));
    expect(result.text).not.toContain("99.9");
    expect(logged("reporter.summary_rejected")).toMatchObject([{ level: "warn", date: "2026-12-20", reason: "the answer mentions a number that is not in the facts: 5, 99.9" }]);
    expect(JSON.stringify(logged("reporter.summary_rejected"))).not.toContain("Asha");
  });

  it.each([
    ["gives no answer", () => Promise.resolve(undefined)],
    ["fails", () => Promise.reject(new Error("connect ECONNREFUSED"))],
  ])("writes the summary by code when the model %s", async (_what, summarize) => {
    busyNight();

    const result = await runReporter(NIGHT, deps({ summarize }));

    expect(result).toMatchObject({ summary: "plain", summaryReason: "the model gave no answer (unreachable, timed out or failed)", outcome: "posted" });
    expect(result.text.split("\n")[8]).toBe(plainSummary(facts()));
    expect(logged("reporter.summary_unavailable")).toHaveLength(1);
  });
});

describe("runReporter: the file and the comment", () => {
  it("writes reports/YYYY-MM-DD.md under the data dir and posts the same text as a comment", async () => {
    busyNight();

    const result = await runReporter(NIGHT, deps());

    const file = join(dataDir, "reports", "2026-12-20.md");
    expect(reportFile(dataDir, "2026-12-20")).toBe(file);
    expect(result).toMatchObject({ date: "2026-12-20", file, outcome: "posted", issue: { number: 1, url: issueUrl(1) }, comment: `${issueUrl(1)}#issuecomment-1001` });
    expect(readFileSync(file, "utf8")).toBe(result.text);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect(reportIssues()[0]?.comments).toEqual([result.text]);
    expect(result.text.trimEnd().endsWith(reportMarker("2026-12-20"))).toBe(true);
    expect(logged("reporter.finished")).toMatchObject([{ date: "2026-12-20", outcome: "posted", summary: "plain", issue: 1 }]);
  });

  it("creates the Morning report issue once, labelled, with its marker and a request to pin it by hand", async () => {
    busyNight();

    await runReporter(NIGHT, deps());

    expect(api.writes().map((request) => request.route)).toEqual(["POST /repos/{repo}/labels", "POST /repos/{repo}/issues", "POST /repos/{repo}/issues/{number}/comments"]);
    const [issue] = reportIssues();
    expect(issue).toMatchObject({ title: "Morning report", labels: ["night-shift"], state: "open" });
    expect(issue?.body).toContain("**Please pin this issue by hand**");
    expect(issue?.body).toContain("pinning is not available over the REST API");
    expect(issue?.body).toContain("one comment a day after 07:00 IST");
    expect(issue?.body.trimEnd().endsWith(MORNING_REPORT_MARKER)).toBe(true);
    expect(logged("reporter.issue_created")).toMatchObject([{ number: 1, repo: REPO }]);

    // The next morning: the same issue, one more comment, and nothing else is written.
    const next: ReportRequest = { date: "2026-12-21", from: NIGHT.to, to: new Date(Date.parse(NIGHT.to) + 24 * HOUR_MS).toISOString() };
    const before = api.writes().length;
    const second = await runReporter(next, deps());

    expect(second).toMatchObject({ outcome: "posted", issue: { number: 1 } });
    expect(api.writes().slice(before).map((request) => request.route)).toEqual(["POST /repos/{repo}/issues/{number}/comments"]);
    expect(reportIssues()).toHaveLength(1);
    expect(reportIssues()[0]?.comments).toHaveLength(2);
  });

  it("finds the issue among the Clerk's by the marker, whatever its number, and leaves the others alone", async () => {
    api.seed({ title: "Node not Ready: node/pune-w-2 (pune)", body: "text\n\n<!-- fp:aaaaaaaaaaaaaaaa -->", labels: ["night-shift", "severity:critical"] });
    api.seed({ title: "Morning report", body: `Pinned by a person.\n\n${MORNING_REPORT_MARKER}`, labels: ["night-shift"] });
    busyNight();

    const result = await runReporter(NIGHT, deps());

    expect(result).toMatchObject({ outcome: "posted", issue: { number: 2 } });
    expect(api.writes().map((request) => request.route)).toEqual(["POST /repos/{repo}/issues/{number}/comments"]);
    expect(api.issues.map((issue) => issue.comments.length)).toEqual([0, 1]);
  });

  it("opens a new issue when the old one was closed", async () => {
    api.seed({ title: "Morning report", body: MORNING_REPORT_MARKER, labels: ["night-shift"], state: "closed" });
    busyNight();

    expect(await runReporter(NIGHT, deps())).toMatchObject({ outcome: "posted", issue: { number: 2 } });
  });

  it("posts nothing the second time: the comment of the date is found by its marker, even with the local state gone", async () => {
    busyNight();
    let asked = 0;
    const summarize = (): Promise<string> => {
      asked += 1;
      return Promise.resolve("2 problems need a human.");
    };
    const first = await runReporter(NIGHT, deps({ summarize }));
    // What a kill right after the comment leaves: the comment is on GitHub and nothing says so here.
    rmSync(join(dataDir, "reporter"), { recursive: true, force: true });
    const before = api.writes().length;

    const again = await runReporter(NIGHT, deps({ summarize }));

    expect(again).toMatchObject({ outcome: "already-posted", summary: "kept", issue: { number: 1 }, comment: first.comment, text: first.text });
    expect(api.writes()).toHaveLength(before);
    expect(reportIssues()[0]?.comments).toEqual([first.text]);
    // The file on disk is the report: it is not written again and the model is not asked again.
    expect(asked).toBe(1);
    expect(logged("reporter.kept")).toHaveLength(1);
    expect(fileReporterStore(dataDir).load()?.last).toMatchObject({ date: "2026-12-20", outcome: "already-posted" });
  });

  it("posts the file as it is when a crash came after the file and before the comment", async () => {
    busyNight();
    api.before = (request) => (request.method === "GET" ? { status: 502 } : undefined);
    const first = await runReporter(NIGHT, deps({ summarize: () => Promise.resolve("2 problems need a human.") }));
    expect(first.outcome).toBe("not-posted");
    api.before = undefined;
    // More happens before the next try. The report of the date does not change any more.
    tick("00:30");

    const again = await runReporter(NIGHT, deps({ summarize: () => Promise.resolve("Nothing needs a human.") }));

    expect(again).toMatchObject({ outcome: "posted", summary: "kept", text: first.text });
    expect(reportIssues()[0]?.comments).toEqual([first.text]);
    expect(first.text).toContain("2 problems need a human.");
  });

  it("uses the issue it created itself when the list does not show it yet", async () => {
    busyNight();
    const store = fileReporterStore(dataDir);
    scheduleReport(store, new Date(NIGHT.to), IST);
    // The issue is created, the comment fails, and afterwards the list is as stale as before the create.
    api.before = (request) => (request.route === "GET /repos/{repo}/issues/{number}/comments" ? { status: 502 } : undefined);
    expect((await runReporter(pendingReport(store) ?? NIGHT, deps())).outcome).toBe("not-posted");
    expect(store.load()?.pending).toMatchObject({ date: "2026-12-20", issue: { number: 1, url: issueUrl(1) } });
    api.before = (request) => (request.route === "GET /repos/{repo}/issues" ? { status: 200, body: [] } : undefined);

    const again = await runReporter(pendingReport(store) ?? NIGHT, deps());

    expect(again).toMatchObject({ outcome: "posted", issue: { number: 1 } });
    expect(reportIssues()).toHaveLength(1);
    expect(store.load()).toMatchObject({ last: { date: "2026-12-20", outcome: "posted" } });
    expect(store.load()?.pending).toBeUndefined();
  });

  it("does not reject when GitHub fails: the report is written, stays due, and says why it was not posted", async () => {
    busyNight();
    const store = fileReporterStore(dataDir);
    const request = scheduleReport(store, new Date(NIGHT.to), IST);
    api.before = () => ({ status: 502 });

    const result = await runReporter(request ?? NIGHT, deps());

    expect(result).toMatchObject({ outcome: "not-posted", error: "HTTP 502" });
    expect(existsSync(result.file ?? "")).toBe(true);
    expect(logged("reporter.post_failed")).toMatchObject([{ level: "warn", date: "2026-12-20", error: "HTTP 502", route: "listIssues" }]);
    expect(pendingReport(store)).toEqual(request);
    expect(store.load()?.last).toBeUndefined();
  });

  it("in a dry run writes the file, logs the full text and sends nothing", async () => {
    busyNight();

    const result = await runReporter(NIGHT, deps({ github: undefined }));

    expect(result).toMatchObject({ outcome: "dry-run", file: join(dataDir, "reports", "2026-12-20.md") });
    expect(readFileSync(result.file ?? "", "utf8")).toBe(result.text);
    expect(logged("reporter.dry_run")).toMatchObject([{ date: "2026-12-20", would: "comment on the Morning report issue", repo: REPO, body: result.text }]);
    expect(api.requests).toEqual([]);
    expect(fileReporterStore(dataDir).load()?.last).toMatchObject({ date: "2026-12-20", outcome: "dry-run" });
  });

  it("as a preview renders and logs the report and leaves no trace: no file, no state, no request", async () => {
    busyNight();

    const result = await runReporter(NIGHT, deps(), { preview: true });

    expect(result.outcome).toBe("preview");
    expect(result.file).toBeUndefined();
    expect(result.text).toContain("## Do these first");
    expect(existsSync(join(dataDir, "reports"))).toBe(false);
    expect(existsSync(join(dataDir, "reporter"))).toBe(false);
    expect(api.requests).toEqual([]);
    expect(logged("reporter.dry_run")).toMatchObject([{ body: result.text }]);
  });

  it("lets an error that is not GitHub's through", async () => {
    busyNight();
    const github = { ...deps().github, listIssues: () => Promise.reject(new TypeError("a bug")) } as ReporterDeps["github"];

    await expect(runReporter(NIGHT, deps({ github }))).rejects.toThrow("a bug");
  });
});

describe("which report is due", () => {
  const now = new Date(NIGHT.to);

  it("covers the last 12 hours when there is no earlier report, and is kept as pending", () => {
    const store = fileReporterStore(dataDir);

    const request = scheduleReport(store, now, IST);

    expect(DEFAULT_WINDOW_HOURS).toBe(12);
    expect(request).toEqual({ date: "2026-12-20", from: ist("19:00"), to: ist("07:00") });
    expect(pendingReport(store)).toEqual(request);
    expect(JSON.parse(readFileSync(store.file, "utf8"))).toEqual({ version: 1, pending: request });
    expect(reportNow(now, IST)).toEqual(request);
  });

  it("starts where the last finished report ended", async () => {
    const store = fileReporterStore(dataDir);
    await runReporter(NIGHT, deps({ github: undefined }));
    const nextMorning = new Date(now.getTime() + 24 * HOUR_MS + 2 * MINUTE_MS);

    expect(scheduleReport(store, nextMorning, IST)).toEqual({ date: "2026-12-21", from: NIGHT.to, to: nextMorning.toISOString() });
  });

  it("goes back no further than the 7 days of history that are kept", async () => {
    const store = fileReporterStore(dataDir);
    await runReporter(NIGHT, deps({ github: undefined }));
    const later = new Date(now.getTime() + 10 * 24 * HOUR_MS);

    expect(scheduleReport(store, later, IST)?.from).toBe(new Date(later.getTime() - 7 * 24 * HOUR_MS).toISOString());
  });

  it("is not due again for a date whose report is finished", async () => {
    const store = fileReporterStore(dataDir);
    scheduleReport(store, now, IST);
    await runReporter(NIGHT, deps({ github: undefined }));

    expect(pendingReport(store)).toBeUndefined();
    expect(scheduleReport(store, new Date(now.getTime() + HOUR_MS), IST)).toBeUndefined();
    expect(pendingReport(store)).toBeUndefined();
  });

  it("keeps the window of a report that is already pending for the date", () => {
    const store = fileReporterStore(dataDir);
    const first = scheduleReport(store, now, IST);

    expect(scheduleReport(store, new Date(now.getTime() + 30 * MINUTE_MS), IST)).toEqual(first);
  });

  it("takes a state file it cannot use for no state, and says so", () => {
    const store = fileReporterStore(dataDir, log);
    mkdirSync(join(dataDir, "reporter"), { recursive: true });
    writeFileSync(store.file, "{ not json");
    expect(store.load()).toBeUndefined();
    writeFileSync(store.file, JSON.stringify({ version: 7 }));
    expect(store.load()).toBeUndefined();
    rmSync(store.file);
    mkdirSync(store.file);
    expect(store.load()).toBeUndefined();

    expect(logged("reporter.state_unreadable")).toHaveLength(3);
    rmSync(store.file, { recursive: true });
    expect(store.load()).toBeUndefined();
    expect(logged("reporter.state_unreadable")).toHaveLength(3);
  });
});

describe("the Deploys section", () => {
  const DEPLOY_REPO = "nst-sdc/Open-Source-Tracker-NST";
  const tracked = (parts: Partial<TrackedDeploy> & Pick<TrackedDeploy, "runId" | "outcome">): TrackedDeploy => ({ runAt: ist("23:00"), sha: "4f9c2d1", ...parts });

  function deployNight(): void {
    tick("22:30");
    fileDeployStore(dataDir).save("tracker", {
      repo: DEPLOY_REPO,
      workflow: "Build, push and roll out",
      deploys: [
        tracked({ runId: 188, outcome: "clean", prNumber: 188, prTitle: "Fix the leaderboard", tag: "b7e3a90", rolloutAt: ist("23:10"), rolledOutAt: ist("23:14") }),
        tracked({ runId: 189, outcome: "flagged", prNumber: 189, prTitle: "Add the programs page", tag: "4f9c2d1", rolloutAt: ist("02:00"), rolledOutAt: ist("02:06"), flagged: true }),
        tracked({ runId: 150, outcome: "clean", prNumber: 150, tag: "old", rolloutAt: ist("20:00") }),
      ],
    });
    clerkState({
      dddddddddddddddd: { number: 7, url: issueUrl(7), title: "Deploy regressed: deploy/nst-sdc/Open-Source-Tracker-NST/189 (deploys)", severity: "critical", since: ist("02:30") },
    });
  }

  it("lists the deploys of the night with the time to roll out, and the regressed one under Needs a human", () => {
    deployNight();
    const text = renderReport(facts(), "A summary.");

    expect(text).toContain("Deploys overnight (2):");
    expect(text).toContain("- `PR #188` Fix the leaderboard, tag `b7e3a90`, rolled out by commit at 23:10 IST: took 4 min to roll out, no problems in the 45 minutes after");
    expect(text).toContain("`PR #189` Add the programs page, tag `4f9c2d1`, rolled out by commit at 02:00 IST: took 6 min to roll out; it had problems, see the issues");
    expect(text).not.toContain("PR #150");
    const needs = text.slice(text.indexOf("## Do these first"), text.indexOf("## The night at a glance"));
    expect(needs).toContain("**Deploy regressed: deploy/nst-sdc/Open-Source-Tracker-NST/189**");
  });

  it("names the pull request as a plain #n, which GitHub links, only when the report goes to the deploy's own repo", () => {
    deployNight();
    const own = renderReport({ ...facts(), issuesRepo: DEPLOY_REPO }, "A summary.");

    expect(own).toContain("- PR #188 Fix the leaderboard");
    expect(own).not.toContain("`PR #188`");
  });

  describe("slow requests", () => {
    /** One sample a minute for each hour of the night, the 01:00 hour slow for the home page. */
    function journeyNight(): void {
      mkdirSync(join(dataDir, "pulse"), { recursive: true });
      const lines: string[] = [];
      for (let minute = 0; minute < 9 * 60; minute += 1) {
        const ts = new Date(Date.parse(NIGHT.from) + minute * MINUTE_MS + 1000).toISOString();
        const slowHour = minute >= 3 * 60 && minute < 4 * 60;
        const ms = slowHour ? 4500 : 200;
        lines.push(JSON.stringify({ journey: "tracker-home", ts, status: 200, ms, ttfbMs: 100 }));
      }
      // IST 22:00 is 16:30 UTC: the night is on two UTC days.
      const byDay = new Map<string, string[]>();
      for (const line of lines) {
        const day = (JSON.parse(line) as { ts: string }).ts.slice(0, 10);
        byDay.set(day, [...(byDay.get(day) ?? []), line]);
      }
      for (const [day, list] of byDay) {
        writeFileSync(join(dataDir, "pulse", `${day}.jsonl`), `${list.join("\n")}\n`);
      }
    }

    it("has a table with p50, p95, max and the samples over the limit for each timed journey, and the slowest hour", () => {
      tick("22:30");
      journeyNight();
      const text = renderReport(facts(), "A summary.");

      expect(text).toContain("<summary>Slow request table</summary>");
      expect(text).toContain("| Journey | p50 | p95 | Max | Samples over the limit |");
      expect(text).toContain("| Tracker home page | 200 ms | 4500 ms | 4500 ms | 60 of 540 (over 3000 ms) |");
      expect(text).not.toContain("tracker-leaderboard-api");
      expect(text).toContain("Slowest hour of the night: 01:00 to 02:00 IST, Tracker home page at p95 4500 ms (60 samples).");
      expect(text).toContain("Tracker ⚠️ slow 1h");
      expect(text).toContain("| Tracker home page | p50 200 ms, p95 4500 ms (540 samples) |");
      expect(text.indexOf("<summary>Slow request table</summary>")).toBeGreaterThan(text.indexOf("## Compared with last night"));
    });

    it("has no Slow requests section on a night without journey samples", () => {
      tick("22:30");

      expect(renderReport(facts(), "A summary.")).not.toContain("Slow request table");
    });
  });

  it("has no Deploys section on a night without deploys", () => {
    tick("22:30");

    expect(renderReport(facts(), "A summary.")).not.toContain("Deploys overnight");
  });
});

describe("whole nights", () => {
  const MEMORY_SUBJECT = "site/memory.airis.org.in/health";
  const node = { fingerprint: "aaaaaaaaaaaaaaaa", scope: "pune", kind: "node-not-ready", severity: "critical", subject: "node/pune-w-2", why: "The node lost its network", root: "aaaaaaaaaaaaaaaa" };
  const memory = { fingerprint: "bbbbbbbbbbbbbbbb", scope: "sites", kind: "site-down", severity: "critical", subject: MEMORY_SUBJECT };
  const tracker = { fingerprint: "cccccccccccccccc", scope: "sites", kind: "site-error", severity: "critical", subject: "site/os.nstsdc.org", why: "Pune's node is down", root: "aaaaaaaaaaaaaaaa" };
  const stale = { fingerprint: "dddddddddddddddd", scope: "tracker", kind: "tracker-stale", severity: "warning", subject: "tracker/os.nstsdc.org/all" };

  function slowTrackerHome(): void {
    mkdirSync(join(dataDir, "pulse"), { recursive: true });
    const lines = Array.from({ length: 6 * 12 }, (_, index) => {
      const ts = new Date(Date.parse(ist("23:00")) + index * 5 * MINUTE_MS).toISOString();
      return JSON.stringify({ journey: "tracker-home", ts, status: 200, ms: index >= 12 && index < 48 ? 5200 : 300, ttfbMs: 100 });
    });
    const byDay = new Map<string, string[]>();
    for (const line of lines) {
      const day = (JSON.parse(line) as { ts: string }).ts.slice(0, 10);
      byDay.set(day, [...(byDay.get(day) ?? []), line]);
    }
    for (const [day, list] of byDay) {
      writeFileSync(join(dataDir, "pulse", `${day}.jsonl`), `${list.join("\n")}\n`);
    }
  }

  function eventfulNight(): void {
    const history = fileHistory({ dataDir });
    // The memory site was down before the window began; everything else was first seen by the first tick of it.
    tick("17:00", { findings: [memory] });
    for (const [index, clockTime] of ["22:30", "00:00", "02:00", "04:00", "06:30"].entries()) {
      tick(clockTime, { findings: [node, memory, tracker, stale] });
      history.saveSites(new Date(ist(clockTime)), [probe(clockTime, OS, 400 + index * 100), probe(clockTime, CLUSTER, 200), probe(clockTime, MEMORY, null, false)]);
      history.saveTracker(new Date(ist(clockTime)), [{ period: "all", timestamp: ist(clockTime), cachedAt: index < 3 ? ist("21:00") : ist("03:30"), count: 3024 }]);
    }
    slowTrackerHome();
    clerkState({
      aaaaaaaaaaaaaaaa: { number: 11, url: issueUrl(11), title: "Node not Ready: node/pune-w-2 (pune)", severity: "critical", since: ist("22:30"), root: "aaaaaaaaaaaaaaaa" },
      bbbbbbbbbbbbbbbb: { number: 12, url: issueUrl(12), title: "Site down: site/memory.airis.org.in/health (sites)", severity: "critical", since: ist("17:00") },
      cccccccccccccccc: { number: 13, url: issueUrl(13), title: "Site error: site/os.nstsdc.org (sites)", severity: "critical", since: ist("23:00"), root: "aaaaaaaaaaaaaaaa" },
      dddddddddddddddd: { number: 14, url: issueUrl(14), title: "Tracker data stale: tracker/os.nstsdc.org/all (tracker)", severity: "warning", since: ist("23:00") },
    });
    log.info("clerk.issue_created", { tickId: tickId(ist("00:00")), fingerprint: "eeeeeeeeeeeeeeee", number: 15, url: issueUrl(15), severity: "warning", title: "Site error: site/cluster.nstsdc.org (sites)" });
    log.info("clerk.issue_closed", { tickId: tickId(ist("02:00")), fingerprint: "eeeeeeeeeeeeeeee", number: 15, url: issueUrl(15), reason: "absent" });
  }

  it("renders an eventful night", () => {
    eventfulNight();
    const night = facts();

    expect(renderReport(night, plainSummary(night))).toMatchInlineSnapshot(`
      "# Night Shift morning report: Sun 20 Dec 2026

      Tracker ⚠️ slow 3h, 2 open problems · Pune cluster ❌ critical all night · Rishihood cluster ✅ · Team Memory ❌ down all night · Student runs ✅ · Tracker repo & deploys ✅

      Covers 19 Dec, 22:00 to 20 Dec, 07:00 IST.

      ## Headline

      4 problems need a person this morning (3 critical and 1 warning): Site down: Team Memory and 3 more. 1 problem came and went on its own overnight. All 5 ticks ran to the end, and the lowest site uptime was 0% (Team Memory).

      ## Do these first

      1. **Site down: Team Memory** (critical) · open since 19 Dec, 17:00 IST · [#12](https://github.com/saiudayagiri/nst-night-shift/issues/12)
         - What it means: The site does not answer (connection refused, DNS failure or timeout).
         - Start with: \`curl -sS -o /dev/null -w '%{http_code} in %{time_total} s\\n' https://memory.airis.org.in\`
      2. **Node not Ready: node pune-w-2** (critical, new tonight) · open since 19 Dec, 22:30 IST · explains 1 other problem · [#11](https://github.com/saiudayagiri/nst-night-shift/issues/11)
         - What it means: A node is not Ready. Its pods may be stopped and nothing new is scheduled on it.
         - Why: The node lost its network
         - Start with: \`sudo kubectl get nodes -o wide\`
      3. **Tracker data stale: tracker data (all)** (warning, new tonight) · open since 19 Dec, 22:30 IST · [#14](https://github.com/saiudayagiri/nst-night-shift/issues/14)
         - What it means: The tracker has not rebuilt the leaderboard cache of one period for too long, so that leaderboard shows old data.
         - Start with: \`curl -sS https://os.nstsdc.org/api/refresh?period=all\`

      Also open, explained by these or less urgent (1): Site error: Tracker ([#13](https://github.com/saiudayagiri/nst-night-shift/issues/13))

      ## The night at a glance

      \`\`\`mermaid
      gantt
          title Incidents, IST
          dateFormat YYYY-MM-DD HH:mm
          axisFormat %H:%M
          section Tracker
          Site error Tracker :crit, 2026-12-19 22:30, 2026-12-20 07:00
          Tracker data stale tracker data (all) :active, 2026-12-19 22:30, 2026-12-20 07:00
          section Pune cluster
          Node not Ready node pune-w-2 :crit, 2026-12-19 22:30, 2026-12-20 07:00
          Site error Pune dashboard :done, 2026-12-20 00:00, 2026-12-20 02:00
          section Team Memory
          Site down Team Memory :crit, 2026-12-19 22:00, 2026-12-20 07:00
      \`\`\`
      Red: critical and still open. Blue: warning and still open. Grey: fixed itself.

      ## Systems

      ### Tracker ⚠️

      | What | Overnight |
      |---|---|
      | Uptime, Tracker | 100% (5/5 probes, p95 800 ms) |
      | Tracker home page | p50 300 ms, p95 5200 ms (72 samples) |
      | Cache age, all | 3 h (rebuilt 20 Dec, 03:30 IST) |
      | Refresh runs | 1 cache rebuild seen |

      ### Pune cluster ❌

      | What | Overnight |
      |---|---|
      | Uptime, Pune dashboard | 100% (5/5 probes, p95 200 ms) |
      | Cluster reads | 5/5 ticks read OK |

      ### Rishihood cluster ✅

      | What | Overnight |
      |---|---|
      | Cluster reads | 5/5 ticks read OK |

      ### Team Memory ❌

      | What | Overnight |
      |---|---|
      | Uptime, Team Memory | 0% (0/5 probes) |

      ## Compared with last night

      No earlier report to compare with.

      <details>
      <summary>Fixed itself overnight</summary>

      - [#15](https://github.com/saiudayagiri/nst-night-shift/issues/15) Site error: Pune dashboard (opened 00:00, closed 02:00 IST)

      </details>

      <details>
      <summary>Slow request table</summary>

      | Journey | p50 | p95 | Max | Samples over the limit |
      |---|---|---|---|---|
      | Tracker home page | 300 ms | 5200 ms | 5200 ms | 36 of 72 (over 3000 ms) |

      Slowest hour of the night: 00:00 to 01:00 IST, Tracker home page at p95 5200 ms (12 samples).

      </details>

      <details>
      <summary>How the night ran</summary>

      - Ticks done: 5 of 5
      - Resumes after a crash: 0
      - Verifier drops: 0
      - Model triage, ticks: applied 0, partial 0, unavailable 0

      Night Shift ran 5 ticks unattended from 22:30 to 06:30 IST.

      </details>

      <!-- night-shift:report 2026-12-20 -->
      "
    `);
  });

  it("renders a quiet night: every system fine, nothing to do, nothing drawn", () => {
    const history = fileHistory({ dataDir });
    for (const clockTime of ["22:30", "01:00", "04:00", "06:30"]) {
      tick(clockTime);
      history.saveSites(new Date(ist(clockTime)), [probe(clockTime, OS, 300), probe(clockTime, CLUSTER, 200), probe(clockTime, MEMORY, 100)]);
    }
    const night = facts();
    const text = renderReport(night, plainSummary(night));

    expect(night.systems.map((system) => system.status)).toEqual(["ok", "ok", "ok", "ok", "ok", "ok"]);
    expect(text).toMatchInlineSnapshot(`
      "# Night Shift morning report: Sun 20 Dec 2026

      Tracker ✅ · Pune cluster ✅ · Rishihood cluster ✅ · Team Memory ✅ · Student runs ✅ · Tracker repo & deploys ✅

      Covers 19 Dec, 22:00 to 20 Dec, 07:00 IST.

      ## Headline

      Nothing needs a human this morning. All 4 ticks ran to the end, and every site answered every probe.

      ## Do these first

      Nothing needs you this morning.

      ## The night at a glance

      No incident, open or closed, in this window.

      ## Systems

      ### Tracker ✅

      | What | Overnight |
      |---|---|
      | Uptime, Tracker | 100% (4/4 probes, p95 300 ms) |

      ### Pune cluster ✅

      | What | Overnight |
      |---|---|
      | Uptime, Pune dashboard | 100% (4/4 probes, p95 200 ms) |
      | Cluster reads | 4/4 ticks read OK |

      ### Rishihood cluster ✅

      | What | Overnight |
      |---|---|
      | Cluster reads | 4/4 ticks read OK |

      ### Team Memory ✅

      | What | Overnight |
      |---|---|
      | Uptime, Team Memory | 100% (4/4 probes, p95 100 ms) |

      ## Compared with last night

      No earlier report to compare with.

      <details>
      <summary>Fixed itself overnight</summary>

      Nothing was opened and closed again in this window.

      </details>

      <details>
      <summary>How the night ran</summary>

      - Ticks done: 4 of 4
      - Resumes after a crash: 0
      - Verifier drops: 0
      - Model triage, ticks: applied 0, partial 0, unavailable 0

      Night Shift ran 4 ticks unattended from 22:30 to 06:30 IST.

      </details>

      <!-- night-shift:report 2026-12-20 -->
      "
    `);
  });

  it("renders the same night without a model: the headline is written by code", async () => {
    eventfulNight();

    const result = await runReporter(NIGHT, deps());

    expect(result.summary).toBe("plain");
    expect(result.text).toContain(`## Headline\n\n${plainSummary(facts())}\n`);
    expect(result.text).toContain("Tracker ⚠️ slow 3h");
    expect(result.text).toContain("Team Memory ❌ down all night");
    expect(result.text).toContain("Pune cluster ❌ critical all night");
  });

  it("says there is nothing to compare with on the first night, and saves a summary for the next", async () => {
    eventfulNight();

    const result = await runReporter(NIGHT, deps());
    const saved = JSON.parse(readFileSync(join(dataDir, "reports", "2026-12-20.json"), "utf8")) as { date: string; open: { key: string }[]; systems: Record<string, string> };

    expect(result.text).toContain("## Compared with last night\n\nNo earlier report to compare with.\n");
    expect(saved.date).toBe("2026-12-20");
    expect(saved.open.map((entry) => entry.key)).toEqual(["bbbbbbbbbbbbbbbb", "aaaaaaaaaaaaaaaa", "cccccccccccccccc", "dddddddddddddddd"]);
    expect(saved.systems).toMatchObject({ Tracker: "warn", "Team Memory": "down" });
    expect(JSON.stringify(saved)).not.toContain("detail");
  });

  it("compares with the previous day's saved summary: new, fixed, worse and still open", () => {
    eventfulNight();
    mkdirSync(join(dataDir, "reports"), { recursive: true });
    writeFileSync(
      join(dataDir, "reports", "2026-12-19.json"),
      JSON.stringify({
        version: 1,
        date: "2026-12-19",
        open: [
          { key: "aaaaaaaaaaaaaaaa", what: "Node not Ready: node pune-w-2", severity: "warning", issue: 11, url: issueUrl(11) },
          { key: "bbbbbbbbbbbbbbbb", what: "Site down: Team Memory", severity: "critical", issue: 12, url: issueUrl(12) },
          { key: "gone", what: "CI failing: ci/x/main", severity: "warning", issue: 9, url: issueUrl(9) },
        ],
        systems: {},
      }),
    );
    // Written by a report of the same date or a later one: not the one to compare with.
    writeFileSync(join(dataDir, "reports", "2026-12-20.json"), "{ not json");
    writeFileSync(join(dataDir, "reports", "2026-12-18.json"), "{ not json");

    const night = facts();
    const text = renderReport(night, "Summary.");

    expect(night.comparison).toMatchObject({ since: "2026-12-19" });
    expect(text).toContain(
      [
        "## Compared with last night",
        "",
        "Against the report of Sat 19 Dec 2026.",
        "",
        `- New (2): Site error: Tracker (${link(13)}); Tracker data stale: tracker data (all) (${link(14)})`,
        `- Fixed (1): CI failing: ci/x/main (${link(9)})`,
        `- Worse (1): Node not Ready: node pune-w-2 (${link(11)})`,
        `- Still open (1): Site down: Team Memory (${link(12)})`,
      ].join("\n"),
    );
  });

  it("uses a readable form of the subject where the config has no label", () => {
    const bare = parseConfig({ clusters: [{ name: "pune", kubeconfig: "/secrets/pune.kubeconfig" }], urls: [OS], repo: "nst-sdc/Open-Source-Tracker-NST", journeys: [{ name: "tracker-home", url: `${OS}/` }] });
    tick("22:30");
    clerkState({
      a: { number: 5, url: issueUrl(5), title: "Slow request: journey/tracker-home (sites)", severity: "warning", since: ist("23:00") },
      b: { number: 6, url: issueUrl(6), title: "Site error: site/os.nstsdc.org (sites)", severity: "warning", since: ist("23:00") },
    });

    const night = gatherFacts(NIGHT, { config: bare, dataDir, log });

    expect(night.needsHuman.map((problem) => problem.what).toSorted()).toEqual(["Site error: os.nstsdc.org", "Slow request: Tracker home"]);
  });
});

function link(number: number): string {
  return `[#${String(number)}](${issueUrl(number)})`;
}

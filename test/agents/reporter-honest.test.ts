import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileClerkStore, renderIssue, type ClerkState } from "../../src/agents/clerk.ts";
import { diagnose } from "../../src/agents/diagnostician.ts";
import { checkSummary, gatherFacts, plainSummary, renderReport, type NightFacts, type ReportRequest } from "../../src/agents/reporter.ts";
import { parseConfig } from "../../src/config.ts";
import { makeFinding } from "../../src/findings.ts";
import { createRunLog, type RunLog } from "../../src/log.ts";

const REPO = "saiudayagiri/nst-night-shift";
const MINUTE_MS = 60_000;
const NIGHT: ReportRequest = { date: "2026-12-22", from: "2026-12-21T16:30:00.000Z", to: "2026-12-22T01:30:00.000Z" };

const config = parseConfig({
  clusters: [
    { name: "pune", kubeconfig: "/secrets/pune.kubeconfig" },
    { name: "rishihood", kubeconfig: "/secrets/rishihood.kubeconfig" },
  ],
  access: { pune: "ssh nst-cluster", rishihood: "ssh nst-rn1" },
  urls: [
    { url: "https://os.nstsdc.org", cluster: "pune", label: "Tracker" },
    { url: "https://memory.airis.org.in", cluster: "rishihood", label: "Team Memory" },
    { url: "https://wiki.airis.org.in", cluster: "rishihood", namespace: "wiki", label: "Wiki" },
  ],
  repo: "nst-sdc/Open-Source-Tracker-NST",
  issuesRepo: REPO,
});

let dataDir: string;
let clock: number;
let log: RunLog;

/** Minutes after the start of the window (negative: before it). */
function at(minutes: number): string {
  return new Date(Date.parse(NIGHT.from) + minutes * MINUTE_MS).toISOString();
}

interface Seen {
  fingerprint: string;
  scope: string;
  kind: string;
  severity: string;
  subject: string;
  why?: string;
}

function tick(minutes: number, findings: Seen[] = [], extra: Record<string, unknown> = {}): void {
  const now = at(minutes);
  const id = `tick-${now.slice(0, 19).replaceAll(":", "-")}Z`;
  clock = Date.parse(now);
  log.info("tick.starting", { tickId: id, now });
  log.info("tick.opened", { tickId: id, now, triage: "on" });
  log.info("tick.finished", { tickId: id, now, findings, dropped: 0, uncheckedScopes: [], triage: { status: "applied" }, clerk: { mode: "live", ok: true, writes: 0, errors: 0 }, ...extra });
}

function state(issues: ClerkState["issues"]): void {
  fileClerkStore(dataDir).save({ version: 1, tick: { id: "tick-x", writes: 0 }, issues, absent: {}, applied: {} });
}

function facts(): NightFacts {
  return gatherFacts(NIGHT, { config, dataDir, log });
}

const url = (number: number): string => `https://github.com/${REPO}/issues/${String(number)}`;
const fp = (letter: string): string => letter.repeat(16);

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-honest-"));
  clock = Date.parse(NIGHT.to);
  log = createRunLog({ dataDir, now: () => new Date(clock) });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

/** Three critical problems, as the report of 22 Dec had. */
function threeCritical(): void {
  const found: Seen[] = [
    { fingerprint: fp("a"), scope: "pune", kind: "node-not-ready", severity: "critical", subject: "node/pune-w-2" },
    { fingerprint: fp("b"), scope: "sites", kind: "no-backend", severity: "critical", subject: "site/memory.airis.org.in" },
    { fingerprint: fp("c"), scope: "pune", kind: "pod-restarts", severity: "critical", subject: "deployment/overleaf/overleaf" },
  ];
  tick(10, found);
  tick(40, found);
  state({
    [fp("a")]: { number: 1, url: url(1), title: "Node not Ready: node/pune-w-2 (pune)", severity: "critical" },
    [fp("b")]: { number: 2, url: url(2), title: "No backend: site/memory.airis.org.in (sites)", severity: "critical" },
    [fp("c")]: { number: 3, url: url(3), title: "Pod restarts: deployment/overleaf/overleaf (pune)", severity: "critical" },
  });
}

describe("the headline may not contradict the facts", () => {
  it("rejects 'nothing needs a person' while a critical problem is open, and writes the sentence by code", () => {
    threeCritical();
    const night = facts();

    for (const wrong of ["Nothing needs a person this morning.", "Nothing needs attention.", "Everything looks fine.", "All is well after a quiet night.", "All systems normal."]) {
      expect(checkSummary(wrong, night)).toMatchObject({ ok: false });
    }
    expect(checkSummary("Three critical problems are open, the node first.", night)).toMatchObject({ ok: true });
    const plain = plainSummary(night);
    expect(plain).toMatch(/^3 problems need a person this morning \(3 critical\): /);
    expect(plain).toContain(night.actions[0]?.problem.what ?? "missing");
  });

  it("lets 'nothing needs a person' stand when nothing is open", () => {
    tick(10);
    expect(checkSummary("Nothing needs a person this morning.", facts())).toMatchObject({ ok: true });
  });

  it("rejects 'smoothly' and 'no hiccups' when the run had failed or resumed ticks, triage timeouts or write failures", () => {
    tick(10);
    expect(checkSummary("The night ran smoothly.", facts())).toMatchObject({ ok: true });

    const failed = `tick-${at(60).slice(0, 19).replaceAll(":", "-")}Z`;
    log.info("tick.starting", { tickId: failed, now: at(60) });
    log.error("tick.failed", { tickId: failed, now: at(60), status: "failed", error: "boom" });
    const withFailure = facts();
    expect(checkSummary("The night ran smoothly.", withFailure)).toMatchObject({ ok: false });
    expect(checkSummary("No hiccups overnight.", withFailure)).toMatchObject({ ok: false });
    expect(plainSummary(withFailure)).toContain("The run itself had trouble: 1 tick failed.");
  });

  it.each([
    ["a triage timeout", { triage: { status: "unavailable" } }],
    ["a write failure", { clerk: { mode: "live", ok: false, writes: 0, errors: 1 } }],
  ])("rejects 'smoothly' after %s", (_name, extra) => {
    tick(10, [], extra);
    expect(checkSummary("Everything ran smoothly.", facts())).toMatchObject({ ok: false });
  });

  it("rejects 'smoothly' after a resume", () => {
    tick(10);
    log.info("tick.resuming", { tickId: `tick-${at(10).slice(0, 19).replaceAll(":", "-")}Z`, now: at(10) });
    expect(checkSummary("It went smoothly.", facts())).toMatchObject({ ok: false });
  });
});

describe("commands use the finding's own namespace and cluster shell", () => {
  it("gives the overleaf item overleaf's namespace and the Pune shell, and the Team Memory item only curl", () => {
    threeCritical();
    const night = facts();
    const overleaf = night.actions.find((action) => action.problem.subject === "deployment/overleaf/overleaf");
    const memory = night.actions.find((action) => action.problem.subject === "site/memory.airis.org.in");

    expect(overleaf?.command).toBe("sudo kubectl -n overleaf get pods");
    expect(overleaf?.access).toBe("ssh nst-cluster");
    expect(memory?.command).toMatch(/^curl .*https:\/\/memory\.airis\.org\.in$/);
    expect(memory?.access).toBeUndefined();
    const text = renderReport(night, "x");
    expect(text).not.toContain("opensource-tracker");
    expect(text).toContain("`sudo kubectl -n overleaf get pods` (shell: ssh nst-cluster)");
  });

  it("uses the rishihood shell for a rishihood workload, and a site's namespace and cluster from the config", () => {
    const found: Seen[] = [
      { fingerprint: fp("d"), scope: "rishihood", kind: "pod-restarts", severity: "critical", subject: "deployment/apps/web" },
      { fingerprint: fp("e"), scope: "sites", kind: "no-backend", severity: "critical", subject: "site/wiki.airis.org.in" },
    ];
    tick(10, found);
    state({
      [fp("d")]: { number: 4, url: url(4), title: "Pod restarts: deployment/apps/web (rishihood)", severity: "critical" },
      [fp("e")]: { number: 5, url: url(5), title: "No backend: site/wiki.airis.org.in (sites)", severity: "critical" },
    });
    const night = facts();

    expect(night.actions.find((action) => action.problem.scope === "rishihood")).toMatchObject({ command: "sudo kubectl -n apps get pods", access: "ssh nst-rn1" });
    expect(night.actions.find((action) => action.problem.scope === "sites")).toMatchObject({ command: "sudo kubectl -n wiki get ingress,svc,endpoints", access: "ssh nst-rn1" });
  });

  it("keeps the tracker's own namespace for a tracker problem", () => {
    tick(10, [{ fingerprint: fp("f"), scope: "sites", kind: "site-error", severity: "critical", subject: "site/os.nstsdc.org" }]);
    state({ [fp("f")]: { number: 6, url: url(6), title: "Site error: site/os.nstsdc.org (sites)", severity: "critical" } });
    expect(facts().actions[0]?.command).toContain("curl");
  });

  it("puts the finding's namespace in an issue's steps, and no guessed one for a site that is not placed", () => {
    const own = makeFinding({ cluster: "pune", kind: "pod-restarts", severity: "warning", subject: "deployment/overleaf/overleaf", detail: "9 restarts", firstSeen: at(0) });
    const steps = renderIssue(own, { since: own.firstSeen }).body;
    expect(steps).toContain("kubectl -n overleaf get pods");
    expect(steps).not.toContain("opensource-tracker");

    const site = makeFinding({ cluster: "sites", kind: "no-backend", severity: "critical", subject: "site/memory.airis.org.in", detail: "no ready endpoints", firstSeen: at(0) });
    const siteBody = renderIssue(site, { since: site.firstSeen }).body;
    expect(siteBody).not.toContain("opensource-tracker");
    expect(siteBody).not.toContain("sudo kubectl");
  });
});

describe("the Why line says something", () => {
  it("says what the check saw when no other finding explains it, and never 'No other finding'", () => {
    const finding = makeFinding({ cluster: "sites", kind: "no-backend", severity: "critical", subject: "site/memory.airis.org.in", detail: "the ingress has no ready endpoints\nsecond line", firstSeen: at(0) });
    const [out] = diagnose([finding]);

    expect(out?.rootCause).toBe(finding.fingerprint);
    expect(out?.why).toBe("No cause known beyond what the check saw: the ingress has no ready endpoints");
    expect(out?.why).not.toContain("No other finding");
    expect(renderIssue(out ?? finding, { since: finding.firstSeen }).body).toContain("**Why:** No cause known beyond what the check saw: the ingress has no ready endpoints");
  });

  it("leaves the Why out when the check saw nothing to say", () => {
    const finding = makeFinding({ cluster: "sites", kind: "no-backend", severity: "critical", subject: "site/memory.airis.org.in", detail: "", firstSeen: at(0) });
    const [out] = diagnose([finding]);
    expect(out?.why).toBeUndefined();
    expect(renderIssue(out ?? finding, { since: finding.firstSeen }).body).not.toContain("**Why:**");
  });

  it("drops the filler that older ticks wrote, in the report and in an issue", () => {
    const filler = "Root cause: a site has no backend. No other finding of this tick explains it.";
    tick(10, [{ fingerprint: fp("b"), scope: "sites", kind: "no-backend", severity: "critical", subject: "site/memory.airis.org.in", why: filler }]);
    state({ [fp("b")]: { number: 2, url: url(2), title: "No backend: site/memory.airis.org.in (sites)", severity: "critical" } });
    const text = renderReport(facts(), "x");

    expect(text).not.toContain("Why:");
    expect(text).not.toContain("No other finding");
    const body = renderIssue({ ...makeFinding({ cluster: "sites", kind: "no-backend", severity: "critical", subject: "site/memory.airis.org.in", detail: "x", firstSeen: at(0) }), why: filler }, { since: at(0) }).body;
    expect(body).not.toContain("No other finding");
  });

  it("does not quote the evidence of a finding that may name a person", () => {
    tick(10, [{ fingerprint: fp("g"), scope: "repo", kind: "pr-unreviewed", severity: "critical", subject: "pulls/nst-sdc/Open-Source-Tracker-NST", why: "No cause known beyond what the check saw: PR 'Fix' by someone" }]);
    state({ [fp("g")]: { number: 7, url: url(7), title: "PRs waiting for a review: nst-sdc/Open-Source-Tracker-NST (repo)", severity: "critical" } });
    expect(renderReport(facts(), "x")).not.toContain("by someone");
  });
});

describe("history comes from the ticks, not from the issue's date", () => {
  it("draws a problem seen in every tick as one bar across the whole night, and does not call it new", () => {
    const always: Seen = { fingerprint: fp("a"), scope: "pune", kind: "node-not-ready", severity: "critical", subject: "node/pune-w-2" };
    const later: Seen = { fingerprint: fp("b"), scope: "pune", kind: "pod-restarts", severity: "warning", subject: "deployment/apps/web" };
    tick(-120, [always]);
    tick(-60, [always]);
    tick(40, [always]);
    tick(60, [always, later]);
    tick(120, [always, later]);
    tick(300, [always, later]);
    // A person closed and reopened both issues just before the report: GitHub's date says "this morning".
    state({
      [fp("a")]: { number: 1, url: url(1), title: "Node not Ready: node/pune-w-2 (pune)", severity: "critical", since: at(520) },
      [fp("b")]: { number: 2, url: url(2), title: "Pod restarts: deployment/apps/web (pune)", severity: "warning", since: at(520) },
    });
    const night = facts();
    const [node, web] = night.needsHuman;

    expect(node).toMatchObject({ newTonight: false, since: at(-120) });
    expect(web).toMatchObject({ newTonight: true, since: at(60), lastSeen: at(300) });
    expect(night.incidents[0]).toMatchObject({ what: "Node not Ready: node pune-w-2", start: NIGHT.from, end: NIGHT.to });
    expect(night.incidents[1]).toMatchObject({ start: at(60), end: NIGHT.to });
    const text = renderReport(night, "x");
    expect(text).toContain("(critical) · open since");
    expect(text).not.toMatch(/Node not Ready: node pune-w-2\*\* \(critical, new tonight\)/);
  });

  it("ends the bar at the last tick that saw a problem the last ticks no longer see", () => {
    const gone: Seen = { fingerprint: fp("a"), scope: "pune", kind: "pod-restarts", severity: "warning", subject: "deployment/apps/web" };
    tick(10, [gone]);
    tick(40, [gone]);
    tick(60);
    tick(90);
    state({ [fp("a")]: { number: 1, url: url(1), title: "Pod restarts: deployment/apps/web (pune)", severity: "warning" } });

    expect(facts().incidents[0]).toMatchObject({ start: at(10), end: at(40) });
  });

  it("gives no age to a problem that no stored tick saw, instead of the issue's date", () => {
    tick(10);
    state({ [fp("a")]: { number: 1, url: url(1), title: "Pod restarts: deployment/apps/web (pune)", severity: "warning", since: at(10) } });
    expect(facts().needsHuman[0]).toMatchObject({ since: null, newTonight: false });
  });
});

describe("only what this deployment checked", () => {
  it("keeps issues of another scope out of the actions, the status row and the chart, and counts them once", () => {
    threeCritical();
    state({
      ...fileClerkStore(dataDir).load()?.issues,
      [fp("z")]: { number: 9, url: url(9), title: "Pod restarts: deployment/x/y (other-cluster)", severity: "critical" },
      [fp("y")]: { number: 10, url: url(10), title: "Slow request: host/example.org (elsewhere)", severity: "warning" },
    });
    const night = facts();
    const text = renderReport(night, "x");

    expect(night.needsHuman.map((problem) => problem.issue?.number)).toEqual([1, 2, 3]);
    expect(night.actions.map((action) => action.problem.issue?.number)).not.toContain(9);
    expect(night.incidents.map((incident) => incident.what).join("\n")).not.toContain("deployment/x/y");
    expect(night.foreign).toBe(2);
    expect(text).not.toContain("issues/9");
    expect(text).not.toContain("issues/10");
    expect(text).not.toContain("other-cluster");
    expect(text).not.toContain("elsewhere");
    expect(text).toContain("Filed by another copy of Night Shift and not checked here: 2 open issues.");
    expect(plainSummary(night)).toMatch(/^3 problems/);
  });
});

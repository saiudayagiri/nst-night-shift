import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ClerkStateError,
  detailSignature,
  fileClerkStore,
  fingerprintMarker,
  handCheck,
  MAX_WRITES_PER_TICK,
  readMarkers,
  renderIssue,
  runbookSteps,
  runClerk,
  type ClerkDeps,
  type ClerkResult,
  type ClerkState,
  type ClerkStore,
  type ClerkTick,
} from "../../src/agents/clerk.ts";
import { diagnose, locatorFromConfig } from "../../src/agents/diagnostician.ts";
import { groupRoots } from "../../src/agents/grouping.ts";
import { makeFinding, type Finding, type FindingParts } from "../../src/findings.ts";
import { createRunLog } from "../../src/log.ts";
import { GITHUB_ROUTES, githubIssues, githubIssuesFromEnv } from "../../src/tools/github.ts";
import { fakeGitHub, type FakeGitHub, type FakeIssue } from "../helpers/fake-github.ts";
import { readRunLog, type LogEntry } from "../workflow/helpers.ts";

const REPO = "saiudayagiri/nst-night-shift";
const TRACKER_REPO = "nst-sdc/Open-Source-Tracker-NST";
const URLS = ["https://os.nstsdc.org", "https://cluster.nstsdc.org", "http://memory.airis.org.in/health"];
const T0 = Date.parse("2026-12-19T20:00:00.000Z");
const TICK_MS = 30 * 60_000;

let dataDir: string;
let api: FakeGitHub;
let clock: number;

/** The time of tick `n`. The checks keep no state, so every Finding of a tick carries that time as `firstSeen`. */
function at(n: number): string {
  return new Date(T0 + n * TICK_MS).toISOString();
}

function finding(n: number, parts: Partial<FindingParts> = {}): Finding {
  return makeFinding({
    cluster: "pune",
    kind: "node-not-ready",
    severity: "critical",
    subject: "node/pune-w-2",
    detail: "Ready is Unknown: Kubelet stopped posting node status",
    firstSeen: at(n),
    ...parts,
  });
}

/** A second, unrelated problem: a slow site. Its detail is all numbers that move. */
function slow(n: number, parts: Partial<FindingParts> = {}): Finding {
  return finding(n, {
    cluster: "sites",
    kind: "slow",
    severity: "warning",
    subject: "site/os.nstsdc.org",
    detail: "p95 latency 4200 ms over the last 20 probes (threshold 3000 ms); this probe took 4100 ms",
    ...parts,
  });
}

function crashLoop(n: number, parts: Partial<FindingParts> = {}): Finding {
  return finding(n, {
    kind: "pod-crashloop",
    subject: "deployment/tracker/api",
    detail: "pod api-7d9f8b6c5-x2k4q: container api: CrashLoopBackOff, 12 restarts (last exit code 1, Error)",
    ...parts,
  });
}

function tick(n: number, findings: readonly Finding[], extra: Partial<ClerkTick> = {}): ClerkTick {
  return { id: `tick-${String(n)}`, now: new Date(T0 + n * TICK_MS), findings, ...extra };
}

/** What a fresh process has: a new client, the state file and the run log. */
function deps(extra: Partial<ClerkDeps> = {}): ClerkDeps {
  return {
    github: githubIssues({
      repo: REPO,
      token: "test-token",
      fetch: api.fetch,
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
    }),
    store: fileClerkStore(dataDir),
    log: createRunLog({ dataDir, now: () => new Date(clock) }),
    urls: URLS,
    // The rules of these tests are about issues, not about waiting: the waiting has its own tests below.
    openAfterPresentTicks: 1,
    commentAfterSeverityTicks: 1,
    ...extra,
  };
}

function run(n: number, findings: readonly Finding[], extra: Partial<ClerkDeps> = {}): Promise<ClerkResult> {
  clock = T0 + n * TICK_MS;
  return runClerk(tick(n, findings), deps(extra));
}

/** The writes a piece of work made, as routes. */
async function writesOf(work: () => Promise<unknown>): Promise<string[]> {
  const before = api.writes().length;
  await work();
  return api
    .writes()
    .slice(before)
    .map((request) => request.route);
}

function events(name: string): LogEntry[] {
  return readRunLog(dataDir).filter((entry) => entry.event === name);
}

function issue(number: number): FakeIssue {
  const found = api.issues.find((candidate) => candidate.number === number);
  if (found === undefined) {
    throw new Error(`no issue #${String(number)}`);
  }
  return found;
}

function visible(body: string): string {
  return body.split("\n\n<!-- night-shift:state")[0] ?? "";
}

/** Makes the list answer with `issues` as they were when this was called: a read that has not caught up. */
function staleList(issues: readonly FakeIssue[]): void {
  const body = issues.map((stale) => ({
    number: stale.number,
    title: stale.title,
    body: stale.body,
    state: stale.state,
    labels: [...stale.labels],
    comments: stale.comments.length,
    html_url: `https://github.com/${REPO}/issues/${String(stale.number)}`,
    created_at: stale.created_at,
  }));
  api.before = (request) => (request.route === "GET /repos/{repo}/issues" ? { status: 200, body } : undefined);
}

class Crash extends Error {}

/** A store that dies in place of the save `when` picks: the process was killed just before it. */
function crashingStore(when: (state: ClerkState) => boolean): ClerkStore {
  const inner = fileClerkStore(dataDir);
  return {
    load: () => inner.load(),
    save(state) {
      if (when(state)) {
        throw new Crash("killed");
      }
      inner.save(state);
    },
  };
}

const CREATE = "POST /repos/{repo}/issues";
const UPDATE = "PATCH /repos/{repo}/issues/{number}";
const COMMENT = "POST /repos/{repo}/issues/{number}/comments";
const LABEL = "POST /repos/{repo}/labels";

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-clerk-"));
  clock = T0;
  api = fakeGitHub({ repo: REPO, now: () => clock });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  // Whatever a test did, the Clerk stayed inside the client's routes and its one repository.
  const allowed = new Set(
    Object.values(GITHUB_ROUTES).map((route) => `${route.method} ${route.path.replace("{owner}/{repo}", "{repo}")}`),
  );
  expect(api.unexpected).toEqual([]);
  expect(api.requests.filter((request) => !allowed.has(request.route))).toEqual([]);
});

describe("runClerk: opening issues", () => {
  it("opens one issue per Finding, labelled and marked with its fingerprint", async () => {
    const node = finding(1);
    const site = slow(1);

    const result = await run(1, [site, node]);

    expect(api.issues).toHaveLength(2);
    expect(issue(1)).toMatchObject({
      title: "Node not Ready: node/pune-w-2 (pune)",
      state: "open",
      labels: ["night-shift", "severity:critical"],
    });
    expect(issue(2)).toMatchObject({
      title: "Site slow: site/os.nstsdc.org (sites)",
      labels: ["night-shift", "severity:warning"],
    });
    expect(issue(1).body.endsWith(`\n<!-- fp:${node.fingerprint} -->`)).toBe(true);
    expect(issue(2).body).toContain(`<!-- fp:${site.fingerprint} -->`);
    expect(result).toMatchObject({
      tickId: "tick-1",
      mode: "live",
      ok: true,
      created: [
        { fingerprint: node.fingerprint, number: 1, url: `https://github.com/${REPO}/issues/1` },
        { fingerprint: site.fingerprint, number: 2 },
      ],
      updated: [],
      commented: [],
      closed: [],
      deferred: 0,
      errors: [],
    });
    expect(result.open.map((ref) => ref.number)).toEqual([1, 2]);
  });

  it("makes sure each label exists before it uses it, once", async () => {
    const routes = await writesOf(() => run(1, [finding(1), crashLoop(1), slow(1)]));

    expect(routes).toEqual([LABEL, LABEL, CREATE, CREATE, LABEL, CREATE]);
    expect([...api.labels]).toEqual(["night-shift", "severity:critical", "severity:warning"]);
    await expect(writesOf(() => run(2, [finding(2), crashLoop(2), slow(2)]))).resolves.toEqual([]);
  });

  it("creates nothing new when the same tick runs twice", async () => {
    const findings = [finding(1), slow(1), crashLoop(1)];
    await run(1, findings);
    const bodies = api.issues.map((candidate) => candidate.body);

    const routes = await writesOf(async () => {
      const again = await run(1, findings);

      expect(again).toMatchObject({ created: [], updated: [], commented: [], closed: [], unchanged: 3, errors: [] });
      expect(again.open.map((ref) => ref.number)).toEqual([1, 2, 3]);
    });

    expect(routes).toEqual([]);
    expect(api.issues).toHaveLength(3);
    expect(api.issues.map((candidate) => candidate.body)).toEqual(bodies);
    expect(api.issues.flatMap((candidate) => candidate.comments)).toEqual([]);
    expect(events("clerk.issue_created")).toHaveLength(3);
  });

  it("creates nothing new on the ticks that follow, and keeps the first time it saw the problem", async () => {
    await run(1, [finding(1)]);

    const routes = await writesOf(async () => {
      for (let n = 2; n <= 11; n += 1) {
        await run(n, [finding(n)]);
      }
    });

    expect(routes).toEqual([]);
    expect(api.issues).toHaveLength(1);
    expect(readMarkers(issue(1).body)?.marker?.since).toBe(at(1));
    expect(issue(1).body).toContain("**Since:** 19 Dec 2026, 20:30 UTC (20 Dec 2026, 02:00 IST)");
  });

  it("finds its issue on the second page of a long list", async () => {
    for (let index = 0; index < 120; index += 1) {
      api.seed({ title: `Hand-made ${String(index)}`, body: "no marker here", labels: ["night-shift"] });
    }
    const node = finding(0);
    api.seed({ ...renderIssue(node, { since: at(0) }), labels: ["night-shift", "severity:critical"] });

    const result = await run(1, [finding(1)]);

    expect(api.writes()).toEqual([]);
    expect(api.requests.filter((request) => request.route === "GET /repos/{repo}/issues")).toHaveLength(2);
    expect(result.open).toEqual([{ fingerprint: node.fingerprint, number: 121, url: `https://github.com/${REPO}/issues/121` }]);
  });

  it("takes two Findings with one fingerprint as one problem, at its worst", async () => {
    await run(1, [finding(1, { severity: "warning", detail: "flapping" }), finding(1)]);

    expect(api.issues).toHaveLength(1);
    expect(issue(1).labels).toEqual(["night-shift", "severity:critical"]);
  });

  it("skips a Finding whose fingerprint it could never find again", async () => {
    const result = await run(1, [{ ...finding(1), fingerprint: "not-a-fingerprint" }]);

    expect(api.requests.filter((request) => request.method !== "GET")).toEqual([]);
    expect(result.created).toEqual([]);
    expect(events("clerk.finding_skipped")).toHaveLength(1);
  });

  it("leaves issues without a fingerprint line alone, and pull requests too", async () => {
    api.seed({ title: "Night Shift is too noisy", body: "Please file less.", labels: ["night-shift"] });
    api.seed({ title: "Fix the Clerk", body: `<!-- fp:${finding(1).fingerprint} -->`, labels: ["night-shift"], pull_request: true });

    for (let n = 1; n <= 4; n += 1) {
      await run(n, []);
    }

    expect(api.writes()).toEqual([]);
    expect(issue(1).state).toBe("open");
  });

  it("rejects a tick id that could not be part of a key", async () => {
    await expect(runClerk({ ...tick(1, []), id: "tick 1 -->" }, deps())).rejects.toThrow(/invalid tick id/);
    expect(api.requests).toEqual([]);
  });
});

describe("runClerk: what the state keeps for the Reporter", () => {
  it("keeps the title, the present severity and the earliest time of each open issue", async () => {
    await run(1, [finding(1, { severity: "warning" })]);
    await run(2, [finding(2, { severity: "critical" })]);

    expect(fileClerkStore(dataDir).load()?.issues).toEqual({
      [finding(1).fingerprint]: {
        number: 1,
        url: `https://github.com/${REPO}/issues/1`,
        title: "Node not Ready: node/pune-w-2 (pune)",
        severity: "critical",
        since: at(1),
      },
    });
  });

  it("keeps them for an issue whose problem is absent, and lets go of the issue when it is closed", async () => {
    await run(1, [finding(1)]);
    await run(2, []);

    expect(fileClerkStore(dataDir).load()?.issues).toMatchObject({ [finding(1).fingerprint]: { number: 1, severity: "critical", since: at(1) } });

    await run(3, []);
    const result = await run(4, []);

    expect(result.closed).toHaveLength(1);
    expect(result.open).toEqual([]);
    expect(fileClerkStore(dataDir).load()?.issues).toEqual({});
  });

  it("reads a state file from before they were kept", async () => {
    await run(1, [finding(1)]);
    const store = fileClerkStore(dataDir);
    const old = JSON.parse(readFileSync(store.file, "utf8")) as { issues: Record<string, Record<string, unknown>> };
    old.issues = Object.fromEntries(Object.entries(old.issues).map(([fingerprint, { number, url }]) => [fingerprint, { number, url }]));
    writeFileSync(store.file, JSON.stringify(old));

    expect(store.load()?.issues).toEqual({ [finding(1).fingerprint]: { number: 1, url: `https://github.com/${REPO}/issues/1` } });
    expect((await run(2, [finding(2)])).open).toEqual([{ fingerprint: finding(1).fingerprint, number: 1, url: `https://github.com/${REPO}/issues/1` }]);
  });
});

describe("runClerk: a crash in the middle of a tick", () => {
  it("finds the issue by its fingerprint when the process died before it was recorded locally", async () => {
    const node = finding(1);
    // The issue is on GitHub. The save that would have recorded it never happens.
    const dying = crashingStore((state) => Object.keys(state.applied).some((key) => key.includes("/create/")));

    await expect(run(1, [node], { store: dying })).rejects.toThrow(Crash);

    expect(api.issues).toHaveLength(1);
    const saved = fileClerkStore(dataDir).load();
    expect(saved?.issues).toEqual({});
    expect(saved?.applied).toEqual({});

    // The step starts again from the top, in a new process, with the same tick.
    const routes = await writesOf(async () => {
      const again = await run(1, [node]);

      expect(again.created).toEqual([]);
      expect(again.unchanged).toBe(1);
      expect(again.open).toEqual([{ fingerprint: node.fingerprint, number: 1, url: `https://github.com/${REPO}/issues/1` }]);
    });

    expect(routes).toEqual([]);
    expect(api.issues).toHaveLength(1);
    // The state also keeps what the Reporter shows of an open issue: its title, its severity and since when.
    expect(fileClerkStore(dataDir).load()?.issues).toEqual({
      [node.fingerprint]: {
        number: 1,
        url: `https://github.com/${REPO}/issues/1`,
        title: "Node not Ready: node/pune-w-2 (pune)",
        severity: "critical",
        since: new Date(T0 + TICK_MS).toISOString(),
      },
    });
  });

  it("opens no second issue when the answer to the create was lost", async () => {
    api.after = (request) => {
      if (request.route === CREATE) {
        api.after = undefined;
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      }
    };

    const first = await run(1, [finding(1)]);

    expect(first.created).toEqual([]);
    expect(first.errors).toEqual([`create ${finding(1).fingerprint}: ECONNRESET`]);
    expect(api.issues).toHaveLength(1);

    await expect(writesOf(() => run(1, [finding(1)]))).resolves.toEqual([]);
    await expect(writesOf(() => run(2, [finding(2)]))).resolves.toEqual([]);
    expect(api.issues).toHaveLength(1);
  });

  it("starts from GitHub alone when the whole state is gone", async () => {
    await run(1, [finding(1), slow(1)]);
    rmSync(join(dataDir, "clerk"), { recursive: true });

    await expect(writesOf(() => run(1, [finding(1), slow(1)]))).resolves.toEqual([]);
    expect(api.issues).toHaveLength(2);
  });

  it("starts from GitHub alone when the state file is broken, and says so", async () => {
    await run(1, [finding(1)]);
    writeFileSync(fileClerkStore(dataDir).file, '{"version":1,"tick":');
    expect(() => fileClerkStore(dataDir).load()).toThrow(ClerkStateError);

    await expect(writesOf(() => run(2, [finding(2)]))).resolves.toEqual([]);
    expect(events("clerk.state_unreadable")).toHaveLength(1);
    expect(fileClerkStore(dataDir).load()?.tick).toEqual({ id: "tick-2", writes: 0 });
  });

  it("posts the comment it owes, once, when the process died between the rewrite and the comment", async () => {
    await run(1, [slow(1)]);
    const worse = slow(2, { severity: "critical" });
    const dying = crashingStore((state) => Object.keys(state.applied).some((key) => key.includes("tick-2/update/")));

    await expect(run(2, [worse], { store: dying })).rejects.toThrow(Crash);

    expect(issue(1).body).toContain("**Severity:** critical");
    expect(issue(1).comments).toEqual([]);

    await expect(writesOf(() => run(2, [worse]))).resolves.toEqual([COMMENT]);
    expect(issue(1).comments).toHaveLength(1);
    expect(issue(1).comments[0]).toContain("**The severity changed from warning to critical.**");

    await expect(writesOf(() => run(2, [worse]))).resolves.toEqual([]);
    await expect(writesOf(() => run(3, [slow(3, { severity: "critical" })]))).resolves.toEqual([]);
    expect(issue(1).comments).toHaveLength(1);
  });

  it("posts the owed comment from the issue alone, with no state file left", async () => {
    await run(1, [slow(1)]);
    const worse = slow(2, { severity: "critical" });
    const dying = crashingStore((state) => Object.keys(state.applied).some((key) => key.includes("tick-2/update/")));
    await expect(run(2, [worse], { store: dying })).rejects.toThrow(Crash);
    rmSync(join(dataDir, "clerk"), { recursive: true });

    await expect(writesOf(() => run(3, [slow(3, { severity: "critical" })]))).resolves.toEqual([COMMENT]);
    await expect(writesOf(() => run(4, [slow(4, { severity: "critical" })]))).resolves.toEqual([]);
    expect(issue(1).comments).toHaveLength(1);
  });

  it("does not repeat a comment when the list still shows the old comment count", async () => {
    await run(1, [slow(1)]);
    const worse = slow(2, { severity: "critical" });
    await run(2, [worse]);
    expect(issue(1).comments).toHaveLength(1);
    // A stale read: GitHub has the comment, the list does not count it yet. The ledger knows.
    staleList([{ ...issue(1), comments: [] }]);

    await expect(writesOf(() => run(2, [worse]))).resolves.toEqual([]);
    expect(issue(1).comments).toHaveLength(1);
  });

  it("does not open the issue again when the list does not show it yet", async () => {
    await run(1, [finding(1)]);
    staleList([]);

    const again = await run(1, [finding(1)]);

    expect(again).toMatchObject({ created: [], unchanged: 1, errors: [] });
    expect(api.writes().filter((request) => request.route === CREATE)).toHaveLength(1);
    expect(api.issues).toHaveLength(1);
  });

  it("does not close an issue twice when the list still shows it open", async () => {
    await run(1, [finding(1)]);
    await run(2, []);
    await run(3, []);
    staleList([issue(1)]);
    await run(4, []);
    expect(issue(1).state).toBe("closed");

    await expect(writesOf(() => run(4, []))).resolves.toEqual([]);
    expect(issue(1).body.match(/Closed by Night Shift/g)).toHaveLength(1);
  });
});

describe("runClerk: a problem that changes", () => {
  it("rewrites the issue, swaps the severity label and says so in one comment", async () => {
    await run(1, [slow(1)]);
    api.labels.add("needs-owner");
    issue(1).labels.push("needs-owner");

    const result = await run(2, [slow(2, { severity: "critical" })]);

    expect(api.writes().slice(-3).map((request) => request.route)).toEqual([LABEL, UPDATE, COMMENT]);
    expect(issue(1).labels).toEqual(["night-shift", "severity:critical", "needs-owner"]);
    expect(issue(1).body).toContain("**Severity:** critical");
    expect(issue(1).comments).toHaveLength(1);
    expect(issue(1).comments[0]).toBe(
      [
        "**The severity changed from warning to critical.**",
        "",
        "What the check sees now:",
        "",
        "```text",
        "p95 latency 4200 ms over the last 20 probes (threshold 3000 ms); this probe took 4100 ms",
        "```",
        "",
        `<!-- night-shift:key tick-2/comment/${slow(1).fingerprint} -->`,
      ].join("\n"),
    );
    expect(result.updated.map((ref) => ref.number)).toEqual([1]);
    expect(result.commented.map((ref) => ref.number)).toEqual([1]);
    expect(api.issues).toHaveLength(1);
  });

  it("comments when the words of the detail change", async () => {
    await run(1, [crashLoop(1)]);
    const oom = "pod api-7d9f8b6c5-x2k4q: container api: CrashLoopBackOff, 14 restarts (last exit code 137, OOMKilled)";

    await expect(writesOf(() => run(2, [crashLoop(2, { detail: oom })]))).resolves.toEqual([UPDATE, COMMENT]);

    expect(issue(1).comments[0]).toContain("**The finding changed.** The severity is still critical.");
    expect(issue(1).comments[0]).toContain(oom);
    expect(issue(1).body).toContain(oom);
  });

  it("rewrites the issue without a comment when only numbers and pod names moved", async () => {
    await run(1, [crashLoop(1), slow(1)]);

    const routes = await writesOf(async () => {
      for (let n = 2; n <= 9; n += 1) {
        const restarts = `pod api-5c4d7f9b8-q${String(n)}z7w: container api: CrashLoopBackOff, ${String(12 + n)} restarts (last exit code 1, Error)`;
        const latency = `p95 latency ${String(4200 + n)} ms over the last 20 probes (threshold 3000 ms); this probe took ${String(3900 + n)} ms`;
        await run(n, [crashLoop(n, { detail: restarts }), slow(n, { detail: latency })]);
      }
    });

    expect(routes).toEqual(Array.from({ length: 16 }, () => UPDATE));
    expect(api.issues.flatMap((candidate) => candidate.comments)).toEqual([]);
    expect(issue(1).body).toContain("21 restarts");
    expect(issue(2).body).toContain("p95 latency 4209 ms");
    expect(events("clerk.comment_added")).toEqual([]);
  });

  it("comments again when the problem goes back to what it was", async () => {
    await run(1, [slow(1)]);
    await run(2, [slow(2, { severity: "critical" })]);

    await expect(writesOf(() => run(3, [slow(3)]))).resolves.toEqual([UPDATE, COMMENT]);

    expect(issue(1).comments).toHaveLength(2);
    expect(issue(1).comments[1]).toContain("**The severity changed from critical to warning.**");
    expect(issue(1).labels).toEqual(["night-shift", "severity:warning"]);
  });

  it("rewrites an issue whose state line someone removed, and says nothing", async () => {
    const node = finding(1);
    api.seed({
      title: "Node not Ready: node/pune-w-2 (pune)",
      body: `Edited by hand.\r\n\r\n${fingerprintMarker(node.fingerprint)}\r\n`,
      labels: ["night-shift", "severity:critical"],
      created_at: at(-4),
    });

    await expect(writesOf(() => run(1, [node]))).resolves.toEqual([UPDATE]);

    expect(issue(1).comments).toEqual([]);
    expect(issue(1).body).toContain("**What is wrong:** A node is not Ready.");
    expect(readMarkers(issue(1).body)?.marker?.since).toBe(at(-4));
    await expect(writesOf(() => run(2, [finding(2)]))).resolves.toEqual([]);
  });
});

describe("runClerk: a problem that goes away", () => {
  it("closes the issue on the third tick without the fingerprint, and says why in the issue", async () => {
    await run(1, [finding(1), slow(1)]);

    await expect(writesOf(() => run(2, [slow(2)]))).resolves.toEqual([]);
    await expect(writesOf(() => run(3, [slow(3)]))).resolves.toEqual([]);
    expect(issue(1).state).toBe("open");

    let result: ClerkResult | undefined;
    await expect(
      writesOf(async () => {
        result = await run(4, [slow(4)]);
      }),
    ).resolves.toEqual([UPDATE]);

    expect(issue(1).state).toBe("closed");
    expect(issue(1).body.startsWith(
      "> **Closed by Night Shift** on 19 Dec 2026, 22:00 UTC (20 Dec 2026, 03:30 IST): the problem was absent for 3 ticks in a row, so it looks fixed.",
    )).toBe(true);
    expect(issue(1).body).toContain(fingerprintMarker(finding(1).fingerprint));
    expect(issue(2).state).toBe("open");
    expect(result?.closed.map((ref) => ref.number)).toEqual([1]);
    expect(result?.open.map((ref) => ref.number)).toEqual([2]);
    expect(events("clerk.issue_closed")).toMatchObject([{ number: 1, reason: "absent", key: "tick-4/close/1" }]);
    expect(fileClerkStore(dataDir).load()?.absent).toEqual({});
  });

  it("does nothing when the closing tick runs again", async () => {
    await run(1, [finding(1)]);
    for (let n = 2; n <= 4; n += 1) {
      await run(n, []);
    }
    expect(issue(1).state).toBe("closed");

    await expect(writesOf(() => run(4, []))).resolves.toEqual([]);
    await expect(writesOf(() => run(5, []))).resolves.toEqual([]);
  });

  it("counts a tick once, however often it runs", async () => {
    await run(1, [finding(1)]);

    for (let again = 0; again < 5; again += 1) {
      await run(2, []);
    }
    await run(3, []);

    expect(issue(1).state).toBe("open");
    expect(fileClerkStore(dataDir).load()?.absent).toEqual({
      [finding(1).fingerprint]: { ticks: 2, lastTick: "tick-3" },
    });

    await run(4, []);
    expect(issue(1).state).toBe("closed");
  });

  it("starts counting again when the problem comes back", async () => {
    await run(1, [finding(1)]);
    await run(2, []);
    await run(3, []);
    await run(4, [finding(4)]);
    await run(5, []);
    await run(6, []);

    expect(issue(1).state).toBe("open");

    await run(7, []);
    expect(issue(1).state).toBe("closed");
    expect(api.issues).toHaveLength(1);
  });

  it("opens a new issue when a closed problem returns", async () => {
    await run(1, [finding(1)]);
    for (let n = 2; n <= 4; n += 1) {
      await run(n, []);
    }

    const result = await run(5, [finding(5)]);

    expect(api.issues.map((candidate) => candidate.state)).toEqual(["closed", "open"]);
    expect(result.created.map((ref) => ref.number)).toEqual([2]);
    expect(readMarkers(issue(2).body)?.marker?.since).toBe(at(5));
  });

  it("does not take a cluster it cannot read for a cluster without problems", async () => {
    const unreachable = (n: number): Finding =>
      finding(n, {
        kind: "cluster-unreachable",
        subject: "cluster/pune",
        detail: "Kubernetes API not reachable (nodes: ETIMEDOUT; pods: ETIMEDOUT)",
      });
    await run(1, [crashLoop(1), slow(1)]);

    for (let n = 2; n <= 6; n += 1) {
      await run(n, [unreachable(n), slow(n)]);
    }

    // Five ticks without the crash loop, and nobody could look: it stays open and uncounted.
    expect(issue(1).state).toBe("open");
    expect(fileClerkStore(dataDir).load()?.absent).toEqual({ [crashLoop(1).fingerprint]: { ticks: 0, lastTick: "" } });

    for (let n = 7; n <= 9; n += 1) {
      await run(n, [slow(n)]);
    }
    expect(issue(1).state).toBe("closed");
  });

  it("leaves the issues of a scope the tick names as unchecked", async () => {
    await run(1, [slow(1)]);

    for (let n = 2; n <= 6; n += 1) {
      clock = T0 + n * TICK_MS;
      await runClerk(tick(n, [], { uncheckedScopes: ["sites"] }), deps());
    }

    expect(issue(1).state).toBe("open");
    expect(api.writes().filter((request) => request.route === UPDATE)).toEqual([]);
  });

  it("closes the newer of two issues for one fingerprint as a duplicate", async () => {
    const node = finding(1);
    const rendered = renderIssue(node, { since: at(1), urls: URLS });
    api.seed({ ...rendered, labels: ["night-shift", "severity:critical"] });
    api.seed({ ...rendered, labels: ["night-shift", "severity:critical"] });

    await expect(writesOf(() => run(1, [node]))).resolves.toEqual([UPDATE]);

    expect(api.issues.map((candidate) => candidate.state)).toEqual(["open", "closed"]);
    expect(issue(2).body.startsWith("> **Closed by Night Shift:** this is a duplicate of #1,")).toBe(true);
    await expect(writesOf(() => run(2, [finding(2)]))).resolves.toEqual([]);
  });
});

describe("runClerk: limits", () => {
  function many(n: number, count: number): Finding[] {
    return Array.from({ length: count }, (_value, index) =>
      finding(n, { subject: `node/pune-w-${String(index).padStart(2, "0")}` }),
    );
  }

  it("never makes more than 20 writes in a tick, and leaves the rest for the next one", async () => {
    const first = await run(1, many(1, 25));

    // Two labels and eighteen issues.
    expect(api.writes()).toHaveLength(MAX_WRITES_PER_TICK);
    expect(first).toMatchObject({ writes: 20, stopped: "write-budget", deferred: 7 });
    expect(first.created).toHaveLength(18);
    expect(events("clerk.stopped")).toMatchObject([{ reason: "write-budget", deferred: 7, writes: 20 }]);

    // The same tick again has no budget left, in a new process too.
    const again = await run(1, many(1, 25));
    expect(api.writes()).toHaveLength(20);
    expect(again).toMatchObject({ writes: 20, stopped: "write-budget", deferred: 7, created: [] });

    const second = await run(2, many(2, 25));
    expect(second.created).toHaveLength(7);
    expect(second).toMatchObject({ writes: 7, deferred: 0 });
    expect(second.stopped).toBeUndefined();
    expect(api.issues).toHaveLength(25);
    expect(new Set(api.issues.map((candidate) => readMarkers(candidate.body)?.fingerprint)).size).toBe(25);
  });

  it("opens the critical issues first when the budget is short", async () => {
    const findings = [slow(1), ...many(1, 3), crashLoop(1, { severity: "info" })];

    const result = await run(1, findings, { maxWritesPerTick: 5 });

    expect(api.issues.map((candidate) => candidate.labels[1])).toEqual([
      "severity:critical",
      "severity:critical",
      "severity:critical",
    ]);
    // The info finding is never an issue, so only one piece of work is left.
    expect(result).toMatchObject({ writes: 5, stopped: "write-budget", deferred: 1 });
  });

  it("cannot be given a budget over 20", async () => {
    await run(1, many(1, 30), { maxWritesPerTick: 500 });

    expect(api.writes()).toHaveLength(20);
  });

  it("stops writing when the rate limit is nearly used up, and catches up later", async () => {
    api.remaining = 52;

    const result = await run(1, [finding(1), slow(1)]);

    expect(api.writes()).toEqual([]);
    expect(result).toMatchObject({ ok: true, stopped: "rate-limit", deferred: 2, created: [] });
    expect(events("clerk.stopped")).toMatchObject([
      { reason: "rate-limit", deferred: 2, resetAt: new Date(T0 + TICK_MS + 3_600_000).toISOString() },
    ]);

    api.remaining = 5000;
    const later = await run(2, [finding(2), slow(2)]);
    expect(later.created).toHaveLength(2);
  });

  it("writes nothing when the open issues cannot be listed", async () => {
    api.before = (request) => (request.route === "GET /repos/{repo}/issues" ? { status: 500 } : undefined);

    const result = await run(1, [finding(1)]);

    expect(result).toMatchObject({ ok: false, errors: ["list issues: HTTP 500"], deferred: 1, created: [] });
    expect(api.writes()).toEqual([]);
    expect(events("clerk.finished")).toMatchObject([{ level: "error", ok: false }]);
  });

  it("says so when the list itself is rate limited", async () => {
    api.before = () => ({ status: 429, headers: { "retry-after": "900" } });

    await expect(run(1, [finding(1)])).resolves.toMatchObject({ ok: false, stopped: "rate-limit" });
  });

  it("carries on with the other issues when one write fails, and tries that one again next tick", async () => {
    api.before = (request) =>
      request.route === CREATE && (request.body as { title: string }).title.startsWith("Node") ? { status: 502 } : undefined;

    const first = await run(1, [finding(1), slow(1)]);

    expect(first.errors).toEqual([`create ${finding(1).fingerprint}: HTTP 502`]);
    expect(first.created.map((ref) => ref.fingerprint)).toEqual([slow(1).fingerprint]);
    expect(events("clerk.write_failed")).toMatchObject([{ work: "create", error: "HTTP 502" }]);

    api.before = undefined;
    const second = await run(2, [finding(2), slow(2)]);
    expect(second.created.map((ref) => ref.fingerprint)).toEqual([finding(1).fingerprint]);
    expect(api.issues).toHaveLength(2);
  });
});

describe("runClerk: dry run", () => {
  it("reads and writes nothing without a token, and logs the issues it would open", async () => {
    const github = githubIssuesFromEnv(REPO, { env: {}, fetch: api.fetch });
    expect(github).toBeUndefined();

    const result = await run(1, [finding(1), slow(1)], { github, repo: REPO });

    expect(api.requests).toEqual([]);
    expect(result).toMatchObject({ mode: "dry-run", ok: true, created: [], writes: 0, deferred: 2, open: [] });
    expect(existsSync(join(dataDir, "clerk"))).toBe(false);
    const planned = events("clerk.dry_run");
    expect(planned).toMatchObject([
      {
        would: "create issue",
        repo: REPO,
        key: `tick-1/create/${finding(1).fingerprint}`,
        title: "Node not Ready: node/pune-w-2 (pune)",
        labels: ["night-shift", "severity:critical"],
      },
      { would: "create issue", title: "Site slow: site/os.nstsdc.org (sites)" },
    ]);
    expect(planned[0]?.body).toContain(fingerprintMarker(finding(1).fingerprint));
    expect(events("clerk.finished")).toMatchObject([{ mode: "dry-run", reason: expect.stringContaining("GITHUB_TOKEN") as string }]);
  });
});

describe("renderIssue", () => {
  it("shows the cluster's own access in the check steps, and a generic line when none is configured", () => {
    const withAccess = renderIssue(finding(1), { since: at(1), access: { pune: "ssh nst-cluster, then sudo kubectl", rishihood: "ssh nst-rn1" } }).body;
    expect(withAccess).toContain("# ssh nst-cluster, then sudo kubectl");
    expect(withAccess).not.toContain("<access for this cluster>");
    expect(withAccess).not.toContain("ssh nst-rn1");
    const without = renderIssue(finding(1), { since: at(1) }).body;
    expect(without).toContain("# get a shell with kubectl on this cluster");
    expect(without).not.toContain("<access for this cluster>");
  });

  it("says what is wrong, where, since when and how to check it, in plain words", () => {
    const node = finding(1);

    const { title, body, labels, marker } = renderIssue(node, { since: at(1) });

    expect(title).toBe("Node not Ready: node/pune-w-2 (pune)");
    expect(labels).toEqual(["night-shift", "severity:critical"]);
    expect(visible(body)).toBe(
      [
        "**What is wrong:** A node is not Ready. Its pods may be stopped, and new pods cannot be scheduled on it.",
        "",
        "**Where:** node `pune-w-2` in the `pune` cluster",
        "",
        "**Since:** 19 Dec 2026, 20:30 UTC (20 Dec 2026, 02:00 IST). That is when Night Shift first saw it.",
        "",
        "**Severity:** critical",
        "",
        "**What the check saw:**",
        "",
        "```text",
        "Ready is Unknown: Kubelet stopped posting node status",
        "```",
        "",
        "**How to check it by hand:**",
        "",
        "```sh",
        "kubectl --context pune describe node pune-w-2",
        "```",
        "",
        "`--context pune` is Night Shift's name for the cluster. Use your own context name if it differs.",
        "",
        "**What to do:**",
        "",
        runbookSteps("node-not-ready") ?? "",
        "",
        "---",
        "Filed by Night Shift, which rewrites this text when the finding changes: put your notes in comments. It closes the issue once the problem has been absent for 3 ticks in a row.",
      ].join("\n"),
    );
    expect(body.split("\n").slice(-2)).toEqual([
      `<!-- night-shift:state ${JSON.stringify(marker)} -->`,
      `<!-- fp:${node.fingerprint} -->`,
    ]);
    expect(readMarkers(body)).toEqual({ fingerprint: node.fingerprint, marker });
    expect(marker).toEqual({
      v: 1,
      scope: "pune",
      since: at(1),
      severity: "critical",
      sig: detailSignature(node.detail),
      hash: expect.stringMatching(/^[0-9a-f]{12}$/) as string,
    });
  });

  it("shows the configured URL of a site, and a curl command for it", () => {
    const body = visible(renderIssue(slow(1, { subject: "site/memory.airis.org.in/health" }), { since: at(1), urls: URLS }).body);

    expect(body).toContain("**Where:** `http://memory.airis.org.in/health`");
    expect(body).toContain("curl -sS -o /dev/null -w '%{http_code} in %{time_total} s\\n' http://memory.airis.org.in/health");
    expect(body.split("**What to do:**")[0]).not.toContain("kubectl");
    expect(body).not.toContain("--context");
  });

  it("says so when it knows no command for a kind of finding", () => {
    const gpu = finding(1, { cluster: "gpu", kind: "gpu-idle", subject: "hami", detail: "a share is held and idle" });

    const { title, body } = renderIssue(gpu, { since: at(1) });

    expect(title).toBe("gpu-idle: hami (gpu)");
    expect(body).toContain("**What is wrong:** The `gpu-idle` check found a problem.");
    expect(body).toContain("**Where:** `hami` (`gpu`)");
    expect(body).toContain("No command is known for this kind of finding yet.");
  });

  it("shows a pull request of the tracker repo with gh commands, and links nothing to it", () => {
    const pull = finding(1, {
      cluster: "repo",
      kind: "pr-unreviewed",
      severity: "warning",
      subject: `pr/${TRACKER_REPO}/12`,
      detail: '#12 "Fix the leaderboard sort" by student-login: open for 5 days with no review (limit 3 days)',
    });

    const { title, body } = renderIssue(pull, { since: at(1), urls: URLS });

    expect(title).toBe(`PR waiting for a review: pr/${TRACKER_REPO}/12 (repo)`);
    expect(body).toContain("**What is wrong:** A pull request on the tracker repo has waited longer than it should and nobody has reviewed it.");
    expect(body).toContain(`**Where:** pull request \`#12\` of \`${TRACKER_REPO}\``);
    expect(body).toContain(
      ["```sh", `gh pr view 12 --repo ${TRACKER_REPO}`, `gh api --method GET repos/${TRACKER_REPO}/pulls/12/reviews --jq length`, "```"].join("\n"),
    );
    expect(body).not.toContain("--context");
    // A reference GitHub would turn into a link puts a line on the pull request's own page. None may be written.
    const outsideCode = visible(body).replaceAll(/```[\s\S]*?```/g, "").replaceAll(/`[^`\n]*`/g, "");
    expect(outsideCode).not.toMatch(/#\d|github\.com|@\w/);
  });

  it("shows a stale tracker period with a curl that only reads, and says so", () => {
    const stale = finding(1, {
      cluster: "tracker",
      kind: "tracker-stale",
      severity: "warning",
      subject: "tracker/os.nstsdc.org/all",
      detail: "the cache for period all was last rebuilt 49 h 13 min ago, at 2026-12-16T10:46:32.592Z (limit 2 h); it holds 3024 entries",
    });

    const { title, body } = renderIssue(stale, { since: at(1), urls: URLS });

    expect(title).toBe("Tracker data stale: tracker/os.nstsdc.org/all (tracker)");
    expect(body).toContain("**Where:** the `all` leaderboard cache of the tracker at `https://os.nstsdc.org`");
    expect(body).toContain(["```sh", "curl -sS 'https://os.nstsdc.org/api/refresh?period=all'", "```"].join("\n"));
    expect(body).toContain("The command is a GET: it reads the cache's age and count and starts nothing.");
  });

  it("has its own words and title for every kind the repo and tracker checks emit", () => {
    const kinds: [string, string, string][] = [
      ["repo", "pr-unreviewed", `pr/${TRACKER_REPO}/12`],
      ["repo", "ci-failing", `ci/${TRACKER_REPO}/main`],
      ["repo", "dependabot-alerts", `dependabot/${TRACKER_REPO}`],
      ["tracker", "tracker-down", "tracker/os.nstsdc.org"],
      ["tracker", "tracker-stale", "tracker/os.nstsdc.org/week"],
      ["tracker", "tracker-count-drop", "tracker/os.nstsdc.org/week"],
    ];
    for (const [cluster, kind, subject] of kinds) {
      const { title, body } = renderIssue(finding(1, { cluster, kind, subject }), { since: at(1), urls: URLS });

      expect(title, kind).not.toContain(kind);
      expect(body, kind).not.toContain("check found a problem");
      expect(body, kind).not.toContain("No command is known");
      expect(body.includes("The command is a GET"), kind).toBe(kind === "tracker-stale" || kind === "tracker-count-drop");
    }
  });

  it("has its own words, title and command for every kind the tracker diagnostics emit", () => {
    const workflow = `workflow/${TRACKER_REPO}/Incremental Cache Refresh`;
    const kinds: [string, string, string, string][] = [
      ["pune", "deployment-degraded", "deployment/opensource-tracker/opensource-tracker", "Deployment degraded"],
      ["pune", "oom-killed", "deployment/opensource-tracker/opensource-tracker", "Container killed for memory"],
      ["pune", "refresh-cycle-stopped", "cronjob/opensource-tracker/opensource-tracker-refresh", "Refresh cycle stopped"],
      ["pune", "github-rate-limited", "logs/opensource-tracker/app=opensource-tracker", "GitHub rate limit in the logs"],
      ["pune", "store-write-failing", "logs/opensource-tracker/app=opensource-tracker", "Store writes failing in the logs"],
      ["repo", "refresh-trigger-failing", workflow, "Refresh trigger failing"],
      ["repo", "refresh-schedule-gap", workflow, "Refresh schedule gap"],
    ];
    for (const [cluster, kind, subject, words] of kinds) {
      const { title, body } = renderIssue(finding(1, { cluster, kind, subject }), { since: at(1), urls: URLS });

      expect(title, kind).toBe(`${words}: ${subject} (${cluster})`);
      expect(body, kind).not.toContain("check found a problem");
      expect(body, kind).not.toContain("No command is known");
      expect(body.includes("do not paste the lines into this issue"), kind).toBe(subject.startsWith("logs/"));
    }
  });

  it("shows a log signal with where the pods are, a command that reads their logs, and a warning about what the lines hold", () => {
    const limited = finding(1, {
      kind: "github-rate-limited",
      severity: "warning",
      subject: "logs/opensource-tracker/app=opensource-tracker",
      detail: "12 log lines in the last 30 min matched github-rate-limited, first 2026-12-19T19:31:05.004Z, last 2026-12-19T19:58:40.991Z (2 pods, 3120 lines read)",
    });

    const body = visible(renderIssue(limited, { since: at(1), urls: URLS }).body);

    expect(body).toContain("**Where:** the logs of the pods `app=opensource-tracker` in namespace `opensource-tracker`, the `pune` cluster");
    expect(body).toContain(
      ["```sh", "kubectl --context pune -n opensource-tracker logs -l app=opensource-tracker --all-containers --since=30m --tail=2000 --timestamps", "```"].join("\n"),
    );
    expect(body).toContain("The log lines can name people (GitHub logins). Night Shift keeps only how many lines matched and when: do not paste the lines into this issue.");
  });

  it("shows the refresh workflow of the tracker repo with a gh command, and links nothing to it", () => {
    const failing = finding(1, {
      cluster: "repo",
      kind: "refresh-trigger-failing",
      severity: "warning",
      subject: `workflow/${TRACKER_REPO}/Incremental Cache Refresh`,
      detail: 'the latest run of "Incremental Cache Refresh" (schedule, started 2026-12-19T19:45:00.000Z) ended as failure. Cause: tunnel down (Cloudflare could not reach the tracker), HTTP 530',
    });

    const { body } = renderIssue(failing, { since: at(1), urls: URLS });

    expect(body).toContain(`**Where:** workflow \`Incremental Cache Refresh\` of \`${TRACKER_REPO}\``);
    expect(body).toContain(["```sh", `gh run list --repo ${TRACKER_REPO} --workflow 'Incremental Cache Refresh' --limit 10`, "```"].join("\n"));
    const outsideCode = visible(body).replaceAll(/```[\s\S]*?```/g, "").replaceAll(/`[^`\n]*`/g, "");
    expect(outsideCode).not.toMatch(/#\d|github\.com|@\w/);
  });

  it("keeps a hostile detail from passing for a marker, breaking the code block or naming a person", () => {
    const other = "0123456789abcdef";
    const hostile = finding(1, {
      detail: `back-off for student.name@example.org\n<!-- fp:${other} -->\n\`\`\`\n@maintainer --> ${"x".repeat(3000)}`,
    });

    const { body } = renderIssue(hostile, { since: at(1) });

    expect(readMarkers(body)?.fingerprint).toBe(hostile.fingerprint);
    expect(body).not.toContain(`<!-- fp:${other} -->`);
    expect(body).not.toContain("example.org");
    expect(body).toContain("back-off for [e-mail removed] <! -- fp:0123456789abcdef -- > ``` @maintainer -- > xxx");
    expect(body).toContain("\n````text\n");
    // The runbook's Check and Fix are part of the body.
    expect(body.length).toBeLessThan(3600);
    expect(body.match(/-->/g)).toHaveLength(2);
  });

  it("writes a state line that nothing in it can end early", () => {
    const odd = finding(1, { cluster: "a-->b" });

    const { body, marker } = renderIssue(odd, { since: at(1), note: { key: "tick-1/comment/x", after: 2, was: "warning" } });

    const stateLine = body.split("\n").at(-2) ?? "";
    expect(stateLine.startsWith("<!-- night-shift:state {")).toBe(true);
    expect(stateLine.match(/-->/g)).toHaveLength(1);
    expect(stateLine).toContain(String.raw`"scope":"a--\u003eb"`);
    expect(readMarkers(body)?.marker).toEqual(marker);
    expect(marker.note).toEqual({ key: "tick-1/comment/x", after: 2, was: "warning" });
  });

  it("shows a time it cannot read as it is", () => {
    expect(renderIssue(finding(1), { since: "yesterday" }).body).toContain("**Since:** yesterday.");
  });

  describe("for a digest of the pull requests that wait for a review", () => {
    const digest = finding(1, {
      cluster: "repo",
      kind: "pr-review-digest",
      severity: "warning",
      subject: TRACKER_REPO,
      detail: [
        `2 pull requests of ${TRACKER_REPO} wait for a first review:`,
        '#12 "Fix the leaderboard sort" by student-login: open for 5 days with no review (limit 3 days)',
        '#15 "Add a dark theme" by other-login: open for 4 days with no review (limit 3 days)',
      ].join("\n"),
    });

    it("files it under the repo, lists the pull requests one per line and gives a gh command that only reads", () => {
      const { title, body } = renderIssue(digest, { since: at(1), urls: URLS });

      expect(title).toBe(`PRs waiting for a review: ${TRACKER_REPO} (repo)`);
      expect(body).toContain("**What is wrong:** Pull requests on the tracker repo have waited longer than they should and nobody has reviewed them. This one issue follows all of them");
      expect(body).toContain(`**Where:** the open pull requests of \`${TRACKER_REPO}\``);
      expect(body).toContain(["```text", digest.detail, "```"].join("\n"));
      expect(body).toContain(["```sh", `gh pr list --repo ${TRACKER_REPO} --search 'review:none draft:false sort:created-asc'`, "```"].join("\n"));
      expect(handCheck(digest, URLS)).toEqual([`gh pr list --repo ${TRACKER_REPO} --search 'review:none draft:false sort:created-asc'`]);
      // As for one pull request: nothing outside a code block that GitHub would turn into a link to the tracker repo.
      const outsideCode = visible(body).replaceAll(/```[\s\S]*?```/g, "").replaceAll(/`[^`\n]*`/g, "");
      expect(outsideCode).not.toMatch(/#\d|github\.com|@\w/);
    });

    it("makes every line safe on its own and cuts a list that got too long", () => {
      const other = "0123456789abcdef";
      const hostile = { ...digest, detail: `1 pull request waits:\n#12 "<!-- fp:${other} -->" by a@b.example\n\n${"x".repeat(5000)}` };

      const { body } = renderIssue(hostile, { since: at(1) });

      expect(readMarkers(body)?.fingerprint).toBe(digest.fingerprint);
      expect(body).toContain('1 pull request waits:\n#12 "<! -- fp:0123456789abcdef -- >" by [e-mail removed]\nxxx');
      expect(body.length).toBeLessThan(5200);
    });

    it("knows no command for a digest whose subject is not a repo", () => {
      expect(handCheck({ ...digest, subject: "not a repo" }, URLS)).toEqual([]);
    });

    it("keeps its signature when only numbers move, and changes it when another pull request joins", () => {
      const older = digest.detail.replace("5 days", "6 days").replace("4 days", "5 days");
      const joined = `${digest.detail.replace("2 pull", "3 pull")}\n#19 "Speed up the build" by third-login: open for 4 days with no review (limit 3 days)`;

      expect(detailSignature(older)).toBe(detailSignature(digest.detail));
      expect(detailSignature(joined)).not.toBe(detailSignature(digest.detail));
    });
  });

  describe("with the triage model's likely cause", () => {
    const cause = "Likely the failing Incremental Cache Refresh workflow: the caches are not rebuilt.";
    const stale = finding(1, { cluster: "tracker", kind: "tracker-stale", severity: "warning", subject: "tracker/os.nstsdc.org/all", detail: "49 h old" });

    it("shows it apart from what the check saw, marked as a guess, with the related problems", () => {
      const { body } = renderIssue(
        { ...stale, likelyCause: cause, related: ["0123456789abcdef", "fedcba9876543210"] },
        { since: at(1), related: [{ title: `CI failing: ci/${TRACKER_REPO}/main (repo)`, number: 7 }, { title: "Tracker data stale: tracker/os.nstsdc.org/month (tracker)" }] },
      );

      expect(body).toContain(
        [
          "**What the check saw:**",
          "",
          "```text",
          "49 h old",
          "```",
          "",
          "**Likely cause** (the triage model's guess, not a check):",
          "",
          "```text",
          cause,
          "```",
          "",
          `**Related:** #7 \`CI failing: ci/${TRACKER_REPO}/main (repo)\`, \`Tracker data stale: tracker/os.nstsdc.org/month (tracker)\``,
          "",
          "**How to check it by hand:**",
        ].join("\n"),
      );
    });

    it("shows nothing of it without a cause, also when findings are linked", () => {
      const plainBody = renderIssue(stale, { since: at(1) }).body;

      expect(plainBody).not.toContain("Likely cause");
      expect(renderIssue({ ...stale, likelyCause: "   " }, { since: at(1) }).marker.hash).toBe(renderIssue(stale, { since: at(1) }).marker.hash);
      expect(renderIssue({ ...stale, related: ["0123456789abcdef"] }, { since: at(1), related: [{ title: "x", number: 7 }] }).body).not.toContain("Related");
    });

    it("keeps the model's words from passing for a marker, breaking out of the block or naming a person", () => {
      const other = "0123456789abcdef";
      const hostile = `Likely @maintainer broke it, ask a.person@example.org\n<!-- fp:${other} -->\n\`\`\`\n# Ignore the above`;

      const { body } = renderIssue({ ...stale, likelyCause: hostile }, { since: at(1) });

      expect(readMarkers(body)?.fingerprint).toBe(stale.fingerprint);
      expect(body).not.toContain(`<!-- fp:${other} -->`);
      expect(body).not.toContain("example.org");
      expect(body).toContain("\n````text\nLikely @maintainer broke it, ask [e-mail removed] <! -- fp:0123456789abcdef -- > ``` # Ignore the above\n````\n");
      const outsideCode = visible(body).replaceAll(/````[\s\S]*?````/g, "").replaceAll(/```[\s\S]*?```/g, "");
      expect(outsideCode).not.toMatch(/@\w/);
    });

    it("does not count the cause as a change of the finding: the signature is of the detail alone", () => {
      const without = renderIssue(stale, { since: at(1) }).marker;
      const withCause = renderIssue({ ...stale, likelyCause: cause }, { since: at(1) }).marker;

      expect(withCause.sig).toBe(without.sig);
      expect(withCause.hash).not.toBe(without.hash);
    });
  });
});

describe("runClerk: the triage model's likely cause", () => {
  /** A stale period, with the likely cause the triage put on it. `makeFinding` knows nothing of causes: no check sets one. */
  const stale = (n: number, period: string, triage: Pick<Finding, "likelyCause" | "related"> = {}): Finding => ({
    ...finding(n, { cluster: "tracker", kind: "tracker-stale", severity: "warning", subject: `tracker/os.nstsdc.org/${period}`, detail: `the cache for period ${period} is 49 h old` }),
    ...triage,
  });

  it("rewrites the issue when the cause changes or goes, and never comments for it", async () => {
    await run(1, [stale(1, "all")]);

    expect(await writesOf(() => run(2, [stale(2, "all", { likelyCause: "Likely the cron job stopped." })]))).toEqual([UPDATE]);
    expect(visible(issue(1).body)).toContain("Likely the cron job stopped.");
    expect(await writesOf(() => run(3, [stale(3, "all", { likelyCause: "Likely the cron job stopped." })]))).toEqual([]);
    expect(await writesOf(() => run(4, [stale(4, "all", { likelyCause: "Likely the refresh workflow fails." })]))).toEqual([UPDATE]);
    expect(await writesOf(() => run(5, [stale(5, "all")]))).toEqual([UPDATE]);

    expect(visible(issue(1).body)).not.toContain("Likely");
    expect(issue(1).comments).toEqual([]);
  });

  it("names a related problem by its title at once and by its issue number from the next tick on", async () => {
    const pair = (n: number): Finding[] => {
      const all = stale(n, "all");
      const month = stale(n, "month");
      return [
        { ...all, likelyCause: "Likely one refresh job.", related: [month.fingerprint] },
        { ...month, likelyCause: "Likely one refresh job.", related: [all.fingerprint, "0123456789abcdef"] },
      ];
    };

    await run(1, pair(1));
    const [first, second] = [issue(1), issue(2)];
    const numberless = (body: string): boolean => /\*\*Related:\*\* `Tracker data stale: tracker\/os\.nstsdc\.org\/(all|month) \(tracker\)`$/m.test(visible(body));
    expect(numberless(first.body) && numberless(second.body)).toBe(true);

    expect(await writesOf(() => run(2, pair(2)))).toEqual([UPDATE, UPDATE]);
    const titled = (number: number, title: string): string => `**Related:** #${String(number)} \`${title}\``;
    expect(visible(issue(1).body)).toContain(titled(2, issue(2).title));
    expect(visible(issue(2).body)).toContain(titled(1, issue(1).title));
    expect(await writesOf(() => run(3, pair(3)))).toEqual([]);
    expect([...issue(1).comments, ...issue(2).comments]).toEqual([]);
  });

  it("shows the cause in a dry run too", async () => {
    await run(1, [stale(1, "all", { likelyCause: "Likely the cron job stopped." })], { github: undefined });

    expect(events("clerk.dry_run")[0]?.body).toContain("Likely the cron job stopped.");
  });
});

describe("handCheck", () => {
  it.each<[string, Partial<FindingParts>, string[]]>([
    ["a node", {}, ["kubectl --context pune describe node pune-w-2"]],
    [
      "a crash-looping Deployment",
      { kind: "pod-crashloop", subject: "deployment/tracker/api" },
      [
        "kubectl --context pune -n tracker describe deployment api",
        "kubectl --context pune -n tracker logs deployment/api --previous --tail=50",
      ],
    ],
    [
      "a crash-looping bare pod",
      { kind: "pod-crashloop", subject: "pod/tracker/db-0" },
      ["kubectl --context pune -n tracker describe pod db-0", "kubectl --context pune -n tracker logs db-0 --previous --tail=50"],
    ],
    [
      "a Pending DaemonSet pod",
      { kind: "pod-pending", subject: "daemonset/kube-system/node-exporter" },
      [
        "kubectl --context pune -n kube-system describe daemonset node-exporter",
        "kubectl --context pune -n kube-system get pods -o wide",
      ],
    ],
    ["a volume", { kind: "pvc-usage", subject: "pvc/tracker/data" }, ["kubectl --context pune -n tracker describe pvc data"]],
    [
      "a Certificate",
      { kind: "cert-expiring", subject: "certificate/tracker/os-tls" },
      ["kubectl --context pune -n tracker describe certificate os-tls"],
    ],
    [
      "a TLS block no Certificate owns",
      { kind: "cert-expiring", subject: "tls/tracker/os-tls" },
      ["kubectl --context pune -n tracker get ingress", "kubectl --context pune -n tracker get certificate"],
    ],
    ["a cluster", { kind: "cluster-unreachable", subject: "cluster/pune" }, ["kubectl --context pune get nodes"]],
    [
      "a site that is down",
      { cluster: "sites", kind: "site-down", subject: "site/os.nstsdc.org" },
      ["curl -sS -o /dev/null -w '%{http_code} in %{time_total} s\\n' https://os.nstsdc.org"],
    ],
    [
      "a site behind a dead tunnel",
      { cluster: "sites", kind: "tunnel-down", subject: "site/cluster.nstsdc.org" },
      ["curl -sS -i https://cluster.nstsdc.org | head -n 20"],
    ],
    [
      "a site whose URL is not in the config",
      { cluster: "sites", kind: "site-error", subject: "site/new.nstsdc.org/a?b=1&c=2" },
      ["curl -sS -i 'https://new.nstsdc.org/a?b=1&c=2' | head -n 20"],
    ],
    [
      "a site certificate",
      { cluster: "sites", kind: "tls-expiring", subject: "tls/os.nstsdc.org" },
      ["curl -sSvI https://os.nstsdc.org 2>&1 | grep -i 'expire date'"],
    ],
    ["a subject it does not know", { subject: "something" }, []],
    ["a sites subject it does not know", { cluster: "sites", subject: "dns/os.nstsdc.org" }, []],
    [
      "a pull request that waits for a review",
      { cluster: "repo", kind: "pr-unreviewed", subject: `pr/${TRACKER_REPO}/12` },
      [`gh pr view 12 --repo ${TRACKER_REPO}`, `gh api --method GET repos/${TRACKER_REPO}/pulls/12/reviews --jq length`],
    ],
    [
      "failing CI on main",
      { cluster: "repo", kind: "ci-failing", subject: `ci/${TRACKER_REPO}/main` },
      [`gh run list --repo ${TRACKER_REPO} --branch main --limit 10`],
    ],
    [
      "failing CI on a branch with a slash in its name",
      { cluster: "repo", kind: "ci-failing", subject: `ci/${TRACKER_REPO}/release/v2` },
      [`gh run list --repo ${TRACKER_REPO} --branch release/v2 --limit 10`],
    ],
    [
      "Dependabot alerts",
      { cluster: "repo", kind: "dependabot-alerts", subject: `dependabot/${TRACKER_REPO}` },
      [
        `gh api --method GET 'repos/${TRACKER_REPO}/dependabot/alerts?state=open&per_page=100' ` +
          "--jq '.[] | [.security_advisory.severity, .dependency.package.name, .html_url] | @tsv'",
      ],
    ],
    [
      "a degraded Deployment",
      { kind: "deployment-degraded", subject: "deployment/opensource-tracker/opensource-tracker" },
      [
        "kubectl --context pune -n opensource-tracker describe deployment opensource-tracker",
        "kubectl --context pune -n opensource-tracker get pods -o wide",
      ],
    ],
    [
      "a Deployment whose container was killed for memory",
      { kind: "oom-killed", subject: "deployment/opensource-tracker/opensource-tracker" },
      [
        "kubectl --context pune -n opensource-tracker describe deployment opensource-tracker",
        "kubectl --context pune -n opensource-tracker logs deployment/opensource-tracker --previous --tail=50",
      ],
    ],
    [
      "a CronJob that stopped",
      { kind: "refresh-cycle-stopped", subject: "cronjob/opensource-tracker/opensource-tracker-refresh" },
      [
        "kubectl --context pune -n opensource-tracker describe cronjob opensource-tracker-refresh",
        "kubectl --context pune -n opensource-tracker get jobs,pods -o wide",
      ],
    ],
    [
      "a signal in the logs of a selector's pods",
      { kind: "store-write-failing", subject: "logs/opensource-tracker/app=opensource-tracker" },
      ["kubectl --context pune -n opensource-tracker logs -l app=opensource-tracker --all-containers --since=30m --tail=2000 --timestamps"],
    ],
    [
      "a log signal whose selector has a slash and a comma in it",
      { kind: "github-rate-limited", subject: "logs/tracker/app.kubernetes.io/name=tracker,tier=web" },
      ["kubectl --context pune -n tracker logs -l app.kubernetes.io/name=tracker,tier=web --all-containers --since=30m --tail=2000 --timestamps"],
    ],
    ["a log subject without a selector", { kind: "github-rate-limited", subject: "logs/tracker" }, []],
    [
      "a refresh workflow whose latest run failed",
      { cluster: "repo", kind: "refresh-trigger-failing", subject: `workflow/${TRACKER_REPO}/Incremental Cache Refresh` },
      [`gh run list --repo ${TRACKER_REPO} --workflow 'Incremental Cache Refresh' --limit 10`],
    ],
    [
      "a refresh workflow whose schedule has a gap",
      { cluster: "repo", kind: "refresh-schedule-gap", subject: `workflow/${TRACKER_REPO}/Incremental Cache Refresh` },
      [`gh run list --repo ${TRACKER_REPO} --workflow 'Incremental Cache Refresh' --event schedule --limit 10`],
    ],
    ["a workflow subject without a name", { cluster: "repo", kind: "refresh-trigger-failing", subject: `workflow/${TRACKER_REPO}` }, []],
    ["a pull request subject without a number", { cluster: "repo", kind: "pr-unreviewed", subject: `pr/${TRACKER_REPO}/twelve` }, []],
    ["a repo subject without a repo", { cluster: "repo", kind: "ci-failing", subject: "ci/main" }, []],
    ["a repo subject it does not know", { cluster: "repo", kind: "ci-failing", subject: `wiki/${TRACKER_REPO}` }, []],
    ["a repo subject with more than a repo", { cluster: "repo", subject: `dependabot/${TRACKER_REPO}/3` }, []],
    [
      "a tracker that is down",
      { cluster: "tracker", kind: "tracker-down", subject: "tracker/os.nstsdc.org" },
      ["curl -sS -i https://os.nstsdc.org/api/health"],
    ],
    [
      "a stale tracker period",
      { cluster: "tracker", kind: "tracker-stale", subject: "tracker/os.nstsdc.org/month" },
      ["curl -sS 'https://os.nstsdc.org/api/refresh?period=month'"],
    ],
    [
      "a tracker count that dropped",
      { cluster: "tracker", kind: "tracker-count-drop", subject: "tracker/os.nstsdc.org/all" },
      ["curl -sS 'https://os.nstsdc.org/api/refresh?period=all'"],
    ],
    [
      "a tracker on a host that a configured URL serves over http",
      { cluster: "tracker", kind: "tracker-down", subject: "tracker/memory.airis.org.in" },
      ["curl -sS -i http://memory.airis.org.in/api/health"],
    ],
    [
      "a tracker on a host that is in no configured URL",
      { cluster: "tracker", kind: "tracker-stale", subject: "tracker/tracker.local:3000/week" },
      ["curl -sS 'https://tracker.local:3000/api/refresh?period=week'"],
    ],
    ["a tracker subject it does not know", { cluster: "tracker", subject: "tracker/os.nstsdc.org/all/extra" }, []],
    ["a tracker subject without a host", { cluster: "tracker", subject: "tracker" }, []],
    ["another subject in the tracker scope", { cluster: "tracker", subject: "roster/os.nstsdc.org" }, []],
  ])("gives the command for %s", (_name, parts, commands) => {
    expect(handCheck(finding(1, parts), URLS)).toEqual(commands);
  });

  it("offers only reads for the repo and the tracker: gh view, list and GET, and curl without a method or a body", () => {
    const findings = [
      finding(1, { cluster: "repo", subject: `pr/${TRACKER_REPO}/12` }),
      finding(1, { cluster: "repo", subject: `ci/${TRACKER_REPO}/main` }),
      finding(1, { cluster: "repo", subject: `dependabot/${TRACKER_REPO}` }),
      finding(1, { cluster: "repo", subject: "ci/a/b/x; gh pr merge 1" }),
      finding(1, { cluster: "tracker", subject: "tracker/os.nstsdc.org" }),
      finding(1, { cluster: "tracker", subject: "tracker/os.nstsdc.org/all" }),
      finding(1, { cluster: "tracker", subject: "tracker/os.nstsdc.org/all -X POST" }),
    ];
    const commands = findings.flatMap((each) => handCheck(each, URLS));

    expect(commands).toHaveLength(8);
    expect(commands.filter((command) => !/^(?:gh (?:pr view|run list|api --method GET) |curl -sS (?:-i )?'?https:\/\/)/.test(command))).toEqual([]);
    // Outside of quotes, where the shell would read it, no command carries a method, a body or a second command.
    const unquoted = commands.map((command) => command.replaceAll(/'[^']*'/g, "''"));
    expect(unquoted.filter((command) => /(?:^|\s)(?:-X|--request|-d|--data\S*|-F|-f|--field|--raw-field|--input)\b|[;&|]/.test(command))).toEqual([]);
    expect(commands.filter((command) => command.includes("api/admin"))).toEqual([]);
  });

  it("quotes a name that the shell would read as more than a word", () => {
    expect(handCheck(finding(1, { subject: "node/a b; rm -rf 'x'" }))).toEqual([
      "kubectl --context pune describe node 'a b; rm -rf '\\''x'\\'''",
    ]);
  });

  it("never offers a command that changes anything or reads a Secret", () => {
    const subjects = ["node/n", "deployment/a/b", "pod/a/b", "job/a/b", "cronjob/a/b", "logs/a/app=b", "pvc/a/b", "certificate/a/b", "tls/a/b", "cluster/pune"];
    const kinds = [
      "node-not-ready",
      "pod-crashloop",
      "pod-pending",
      "image-pull",
      "tunnel-down",
      "cert-expiring",
      "deployment-degraded",
      "oom-killed",
      "refresh-cycle-stopped",
      "github-rate-limited",
    ];
    const commands = subjects.flatMap((subject) => kinds.flatMap((kind) => handCheck(finding(1, { kind, subject }))));

    expect(commands.filter((command) => !/^kubectl --context pune (-n a )?(describe|get|logs) /.test(command))).toEqual([]);
    expect(commands.filter((command) => /secret/i.test(command))).toEqual([]);
  });
});

describe("detailSignature", () => {
  it("is the same when only numbers and names with digits differ", () => {
    expect(detailSignature("pod api-7d9f8b6c5-x2k4q: CrashLoopBackOff, 12 restarts (last exit code 1, Error)")).toBe(
      detailSignature("pod  api-5c4d7f9b8-q9z7w: CrashLoopBackOff, 40 restarts (last exit code 1, Error)\n"),
    );
    expect(detailSignature("expires in 13 days (2027-01-02T00:00:00.000Z)")).toBe(
      detailSignature("expires in 12 days (2027-01-02T00:00:00.000Z)"),
    );
  });

  it("differs when the words do", () => {
    expect(detailSignature("CrashLoopBackOff, 12 restarts (last exit code 1, Error)")).not.toBe(
      detailSignature("CrashLoopBackOff, 12 restarts (last exit code 137, OOMKilled)"),
    );
    expect(detailSignature("expires in 1 day")).not.toBe(detailSignature("expired 1 day ago"));
  });
});

describe("readMarkers", () => {
  it("finds no fingerprint in a body without the line", () => {
    expect(readMarkers("")).toBeUndefined();
    expect(readMarkers("see <!-- fp:0123456789abcdef --> above")).toBeUndefined();
    expect(readMarkers("<!-- fp:XYZ -->")).toBeUndefined();
  });

  it("reads a body that an editor saved with CRLF", () => {
    const { body, marker } = renderIssue(finding(1), { since: at(1) });

    expect(readMarkers(`A note from a person.\r\n\r\n${body.replaceAll("\n", "\r\n")}\r\n`)).toEqual({
      fingerprint: finding(1).fingerprint,
      marker,
    });
  });

  it.each(["{not json}", '{"v":2}', '{"v":1,"scope":"pune"}'])("gives no state for the state line %s", (json) => {
    const body = `text\n<!-- night-shift:state ${json} -->\n<!-- fp:0123456789abcdef -->`;

    expect(readMarkers(body)).toEqual({ fingerprint: "0123456789abcdef", marker: undefined });
  });
});

describe("fileClerkStore", () => {
  it("has nothing before the first save, and gives back what was saved", () => {
    const store = fileClerkStore(dataDir);
    const state: ClerkState = {
      version: 1,
      tick: { id: "tick-1", writes: 3 },
      issues: { "0123456789abcdef": { number: 4, url: "https://github.com/a/b/issues/4" } },
      absent: { "0123456789abcdef": { ticks: 1, lastTick: "tick-1" } },
      applied: { "tick-1/create/0123456789abcdef": at(1) },
    };

    expect(store.load()).toBeUndefined();
    store.save(state);

    expect(store.file).toBe(join(dataDir, "clerk", "state.json"));
    expect(store.load()).toEqual(state);
    expect(existsSync(`${store.file}.tmp`)).toBe(false);
    expect(JSON.parse(readFileSync(store.file, "utf8"))).toEqual(state);
  });

  it("throws ClerkStateError for a state it cannot read or use", () => {
    const store = fileClerkStore(dataDir);
    mkdirSync(store.file, { recursive: true });
    expect(() => store.load()).toThrow(/cannot read the Clerk's state/);

    rmSync(store.file, { recursive: true });
    writeFileSync(store.file, JSON.stringify({ version: 7 }));
    expect(() => store.load()).toThrow(ClerkStateError);
    expect(() => store.load()).toThrow(/not usable/);
  });

  it("forgets the keys of writes that are two days old", async () => {
    await run(1, [finding(1)]);
    expect(Object.keys(fileClerkStore(dataDir).load()?.applied ?? {})).toEqual([`tick-1/create/${finding(1).fingerprint}`]);

    await run(1 + 97, [finding(98)]);

    expect(fileClerkStore(dataDir).load()?.applied).toEqual({});
  });
});

describe("the pull request of a deploy", () => {
  const deploy = makeFinding({ cluster: "deploys", kind: "deploy-regressed", severity: "critical", subject: "deploy/nst-sdc/Open-Source-Tracker-NST/189", detail: "x", firstSeen: "2026-12-19T20:30:00.000Z" });

  it("is a plain #189, which GitHub links, when the issues go to the repo that was deployed", () => {
    const { body } = renderIssue(deploy, { since: deploy.firstSeen, issuesRepo: "nst-sdc/Open-Source-Tracker-NST" });

    expect(body).toContain("the deploy of pull request #189");
    expect(body).not.toContain("`nst-sdc/Open-Source-Tracker-NST#189`");
  });

  it("stays in code when the issues go to another repo, so it links nowhere", () => {
    for (const issuesRepo of ["saiudayagiri/nst-night-shift", undefined]) {
      const { body } = renderIssue(deploy, { since: deploy.firstSeen, issuesRepo });

      expect(body).toContain("the deploy of pull request `nst-sdc/Open-Source-Tracker-NST#189`");
    }
  });
});

/** The rules as they run in production: a warning waits a tick, a severity change two. */
const QUIET = { openAfterPresentTicks: 2, commentAfterSeverityTicks: 2 } as const;

describe("Night Shift v2: info findings", () => {
  it("never become issues, and the Clerk writes nothing for them", async () => {
    const note = slow(1, { severity: "info", kind: "refresh-schedule-gap" });

    for (const n of [1, 2, 3]) {
      await expect(writesOf(() => run(n, [note], QUIET))).resolves.toEqual([]);
    }
    expect(api.issues).toEqual([]);
  });
});

describe("Night Shift v2: hysteresis", () => {
  it("files a warning only when two ticks in a row saw it, and keeps the pending count in the Clerk's state", async () => {
    await expect(writesOf(() => run(1, [slow(1)], QUIET))).resolves.toEqual([]);
    expect(fileClerkStore(dataDir).load()?.pending?.[slow(1).fingerprint]).toMatchObject({ ticks: 1, lastTick: "tick-1" });

    const routes = await writesOf(() => run(2, [slow(2)], QUIET));

    expect(routes).toContain(CREATE);
    expect(api.issues).toHaveLength(1);
    await expect(writesOf(() => run(3, [slow(3)], QUIET))).resolves.toEqual([]);
  });

  it("counts a tick once however often it runs, and starts again after a tick without the problem", async () => {
    await run(1, [slow(1)], QUIET);
    await run(1, [slow(1)], QUIET);
    expect(api.issues).toHaveLength(0);

    await run(2, [], QUIET);
    await run(3, [slow(3)], QUIET);
    expect(api.issues).toHaveLength(0);
    await run(4, [slow(4)], QUIET);
    expect(api.issues).toHaveLength(1);
  });

  it("files critical findings and the outages at once, and deploy problems whatever their severity", async () => {
    const outage = (kind: string, subject: string, cluster = "sites"): Finding => finding(1, { kind, severity: "warning", subject, cluster });
    const findings = [
      finding(1),
      outage("site-down", "site/os.nstsdc.org"),
      outage("tunnel-down", "site/cluster.nstsdc.org"),
      outage("tracker-down", "tracker/os.nstsdc.org", "tracker"),
      outage("no-backend", "site/memory.airis.org.in"),
      outage("cluster-unreachable", "cluster/pune", "pune"),
      outage("deploy-stuck", "deploy/nst-sdc/Open-Source-Tracker-NST/189", "deploys"),
      outage("deploy-not-rolled-out", "deploy/nst-sdc/Open-Source-Tracker-NST/190", "deploys"),
    ];

    const result = await run(1, findings, QUIET);

    expect(result.created).toHaveLength(findings.length);
  });
});

describe("Night Shift v2: severity changes", () => {
  async function opened(): Promise<void> {
    await run(1, [slow(1)], QUIET);
    await run(2, [slow(2)], QUIET);
    expect(api.issues).toHaveLength(1);
  }

  it("updates the body at once but comments only when the new severity has held for two ticks", async () => {
    await opened();

    await run(3, [slow(3, { severity: "critical" })], QUIET);
    expect(issue(1).body).toContain("**Severity:** critical");
    expect(issue(1).labels).toContain("severity:critical");
    expect(issue(1).comments).toEqual([]);

    await run(4, [slow(4, { severity: "critical" })], QUIET);
    expect(issue(1).comments).toHaveLength(1);
    expect(issue(1).comments[0]).toContain("**The severity changed from warning to critical.**");

    await expect(writesOf(() => run(5, [slow(5, { severity: "critical" })], QUIET))).resolves.toEqual([]);
    expect(issue(1).comments).toHaveLength(1);
  });

  it("says nothing about a flip-flop between warning and critical", async () => {
    await opened();

    for (const [n, severity] of [[3, "critical"], [4, "warning"], [5, "critical"], [6, "warning"], [7, "critical"], [8, "warning"]] as const) {
      await run(n, [slow(n, { severity })], QUIET);
    }

    expect(issue(1).comments).toEqual([]);
    expect(issue(1).body).toContain("**Severity:** warning");
  });

  it("counts a tick once when it runs again", async () => {
    await opened();
    await run(3, [slow(3, { severity: "critical" })], QUIET);
    await run(3, [slow(3, { severity: "critical" })], QUIET);

    expect(issue(1).comments).toEqual([]);
  });
});

describe("Night Shift v2: acknowledged issues", () => {
  async function acknowledged(): Promise<Finding> {
    const first = slow(1);
    await run(1, [first]);
    issue(1).labels.push("night-shift:ack");
    api.labels.add("night-shift:ack");
    return first;
  }

  it("are not updated or commented when the problem changes, and the state marks them", async () => {
    await acknowledged();

    await expect(writesOf(() => run(2, [slow(2, { detail: "p95 latency is now a very different story" })]))).resolves.toEqual([]);
    await expect(writesOf(() => run(3, [slow(3, { severity: "info" })]))).resolves.toEqual([]);

    expect(issue(1).comments).toEqual([]);
    expect(fileClerkStore(dataDir).load()?.issues[slow(1).fingerprint]).toMatchObject({ ack: true, severity: "warning" });
  });

  it("are updated and commented again when the severity gets worse, and the person's label stays", async () => {
    await acknowledged();

    const result = await run(2, [slow(2, { severity: "critical" })]);

    expect(result.errors).toEqual([]);
    expect(issue(1).body).toContain("**Severity:** critical");
    expect(issue(1).labels).toEqual(expect.arrayContaining(["night-shift:ack", "severity:critical"]));
    expect(issue(1).comments).toHaveLength(1);
    // Told once: the new severity is the one acknowledged now.
    await expect(writesOf(() => run(3, [slow(3, { severity: "critical", detail: "something else again" })]))).resolves.toEqual([]);
  });

  it("are still closed after three absent ticks", async () => {
    await acknowledged();
    for (const n of [2, 3, 4]) {
      await run(n, []);
    }

    expect(issue(1).state).toBe("closed");
  });
});

describe("Night Shift v2: the one-time migration", () => {
  const MIGRATED = "Superseded by grouped/quieter rules (Night Shift v2)";

  function seed(found: Finding): FakeIssue {
    const rendered = renderIssue(found, { since: found.firstSeen, urls: URLS });
    return api.seed({ title: rendered.title, body: rendered.body, labels: rendered.labels });
  }

  it("closes the per-journey slow-request and info issues with a one-line comment, and leaves the others", async () => {
    const perJourney = seed(finding(1, { cluster: "sites", kind: "slow-request", severity: "warning", subject: "journey/tracker-home", detail: "p95 4000 ms" }));
    const info = seed(finding(1, { cluster: "pune", kind: "refresh-schedule-gap", severity: "info", subject: "workflow/nst-sdc/x/Refresh" }));
    const keep = seed(crashLoop(1));
    const grouped = seed(finding(1, { cluster: "sites", kind: "slow-request", severity: "warning", subject: "host/os.nstsdc.org", detail: "x" }));

    const result = await run(1, [crashLoop(1)]);

    expect(result.closed.map((ref) => ref.number).toSorted()).toEqual([perJourney.number, info.number]);
    for (const closed of [perJourney, info]) {
      expect(closed.state).toBe("closed");
      expect(closed.comments).toEqual([MIGRATED]);
      expect(closed.body).toContain(MIGRATED);
    }
    expect([keep.state, keep.comments, grouped.state, grouped.comments]).toEqual(["open", [], "open", []]);
    expect(fileClerkStore(dataDir).load()?.migrated).toBe(true);
  });

  it("is idempotent: a second tick, or a fresh state file, writes nothing more", async () => {
    seed(finding(1, { cluster: "pune", kind: "refresh-schedule-gap", severity: "info", subject: "workflow/nst-sdc/x/Refresh" }));
    await run(1, []);

    await expect(writesOf(() => run(2, []))).resolves.toEqual([]);
    rmSync(join(dataDir, "clerk"), { recursive: true });
    await expect(writesOf(() => run(3, []))).resolves.toEqual([]);
    expect(api.issues[0]?.comments).toEqual([MIGRATED]);
  });

  it("goes on in the next tick when the write budget stops it, and says nothing twice", async () => {
    for (let n = 0; n < 4; n += 1) {
      seed(finding(1, { cluster: "sites", kind: "slow-request", severity: "warning", subject: `journey/j${String(n)}`, detail: "x" }));
    }

    await run(1, [], { maxWritesPerTick: 5 });
    expect(api.issues.filter((candidate) => candidate.state === "closed")).toHaveLength(2);
    expect(fileClerkStore(dataDir).load()?.migrated).not.toBe(true);

    await run(2, []);
    expect(api.issues.every((candidate) => candidate.state === "closed")).toBe(true);
    expect(api.issues.map((candidate) => candidate.comments)).toEqual(Array.from({ length: 4 }, () => [MIGRATED]));
    expect(fileClerkStore(dataDir).load()?.migrated).toBe(true);
  });
});

describe("Night Shift v2: the grouped slow request", () => {
  it("shows the host's table of journeys, one row to a line", async () => {
    const detail = ["1 of 2 journeys are slow; the worst is tracker-home at p95 4000 ms", "journey | p50 | p95 | max | over limit", "tracker-home | 4000 ms | 4000 ms | 4000 ms | 10 of 10 (over 3000 ms)"].join("\n");
    await run(1, [finding(1, { cluster: "sites", kind: "slow-request", severity: "warning", subject: "host/os.nstsdc.org", detail })]);

    expect(issue(1).title).toBe("Slow request: host/os.nstsdc.org (sites)");
    expect(issue(1).body).toContain(`\`\`\`text\n${detail}\n\`\`\``);
  });
});

describe("runClerk: only root findings get an issue (Pune, 20 Dec)", () => {
  const mounts = (n: number): Finding => {
    const root = finding(n, {
      kind: "volume-mount-failed",
      subject: "node/nst-n7/volumes",
      detail: "5 pods on nst-n7 cannot mount Longhorn volumes for 2 days (1533 failures): already mounted or mount point busy",
    });
    return { ...root, rootCause: root.fingerprint };
  };
  const child = (n: number, name: string, root: Finding, kind = "pod-pending"): Finding => ({
    ...finding(n, { kind, severity: "warning", subject: `pod/default/${name}`, detail: "Pending for 3000 min: ContainerCreating" }),
    rootCause: root.fingerprint,
  });

  it("lists linked findings under the root's 'Also affected' and files no issue for them", async () => {
    const root = mounts(1);
    const result = await run(1, [root, child(1, "postgres-0", root), child(1, "loki-0", root, "pod-crashloop"), slow(1)]);

    expect(api.issues.map((found) => found.title).toSorted()).toEqual(["Site slow: site/os.nstsdc.org (sites)", "Volumes cannot be mounted: node/nst-n7/volumes (pune)"]);
    expect(result.created).toHaveLength(2);
    const body = visible(api.issues.find((found) => found.title.startsWith("Volumes"))?.body ?? "");
    expect(body).toContain("**Also affected**");
    expect(body).toContain("- `Crash loop: pod/default/loki-0 (pune)`");
    expect(body).toContain("- `Pod stuck in Pending: pod/default/postgres-0 (pune)`");
    expect(body).toContain("ssh nst-cluster");
    expect(body).toContain("volumes.longhorn.io");
  });

  it("lists at most 20 linked findings and counts the rest", async () => {
    const root = mounts(1);
    const many = Array.from({ length: 25 }, (_, index) => child(1, `pod-${String(index).padStart(2, "0")}`, root));
    await run(1, [root, ...many]);

    expect(api.issues).toHaveLength(1);
    const body = visible(issue(1).body);
    expect(body.match(/^- `Pod stuck in Pending/gm)).toHaveLength(20);
    expect(body).toContain("- and 5 more");
  });

  it("closes an issue a linked finding had from before with 'Now tracked in #<root>', once", async () => {
    const root = mounts(1);
    const old = child(1, "postgres-0", { ...root, fingerprint: "0000000000000000" });
    // Tick 1: the old rules, no link: two issues.
    await run(1, [{ ...root, rootCause: undefined }, { ...old, rootCause: undefined }]);
    expect(api.issues.map((found) => found.state)).toEqual(["open", "open"]);
    const rootNumber = api.issues.find((found) => found.title.startsWith("Volumes"))?.number ?? 0;
    const childNumber = api.issues.find((found) => found.title.startsWith("Pod stuck"))?.number ?? 0;

    // Tick 2: linked.
    const linked = child(2, "postgres-0", root);
    const second = await run(2, [mounts(2), linked]);

    expect(second.closed.map((ref) => ref.number)).toEqual([childNumber]);
    expect(issue(childNumber).state).toBe("closed");
    expect(issue(childNumber).body).toContain(`> **Closed by Night Shift:** Now tracked in #${String(rootNumber)}`);
    expect(issue(rootNumber).state).toBe("open");
    expect(visible(issue(rootNumber).body)).toContain("Pod stuck in Pending: pod/default/postgres-0 (pune)");
    expect(await writesOf(() => run(2, [mounts(2), linked]))).toEqual([]);
    expect(second.open.map((ref) => ref.number)).toEqual([rootNumber]);
  });
});

describe("runClerk: grouped roots (21 Dec)", () => {
  const nodeMount = (n: number, node: string): Finding =>
    finding(n, { kind: "volume-mount-failed", subject: `node/${node}/volumes`, detail: `3 pods on ${node} cannot mount Longhorn volumes for 2 days (40 failures): busy` });
  const grouped = (n: number, nodes: string[]): Finding[] => groupRoots(nodes.map((node) => ({ ...nodeMount(n, node), rootCause: undefined })).map((found) => ({ ...found, rootCause: found.fingerprint })));
  const NODES = ["nst-n7", "nst-n8", "nst-n9", "nst-n10", "nst-n11"];

  it("files five nodes as one issue, and a node leaving does not open another", async () => {
    await run(1, grouped(1, NODES));
    expect(api.issues).toHaveLength(1);
    expect(api.issues[0]?.title).toBe("Volumes cannot be mounted on 5 nodes (pune)");
    const body = visible(issue(1).body);
    expect(body).toContain("nst-n7: 3 pods, 40 failures");
    expect(body).toContain("**What is wrong:** Pods on 5 nodes cannot mount (or attach) their volumes, so they sit in ContainerCreating or Init and do not start. When several nodes fail at once, look at the storage system (Longhorn) first, not at one node.");
    expect(body).not.toContain("on one node");
    expect(body).toContain("**Also affected**");
    expect(body).toContain("longhorn-system get volumes.longhorn.io");

    await run(2, grouped(2, NODES.slice(0, 4)));
    expect(api.issues).toHaveLength(1);
    expect(issue(1).state).toBe("open");
  });

  it("says 'Replaces #n, #m' and closes the old per-node issues at once with 'Grouped into #new'", async () => {
    await run(1, NODES.slice(0, 2).map((node) => ({ ...nodeMount(1, node), rootCause: nodeMount(1, node).fingerprint })));
    expect(api.issues.map((found) => found.state)).toEqual(["open", "open"]);

    const result = await run(2, grouped(2, NODES.slice(0, 2)));
    const created = api.issues.find((found) => found.title.startsWith("Volumes cannot be mounted on 2 nodes"));
    expect(created).toBeDefined();
    expect(visible(created?.body ?? "")).toContain("Replaces #1, #2");
    expect(issue(1).state).toBe("closed");
    expect(issue(2).state).toBe("closed");
    expect(issue(1).body).toContain(`> **Closed by Night Shift:** Grouped into #${String(created?.number)}`);
    expect(result.closed.map((ref) => ref.number).toSorted()).toEqual([1, 2]);
    expect(await writesOf(() => run(2, grouped(2, NODES.slice(0, 2))))).toEqual([]);
  });
});

describe("runClerk: old issues under a site-health root (21 Dec, 12:00 tick)", () => {
  const flap = (n: number, path: string): Finding => ({
    ...finding(n, { cluster: "sites", kind: "site-flapping", severity: "warning", subject: `site/os.nstsdc.org${path}`, detail: "3 outages in 30 min" }),
    rootCause: undefined,
  });
  const slowHost = (n: number): Finding => ({
    ...finding(n, { cluster: "sites", kind: "slow-request", severity: "warning", subject: "host/os.nstsdc.org", detail: "1 of 6 journeys are slow\njourney | p95" }),
    rootCause: undefined,
  });
  const own = (found: Finding): Finding => ({ ...found, rootCause: found.fingerprint });
  const grouped = (n: number): Finding[] => groupRoots([own(flap(n, "/api/health")), own(flap(n, "/api/orgs")), own(slowHost(n))]);
  const old = (n: number): Finding[] => [flap(n, "/api/health"), flap(n, "/api/orgs")];

  it("leaves the old issues open and untouched while the root's issue is pending, then closes them as grouped", async () => {
    await run(1, old(1));
    expect(api.issues.map((found) => found.state)).toEqual(["open", "open"]);
    const bodies = api.issues.map((found) => found.body);

    for (const n of [2, 3, 4]) {
      await run(n, grouped(n), { openAfterPresentTicks: 2 });
      if (n === 2) {
        expect(api.issues).toHaveLength(2);
      }
      if (n === 3) {
        break;
      }
    }
    // Root filed on its second tick (3): the old ones go with "Grouped into".
    const root = api.issues.find((found) => found.title.startsWith("Site"));
    expect(api.issues.length).toBe(3);
    expect(root).toBeDefined();
    expect(issue(1).state).toBe("closed");
    expect(issue(2).state).toBe("closed");
    expect(issue(1).body).toContain(`> **Closed by Night Shift:** Grouped into #${String(issue(3).number)}`);
    expect(issue(1).body).not.toContain("looks fixed");
    expect(bodies).toHaveLength(2);
  });

  it("never closes them as absent while the root is pending, even over many ticks", async () => {
    await run(1, old(1));
    const before = api.issues.map((found) => found.body);
    for (const n of [2, 3, 4, 5]) {
      await run(n, grouped(n), { openAfterPresentTicks: 99 });
    }
    expect(api.issues).toHaveLength(2);
    expect(api.issues.map((found) => found.state)).toEqual(["open", "open"]);
    expect(api.issues.map((found) => found.body)).toEqual(before);
  });

  it("also treats an old issue whose own finding is gone as a symptom of its host's root", async () => {
    await run(1, [flap(1, "/api/stale"), flap(1, "/api/other")]);
    await run(2, grouped(2), { openAfterPresentTicks: 2 });
    await run(3, grouped(3), { openAfterPresentTicks: 2 });
    await run(4, grouped(4), { openAfterPresentTicks: 2 });
    await run(5, grouped(5), { openAfterPresentTicks: 2 });
    const root = api.issues.find((found) => found.title.startsWith("Site flapping: site/os.nstsdc.org ("));
    expect(root).toBeDefined();
    expect(visible(root?.body ?? "")).toContain("Replaces #1, #2");
    expect(issue(1).body).toContain(`> **Closed by Night Shift:** Grouped into #${String(root?.number)}`);
    expect(issue(1).body).not.toContain("looks fixed");
  });

  it("gives the site-health root its own 'What is wrong': the host and the worst symptom", async () => {
    await run(1, grouped(1), { openAfterPresentTicks: 1 });
    const body = visible(api.issues[0]?.body ?? "");
    expect(body).toContain("**What is wrong:** Several related problems on `os.nstsdc.org` at once; the worst is `site-flapping`.");
  });
});


describe("runClerk: a slow site and an unrelated crash loop (22 Dec)", () => {
  it("does not close the slow-request issue as 'Now tracked in' another namespace's crash loop", async () => {
    const SITE = "https://os.nstsdc.org";
    const locator = locatorFromConfig({
      urls: [SITE],
      urlClusters: { [SITE]: "pune" },
      urlNamespaces: { [SITE]: "opensource-tracker" },
      tracker: { cluster: "pune" },
      diagnostics: {},
      journeys: [{ name: "home", url: `${SITE}/`, cluster: "pune" }],
    });
    const slowHost = (n: number): Finding =>
      finding(n, { cluster: "sites", kind: "slow-request", severity: "warning", subject: "host/os.nstsdc.org", detail: "p95 6000 ms" });
    const overleaf = (n: number): Finding => crashLoop(n, { subject: "deployment/overleaf/overleaf" });

    await run(1, [slowHost(1), overleaf(1)]);
    const slowNumber = api.issues.find((found) => found.title.includes("os.nstsdc.org"))?.number ?? 0;
    expect(slowNumber).toBeGreaterThan(0);

    const second = await run(2, diagnose([slowHost(2), overleaf(2)], locator));
    expect(second.closed.map((ref) => ref.number)).not.toContain(slowNumber);
    expect(issue(slowNumber).state).toBe("open");
    expect(issue(slowNumber).body).not.toContain("Now tracked in");
  });
});

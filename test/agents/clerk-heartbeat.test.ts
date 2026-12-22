import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileClerkStore, heartbeatBody, HEARTBEAT_MARKER, HEARTBEAT_TITLE, runClerk, type ClerkDeps } from "../../src/agents/clerk.ts";
import { makeFinding, type Finding } from "../../src/findings.ts";
import { createRunLog } from "../../src/log.ts";
import { githubIssues } from "../../src/tools/github.ts";
import { fakeGitHub, type FakeGitHub } from "../helpers/fake-github.ts";

const REPO = "saiudayagiri/nst-night-shift";
const T0 = Date.parse("2026-12-22T09:00:00.000Z");
const TICK_MS = 30 * 60_000;

let dataDir: string;
let api: FakeGitHub;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-heartbeat-"));
  api = fakeGitHub({ repo: REPO, now: () => T0 });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  expect(api.unexpected).toEqual([]);
});

function deps(extra: Partial<ClerkDeps> = {}): ClerkDeps {
  return {
    github: githubIssues({ repo: REPO, token: "test-token", fetch: api.fetch, now: () => T0, sleep: () => Promise.resolve() }),
    store: fileClerkStore(dataDir),
    log: createRunLog({ dataDir, now: () => new Date(T0) }),
    openAfterPresentTicks: 1,
    heartbeat: { deployment: "pune", ref: "0123456789abcdef0123", tickMinutes: 30 },
    ...extra,
  };
}

function run(n: number, findings: readonly Finding[] = [], extra: Partial<ClerkDeps> = {}) {
  const now = new Date(T0 + n * TICK_MS);
  return runClerk({ id: `tick-${String(n)}`, now, findings }, deps({ clock: () => new Date(now.getTime() + 60_000), ...extra }));
}

const heartbeats = () => api.issues.filter((issue) => issue.title === HEARTBEAT_TITLE);

describe("the heartbeat issue", () => {
  it("is created once, labelled night-shift, with the tick, times in UTC and IST, status, deployment and next tick", async () => {
    const result = await run(1);
    expect(heartbeats()).toHaveLength(1);
    const [issue] = heartbeats();
    expect(issue?.labels).toEqual(["night-shift"]);
    expect(issue?.body).toContain("`tick-1`");
    expect(issue?.body).toContain("22 Dec 2026, 09:31 UTC (22 Dec 2026, 15:01 IST)");
    expect(issue?.body).toContain("**Status:** ok");
    expect(issue?.body).toContain("pune @ 0123456789ab");
    expect(issue?.body).toContain("22 Dec 2026, 10:01 UTC (22 Dec 2026, 15:31 IST)");
    expect(HEARTBEAT_MARKER.exec(issue?.body ?? "")?.[1]).toBe(JSON.stringify({ ts: new Date(T0 + TICK_MS + 60_000).toISOString() }));
    expect(result.writes).toBe(1);
  });

  it("is edited in place at the end of every tick: one write, never a second issue, never closed", async () => {
    await run(1);
    const before = api.writes().length;
    await run(2);
    await run(3);
    expect(api.writes().length - before).toBe(2);
    expect(heartbeats()).toHaveLength(1);
    expect(heartbeats()[0]?.state).toBe("open");
    expect(heartbeats()[0]?.body).toContain("`tick-3`");
    expect(heartbeats()[0]?.comments).toEqual([]);
  });

  it("writes nothing more when the same tick runs again", async () => {
    await run(1);
    const writes = api.writes().length;
    await run(1);
    expect(api.writes().length).toBe(writes);
  });

  it("counts in the tick's writes but is not deferred when the budget is spent", async () => {
    const findings = ["a", "b", "c"].map((name) =>
      makeFinding({ cluster: "pune", kind: "node-not-ready", severity: "critical", subject: `node/${name}`, detail: "Ready is Unknown", firstSeen: new Date(T0) }),
    );
    const result = await run(1, findings, { maxWritesPerTick: 2 });
    expect(result.stopped).toBe("write-budget");
    expect(heartbeats()).toHaveLength(1);
    expect(heartbeats()[0]?.body).toContain("degraded (stopped: write-budget)");
    expect(result.writes).toBe(3);
  });

  it("is not mistaken for a problem issue and does not disturb them", async () => {
    const finding = makeFinding({ cluster: "pune", kind: "node-not-ready", severity: "critical", subject: "node/a", detail: "Ready is Unknown", firstSeen: new Date(T0) });
    await run(1, [finding]);
    await run(2, [finding]);
    expect(api.issues.filter((issue) => issue.title !== HEARTBEAT_TITLE)).toHaveLength(1);
    expect(heartbeats()).toHaveLength(1);
  });

  it("is not written without the heartbeat setting or in a dry run", async () => {
    await runClerk({ id: "tick-9", now: new Date(T0), findings: [] }, deps({ heartbeat: undefined }));
    expect(api.issues).toEqual([]);
    await runClerk({ id: "tick-9", now: new Date(T0), findings: [] }, { ...deps(), github: undefined });
    expect(api.issues).toEqual([]);
  });

  it("logs a failed write and goes on", async () => {
    api.before = (request) => (request.route === "POST /repos/{repo}/issues" ? { status: 500 } : undefined);
    const result = await run(1);
    expect(result.ok).toBe(true);
    expect(result.errors.some((line) => line.startsWith("heartbeat:"))).toBe(true);
  });

  it("renders without a commit as unknown deployment", () => {
    expect(heartbeatBody("tick-1", new Date(T0), "ok")).toContain("**Deployment:** unknown");
  });
});

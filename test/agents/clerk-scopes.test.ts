import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileClerkStore, renderIssue, runClerk, type ClerkDeps } from "../../src/agents/clerk.ts";
import { makeFinding, type Finding } from "../../src/findings.ts";
import { createRunLog } from "../../src/log.ts";
import { githubIssues } from "../../src/tools/github.ts";
import { fakeGitHub, type FakeGitHub } from "../helpers/fake-github.ts";
import { readRunLog } from "../workflow/helpers.ts";

const REPO = "saiudayagiri/nst-night-shift";
const T0 = Date.parse("2026-12-21T20:00:00.000Z");
const TICK_MS = 30 * 60_000;

let dataDir: string;
let api: FakeGitHub;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-scopes-"));
  api = fakeGitHub({ repo: REPO, now: () => T0 });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  expect(api.unexpected).toEqual([]);
});

function finding(cluster: string, subject: string): Finding {
  return makeFinding({ cluster, kind: "node-not-ready", severity: "critical", subject, detail: "Ready is Unknown", firstSeen: new Date(T0) });
}

function deps(extra: Partial<ClerkDeps> = {}): ClerkDeps {
  return {
    github: githubIssues({ repo: REPO, token: "test-token", fetch: api.fetch, now: () => T0, sleep: () => Promise.resolve() }),
    store: fileClerkStore(dataDir),
    log: createRunLog({ dataDir, now: () => new Date(T0) }),
    openAfterPresentTicks: 1,
    commentAfterSeverityTicks: 1,
    ...extra,
  };
}

function run(n: number, findings: readonly Finding[], extra: Partial<ClerkDeps> = {}) {
  return runClerk({ id: `tick-${String(n)}`, now: new Date(T0 + n * TICK_MS), findings }, deps({ scopes: ["pune", "sites"], ...extra }));
}

/** An issue as the Clerk of a deployment that checks the finding's scope would have filed it. */
function seedFor(found: Finding) {
  const rendered = renderIssue(found, { since: found.firstSeen, issuesRepo: REPO });
  return api.seed({ title: rendered.title, body: rendered.body, labels: rendered.labels });
}

describe("two deployments with the same token (Task 26, B)", () => {
  const mine = finding("pune", "node/pune-w-2");
  const theirs = finding("rishihood", "node/rishihood-w-1");

  it("leaves issues of a scope this deployment does not check completely alone, and logs the count once per tick", async () => {
    const foreign = seedFor(theirs);
    const before = { title: foreign.title, body: foreign.body, comments: foreign.comments.length, state: foreign.state, labels: [...foreign.labels] };
    // Their problem is not in our findings: three ticks would close it if it were ours.
    for (const n of [1, 2, 3, 4, 5]) {
      await run(n, [mine]);
    }
    expect({ title: foreign.title, body: foreign.body, comments: foreign.comments.length, state: foreign.state, labels: foreign.labels }).toEqual(before);
    expect(api.issues.filter((issue) => issue !== foreign && issue.state === "open")).toHaveLength(1);
    const skipped = readRunLog(dataDir).filter((entry) => entry.event === "clerk.foreign_scope_skipped");
    expect(skipped).toHaveLength(5);
    expect(skipped[0]).toMatchObject({ tickId: "tick-1", count: 1 });
  });

  it("does not log anything when there is no foreign issue", async () => {
    await run(1, [mine]);
    expect(readRunLog(dataDir).some((entry) => entry.event === "clerk.foreign_scope_skipped")).toBe(false);
  });

  it("reopens the same issue, with one comment, when someone closed it and the problem is still there", async () => {
    await run(1, [mine]);
    const issue = api.issues[0];
    if (issue === undefined) {
      throw new Error("no issue");
    }
    // The other copy (or a person) closes it.
    issue.state = "closed";
    issue.body = `> **Closed by Night Shift:** another copy.\n\n${issue.body}`;
    const writes = api.writes().length;
    await run(2, [mine]);
    expect(api.issues).toHaveLength(1);
    expect(issue.state).toBe("open");
    expect(issue.body).not.toContain("Closed by Night Shift");
    expect(issue.comments).toHaveLength(1);
    expect(issue.comments[0]).toMatch(/^Reopened: still seen at /);
    expect(api.writes().length - writes).toBe(2);
    // The same tick again, and the next one: nothing more is written.
    const after = api.writes().length;
    await run(2, [mine]);
    await run(3, [mine]);
    expect(api.writes().length).toBe(after);
    expect(issue.comments).toHaveLength(1);
  });

  it("opens a new issue when this deployment closed the old one itself", async () => {
    await run(1, [mine]);
    // Absent for three ticks: closed by this deployment.
    for (const n of [2, 3, 4]) {
      await run(n, []);
    }
    expect(api.issues[0]?.state).toBe("closed");
    await run(5, [mine]);
    expect(api.issues).toHaveLength(2);
    expect(api.issues[1]?.state).toBe("open");
  });

  it("does not reopen a closed issue of another scope", async () => {
    const foreign = seedFor(theirs);
    foreign.state = "closed";
    // Same fingerprint cannot be filed here: the finding is a pune one with the other's fingerprint line.
    await run(1, [mine]);
    expect(foreign.state).toBe("closed");
    expect(api.issues).toHaveLength(2);
  });
});

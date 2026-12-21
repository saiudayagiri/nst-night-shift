import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileClerkStore, runClerk } from "../src/agents/clerk.ts";
import { runReporter, type ReportRequest } from "../src/agents/reporter.ts";
import { parseConfig } from "../src/config.ts";
import { makeFinding } from "../src/findings.ts";
import { createRunLog } from "../src/log.ts";
import { countsOnly, DEFAULT_PERSONAL_NAMESPACE_PATTERNS, PERSONAL_PLACEHOLDER, scrubbedIssues, scrubContextOf, scrubPublic } from "../src/scrub.ts";
import { githubIssues, type GitHubIssues } from "../src/tools/github.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fake-github.ts";

const REPO = "saiudayagiri/nst-night-shift";
const NAMESPACE = "proj-alice01-web";
const POD = "proj-alice01-web-7d9f8b6c5-x2k4q";
const WORKLOAD = "nginx-test";
const NGINX_POD = "nginx-test-5d8f7c9b4-q9w8e";
const SCOPE = { patterns: DEFAULT_PERSONAL_NAMESPACE_PATTERNS };
const T0 = Date.parse("2026-12-21T20:00:00.000Z");
const PRIVATE = [NAMESPACE, "alice01", POD, WORKLOAD, NGINX_POD];

const personalFinding = makeFinding({
  cluster: "pune",
  kind: "pod-crashloop",
  severity: "critical",
  subject: `deployment/${NAMESPACE}/${WORKLOAD}`,
  detail: `pod ${NGINX_POD} in ${NAMESPACE}: CrashLoopBackOff; also pod ${POD}`,
  firstSeen: new Date(T0),
});

/** A public finding whose text still mentions a personal namespace (a message from an event, say). */
const leakyFinding = makeFinding({
  cluster: "pune",
  kind: "node-not-ready",
  severity: "critical",
  subject: "node/pune-w-2",
  detail: `kubelet evicted ${POD} from namespace ${NAMESPACE}`,
  firstSeen: new Date(T0),
});

function expectClean(text: string): void {
  for (const secret of PRIVATE) {
    expect(text).not.toContain(secret);
  }
}

let dataDir: string;
let api: FakeGitHub;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-scrub-"));
  api = fakeGitHub({ repo: REPO, now: () => T0 });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  expect(api.unexpected).toEqual([]);
});

function client(): GitHubIssues {
  return githubIssues({ repo: REPO, token: "test-token", fetch: api.fetch, now: () => T0, sleep: () => Promise.resolve() });
}

describe("config personalNamespacePatterns", () => {
  const base = { clusters: [{ name: "pune", kubeconfig: "/k" }], urls: ["https://os.nstsdc.org"], repo: "nst-sdc/Open-Source-Tracker-NST" };

  it("defaults to s-* and proj-*, and can be replaced", () => {
    expect(parseConfig(base).personalNamespacePatterns).toEqual(["s-*", "proj-*"]);
    expect(parseConfig({ ...base, personalNamespacePatterns: ["lab-*"] }).personalNamespacePatterns).toEqual(["lab-*"]);
    expect(() => parseConfig({ ...base, personalNamespacePatterns: ["Bad Name"] })).toThrow(/personalNamespacePatterns/);
  });
});

describe("scrubPublic", () => {
  const ctx = scrubContextOf([personalFinding], SCOPE);

  it("replaces personal namespaces, and the workloads and pods that live in them", () => {
    const text = scrubPublic(`Problem in ${NAMESPACE}: ${WORKLOAD} / ${NGINX_POD} / ${POD} / deployment/${NAMESPACE}/${WORKLOAD}`, ctx);
    expectClean(text);
    expect(text).toContain(PERSONAL_PLACEHOLDER);
  });

  it("replaces any namespace that matches a pattern, also one the tick did not mention, and a listed namespace", () => {
    const text = scrubPublic("s-bob and proj-carol02-api and apps and pod proj-x-1/abc", { patterns: SCOPE.patterns, namespaces: ["apps"] });
    expect(text).not.toMatch(/\bs-bob|proj-carol02|\bapps\b|proj-x/);
  });

  it("leaves other text alone", () => {
    const text = "Node pune-w-2 is not Ready on cluster.nstsdc.org; has-spaces and cluster-s-1 stay";
    expect(scrubPublic(text, ctx)).toBe(text);
  });
});

describe("countsOnly", () => {
  it("turns findings in personal namespaces into counts per cluster", () => {
    const result = countsOnly([personalFinding, leakyFinding], SCOPE);
    expect(result.map((finding) => finding.kind).sort()).toEqual(["node-not-ready", "user-run-stopped"]);
    const counts = result.find((finding) => finding.kind === "user-run-stopped");
    expect(counts?.subject).toBe("user-runs/pune");
    expect(counts?.detail).toBe("1 more in personal namespaces: pod-crashloop 1");
    expectClean(JSON.stringify(counts));
  });

  it("adds to an existing user-runs finding of the cluster", () => {
    const existing = makeFinding({ cluster: "pune", kind: "user-run-stopped", severity: "warning", subject: "user-runs/pune", detail: "2 user runs stopped", firstSeen: new Date(T0) });
    const result = countsOnly([existing, personalFinding], SCOPE);
    expect(result).toHaveLength(1);
    expect(result[0]?.detail).toBe("2 user runs stopped; 1 more in personal namespaces: pod-crashloop 1");
  });
});

describe("every GitHub write goes through scrubPublic", () => {
  it("scrubs the title, body, update, comment and label that the wrapped client sends", async () => {
    const sent: unknown[] = [];
    const spy: GitHubIssues = {
      repo: REPO,
      listIssues: () => Promise.resolve([]),
      createIssue: (issue) => {
        sent.push(issue);
        return Promise.resolve({ number: 1, title: issue.title, body: issue.body, state: "open", labels: [], comments: 0, url: "u", createdAt: "t" });
      },
      updateIssue: (number, patch) => {
        sent.push(patch);
        return Promise.resolve({ number, title: "t", body: patch.body ?? "", state: "open", labels: [], comments: 0, url: "u", createdAt: "t" });
      },
      createComment: (_number, body) => {
        sent.push(body);
        return Promise.resolve({ id: 1, url: "u" });
      },
      listComments: () => Promise.resolve([]),
      ensureLabel: (label) => {
        sent.push(label);
        return Promise.resolve({ created: false });
      },
      rateLimit: () => undefined,
    };
    const ctx = scrubContextOf([personalFinding], SCOPE);
    const wrapped = scrubbedIssues(spy, ctx);
    const text = `${NAMESPACE} ${NGINX_POD} ${POD} ${WORKLOAD}`;
    await wrapped.createIssue({ title: text, body: text, labels: [] });
    await wrapped.updateIssue(1, { body: text, state: "closed" });
    await wrapped.createComment(1, text);
    await wrapped.ensureLabel({ name: "x", color: "ffffff", description: text });
    expect(sent).toHaveLength(4);
    expectClean(JSON.stringify(sent));
    expect(JSON.stringify(sent)).toContain(PERSONAL_PLACEHOLDER);
  });

  it("is what the Clerk uses: no issue title, body or comment holds a personal name", async () => {
    const calls: string[] = [];
    const real = client();
    const spy: GitHubIssues = {
      ...real,
      repo: REPO,
      createIssue: (issue) => (calls.push("createIssue"), real.createIssue(issue)),
      updateIssue: (number, patch) => (calls.push("updateIssue"), real.updateIssue(number, patch)),
      createComment: (number, body) => (calls.push("createComment"), real.createComment(number, body)),
    };
    const run = (n: number, findings: Parameters<typeof runClerk>[0]["findings"]) =>
      runClerk(
        { id: `tick-${String(n)}`, now: new Date(T0 + n * 60_000), findings },
        { github: spy, store: fileClerkStore(dataDir), log: createRunLog({ dataDir, now: () => new Date(T0) }), openAfterPresentTicks: 1, commentAfterSeverityTicks: 1 },
      );
    await run(1, [personalFinding, leakyFinding]);
    // The detail changes: a comment and an update follow.
    await run(2, [personalFinding, { ...leakyFinding, detail: `${leakyFinding.detail}, and again ${POD}` }]);
    expect(calls).toContain("createIssue");
    expect(calls).toContain("createComment");
    expect(api.issues.length).toBeGreaterThan(0);
    expectClean(JSON.stringify(api.issues));
    // The personal finding is a count, never an issue of its own.
    expect(api.issues.some((issue) => issue.title.includes("pod-crashloop") || issue.title.includes("Crash"))).toBe(false);
    expect(api.issues.some((issue) => issue.body.includes("personal"))).toBe(true);
  });
});

describe("the morning report", () => {
  const request: ReportRequest = { date: "2026-12-22", from: "2026-12-21T16:30:00.000Z", to: "2026-12-22T01:30:00.000Z" };
  const config = parseConfig({ clusters: [{ name: "pune", kubeconfig: "/k" }], urls: ["https://os.nstsdc.org"], repo: "nst-sdc/Open-Source-Tracker-NST", issuesRepo: REPO });

  it("never shows a personal namespace, workload or pod", async () => {
    const log = createRunLog({ dataDir, now: () => new Date(request.to) });
    for (const clock of ["2026-12-21T18:00:00.000Z", "2026-12-21T18:30:00.000Z"]) {
      log.info("tick.finished", {
        tickId: `tick-${clock.slice(0, 19).replaceAll(":", "-")}Z`,
        now: clock,
        status: "succeeded",
        findings: [
          {
            fingerprint: personalFinding.fingerprint,
            scope: "pune",
            kind: "pod-crashloop",
            severity: "critical",
            subject: personalFinding.subject,
            why: `pod ${NGINX_POD} in ${NAMESPACE} keeps crashing`,
          },
        ],
        dropped: 0,
        uncheckedScopes: [],
        triage: { status: "skipped", severityChanges: 0, causes: 0 },
        clerk: { mode: "live", ok: true, writes: 0, errors: 0 },
      });
    }
    fileClerkStore(dataDir).save({
      version: 1,
      tick: { id: "tick-x", writes: 0 },
      issues: { [personalFinding.fingerprint]: { number: 7, url: "u", title: `Pod crash-looping: ${personalFinding.subject} (pune)`, since: "2026-12-21T18:00:00.000Z", severity: "critical" } },
      absent: {},
      applied: {},
    });
    const result = await runReporter(request, { config, dataDir, log, github: client() });
    expect(result.outcome).toBe("posted");
    expectClean(result.text);
    expect(api.issues.some((issue) => issue.comments.length > 0)).toBe(true);
    expectClean(JSON.stringify(api.issues));
    const preview = await runReporter(request, { config, dataDir, log }, { preview: true });
    expectClean(preview.text);
  });
});

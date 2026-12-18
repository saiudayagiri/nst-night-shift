import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkRepo,
  ciFinding,
  ciSubject,
  dependabotFinding,
  dependabotSubject,
  failingWorkflows,
  isReviewed,
  MAX_REVIEW_LOOKUPS,
  pullSubject,
  REPO_SCOPE,
  reviewCandidates,
  type RepoCheckContext,
  type RepoCheckResult,
} from "../../src/checks/repo.ts";
import { fingerprintOf, type Finding } from "../../src/findings.ts";
import { githubReader, type PullRequest, type RepoReader, type WorkflowRun } from "../../src/tools/github-read.ts";
import { ALERTS, fakeRepoApi, PULLS, REVIEWS, RUNS, type FakeRepoApi } from "../helpers/fake-github-repo.ts";

const REPO = "nst-sdc/Open-Source-Tracker-NST";
const now = new Date("2026-12-19T20:00:00.000Z");
const DAY_MS = 86_400_000;

const context: RepoCheckContext = { now, thresholds: { prUnreviewedDays: 3 } };

let api: FakeRepoApi;

function daysAgo(days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** The real read-only client over the fake repository. */
function reader(): RepoReader {
  return githubReader({ repo: REPO, token: "test-token", fetch: api.fetch, now: () => now.getTime(), sleep: () => Promise.resolve() });
}

function check(extra: Partial<RepoCheckContext> = {}): Promise<RepoCheckResult> {
  return checkRepo(reader(), { ...context, ...extra });
}

/** The parts of a Finding a rule decides, without the fingerprint and firstSeen every Finding shares. */
function summary(findings: readonly Finding[]): [kind: string, severity: string, subject: string, detail: string][] {
  return findings.map(({ kind, severity, subject, detail }) => [kind, severity, subject, detail]);
}

function routes(): string[] {
  return api.requests.map((request) => request.route);
}

beforeEach(() => {
  api = fakeRepoApi({ repo: REPO, now: () => now.getTime() });
});

afterEach(() => {
  // Whatever a test did, the Repo Keeper only read: four routes, GET and nothing else.
  expect(api.unexpected).toEqual([]);
  expect(api.requests.filter((request) => request.method !== "GET")).toEqual([]);
});

describe("checkRepo: a quiet repo", () => {
  it("finds nothing and reads three lists", async () => {
    api.pull({ number: 1, created_at: daysAgo(1) });
    api.run({ id: 1, conclusion: "success" });

    await expect(check()).resolves.toEqual({ findings: [], notes: [], complete: true });
    expect(routes()).toEqual([PULLS, RUNS, ALERTS]);
  });
});

describe("checkRepo: pull requests waiting for a review", () => {
  it("reports a pull request that is open for more than 3 days with no review", async () => {
    api.pull({ number: 12, title: "Fix the leaderboard sort", user: { login: "student-login" }, created_at: daysAgo(5.5) });

    const { findings, notes, complete } = await check();

    expect(findings).toEqual([
      {
        fingerprint: fingerprintOf("repo", "pr-unreviewed", `pr/${REPO}/12`),
        cluster: "repo",
        kind: "pr-unreviewed",
        severity: "warning",
        subject: `pr/${REPO}/12`,
        detail: '#12 "Fix the leaderboard sort" by student-login: open for 5 days with no review (limit 3 days)',
        firstSeen: now.toISOString(),
      },
    ]);
    expect({ notes, complete }).toEqual({ notes: [], complete: true });
    expect(routes()).toEqual([PULLS, REVIEWS, RUNS, ALERTS]);
  });

  it("leaves a young pull request and a draft alone, without asking for their reviews", async () => {
    api.pull({ number: 1, created_at: daysAgo(2.9) });
    api.pull({ number: 2, created_at: daysAgo(3) });
    api.pull({ number: 3, draft: true, created_at: daysAgo(30) });
    api.pull({ number: 4, created_at: "not a date" });

    expect((await check()).findings).toEqual([]);
    expect(routes()).not.toContain(REVIEWS);
  });

  it("takes the limit from the thresholds", async () => {
    api.pull({ number: 1, created_at: daysAgo(1.5) });

    const { findings } = await check({ thresholds: { prUnreviewedDays: 1 } });

    expect(summary(findings)).toEqual([
      ["pr-unreviewed", "warning", `pr/${REPO}/1`, '#1 "Pull request 1" by octocat: open for 1 day with no review (limit 1 day)'],
    ]);
  });

  it.each<[string, { state: string; user: { login: string; type?: string } | null }[], boolean]>([
    ["an approval", [{ state: "APPROVED", user: { login: "a-maintainer" } }], true],
    ["a request for changes", [{ state: "CHANGES_REQUESTED", user: { login: "a-maintainer" } }], true],
    ["a comment review from someone else", [{ state: "COMMENTED", user: { login: "a-maintainer" } }], true],
    ["a review from a deleted account", [{ state: "COMMENTED", user: null }], true],
    ["the author's own replies", [{ state: "COMMENTED", user: { login: "Student-Login" } }], false],
    ["a review nobody submitted yet", [{ state: "PENDING", user: { login: "a-maintainer" } }], false],
    ["an app's automatic review", [{ state: "COMMENTED", user: { login: "review-app[bot]", type: "Bot" } }], false],
    [
      "an app and then a person",
      [
        { state: "COMMENTED", user: { login: "review-app[bot]", type: "Bot" } },
        { state: "APPROVED", user: { login: "a-maintainer" } },
      ],
      true,
    ],
  ])("counts %s as a review or not", async (_name, reviews, reviewed) => {
    api.pull({ number: 12, user: { login: "student-login" }, created_at: daysAgo(10), reviews });

    expect((await check()).findings).toHaveLength(reviewed ? 0 : 1);
  });

  it("names the number, the title and the author's login, and nothing else about anyone", async () => {
    api.pull({
      number: 12,
      title: "  Add my\nprofile   page ",
      user: { login: "student-login" },
      created_at: daysAgo(4),
      body: "Hi, I am Asha Verma (asha.verma@example.org), please review.",
      requested_reviewers: ["maintainer-one"],
      reviews: [{ state: "COMMENTED", user: { login: "student-login" } }],
    });
    api.pull({ number: 13, title: "x".repeat(300), user: null, created_at: daysAgo(4) });

    const result = await check();

    expect(summary(result.findings).map((row) => row[3])).toEqual([
      '#12 "Add my profile page" by student-login: open for 4 days with no review (limit 3 days)',
      `#13 "${"x".repeat(120)}…" by a deleted account: open for 4 days with no review (limit 3 days)`,
    ]);
    const text = JSON.stringify(result);
    for (const leaked of ["Asha", "Verma", "example.org", "maintainer-one"]) {
      expect(text).not.toContain(leaked);
    }
  });

  it("looks at the oldest 50 that wait and says how many it left", async () => {
    for (let number = 1; number <= MAX_REVIEW_LOOKUPS + 5; number += 1) {
      api.pull({ number, created_at: daysAgo(100 - number) });
    }

    const { findings, notes, complete } = await check();

    expect(findings.map((finding) => finding.subject)).toEqual(
      Array.from({ length: MAX_REVIEW_LOOKUPS }, (_value, index) => `pr/${REPO}/${String(index + 1)}`),
    );
    expect(notes).toEqual(["5 more pull requests waiting for a review not looked at: one tick reads the oldest 50"]);
    expect(complete).toBe(true);
    expect(routes().filter((route) => route === REVIEWS)).toHaveLength(MAX_REVIEW_LOOKUPS);
  });
});

describe("checkRepo: CI on main", () => {
  it("reports a workflow whose latest run on main failed", async () => {
    api.run({ id: 500, name: "CI", workflow_id: 1, conclusion: "success", created_at: daysAgo(1) });
    api.run({ id: 512, name: "CI", workflow_id: 1, conclusion: "failure", created_at: daysAgo(0.1) });

    const { findings } = await check();

    expect(summary(findings)).toEqual([
      [
        "ci-failing",
        "warning",
        `ci/${REPO}/main`,
        `1 workflow failing on main: "CI" (failure, https://github.com/${REPO}/actions/runs/512)`,
      ],
    ]);
    expect(findings[0]?.fingerprint).toBe(fingerprintOf("repo", "ci-failing", `ci/${REPO}/main`));
  });

  it("is quiet once a later run of the same workflow passed", async () => {
    api.run({ id: 512, conclusion: "failure", created_at: daysAgo(1) });
    api.run({ id: 513, conclusion: "success", created_at: daysAgo(0.1) });

    expect((await check()).findings).toEqual([]);
  });

  it("puts every failing workflow in one finding for the branch", async () => {
    api.run({ id: 1, name: "Deploy", workflow_id: 2, conclusion: "timed_out" });
    api.run({ id: 2, name: "CI", workflow_id: 1, conclusion: "failure" });
    api.run({ id: 3, name: "Lint", workflow_id: 3, conclusion: "success" });

    expect(summary((await check()).findings)).toEqual([
      [
        "ci-failing",
        "warning",
        `ci/${REPO}/main`,
        `2 workflows failing on main: "CI" (failure, https://github.com/${REPO}/actions/runs/2); ` +
          `"Deploy" (timed_out, https://github.com/${REPO}/actions/runs/1)`,
      ],
    ]);
  });

  it("looks only at the branch it is given, main by default", async () => {
    api.run({ id: 1, head_branch: "release", conclusion: "failure" });

    expect((await check()).findings).toEqual([]);
    expect(summary((await check({ branch: "release" })).findings)).toMatchObject([["ci-failing", "warning", `ci/${REPO}/release`, expect.any(String)]]);
  });
});

describe("failingWorkflows", () => {
  function run(parts: Partial<WorkflowRun> & { id: number }): WorkflowRun {
    return {
      workflow: "CI",
      workflowId: 1,
      event: "push",
      status: "completed",
      conclusion: "failure",
      createdAt: daysAgo(1),
      url: `https://github.com/${REPO}/actions/runs/${String(parts.id)}`,
      headRepo: REPO,
      ...parts,
    };
  }

  it.each(["failure", "timed_out", "startup_failure"])("counts a run that ended in %s", (conclusion) => {
    expect(failingWorkflows(REPO, [run({ id: 1, conclusion })])).toHaveLength(1);
  });

  it.each(["success", "cancelled", "skipped", "neutral", "action_required", undefined])("does not count a run that ended in %s", (conclusion) => {
    expect(failingWorkflows(REPO, [run({ id: 1, conclusion })])).toEqual([]);
  });

  it("goes by the newest completed run of each workflow, in whatever order they come", () => {
    const runs = [
      run({ id: 1, conclusion: "failure", createdAt: daysAgo(3) }),
      run({ id: 3, conclusion: "success", createdAt: daysAgo(1) }),
      run({ id: 2, conclusion: "failure", createdAt: daysAgo(2) }),
      run({ id: 9, workflowId: 2, workflow: "Deploy", conclusion: "success", createdAt: daysAgo(3) }),
      run({ id: 8, workflowId: 2, workflow: "Deploy", conclusion: "failure", createdAt: daysAgo(2) }),
    ];

    expect(failingWorkflows(REPO, runs).map((failed) => failed.id)).toEqual([8]);
  });

  it("skips a run that is still going, so the last finished one decides", () => {
    const runs = [run({ id: 2, status: "in_progress", conclusion: undefined, createdAt: daysAgo(0) }), run({ id: 1, conclusion: "failure" })];

    expect(failingWorkflows(REPO, runs).map((failed) => failed.id)).toEqual([1]);
  });

  it("leaves out runs for pull requests and runs of a commit in another repository", () => {
    const runs = [
      run({ id: 1, event: "pull_request" }),
      run({ id: 2, workflowId: 2, event: "pull_request_target" }),
      run({ id: 3, workflowId: 3, headRepo: "student-login/Open-Source-Tracker-NST" }),
      run({ id: 4, workflowId: 4, headRepo: REPO.toUpperCase() }),
      run({ id: 5, workflowId: 5, headRepo: undefined, event: "schedule" }),
    ];

    expect(failingWorkflows(REPO, runs).map((failed) => failed.id)).toEqual([4, 5]);
  });

  it("gives no finding when nothing fails", () => {
    expect(ciFinding(REPO, "main", [run({ id: 1, conclusion: "success" })], context)).toBeUndefined();
  });
});

describe("checkRepo: Dependabot alerts", () => {
  it("counts the open alerts by severity and names no package", async () => {
    api.alerts.push(
      { number: 1, severity: "high" },
      { number: 2, severity: "critical" },
      { number: 3, severity: "medium" },
      { number: 4, severity: "high" },
      { number: 5, severity: "low" },
    );

    const { findings } = await check();

    expect(summary(findings)).toEqual([
      ["dependabot-alerts", "warning", `dependabot/${REPO}`, "5 open Dependabot alerts: 1 critical, 2 high, 1 medium, 1 low"],
    ]);
    expect(findings[0]?.fingerprint).toBe(fingerprintOf("repo", "dependabot-alerts", `dependabot/${REPO}`));
    expect(JSON.stringify(findings)).not.toContain("some-package");
  });

  it("skips the alerts with a note when the token cannot read them, and still counts as complete", async () => {
    api.alertsStatus = 403;
    api.alerts.push({ number: 1, severity: "high" });

    await expect(check()).resolves.toEqual({
      findings: [],
      notes: ["Dependabot alerts skipped: the token cannot read them, or they are turned off (HTTP 403)"],
      complete: true,
    });
  });

  it("says one alert in the singular, a full page as a floor, and a severity it does not know as another", () => {
    expect(dependabotFinding(REPO, [{ number: 1, severity: "high" }], false, context)?.detail).toBe("1 open Dependabot alert: 1 high");
    expect(
      dependabotFinding(REPO, [{ number: 1, severity: "low" }, { number: 2, severity: "unknown" }], true, context)?.detail,
    ).toBe("2 or more open Dependabot alerts: 1 low, 1 of another severity");
    expect(dependabotFinding(REPO, [], false, context)).toBeUndefined();
  });
});

describe("checkRepo: reads that fail", () => {
  it("says the repo was not checked when there is no token", async () => {
    await expect(checkRepo(undefined, context)).resolves.toEqual({
      findings: [],
      notes: ["repo not checked: no GitHub token (GITHUB_READ_TOKEN or GITHUB_TOKEN)"],
      complete: false,
    });
  });

  it("keeps checking the rest when the pull requests cannot be listed", async () => {
    api.pull({ number: 12, created_at: daysAgo(10) });
    api.run({ id: 1, conclusion: "failure" });
    api.before = (request) => (request.route === PULLS ? { status: 502, body: { message: "secret detail" } } : undefined);

    const { findings, notes, complete } = await check();

    expect(findings.map((finding) => finding.kind)).toEqual(["ci-failing"]);
    expect(notes).toEqual(["pull requests not checked: HTTP 502"]);
    expect(complete).toBe(false);
  });

  it("reports the pull requests it could read when the reviews of one cannot be", async () => {
    api.pull({ number: 1, created_at: daysAgo(10) });
    api.pull({ number: 2, created_at: daysAgo(9) });
    api.pull({ number: 3, created_at: daysAgo(8) });
    api.before = (request) => (request.path.endsWith("/pulls/2/reviews") ? { status: 500 } : undefined);

    const { findings, notes, complete } = await check();

    expect(findings.map((finding) => finding.subject)).toEqual([`pr/${REPO}/1`, `pr/${REPO}/3`]);
    expect(notes).toEqual(["reviews of 1 pull request not checked: HTTP 500"]);
    expect(complete).toBe(false);
  });

  it("stops asking when the rate limit is reached, and says what is left unread", async () => {
    for (let number = 1; number <= 4; number += 1) {
      api.pull({ number, created_at: daysAgo(20 - number) });
    }
    // The pulls list and the first reviews go through; the quota is then at the floor of 50.
    api.remaining = 52;

    const { findings, notes, complete } = await check();

    expect(findings.map((finding) => finding.subject)).toEqual([`pr/${REPO}/1`]);
    expect(notes).toEqual([
      "reviews of 3 pull requests not checked: rate limit: 50 requests left",
      "workflow runs on main not checked: rate limit: 50 requests left",
      "Dependabot alerts not checked: rate limit: 50 requests left",
    ]);
    expect(complete).toBe(false);
    expect(routes()).toEqual([PULLS, REVIEWS]);
  });

  it("notes a failed read of the runs and of the alerts by a code, never the error's text", async () => {
    api.before = (request) => {
      if (request.route === RUNS) {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ETIMEDOUT 140.82.112.6:443"), { code: "ETIMEDOUT" }) });
      }
      return request.route === ALERTS ? { status: 500 } : undefined;
    };

    await expect(check()).resolves.toEqual({
      findings: [],
      notes: ["workflow runs on main not checked: ETIMEDOUT", "Dependabot alerts not checked: HTTP 500"],
      complete: false,
    });
  });

  it("does not reject when a reader throws something that is not a GitHub error", async () => {
    const broken: RepoReader = {
      repo: REPO,
      listOpenPulls: () => Promise.reject(new Error("boom with a secret")),
      listReviews: () => Promise.resolve([]),
      listRuns: () => Promise.reject(new Error("boom")),
      listDependabotAlerts: () => Promise.reject(new Error("boom")),
      rateLimit: () => undefined,
    };

    await expect(checkRepo(broken, context)).resolves.toEqual({
      findings: [],
      notes: [
        "pull requests not checked: unexpected error",
        "workflow runs on main not checked: unexpected error",
        "Dependabot alerts not checked: unexpected error",
      ],
      complete: false,
    });
  });
});

describe("the rules on their own", () => {
  const pull: PullRequest = { number: 1, title: "t", author: "student-login", draft: false, createdAt: daysAgo(4) };

  it("does not take an empty list of reviews for a review", () => {
    expect(isReviewed(pull, [])).toBe(false);
  });

  it("counts a review on a pull request whose author is gone", () => {
    expect(isReviewed({ ...pull, author: undefined }, [{ state: "APPROVED", author: "a-maintainer", bot: false }])).toBe(true);
  });

  it("orders the candidates oldest first", () => {
    const pulls = [
      { ...pull, number: 3, createdAt: daysAgo(4) },
      { ...pull, number: 1, createdAt: daysAgo(40) },
      { ...pull, number: 2, createdAt: daysAgo(9) },
    ];

    expect(reviewCandidates(pulls, context).map((candidate) => candidate.number)).toEqual([1, 2, 3]);
  });

  it("files everything under the repo scope, with the repo in the subject", () => {
    expect(REPO_SCOPE).toBe("repo");
    expect(pullSubject(REPO, 12)).toBe(`pr/${REPO}/12`);
    expect(ciSubject(REPO, "main")).toBe(`ci/${REPO}/main`);
    expect(dependabotSubject(REPO)).toBe(`dependabot/${REPO}`);
  });
});

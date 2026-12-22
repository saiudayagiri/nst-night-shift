import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRequest } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportNow, type ReportRequest } from "../src/agents/reporter.ts";
import { parseConfig } from "../src/config.ts";
import { buildCrew, crewAgents, crewFromEnv, diagnosticsOf, MODEL_ID, modelFromEnv, modelTimeoutMs, STEPS, type Crew, type TickResult } from "../src/crew.ts";
import type { Finding } from "../src/findings.ts";
import { newTick, type TickRef } from "../src/ticks.ts";
import { checkpointFile, loadCheckpoint } from "../src/workflow/runner.ts";
import { fakeWorld, ISSUES_REPO, T0, TICK_MS, TRACKER_REPO, type FakeWorld } from "./helpers/fake-world.ts";
import { eventNames, readRunLog, type LogEntry } from "./workflow/helpers.ts";

interface Shown {
  id: string;
  scope: string;
  kind: string;
  severity: string;
  subject: string;
  detail: string;
}

interface Answer {
  id: string;
  severity: string;
  likelyCause?: string;
  related?: string[];
}

/** The model's reply to the Findings it was shown, or an Error to play a model that cannot be reached. */
type Respond = (shown: Shown[]) => string | Error;

let dataDir: string;
let world: FakeWorld;
/** Every request the fake model got. */
let asked: ModelRequest[];

/** The Findings in the model's user message. */
function shownTo(request: ModelRequest): Shown[] {
  const content = request.messages.at(-1)?.content;
  return (JSON.parse(typeof content === "string" ? content : "{}") as { findings: Shown[] }).findings;
}

/** A model that answers as it should and changes nothing. */
const keep: Respond = (shown) => JSON.stringify({ findings: shown.map(({ id, severity }) => ({ id, severity })) });

/** What a process does on start: a crew over fresh clients. `null` builds it without a model. */
function crew(respond: Respond | null = keep): Crew {
  return buildCrew({
    ...world.options(),
    dataDir,
    model:
      respond === null
        ? undefined
        : functionModel({
            id: MODEL_ID,
            respond: (request) => {
              asked.push(request);
              return respond(shownTo(request));
            },
          }),
  });
}

function tick(n: number): TickRef {
  return newTick(T0 + n * TICK_MS);
}

function logged(event: string): LogEntry[] {
  return readRunLog(dataDir).filter((entry) => entry.event === event);
}

/** `kind subject`, sorted: which problems a list of Findings is about. */
function problems(findings: readonly Finding[] | undefined): string[] {
  return (findings ?? []).map((finding) => `${finding.kind} ${finding.subject}`).sort();
}

function titles(): string[] {
  return world.github
    .open()
    .map((issue) => issue.title)
    .sort();
}

function issueFor(kind: string): { title: string; body: string; labels: string[]; comments: string[] } {
  const found = world.github.open().find((issue) => issue.title.startsWith(kind));
  if (found === undefined) {
    throw new Error(`no open issue whose title starts with ${kind}`);
  }
  return found;
}

function succeeded(result: TickResult): NonNullable<TickResult["outcome"]> {
  expect(result.error).toBeUndefined();
  expect(result.status).toBe("succeeded");
  if (result.outcome === undefined) {
    throw new Error("the tick has no outcome");
  }
  return result.outcome;
}

const FIVE_PROBLEMS = [
  `ci-failing ci/${TRACKER_REPO}/main`,
  "node-not-ready node/pune-w-2",
  `pr-review-digest ${TRACKER_REPO}`,
  "tracker-stale tracker/os.nstsdc.org/all",
  "tracker-stale tracker/os.nstsdc.org/month",
];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-crew-"));
  world = fakeWorld();
  asked = [];
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("one tick, end to end over fakes", () => {
  it("opens the tick, runs the checks, verifies, triages and files one issue per problem", async () => {
    const outcome = succeeded(await crew().runTick(tick(0)));

    expect(problems(outcome.findings)).toEqual(FIVE_PROBLEMS);
    expect(outcome.dropped).toEqual([]);
    expect(outcome.uncheckedScopes).toEqual([]);
    expect(outcome.triage).toEqual({ status: "applied", severityChanges: 0, causes: 0 });
    expect(outcome.clerk).toMatchObject({ mode: "live", ok: true, unchanged: 0, errors: [] });
    expect(outcome.clerk.created).toHaveLength(5);
    expect(titles()).toEqual([
      `CI failing: ci/${TRACKER_REPO}/main (repo)`,
      "Node not Ready: node/pune-w-2 (pune)",
      `PRs waiting for a review: ${TRACKER_REPO} (repo)`,
      "Tracker data stale: tracker/os.nstsdc.org/all (tracker)",
      "Tracker data stale: tracker/os.nstsdc.org/month (tracker)",
    ]);
    expect(world.github.unexpected).toEqual([]);
  });

  it("runs the steps in the plan's order, the five checks in one superstep", async () => {
    await crew().runTick(tick(0));

    const checks: string[] = [STEPS.clusterScout, STEPS.siteProber, STEPS.repoKeeper, STEPS.dataChecker, STEPS.sonarWatcher];
    const steps = eventNames(readRunLog(dataDir))
      .filter((name) => name.startsWith("step.") || name === "checkpoint.saved")
      // The five finish in the order their reads come back.
      .map((name) => (checks.some((step) => name === `step.finished:${step}`) ? "step.finished:a check" : name));
    expect(steps).toEqual([
      "step.started:input",
      "step.finished:input",
      "checkpoint.saved",
      "step.started:shift-lead",
      "step.finished:shift-lead",
      "checkpoint.saved",
      // One superstep and so one checkpoint for the five checks: all start before any finishes.
      "step.started:cluster-scout",
      "step.started:site-prober",
      "step.started:repo-keeper",
      "step.started:data-checker",
      "step.started:sonar-watcher",
      "step.finished:a check",
      "step.finished:a check",
      "step.finished:a check",
      "step.finished:a check",
      "step.finished:a check",
      "checkpoint.saved",
      "step.started:verifier",
      "step.finished:verifier",
      "checkpoint.saved",
      "step.started:triage",
      "step.finished:triage",
      "checkpoint.saved",
      "step.started:clerk",
      "step.finished:clerk",
      "checkpoint.saved",
      "step.started:final",
      "step.finished:final",
      "checkpoint.saved",
      "checkpoint.saved",
    ]);
    expect(loadCheckpoint(checkpointFile(dataDir, tick(0).id))?.checkpoint.phase).toBe("finished");
  });

  it("looks at every scope twice: once in its check and once in the Verifier", async () => {
    await crew().runTick(tick(0));

    expect(world.cluster.podLists).toBe(2);
    expect(world.repo.pullLists).toBe(2);
    expect(world.tracker.requests).toEqual([
      "GET /api/health",
      "GET /api/refresh?period=all",
      "GET /api/refresh?period=week",
      "GET /api/refresh?period=month",
      "GET /api/health",
      "GET /api/refresh?period=all",
      "GET /api/refresh?period=week",
      "GET /api/refresh?period=month",
    ]);
    // No site has a Finding, so no site is asked a second time.
    expect(world.sites.requests.toSorted()).toEqual(world.config.urls.toSorted());
  });

  it("shows the model the verified Findings as JSON, under the Shift Lead's prompt, and nothing else", async () => {
    await crew().runTick(tick(0));

    expect(asked).toHaveLength(1);
    const [request] = asked;
    if (request === undefined) {
      throw new Error("the model was not asked");
    }
    expect(request.agent.id).toBe("shift-lead");
    expect(request.agent.temperature).toBe(0);
    expect(request.tools).toEqual([]);
    expect(request.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(request.messages[0]?.content).toContain("You are the Shift Lead of Night Shift.");
    const shown = shownTo(request);
    expect(shown.map((finding) => `${finding.kind} ${finding.subject}`).sort()).toEqual(FIVE_PROBLEMS);
    expect(Object.keys(shown[0] ?? {})).toEqual(["id", "scope", "kind", "severity", "subject", "detail"]);
  });

  it("files the pull requests of the repo as one digest issue that lists them", async () => {
    await crew().runTick(tick(0));

    const digest = issueFor("PRs waiting for a review");
    expect(digest.body).toContain(
      [
        `2 pull requests of ${TRACKER_REPO} wait for a first review:`,
        '#101 "Add a weekly leaderboard filter" by octo-student: open for 9 days with no review (limit 3 days)',
        '#102 "Fix the streak count" by second-student: open for 5 days with no review (limit 3 days)',
      ].join("\n"),
    );
    expect(digest.body).toContain(`gh pr list --repo ${TRACKER_REPO} --search 'review:none draft:false sort:created-asc'`);
    expect(titles().filter((title) => title.startsWith("PR waiting"))).toEqual([]);
  });

  it("keeps the one digest issue when a pull request is reviewed, and rewrites its list", async () => {
    await crew().runTick(tick(0));
    world.repo.reviews.set(101, [{ state: "APPROVED", author: "a-maintainer", bot: false }]);

    const outcome = succeeded(await crew().runTick(tick(1)));

    expect(outcome.clerk.created).toEqual([]);
    expect(titles()).toHaveLength(5);
    const digest = issueFor("PRs waiting for a review");
    expect(digest.body).toContain(`1 pull request of ${TRACKER_REPO} waits for a first review:\n#102 `);
    expect(digest.body).not.toContain("#101");
  });

  it("applies a severity the model moved by one step and the likely cause that links findings", async () => {
    const outcome = succeeded(
      await crew((shown) => {
        const linked = shown.filter((finding) => finding.kind === "tracker-stale" || finding.kind === "ci-failing");
        return JSON.stringify({
          findings: shown.map(({ id, kind, severity }): Answer => {
            if (!linked.some((finding) => finding.id === id)) {
              return { id, severity };
            }
            return {
              id,
              severity: kind === "ci-failing" ? "critical" : severity,
              likelyCause: "Likely the failing Incremental Cache Refresh workflow: the caches are not rebuilt.",
              related: linked.map((finding) => finding.id).filter((other) => other !== id),
            };
          }),
        });
      }).runTick(tick(0)),
    );

    expect(outcome.triage).toEqual({ status: "applied", severityChanges: 1, causes: 3 });
    const ci = issueFor("CI failing");
    expect(ci.labels).toContain("severity:critical");
    expect(ci.body).toContain("**Severity:** critical");
    expect(ci.body).toContain(
      [
        "**Likely cause** (the triage model's guess, not a check):",
        "",
        "```text",
        "Likely the failing Incremental Cache Refresh workflow: the caches are not rebuilt.",
        "```",
        "",
        "**Related:** ",
      ].join("\n"),
    );
    expect(ci.body).toContain("`Tracker data stale: tracker/os.nstsdc.org/all (tracker)`");
    expect(ci.body).toContain("`Tracker data stale: tracker/os.nstsdc.org/month (tracker)`");
    expect(issueFor("Node not Ready").body).not.toContain("Likely cause");
    expect(logged("triage.applied")).toMatchObject([{ causes: 3, severityChanges: [{ from: "warning", to: "critical" }] }]);
  });

  it("names a related issue by its number from the next tick on, with a rewrite and no comment", async () => {
    const link: Respond = (shown) => {
      const stale = shown.filter((finding) => finding.kind === "tracker-stale").map((finding) => finding.id);
      return JSON.stringify({
        findings: shown.map(({ id, severity }): Answer =>
          stale.includes(id)
            ? { id, severity, likelyCause: "Likely one tracker cache refresh that stopped.", related: stale.filter((other) => other !== id) }
            : { id, severity },
        ),
      });
    };
    await crew(link).runTick(tick(0));
    const numberOf = (period: string): number => world.github.open().find((issue) => issue.title.includes(`/${period} `))?.number ?? 0;

    const outcome = succeeded(await crew(link).runTick(tick(1)));

    expect(outcome.clerk.created).toEqual([]);
    expect(outcome.clerk.commented).toEqual([]);
    expect(issueFor("Tracker data stale: tracker/os.nstsdc.org/all").body).toContain(
      `**Related:** #${String(numberOf("month"))} \`Tracker data stale: tracker/os.nstsdc.org/month (tracker)\``,
    );
  });
});

describe("a deploy, end to end over fakes", () => {
  const MERGE = "4f9c2d1".padEnd(40, "0");
  const ROLL = "9e8d7c6".padEnd(40, "0");
  const manifest = (tag: string): string =>
    `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: opensource-tracker\nspec:\n  template:\n    spec:\n      containers:\n        - name: opensource-tracker\n          image: docker.io/nstsdc/opensource-tracker:${tag}\n`;
  const minutes = (m: number): string => new Date(T0 + m * 60_000).toISOString();

  function deploy(): void {
    world.repo.runs.push({
      id: 189,
      workflow: "Build, push and roll out",
      workflowId: 5,
      event: "push",
      status: "completed",
      conclusion: "success",
      createdAt: minutes(-10),
      url: `https://github.com/${TRACKER_REPO}/actions/runs/189`,
      headRepo: TRACKER_REPO,
      title: "Merge pull request #189 from nst-sdc/feat/programs-page",
      headSha: MERGE,
    });
    world.repo.commits.set(MERGE, { sha: MERGE, message: "Merge pull request #189 from nst-sdc/feat/programs-page\n\nAdd the programs page", date: minutes(-11), parents: ["0".repeat(40)] });
    world.repo.commits.set(ROLL, { sha: ROLL, message: "chore(deploy): roll out 4f9c2d1 [skip ci]", date: minutes(-9), parents: [MERGE] });
    world.repo.tip = ROLL;
    world.repo.files.set(`${ROLL}:k8s/02-deployment.yaml`, manifest("4f9c2d1"));
    world.repo.files.set(`${MERGE}:k8s/02-deployment.yaml`, manifest("b7e3a90"));
    world.cluster.deployments = [
      {
        metadata: { name: "opensource-tracker", namespace: "opensource-tracker" },
        spec: { replicas: 2, containers: [{ name: "opensource-tracker", image: "docker.io/nstsdc/opensource-tracker:b7e3a90" }] },
        status: { replicas: 2, updatedReplicas: 2, availableReplicas: 2 },
      },
    ];
  }

  it("follows the deploy, flags a roll-out that never happens and files it as an issue about the pull request", async () => {
    deploy();
    const subject = `deploy/${TRACKER_REPO}/189`;

    // 9 minutes after the roll-out commit it is not late yet.
    expect(problems(succeeded(await crew().runTick(tick(0))).findings)).not.toContain(`deploy-not-rolled-out ${subject}`);
    // 39 minutes after it, the old tag still runs.
    const outcome = succeeded(await crew().runTick(tick(1)));

    expect(problems(outcome.findings)).toContain(`deploy-not-rolled-out ${subject}`);
    expect(outcome.uncheckedScopes).toEqual([]);
    const issue = issueFor("Deploy not rolled out");
    expect(issue.title).toBe(`Deploy not rolled out: ${subject} (deploys)`);
    expect(issue.body).toContain('PR #189 "Add the programs page"');
    expect(issue.body).toContain(`${TRACKER_REPO}#189`);
    expect(issue.body).toContain("still runs tag b7e3a90");
    expect(existsSync(join(dataDir, "deploys"))).toBe(true);
    expect(world.github.unexpected).toEqual([]);
  });
});

describe("a model that does not keep to its job", () => {
  /** The issues an untriaged tick files: the check's own severities and no likely cause. */
  function expectUntriaged(outcome: NonNullable<TickResult["outcome"]>): void {
    expect(problems(outcome.findings)).toEqual(FIVE_PROBLEMS);
    expect(outcome.findings.every((finding) => finding.likelyCause === undefined && finding.related === undefined)).toBe(true);
    expect(outcome.findings.filter((finding) => finding.severity === "critical").map((finding) => finding.kind)).toEqual(["node-not-ready"]);
    expect(outcome.clerk.created).toHaveLength(5);
    expect(world.github.open().some((issue) => issue.body.includes("Likely cause"))).toBe(false);
  }

  it("rejects an answer that adds a finding and files the findings untriaged", async () => {
    const outcome = succeeded(
      await crew((shown) =>
        JSON.stringify({
          findings: [
            ...shown.map(({ id }) => ({ id, severity: "critical", likelyCause: "Likely everything is down." })),
            { fingerprint: "0123456789abcdef", severity: "critical", likelyCause: "The database is on fire." },
          ],
        }),
      ).runTick(tick(0)),
    );

    expect(outcome.triage).toMatchObject({ status: "rejected", reason: "the answer adds a finding, or changes a fingerprint" });
    expectUntriaged(outcome);
    expect(titles()).toHaveLength(5);
    expect(logged("triage.rejected")).toMatchObject([
      { level: "warn", tickId: tick(0).id, reason: "the answer adds a finding, or changes a fingerprint", fallback: "untriaged findings" },
    ]);
  });

  it("uses what a partial answer covers and files the rest untriaged", async () => {
    const outcome = succeeded(
      await crew((shown) =>
        JSON.stringify({ findings: shown.filter((finding) => finding.kind === "node-not-ready").map(({ id }) => ({ id, severity: "critical", likelyCause: "Likely the switch of node pune-w-2." })) }),
      ).runTick(tick(0)),
    );

    expect(outcome.triage).toMatchObject({ status: "partial", causes: 1, reason: "the answer covered 1 of 5 findings" });
    expect(logged("triage.applied")).toMatchObject([{ covered: 1, of: 5, causes: 1 }]);
    expect(logged("triage.cause_dropped")).toHaveLength(0);
    expect(logged("triage.rejected")).toHaveLength(0);
  });

  it("rejects an answer that covers none of the findings: only the Verifier drops", async () => {
    const outcome = succeeded(
      await crew((shown) =>
        JSON.stringify({ findings: shown.filter((finding) => finding.kind === "none").map(({ id, severity }) => ({ id, severity })) }),
      ).runTick(tick(0)),
    );

    expect(outcome.triage).toMatchObject({ status: "rejected", reason: "the answer leaves out 5 findings" });
    expectUntriaged(outcome);
    expect(titles()).toContain("Node not Ready: node/pune-w-2 (pune)");
    expect(logged("triage.rejected")).toHaveLength(1);
  });

  it("rejects an answer that is not JSON", async () => {
    const outcome = succeeded(await crew(() => "All five look serious to me. I would page someone.").runTick(tick(0)));

    expect(outcome.triage).toMatchObject({ status: "rejected", reason: "the answer is not JSON" });
    expectUntriaged(outcome);
  });

  it("goes on untriaged when the model cannot be reached, and says so in the log", async () => {
    const result = await crew(() => new Error("connect ECONNREFUSED 10.43.0.12:11434")).runTick(tick(0));

    const outcome = succeeded(result);
    expect(asked).toHaveLength(1);
    expect(outcome.triage).toEqual({
      status: "unavailable",
      reason: "the model gave no answer (unreachable, timed out or failed)",
      severityChanges: 0,
      causes: 0,
    });
    expectUntriaged(outcome);
    expect(logged("triage.unavailable")).toMatchObject([{ level: "warn", tickId: tick(0).id, fallback: "untriaged findings" }]);
    // The step failed and the run did not: its error handler sent the run on to the Clerk.
    expect(logged("run.finished")).toMatchObject([{ status: "succeeded" }]);
    expect(logged("tick.finished")).toMatchObject([{ status: "succeeded", triage: { status: "unavailable" } }]);
  });

  it("runs without a model: the triage step is skipped and the findings are filed as they are", async () => {
    const outcome = succeeded(await crew(null).runTick(tick(0)));

    expect(outcome.triage).toMatchObject({ status: "skipped", reason: "no model configured (MODEL_BASE_URL and MODEL_NAME)" });
    expectUntriaged(outcome);
    expect(eventNames(readRunLog(dataDir))).not.toContain("step.started:triage");
  });

  it("does not ask the model on a quiet tick", async () => {
    world.cluster.nodes = [];
    world.repo.pulls = [];
    world.repo.runs = [];
    for (const period of Object.values(world.tracker.periods)) {
      period.cachedAt = new Date(T0 - 60_000).toISOString();
    }

    const outcome = succeeded(await crew().runTick(tick(0)));

    expect(outcome.findings).toEqual([]);
    expect(outcome.triage).toMatchObject({ status: "skipped", reason: "nothing to triage" });
    expect(asked).toEqual([]);
    expect(world.github.requests.filter((request) => request.method !== "GET")).toEqual([]);
  });
});

describe("the Verifier's second look", () => {
  it("drops a finding that does not show again, and no issue is opened for it", async () => {
    // Both attempts of the first look get a 502. By the second look the site is back.
    world.sites.answers.set("https://cluster.nstsdc.org", (request) => (request <= 2 ? { status: 502, body: "bad gateway" } : { status: 200 }));

    const outcome = succeeded(await crew().runTick(tick(0)));

    expect(outcome.dropped).toEqual([
      { fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) as string, scope: "sites", kind: "site-error", subject: "site/cluster.nstsdc.org", reason: "not-reproduced" },
    ]);
    expect(problems(outcome.findings)).toEqual(FIVE_PROBLEMS);
    expect(outcome.uncheckedScopes).toEqual([]);
    expect(titles().some((title) => title.startsWith("Site error"))).toBe(false);
    // Only the site with a candidate was asked again.
    expect(world.sites.requests.filter((url) => url !== "https://cluster.nstsdc.org").toSorted()).toEqual(
      world.config.urls.filter((url) => url !== "https://cluster.nstsdc.org").toSorted(),
    );
    expect(logged("verifier.dropped")).toMatchObject([{ kind: "site-error", reason: "not-reproduced" }]);
  });

  it("files a finding that shows both times", async () => {
    world.sites.answers.set("https://cluster.nstsdc.org", { status: 530, body: "error code: 1033", headers: { server: "cloudflare" } });

    const outcome = succeeded(await crew().runTick(tick(0)));

    expect(problems(outcome.findings)).toContain("tunnel-down site/cluster.nstsdc.org");
    expect(titles()).toContain("Tunnel down: site/cluster.nstsdc.org (sites)");
  });

  it("does not file what it could not confirm, and tells the Clerk that the scope is unchecked", async () => {
    await crew().runTick(tick(0));
    const node = issueFor("Node not Ready");
    // The first look of every later tick sees the node. Then the API stops answering.
    world.cluster.nodes = [...world.cluster.nodes, { metadata: { name: "pune-w-3" }, status: { conditions: [{ type: "Ready", status: "False" }] } }];
    const crewOverFlakyCluster = (): Crew => {
      world.cluster.down = false;
      const { clusterReader, ...rest } = world.options();
      let looks = 0;
      return buildCrew({
        ...rest,
        dataDir,
        clusterReader: (cluster) => {
          const reader = clusterReader?.(cluster);
          if (reader === undefined) {
            throw new Error("the fake world has a cluster reader");
          }
          return {
            ...reader,
            listNodes: () => {
              looks += 1;
              world.cluster.down = looks > 1;
              return reader.listNodes();
            },
          };
        },
      });
    };

    for (const n of [1, 2, 3, 4]) {
      const outcome = succeeded(await crewOverFlakyCluster().runTick(tick(n)));
      expect(outcome.dropped.map(({ kind, subject, reason }) => [kind, subject, reason])).toEqual([
        ["node-not-ready", "node/pune-w-2", "unconfirmed"],
        ["node-not-ready", "node/pune-w-3", "unconfirmed"],
      ]);
      expect(outcome.uncheckedScopes).toEqual(["pune"]);
    }

    // Four ticks without the finding, and the issue is still open: unread is not healthy.
    expect(world.github.open().map((issue) => issue.number)).toContain(world.github.issues.find((issue) => issue.title === node.title)?.number);
    expect(titles().filter((title) => title.includes("pune-w-3"))).toEqual([]);
  });

  it("passes a scope whose first look was incomplete to the Clerk as unchecked", async () => {
    await crew().runTick(tick(0));
    const withoutToken = { ...world.options(), repoReader: undefined };

    for (const n of [1, 2, 3, 4]) {
      const outcome = succeeded(await buildCrew({ ...withoutToken, dataDir }).runTick(tick(n)));
      // The deploys are read through the same token: they are unread too.
      expect(outcome.uncheckedScopes).toEqual(["repo", "deploys"]);
    }

    expect(titles()).toContain(`CI failing: ci/${TRACKER_REPO}/main (repo)`);
    expect(logged("check.note").filter((line) => line.step === "repo-keeper")).toContainEqual(
      expect.objectContaining({ note: "repo not checked: no GitHub token (GITHUB_READ_TOKEN or GITHUB_TOKEN)" }),
    );
  });

  it("closes an issue after three ticks in which a complete check no longer finds the problem", async () => {
    await crew().runTick(tick(0));
    world.cluster.nodes = [];

    for (const n of [1, 2]) {
      await crew().runTick(tick(n));
      expect(titles()).toContain("Node not Ready: node/pune-w-2 (pune)");
    }
    const outcome = succeeded(await crew().runTick(tick(3)));

    expect(outcome.clerk.closed).toHaveLength(1);
    expect(titles()).not.toContain("Node not Ready: node/pune-w-2 (pune)");
  });
});

describe("history from earlier ticks", () => {
  function historyFiles(series: string): string[] {
    const dir = join(dataDir, "history", series);
    return existsSync(dir) ? readdirSync(dir) : [];
  }

  it("saves each tick's site and tracker measurements and the pods' restart counts under the data dir", async () => {
    world.cluster.pods = [pod("api-7d9f8b6c5-x2k4q", 3)];

    await crew().runTick(tick(0));

    expect(historyFiles("sites")).toEqual(["2026-12-18.jsonl"]);
    expect(historyFiles("tracker")).toEqual(["2026-12-18.jsonl"]);
    expect(historyFiles("restarts")).toEqual(["2026-12-18.jsonl"]);
    const saved = readFileSync(join(dataDir, "history", "restarts", "2026-12-18.jsonl"), "utf8").trim();
    // One line: the first look saves, the Verifier's second look does not.
    expect(saved.split("\n")).toHaveLength(1);
    expect(JSON.parse(saved)).toEqual({ timestamp: tick(0).now, cluster: "pune", counts: { "tracker/api-7d9f8b6c5-x2k4q/api": 3 } });
  });

  function pod(name: string, restartCount: number): FakeWorld["cluster"]["pods"][number] {
    return {
      // Older than an hour: its restarts in the last hour are only known from an earlier count.
      metadata: {
        name,
        namespace: "tracker",
        creationTimestamp: new Date(T0 - 5 * 24 * 3_600_000).toISOString(),
        labels: { "pod-template-hash": "7d9f8b6c5" },
        ownerReferences: [{ kind: "ReplicaSet", name: "api-7d9f8b6c5" }],
      },
      status: { phase: "Running", containerStatuses: [{ name: "api", ready: true, restartCount, state: {} }] },
    };
  }

  it("fires the restart rule for an old pod once a count from an hour ago is there", async () => {
    world.cluster.pods = [pod("api-7d9f8b6c5-x2k4q", 3)];
    expect(problems(succeeded(await crew().runTick(tick(0))).findings)).not.toContain("pod-restarts deployment/tracker/api");
    world.cluster.pods = [pod("api-7d9f8b6c5-x2k4q", 6)];
    expect(problems(succeeded(await crew().runTick(tick(1))).findings)).not.toContain("pod-restarts deployment/tracker/api");

    world.cluster.pods = [pod("api-7d9f8b6c5-x2k4q", 12)];
    const outcome = succeeded(await crew().runTick(tick(2)));

    // 12 now and 3 an hour ago, two ticks back: 9 restarts in the hour, over the limit of 5.
    const restarts = outcome.findings.find((finding) => finding.kind === "pod-restarts");
    expect(restarts).toMatchObject({ cluster: "pune", subject: "deployment/tracker/api", severity: "warning" });
    expect(restarts?.detail).toContain("9 restarts");
  });

  it("fires tracker-count-drop against the previous tick's count", async () => {
    await crew().runTick(tick(0));
    const all = world.tracker.periods.all;
    if (all !== undefined) {
      all.count = 2000;
    }

    const outcome = succeeded(await crew().runTick(tick(1)));

    const drop = outcome.findings.find((finding) => finding.kind === "tracker-count-drop");
    expect(drop?.detail).toContain(`fell from 3024 to 2000 (33.9%, limit 5%) since the tick at ${tick(0).now}`);
  });

  it("fires slow once five ticks have measured a site over the threshold", async () => {
    world.sites.answers.set("https://os.nstsdc.org", { status: 200, latencyMs: 4200 });

    for (const n of [0, 1, 2, 3]) {
      expect(problems(succeeded(await crew().runTick(tick(n))).findings)).not.toContain("slow site/os.nstsdc.org");
    }
    const outcome = succeeded(await crew().runTick(tick(4)));

    // The fake's clock is shared by the three probes of a tick, so the exact figure is not the point here.
    expect(outcome.findings.find((finding) => finding.kind === "slow")?.detail).toMatch(
      /^p95 latency \d{4} ms over the last 5 probes \(threshold 3000 ms\)/,
    );
  });

  it("prunes history older than 7 days when a tick opens", async () => {
    for (const series of ["sites", "tracker", "restarts"]) {
      mkdirSync(join(dataDir, "history", series), { recursive: true });
      writeFileSync(join(dataDir, "history", series, "2026-12-10.jsonl"), "\n");
      writeFileSync(join(dataDir, "history", series, "2026-12-11.jsonl"), "\n");
    }

    await crew().runTick(tick(0));

    // 18 Dec, 12:00: the 10th ended more than 7 days ago, the 11th did not.
    for (const series of ["sites", "tracker", "restarts"]) {
      expect(historyFiles(series)).toEqual(["2026-12-11.jsonl", "2026-12-18.jsonl"]);
    }
    expect(logged("tick.opened")[0]?.historyPruned).toEqual([
      "sites/2026-12-10.jsonl",
      "tracker/2026-12-10.jsonl",
      "restarts/2026-12-10.jsonl",
    ]);
  });
});

describe("a tick that is run again", () => {
  it("returns the finished tick's result and neither reads nor writes anything", async () => {
    const first = await crew().runTick(tick(0));
    const requests = world.github.requests.length;
    const lookups = world.repo.pullLists;

    const again = await crew().runTick(tick(0));

    expect(again.status).toBe("succeeded");
    expect(again.resumedFrom?.message).toMatch(/^resumed from checkpoint \S+ with nothing left to run$/);
    expect(again.outcome).toEqual(first.outcome);
    expect(world.github.requests).toHaveLength(requests);
    expect(world.repo.pullLists).toBe(lookups);
    expect(asked).toHaveLength(1);
  });

  it("starts the tick afresh when its checkpoint file is corrupt, and keeps the file in checkpoints/bad", async () => {
    await crew().runTick(tick(0));
    const file = checkpointFile(dataDir, tick(0).id);
    writeFileSync(file, '{"runId":"tick-2026');

    const result = await crew().runTick(tick(0));

    const outcome = succeeded(result);
    expect(result.resumedFrom).toBeUndefined();
    expect(result.quarantined).toMatch(/checkpoints\/bad\/tick-2026-12-18T12-00-00Z\.\S+\.json$/);
    expect(readdirSync(join(dataDir, "checkpoints", "bad"))).toHaveLength(1);
    expect(logged("checkpoint.quarantined")).toMatchObject([{ level: "error", runId: tick(0).id }]);
    // Same tick id, so the Clerk finds its issues and opens none again.
    expect(outcome.clerk.created).toEqual([]);
    expect(titles()).toHaveLength(5);
    expect(loadCheckpoint(file)?.checkpoint.phase).toBe("finished");
  });

  it("keeps the checkpoints of the last 10 earlier ticks and deletes the older ones", async () => {
    world.cluster.nodes = [];
    world.repo.pulls = [];
    world.repo.runs = [];
    world.tracker.healthy = true;

    for (let n = 0; n < 13; n += 1) {
      await crew(null).runTick(tick(n));
    }

    const kept = readdirSync(join(dataDir, "checkpoints")).sort();
    // The tick that just ran and the 10 before it.
    expect(kept).toEqual(Array.from({ length: 11 }, (_, index) => `${tick(index + 2).id}.json`));
    expect(logged("checkpoints.pruned").at(-1)?.deleted).toEqual([`${tick(1).id}.json`]);
  });
});

describe("the crew's parts", () => {
  it("has a Shift Lead and a Reporter with prompts from src/prompts, on the one model id and without tools", () => {
    expect(crewAgents.map((agent) => [agent.id, agent.model, agent.tools, agent.temperature])).toEqual([
      ["shift-lead", MODEL_ID, [], 0],
      ["reporter", MODEL_ID, [], 0],
    ]);
    for (const agent of crewAgents) {
      expect(agent.instructions).toBe(readFileSync(new URL(`../src/prompts/${agent.id}.md`, import.meta.url), "utf8").trim());
    }
  });

  it("names its steps as the plan does", () => {
    const { workflow } = crew();

    expect(workflow.nodes.map((node) => [node.id, node.kind])).toEqual([
      ["input", "input"],
      [STEPS.shiftLead, "tool"],
      [STEPS.clusterScout, "tool"],
      [STEPS.siteProber, "tool"],
      [STEPS.repoKeeper, "tool"],
      [STEPS.dataChecker, "tool"],
      [STEPS.sonarWatcher, "tool"],
      [STEPS.verifier, "tool"],
      [STEPS.triage, "agent"],
      [STEPS.clerk, "tool"],
      ["final", "output"],
    ]);
  });

  it("takes the model from MODEL_BASE_URL and MODEL_NAME, and runs without one when either is missing", () => {
    const env = { MODEL_BASE_URL: "http://ollama.team-memory:11434/v1", MODEL_NAME: "qwen2.5:7b" };

    expect(modelFromEnv(env)?.id).toBe(MODEL_ID);
    expect(modelFromEnv({ ...env, MODEL_API_KEY: "key-for-a-hosted-model" })?.id).toBe(MODEL_ID);
    expect(modelFromEnv({ MODEL_BASE_URL: env.MODEL_BASE_URL })).toBeUndefined();
    expect(modelFromEnv({ MODEL_NAME: env.MODEL_NAME, MODEL_BASE_URL: "  " })).toBeUndefined();
    expect(modelFromEnv({})).toBeUndefined();
  });

  it("asks for JSON mode for the Shift Lead only", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
      return Promise.resolve(
        Response.json({ id: "x", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] }),
      );
    });
    try {
      const model = modelFromEnv({ MODEL_BASE_URL: "http://ollama.test:11434/v1", MODEL_NAME: "qwen2.5:3b" });
      for (const agent of crewAgents) {
        await model?.generate({ agent, messages: [{ role: "system", content: agent.instructions }, { role: "user", content: "{}" }], tools: [] } as unknown as ModelRequest);
      }
    } finally {
      vi.unstubAllGlobals();
    }

    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ response_format: { type: "json_object" } });
    expect(bodies[1]?.response_format).toBeUndefined();
  });

  it("gives the model 300 seconds unless MODEL_TIMEOUT_SECONDS says otherwise", () => {
    expect(modelTimeoutMs({})).toBe(300_000);
    expect(modelTimeoutMs({ MODEL_TIMEOUT_SECONDS: "45" })).toBe(45_000);
    expect(modelTimeoutMs({ MODEL_TIMEOUT_SECONDS: "soon" })).toBe(300_000);
    expect(modelTimeoutMs({ MODEL_TIMEOUT_SECONDS: "-1" })).toBe(300_000);
  });

  it("builds a crew from an empty environment: no model and no tokens", () => {
    const built = crewFromEnv(world.config, { env: {}, dataDir, dryRun: true });

    expect(built.workflow.id).toBe("night-shift-tick");
    expect(world.config.issuesRepo).toBe(ISSUES_REPO);
  });
});

describe("the Reporter, run by the crew", () => {
  /** The last 12 hours up to tick `n`. */
  function upTo(n: number): ReportRequest {
    return reportNow(new Date(T0 + n * TICK_MS), world.config.schedule.timeZone);
  }

  /** A crew whose Shift Lead keeps every finding and whose Reporter answers with `report`. */
  function reporting(report: (prompt: string) => string | Error): Crew {
    return buildCrew({
      ...world.options(),
      dataDir,
      model: functionModel({
        id: MODEL_ID,
        respond: (request) => {
          asked.push(request);
          const content = request.messages.at(-1)?.content;
          return request.agent.id === "reporter" ? report(typeof content === "string" ? content : "") : keep(shownTo(request));
        },
      }),
    });
  }

  it("asks the Reporter's model once, outside the tick, and puts its sentences on top of the report", async () => {
    const night = reporting((prompt) => {
      const brief = JSON.parse(prompt) as { needsHuman: { count: number }; run: { ticks: number } };
      return `${String(brief.needsHuman.count)} problems need a human. Both of the ${String(brief.run.ticks)} ticks ran.`;
    });
    succeeded(await night.runTick(tick(0)));
    succeeded(await night.runTick(tick(1)));

    const result = await night.runReport(upTo(1));

    expect(result).toMatchObject({ date: "2026-12-18", summary: "model", outcome: "posted" });
    expect(result.text.split("\n")[8]).toBe("5 problems need a human. Both of the 2 ticks ran.");
    expect(asked.map((request) => request.agent.id)).toEqual(["shift-lead", "shift-lead", "reporter"]);
    expect(asked.at(-1)?.agent.instructions).toBe(readFileSync(new URL("../src/prompts/reporter.md", import.meta.url), "utf8").trim());
    expect(readFileSync(join(dataDir, "reports", "2026-12-18.md"), "utf8")).toBe(result.text);
    expect(world.github.issues.find((issue) => issue.title === "Morning report")?.comments).toEqual([result.text]);
    // The report is not a step of the tick: the tick's workflow is as it was.
    expect(night.workflow.nodes.map((node) => node.id)).not.toContain("summary");
  });

  it("writes the summary by code when the model mentions a number that is not in the facts", async () => {
    const night = reporting(() => "7 problems need a human and uptime was 99.99%.");
    succeeded(await night.runTick(tick(0)));

    const result = await night.runReport(upTo(0));

    expect(result).toMatchObject({ summary: "plain", summaryReason: "the answer mentions a number that is not in the facts: 7, 99.99", outcome: "posted" });
    expect(result.text.split("\n")[8]).toBe("5 problems need a person this morning (1 critical and 4 warnings): Node not Ready: node pune-w-2 and 4 more. The only tick ran to the end, and every site answered every probe.");
    expect(logged("reporter.summary_rejected")).toHaveLength(1);
  });

  it("writes the summary by code when the model cannot be reached, and says so in the log", async () => {
    const night = reporting(() => new Error("connect ECONNREFUSED"));
    succeeded(await night.runTick(tick(0)));

    const result = await night.runReport(upTo(0));

    expect(result).toMatchObject({ summary: "plain", summaryReason: "the model gave no answer (unreachable, timed out or failed)", outcome: "posted" });
    expect(logged("reporter.model_failed")).toMatchObject([{ level: "warn", status: "failed" }]);
    expect(logged("reporter.summary_unavailable")).toHaveLength(1);
  });

  it("writes the summary by code when there is no model, and asks nobody", async () => {
    const night = crew(null);
    succeeded(await night.runTick(tick(0)));

    const result = await night.runReport(upTo(0));

    expect(result).toMatchObject({ summary: "plain", summaryReason: "no model configured", outcome: "posted" });
    expect(result.text).toContain("- Model triage, ticks: off (no model configured)");
    expect(asked).toEqual([]);
  });

  it("logs the full report and posts nothing when the crew runs dry", async () => {
    const dry = buildCrew({ ...world.options(), github: undefined, dataDir });
    succeeded(await dry.runTick(tick(0)));

    const result = await dry.runReport(upTo(0));

    expect(result.outcome).toBe("dry-run");
    expect(logged("reporter.dry_run")).toMatchObject([{ repo: ISSUES_REPO, body: result.text }]);
    expect(result.text).toContain("1. **Node not Ready: node pune-w-2** (critical) · open since 18 Dec, 17:30 IST");
    expect(result.text).toContain("- Dry run: nothing was written to GitHub");
    expect(world.github.requests).toEqual([]);
  });
});

describe("the tracker diagnostics, run by the crew", () => {
  const REFRESH = { namespace: "opensource-tracker", name: "opensource-tracker-refresh" };
  const WORKFLOW = `workflow/${TRACKER_REPO}/Incremental Cache Refresh`;
  const SIX_MORE = [
    "deployment-degraded deployment/opensource-tracker/opensource-tracker",
    "github-rate-limited logs/opensource-tracker/app=opensource-tracker",
    "oom-killed pod/opensource-tracker/tracker-0",
    "refresh-cycle-stopped cronjob/opensource-tracker/opensource-tracker-refresh",
    `refresh-schedule-gap ${WORKFLOW}`,
    `refresh-trigger-failing ${WORKFLOW}`,
  ];

  /** The night of 17 Dec, all at once: the pod was killed for memory, the CronJob is suspended, GitHub limits the tracker, and the tunnel is down for the workflow. */
  function troubledWorld(): FakeWorld {
    const troubled = fakeWorld({ diagnostics: { cronJobs: [{ cluster: "pune", ...REFRESH }] } });
    troubled.cluster.deployments = [{ metadata: { name: "opensource-tracker", namespace: "opensource-tracker" }, spec: { replicas: 1 }, status: { replicas: 1 } }];
    troubled.cluster.cronJobs = [{ metadata: { ...REFRESH, creationTimestamp: new Date(T0 - 30 * 86_400_000).toISOString() }, spec: { suspend: true }, status: {} }];
    troubled.cluster.pods = [
      {
        metadata: { name: "tracker-0", namespace: "opensource-tracker", creationTimestamp: new Date(T0 - 2 * 86_400_000).toISOString() },
        status: {
          phase: "Running",
          conditions: [{ type: "Ready", status: "True" }],
          containerStatuses: [
            {
              name: "tracker",
              ready: true,
              restartCount: 1,
              state: {},
              lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: new Date(T0 - 3_600_000).toISOString() } },
            },
          ],
        },
      },
    ];
    troubled.cluster.logSignals = {
      pods: 1,
      containers: 1,
      unread: 0,
      lines: 2000,
      signals: [
        { name: "github-rate-limited", count: 9, firstAt: new Date(T0 - 1_500_000).toISOString(), lastAt: new Date(T0 - 60_000).toISOString() },
        { name: "store-write-failing", count: 0 },
      ],
    };
    troubled.repo.jobs.set(9001, [{ id: 71, name: "refresh", conclusion: "failure" }]);
    troubled.repo.jobLogs.set(71, { readable: true, evidence: { httpCodes: [530], cloudflare1033: false } });
    return troubled;
  }

  it("files one issue for each of them, next to the five the night already had", async () => {
    world = troubledWorld();

    const outcome = succeeded(await crew().runTick(tick(0)));

    expect(problems(outcome.findings)).toEqual([...FIVE_PROBLEMS, ...SIX_MORE].sort());
    expect(outcome.dropped).toEqual([]);
    expect(outcome.uncheckedScopes).toEqual([]);
    // The info finding (refresh-schedule-gap) is in the morning report's notes, not an issue; the Diagnostician
    // puts the stopped CronJob and the two stale caches under the node, so they are listed in its issue, not filed.
    expect(outcome.clerk.created).toHaveLength(7);
    expect(issueFor("Node not Ready").body).toContain("Refresh cycle stopped: cronjob/opensource-tracker/opensource-tracker-refresh (pune)");
    expect(issueFor("Refresh trigger failing").body).toContain("Cause: tunnel down (Cloudflare could not reach the tracker), HTTP 530");
    expect(world.github.open().some((issue) => issue.title.startsWith("Refresh schedule gap"))).toBe(false);
    expect(issueFor("GitHub rate limit in the logs").body).toContain("9 log lines in the last 30 min matched github-rate-limited");
    expect(world.github.unexpected).toEqual([]);
  });

  it("asks for the log signals of the configured pods once per look, with the configured patterns", async () => {
    world = troubledWorld();

    await crew().runTick(tick(0));

    const request = {
      namespace: "opensource-tracker",
      labelSelector: "app=opensource-tracker",
      patterns: [
        { name: "github-rate-limited", contains: ["GitHub API rate limit exceeded", "Secondary rate limit", "GraphQL rate limit exhausted"] },
        { name: "store-write-failing", contains: ["other side closed", "SummaryCacheWriteError", "StoreUnavailableError"] },
      ],
    };
    // The check's look, and the Verifier's second look at the cluster.
    expect(world.cluster.logReads).toEqual([request, request]);
  });

  it("drops a log signal that the Verifier's second look no longer counts", async () => {
    world = troubledWorld();
    // The second request is the Verifier's: by then the lines have left the 30-minute window.
    world.cluster.beforeLogs = (read) => {
      if (read === 2) {
        world.cluster.logSignals = { ...world.cluster.logSignals, signals: [] };
      }
    };

    const outcome = succeeded(await crew().runTick(tick(0)));

    expect(outcome.dropped.map((drop) => `${drop.kind} ${drop.reason}`)).toEqual(["github-rate-limited not-reproduced"]);
    expect(problems(outcome.findings)).not.toContain("github-rate-limited logs/opensource-tracker/app=opensource-tracker");
  });

  it("gives each cluster the entries that name it and the ones that name none", () => {
    const config = parseConfig({
      clusters: [
        { name: "pune", kubeconfig: "/secrets/pune.kubeconfig" },
        { name: "rishihood", kubeconfig: "/secrets/rishihood.kubeconfig" },
      ],
      urls: ["https://os.nstsdc.org"],
      repo: TRACKER_REPO,
      diagnostics: {
        cronJobs: [{ cluster: "pune", ...REFRESH }, { namespace: "ops", name: "backup" }],
        logs: {
          selectors: [
            { cluster: "pune", namespace: "opensource-tracker", labelSelector: "app=opensource-tracker" },
            { namespace: "ops", labelSelector: "app=backup" },
          ],
          patterns: { "db-down": ["ECONNREFUSED"] },
        },
      },
    });
    const patterns = [{ name: "db-down", contains: ["ECONNREFUSED"] }];

    expect(diagnosticsOf(config.diagnostics, "pune")).toEqual({
      cronJobs: [
        { ...REFRESH, required: true },
        { namespace: "ops", name: "backup", required: false },
      ],
      logSignals: {
        selectors: [
          { namespace: "opensource-tracker", labelSelector: "app=opensource-tracker" },
          { namespace: "ops", labelSelector: "app=backup" },
        ],
        patterns,
      },
    });
    expect(diagnosticsOf(config.diagnostics, "rishihood")).toEqual({
      cronJobs: [{ namespace: "ops", name: "backup", required: false }],
      logSignals: { selectors: [{ namespace: "ops", labelSelector: "app=backup" }], patterns },
    });
  });
});

describe("the SonarQube Watcher in the tick", () => {
  const project = { key: "saiudayagiri_nst-night-shift", branch: "main", repo: "saiudayagiri/nst-night-shift" };
  const gateBody = { projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "45.2" }] } };

  function sonarCrew(gate: unknown, status = 200): { crew: Crew; urls: string[] } {
    const urls: string[] = [];
    const base = world.options();
    const built = buildCrew({
      ...base,
      config: { ...base.config, sonarProjects: [project] },
      dataDir,
      model: undefined,
      sonarFetch: (url) => {
        urls.push(url);
        const body = url.includes("project_status")
          ? gate
          : url.includes("issues/search")
            ? { total: 0, issues: [] }
            : { component: { measures: [{ metric: "coverage", value: "45.2" }, { metric: "bugs", value: "0" }] } };
        return Promise.resolve({ status, json: () => Promise.resolve(body) });
      },
    });
    return { crew: built, urls };
  }

  it("files a failed quality gate at once, with the runbook, and saves the reading for the report", async () => {
    const { crew: built, urls } = sonarCrew(gateBody);
    const outcome = succeeded(await built.runTick(tick(0)));

    expect(problems(outcome.findings)).toContain(`sonar-gate-failed sonar/${project.key}`);
    expect(urls.every((url) => url.startsWith("https://sonarcloud.io/api/"))).toBe(true);
    const body = issueFor("Quality gate failed").body;
    expect(body).toContain("new_coverage is 45.2, needs at least 80");
    expect(body).toContain("**Fix**");
    expect(readFileSync(join(dataDir, "sonar", "latest.json"), "utf8")).toContain('"gate": "ERROR"');
  });

  it("marks the scope unchecked when SonarCloud cannot be read, and files nothing for it", async () => {
    const { crew: built } = sonarCrew({}, 503);
    const outcome = succeeded(await built.runTick(tick(0)));

    expect(outcome.uncheckedScopes).toContain("sonar");
    expect(problems(outcome.findings).filter((line) => line.startsWith("sonar-gate-failed"))).toEqual([]);
  });
});

describe("the triage guard in the tick", () => {
  it("drops an ungrounded likely cause and logs triage.cause_dropped with the reason, not the text", async () => {
    const outcome = succeeded(
      await crew((shown) =>
        JSON.stringify({
          findings: shown.map(({ id, severity, kind }) =>
            kind === "node-not-ready" ? { id, severity, likelyCause: "Likely a bug in the cache refresh workflow." } : { id, severity },
          ),
        }),
      ).runTick(tick(0)),
    );

    expect(outcome.triage).toMatchObject({ status: "applied", causes: 0 });
    expect(outcome.findings.every((finding) => finding.likelyCause === undefined)).toBe(true);
    const dropped = logged("triage.cause_dropped");
    expect(dropped).toMatchObject([{ kind: "node-not-ready", reason: "names another system (cache refresh)" }]);
    expect(JSON.stringify(dropped)).not.toContain("Likely a bug");
  });
});

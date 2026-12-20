import type { SiteFetch, SiteProbeOptions, SiteResponse } from "../../src/checks/sites.ts";
import type { TrackerFetch } from "../../src/checks/tracker.ts";
import { parseConfig, type Config } from "../../src/config.ts";
import type { CrewOptions } from "../../src/crew.ts";
import { githubIssues } from "../../src/tools/github.ts";
import type { CommitInfo, DependabotAnswer, JobLogAnswer, PullRequest, RepoReader, Review, WorkflowJob, WorkflowRun } from "../../src/tools/github-read.ts";
import {
  ClusterUnreachableError,
  type ClusterReader,
  type LogSignalRequest,
  type LogSignals,
  type RawCronJob,
  type RawDeployment,
  type RawEvent,
  type RawJob,
  type RawNode,
  type RawPod,
} from "../../src/tools/k8s.ts";
import { fakeGitHub, type FakeGitHub } from "./fake-github.ts";

/**
 * Everything a tick reads and writes, in memory: one cluster, three sites, the tracker repo, the
 * tracker and the issues repo. The crew runs over it with its real checks, its real Clerk and the
 * real GitHub client. Every part can be changed between two ticks, or between the two looks of one.
 *
 * As it starts, it shows the night of 18 Dec 2026 plus one node that is down:
 *
 * - `pune`: node `pune-w-2` is not Ready (critical).
 * - the sites all answer 200.
 * - the tracker repo: pull requests #101 and #102 have waited 9 and 5 days, and the "Incremental
 *   Cache Refresh" workflow fails on main.
 * - the tracker: the caches of `all` and `month` are 49 hours old, `week` is fresh.
 *
 * That is 6 candidates and, after the Verifier and the grouping, 5 Findings.
 *
 * The tracker diagnostics of task 10a find nothing here: the cluster has no Deployment and no
 * CronJob, its logs match no pattern, and the refresh workflow is not diagnosed
 * (`diagnostics.refreshWorkflow` is null). `fakeWorld({ diagnostics })` turns them on.
 *
 * This file has no test framework in it: the crash test's child process loads it too.
 */

export const TRACKER_REPO = "nst-sdc/Open-Source-Tracker-NST";
export const ISSUES_REPO = "saiudayagiri/nst-night-shift";
export const SITE_URLS = ["https://os.nstsdc.org", "https://cluster.nstsdc.org", "https://memory.airis.org.in"];
/**
 * The config of the world, as a test writes it to a file for `main`. The refresh workflow is not
 * diagnosed (task 10a): the night stays the five problems that the tests of the loop, the report
 * and the crash count on. `fakeWorld({ diagnostics })` builds a world that does diagnose it.
 */
export const WORLD_CONFIG = {
  clusters: [{ name: "pune", kubeconfig: "/secrets/pune.kubeconfig" }],
  urls: SITE_URLS,
  repo: TRACKER_REPO,
  issuesRepo: ISSUES_REPO,
  diagnostics: { refreshWorkflow: null },
};
/** The time of the first tick the tests run. */
export const T0 = Date.parse("2026-12-18T12:00:00.000Z");
export const TICK_MS = 30 * 60_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface SiteAnswer {
  readonly status: number;
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** What the prober's clock adds while this answer is on its way. Default: 120 ms. */
  readonly latencyMs?: number;
}

export interface FakeCluster {
  nodes: RawNode[];
  pods: RawPod[];
  events: RawEvent[];
  deployments: RawDeployment[];
  cronJobs: RawCronJob[];
  jobs: RawJob[];
  /** What the pods' logs count to, whatever the selector. */
  logSignals: LogSignals;
  /** Every request to count log lines, in order. */
  readonly logReads: LogSignalRequest[];
  /** Runs before the log lines are counted, with the number of the request, from 1. */
  beforeLogs: ((read: number) => void) | undefined;
  /** Set to make every read fail the way a cluster that is down does. */
  down: boolean;
  /** How often the pods were listed: once per look. */
  podLists: number;
}

export interface FakeSites {
  /** The answer of each URL. A function gets the number of the request to that URL, from 1. An Error plays no answer at all. */
  readonly answers: Map<string, SiteAnswer | Error | ((request: number) => SiteAnswer | Error)>;
  /** Every URL requested, in order. */
  readonly requests: string[];
}

export interface FakeRepo {
  pulls: PullRequest[];
  /** The reviews of each pull request by number. None: nobody has reviewed it. */
  readonly reviews: Map<number, Review[]>;
  runs: WorkflowRun[];
  /** The jobs of each run by its id. None: the run lists no job. */
  readonly jobs: Map<number, WorkflowJob[]>;
  /** What each job's log shows, by the job's id. None: the log cannot be read (HTTP 404). */
  readonly jobLogs: Map<number, JobLogAnswer>;
  alerts: DependabotAnswer;
  /** Commits by sha; `main` is `tip`. None by default: no deploy can be traced. */
  readonly commits: Map<string, CommitInfo>;
  tip: string | undefined;
  /** File contents by `<ref>:<path>`. */
  readonly files: Map<string, string>;
  /** How often the open pull requests were listed: once per look. */
  pullLists: number;
  /** Runs before the pull requests are listed, with the number of the listing, from 1. */
  beforePulls: ((listing: number) => Promise<void> | void) | undefined;
}

export interface FakeTrackerSite {
  healthy: boolean;
  /** `cachedAt` and `count` of each period. */
  readonly periods: Record<string, { cachedAt: string | null; count: number }>;
  /** `GET /api/health`, … in order. */
  readonly requests: string[];
}

export interface FakeWorld {
  readonly config: Config;
  readonly github: FakeGitHub;
  readonly cluster: FakeCluster;
  readonly sites: FakeSites;
  readonly repo: FakeRepo;
  readonly tracker: FakeTrackerSite;
  /** What a process builds its crew from: fresh clients over the same world. The model is the caller's. */
  options(): Omit<CrewOptions, "model" | "dataDir" | "log">;
}

function ago(ms: number): string {
  return new Date(T0 - ms).toISOString();
}

function run(id: number, workflow: string, conclusion: string): WorkflowRun {
  return {
    id,
    workflow,
    workflowId: id,
    event: "schedule",
    status: "completed",
    conclusion,
    createdAt: ago(HOUR_MS),
    url: `https://github.com/${TRACKER_REPO}/actions/runs/${String(id)}`,
    headRepo: TRACKER_REPO,
  };
}

export function fakeWorld(overrides: { readonly diagnostics?: unknown } = {}): FakeWorld {
  const config = parseConfig({ ...WORLD_CONFIG, diagnostics: overrides.diagnostics ?? WORLD_CONFIG.diagnostics });
  const github = fakeGitHub({ repo: ISSUES_REPO });
  let githubClock = T0;

  const cluster: FakeCluster = {
    nodes: [
      { metadata: { name: "pune-w-1" }, status: { conditions: [{ type: "Ready", status: "True" }] } },
      {
        metadata: { name: "pune-w-2" },
        status: { conditions: [{ type: "Ready", status: "Unknown", reason: "NodeStatusUnknown", message: "Kubelet stopped posting node status." }] },
      },
    ],
    pods: [],
    events: [],
    deployments: [],
    cronJobs: [],
    jobs: [],
    logSignals: { pods: 0, containers: 0, unread: 0, lines: 0, signals: [] },
    logReads: [],
    beforeLogs: undefined,
    down: false,
    podLists: 0,
  };
  const read = <T>(what: string, list: () => T[]): Promise<T[]> =>
    cluster.down ? Promise.reject(new ClusterUnreachableError(what, "ECONNREFUSED")) : Promise.resolve(list());
  const clusterReader: ClusterReader = {
    listNodes: () => read("list nodes", () => cluster.nodes),
    listPods: () => {
      cluster.podLists += 1;
      return read("list pods", () => cluster.pods);
    },
    listEvents: () => read("list events", () => cluster.events),
    listPVCs: () => read("list pvcs", () => []),
    listIngressTLS: () => read("list ingresses", () => []),
    listDeployments: () => read("list deployments", () => cluster.deployments),
    listCronJobs: () => read("list cronjobs", () => cluster.cronJobs),
    listJobs: () => read("list jobs", () => cluster.jobs),
    readLogSignals: (request) => {
      cluster.logReads.push(request);
      cluster.beforeLogs?.(cluster.logReads.length);
      return cluster.down ? Promise.reject(new ClusterUnreachableError("list pods for logs", "ECONNREFUSED")) : Promise.resolve(cluster.logSignals);
    },
  };

  const sites: FakeSites = { answers: new Map(), requests: [] };
  const siteFetch: SiteFetch = (url) => {
    sites.requests.push(url);
    const configured = sites.answers.get(url) ?? { status: 200, body: "ok" };
    const answer = typeof configured === "function" ? configured(sites.requests.filter((requested) => requested === url).length) : configured;
    if (answer instanceof Error) {
      return Promise.reject(answer);
    }
    siteClock += answer.latencyMs ?? 120;
    const headers = new Map(Object.entries(answer.headers ?? {}));
    const response: SiteResponse = {
      status: answer.status,
      headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
      text: () => Promise.resolve(answer.body ?? ""),
    };
    return Promise.resolve(response);
  };
  let siteClock = 0;
  const siteProbe: SiteProbeOptions = {
    fetch: siteFetch,
    tlsProbe: () => Promise.resolve({ validTo: new Date(T0 + 200 * DAY_MS).toISOString() }),
    clock: () => siteClock,
    retryDelayMs: 0,
  };

  const repo: FakeRepo = {
    pulls: [
      { number: 101, title: "Add a weekly leaderboard filter", author: "octo-student", draft: false, createdAt: ago(9 * DAY_MS + HOUR_MS) },
      { number: 102, title: "Fix the streak count", author: "second-student", draft: false, createdAt: ago(5 * DAY_MS + HOUR_MS) },
    ],
    reviews: new Map(),
    runs: [run(9001, "Incremental Cache Refresh", "failure"), run(9002, "CI", "success")],
    jobs: new Map(),
    jobLogs: new Map(),
    alerts: { readable: false, reason: "HTTP 403" },
    commits: new Map(),
    tip: undefined,
    files: new Map(),
    pullLists: 0,
    beforePulls: undefined,
  };
  const repoReader: RepoReader = {
    repo: TRACKER_REPO,
    async listOpenPulls() {
      repo.pullLists += 1;
      await repo.beforePulls?.(repo.pullLists);
      return repo.pulls;
    },
    listReviews: (number) => Promise.resolve(repo.reviews.get(number) ?? []),
    listRuns: () => Promise.resolve(repo.runs),
    listRunJobs: (runId) => Promise.resolve(repo.jobs.get(runId) ?? []),
    readJobLog: (jobId) => Promise.resolve(repo.jobLogs.get(jobId) ?? { readable: false, reason: "HTTP 404" }),
    listDependabotAlerts: () => Promise.resolve(repo.alerts),
    getCommit: (ref) => Promise.resolve(repo.commits.get(ref === "main" ? (repo.tip ?? "") : ref)),
    readFile: (path, ref) => Promise.resolve(repo.files.get(`${ref}:${path}`)),
    rateLimit: () => undefined,
  };

  const tracker: FakeTrackerSite = {
    healthy: true,
    periods: {
      all: { cachedAt: ago(49 * HOUR_MS), count: 3024 },
      week: { cachedAt: ago(HOUR_MS / 2), count: 412 },
      month: { cachedAt: ago(49 * HOUR_MS), count: 1290 },
    },
    requests: [],
  };
  const trackerFetch: TrackerFetch = (url, init) => {
    const { pathname, searchParams } = new URL(url);
    tracker.requests.push(`${init.method} ${pathname}${searchParams.size > 0 ? `?${searchParams.toString()}` : ""}`);
    if (pathname === "/api/health") {
      return Promise.resolve({ status: tracker.healthy ? 200 : 503, json: () => Promise.resolve({ ok: tracker.healthy }) });
    }
    const period = tracker.periods[searchParams.get("period") ?? ""];
    return Promise.resolve(
      period === undefined
        ? { status: 404, json: () => Promise.resolve({ error: "unknown period" }) }
        : { status: 200, json: () => Promise.resolve({ ...period, fresh: false }) },
    );
  };

  return {
    config,
    github,
    cluster,
    sites,
    repo,
    tracker,
    options: () => ({
      config,
      // The run log is stamped with the world's time, so no test depends on today's date.
      now: () => new Date(T0),
      // These tests are about what is filed, not about the waiting: one tick is enough for a warning.
      clerkRules: { openAfterPresentTicks: 1, commentAfterSeverityTicks: 1 },
      clusterReader: () => clusterReader,
      siteProbe,
      repoReader,
      trackerFetch,
      github: githubIssues({
        repo: ISSUES_REPO,
        token: "test-token",
        fetch: github.fetch,
        // The client keeps a second between two writes: here that second passes at once.
        now: () => githubClock,
        sleep: (ms) => {
          githubClock += ms;
          return Promise.resolve();
        },
      }),
    }),
  };
}

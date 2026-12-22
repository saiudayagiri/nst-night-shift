import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { p95 } from "../checks/sites.ts";
import type { SonarProjectStatus } from "../checks/sonar.ts";
import type { Config, JourneyConfig } from "../config.ts";
import { deploysBetween, type DeployLine } from "../deploy-state.ts";
import { journeyHost, journeyLines, percentile, readJourneys, slowestHour, type JourneyLine, type JourneySample, type SlowestHour } from "../journeys.ts";
import { usefulWhy } from "../findings.ts";
import { placeOf, subjectHost, withNamespace, type Place } from "../runbook-place.ts";
import { fileHistory, HISTORY_KEEP_DAYS, type History } from "../history.ts";
import { readSonarStatuses } from "../sonar-state.ts";
import { readRunLog, type RunLog, type RunLogLine } from "../log.ts";
import { FIX_LABEL, readGateMarker, readPrMarker } from "../fixer/marker.ts";
import {
  DEFAULT_PERSONAL_NAMESPACE_PATTERNS,
  DEFAULT_PERSONAL_WORKLOAD_NAMESPACES,
  quoteIssueTitle,
  scrubbedIssues,
  scrubContextOf,
  scrubPublic,
  withRememberedNames,
  type ScrubContext,
} from "../scrub.ts";
import { GitHubError, type GitHubIssues } from "../tools/github.ts";
import type { FixerPull, FixerPullReader } from "../tools/github-read.ts";
import { assertInside, safePath } from "../paths.ts";
import { ClerkStateError, fileClerkStore, kindTitle, knownKinds, NIGHT_SHIFT_LABEL, NIGHT_SHIFT_LABEL_SPEC, runbookOf, type ClerkState, type ClerkStore } from "./clerk.ts";

/**
 * The Reporter. Once a morning it writes `<dataDir>/reports/YYYY-MM-DD.md` about the night and
 * posts the same text as a comment on the "Morning report" issue.
 *
 * Code gathers the facts and counts: the ticks from the run log, the uptime, latency and cache
 * ages from the history, the open issues from the Clerk's state. Code also writes every list and
 * the table. The model writes the two or three sentences on top and nothing else, and its text is
 * used only when every number in it is one of the facts. With no model, or an answer that fails
 * that check, the sentences are written by code too.
 *
 * Nothing here pushes to git. The only writes are the markdown file and, through the Clerk's
 * GitHub client, the one issue and one comment a day. A report that is run again after a crash
 * posts the file that is already on disk, and finds its own comment by a hidden line with the date.
 *
 * Hard limit 4: the report shows issue titles, hosts, cluster and period names, counts and times.
 * It never shows the detail of a finding, which is where a pull request's title and its author's
 * login are, and e-mail addresses are taken out of whatever it does show.
 */

/** The hidden line the "Morning report" issue is found by. */
export const MORNING_REPORT_MARKER = "<!-- night-shift:morning-report -->";
export const MORNING_REPORT_TITLE = "Morning report";
/** What a report covers when there is no earlier one to start from, and what `--report-now` covers. */
export const DEFAULT_WINDOW_HOURS = 12;
/** A model's summary that is longer than this is not a summary. */
export const MAX_SUMMARY_CHARS = 500;
/** Open issues listed one by one. The rest are counted. */
const MAX_LISTED = 10;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const EMAIL = /[\w.+-]{1,256}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,16}/g;

/** The hidden line a report's comment is found by: one comment per date. */
export function reportMarker(date: string): string {
  return `<!-- night-shift:report ${date} -->`;
}

// --- what a report is asked for ---

/** One report: its date names the file and the comment, and the window is what it covers. */
export interface ReportRequest {
  /** `YYYY-MM-DD`, the day the window ends on in the schedule's time zone. */
  readonly date: string;
  /** ISO time. Ticks after this one are covered. */
  readonly from: string;
  /** ISO time. The last tick covered: the one the report is written at. */
  readonly to: string;
}

// --- the facts ---

export interface IssueLink {
  readonly number: number;
  readonly url: string;
}

export interface OpenProblem {
  /** The problem's fingerprint, and the fingerprint of the root of its cause chain (the Diagnostician's) when known. */
  readonly fingerprint?: string;
  readonly root?: string;
  readonly severity: "critical" | "warning";
  readonly title: string;
  /** The finding behind it, when the run log still has it (or the title says it). */
  readonly kind?: string;
  readonly scope?: string;
  readonly subject?: string;
  /** The Diagnostician's one line on why it happens. */
  readonly why?: string;
  /** Id of the system it belongs to (`SystemFacts.id`). */
  readonly system: string;
  /** What is wrong in human words: the kind of problem and the subject's label. */
  readonly what: string;
  /** Undefined after a dry-run night: no issue was opened. */
  readonly issue?: IssueLink;
  /** ISO time the problem was first seen. Null when nothing kept it. */
  readonly since: string | null;
  /** ISO time of the last tick that saw the problem, from Night Shift's own ticks. Undefined when no stored tick did. */
  readonly lastSeen?: string;
  /** First seen, by Night Shift's own ticks, inside the window (and not by the first tick it ever stored). */
  readonly newTonight: boolean;
  /**
   * Ticks in a row that did not see the problem any more. The Clerk closes the issue at three, so
   * one or two here means it is probably on its way out. Left out when the last tick saw it.
   */
  readonly absentTicks?: number;
}

export interface FixedProblem {
  readonly fingerprint: string;
  readonly title: string;
  readonly system: string;
  readonly what: string;
  readonly issue: IssueLink;
  readonly scope?: string;
  /** ISO times of the ticks that opened and closed the issue. */
  readonly opened: string;
  readonly closed: string;
}

export interface SiteStat {
  readonly url: string;
  /** The config's label for the site, or its host (and path). */
  readonly label: string;
  readonly probes: number;
  /** Probes the site answered with a status under 500. */
  readonly up: number;
  /** Null when the site was not probed in the window. */
  readonly uptimePercent: number | null;
  /** The 95th percentile of the answered probes' latency. Null when none was answered. */
  readonly p95Ms: number | null;
}

export interface ClusterStat {
  readonly cluster: string;
  /** Ticks that finished with every read of the cluster answered. */
  readonly readOk: number;
  readonly ticks: number;
}

export interface CacheStat {
  readonly period: string;
  /** ISO time the tracker last rebuilt the period's cache. Null when it has none, or was not read. */
  readonly cachedAt: string | null;
  /** The cache's age at the end of the window, in whole minutes. */
  readonly ageMinutes: number | null;
  /** ISO time of the tick that read it last. Null when no tick of the window read it. */
  readonly readAt: string | null;
}

export interface NightRun {
  /** Ticks that started in the window. */
  readonly ticks: number;
  readonly done: number;
  readonly failed: number;
  /** Started and neither finished nor failed: cut off and given up, or still running. */
  readonly unfinished: number;
  /** Times a process picked up a tick that an earlier process had left unfinished. */
  readonly resumes: number;
  readonly verifierDrops: number;
  readonly triage: {
    /** Whether a model was configured in the last tick. */
    readonly on: boolean;
    readonly applied: number;
    /** Ticks in which the model's answer was applied for the findings it covered only. */
    readonly partial: number;
    readonly rejected: number;
    readonly unavailable: number;
  };
  /** The last tick wrote nothing to GitHub. */
  readonly dryRun: boolean;
  /** Ticks in which the Clerk could not list the issues or a write failed. */
  readonly clerkTroubles: number;
  /** ISO times of the first and the last tick. Null when no tick ran. */
  readonly firstTick: string | null;
  readonly lastTick: string | null;
}

export type Status = "ok" | "warn" | "down";

/** One of the things the report is about, with what was measured for it. */
export interface SystemFacts {
  readonly id: string;
  readonly name: string;
  readonly status: Status;
  /** `slow 3h`, `down all night`: empty when the status is ok. */
  readonly note: string;
  readonly sites: readonly SiteStat[];
  readonly journeys: readonly (JourneyLine & { readonly label: string })[];
  /** Hours of the window in which a journey's p95 was over its limit. */
  readonly slowHours: number;
  /** The cluster's reads, for a cluster. */
  readonly cluster?: ClusterStat;
  readonly caches: readonly CacheStat[];
  /** Times the tracker's caches were rebuilt in the window, from the cache times the ticks read. Undefined without readings. */
  readonly refreshRuns?: number;
  /** Ticks that saw GitHub's rate limit in the tracker's logs. */
  readonly rateLimitTicks: number;
  readonly deploys: readonly DeployLine[];
  /** Pull requests waiting for a first review, as the last tick saw them. Undefined: no tick saw the check. */
  readonly prsWaiting?: number;
  /** The SonarCloud projects as the last tick read them. Only for the repo system; undefined without any. */
  readonly quality?: readonly SonarProjectStatus[];
  /** Student runs, as counts of ticks that saw stopped and waiting runs. Only for the student runs system. */
  readonly runs?: { readonly stoppedTicks: number; readonly waitingTicks: number };
}

/** One of the (at most 3) things to do first: an open root problem. */
export interface ActionItem {
  readonly problem: OpenProblem;
  /** Open problems it explains, not counting itself. */
  readonly symptoms: number;
  /** The runbook's first line, plain words. */
  readonly meaning?: string;
  /** The first command of the runbook's Check. */
  readonly command?: string;
  /** How to get a shell, when the config says. */
  readonly access?: string;
}

/** An incident as the chart draws it. */
export interface Incident {
  readonly system: string;
  readonly what: string;
  readonly state: "critical" | "warning" | "fixed";
  /** ISO times, cut to the window. */
  readonly start: string;
  readonly end: string;
}

/** What a night leaves behind for the next report to compare with: `reports/YYYY-MM-DD.json`. */
export const reportSummarySchema = z.object({
  version: z.literal(1),
  date: z.string(),
  open: z.array(z.object({ key: z.string(), what: z.string(), severity: z.enum(["critical", "warning"]), issue: z.number().optional(), url: z.string().optional() })),
  systems: z.record(z.string(), z.enum(["ok", "warn", "down"])).default({}),
});
export type ReportSummary = z.infer<typeof reportSummarySchema>;

export interface Comparison {
  /** The date of the report compared with. */
  readonly since: string;
  readonly added: ReportSummary["open"];
  readonly fixed: ReportSummary["open"];
  readonly worse: ReportSummary["open"];
  readonly still: ReportSummary["open"];
}

/** Everything a report says, as plain JSON. Code computed every number in it. */
/** What became of one Fixer pull request, from its labels, its state and the hidden markers in its body. */
export type FixerOutcome = "merged" | "ready" | "waiting" | "needs-human" | "closed";

export interface FixerLine {
  /** `owner/name`. */
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly outcome: FixerOutcome;
  /** The gate passed (a merge by a person says nothing about it: false). */
  readonly gatePassed: boolean;
  /** The SonarQube rule, `unknown` when the body has no marker. */
  readonly rule: string;
  /** The Tirion session id. */
  readonly session: string;
  readonly attempt: number;
  /** The failed conditions of a PR that needs a human. */
  readonly conditions: readonly string[];
}

export interface FixerFacts {
  readonly lines: readonly FixerLine[];
}

/** The line for one pull request. A PR without the gate marker has not been judged yet: it waits. */
export function fixerLineOf(repo: string, pull: FixerPull): FixerLine {
  const marker = readPrMarker(pull.body);
  const gate = readGateMarker(pull.body);
  const base = { repo, number: pull.number, url: pull.url, rule: marker?.rule ?? "unknown", session: marker?.session ?? "unknown", attempt: gate?.attempt ?? marker?.attempt ?? 1 };
  if (pull.accepted) {
    return { ...base, outcome: "merged", gatePassed: gate?.result === "passed" || gate?.result === "ready", conditions: [] };
  }
  if (pull.state === "closed") {
    return gate?.result === "closed"
      ? { ...base, outcome: "needs-human", gatePassed: false, conditions: gate.conditions }
      : { ...base, outcome: "closed", gatePassed: false, conditions: [] };
  }
  return { ...base, outcome: gate?.result === "ready" ? "ready" : "waiting", gatePassed: gate?.result === "ready", conditions: [] };
}

export interface NightFacts {
  readonly date: string;
  readonly from: string;
  readonly to: string;
  readonly timeZone: string;
  /** The repo the report is posted in. A deploy of this repo names its pull request as `#12`, which GitHub links. */
  readonly issuesRepo?: string | undefined;
  /** Open critical and warning issues, critical first, then the oldest first. */
  readonly needsHuman: readonly OpenProblem[];
  /** Open issues that a person acknowledged with the `night-shift:ack` label and that have not got worse. */
  readonly acknowledged: readonly OpenProblem[];
  /** Info findings of the last tick, one line each: they never become issues. */
  readonly notes: readonly string[];
  /** Issues that were opened and closed again inside the window. */
  readonly fixedItself: readonly FixedProblem[];
  readonly sites: readonly SiteStat[];
  readonly clusters: readonly ClusterStat[];
  readonly caches: readonly CacheStat[];
  /** Deploys whose roll-out commit is in the window, oldest first, clean ones too. */
  readonly deploys: readonly DeployLine[];
  /** The timed user journeys that have samples in the window (Task 10e). */
  readonly slowRequests: readonly JourneyLine[];
  /** The hour of the window in which a journey was slowest. */
  readonly slowestHour?: SlowestHour | undefined;
  readonly run: NightRun;
  readonly systems: readonly SystemFacts[];
  /** Open issues of a scope this deployment does not check: another copy of Night Shift filed them. Not in the lists above. */
  readonly foreign?: number;
  /** At most 3 open root problems, most urgent first. */
  readonly actions: readonly ActionItem[];
  /** Open and fixed incidents, for the chart, in the order the chart lists them (most urgent first). */
  readonly incidents: readonly Incident[];
  /** Against the report before this one. Undefined when there is none. */
  readonly comparison?: Comparison | undefined;
  /** The Fixer's pull requests updated in the window. Undefined when there were none. */
  readonly fixer?: FixerFacts | undefined;
}

// --- reading the run log ---

const findingLineSchema = z.object({
  fingerprint: z.string(),
  scope: z.string(),
  kind: z.string(),
  severity: z.string(),
  subject: z.string(),
  root: z.string().optional(),
  why: z.string().optional(),
  /** Pull requests a review finding stands for. */
  prs: z.number().optional(),
});

/** The part of a `tick.finished` line the report counts from. */
const finishedSchema = z.object({
  findings: z.array(findingLineSchema).default([]),
  dropped: z.number().default(0),
  uncheckedScopes: z.array(z.string()).default([]),
  triage: z.object({ status: z.string() }).optional(),
  clerk: z.object({ mode: z.string(), ok: z.boolean(), errors: z.number() }).optional(),
});

const issueLineSchema = z.object({ fingerprint: z.string(), number: z.number(), url: z.string(), title: z.string().optional(), reason: z.string().optional() });

interface TickSeen {
  readonly id: string;
  /** The tick's time in epoch milliseconds. */
  readonly now: number;
  status: "succeeded" | "failed" | undefined;
  resumes: number;
  finished: z.infer<typeof finishedSchema> | undefined;
}

interface IssueEvent {
  readonly tick: TickSeen;
  readonly fingerprint: string;
  readonly number: number;
  readonly url: string;
  readonly title: string | undefined;
}

interface NightLog {
  /** The ticks of the window, oldest first. */
  readonly ticks: readonly TickSeen[];
  readonly opened: readonly IssueEvent[];
  /** Closed because the problem was absent, not as a duplicate. */
  readonly closed: readonly IssueEvent[];
  /** The titles a dry run logged, by tick id and fingerprint. */
  readonly dryTitles: ReadonlyMap<string, string>;
  /** What the last `tick.opened` line said about the model. Undefined when there is none. */
  readonly triageOn: boolean | undefined;
  /** Every finding a finished tick of the window saw, by fingerprint; a later tick's line replaces an earlier one. */
  readonly seen: ReadonlyMap<string, FindingLine>;
}

type FindingLine = z.infer<typeof findingLineSchema>;

function dryKey(tickId: string, fingerprint: string): string {
  return `${tickId}\n${fingerprint}`;
}

/**
 * The ticks with `from < now <= to` and what the Clerk did in them. A tick belongs to the window
 * by its own time, which every `tick.*` line carries, and the other lines by their tick's id: the
 * time a line was written says little after a crash.
 */
function readNight(lines: readonly RunLogLine[], fromMs: number, toMs: number): NightLog {
  const ticks = new Map<string, TickSeen>();
  for (const line of lines) {
    const now = typeof line.now === "string" ? Date.parse(line.now) : Number.NaN;
    if (typeof line.tickId === "string" && line.event.startsWith("tick.") && now > fromMs && now <= toMs && !ticks.has(line.tickId)) {
      ticks.set(line.tickId, { id: line.tickId, now, status: undefined, resumes: 0, finished: undefined });
    }
  }

  const opened: IssueEvent[] = [];
  const closed: IssueEvent[] = [];
  const dryTitles = new Map<string, string>();
  const seen = new Map<string, FindingLine>();
  let triageOn: boolean | undefined;
  for (const line of lines) {
    const tick = typeof line.tickId === "string" ? ticks.get(line.tickId) : undefined;
    if (tick === undefined) {
      continue;
    }
    switch (line.event) {
      case "tick.resuming":
        tick.resumes += 1;
        break;
      case "tick.opened":
        triageOn = line.triage === "on";
        break;
      case "tick.finished": {
        const parsed = finishedSchema.safeParse(line);
        if (parsed.success) {
          tick.status = "succeeded";
          tick.finished = parsed.data;
          for (const finding of parsed.data.findings) {
            seen.set(finding.fingerprint, finding);
          }
        }
        break;
      }
      case "tick.failed":
      case "tick.crashed":
        tick.status ??= "failed";
        break;
      case "clerk.issue_created":
      case "clerk.issue_closed": {
        const parsed = issueLineSchema.safeParse(line);
        if (parsed.success && (line.event === "clerk.issue_created" || parsed.data.reason === "absent")) {
          const { fingerprint, number, url, title } = parsed.data;
          (line.event === "clerk.issue_created" ? opened : closed).push({ tick, fingerprint, number, url, title });
        }
        break;
      }
      case "clerk.dry_run":
        if (typeof line.fingerprint === "string" && typeof line.title === "string") {
          dryTitles.set(dryKey(tick.id, line.fingerprint), line.title);
        }
        break;
      default:
        break;
    }
  }
  return { ticks: [...ticks.values()].sort((a, b) => a.now - b.now), opened, closed, dryTitles, triageOn, seen };
}

/**
 * When Night Shift's own ticks first and last saw each fingerprint, over every stored tick up to the
 * end of the window (a problem's age comes from here, never from the date of its GitHub issue, which
 * a person may have closed and reopened).
 */
interface TickHistory {
  readonly spans: ReadonlyMap<string, { readonly first: number; readonly last: number }>;
  /** The oldest stored finished tick. A problem first seen by it may be older than the log. */
  readonly oldestTick: number | undefined;
}

function readTickHistory(lines: readonly RunLogLine[], toMs: number): TickHistory {
  const spans = new Map<string, { first: number; last: number }>();
  let oldestTick: number | undefined;
  for (const line of lines) {
    const now = typeof line.now === "string" ? Date.parse(line.now) : Number.NaN;
    if (line.event !== "tick.finished" || Number.isNaN(now) || now > toMs) {
      continue;
    }
    const parsed = finishedSchema.safeParse(line);
    if (!parsed.success) {
      continue;
    }
    oldestTick = oldestTick === undefined ? now : Math.min(oldestTick, now);
    for (const finding of parsed.data.findings) {
      const span = spans.get(finding.fingerprint);
      spans.set(finding.fingerprint, span === undefined ? { first: now, last: now } : { first: Math.min(span.first, now), last: Math.max(span.last, now) });
    }
  }
  return { spans, oldestTick };
}

/** `since`, `lastSeen` and `newTonight` of a problem, from the ticks. */
function ageOf(history: TickHistory, fingerprint: string | undefined, fromMs: number): { since: string | null; lastSeen?: string; newTonight: boolean } {
  const span = fingerprint === undefined ? undefined : history.spans.get(fingerprint);
  if (span === undefined) {
    return { since: null, newTonight: false };
  }
  return { since: iso(span.first), lastSeen: iso(span.last), newTonight: span.first > fromMs && span.first !== history.oldestTick };
}

// --- naming: the systems, and human words for subjects ---

interface SystemRef {
  readonly id: string;
  readonly name: string;
}

const TRACKER: SystemRef = { id: "tracker", name: "Tracker" };
const STUDENTS: SystemRef = { id: "students", name: "Student runs" };
const REPO: SystemRef = { id: "repo", name: "Tracker repo & deploys" };
const OTHER: SystemRef = { id: "other", name: "Other" };

/** `tracker-home` as `Tracker home`: what a subject is called when the config gives no label. */
function readable(text: string): string {
  const words = text.replaceAll(/[-_]+/g, " ").replaceAll(/\s+/g, " ").trim();
  return words === "" ? text : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

function hostOf(url: string): string {
  return URL.canParse(url) ? new URL(url).host : url;
}

interface Namer {
  siteLabel(url: string): string;
  journeyLabel(name: string): string;
  systemOfHost(host: string): SystemRef;
  systemOfJourney(journey: Pick<JourneyConfig, "url">): SystemRef;
  clusterSystem(name: string): SystemRef;
  systemOf(scope: string | undefined, subject: string | undefined, kind: string | undefined): SystemRef;
  /** A finding's subject in words: `journey/tracker-home` is `Tracker home page`, `site/os.nstsdc.org` is `os.nstsdc.org`. */
  human(subject: string): string;
}

function namerOf(config: Config): Namer {
  const known = new Set(config.clusters.map((cluster) => cluster.name));
  const trackerHost = hostOf(config.tracker.url);
  const siteLabel = (url: string): string => shown(config.siteLabels?.[url] ?? siteName(url));
  const journeyLabel = (name: string): string => shown(config.journeys.find((journey) => journey.name === name)?.label ?? readable(name));
  const hostLabel = (host: string): string => {
    const url = config.urls.find((candidate) => hostOf(candidate) === host && config.siteLabels?.[candidate] !== undefined);
    if (url !== undefined) {
      return siteLabel(url);
    }
    const labelled = config.journeys.filter((journey) => journeyHost(journey) === host && journey.label !== undefined);
    return shown(labelled.length === 1 ? (labelled[0]?.label ?? host) : host);
  };
  const clusterSystem = (name: string): SystemRef => ({ id: `cluster:${name}`, name: `${readable(name)} cluster` });
  const clusterOfHost = (host: string): string | undefined =>
    config.urls.flatMap((url) => (hostOf(url) === host && config.urlClusters[url] !== undefined ? [config.urlClusters[url]] : []))[0] ??
    config.journeys.find((journey) => journeyHost(journey) === host && journey.cluster !== undefined)?.cluster;
  // A cluster's own dashboard is part of the cluster; any other site stands for itself.
  const isDashboard = (host: string): boolean => host.startsWith("cluster.") || config.journeys.some((journey) => journeyHost(journey) === host && journey.name.includes("dashboard"));
  const systemOfHost = (host: string): SystemRef => {
    if (host === trackerHost) {
      return TRACKER;
    }
    const cluster = clusterOfHost(host);
    return isDashboard(host) && cluster !== undefined && known.has(cluster) ? clusterSystem(cluster) : { id: `site:${host}`, name: hostLabel(host) };
  };
  return {
    siteLabel,
    journeyLabel,
    systemOfHost,
    clusterSystem,
    systemOfJourney: (journey) => systemOfHost(journeyHost(journey)),
    systemOf(scope, subject, kind) {
      if (kind?.startsWith("user-run") === true) {
        return STUDENTS;
      }
      if (scope === "tracker") {
        return TRACKER;
      }
      if (scope === "repo" || scope === "deploys" || scope === "sonar") {
        return REPO;
      }
      if (scope === "sites") {
        const [head = "", rest = ""] = (subject ?? "").split(/\/(.*)/s);
        const journey = head === "journey" ? config.journeys.find((candidate) => candidate.name === rest) : undefined;
        const host = journey === undefined ? (head === "site" || head === "host" ? rest.split("/")[0] : undefined) : journeyHost(journey);
        return host === undefined || host === "" ? OTHER : systemOfHost(host);
      }
      return scope !== undefined && known.has(scope) ? clusterSystem(scope) : OTHER;
    },
    human(subject) {
      const [head = "", rest = ""] = subject.split(/\/(.*)/s);
      switch (head) {
        case "journey":
          return journeyLabel(rest);
        case "site": {
          const url = config.urls.find((candidate) => siteName(candidate) === rest);
          return url === undefined ? hostLabel(rest.split("/")[0] ?? rest) : siteLabel(url);
        }
        case "host":
          return hostLabel(rest);
        case "node":
          return shown(`node ${rest}`);
        case "cluster":
          return shown(`${readable(rest)} cluster`);
        case "user-runs":
          return shown(`student runs on ${readable(rest)}`);
        case "tracker":
          return shown(`tracker data (${rest.split("/").at(-1) ?? rest})`);
        default:
          return shown(subject);
      }
    },
  };
}

const EVIDENCE_PREFIX = "No cause known beyond what the check saw:";
/** Subjects whose evidence is about machines only. The detail of any other finding may name a person (a pull request's title and author). */
const MACHINE_SUBJECT = /^(?:site|host|tracker|node|cluster|journey|deployment|replicaset|daemonset|statefulset|job|cronjob|pod|pvc|service|ingress|tls)\//;

/** The Diagnostician's why, for the report: not the old filler, and the evidence line only where it names no person (hard limit 4). */
function reportableWhy(why: string | undefined, subject: string | undefined): string | undefined {
  const useful = usefulWhy(why);
  if (useful?.startsWith(EVIDENCE_PREFIX) === true && (subject === undefined || !MACHINE_SUBJECT.test(subject))) {
    return undefined;
  }
  return useful;
}

/** How an existing issue's title is quoted: `quoteIssueTitle` with this report's scrub context. */
type Quote = (title: string) => string;

type Describe = (fingerprint: string | undefined, title: string) => Described;

interface Described {
  readonly kind?: string;
  readonly scope?: string;
  readonly subject?: string;
  readonly why?: string;
  readonly system: string;
  readonly what: string;
}

/**
 * What a problem is, from the run log's finding when a tick of the window saw it, else from its
 * title (`Kind title: subject (scope)`, which the Clerk writes and never changes).
 */
function describer(night: NightLog, namer: Namer, registry: Map<string, SystemRef>): (fingerprint: string | undefined, title: string) => Described {
  return (fingerprint, title) => {
    const line = fingerprint === undefined ? undefined : night.seen.get(fingerprint);
    const parsed = /^(.+?): (\S+) \(([\w-]+)\)$/.exec(title);
    const kind = line?.kind ?? (parsed === null ? undefined : knownKinds().find((candidate) => kindTitle(candidate) === parsed[1]));
    const subject = line?.subject ?? parsed?.[2];
    const scope = line?.scope ?? parsed?.[3];
    const head = kind === undefined ? parsed?.[1] : kindTitle(kind);
    const system = namer.systemOf(scope, subject, kind);
    registry.set(system.id, system);
    return {
      ...(kind === undefined ? {} : { kind }),
      ...(scope === undefined ? {} : { scope }),
      ...(subject === undefined ? {} : { subject }),
      ...(reportableWhy(line?.why, subject) === undefined ? {} : { why: shown(reportableWhy(line?.why, subject) ?? "") }),
      system: system.id,
      what: head === undefined || subject === undefined ? shown(title) : `${head}: ${namer.human(subject)}`,
    };
  };
}

// --- gathering ---

export interface FactsSources {
  /** What `quoteIssueTitle` removes from issue titles the report quotes. Default: the default personal scope. */
  readonly scrub?: ScrubContext | undefined;
  readonly config: Config;
  readonly dataDir: string;
  /** Default: the history under `dataDir`. */
  readonly history?: History;
  /** Default: the Clerk's state file under `dataDir`. */
  readonly clerkStore?: ClerkStore;
  readonly log?: Pick<RunLog, "warn">;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** A title or a name as the report shows it: one line, no e-mail address, nothing that ends a code span. */
function shown(text: string): string {
  const safe = text.replaceAll(/\s+/g, " ").trim().replaceAll(EMAIL, "[e-mail removed]").replaceAll("`", "'");
  return safe.length > 200 ? `${safe.slice(0, 200)}…` : safe;
}

function isUrgent(severity: string | undefined): severity is "critical" | "warning" {
  return severity === "critical" || severity === "warning";
}

function bySeverityThenAge(a: OpenProblem, b: OpenProblem): number {
  if (a.severity !== b.severity) {
    return a.severity === "critical" ? -1 : 1;
  }
  const age = (a.since === null ? Infinity : Date.parse(a.since)) - (b.since === null ? Infinity : Date.parse(b.since));
  return age !== 0 && !Number.isNaN(age) ? age : (a.issue?.number ?? 0) - (b.issue?.number ?? 0);
}

/** The open issues as the Clerk's state has them. An issue with no known severity is left out: nothing says it is urgent. */
function problemsFromState(state: ClerkState, ticks: TickHistory, fromMs: number, acknowledged: boolean, describe: Describe, quote: Quote): OpenProblem[] {
  return Object.entries(state.issues).flatMap(([fingerprint, issue]) => {
    if (!isUrgent(issue.severity) || (issue.ack === true) !== acknowledged) {
      return [];
    }
    const absentTicks = state.absent[fingerprint]?.ticks ?? 0;
    const title = shown(quote(issue.title ?? `issue ${String(issue.number)}`));
    return [
      {
        fingerprint,
        ...(issue.root === undefined ? {} : { root: issue.root }),
        severity: issue.severity,
        title,
        ...describe(fingerprint, title),
        issue: { number: issue.number, url: issue.url },
        ...ageOf(ticks, fingerprint, fromMs),
        ...(absentTicks > 0 ? { absentTicks } : {}),
      },
    ];
  });
}

/**
 * The problems of the last finished tick, for a night that has no issues to go by: a dry run, or a
 * Clerk that never kept its state. `since` is then the first tick of the window that saw the problem.
 */
function problemsFromLog(night: NightLog, ticks: TickHistory, fromMs: number, describe: Describe, quote: Quote): OpenProblem[] {
  const done = night.ticks.filter((tick) => tick.finished !== undefined);
  const last = done.at(-1);
  return (last?.finished?.findings ?? []).flatMap((finding) => {
    if (!isUrgent(finding.severity)) {
      return [];
    }
    const title = quote(night.dryTitles.get(dryKey(last?.id ?? "", finding.fingerprint)) ?? `${finding.kind}: ${finding.subject} (${finding.scope})`);
    return [
      {
        fingerprint: finding.fingerprint,
        ...(finding.root === undefined ? {} : { root: finding.root }),
        severity: finding.severity,
        title: shown(title),
        ...describe(finding.fingerprint, shown(title)),
        ...ageOf(ticks, finding.fingerprint, fromMs),
      },
    ];
  });
}

/** The info findings of the last finished tick, one line each. They are not issues: this is the only place they show. */
function notesFromLog(night: NightLog): string[] {
  const last = night.ticks.filter((tick) => tick.finished !== undefined).at(-1);
  return (last?.finished?.findings ?? []).flatMap((finding) =>
    finding.severity === "info" ? [shown(`${kindTitle(finding.kind)}: ${finding.subject} (${finding.scope})`)] : [],
  );
}

function loadClerkState(store: ClerkStore, log: Pick<RunLog, "warn"> | undefined): ClerkState | undefined {
  try {
    return store.load();
  } catch (error) {
    if (!(error instanceof ClerkStateError)) {
      throw error;
    }
    log?.warn("reporter.clerk_state_unreadable", { error: error.message });
    return undefined;
  }
}

/** Issues that were opened in the window and closed in it, because the problem went away. */
function fixedProblems(night: NightLog, describe: Describe, quote: Quote): FixedProblem[] {
  return night.opened.flatMap((open) => {
    const close = night.closed.find((candidate) => candidate.number === open.number);
    const title = shown(quote(open.title ?? `issue ${String(open.number)}`));
    const { system, what, scope } = describe(open.fingerprint, title);
    return close === undefined
      ? []
      : [
          {
            fingerprint: open.fingerprint,
            ...(scope === undefined ? {} : { scope }),
            title,
            system,
            what,
            issue: { number: open.number, url: open.url },
            opened: iso(open.tick.now),
            closed: iso(close.tick.now),
          },
        ];
  });
}

function runOf(night: NightLog): NightRun {
  const { ticks } = night;
  const finished = ticks.flatMap((tick) => (tick.finished === undefined ? [] : [tick.finished]));
  const triaged = (status: string): number => finished.filter((tick) => tick.triage?.status === status).length;
  const triage = { applied: triaged("applied"), partial: triaged("partial"), rejected: triaged("rejected"), unavailable: triaged("unavailable") };
  const failed = ticks.filter((tick) => tick.status === "failed").length;
  return {
    ticks: ticks.length,
    done: finished.length,
    failed,
    unfinished: ticks.length - finished.length - failed,
    resumes: ticks.reduce((sum, tick) => sum + tick.resumes, 0),
    verifierDrops: finished.reduce((sum, tick) => sum + tick.dropped, 0),
    // No `tick.opened` line to go by: the model was there if it was ever asked.
    triage: { on: night.triageOn ?? triage.applied + triage.partial + triage.rejected + triage.unavailable > 0, ...triage },
    dryRun: finished.at(-1)?.clerk?.mode === "dry-run",
    clerkTroubles: finished.filter((tick) => tick.clerk !== undefined && tick.clerk.mode !== "dry-run" && (!tick.clerk.ok || tick.clerk.errors > 0)).length,
    firstTick: ticks[0] === undefined ? null : iso(ticks[0].now),
    lastTick: ticks.at(-1) === undefined ? null : iso(ticks.at(-1)?.now ?? 0),
  };
}

/** Uptime in percent with one decimal, cut and not rounded: 99.97% must not read as 100. */
function percent(part: number, whole: number): number {
  return Math.floor((part * 1000) / whole) / 10;
}

/**
 * The night's facts for the window of `request`, from the run log, the history and the Clerk's
 * state. It reads files only and never rejects for one that is missing: a night nobody watched
 * gives a report that says so.
 */
export function gatherFacts(request: ReportRequest, sources: FactsSources): NightFacts {
  const { config, dataDir, log } = sources;
  const from = new Date(request.from);
  const to = new Date(request.to);
  const history = sources.history ?? fileHistory({ dataDir, ...(log === undefined ? {} : { log }) });
  const stored = readRunLog(dataDir, new Date(from.getTime() - HISTORY_KEEP_DAYS * DAY_MS), to);
  const night = readNight(stored, from.getTime(), to.getTime());
  const ticks = readTickHistory(stored, to.getTime());
  const run = runOf(night);

  const namer = namerOf(config);
  const registry = new Map<string, SystemRef>();
  const describe = describer(night, namer, registry);
  const state = run.dryRun ? undefined : loadClerkState(sources.clerkStore ?? fileClerkStore(dataDir), log);
  const scrub = sources.scrub ?? { patterns: DEFAULT_PERSONAL_NAMESPACE_PATTERNS, workloadNamespaces: DEFAULT_PERSONAL_WORKLOAD_NAMESPACES };
  const quote: Quote = (title) => quoteIssueTitle(title, scrub);
  // Only what this deployment checked: an issue of another scope was filed by another copy of Night Shift.
  const scopes = deploymentScopes(config);
  const ours = (problem: { readonly scope?: string | undefined }): boolean => problem.scope === undefined || scopes.has(problem.scope);
  const everyOpen = state === undefined ? problemsFromLog(night, ticks, from.getTime(), describe, quote) : problemsFromState(state, ticks, from.getTime(), false, describe, quote);
  const everyAcknowledged = state === undefined ? [] : problemsFromState(state, ticks, from.getTime(), true, describe, quote);
  const needsHuman = everyOpen.filter(ours).sort(bySeverityThenAge);
  const acknowledged = everyAcknowledged.filter(ours).sort(bySeverityThenAge);
  const foreign = everyOpen.length + everyAcknowledged.length - needsHuman.length - acknowledged.length;
  const fixedItself = fixedProblems(night, describe, quote).filter(ours);

  const journeySamples = readJourneys(dataDir, from, to);
  const measured = history.sitesBetween(from, to);
  const sites = config.urls.map((url): SiteStat => {
    const probes = measured.filter((measurement) => measurement.url === url);
    const answered = probes.filter((probe) => probe.ok);
    const slowest = p95(answered.flatMap((probe) => (probe.latencyMs === null ? [] : [probe.latencyMs])));
    return {
      url,
      label: namer.siteLabel(url),
      probes: probes.length,
      up: answered.length,
      uptimePercent: probes.length === 0 ? null : percent(answered.length, probes.length),
      p95Ms: slowest === undefined ? null : Math.round(slowest),
    };
  });

  const clusters = config.clusters.map(
    (cluster): ClusterStat => ({
      cluster: cluster.name,
      readOk: night.ticks.filter((tick) => tick.finished !== undefined && !tick.finished.uncheckedScopes.includes(cluster.name)).length,
      ticks: night.ticks.length,
    }),
  );

  const cached = history.trackerBetween(from, to);
  const caches = config.tracker.periods.map((period): CacheStat => {
    const latest = cached.findLast((measurement) => measurement.period === period);
    const rebuilt = latest?.cachedAt == null ? Number.NaN : Date.parse(latest.cachedAt);
    return {
      period,
      cachedAt: Number.isNaN(rebuilt) ? null : iso(rebuilt),
      ageMinutes: Number.isNaN(rebuilt) ? null : Math.max(0, Math.floor((to.getTime() - rebuilt) / MINUTE_MS)),
      readAt: latest === undefined ? null : latest.timestamp,
    };
  });

  const deploys = deploysBetween(dataDir, from, to);
  const slowRequests = journeyLines(journeySamples, config.journeys);
  const quality = config.sonarProjects.length === 0 ? [] : readSonarStatuses(dataDir);
  const systems = systemsOf({ config, namer, registry, night, run, needsHuman, sites, clusters, caches, cached, deploys, quality, slowRequests, samples: journeySamples, from: from.getTime() });
  const current = {
    date: request.date,
    from: from.toISOString(),
    to: to.toISOString(),
    timeZone: config.schedule.timeZone,
    issuesRepo: config.issuesRepo,
    needsHuman,
    acknowledged,
    ...(foreign > 0 ? { foreign } : {}),
    notes: notesFromLog(night),
    fixedItself,
    sites,
    clusters,
    caches,
    deploys,
    slowRequests,
    slowestHour: slowestHour(journeySamples, config.journeys, from),
    run,
    systems,
    actions: actionsOf(needsHuman, config),
    incidents: incidentsOf(needsHuman, fixedItself, from.getTime(), to.getTime(), run.lastTick === null ? to.getTime() : Date.parse(run.lastTick)),
  };
  const previous = readPreviousSummary(dataDir, request.date);
  return { ...current, comparison: previous === undefined ? undefined : compare(previous, summaryOf(current)) };
}

// --- systems, actions, incidents and the comparison ---

/** The scopes this deployment checks: its clusters and the checks it runs (the Clerk's own list). */
export function deploymentScopes(config: Config): Set<string> {
  return new Set([
    ...config.clusters.map((cluster) => cluster.name),
    "sites",
    "repo",
    "tracker",
    ...(config.deployTargets.length > 0 ? ["deploys"] : []),
    ...(config.sonarProjects.length > 0 ? ["sonar"] : []),
  ]);
}

/** A problem that no other open problem explains. */
function isRoot(problem: OpenProblem, all: readonly OpenProblem[]): boolean {
  return problem.root === undefined || problem.root === problem.fingerprint || !all.some((other) => other.fingerprint === problem.root);
}

const DOWN_KINDS = new Set(["site-down", "site-error", "tracker-down", "no-backend", "tunnel-down", "cluster-unreachable"]);
const DOWN_BELOW_PERCENT = 90;

interface SystemInputs {
  readonly config: Config;
  readonly namer: Namer;
  readonly registry: ReadonlyMap<string, SystemRef>;
  readonly night: NightLog;
  readonly run: NightRun;
  readonly needsHuman: readonly OpenProblem[];
  readonly sites: readonly SiteStat[];
  readonly clusters: readonly ClusterStat[];
  readonly caches: readonly CacheStat[];
  readonly cached: readonly { readonly period: string; readonly cachedAt: string | null }[];
  readonly deploys: readonly DeployLine[];
  readonly quality: readonly SonarProjectStatus[];
  readonly slowRequests: readonly JourneyLine[];
  readonly samples: readonly JourneySample[];
  readonly from: number;
}

/** The hours (counted from the window's start) in which any journey's p95 was over its `warnMs`. */
function slowHourKeys(samples: readonly JourneySample[], journeys: readonly JourneyConfig[], from: number): Set<string> {
  const keys = new Set<string>();
  for (const journey of journeys) {
    const byHour = new Map<number, number[]>();
    for (const sample of samples) {
      if (sample.journey === journey.name && sample.ms !== null) {
        const hour = Math.floor((Date.parse(sample.ts) - from) / HOUR_MS);
        byHour.set(hour, [...(byHour.get(hour) ?? []), sample.ms]);
      }
    }
    for (const [hour, times] of byHour) {
      if ((percentile(times, 95) ?? 0) > journey.warnMs) {
        keys.add(String(hour));
      }
    }
  }
  return keys;
}

function systemsOf(input: SystemInputs): SystemFacts[] {
  const { config, namer, night, needsHuman } = input;
  const order = new Map<string, SystemRef>();
  const add = (ref: SystemRef): void => {
    if (!order.has(ref.id)) {
      order.set(ref.id, ref);
    }
  };
  add(TRACKER);
  for (const cluster of config.clusters) {
    add(namer.clusterSystem(cluster.name));
  }
  for (const url of config.urls) {
    add(namer.systemOfHost(hostOf(url)));
  }
  for (const journey of config.journeys) {
    add(namer.systemOfJourney(journey));
  }
  if (config.clusters.some((cluster) => cluster.userNamespacePrefix !== null)) {
    add(STUDENTS);
  }
  add(REPO);
  for (const ref of input.registry.values()) {
    add(ref);
  }

  const finished = night.ticks.flatMap((tick) => (tick.finished === undefined ? [] : [tick.finished]));
  const ticksWith = (test: (finding: FindingLine) => boolean): number => finished.filter((tick) => tick.findings.some(test)).length;
  const last = finished.at(-1);
  const firstTick = input.run.firstTick === null ? input.from : Date.parse(input.run.firstTick);
  const end = Date.parse(input.run.lastTick ?? new Date(input.from).toISOString());

  return [...order.values()].map((ref): SystemFacts => {
    const sites = input.sites.filter((site) => namer.systemOfHost(hostOf(site.url)).id === ref.id);
    const journeyConfigs = config.journeys.filter((journey) => namer.systemOfJourney(journey).id === ref.id);
    const journeys = input.slowRequests
      .filter((line) => journeyConfigs.some((journey) => journey.name === line.name))
      .map((line) => ({ ...line, label: namer.journeyLabel(line.name) }));
    const slowHours = slowHourKeys(input.samples, journeyConfigs, input.from).size;
    const problems = needsHuman.filter((problem) => problem.system === ref.id);
    const criticalRoots = problems.filter((problem) => problem.severity === "critical" && isRoot(problem, needsHuman));
    const downSite = sites.filter((site) => site.uptimePercent !== null && site.uptimePercent < DOWN_BELOW_PERCENT).toSorted((a, b) => (a.uptimePercent ?? 0) - (b.uptimePercent ?? 0))[0];

    let status: Status = "ok";
    let note = "";
    if (criticalRoots.length > 0 || downSite !== undefined) {
      status = "down";
      const oldest = criticalRoots.toSorted((a, b) => (a.since === null ? Infinity : Date.parse(a.since)) - (b.since === null ? Infinity : Date.parse(b.since)))[0];
      if (oldest === undefined) {
        note = `${String(downSite?.uptimePercent ?? 0)}% up`;
      } else {
        const since = oldest.since === null ? undefined : Date.parse(oldest.since);
        const duration = since === undefined || since <= firstTick ? "all night" : `for ${ageText(Math.max(0, Math.floor((end - since) / MINUTE_MS)))}`;
        note = `${oldest.kind !== undefined && DOWN_KINDS.has(oldest.kind) ? "down" : "critical"} ${duration}`;
      }
    } else if (problems.length > 0 || slowHours > 0) {
      status = "warn";
      note = [slowHours > 0 ? `slow ${String(slowHours)}h` : "", problems.length > 0 ? count(problems.length, "open problem") : ""].filter((part) => part !== "").join(", ");
    }

    const cluster = input.clusters.find((candidate) => `cluster:${candidate.cluster}` === ref.id);
    const readings = input.cached.flatMap((measurement) => (measurement.cachedAt === null ? [] : [measurement]));
    const rebuilds = Math.max(0, ...input.caches.map((cache) => new Set(readings.filter((reading) => reading.period === cache.period).map((reading) => reading.cachedAt)).size - 1));
    const waiting = (last?.findings ?? []).filter((finding) => finding.prs !== undefined);
    return {
      id: ref.id,
      name: ref.name,
      status,
      note,
      sites,
      journeys,
      slowHours,
      ...(cluster === undefined ? {} : { cluster }),
      caches: ref.id === TRACKER.id ? input.caches : [],
      ...(ref.id === TRACKER.id && readings.length > 0 ? { refreshRuns: rebuilds } : {}),
      rateLimitTicks: ref.id === TRACKER.id ? ticksWith((finding) => finding.kind === "github-rate-limited") : 0,
      deploys: ref.id === REPO.id ? input.deploys : [],
      ...(ref.id === REPO.id && input.quality.length > 0 ? { quality: input.quality } : {}),
      ...(ref.id === REPO.id && waiting.length > 0 ? { prsWaiting: waiting.reduce((sum, finding) => sum + (finding.prs ?? 0), 0) } : {}),
      ...(ref.id === STUDENTS.id
        ? { runs: { stoppedTicks: ticksWith((finding) => finding.kind === "user-run-stopped"), waitingTicks: ticksWith((finding) => finding.kind === "user-run-waiting") } }
        : {}),
    };
  });
}

function severityRank(severity: "critical" | "warning"): number {
  return severity === "critical" ? 0 : 1;
}

const MAX_ACTIONS = 3;

/** A section of a runbook, by its heading. */
function runbookSection(text: string, heading: string): string | undefined {
  return text.split(/^## /m).slice(1).find((section) => section.startsWith(heading))?.split("\n").slice(1).join("\n");
}

/**
 * `line` without a trailing comment: from the first `#` that follows two or more white-space characters
 * (and those characters) to the end. Linear, unlike a `\s{2,}#.*$` pattern.
 */
export function withoutTrailingComment(line: string): string {
  let hash = line.indexOf("#");
  while (hash !== -1) {
    let start = hash;
    while (start > 0 && /\s/.test(line.charAt(start - 1))) {
      start -= 1;
    }
    if (hash - start >= 2) {
      return line.slice(0, start);
    }
    hash = line.indexOf("#", hash + 1);
  }
  return line;
}

/**
 * What a runbook says in plain words, and the first command of its Check block, with the namespace
 * of the finding itself. A site the config does not place gets the curl command only: a guessed
 * namespace would send the reader to the wrong workloads.
 */
function runbookStart(kind: string, place: Place, host: string | undefined): { meaning?: string; command?: string } {
  const text = runbookOf(kind);
  if (text === undefined) {
    return {};
  }
  const meaning = runbookSection(text, "What it means")?.trim().split(/\n\s*\n/)[0];
  const block = withNamespace(/```[a-z]*\n([\s\S]*?)```/.exec(runbookSection(text, "Check") ?? "")?.[1] ?? "", place.namespace, place.runbookDefault);
  const first = block
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "" && !line.startsWith("#"));
  const fromRunbook = first === undefined ? undefined : withoutTrailingComment(first)
    .replaceAll("<host>", host ?? "<host>")
    .replaceAll("<url>", host === undefined ? "<url>" : `https://${host}`);
  // Every command of the Check block named a namespace we do not know: the site's own curl is what is left.
  const command = fromRunbook ?? (host === undefined ? undefined : `curl -sS -o /dev/null -w '%{http_code} in %{time_total} s\\n' https://${host}`);
  return {
    ...(meaning === undefined ? {} : { meaning: shown(meaning) }),
    ...(command === undefined ? {} : { command: shown(command) }),
  };
}

/** The open root problems, most severe first, then the longest open, then the ones that explain most. At most three. */
function actionsOf(needsHuman: readonly OpenProblem[], config: Config): ActionItem[] {
  const symptomsOf = (problem: OpenProblem): number => needsHuman.filter((other) => other !== problem && other.root === problem.fingerprint).length;
  return needsHuman
    .filter((problem) => isRoot(problem, needsHuman))
    .map((problem) => ({ problem, symptoms: symptomsOf(problem) }))
    .sort(
      (a, b) =>
        severityRank(a.problem.severity) - severityRank(b.problem.severity) ||
        (a.problem.since === null ? Infinity : Date.parse(a.problem.since)) - (b.problem.since === null ? Infinity : Date.parse(b.problem.since)) ||
        b.symptoms - a.symptoms ||
        (a.problem.issue?.number ?? 0) - (b.problem.issue?.number ?? 0),
    )
    .slice(0, MAX_ACTIONS)
    .map(({ problem, symptoms }): ActionItem => {
      const place = placeOf(config, problem.scope, problem.subject);
      const start = problem.kind === undefined ? {} : runbookStart(problem.kind, place, subjectHost(problem.subject));
      const access = start.command?.includes("kubectl") === true && place.cluster !== undefined ? config.access?.[place.cluster] : undefined;
      return { problem, symptoms, ...start, ...(access === undefined ? {} : { access: shown(access) }) };
    });
}

/** One row of the chart for each open problem and each one that fixed itself. */
function incidentsOf(needsHuman: readonly OpenProblem[], fixed: readonly FixedProblem[], fromMs: number, toMs: number, lastTickMs: number): Incident[] {
  const open = needsHuman.map((problem): Incident => {
    const since = problem.since === null ? fromMs : Date.parse(problem.since);
    const start = Math.min(Math.max(since, fromMs), toMs);
    // Seen by the last tick: still going, the bar runs to the end. Else it ends at the last tick that saw it.
    const seenUntil = problem.lastSeen === undefined ? undefined : Date.parse(problem.lastSeen);
    const end = seenUntil !== undefined && seenUntil < lastTickMs ? Math.min(Math.max(seenUntil, start), toMs) : toMs;
    return { system: problem.system, what: problem.what, state: problem.severity, start: iso(start), end: iso(end) };
  });
  const closed = fixed.map((problem): Incident => ({ system: problem.system, what: problem.what, state: "fixed", start: problem.opened, end: problem.closed }));
  return [...open.toSorted((a, b) => (a.state === b.state ? Date.parse(a.start) - Date.parse(b.start) : a.state === "critical" ? -1 : 1)), ...closed.toSorted((a, b) => Date.parse(a.start) - Date.parse(b.start))];
}

function summaryOf(facts: Pick<NightFacts, "date" | "needsHuman" | "acknowledged" | "systems">): ReportSummary {
  return {
    version: 1,
    date: facts.date,
    open: [...facts.needsHuman, ...facts.acknowledged].map((problem) => ({
      key: problem.fingerprint ?? problem.title,
      what: problem.what,
      severity: problem.severity,
      ...(problem.issue === undefined ? {} : { issue: problem.issue.number, url: problem.issue.url }),
    })),
    systems: Object.fromEntries(facts.systems.map((system) => [system.name, system.status])),
  };
}

/** The summary of the latest report before `date`, or undefined when there is none or it cannot be used. */
function readPreviousSummary(dataDir: string, date: string): ReportSummary | undefined {
  const dir = safePath(dataDir, "reports");
  if (!existsSync(dir)) {
    return undefined;
  }
  const latest = readdirSync(dir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name) && name < `${date}.json`)
    .sort((a, b) => a.localeCompare(b))
    .at(-1);
  if (latest === undefined) {
    return undefined;
  }
  try {
    const parsed = reportSummarySchema.safeParse(JSON.parse(readFileSync(safePath(dir, latest), "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function compare(previous: ReportSummary, now: ReportSummary): Comparison {
  const before = new Map(previous.open.map((entry) => [entry.key, entry]));
  const after = new Map(now.open.map((entry) => [entry.key, entry]));
  const still = now.open.filter((entry) => before.has(entry.key));
  return {
    since: previous.date,
    added: now.open.filter((entry) => !before.has(entry.key)),
    fixed: previous.open.filter((entry) => !after.has(entry.key)),
    worse: still.filter((entry) => before.get(entry.key)?.severity === "warning" && entry.severity === "critical"),
    still: still.filter((entry) => !(before.get(entry.key)?.severity === "warning" && entry.severity === "critical")),
  };
}

// --- times and small words ---

interface LocalTime {
  /** `19 Dec`. */
  readonly day: string;
  /** `22:30`. */
  readonly clock: string;
  /** `2026-12-19`. */
  readonly date: string;
}

function localTime(at: string | number | Date, timeZone: string): LocalTime {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(at));
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((candidate) => candidate.type === type)?.value ?? "";
  const numeric = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
  return { day: `${part("day")} ${part("month")}`, clock: `${part("hour")}:${part("minute")}`, date: numeric };
}

/** `YYYY-MM-DD` of `at` in the time zone: the date a report written then is named by. */
export function localDate(at: Date, timeZone: string): string {
  return localTime(at, timeZone).date;
}

/** `IST` for Asia/Kolkata, `UTC` for UTC, and an offset such as `GMT+1` where the zone has no short name. */
function zoneName(timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-IN", { timeZone, timeZoneName: "short" }).formatToParts(new Date(0));
  return parts.find((part) => part.type === "timeZoneName")?.value ?? timeZone;
}

/** `19 Dec, 22:30`. */
function dayAndClock(at: string, timeZone: string): string {
  const { day, clock } = localTime(at, timeZone);
  return `${day}, ${clock}`;
}

/** `Sat 19 Dec 2026` for `2026-12-19`. */
function longDate(date: string): string {
  const ms = Date.parse(`${date}T00:00:00.000Z`);
  if (Number.isNaN(ms)) {
    return date;
  }
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" })
    .format(ms)
    .replace(",", "");
}

function count(n: number, noun: string): string {
  return `${String(n)} ${noun}${n === 1 ? "" : "s"}`;
}

/** `35 min`, `49 h`, `12 d`: an age in the largest unit that keeps it exact enough to act on. */
function ageText(minutes: number): string {
  if (minutes < 120) {
    return `${String(minutes)} min`;
  }
  const hours = Math.floor(minutes / 60);
  return hours < 72 ? `${String(hours)} h` : `${String(Math.floor(hours / 24))} d`;
}

/** A site as the table names it: the host, and the path when there is one. */
function siteName(url: string): string {
  if (!URL.canParse(url)) {
    return shown(url);
  }
  const { host, pathname } = new URL(url);
  return shown(`${host}${pathname === "/" ? "" : pathname}`);
}

// --- the summary on top ---

/**
 * The user message for the model: the facts as compact JSON, with the times already in the
 * schedule's zone. It holds every number the summary may use and no date-time stamp, so that
 * "a number that is in the facts" means something.
 */
export function summaryPrompt(facts: NightFacts): string {
  const { timeZone, needsHuman, fixedItself, run } = facts;
  const zone = zoneName(timeZone);
  return JSON.stringify({
    night: { from: `${dayAndClock(facts.from, timeZone)} ${zone}`, to: `${dayAndClock(facts.to, timeZone)} ${zone}` },
    needsHuman: {
      count: needsHuman.length,
      critical: needsHuman.filter((problem) => problem.severity === "critical").length,
      warning: needsHuman.filter((problem) => problem.severity === "warning").length,
      problems: needsHuman.slice(0, MAX_LISTED).map((problem) => ({
        severity: problem.severity,
        what: problem.what,
        ...(problem.issue === undefined ? {} : { issue: problem.issue.number }),
        ...(problem.since === null ? {} : { since: dayAndClock(problem.since, timeZone) }),
        newTonight: problem.newTonight,
        ...(problem.absentTicks === undefined ? {} : { notSeenInTheLastTicks: problem.absentTicks }),
      })),
    },
    fixedItself: {
      count: fixedItself.length,
      problems: fixedItself.slice(0, MAX_LISTED).map((problem) => ({
        what: problem.what,
        issue: problem.issue.number,
        opened: localTime(problem.opened, timeZone).clock,
        closed: localTime(problem.closed, timeZone).clock,
      })),
    },
    systems: facts.systems.map((system) => ({ system: system.name, status: system.status, ...(system.note === "" ? {} : { note: system.note }) })),
    sites: facts.sites.map((site) => ({ site: site.label, uptimePercent: site.uptimePercent, p95LatencyMs: site.p95Ms, probes: site.probes })),
    clusters: facts.clusters.map((cluster) => ({ cluster: cluster.cluster, ticksReadOk: cluster.readOk, ticks: cluster.ticks })),
    trackerCaches: facts.caches.map((cache) => ({ period: cache.period, age: cache.ageMinutes === null ? "unknown" : ageText(cache.ageMinutes) })),
    run: {
      ticks: run.ticks,
      ticksDone: run.done,
      ticksFailed: run.failed,
      resumesAfterCrash: run.resumes,
      verifierDrops: run.verifierDrops,
      modelTriage: run.triage.on ? "on" : "off",
      triageApplied: run.triage.applied,
      triagePartial: run.triage.partial,
      triageUnavailable: run.triage.unavailable,
    },
  });
}

/** What went wrong with the run itself, in words: failed and resumed ticks, triage timeouts, GitHub write failures. */
function runTrouble(run: NightRun): string[] {
  return [
    run.failed > 0 ? `${count(run.failed, "tick")} failed` : "",
    run.unfinished > 0 ? `${count(run.unfinished, "tick")} not finished` : "",
    run.resumes > 0 ? `${count(run.resumes, "resume")} after a crash` : "",
    run.triage.unavailable > 0 ? `the model did not answer in ${count(run.triage.unavailable, "tick")}` : "",
    run.clerkTroubles > 0 ? `GitHub writes failed in ${count(run.clerkTroubles, "tick")}` : "",
  ].filter((part) => part !== "");
}

/** Words that say the night was quiet or that nobody is needed. */
const ALL_CLEAR = /\b(?:nothing|no ?one|nobody)\b[^.]{0,40}\b(?:needs?|requires?|calls? for|to (?:do|act|worry|fix|check))\b|\ball (?:is |was )?(?:fine|well|good|clear|quiet|normal)\b|\ball systems (?:are |look |were )?(?:fine|well|good|normal|ok|okay|healthy|green)\b|\beverything\b[^.]{0,20}\b(?:fine|ok|okay|well|good|normal|smooth|quiet|clear)\b|\bquiet night\b/i;
/** Words that say the run itself went without a hitch. */
const SMOOTH = /\bsmooth(?:ly)?\b|\bno hiccups?\b|\bwithout (?:a |any )?(?:hitch|hiccups?|trouble|incident|problems?)\b|\bflawless(?:ly)?\b|\bwithout (?:a )?(?:failure|failures)\b/i;

/** The summary as code writes it: what needs a person, what fixed itself, how the night ran. */
export function plainSummary(facts: NightFacts): string {
  const { needsHuman, fixedItself, run, sites } = facts;
  const sentences: string[] = [];

  if (needsHuman.length === 0) {
    sentences.push("Nothing needs a human this morning.");
  } else {
    const critical = needsHuman.filter((problem) => problem.severity === "critical").length;
    const parts = [critical > 0 ? `${String(critical)} critical` : "", needsHuman.length > critical ? count(needsHuman.length - critical, "warning") : ""];
    const first = facts.actions[0]?.problem.what ?? needsHuman[0]?.what;
    const verb = needsHuman.length === 1 ? "needs" : "need";
    const more = needsHuman.length > 1 ? ` and ${String(needsHuman.length - 1)} more` : "";
    sentences.push(`${count(needsHuman.length, "problem")} ${verb} a person this morning (${parts.filter((part) => part !== "").join(" and ")}): ${first ?? "see below"}${more}.`);
  }

  if (fixedItself.length > 0) {
    sentences.push(`${count(fixedItself.length, "problem")} came and went on ${fixedItself.length === 1 ? "its" : "their"} own overnight.`);
  }

  if (run.ticks === 0) {
    sentences.push("No tick ran in this window.");
  } else {
    const trouble = runTrouble(run);
    const all = run.ticks === 1 ? "The only tick ran to the end" : `All ${String(run.ticks)} ticks ran to the end`;
    const ran = run.done === run.ticks ? all : `${String(run.done)} of ${count(run.ticks, "tick")} ran to the end`;
    const probed = sites.filter((site) => site.uptimePercent !== null);
    const worst = probed.toSorted((a, b) => (a.uptimePercent ?? 0) - (b.uptimePercent ?? 0))[0];
    if (worst === undefined) {
      sentences.push(`${ran}.`);
    } else if (worst.uptimePercent === 100) {
      sentences.push(`${ran}, and every site answered every probe.`);
    } else {
      sentences.push(`${ran}, and the lowest site uptime was ${String(worst.uptimePercent)}% (${worst.label}).`);
    }
    if (trouble.length > 0) {
      sentences.push(`The run itself had trouble: ${trouble.join(", ")}.`);
    }
  }
  return sentences.join(" ");
}

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};

/**
 * Every number a text mentions, each in one spelling: `1,290` is `1290`, `97.9%` is `97.9`, `02` is
 * `2`, and the words two to twelve are their digits. A time of day stays whole (`07:00`), so that
 * its hour does not pass for a count. "One" is left out, because it is mostly not a count.
 */
export function numbersIn(text: string): string[] {
  const digits = text.replaceAll(/(?<=\d),(?=\d{3}(?!\d))/g, "").match(/\b\d{1,2}:\d{2}\b|\d+(?:\.\d+)?/g) ?? [];
  const words = text.toLowerCase().match(/\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/g) ?? [];
  return [...digits.map((token) => (token.includes(":") ? token.padStart(5, "0") : String(Number(token)))), ...words.map((word) => String(NUMBER_WORDS[word]))];
}

export type SummaryCheck = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string };

/**
 * Whether the model's answer may stand on top of the report. It must be one short plain
 * paragraph, name no person, address or link, and mention no number that is not in the facts the
 * model was shown. A number it got wrong but that happens to be another fact passes: the lists and
 * the table below the summary are the record, and code wrote those.
 */
export function checkSummary(answer: string, facts: NightFacts): SummaryCheck {
  const text = answer.replaceAll(/\s+/g, " ").trim();
  if (text === "") {
    return { ok: false, reason: "the answer is empty" };
  }
  if (text.length > MAX_SUMMARY_CHARS) {
    return { ok: false, reason: `the answer is longer than ${String(MAX_SUMMARY_CHARS)} characters` };
  }
  if (/^[#>|]|^[-*+] |[|<>`]|\]\(/.test(text)) {
    return { ok: false, reason: "the answer is not plain sentences" };
  }
  if (/@|https?:|www\./i.test(text)) {
    return { ok: false, reason: "the answer names a person, an address or a link" };
  }
  if (facts.needsHuman.some((problem) => problem.severity === "critical") && ALL_CLEAR.test(text)) {
    return { ok: false, reason: "the answer says nothing needs a person, but a critical problem is open" };
  }
  if (SMOOTH.test(text) && runTrouble(facts.run).length > 0) {
    return { ok: false, reason: "the answer says the night ran smoothly, but the run itself had failed or resumed ticks, triage timeouts or write failures" };
  }
  const known = new Set(numbersIn(summaryPrompt(facts)));
  const unknown = numbersIn(text).filter((value) => !known.has(value));
  if (unknown.length > 0) {
    return { ok: false, reason: `the answer mentions a number that is not in the facts: ${[...new Set(unknown)].join(", ")}` };
  }
  return { ok: true, text };
}

// --- the report ---

function code(text: string): string {
  return `\`${text}\``;
}

function link(issue: IssueLink): string {
  return `[#${String(issue.number)}](${issue.url})`;
}

const STATUS_MARK: Readonly<Record<Status, string>> = { ok: "✅", warn: "⚠️", down: "❌" };

function fixerCount(fixer: FixerFacts, ...outcomes: FixerOutcome[]): number {
  return fixer.lines.filter((line) => outcomes.includes(line.outcome)).length;
}

/** `Fixer ✅ 2 merged · ⚠️ 1 needs a human`: only the parts that are not zero. */
function fixerStatus(fixer: FixerFacts): string | undefined {
  const parts = [
    ...(fixerCount(fixer, "merged") > 0 ? [`✅ ${String(fixerCount(fixer, "merged"))} merged`] : []),
    ...(fixerCount(fixer, "needs-human") > 0 ? [`⚠️ ${String(fixerCount(fixer, "needs-human"))} needs a human`] : []),
    ...(fixerCount(fixer, "waiting", "ready") > 0 ? [`⏳ ${String(fixerCount(fixer, "waiting", "ready"))} waiting`] : []),
  ];
  return parts.length === 0 ? undefined : `Fixer ${parts.join(" · ")}`;
}

/** `gate passed · 2 bugs · 0 vulnerabilities · 81% coverage`, or `not analysed yet`. */
function qualityText(project: SonarProjectStatus): string {
  if (!project.analysed) {
    return "not analysed yet";
  }
  const gate = project.gate === "OK" ? "gate passed" : project.gate === "ERROR" ? "gate FAILED" : `gate ${(project.gate ?? "unknown").toLowerCase()}`;
  const number = (value: number | null, noun: string): string => (value === null ? `${noun} unknown` : `${String(value)} ${noun}`);
  const coverage = project.coverage === null ? "coverage unknown" : `${String(project.coverage)}% coverage`;
  return [gate, number(project.bugs, project.bugs === 1 ? "bug" : "bugs"), number(project.vulnerabilities, project.vulnerabilities === 1 ? "vulnerability" : "vulnerabilities"), coverage].join(" · ");
}

/** `Code quality ✅ 2 gates passed` or `Code quality ⚠️ 1 gate failed`; undefined without an analysed project. */
function qualityStatus(projects: readonly SonarProjectStatus[]): string | undefined {
  const analysed = projects.filter((project) => project.analysed);
  if (analysed.length === 0) {
    return undefined;
  }
  const failed = analysed.filter((project) => project.gate === "ERROR").length;
  return failed > 0 ? `Code quality ⚠️ ${String(failed)} ${failed === 1 ? "gate" : "gates"} failed` : `Code quality ✅ ${String(analysed.length)} ${analysed.length === 1 ? "gate" : "gates"} passed`;
}

/** `Tracker ⚠️ slow 3h · Pune cluster ✅ · Team Memory ❌ down all night`, and the Fixer's part when it had pull requests. */
function statusRow(facts: NightFacts): string {
  const systems = facts.systems.map((system) => `${system.name} ${STATUS_MARK[system.status]}${system.note === "" ? "" : ` ${system.note}`}`);
  const fixer = facts.fixer === undefined ? undefined : fixerStatus(facts.fixer);
  const quality = qualityStatus(facts.systems.find((system) => system.id === REPO.id)?.quality ?? []);
  return [...systems, ...(quality === undefined ? [] : [quality]), ...(fixer === undefined ? [] : [fixer])].join(" · ");
}

const FIXER_GROUPS: readonly { outcome: FixerOutcome; mark: string; title: string }[] = [
  { outcome: "needs-human", mark: "⚠️", title: "Closed, needs a human" },
  { outcome: "merged", mark: "✅", title: "Merged" },
  { outcome: "ready", mark: "👀", title: "Ready, gate passed (merge it by hand)" },
  { outcome: "waiting", mark: "⏳", title: "Waiting for the gate" },
  { outcome: "closed", mark: "➖", title: "Closed by a person" },
];

/** The "Fixer" section: totals, then one line per pull request with its rule, Tirion session and link. Empty without pull requests. */
function fixerSection(facts: NightFacts): string[] {
  const { fixer } = facts;
  if (fixer === undefined || fixer.lines.length === 0) {
    return [];
  }
  const totals = [
    `${String(fixerCount(fixer, "merged"))} merged`,
    `${String(fixerCount(fixer, "waiting", "ready"))} waiting for the gate`,
    `${String(fixerCount(fixer, "needs-human"))} needs a human`,
    ...(fixerCount(fixer, "closed") > 0 ? [`${String(fixerCount(fixer, "closed"))} closed by a person`] : []),
  ];
  const lines = FIXER_GROUPS.flatMap((group) =>
    fixer.lines
      .filter((line) => line.outcome === group.outcome)
      .map((line) => {
        const gate = line.outcome === "merged" ? (line.gatePassed ? ", gate passed" : ", by a person") : "";
        const failed = line.conditions.length === 0 ? "" : `. Failed: ${line.conditions.map(code).join(", ")}`;
        const attempt = line.attempt > 1 ? `, attempt ${String(line.attempt)}` : "";
        return `- ${group.mark} ${group.title}${gate}: [${line.repo}#${String(line.number)}](${line.url}), rule ${code(line.rule)}, Tirion session ${code(line.session)}${attempt}${failed}`;
      }),
  );
  return ["## Fixer", "", `Totals: ${totals.join(" · ")}`, "", ...lines, ""];
}

/** The (at most three) open root problems to deal with first, each with why and a first step. */
function actionLines(facts: NightFacts): string[] {
  const { actions, timeZone } = facts;
  if (actions.length === 0) {
    return ["Nothing needs you this morning."];
  }
  const zone = zoneName(timeZone);
  const first = new Set(actions.map((action) => action.problem));
  const others = facts.needsHuman.filter((problem) => !first.has(problem));
  const listed = others.slice(0, MAX_LISTED).map((problem) => `${problem.what}${problem.issue === undefined ? "" : ` (${link(problem.issue)})`}`);
  const rest = others.length - listed.length;
  const lines = actions.flatMap(({ problem, symptoms, meaning, command, access }, index) => {
    const where = problem.issue === undefined ? "" : ` · ${link(problem.issue)}`;
    const since = problem.since === null ? "" : ` · open since ${dayAndClock(problem.since, timeZone)} ${zone}`;
    const explains = symptoms > 0 ? ` · explains ${count(symptoms, "other problem")}` : "";
    const gone = problem.absentTicks === undefined ? "" : ` · not seen in the last ${count(problem.absentTicks, "tick")}`;
    return [
      `${String(index + 1)}. **${problem.what}** (${problem.severity}${problem.newTonight ? ", new tonight" : ""})${since}${gone}${explains}${where}`,
      ...(meaning === undefined ? [] : [`   - What it means: ${meaning}`]),
      ...(problem.why === undefined ? [] : [`   - Why: ${problem.why}`]),
      ...(command === undefined ? [] : [`   - Start with: ${code(command.replaceAll("`", "'"))}${access === undefined ? "" : ` (shell: ${access})`}`]),
    ];
  });
  return [...lines, ...(others.length === 0 ? [] : ["", `Also open, explained by these or less urgent (${String(others.length)}): ${listed.join("; ")}${rest > 0 ? `; and ${String(rest)} more` : ""}`])];
}

// --- the chart ---

const MAX_CHART_ROWS = 15;

/** Mermaid takes no `:`, `;`, `#` or `,` in a task name. */
function chartText(text: string): string {
  return text.replaceAll("&", "and").replaceAll(/[:;#,%]/g, " ").replaceAll(/\s+/g, " ").trim();
}

function chartLines(facts: NightFacts): string[] {
  const { incidents, timeZone, systems } = facts;
  if (incidents.length === 0) {
    return ["No incident, open or closed, in this window."];
  }
  const rows = incidents.slice(0, MAX_CHART_ROWS);
  const at = (iso: string): string => {
    const { date, clock } = localTime(iso, timeZone);
    return `${date} ${clock}`;
  };
  const sections = systems.flatMap((system) => {
    const mine = rows.filter((row) => row.system === system.id);
    return mine.length === 0
      ? []
      : [
          `    section ${chartText(system.name)}`,
          ...mine.map((row) => {
            const end = Date.parse(row.end) > Date.parse(row.start) ? row.end : new Date(Date.parse(row.start) + MINUTE_MS).toISOString();
            const tag = row.state === "critical" ? "crit, " : row.state === "warning" ? "active, " : "done, ";
            return `    ${chartText(row.what)} :${tag}${at(row.start)}, ${at(end)}`;
          }),
        ];
  });
  const more = incidents.length - rows.length;
  return [
    "```mermaid",
    "gantt",
    `    title Incidents, ${zoneName(timeZone)}`,
    "    dateFormat YYYY-MM-DD HH:mm",
    "    axisFormat %H:%M",
    ...sections,
    "```",
    "Red: critical and still open. Blue: warning and still open. Grey: fixed itself.",
    ...(more > 0 ? ["", `and ${count(more, "more incident")} not drawn.`] : []),
  ];
}

// --- one section for each system ---

function systemSections(facts: NightFacts): string[] {
  const { timeZone } = facts;
  const zone = zoneName(timeZone);
  const ms = (value: number): string => `${String(Math.round(value))} ms`;
  return facts.systems.flatMap((system) => {
    const rows: [what: string, value: string][] = [];
    for (const site of system.sites) {
      if (site.uptimePercent !== null) {
        rows.push([`Uptime, ${site.label}`, `${String(site.uptimePercent)}% (${String(site.up)}/${String(site.probes)} probes${site.p95Ms === null ? "" : `, p95 ${String(site.p95Ms)} ms`})`]);
      }
    }
    if (system.cluster !== undefined && system.cluster.ticks > 0) {
      rows.push(["Cluster reads", `${String(system.cluster.readOk)}/${String(system.cluster.ticks)} ticks read OK`]);
    }
    for (const line of system.journeys) {
      rows.push([line.label, `p50 ${ms(line.stats.p50)}, p95 ${ms(line.stats.p95)} (${String(line.stats.samples)} samples)`]);
    }
    for (const cache of system.caches) {
      if (cache.readAt === null) {
        continue;
      }
      if (cache.ageMinutes === null || cache.cachedAt === null) {
        rows.push([`Cache age, ${shown(cache.period)}`, "no cache"]);
      } else {
        const stale = Date.parse(cache.readAt) < Date.parse(facts.run.lastTick ?? cache.readAt);
        rows.push([`Cache age, ${shown(cache.period)}`, `${ageText(cache.ageMinutes)} (rebuilt ${dayAndClock(cache.cachedAt, timeZone)} ${zone}${stale ? `, last read ${localTime(cache.readAt, timeZone).clock}` : ""})`]);
      }
    }
    if (system.refreshRuns !== undefined) {
      rows.push(["Refresh runs", `${count(system.refreshRuns, "cache rebuild")} seen`]);
    }
    if (system.rateLimitTicks > 0) {
      rows.push(["Rate-limit hits", `seen in ${count(system.rateLimitTicks, "tick")}`]);
    }
    if (system.prsWaiting !== undefined) {
      rows.push(["PRs waiting for a review", String(system.prsWaiting)]);
    }
    for (const project of system.quality ?? []) {
      rows.push([`Code quality, ${shown(project.repo)}`, qualityText(project)]);
    }
    if (system.runs !== undefined && (system.runs.stoppedTicks > 0 || system.runs.waitingTicks > 0)) {
      rows.push(["Student runs", `stopped runs seen in ${count(system.runs.stoppedTicks, "tick")}, waiting runs in ${count(system.runs.waitingTicks, "tick")}`]);
    }
    const deploys = system.deploys.length === 0 ? [] : ["", `Deploys overnight (${String(system.deploys.length)}):`, "", ...deployLines({ ...facts, deploys: system.deploys })];
    if (rows.length === 0 && deploys.length === 0) {
      return [];
    }
    return [
      `### ${system.name} ${STATUS_MARK[system.status]}`,
      "",
      ...(rows.length === 0 ? [] : ["| What | Overnight |", "|---|---|", ...rows.map(([what, value]) => `| ${what} | ${value} |`)]),
      ...deploys,
      "",
    ];
  });
}

/** New, fixed, worse and still open, against the report before this one. */
function comparisonLines(facts: NightFacts): string[] {
  const { comparison } = facts;
  if (comparison === undefined) {
    return ["No earlier report to compare with."];
  }
  const list = (label: string, entries: Comparison["added"]): string => {
    if (entries.length === 0) {
      return `- ${label}: none`;
    }
    const names = entries.slice(0, MAX_LISTED).map((entry) => `${entry.what}${entry.issue === undefined || entry.url === undefined ? "" : ` (${link({ number: entry.issue, url: entry.url })})`}`);
    const more = entries.length - names.length;
    return `- ${label} (${String(entries.length)}): ${names.join("; ")}${more > 0 ? `; and ${String(more)} more` : ""}`;
  };
  return [
    `Against the report of ${longDate(comparison.since)}.`,
    "",
    list("New", comparison.added),
    list("Fixed", comparison.fixed),
    list("Worse", comparison.worse),
    list("Still open", comparison.still),
  ];
}

/** One line per acknowledged issue: a person has seen it, so it is not a call to act. */
function acknowledgedLines(facts: NightFacts): string[] {
  const shownProblems = facts.acknowledged.slice(0, MAX_LISTED);
  const more = facts.acknowledged.length - shownProblems.length;
  return [
    ...shownProblems.map((problem) => `- ${problem.issue === undefined ? "" : `${link(problem.issue)} `}${code(problem.title)} (${problem.severity})`),
    ...(more > 0 ? [`- and ${String(more)} more`] : []),
  ];
}

function noteLines(facts: NightFacts): string[] {
  const shownNotes = facts.notes.slice(0, MAX_LISTED);
  const more = facts.notes.length - shownNotes.length;
  return [...shownNotes.map((note) => `- ${code(note)}`), ...(more > 0 ? [`- and ${String(more)} more`] : [])];
}

function fixedLines(facts: NightFacts): string[] {
  const { fixedItself, timeZone } = facts;
  if (fixedItself.length === 0) {
    return ["Nothing was opened and closed again in this window."];
  }
  const zone = zoneName(timeZone);
  const lines = fixedItself
    .slice(0, MAX_LISTED)
    .map(
      (problem) =>
        `- ${link(problem.issue)} ${problem.what} (opened ${localTime(problem.opened, timeZone).clock}, closed ${localTime(problem.closed, timeZone).clock} ${zone})`,
    );
  const more = fixedItself.length - lines.length;
  return [...lines, ...(more > 0 ? [`- and ${String(more)} more`] : [])];
}

/** One line per deploy. The pull request is a plain `#12` (linked by GitHub) only when the deploy's repo is the one the report goes to; otherwise it is code, so it is not a link to an unrelated issue. */
function deployLines(facts: NightFacts): string[] {
  const { timeZone } = facts;
  const zone = zoneName(timeZone);
  const line = (deploy: DeployLine): string => {
    const ref = deploy.prNumber === undefined ? "" : `#${String(deploy.prNumber)}`;
    const pull = deploy.prNumber === undefined ? "a deploy" : deploy.repo === facts.issuesRepo ? `PR ${ref}` : code(`PR ${ref}`);
    const title = deploy.prTitle === undefined ? "" : ` ${shown(deploy.prTitle)}`;
    const tag = deploy.tag === undefined ? "" : `, tag ${code(shown(deploy.tag))}`;
    const at = `, rolled out by commit at ${localTime(deploy.rolloutAt, timeZone).clock} ${zone}`;
    const took = deploy.rolloutMinutes === undefined ? "roll-out time not seen" : `took ${String(deploy.rolloutMinutes)} min to roll out`;
    const ending = {
      following: "still being followed",
      clean: `${took}, no problems in the 45 minutes after`,
      flagged: `${took}; it had problems, see the issues`,
      superseded: `${took}; replaced by a newer deploy within 45 minutes`,
      unwatched: "not followed (no roll-out commit found, or no tick ran in its 45 minutes)",
    }[deploy.outcome];
    return `- ${pull}${title}${tag}${at}: ${ending}`;
  };
  const shownDeploys = facts.deploys.slice(0, MAX_LISTED);
  const more = facts.deploys.length - shownDeploys.length;
  return [...shownDeploys.map(line), ...(more > 0 ? [`- and ${String(more)} more`] : [])];
}

/** A table of the journeys' times, and the slowest hour. Only journeys with samples are in it. */
function slowRequestLines(facts: NightFacts): string[] {
  const { timeZone } = facts;
  const ms = (value: number): string => `${String(Math.round(value))} ms`;
  const rows = facts.slowRequests.map(
    ({ name, label, stats, warnMs }) => `| ${shown(label ?? readable(name))} | ${ms(stats.p50)} | ${ms(stats.p95)} | ${ms(stats.max)} | ${String(stats.over)} of ${String(stats.samples)} (over ${ms(warnMs)}) |`,
  );
  const hour = facts.slowestHour;
  const slowest =
    hour === undefined
      ? []
      : [
          "",
          `Slowest hour of the night: ${localTime(hour.start, timeZone).clock} to ${localTime(Date.parse(hour.start) + 3_600_000, timeZone).clock} ${zoneName(timeZone)}, ${shown(facts.slowRequests.find((line) => line.name === hour.name)?.label ?? readable(hour.name))} at p95 ${ms(hour.p95)} (${String(hour.samples)} samples).`,
        ];
  return ["| Journey | p50 | p95 | Max | Samples over the limit |", "|---|---|---|---|---|", ...rows, ...slowest];
}

function runLines(facts: NightFacts): string[] {
  const { run } = facts;
  const short = [run.failed > 0 ? `${String(run.failed)} failed` : "", run.unfinished > 0 ? `${String(run.unfinished)} not finished` : ""].filter((part) => part !== "");
  const asked = [
    `applied ${String(run.triage.applied)}`,
    `partial ${String(run.triage.partial)}`,
    `unavailable ${String(run.triage.unavailable)}`,
    ...(run.triage.rejected > 0 ? [`rejected ${String(run.triage.rejected)}`] : []),
  ];
  return [
    `- Ticks done: ${String(run.done)} of ${String(run.ticks)}${short.length > 0 ? ` (${short.join(", ")})` : ""}`,
    `- Resumes after a crash: ${String(run.resumes)}`,
    `- Verifier drops: ${String(run.verifierDrops)}`,
    `- Model triage, ticks: ${run.triage.on ? asked.join(", ") : "off (no model configured)"}`,
    ...(run.clerkTroubles > 0 ? [`- GitHub trouble: the Clerk could not list or write issues in ${count(run.clerkTroubles, "tick")}`] : []),
    ...(run.dryRun ? ["- Dry run: nothing was written to GitHub"] : []),
  ];
}

/**
 * The report as Markdown: what needs a human first, then what fixed itself, one short table, how
 * the night ran, and one last line. `summary` goes on top as it is: check a model's text with
 * `checkSummary` first. The text ends with the hidden line of its date, by which its comment is found.
 */
export function renderReport(facts: NightFacts, summary: string): string {
  const { timeZone, run } = facts;
  const zone = zoneName(timeZone);
  const first = localTime(run.firstTick ?? facts.from, timeZone).clock;
  const last = localTime(run.lastTick ?? facts.to, timeZone).clock;
  const sections = systemSections(facts);
  return [
    `# Night Shift morning report: ${longDate(facts.date)}`,
    "",
    statusRow(facts),
    "",
    `Covers ${dayAndClock(facts.from, timeZone)} to ${dayAndClock(facts.to, timeZone)} ${zone}.`,
    "",
    "## Headline",
    "",
    summary,
    "",
    "## Do these first",
    "",
    ...actionLines(facts),
    ...(facts.foreign === undefined || facts.foreign === 0 ? [] : ["", `Filed by another copy of Night Shift and not checked here: ${count(facts.foreign, "open issue")}.`]),
    "",
    "## The night at a glance",
    "",
    ...chartLines(facts),
    "",
    "## Systems",
    "",
    ...(sections.length === 0 ? ["Nothing was measured in this window.", ""] : sections),
    ...fixerSection(facts),
    "## Compared with last night",
    "",
    ...comparisonLines(facts),
    "",
    "<details>",
    "<summary>Fixed itself overnight</summary>",
    "",
    ...fixedLines(facts),
    "",
    "</details>",
    "",
    ...(facts.slowRequests.length === 0 ? [] : ["<details>", "<summary>Slow request table</summary>", "", ...slowRequestLines(facts), "", "</details>", ""]),
    ...(facts.acknowledged.length === 0 && facts.notes.length === 0
      ? []
      : [
          "<details>",
          "<summary>Acknowledged and notes</summary>",
          "",
          ...(facts.acknowledged.length === 0 ? [] : ["Acknowledged:", "", ...acknowledgedLines(facts), ""]),
          ...(facts.notes.length === 0 ? [] : ["Notes:", "", ...noteLines(facts), ""]),
          "</details>",
          "",
        ]),
    "<details>",
    "<summary>How the night ran</summary>",
    "",
    ...runLines(facts),
    "",
    `Night Shift ran ${count(run.ticks, "tick")} unattended from ${first} to ${last} ${zone}.`,
    "",
    "</details>",
    "",
    reportMarker(facts.date),
    "",
  ].join("\n");
}

// --- which report is due, kept across restarts ---

const linkSchema = z.object({ number: z.int().positive(), url: z.string() });
const requestSchema = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), from: z.iso.datetime(), to: z.iso.datetime() });

const stateSchema = z.object({
  version: z.literal(1),
  /** The last report that was finished: written, and posted or logged. The next one starts where it ended. */
  last: requestSchema.extend({ outcome: z.enum(["posted", "already-posted", "dry-run"]), issue: linkSchema.optional(), comment: z.string().optional() }).optional(),
  /** A report that is due and not finished. `issue` is set once this report has created the "Morning report" issue. */
  pending: requestSchema.extend({ issue: linkSchema.optional() }).optional(),
});

export type ReporterState = z.infer<typeof stateSchema>;

export interface ReporterStore {
  /** The saved state, or undefined when there is none or it cannot be used. */
  load(): ReporterState | undefined;
  /** Must be atomic, as the Clerk's. */
  save(state: ReporterState): void;
}

function writeAtomically(base: string, requested: string, text: string): void {
  const file = assertInside(base, requested);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, { flush: true });
  renameSync(tmp, file);
}

/**
 * The state in `<dataDir>/reporter/state.json`. A file that cannot be read or parsed is logged and
 * taken for no state: the next report then covers the last 12 hours, and GitHub still says whether
 * the date's comment is there.
 */
export function fileReporterStore(dataDir: string, log?: Pick<RunLog, "warn">): ReporterStore & { readonly file: string } {
  const file = safePath(dataDir, join("reporter", "state.json"));
  return {
    file,
    load() {
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch (cause) {
        if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) {
          log?.warn("reporter.state_unreadable", { file });
        }
        return undefined;
      }
      try {
        return stateSchema.parse(JSON.parse(text));
      } catch {
        log?.warn("reporter.state_unreadable", { file });
        return undefined;
      }
    },
    save(state) {
      writeAtomically(dataDir, file, JSON.stringify(state));
    },
  };
}

/** Where the report of a date is kept: `<dataDir>/reports/YYYY-MM-DD.md`. */
export function reportFile(dataDir: string, date: string): string {
  return safePath(dataDir, join("reports", `${date}.md`));
}

/** What a report leaves for the next one to compare with: `<dataDir>/reports/YYYY-MM-DD.json`. */
export function summaryFile(dataDir: string, date: string): string {
  return safePath(dataDir, join("reports", `${date}.json`));
}

/**
 * Marks the report of `now`'s date as due and returns it, or undefined when that date's report is
 * already finished. Call it before the tick that makes it due is recorded as over: a process that
 * dies right after still finds the report waiting.
 *
 * The window runs from the end of the last finished report to `now`, at most the 7 days of history
 * that are kept, and the last 12 hours when there is no earlier report.
 */
export function scheduleReport(store: ReporterStore, now: Date, timeZone: string): ReportRequest | undefined {
  const state = store.load() ?? { version: 1 };
  const date = localDate(now, timeZone);
  if (state.last?.date === date) {
    return undefined;
  }
  if (state.pending?.date === date) {
    return pendingReport(store);
  }
  const lastEnd = state.last === undefined ? Number.NaN : Date.parse(state.last.to);
  const from =
    Number.isNaN(lastEnd) || lastEnd >= now.getTime()
      ? now.getTime() - DEFAULT_WINDOW_HOURS * HOUR_MS
      : Math.max(lastEnd, now.getTime() - HISTORY_KEEP_DAYS * DAY_MS);
  const request: ReportRequest = { date, from: iso(from), to: now.toISOString() };
  store.save({ ...state, pending: request });
  return request;
}

/** The report that is due and not finished, if any. */
export function pendingReport(store: ReporterStore): ReportRequest | undefined {
  const pending = store.load()?.pending;
  return pending === undefined ? undefined : { date: pending.date, from: pending.from, to: pending.to };
}

/** What `--report-now` renders: the last 12 hours up to `now`. */
export function reportNow(now: Date, timeZone: string): ReportRequest {
  return { date: localDate(now, timeZone), from: iso(now.getTime() - DEFAULT_WINDOW_HOURS * HOUR_MS), to: now.toISOString() };
}

// --- one report ---

export interface ReporterDeps extends FactsSources {
  readonly log: Pick<RunLog, "info" | "warn" | "error">;
  /** The Clerk's client. Undefined means a dry run: the report is written and logged, and nothing is posted. */
  readonly github?: GitHubIssues | undefined;
  /**
   * The model: gets the facts as JSON and answers with the summary, or with undefined when it
   * cannot be reached. Undefined: no model, and code writes the summary.
   */
  readonly summarize?: ((prompt: string) => Promise<string | undefined>) | undefined;
  /** Default: `fileReporterStore(dataDir)`. */
  readonly store?: ReporterStore;
  /** The reader of a Fixer repository (`config.fixerRepos`). Undefined, or no reader for a repo: that repo is left out. */
  readonly fixerReader?: ((repo: string) => FixerPullReader | undefined) | undefined;
}

export interface ReportOptions {
  /** Render and log the report and nothing else: no file, no state, no comment. For `--report-now`. */
  readonly preview?: boolean;
}

export interface ReportResult {
  readonly date: string;
  /** The whole report, as written to the file and posted. */
  readonly text: string;
  /** Undefined for a preview. */
  readonly file?: string;
  /** Who wrote the sentences on top. `kept`: the file was already there and was not written again. */
  readonly summary: "model" | "plain" | "kept";
  /** Why code wrote them, when a model could have. */
  readonly summaryReason?: string;
  /** `not-posted`: GitHub could not be reached, the report stays due and the next tick tries again. */
  readonly outcome: "posted" | "already-posted" | "dry-run" | "preview" | "not-posted";
  readonly issue?: IssueLink;
  /** The comment's URL. */
  readonly comment?: string;
  /** A code such as `HTTP 502`, when the outcome is `not-posted`. */
  readonly error?: string;
}

/** The Fixer's pull requests updated in the window, read from GitHub alone. A repo that cannot be read is logged and left out. */
async function readFixer(request: ReportRequest, deps: ReporterDeps): Promise<FixerFacts | undefined> {
  if (deps.fixerReader === undefined) {
    return undefined;
  }
  const to = Date.parse(request.to);
  const lines: FixerLine[] = [];
  for (const repo of deps.config.fixerRepos) {
    const reader = deps.fixerReader(repo);
    if (reader === undefined) {
      deps.log.warn("reporter.fixer_unreadable", { repo, reason: "no token" });
      continue;
    }
    try {
      const pulls = await reader.listLabelledPulls(FIX_LABEL, new Date(request.from));
      lines.push(...pulls.filter((pull) => Date.parse(pull.updatedAt) <= to).map((pull) => fixerLineOf(repo, pull)));
    } catch (error) {
      if (!(error instanceof GitHubError)) {
        throw error;
      }
      deps.log.warn("reporter.fixer_unreadable", { repo, route: error.route, reason: error.reason });
    }
  }
  return lines.length === 0 ? undefined : { lines: lines.toSorted((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number) };
}

/** The text of the "Morning report" issue. Its last line is the marker the issue is found by. */
export function morningReportIssueBody(config: Pick<Config, "schedule">): string {
  const { timeZone, quietHours } = config.schedule;
  return [
    `Night Shift posts its morning report here, one comment a day after ${quietHours.end} ${zoneName(timeZone)}.`,
    "",
    "**Please pin this issue by hand** (open it and choose \"Pin issue\" in the right-hand column). Night Shift cannot: pinning is not available over the REST API.",
    "",
    "Each comment covers one night: what needs a human first, then what fixed itself, a short table and how the night ran. " +
      "The same text is kept under `reports/` in Night Shift's data directory.",
    "",
    "If this issue is closed, Night Shift opens a new one with the next report.",
    "",
    MORNING_REPORT_MARKER,
  ].join("\n");
}

async function writeSummary(facts: NightFacts, deps: ReporterDeps): Promise<{ text: string; source: "model" | "plain"; reason?: string }> {
  const plain = (reason: string): { text: string; source: "plain"; reason: string } => ({ text: plainSummary(facts), source: "plain", reason });
  if (deps.summarize === undefined) {
    return plain("no model configured");
  }
  let answer: string | undefined;
  try {
    answer = await deps.summarize(summaryPrompt(facts));
  } catch {
    answer = undefined;
  }
  if (answer === undefined) {
    const reason = "the model gave no answer (unreachable, timed out or failed)";
    deps.log.warn("reporter.summary_unavailable", { date: facts.date, reason, fallback: "summary written by code" });
    return plain(reason);
  }
  const checked = checkSummary(answer, facts);
  if (!checked.ok) {
    // The reason, never the answer: what was rejected may be the name of a person.
    deps.log.warn("reporter.summary_rejected", { date: facts.date, reason: checked.reason, fallback: "summary written by code" });
    return plain(checked.reason);
  }
  return { text: checked.text, source: "model" };
}

/** The date's report when it is on disk and whole: the rename that put it there happened after the last byte. */
function keptReport(dataDir: string, file: string, date: string): string | undefined {
  try {
    const text = readFileSync(assertInside(dataDir, file), "utf8");
    return text.includes(reportMarker(date)) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** The open "Morning report" issue, created when there is none. */
async function morningReportIssue(request: ReportRequest, github: GitHubIssues, deps: ReporterDeps, store: ReporterStore): Promise<IssueLink> {
  const open = await github.listIssues({ label: NIGHT_SHIFT_LABEL, state: "open" });
  const found = open.filter((issue) => issue.body.includes(MORNING_REPORT_MARKER)).sort((a, b) => a.number - b.number)[0];
  if (found !== undefined) {
    return { number: found.number, url: found.url };
  }
  // This report created the issue before it was stopped, and the list has not caught up with it.
  const pending = store.load()?.pending;
  if (pending?.date === request.date && pending.issue !== undefined) {
    return pending.issue;
  }
  await github.ensureLabel(NIGHT_SHIFT_LABEL_SPEC);
  const created = await github.createIssue({ title: MORNING_REPORT_TITLE, body: morningReportIssueBody(deps.config), labels: [NIGHT_SHIFT_LABEL] });
  const issue = { number: created.number, url: created.url };
  const state = store.load();
  if (state?.pending?.date === request.date) {
    store.save({ ...state, pending: { ...state.pending, issue } });
  }
  deps.log.info("reporter.issue_created", { date: request.date, repo: github.repo, ...issue, message: "pin this issue by hand: pinning is not available over REST" });
  return issue;
}

/** What is personal for this report: the config's patterns and every namespace the window's findings were filed under. */
function reportScrubContext(request: ReportRequest, deps: ReporterDeps): ScrubContext {
  const scope = {
    patterns: deps.config.personalNamespacePatterns,
    namespaces: deps.config.clusters.flatMap((cluster) => cluster.userNamespaces).filter((name) => !deps.config.personalWorkloadNamespaces.includes(name)),
    workloadNamespaces: deps.config.personalWorkloadNamespaces,
  };
  const subjects: { subject: string }[] = [];
  for (const line of readRunLog(deps.dataDir, new Date(request.from), new Date(request.to))) {
    if (line.event === "tick.finished" && Array.isArray(line.findings)) {
      for (const finding of line.findings as unknown[]) {
        const subject = (finding as { subject?: unknown } | null)?.subject;
        if (typeof subject === "string") {
          subjects.push({ subject });
        }
      }
    }
  }
  return withRememberedNames(scrubContextOf(subjects, scope), deps.dataDir);
}

/**
 * Writes the report of `request` and posts it. Safe to run again at any point: the file is written
 * once and then kept, the issue is found by its marker, and the comment by the marker of its date.
 *
 * It does not reject for anything GitHub does: the outcome is then `not-posted`, the report stays
 * due, and the caller runs it again after the next tick.
 */
export async function runReporter(request: ReportRequest, deps: ReporterDeps, options: ReportOptions = {}): Promise<ReportResult> {
  const { dataDir, log } = deps;
  const { date } = request;
  // PRIVACY: the findings of the window say which namespaces and workloads are personal; no text leaves without `scrubPublic`.
  const scrub = reportScrubContext(request, deps);
  const github = deps.github === undefined ? undefined : scrubbedIssues(deps.github, scrub);
  const preview = options.preview === true;
  const store = deps.store ?? fileReporterStore(dataDir, log);
  const file = reportFile(dataDir, date);

  let text = preview ? undefined : keptReport(dataDir, file, date);
  let written: Pick<ReportResult, "summary" | "summaryReason">;
  if (text === undefined) {
    const facts = gatherFacts(request, { ...deps, scrub });
    const summary = await writeSummary(facts, deps);
    const fixer = await readFixer(request, deps);
    text = scrubPublic(renderReport(fixer === undefined ? facts : { ...facts, fixer }, summary.text), scrub);
    written = { summary: summary.source, ...(summary.reason === undefined ? {} : { summaryReason: summary.reason }) };
    if (!preview) {
      // The summary for the next report to compare with goes first: the .md is what says the report is whole.
      writeAtomically(dataDir, summaryFile(dataDir, date), `${JSON.stringify(summaryOf(facts), null, 2)}\n`);
      writeAtomically(dataDir, file, text);
    }
    log.info("reporter.written", { date, from: request.from, to: request.to, ...(preview ? {} : { file }), ...written, ticks: facts.run.ticks, needsHuman: facts.needsHuman.length });
  } else {
    written = { summary: "kept" };
    log.info("reporter.kept", { date, file, message: "the report was written by an earlier run and is posted as it is" });
  }
  text = scrubPublic(text, scrub);
  const base = { date, text, ...(preview ? {} : { file }), ...written };

  const finish = (outcome: "posted" | "already-posted" | "dry-run", issue?: IssueLink, comment?: string): ReportResult => {
    const state = store.load();
    store.save({
      version: 1,
      last: { ...request, outcome, ...(issue === undefined ? {} : { issue }), ...(comment === undefined ? {} : { comment }) },
      ...(state?.pending === undefined || state.pending.date === date ? {} : { pending: state.pending }),
    });
    const result: ReportResult = { ...base, outcome, ...(issue === undefined ? {} : { issue }), ...(comment === undefined ? {} : { comment }) };
    log.info("reporter.finished", { date, file, outcome, summary: written.summary, ...(issue === undefined ? {} : { issue: issue.number }), ...(comment === undefined ? {} : { comment }) });
    return result;
  };

  if (preview || github === undefined) {
    log.info("reporter.dry_run", { date, would: "comment on the Morning report issue", repo: deps.config.issuesRepo, body: text });
    return preview ? { ...base, outcome: "preview" } : finish("dry-run");
  }

  try {
    const issue = await morningReportIssue(request, github, deps, store);
    const marker = reportMarker(date);
    const comments = await github.listComments(issue.number, { since: new Date(request.from) });
    const there = comments.find((comment) => comment.body.includes(marker));
    if (there !== undefined) {
      return finish("already-posted", issue, there.url);
    }
    const comment = await github.createComment(issue.number, text);
    return finish("posted", issue, comment.url);
  } catch (error) {
    if (!(error instanceof GitHubError)) {
      throw error;
    }
    log.warn("reporter.post_failed", { date, file, route: error.route, error: error.reason, retry: "after the next tick" });
    return { ...base, outcome: "not-posted", error: error.reason };
  }
}

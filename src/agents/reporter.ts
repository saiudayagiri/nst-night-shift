import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { p95 } from "../checks/sites.ts";
import type { Config } from "../config.ts";
import { deploysBetween, type DeployLine } from "../deploy-state.ts";
import { journeyLines, readJourneys, slowestHour, type JourneyLine, type SlowestHour } from "../journeys.ts";
import { fileHistory, HISTORY_KEEP_DAYS, type History } from "../history.ts";
import { readRunLog, type RunLog, type RunLogLine } from "../log.ts";
import { GitHubError, type GitHubIssues } from "../tools/github.ts";
import { ClerkStateError, fileClerkStore, kindTitle, NIGHT_SHIFT_LABEL, NIGHT_SHIFT_LABEL_SPEC, type ClerkState, type ClerkStore } from "./clerk.ts";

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
  /** Undefined after a dry-run night: no issue was opened. */
  readonly issue?: IssueLink;
  /** ISO time the problem was first seen. Null when nothing kept it. */
  readonly since: string | null;
  /** First seen inside the window. */
  readonly newTonight: boolean;
  /**
   * Ticks in a row that did not see the problem any more. The Clerk closes the issue at three, so
   * one or two here means it is probably on its way out. Left out when the last tick saw it.
   */
  readonly absentTicks?: number;
}

export interface FixedProblem {
  readonly title: string;
  readonly issue: IssueLink;
  /** ISO times of the ticks that opened and closed the issue. */
  readonly opened: string;
  readonly closed: string;
}

export interface SiteStat {
  readonly url: string;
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

/** Everything a report says, as plain JSON. Code computed every number in it. */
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
}

// --- reading the run log ---

const findingLineSchema = z.object({
  fingerprint: z.string(),
  scope: z.string(),
  kind: z.string(),
  severity: z.string(),
  subject: z.string(),
  root: z.string().optional(),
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
}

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
  return { ticks: [...ticks.values()].sort((a, b) => a.now - b.now), opened, closed, dryTitles, triageOn };
}

// --- gathering ---

export interface FactsSources {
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
function problemsFromState(state: ClerkState, fromMs: number, acknowledged: boolean): OpenProblem[] {
  return Object.entries(state.issues).flatMap(([fingerprint, issue]) => {
    if (!isUrgent(issue.severity) || (issue.ack === true) !== acknowledged) {
      return [];
    }
    const since = issue.since !== undefined && !Number.isNaN(Date.parse(issue.since)) ? issue.since : null;
    const absentTicks = state.absent[fingerprint]?.ticks ?? 0;
    return [
      {
        fingerprint,
        ...(issue.root === undefined ? {} : { root: issue.root }),
        severity: issue.severity,
        title: shown(issue.title ?? `issue ${String(issue.number)}`),
        issue: { number: issue.number, url: issue.url },
        since,
        newTonight: since !== null && Date.parse(since) > fromMs,
        ...(absentTicks > 0 ? { absentTicks } : {}),
      },
    ];
  });
}

/**
 * The problems of the last finished tick, for a night that has no issues to go by: a dry run, or a
 * Clerk that never kept its state. `since` is then the first tick of the window that saw the problem.
 */
function problemsFromLog(night: NightLog): OpenProblem[] {
  const done = night.ticks.filter((tick) => tick.finished !== undefined);
  const last = done.at(-1);
  return (last?.finished?.findings ?? []).flatMap((finding) => {
    if (!isUrgent(finding.severity)) {
      return [];
    }
    const first = done.find((tick) => tick.finished?.findings.some((seen) => seen.fingerprint === finding.fingerprint));
    const title = night.dryTitles.get(dryKey(last?.id ?? "", finding.fingerprint)) ?? `${finding.kind}: ${finding.subject} (${finding.scope})`;
    // Seen by the window's first tick: it may be older than the window, so it is not called new.
    const newTonight = first !== undefined && first !== done[0];
    return [
      {
        fingerprint: finding.fingerprint,
        ...(finding.root === undefined ? {} : { root: finding.root }),
        severity: finding.severity,
        title: shown(title),
        since: first === undefined ? null : iso(first.now),
        newTonight,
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
function fixedProblems(night: NightLog): FixedProblem[] {
  return night.opened.flatMap((open) => {
    const close = night.closed.find((candidate) => candidate.number === open.number);
    return close === undefined
      ? []
      : [
          {
            title: shown(open.title ?? `issue ${String(open.number)}`),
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
  const triage = { applied: triaged("applied") + triaged("partial"), rejected: triaged("rejected"), unavailable: triaged("unavailable") };
  const failed = ticks.filter((tick) => tick.status === "failed").length;
  return {
    ticks: ticks.length,
    done: finished.length,
    failed,
    unfinished: ticks.length - finished.length - failed,
    resumes: ticks.reduce((sum, tick) => sum + tick.resumes, 0),
    verifierDrops: finished.reduce((sum, tick) => sum + tick.dropped, 0),
    // No `tick.opened` line to go by: the model was there if it was ever asked.
    triage: { on: night.triageOn ?? triage.applied + triage.rejected + triage.unavailable > 0, ...triage },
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
  const night = readNight(readRunLog(dataDir, from, to), from.getTime(), to.getTime());
  const run = runOf(night);

  const state = run.dryRun ? undefined : loadClerkState(sources.clerkStore ?? fileClerkStore(dataDir), log);
  const needsHuman = (state === undefined ? problemsFromLog(night) : problemsFromState(state, from.getTime(), false)).sort(bySeverityThenAge);
  const acknowledged = state === undefined ? [] : problemsFromState(state, from.getTime(), true).sort(bySeverityThenAge);

  const journeySamples = readJourneys(dataDir, from, to);
  const measured = history.sitesBetween(from, to);
  const sites = config.urls.map((url): SiteStat => {
    const probes = measured.filter((measurement) => measurement.url === url);
    const answered = probes.filter((probe) => probe.ok);
    const slowest = p95(answered.flatMap((probe) => (probe.latencyMs === null ? [] : [probe.latencyMs])));
    return {
      url,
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

  return {
    date: request.date,
    from: from.toISOString(),
    to: to.toISOString(),
    timeZone: config.schedule.timeZone,
    issuesRepo: config.issuesRepo,
    needsHuman,
    acknowledged,
    notes: notesFromLog(night),
    fixedItself: fixedProblems(night),
    sites,
    clusters,
    caches,
    deploys: deploysBetween(dataDir, from, to),
    slowRequests: journeyLines(journeySamples, config.journeys),
    slowestHour: slowestHour(journeySamples, config.journeys, from),
    run,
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
        what: problem.title,
        ...(problem.issue === undefined ? {} : { issue: problem.issue.number }),
        ...(problem.since === null ? {} : { since: dayAndClock(problem.since, timeZone) }),
        newTonight: problem.newTonight,
        ...(problem.absentTicks === undefined ? {} : { notSeenInTheLastTicks: problem.absentTicks }),
      })),
    },
    fixedItself: {
      count: fixedItself.length,
      problems: fixedItself.slice(0, MAX_LISTED).map((problem) => ({
        what: problem.title,
        issue: problem.issue.number,
        opened: localTime(problem.opened, timeZone).clock,
        closed: localTime(problem.closed, timeZone).clock,
      })),
    },
    sites: facts.sites.map((site) => ({ site: siteName(site.url), uptimePercent: site.uptimePercent, p95LatencyMs: site.p95Ms, probes: site.probes })),
    clusters: facts.clusters.map((cluster) => ({ cluster: cluster.cluster, ticksReadOk: cluster.readOk, ticks: cluster.ticks })),
    trackerCaches: facts.caches.map((cache) => ({ period: cache.period, age: cache.ageMinutes === null ? "unknown" : ageText(cache.ageMinutes) })),
    run: {
      ticks: run.ticks,
      ticksDone: run.done,
      ticksFailed: run.failed,
      resumesAfterCrash: run.resumes,
      verifierDrops: run.verifierDrops,
      modelTriage: run.triage.on ? "on" : "off",
    },
  });
}

/** The summary as code writes it: what needs a person, what fixed itself, how the night ran. */
export function plainSummary(facts: NightFacts): string {
  const { needsHuman, fixedItself, run, sites } = facts;
  const sentences: string[] = [];

  if (needsHuman.length === 0) {
    sentences.push("Nothing needs a human this morning.");
  } else {
    const critical = needsHuman.filter((problem) => problem.severity === "critical").length;
    const parts = [critical > 0 ? `${String(critical)} critical` : "", needsHuman.length > critical ? count(needsHuman.length - critical, "warning") : ""];
    const verb = needsHuman.length === 1 ? "needs" : "need";
    sentences.push(`${count(needsHuman.length, "open problem")} ${verb} a human: ${parts.filter((part) => part !== "").join(" and ")}.`);
  }

  if (fixedItself.length > 0) {
    sentences.push(`${count(fixedItself.length, "problem")} came and went on ${fixedItself.length === 1 ? "its" : "their"} own overnight.`);
  }

  if (run.ticks === 0) {
    sentences.push("No tick ran in this window.");
  } else {
    const all = run.ticks === 1 ? "The only tick ran to the end" : `All ${String(run.ticks)} ticks ran to the end`;
    const ran = run.done === run.ticks ? all : `${String(run.done)} of ${count(run.ticks, "tick")} ran to the end`;
    const probed = sites.filter((site) => site.uptimePercent !== null);
    const worst = probed.toSorted((a, b) => (a.uptimePercent ?? 0) - (b.uptimePercent ?? 0))[0];
    if (worst === undefined) {
      sentences.push(`${ran}.`);
    } else if (worst.uptimePercent === 100) {
      sentences.push(`${ran}, and every site answered every probe.`);
    } else {
      sentences.push(`${ran}, and the lowest site uptime was ${String(worst.uptimePercent)}% (${siteName(worst.url)}).`);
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

function needsHumanLines(facts: NightFacts): string[] {
  const { needsHuman, timeZone } = facts;
  if (needsHuman.length === 0) {
    return ["Nothing. No critical or warning issue is open."];
  }
  const zone = zoneName(timeZone);
  const line = (problem: OpenProblem, bullet: string): string => {
    const where = problem.issue === undefined ? "" : ` ${link(problem.issue)}`;
    const since = problem.since === null ? "" : `, since ${dayAndClock(problem.since, timeZone)} ${zone}`;
    const gone = problem.absentTicks === undefined ? "" : `, not seen in the last ${count(problem.absentTicks, "tick")}`;
    return `${bullet}**${problem.severity}**${where} ${code(problem.title)}${since}${problem.newTonight ? " (new tonight)" : ""}${gone}`;
  };
  // Grouped by root cause: the root's line, then what it explains, indented. A problem with no chain stands alone.
  const shownProblems = needsHuman.slice(0, MAX_LISTED);
  const rootOf = (problem: OpenProblem): string | undefined => problem.root ?? problem.fingerprint;
  const groups = new Map<string, OpenProblem[]>();
  for (const problem of shownProblems) {
    const key = rootOf(problem) ?? `alone-${String(groups.size)}`;
    groups.set(key, [...(groups.get(key) ?? []), problem]);
  }
  const lines = [...groups.entries()].flatMap(([key, members]) => {
    const head = members.find((problem) => problem.fingerprint === key);
    if (head === undefined || members.length === 1) {
      return members.map((problem) => line(problem, "- "));
    }
    return [line(head, "- "), ...members.filter((problem) => problem !== head).map((problem) => line(problem, "  - caused by it: "))];
  });
  const more = needsHuman.length - shownProblems.length;
  return [
    ...lines,
    ...(more > 0 ? [`- and ${String(more)} more open ${code(NIGHT_SHIFT_LABEL)} ${more === 1 ? "issue" : "issues"}`] : []),
    ...(needsHuman.some((problem) => problem.issue === undefined)
      ? ["", "No issue was opened for the lines without a link: they are the last tick's findings, and \"since\" is the first tick of this window that saw them."]
      : []),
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
        `- ${link(problem.issue)} ${code(problem.title)}: opened ${localTime(problem.opened, timeZone).clock}, closed ${localTime(problem.closed, timeZone).clock} ${zone}`,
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
    ({ name, stats, warnMs }) => `| ${code(shown(name))} | ${ms(stats.p50)} | ${ms(stats.p95)} | ${ms(stats.max)} | ${String(stats.over)} of ${String(stats.samples)} (over ${ms(warnMs)}) |`,
  );
  const hour = facts.slowestHour;
  const slowest =
    hour === undefined
      ? []
      : [
          "",
          `Slowest hour of the night: ${localTime(hour.start, timeZone).clock} to ${localTime(Date.parse(hour.start) + 3_600_000, timeZone).clock} ${zoneName(timeZone)}, ${code(shown(hour.name))} at p95 ${ms(hour.p95)} (${String(hour.samples)} samples).`,
        ];
  return ["| Journey | p50 | p95 | Max | Samples over the limit |", "|---|---|---|---|---|", ...rows, ...slowest];
}

function statsTable(facts: NightFacts): string[] {
  const { timeZone } = facts;
  const zone = zoneName(timeZone);
  const rows: [what: string, stat: string, detail: string][] = [];
  for (const site of facts.sites) {
    rows.push(
      site.uptimePercent === null
        ? [`Site ${code(siteName(site.url))}`, "not probed", ""]
        : [
            `Site ${code(siteName(site.url))}`,
            `${String(site.uptimePercent)}% up`,
            `${site.p95Ms === null ? "no answer" : `p95 ${String(site.p95Ms)} ms`}, ${String(site.up)}/${String(site.probes)} probes answered`,
          ],
    );
  }
  for (const cluster of facts.clusters) {
    rows.push([`Cluster ${code(shown(cluster.cluster))}`, `${String(cluster.readOk)}/${String(cluster.ticks)} ticks read OK`, ""]);
  }
  for (const cache of facts.caches) {
    const what = `Tracker cache ${code(shown(cache.period))}`;
    if (cache.readAt === null) {
      rows.push([what, "not read", ""]);
    } else if (cache.ageMinutes === null || cache.cachedAt === null) {
      rows.push([what, "no cache", `read ${localTime(cache.readAt, timeZone).clock} ${zone}`]);
    } else {
      // Read by an earlier tick than the last one: the tracker did not answer at the end of the night.
      const stale = Date.parse(cache.readAt) < Date.parse(facts.run.lastTick ?? cache.readAt);
      const read = stale ? `, last read ${localTime(cache.readAt, timeZone).clock}` : "";
      rows.push([what, `${ageText(cache.ageMinutes)} old`, `rebuilt ${dayAndClock(cache.cachedAt, timeZone)} ${zone}${read}`]);
    }
  }
  return ["| What | Overnight | Detail |", "|---|---|---|", ...rows.map((row) => `| ${row.join(" | ")} |`)];
}

function runLines(facts: NightFacts): string[] {
  const { run } = facts;
  const short = [run.failed > 0 ? `${String(run.failed)} failed` : "", run.unfinished > 0 ? `${String(run.unfinished)} not finished` : ""].filter((part) => part !== "");
  const asked = [
    `applied in ${count(run.triage.applied, "tick")}`,
    run.triage.unavailable > 0 ? `no answer in ${String(run.triage.unavailable)}` : "",
    run.triage.rejected > 0 ? `answer rejected in ${String(run.triage.rejected)}` : "",
  ].filter((part) => part !== "");
  return [
    `- Ticks done: ${String(run.done)} of ${String(run.ticks)}${short.length > 0 ? ` (${short.join(", ")})` : ""}`,
    `- Resumes after a crash: ${String(run.resumes)}`,
    `- Verifier drops: ${String(run.verifierDrops)}`,
    `- Model triage: ${run.triage.on ? `on (${asked.join(", ")})` : "off (no model configured)"}`,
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
  return [
    `# Night Shift morning report: ${longDate(facts.date)}`,
    "",
    `Covers ${dayAndClock(facts.from, timeZone)} to ${dayAndClock(facts.to, timeZone)} ${zone}.`,
    "",
    summary,
    "",
    "## Needs a human",
    "",
    ...needsHumanLines(facts),
    "",
    ...(facts.acknowledged.length === 0 ? [] : ["## Acknowledged", "", ...acknowledgedLines(facts), ""]),
    "## Fixed itself overnight",
    "",
    ...fixedLines(facts),
    "",
    ...(facts.deploys.length === 0 ? [] : ["## Deploys", "", ...deployLines(facts), ""]),
    ...(facts.slowRequests.length === 0 ? [] : ["## Slow requests", "", ...slowRequestLines(facts), ""]),
    ...(facts.notes.length === 0 ? [] : ["## Notes", "", ...noteLines(facts), ""]),
    "## Quiet stats",
    "",
    ...statsTable(facts),
    "",
    "## How the night ran",
    "",
    ...runLines(facts),
    "",
    `Night Shift ran ${count(run.ticks, "tick")} unattended from ${first} to ${last} ${zone}.`,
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

function writeAtomically(file: string, text: string): void {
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
  const file = join(dataDir, "reporter", "state.json");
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
      writeAtomically(file, JSON.stringify(state));
    },
  };
}

/** Where the report of a date is kept: `<dataDir>/reports/YYYY-MM-DD.md`. */
export function reportFile(dataDir: string, date: string): string {
  return join(dataDir, "reports", `${date}.md`);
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
function keptReport(file: string, date: string): string | undefined {
  try {
    const text = readFileSync(file, "utf8");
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

/**
 * Writes the report of `request` and posts it. Safe to run again at any point: the file is written
 * once and then kept, the issue is found by its marker, and the comment by the marker of its date.
 *
 * It does not reject for anything GitHub does: the outcome is then `not-posted`, the report stays
 * due, and the caller runs it again after the next tick.
 */
export async function runReporter(request: ReportRequest, deps: ReporterDeps, options: ReportOptions = {}): Promise<ReportResult> {
  const { dataDir, log, github } = deps;
  const { date } = request;
  const preview = options.preview === true;
  const store = deps.store ?? fileReporterStore(dataDir, log);
  const file = reportFile(dataDir, date);

  let text = preview ? undefined : keptReport(file, date);
  let written: Pick<ReportResult, "summary" | "summaryReason">;
  if (text === undefined) {
    const facts = gatherFacts(request, deps);
    const summary = await writeSummary(facts, deps);
    text = renderReport(facts, summary.text);
    written = { summary: summary.source, ...(summary.reason === undefined ? {} : { summaryReason: summary.reason }) };
    if (!preview) {
      writeAtomically(file, text);
    }
    log.info("reporter.written", { date, from: request.from, to: request.to, ...(preview ? {} : { file }), ...written, ticks: facts.run.ticks, needsHuman: facts.needsHuman.length });
  } else {
    written = { summary: "kept" };
    log.info("reporter.kept", { date, file, message: "the report was written by an earlier run and is posted as it is" });
  }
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

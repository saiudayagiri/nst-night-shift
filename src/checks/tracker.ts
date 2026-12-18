import type { Thresholds, TrackerConfig } from "../config.ts";
import { makeFinding, type Finding, type Severity } from "../findings.ts";

/**
 * The Data Checker. It asks the tracker whether its server is up and how old the leaderboard cache
 * of each period is, and turns the answers into Findings and one measurement per period. Plain
 * code, no model.
 *
 * It only ever sends GET, to two paths: the health check and the cache metadata of a period. Read
 * with GET, the refresh endpoint answers from memory and starts nothing; any other method would
 * start a full rebuild, which has taken the pod down before. So there is one place that sends
 * (`get`), its method is a literal, and the guard in `test/checks/tracker.test.ts` reads this file
 * and fails on any other method, path or way out.
 *
 * Only `cachedAt` and `count` are read from an answer. Nothing else of it reaches a Finding, a
 * note or a log line, so no leaderboard entry and no student's name can.
 */

export type TrackerFindingKind = "tracker-down" | "tracker-stale" | "tracker-count-drop";

/** Tracker findings are about no cluster: this is what they carry in `Finding.cluster`. */
export const TRACKER_SCOPE = "tracker";

/** The whole surface. */
export const TRACKER_ROUTES = { health: "/api/health", refresh: "/api/refresh" } as const;

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const REQUEST_HEADERS = { accept: "application/json", "user-agent": "nst-night-shift (data checker)" };

export type TrackerThresholds = Pick<Thresholds, "trackerStaleHours" | "trackerCountDropPercent" | "siteTimeoutSeconds">;

// --- what is injected ---

export interface TrackerRequest {
  readonly method: "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect: "follow";
  readonly signal: AbortSignal;
}

/** The part of a fetch `Response` the checker reads. */
export interface TrackerResponse {
  readonly status: number;
  json(): Promise<unknown>;
}

/** The global `fetch` fits. Tests pass a fake. */
export type TrackerFetch = (url: string, init: TrackerRequest) => Promise<TrackerResponse>;

export interface TrackerCheckOptions {
  /** Default: the global `fetch`. */
  readonly fetch?: TrackerFetch;
}

// --- what comes out ---

/** The cache of one period as one tick saw it. A later tick reads these back as `history`. */
export interface TrackerMeasurement {
  readonly period: string;
  /** ISO time of the tick, the same as the `firstSeen` of its findings. */
  readonly timestamp: string;
  /** When the tracker last rebuilt this period's cache. Null when it has none. */
  readonly cachedAt: string | null;
  /** How many entries the cache holds. */
  readonly count: number;
}

export interface TrackerCheckContext {
  /** The time of the tick. It becomes `firstSeen` and every measurement's `timestamp`. */
  readonly now: Date;
  readonly thresholds: TrackerThresholds;
  /**
   * Measurements from earlier ticks, any periods, in any order. The checker keeps no state, so
   * this is the only source of a previous count: without it `tracker-count-drop` never fires.
   */
  readonly history?: readonly TrackerMeasurement[];
}

export interface TrackerCheckResult {
  readonly findings: Finding[];
  /** One per period that answered, in the order the periods were given. Save them for the next tick. */
  readonly measurements: TrackerMeasurement[];
  /** What could not be read, and why, as codes. For the run log and the report; no issue is filed for these. */
  readonly notes: string[];
  /**
   * False when the server is down or a period could not be read, so a finding that is missing may
   * only be unread, not fixed. The caller then names `TRACKER_SCOPE` in the Clerk's `uncheckedScopes`.
   */
  readonly complete: boolean;
}

// --- small helpers ---

function finding(
  context: TrackerCheckContext,
  kind: TrackerFindingKind,
  severity: Severity,
  subject: string,
  detail: string,
): Finding {
  return makeFinding({ cluster: TRACKER_SCOPE, kind, severity, subject, detail, firstSeen: context.now });
}

/** `49 h 6 min`, or `35 min` under an hour. */
function age(ms: number): string {
  const hours = Math.floor(ms / HOUR_MS);
  const minutes = Math.floor((ms % HOUR_MS) / MINUTE_MS);
  return hours === 0 ? `${String(minutes)} min` : `${String(hours)} h ${String(minutes)} min`;
}

/** A percentage with at most one decimal: `7.4`, `50`. */
function percent(value: number): string {
  return String(Math.round(value * 10) / 10);
}

/** Why a request failed, as a code: the first `code` on the error or its causes, else the error's name. Never the message. */
function errorCode(error: unknown): string {
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code !== "") {
      return code;
    }
    current = current.cause;
  }
  return error instanceof Error ? error.name : "error";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** `tracker/<host>`: what the server's own finding is filed under. */
export function trackerSubject(url: string): string {
  return `tracker/${new URL(url).host}`;
}

/** `tracker/<host>/<period>`: every period has its own subject, and so its own issue. */
export function periodSubject(url: string, period: string): string {
  return `${trackerSubject(url)}/${period}`;
}

// --- one request ---

type Reply = { readonly answered: true; readonly status: number; readonly data: unknown } | { readonly answered: false; readonly reason: string };

class RequestTimeoutError extends Error {}

/**
 * The one place a request leaves from. The method is a literal and the path comes from
 * `TRACKER_ROUTES`. It never rejects: no answer is a reply with a reason.
 */
async function get(
  doFetch: TrackerFetch,
  origin: string,
  route: keyof typeof TRACKER_ROUTES,
  query: Readonly<Record<string, string>>,
  timeoutMs: number,
): Promise<Reply> {
  const url = new URL(TRACKER_ROUTES[route], origin);
  url.search = new URLSearchParams(query).toString();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A race as well as the abort signal: a fetch that ignores the signal must not hold the tick up.
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new RequestTimeoutError());
      controller.abort();
    }, timeoutMs);
  });
  const answer = async (): Promise<Reply> => {
    const response = await doFetch(url.href, {
      method: "GET",
      headers: REQUEST_HEADERS,
      redirect: "follow",
      signal: controller.signal,
    });
    // A body that is not JSON still has a status, and the status is what gets reported.
    const data = await response.json().catch(() => undefined);
    return { answered: true, status: response.status, data };
  };
  try {
    return await Promise.race([answer(), timeout]);
  } catch (error) {
    const timedOut = error instanceof RequestTimeoutError || controller.signal.aborted;
    return { answered: false, reason: timedOut ? `timeout after ${String(timeoutMs / 1000)} s` : errorCode(error) };
  } finally {
    clearTimeout(timer);
  }
}

// --- reading the answers ---

/** What is wrong with the health answer, or undefined when it is `{"ok":true}` under HTTP 200. */
function healthProblem(reply: Reply): string | undefined {
  if (!reply.answered) {
    return `no answer: ${reply.reason}`;
  }
  if (reply.status !== 200) {
    return `HTTP ${String(reply.status)}`;
  }
  return isRecord(reply.data) && reply.data.ok === true ? undefined : "HTTP 200 without ok: true";
}

interface PeriodCache {
  readonly cachedAt: string | null;
  readonly count: number;
}

/** The two fields the checker uses, or the reason the answer cannot be used. Everything else in the answer is dropped here. */
function readCache(reply: Reply): PeriodCache | string {
  if (!reply.answered) {
    return reply.reason;
  }
  if (reply.status !== 200) {
    return `HTTP ${String(reply.status)}`;
  }
  const { data } = reply;
  if (!isRecord(data)) {
    return "unexpected answer";
  }
  const { cachedAt, count } = data;
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
    return "unexpected answer";
  }
  if (cachedAt === null) {
    return { cachedAt, count };
  }
  return typeof cachedAt === "string" && !Number.isNaN(Date.parse(cachedAt)) ? { cachedAt, count } : "unexpected answer";
}

/**
 * `tracker-stale` when a period's cache is older than `trackerStaleHours` (warning) or is not
 * there at all (critical: that leaderboard is empty). Undefined when the cache is young enough.
 */
export function staleFinding(url: string, measurement: TrackerMeasurement, context: TrackerCheckContext): Finding | undefined {
  const { period, cachedAt, count } = measurement;
  const subject = periodSubject(url, period);
  const limit = context.thresholds.trackerStaleHours;
  if (cachedAt === null) {
    const detail = `the tracker has no cache for period ${period}: cachedAt is null and the count is ${String(count)}`;
    return finding(context, "tracker-stale", "critical", subject, detail);
  }
  const ageMs = context.now.getTime() - Date.parse(cachedAt);
  if (ageMs <= limit * HOUR_MS) {
    return undefined;
  }
  const detail =
    `the cache for period ${period} was last rebuilt ${age(ageMs)} ago, at ${new Date(cachedAt).toISOString()} ` +
    `(limit ${String(limit)} h); it holds ${String(count)} ${count === 1 ? "entry" : "entries"}`;
  return finding(context, "tracker-stale", "warning", subject, detail);
}

/** The newest measurement of the period from before this tick. */
function previousOf(period: string, context: TrackerCheckContext): TrackerMeasurement | undefined {
  const now = context.now.getTime();
  return (context.history ?? [])
    .filter((measurement) => measurement.period === period && Date.parse(measurement.timestamp) < now)
    .toSorted((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
}

/**
 * `tracker-count-drop` (warning) when a period's count fell by more than `trackerCountDropPercent`
 * since the previous tick's measurement in `context.history`. A period that has no cache now is
 * left to `tracker-stale`, which already says the count is zero.
 */
export function countDropFinding(url: string, measurement: TrackerMeasurement, context: TrackerCheckContext): Finding | undefined {
  const previous = previousOf(measurement.period, context);
  if (previous === undefined || previous.count <= 0 || measurement.cachedAt === null) {
    return undefined;
  }
  const drop = ((previous.count - measurement.count) / previous.count) * 100;
  const limit = context.thresholds.trackerCountDropPercent;
  if (drop <= limit) {
    return undefined;
  }
  const detail =
    `the count for period ${measurement.period} fell from ${String(previous.count)} to ${String(measurement.count)} ` +
    `(${percent(drop)}%, limit ${String(limit)}%) since the tick at ${previous.timestamp}`;
  return finding(context, "tracker-count-drop", "warning", periodSubject(url, measurement.period), detail);
}

// --- the check ---

/**
 * Checks the tracker and never rejects. It sends one GET for the health check and, when that is
 * fine, one GET per period, one after another: the pod is fragile.
 *
 * - `tracker-down` (critical): the health check did not answer `{"ok":true}`. The periods are then not asked.
 * - `tracker-stale` (warning, critical with no cache): per period, see `staleFinding`.
 * - `tracker-count-drop` (warning): per period, see `countDropFinding`. It needs `context.history`.
 */
export async function checkTracker(
  tracker: TrackerConfig,
  context: TrackerCheckContext,
  options: TrackerCheckOptions = {},
): Promise<TrackerCheckResult> {
  const doFetch: TrackerFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = context.thresholds.siteTimeoutSeconds * 1000;
  const { origin } = new URL(tracker.url);

  const down = healthProblem(await get(doFetch, origin, "health", {}, timeoutMs));
  if (down !== undefined) {
    return {
      findings: [finding(context, "tracker-down", "critical", trackerSubject(tracker.url), `GET ${TRACKER_ROUTES.health}: ${down}`)],
      measurements: [],
      notes: [`tracker periods not checked: ${TRACKER_ROUTES.health} is not ok`],
      complete: false,
    };
  }

  const findings: Finding[] = [];
  const measurements: TrackerMeasurement[] = [];
  const notes: string[] = [];
  for (const period of tracker.periods) {
    const cache = readCache(await get(doFetch, origin, "refresh", { period }, timeoutMs));
    if (typeof cache === "string") {
      notes.push(`tracker period ${period} not checked: ${cache}`);
      continue;
    }
    const measurement: TrackerMeasurement = { period, timestamp: context.now.toISOString(), ...cache };
    measurements.push(measurement);
    for (const found of [staleFinding(tracker.url, measurement, context), countDropFinding(tracker.url, measurement, context)]) {
      if (found !== undefined) {
        findings.push(found);
      }
    }
  }
  return { findings, measurements, notes, complete: notes.length === 0 };
}

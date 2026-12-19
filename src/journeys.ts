import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JourneyConfig } from "./config.ts";
import { makeFinding, type Finding } from "./findings.ts";
import { SITES_SCOPE } from "./checks/sites.ts";

/**
 * User journeys (Task 10e): the requests a visitor makes, timed. The pulse loop sends each journey's
 * GET every `everySeconds` and appends `{journey, ts, status, ms, ttfbMs}` to the pulse file. A tick
 * reads the samples since the last tick and files `slow-request` Findings. Only GET, no cookies, one
 * request at a time per host (the tracker pod is fragile).
 */

export const JOURNEY_USER_AGENT = "nst-night-shift";

export interface JourneySample {
  readonly journey: string;
  /** ISO time the request started. */
  readonly ts: string;
  /** Null when no answer came: refused, reset or timed out. */
  readonly status: number | null;
  /** Milliseconds until the whole body was read. For a timeout: how long it ran before it was cut. Null when it failed otherwise. */
  readonly ms: number | null;
  /** Milliseconds until the first byte (the headers). Null when none came. */
  readonly ttfbMs: number | null;
  /** True when the request was cut at `critMs`. */
  readonly timedOut?: true;
}

export interface JourneyResponse {
  readonly status: number;
  arrayBuffer(): Promise<unknown>;
}

export type JourneyFetch = (
  url: string,
  init: { method: "GET"; redirect: "follow"; headers: Record<string, string>; signal: AbortSignal },
) => Promise<JourneyResponse>;

export interface JourneySampleOptions {
  readonly fetch?: JourneyFetch;
  readonly clock?: () => number;
}

/** One timed GET. It never rejects. */
export async function sampleJourney(journey: Pick<JourneyConfig, "name" | "url" | "critMs">, options: JourneySampleOptions = {}): Promise<JourneySample> {
  const clock = options.clock ?? Date.now;
  const send: JourneyFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const started = clock();
  const ts = new Date(started).toISOString();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, journey.critMs);
  try {
    const response = await send(journey.url, { method: "GET", redirect: "follow", headers: { "user-agent": JOURNEY_USER_AGENT }, signal: controller.signal });
    const ttfbMs = clock() - started;
    await response.arrayBuffer();
    return { journey: journey.name, ts, status: response.status, ms: clock() - started, ttfbMs };
  } catch {
    return controller.signal.aborted
      ? { journey: journey.name, ts, status: null, ms: Math.max(journey.critMs, clock() - started), ttfbMs: null, timedOut: true }
      : { journey: journey.name, ts, status: null, ms: null, ttfbMs: null };
  } finally {
    clearTimeout(timer);
  }
}

/** Runs one task at a time for each host, in the order asked. Tasks must not reject. */
export class HostGate {
  readonly #tails = new Map<string, Promise<unknown>>();

  run<T>(url: string, task: () => Promise<T>): Promise<T> {
    const host = URL.canParse(url) ? new URL(url).host : url;
    const result = (this.#tails.get(host) ?? Promise.resolve()).then(task);
    this.#tails.set(host, result.catch(() => undefined));
    return result;
  }
}

// --- reading the samples back ---

export function isJourneySample(value: unknown): value is JourneySample {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const sample = value as Record<string, unknown>;
  return typeof sample.journey === "string" && typeof sample.ts === "string" && !Number.isNaN(Date.parse(sample.ts));
}

/** The journey samples with `since < ts <= until`, from the pulse day files they can be in. A line cut short is skipped. */
export function readJourneys(dataDir: string, since: Date, until: Date): JourneySample[] {
  const samples: JourneySample[] = [];
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  for (let at = Date.parse(day(since.getTime())); at <= until.getTime(); at += 86_400_000) {
    const file = join(dataDir, "pulse", `${day(at)}.jsonl`);
    if (!existsSync(file)) {
      continue;
    }
    for (const line of readFileSync(file, "utf8").split("\n")) {
      try {
        const sample: unknown = JSON.parse(line);
        if (isJourneySample(sample) && Date.parse(sample.ts) > since.getTime() && Date.parse(sample.ts) <= until.getTime()) {
          samples.push(sample);
        }
      } catch {
        // Empty or cut short.
      }
    }
  }
  return samples;
}

// --- numbers ---

/** The `p`th percentile (0 to 100) by nearest rank. */
export function percentile(values: readonly number[], p: number): number | undefined {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((sorted.length * p) / 100) - 1)];
}

export interface JourneyStats {
  /** Samples that have a time (a timeout has one: how long it ran). */
  readonly samples: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
  /** Samples slower than `warnMs`. */
  readonly over: number;
  readonly timedOut: number;
  /** The 95th percentile of the time to first byte, when any first byte came. */
  readonly ttfbP95: number | undefined;
}

/** The numbers of one journey's samples, or undefined when none has a time. A failed connection has none: `site-flapping` is about those. */
export function journeyStats(samples: readonly JourneySample[], journey: Pick<JourneyConfig, "warnMs">): JourneyStats | undefined {
  const times = samples.flatMap((sample) => (sample.ms === null ? [] : [sample.ms]));
  const p50 = percentile(times, 50);
  const p95 = percentile(times, 95);
  if (p50 === undefined || p95 === undefined) {
    return undefined;
  }
  return {
    samples: times.length,
    p50,
    p95,
    max: Math.max(...times),
    over: times.filter((ms) => ms > journey.warnMs).length,
    timedOut: samples.filter((sample) => sample.timedOut === true).length,
    ttfbP95: percentile(samples.flatMap((sample) => (sample.ttfbMs === null ? [] : [sample.ttfbMs])), 95),
  };
}

/** A journey is slow with a p95 over `warnMs` or three samples over it. */
export const SLOW_MIN_OVER = 3;

const ms = (value: number): string => `${String(Math.round(value))} ms`;

/** Where the time went: waiting for the server, or moving the page. */
function whereTheTimeWent(stats: JourneyStats): string {
  if (stats.ttfbP95 === undefined) {
    return "no first byte arrived";
  }
  return stats.ttfbP95 * 2 >= stats.p95
    ? `time to first byte p95 ${ms(stats.ttfbP95)} of ${ms(stats.p95)} in all: the server is slow to start answering (server work)`
    : `time to first byte p95 ${ms(stats.ttfbP95)} of ${ms(stats.p95)} in all: the first byte is fast and the rest is slow (a big page or the network)`;
}

/**
 * `slow-request`, one per journey whose samples show it: a warning when the p95 is over `warnMs` or
 * at least three samples are, a critical when the p95 is over `critMs` or any sample timed out at it.
 */
export function slowRequestFindings(samples: readonly JourneySample[], journeys: readonly JourneyConfig[], now: Date): Finding[] {
  return journeys.flatMap((journey) => {
    const stats = journeyStats(
      samples.filter((sample) => sample.journey === journey.name),
      journey,
    );
    if (stats === undefined) {
      return [];
    }
    const critical = stats.p95 > journey.critMs || stats.timedOut > 0;
    if (!critical && stats.p95 <= journey.warnMs && stats.over < SLOW_MIN_OVER) {
      return [];
    }
    const timeouts = stats.timedOut > 0 ? `, ${String(stats.timedOut)} timed out at ${ms(journey.critMs)}` : "";
    const detail = `p50 ${ms(stats.p50)}, p95 ${ms(stats.p95)}, max ${ms(stats.max)}; ${String(stats.over)} of ${String(stats.samples)} samples over ${ms(journey.warnMs)}${timeouts}; ${whereTheTimeWent(stats)}`;
    return [makeFinding({ cluster: SITES_SCOPE, kind: "slow-request", severity: critical ? "critical" : "warning", subject: journeySubject(journey.name), detail, firstSeen: now })];
  });
}

export function journeySubject(name: string): string {
  return `journey/${name}`;
}

// --- the morning report ---

export interface JourneyLine {
  readonly name: string;
  readonly url: string;
  readonly warnMs: number;
  readonly stats: JourneyStats;
}

export interface SlowestHour {
  readonly name: string;
  /** ISO time the hour starts: the window's start plus whole hours. */
  readonly start: string;
  readonly p95: number;
  readonly samples: number;
}

/** One line per journey that has samples in the window. */
export function journeyLines(samples: readonly JourneySample[], journeys: readonly JourneyConfig[]): JourneyLine[] {
  return journeys.flatMap((journey) => {
    const stats = journeyStats(
      samples.filter((sample) => sample.journey === journey.name),
      journey,
    );
    return stats === undefined ? [] : [{ name: journey.name, url: journey.url, warnMs: journey.warnMs, stats }];
  });
}

const HOUR_MS = 3_600_000;

/** The hour of the window, counted from `from`, in which a journey's p95 was the highest. Undefined without samples. */
export function slowestHour(samples: readonly JourneySample[], journeys: readonly JourneyConfig[], from: Date): SlowestHour | undefined {
  let slowest: SlowestHour | undefined;
  for (const journey of journeys) {
    const byHour = new Map<number, number[]>();
    for (const sample of samples) {
      if (sample.journey !== journey.name || sample.ms === null) {
        continue;
      }
      const hour = Math.floor((Date.parse(sample.ts) - from.getTime()) / HOUR_MS);
      byHour.set(hour, [...(byHour.get(hour) ?? []), sample.ms]);
    }
    for (const [hour, times] of byHour) {
      const p95 = percentile(times, 95);
      if (p95 !== undefined && (slowest === undefined || p95 > slowest.p95)) {
        slowest = { name: journey.name, start: new Date(from.getTime() + hour * HOUR_MS).toISOString(), p95, samples: times.length };
      }
    }
  }
  return slowest;
}

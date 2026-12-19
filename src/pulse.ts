import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeFinding, type Finding } from "./findings.ts";
import { siteSubject, SITES_SCOPE } from "./checks/sites.ts";
import type { RunLog } from "./log.ts";
import type { JourneyConfig } from "./config.ts";
import { HostGate, sampleJourney, type JourneyFetch, type JourneySample } from "./journeys.ts";

/**
 * The pulse: a light loop in the same process. Every `pulseSeconds` it sends one GET to each pulse
 * URL (5 s timeout) and appends `{url, ts, ok, status, ms}` to `$DATA_DIR/pulse/YYYY-MM-DD.jsonl`
 * (UTC day). No model, no GitHub, no retry. A tick reads the samples since the last tick and
 * turns them into `site-flapping` Findings, to catch the 30-second drops of a tunnel that a
 * 30-minute tick misses. `ok` is the Site Prober's: an answer under 500.
 */

export const PULSE_TIMEOUT_MS = 5000;
/** A URL with at least this many separate outages in the window is flapping. */
export const FLAP_MIN_OUTAGES = 2;
/** So is one with at least this much time down. */
export const FLAP_MIN_DOWNTIME_MS = 2 * 60_000;

export interface PulseSample {
  readonly url: string;
  /** ISO time the request started. */
  readonly ts: string;
  readonly ok: boolean;
  readonly status: number | null;
  readonly ms: number | null;
}

export type PulseFetch = (url: string, init: { method: "GET"; redirect: "follow"; signal: AbortSignal }) => Promise<{ status: number }>;

export interface PulseOptions {
  readonly urls: readonly string[];
  readonly intervalMs: number;
  readonly dataDir: string;
  readonly log: Pick<RunLog, "warn">;
  readonly fetch?: PulseFetch;
  readonly timeoutMs?: number;
  readonly clock?: () => number;
  /** The user journeys (Task 10e) timed by the same loop. Their samples go to the same file. */
  readonly journeys?: readonly JourneyConfig[];
  readonly journeyFetch?: JourneyFetch;
}

export interface Pulse {
  stop(): void;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const pulseFile = (dataDir: string, day: string): string => join(dataDir, "pulse", `${day}.jsonl`);

/** One GET. It never rejects. */
export async function samplePulse(url: string, options: Pick<PulseOptions, "fetch" | "timeoutMs" | "clock">): Promise<PulseSample> {
  const clock = options.clock ?? Date.now;
  const send: PulseFetch = options.fetch ?? ((target, init) => fetch(target, init));
  const started = clock();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, options.timeoutMs ?? PULSE_TIMEOUT_MS);
  try {
    const { status } = await send(url, { method: "GET", redirect: "follow", signal: controller.signal });
    return { url, ts: new Date(started).toISOString(), ok: status < 500, status, ms: clock() - started };
  } catch {
    return { url, ts: new Date(started).toISOString(), ok: false, status: null, ms: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts the loop. The first round runs at once. `stop` ends it; a round in flight is not written.
 * The journeys have a loop each, every `everySeconds`. All requests to one host, pulse and journeys,
 * go one at a time through a gate: never a parallel burst on the same host.
 */
export function startPulse(options: PulseOptions): Pulse {
  const clock = options.clock ?? Date.now;
  const gate = new HostGate();
  let stopped = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const append = (samples: readonly (PulseSample | JourneySample)[]): void => {
    try {
      mkdirSync(join(options.dataDir, "pulse"), { recursive: true });
      appendFileSync(pulseFile(options.dataDir, dayOf(clock())), samples.map((sample) => `${JSON.stringify(sample)}\n`).join(""));
    } catch (error) {
      options.log.warn("pulse.write_failed", { error: error instanceof Error ? error.name : "error" });
    }
  };
  /** Runs `round` now and again after `everyMs`, until stopped. */
  const every = (everyMs: number, round: () => Promise<void>): void => {
    const loop = async (): Promise<void> => {
      await round();
      if (!stopped) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          void loop();
        }, everyMs);
        timers.add(timer);
      }
    };
    void loop();
  };

  if (options.urls.length > 0) {
    every(options.intervalMs, async () => {
      const samples = await Promise.all(options.urls.map((url) => gate.run(url, () => samplePulse(url, options))));
      if (!stopped) {
        append(samples);
      }
    });
  }
  for (const journey of options.journeys ?? []) {
    every(journey.everySeconds * 1000, async () => {
      const sample = await gate.run(journey.url, () => sampleJourney(journey, { ...(options.journeyFetch === undefined ? {} : { fetch: options.journeyFetch }), clock }));
      if (!stopped) {
        append([sample]);
      }
    });
  }
  return {
    stop() {
      stopped = true;
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
    },
  };
}

/** The samples with `since < ts <= until`, from the day files they can be in. A line cut short is skipped. */
export function readPulse(dataDir: string, since: Date, until: Date): PulseSample[] {
  const samples: PulseSample[] = [];
  for (let day = Date.parse(dayOf(since.getTime())); day <= until.getTime(); day += 86_400_000) {
    const file = pulseFile(dataDir, dayOf(day));
    if (!existsSync(file)) {
      continue;
    }
    for (const line of readFileSync(file, "utf8").split("\n")) {
      try {
        const sample = JSON.parse(line) as PulseSample;
        const at = Date.parse(sample.ts);
        if (typeof sample.url === "string" && typeof sample.ok === "boolean" && at > since.getTime() && at <= until.getTime()) {
          samples.push(sample);
        }
      } catch {
        // Empty or cut short.
      }
    }
  }
  return samples;
}

export interface Outage {
  readonly start: number;
  /** Until the first good sample after it, or one interval past its last bad one when none came. */
  readonly end: number;
}

/** The runs of bad samples of one URL, oldest first. */
export function outagesOf(samples: readonly PulseSample[], intervalMs: number): Outage[] {
  const sorted = samples.toSorted((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const outages: { start: number; end: number }[] = [];
  let open: { start: number; end: number } | undefined;
  for (const sample of sorted) {
    const at = Date.parse(sample.ts);
    if (!sample.ok) {
      open ??= { start: at, end: at };
      open.end = at + intervalMs;
    } else if (open !== undefined) {
      open.end = at;
      outages.push(open);
      open = undefined;
    }
  }
  if (open !== undefined) {
    outages.push(open);
  }
  return outages;
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds >= 120 ? `${String(Math.round(seconds / 60))} min` : `${String(seconds)} s`;
}

/** `site-flapping` (warning) for each URL with two or more separate outages or two minutes down. Counts and times only. */
export function flappingFindings(samples: readonly PulseSample[], intervalMs: number, now: Date): Finding[] {
  const urls = [...new Set(samples.map((sample) => sample.url))];
  return urls.flatMap((url) => {
    const outages = outagesOf(samples.filter((sample) => sample.url === url), intervalMs);
    const total = outages.reduce((sum, outage) => sum + (outage.end - outage.start), 0);
    if (outages.length < FLAP_MIN_OUTAGES && total < FLAP_MIN_DOWNTIME_MS) {
      return [];
    }
    const longest = Math.max(...outages.map((outage) => outage.end - outage.start));
    const detail = `${String(outages.length)} outage${outages.length === 1 ? "" : "s"} in the last tick interval (pulse every ${duration(intervalMs)}), ${duration(total)} down in all, longest ${duration(longest)}`;
    return [makeFinding({ cluster: SITES_SCOPE, kind: "site-flapping", severity: "warning", subject: siteSubject(url), detail, firstSeen: now })];
  });
}

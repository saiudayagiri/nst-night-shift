import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { RestartCounts } from "./checks/cluster.ts";
import type { SiteMeasurement } from "./checks/sites.ts";
import type { TrackerMeasurement } from "./checks/tracker.ts";
import { defaultDataDir, type RunLog } from "./log.ts";

/**
 * What the checks measured in earlier ticks, kept under `<dataDir>/history`. The checks keep no
 * state of their own: the `slow` rule needs a site's earlier latencies, `tracker-count-drop` the
 * previous count, and the restart rule the restart counts from an hour ago.
 *
 * Each series is a directory of day files, `<series>/YYYY-MM-DD.jsonl` (UTC day of the tick), one
 * line per tick. A line is appended and never rewritten. A tick that runs twice after a crash adds
 * a second line with the same time and the later line wins. A line cut short by a kill is skipped.
 * Pruning deletes whole day files.
 */

export const HISTORY_KEEP_DAYS = 7;

/** The restart rule looks one hour back. A snapshot this far from that mark is still used. */
const RESTART_SNAPSHOT_MIN_AGE_MS = 50 * 60_000;
const RESTART_SNAPSHOT_MAX_AGE_MS = 90 * 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

const SERIES = ["sites", "tracker", "restarts"] as const;
type Series = (typeof SERIES)[number];

const siteMeasurementSchema = z.object({
  url: z.string(),
  timestamp: z.string(),
  status: z.number().nullable(),
  latencyMs: z.number().nullable(),
  tlsDaysLeft: z.number().nullable(),
  ok: z.boolean(),
});

const trackerMeasurementSchema = z.object({
  period: z.string(),
  timestamp: z.string(),
  cachedAt: z.string().nullable(),
  count: z.number(),
});

const lineSchemas = {
  sites: z.object({ timestamp: z.string(), measurements: z.array(siteMeasurementSchema) }),
  tracker: z.object({ timestamp: z.string(), measurements: z.array(trackerMeasurementSchema) }),
  restarts: z.object({ timestamp: z.string(), cluster: z.string(), counts: z.record(z.string(), z.number()) }),
};

type Line<S extends Series> = z.infer<(typeof lineSchemas)[S]>;

export interface RestartSnapshot {
  /** ISO time of the tick that took it. */
  readonly timestamp: string;
  readonly counts: RestartCounts;
}

export interface History {
  /** `<dataDir>/history`. */
  readonly dir: string;
  /** Saves the measurements of the tick at `now`. Nothing is written for an empty list. */
  saveSites(now: Date, measurements: readonly SiteMeasurement[]): void;
  saveTracker(now: Date, measurements: readonly TrackerMeasurement[]): void;
  saveRestarts(now: Date, cluster: string, counts: RestartCounts): void;
  /** Every site measurement of the last 7 days from before `now`: this tick's own are left out. */
  sitesBefore(now: Date): SiteMeasurement[];
  trackerBefore(now: Date): TrackerMeasurement[];
  /** The site measurements of the ticks after `from` up to and with `to`, oldest first. For the Reporter. */
  sitesBetween(from: Date, to: Date): SiteMeasurement[];
  trackerBetween(from: Date, to: Date): TrackerMeasurement[];
  /**
   * The cluster's restart counts from about an hour before `now`: the snapshot nearest to that
   * mark among those 50 to 90 minutes old. Undefined when there is none, and then the restart rule
   * covers only pods younger than an hour.
   */
  restartsAnHourAgo(now: Date, cluster: string): RestartSnapshot | undefined;
  /** Deletes the day files of days that ended more than 7 days before `now`. Returns what it deleted. */
  prune(now: Date): string[];
}

export interface HistoryOptions {
  /** Defaults to `$DATA_DIR`, or `./data` when that is unset or empty. */
  readonly dataDir?: string;
  /** Unreadable lines and files are reported here. */
  readonly log?: Pick<RunLog, "warn">;
  /** Default: 7. */
  readonly keepDays?: number;
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function fileHistory(options: HistoryOptions = {}): History {
  const dir = join(options.dataDir ?? defaultDataDir(), "history");
  const keepMs = (options.keepDays ?? HISTORY_KEEP_DAYS) * DAY_MS;
  const { log } = options;

  function append<S extends Series>(series: S, now: Date, line: Line<S>): void {
    const seriesDir = join(dir, series);
    mkdirSync(seriesDir, { recursive: true });
    // The newline goes first too: a line cut short by a kill must not swallow the next one.
    appendFileSync(join(seriesDir, `${dayOf(now.getTime())}.jsonl`), `\n${JSON.stringify(line)}\n`);
  }

  function dayFiles(series: Series): string[] {
    try {
      return readdirSync(join(dir, series))
        .filter((name) => DAY_FILE.test(name))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch {
      return [];
    }
  }

  /** The lines of the series with `from <= timestamp < before`, oldest first, the later line of a tick only. */
  function read<S extends Series>(series: S, from: number, before: number, keyOf: (line: Line<S>) => string): Line<S>[] {
    const latest = new Map<string, Line<S>>();
    for (const name of dayFiles(series)) {
      const day = Date.parse(`${name.slice(0, 10)}T00:00:00.000Z`);
      if (day + DAY_MS <= from || day >= before) {
        continue;
      }
      let text: string;
      try {
        text = readFileSync(join(dir, series, name), "utf8");
      } catch {
        log?.warn("history.unreadable", { series, file: name });
        continue;
      }
      let skipped = 0;
      for (const raw of text.split("\n")) {
        if (raw === "") {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          skipped += 1;
          continue;
        }
        const result = lineSchemas[series].safeParse(parsed);
        const time = result.success ? Date.parse(result.data.timestamp) : Number.NaN;
        if (!result.success || Number.isNaN(time)) {
          skipped += 1;
        } else if (time >= from && time < before) {
          const line = result.data as Line<S>;
          latest.set(keyOf(line), line);
        }
      }
      if (skipped > 0) {
        log?.warn("history.lines_skipped", { series, file: name, lines: skipped });
      }
    }
    return [...latest.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  }

  function window(now: Date): [from: number, before: number] {
    return [now.getTime() - keepMs, now.getTime()];
  }

  return {
    dir,
    saveSites(now, measurements) {
      if (measurements.length > 0) {
        append("sites", now, { timestamp: now.toISOString(), measurements: [...measurements] });
      }
    },
    saveTracker(now, measurements) {
      if (measurements.length > 0) {
        append("tracker", now, { timestamp: now.toISOString(), measurements: [...measurements] });
      }
    },
    saveRestarts(now, cluster, counts) {
      append("restarts", now, { timestamp: now.toISOString(), cluster, counts: { ...counts } });
    },
    sitesBefore(now) {
      return read("sites", ...window(now), (line) => line.timestamp).flatMap((line) => line.measurements);
    },
    trackerBefore(now) {
      return read("tracker", ...window(now), (line) => line.timestamp).flatMap((line) => line.measurements);
    },
    // `read` takes `from <= time < before`: one millisecond on each end makes it `from < time <= to`.
    sitesBetween(from, to) {
      return read("sites", from.getTime() + 1, to.getTime() + 1, (line) => line.timestamp).flatMap((line) => line.measurements);
    },
    trackerBetween(from, to) {
      return read("tracker", from.getTime() + 1, to.getTime() + 1, (line) => line.timestamp).flatMap((line) => line.measurements);
    },
    restartsAnHourAgo(now, cluster) {
      const mark = now.getTime() - HOUR_MS;
      const distance = (line: Line<"restarts">): number => Math.abs(Date.parse(line.timestamp) - mark);
      // `before` is exclusive, so one millisecond is added to take in a snapshot exactly 50 minutes old.
      const nearest = read(
        "restarts",
        now.getTime() - RESTART_SNAPSHOT_MAX_AGE_MS,
        now.getTime() - RESTART_SNAPSHOT_MIN_AGE_MS + 1,
        (line) => `${line.cluster}\n${line.timestamp}`,
      )
        .filter((line) => line.cluster === cluster)
        .sort((a, b) => distance(a) - distance(b))[0];
      return nearest === undefined ? undefined : { timestamp: nearest.timestamp, counts: nearest.counts };
    },
    prune(now) {
      const cutoff = now.getTime() - keepMs;
      const deleted: string[] = [];
      for (const series of SERIES) {
        for (const name of dayFiles(series)) {
          // A day file goes once its whole day is older than the cutoff.
          if (Date.parse(`${name.slice(0, 10)}T00:00:00.000Z`) + DAY_MS <= cutoff) {
            rmSync(join(dir, series, name), { force: true, recursive: true });
            deleted.push(`${series}/${name}`);
          }
        }
      }
      return deleted;
    },
  };
}

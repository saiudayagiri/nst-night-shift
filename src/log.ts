import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { safePath } from "./paths.ts";

export type LogLevel = "info" | "warn" | "error";
export type LogFields = Readonly<Record<string, unknown>>;

export interface RunLogOptions {
  /** Defaults to `$DATA_DIR`, or `./data` when that is unset or empty. */
  dataDir?: string;
  /** Clock. Tests pass a fixed one. */
  now?: () => Date;
}

export interface RunLog {
  /** Where the daily files go: `<dataDir>/runlog`. */
  readonly dir: string;
  /** Appends one JSON line and returns the path of the file it went to. */
  write(level: LogLevel, event: string, fields?: LogFields): string;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

/** `$DATA_DIR`, or `data` when that is unset or empty. Run logs and checkpoints both live under it. */
export function defaultDataDir(): string {
  const fromEnv = process.env.DATA_DIR;
  return fromEnv === undefined || fromEnv === "" ? "data" : fromEnv;
}

/** One line of the run log, read back. */
export interface RunLogLine {
  readonly ts: string;
  readonly level: string;
  readonly event: string;
  readonly [field: string]: unknown;
}

const DAY_MS = 86_400_000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/**
 * The lines of the run log that were written around a stretch of time, oldest first: every line of
 * the day files from the day before `from` to the day after `to`. The caller picks its lines by
 * what they say (a tick's `now`), not by `ts`: a tick that is continued after a crash logs later
 * than its time. A line that is not a JSON object with an event, such as one cut short by a kill,
 * is left out.
 */
export function readRunLog(dataDir: string, from: Date, to: Date): RunLogLine[] {
  const dir = safePath(dataDir, "runlog");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const first = new Date(from.getTime() - DAY_MS).toISOString().slice(0, 10);
  const last = new Date(to.getTime() + DAY_MS).toISOString().slice(0, 10);
  const lines: RunLogLine[] = [];
  for (const name of names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const day = DAY_FILE.exec(name)?.[1];
    if (day === undefined || day < first || day > last) {
      continue;
    }
    let text: string;
    try {
      text = readFileSync(safePath(dir, name), "utf8");
    } catch {
      continue;
    }
    for (const raw of text.split("\n")) {
      if (raw === "") {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === "object" && parsed !== null && typeof (parsed as RunLogLine).event === "string") {
          lines.push(parsed as RunLogLine);
        }
      } catch {
        // A line cut short by a kill.
      }
    }
  }
  return lines;
}

/** JSON.stringify drops an Error's fields and throws on a bigint, so spell both out. */
function replacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  return typeof value === "bigint" ? value.toString() : value;
}

/**
 * The run log: one JSON line per event in `<dataDir>/runlog/YYYY-MM-DD.jsonl`.
 *
 * The date is the UTC date of the event, so it always matches the line's `ts`.
 * Each line is appended synchronously: an event that was logged is on disk
 * before the next step starts, which is what the pull-the-plug test relies on.
 */
export function createRunLog(options: RunLogOptions = {}): RunLog {
  const dir = safePath(options.dataDir ?? defaultDataDir(), "runlog");
  const now = options.now ?? (() => new Date());

  function write(level: LogLevel, event: string, fields: LogFields = {}): string {
    const ts = now().toISOString();
    // ts, level and event come last so a field can never overwrite them.
    const head = { ts, level, event };
    let line: string;
    try {
      line = JSON.stringify({ ...fields, ...head }, replacer);
    } catch (cause) {
      // For example a circular reference: keep the event, drop the fields.
      const logError = cause instanceof Error ? cause.message : String(cause);
      line = JSON.stringify({ ...head, logError });
    }

    const file = safePath(dir, `${ts.slice(0, 10)}.jsonl`);
    mkdirSync(dir, { recursive: true });
    appendFileSync(file, `${line}\n`);
    return file;
  }

  return {
    dir,
    write,
    info: (event, fields) => void write("info", event, fields),
    warn: (event, fields) => void write("warn", event, fields),
    error: (event, fields) => void write("error", event, fields),
  };
}

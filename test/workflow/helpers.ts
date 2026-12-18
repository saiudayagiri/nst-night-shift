import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** One parsed line of the run log. */
export interface LogEntry {
  readonly event: string;
  readonly level: string;
  readonly [field: string]: unknown;
}

/** Every line of every run log file under `dataDir`, oldest first. Empty before the first line is written. */
export function readRunLog(dataDir: string): LogEntry[] {
  const dir = join(dataDir, "runlog");
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .sort()
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as LogEntry);
}

/** `step.started:scout` for a step event, the bare event name otherwise. */
export function eventNames(entries: readonly LogEntry[]): string[] {
  return entries.map((entry) => (typeof entry.step === "string" ? `${entry.event}:${entry.step}` : entry.event));
}

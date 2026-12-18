import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { defaultDataDir, type RunLog } from "./log.ts";

/**
 * Which tick is in flight and which one finished last, kept under `<dataDir>/ticks`.
 *
 * A tick has an id and a time, and both must be the same when a killed process starts again:
 * the id names the checkpoint file and is part of every idempotency key of the Clerk, and the
 * time is the `now` of every check. So both are written to `current.json` before the tick's first
 * step, and the process that starts next finds them there.
 */

const tickRefSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  now: z.iso.datetime(),
});

const finishedTickSchema = tickRefSchema.extend({
  status: z.string(),
  finishedAt: z.string(),
});

/** A tick's name and time. */
export type TickRef = z.infer<typeof tickRefSchema>;
/** The last tick that ran to an end, whatever the end was. */
export type FinishedTick = z.infer<typeof finishedTickSchema>;

export interface TickStore {
  /** The tick that was started and not finished, if any. */
  current(): TickRef | undefined;
  /** Records the tick as in flight. Call it before the tick's first step. */
  begin(tick: TickRef): void;
  /** Records the tick as over and clears `current`. */
  finish(tick: TickRef, status: string, finishedAt: Date): void;
  last(): FinishedTick | undefined;
}

/** `tick-2026-12-19T20-30-00Z`: the tick's time to the second, in a form that is a file name and sorts by time. */
export function tickIdOf(now: Date): string {
  return `tick-${now.toISOString().slice(0, 19).replaceAll(":", "-")}Z`;
}

/** A new tick at `ms`, cut to the whole second so that the id says all of the time. */
export function newTick(ms: number): TickRef {
  const now = new Date(Math.floor(ms / 1000) * 1000);
  return { id: tickIdOf(now), now: now.toISOString() };
}

function writeAtomically(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { flush: true });
  renameSync(tmp, file);
}

export function fileTickStore(dataDir: string = defaultDataDir(), log?: Pick<RunLog, "warn">): TickStore {
  const dir = join(dataDir, "ticks");
  const currentFile = join(dir, "current.json");
  const lastFile = join(dir, "last.json");

  /** A file that is missing is no tick. So is one that cannot be read: the loop then starts a new tick, which is always safe. */
  function read<T>(file: string, schema: z.ZodType<T>): T | undefined {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
    try {
      const result = schema.safeParse(JSON.parse(text));
      if (result.success) {
        return result.data;
      }
    } catch {
      // Not JSON: reported below.
    }
    log?.warn("tick.state_unreadable", { file });
    return undefined;
  }

  return {
    current: () => read(currentFile, tickRefSchema),
    begin(tick) {
      writeAtomically(currentFile, tick);
    },
    finish(tick, status, finishedAt) {
      writeAtomically(lastFile, { ...tick, status, finishedAt: finishedAt.toISOString() } satisfies FinishedTick);
      rmSync(currentFile, { force: true });
    },
    last: () => read(lastFile, finishedTickSchema),
  };
}

/**
 * The tick to run now: the one in flight when it is younger than one tick interval, and a new one
 * otherwise. A tick that was cut off longer ago is given up: its facts are old, a new tick is due
 * anyway, and the Clerk plans every tick afresh from GitHub, so nothing is lost with it.
 */
export function pickTick(store: TickStore, nowMs: number, intervalMs: number): { tick: TickRef; resumed: boolean; abandoned?: TickRef } {
  const current = store.current();
  if (current !== undefined) {
    const age = nowMs - Date.parse(current.now);
    if (age >= 0 && age < intervalMs) {
      return { tick: current, resumed: true };
    }
    return { tick: newTick(nowMs), resumed: false, abandoned: current };
  }
  return { tick: newTick(nowMs), resumed: false };
}

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { safePath } from "./paths.ts";

/**
 * The file lock that keeps Night Shift to one process per data directory. Two processes on one
 * directory would run the same tick twice at once, and the crash-safe runner assumes one writer.
 *
 * The lock is a file created with `wx`, which fails when it is already there. The holder touches
 * it every few seconds. A lock is stale, and is taken over, when its holder is a process on this
 * host that no longer runs, or when it has not been touched for `staleMs`: a pod that was killed
 * leaves its lock behind, and the next pod has another host name and cannot ask about the process.
 */

export const LOCK_FILE = "night-shift.lock";

const DEFAULT_STALE_MS = 20_000;
const DEFAULT_HEARTBEAT_MS = 5000;
const DEFAULT_POLL_MS = 500;

export class LockHeldError extends Error {
  constructor(file: string, holder: string) {
    super(`${file}: another Night Shift holds the lock (${holder})`);
    this.name = "LockHeldError";
  }
}

const holderSchema = z.object({ pid: z.number(), host: z.string(), token: z.string(), acquiredAt: z.string() });
type Holder = z.infer<typeof holderSchema>;

export interface LockOptions {
  /** A lock not touched for this long is stale. Default: 20 s. */
  readonly staleMs?: number;
  /** How often the holder touches its lock. Default: 5 s. */
  readonly heartbeatMs?: number;
  /** How long to wait for a holder that is alive before giving up. Default: `staleMs` plus 5 s, enough to outlast a dead one. */
  readonly waitMs?: number;
  /** Default: 500 ms. */
  readonly pollMs?: number;
  /** Called once when the heartbeat finds that the lock is no longer this process's. */
  readonly onLost?: () => void;
  /** Wall clock in milliseconds. Default: `Date.now`. */
  readonly now?: () => number;
  /** Whether a process of this host still runs. Default: signal 0. */
  readonly isAlive?: (pid: number) => boolean;
  readonly pid?: number;
  readonly host?: string;
}

export interface FileLock {
  readonly file: string;
  /** Stops the heartbeat and removes the lock if it is still this process's. Safe to call twice. */
  release(): void;
}

function code(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process is there and belongs to someone else.
    return code(error) === "EPERM";
  }
}

function readHolder(file: string): Holder | undefined {
  try {
    const result = holderSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

/** When the lock was last touched, or undefined when it is gone. */
function touchedAt(file: string): number | undefined {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * Takes the lock, waiting up to `waitMs` for a holder that is alive. Rejects with a
 * `LockHeldError` when the holder keeps touching the lock for that long.
 */
export async function acquireLock(requested: string, options: LockOptions = {}): Promise<FileLock> {
  // The lock is one file name in its own directory: no separators or `..` may slip in through the name.
  const file = safePath(dirname(requested), basename(requested));
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const waitMs = options.waitMs ?? staleMs + 5000;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const now = options.now ?? Date.now;
  const isAlive = options.isAlive ?? processRuns;
  const me: Holder = {
    pid: options.pid ?? process.pid,
    host: options.host ?? hostname(),
    token: randomUUID(),
    acquiredAt: new Date(now()).toISOString(),
  };

  function isStale(holder: Holder | undefined): boolean {
    if (holder?.host === me.host && (holder.pid === me.pid || !isAlive(holder.pid))) {
      // Our own pid in the file is a process before us that had the same one, as pid 1 in a container has.
      return true;
    }
    const touched = touchedAt(file);
    return touched !== undefined && now() - touched > staleMs;
  }

  mkdirSync(dirname(file), { recursive: true });
  const deadline = now() + waitMs;
  for (;;) {
    try {
      writeFileSync(file, JSON.stringify(me), { flag: "wx", flush: true });
      break;
    } catch (error) {
      if (code(error) !== "EEXIST") {
        throw error;
      }
    }
    const holder = readHolder(file);
    if (isStale(holder)) {
      // Rename, then delete: of two processes that both saw it stale, one rename fails and that one looks again.
      const aside = `${file}.stale-${me.token}`;
      try {
        renameSync(file, aside);
        rmSync(aside, { force: true });
      } catch (error) {
        if (code(error) !== "ENOENT") {
          throw error;
        }
      }
      continue;
    }
    if (now() >= deadline) {
      throw new LockHeldError(file, holder === undefined ? "holder unknown" : `pid ${String(holder.pid)} on ${holder.host}`);
    }
    await sleep(pollMs);
  }

  let released = false;
  const heartbeat = setInterval(() => {
    if (readHolder(file)?.token !== me.token) {
      // Taken over while this process stood still for longer than `staleMs`.
      clearInterval(heartbeat);
      released = true;
      options.onLost?.();
      return;
    }
    const seconds = now() / 1000;
    try {
      utimesSync(file, seconds, seconds);
    } catch {
      // The next beat tries again; a lock that stays untouched is taken over, which is the safe end.
    }
  }, heartbeatMs);
  heartbeat.unref();

  return {
    file: requested,
    release() {
      if (released) {
        return;
      }
      released = true;
      clearInterval(heartbeat);
      if (readHolder(file)?.token === me.token) {
        rmSync(file, { force: true });
      }
    },
  };
}

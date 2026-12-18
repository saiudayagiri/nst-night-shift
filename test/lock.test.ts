import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireLock, LOCK_FILE, LockHeldError, type FileLock, type LockOptions } from "../src/lock.ts";

describe("acquireLock", () => {
  let dir: string;
  let file: string;
  let held: FileLock[];

  /** Short waits: a test that has to give up does so in a tenth of a second. */
  const quick: LockOptions = { waitMs: 100, pollMs: 10 };

  async function acquire(options: LockOptions = {}): Promise<FileLock> {
    const lock = await acquireLock(file, { ...quick, ...options });
    held.push(lock);
    return lock;
  }

  function holder(): { pid: number; host: string; token: string; acquiredAt: string } {
    return JSON.parse(readFileSync(file, "utf8")) as { pid: number; host: string; token: string; acquiredAt: string };
  }

  /** A lock file as another process would have left it, last touched `ageMs` ago. */
  function leave(lock: { pid: number; host: string }, ageMs = 0): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...lock, token: "theirs", acquiredAt: "2026-12-18T12:00:00.000Z" }));
    const seconds = (Date.now() - ageMs) / 1000;
    utimesSync(file, seconds, seconds);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "night-shift-lock-"));
    file = join(dir, "data", LOCK_FILE);
    held = [];
  });

  afterEach(() => {
    for (const lock of held) {
      lock.release();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates the lock file, and its directory, with this process in it", async () => {
    const lock = await acquire();

    expect(lock.file).toBe(file);
    expect(holder()).toMatchObject({ pid: process.pid, host: hostname() });
    expect(Number.isNaN(Date.parse(holder().acquiredAt))).toBe(false);
  });

  it("removes the file on release, and a second release does nothing", async () => {
    const lock = await acquire();

    lock.release();
    lock.release();

    expect(existsSync(file)).toBe(false);
  });

  it("refuses a second holder while the first one is alive, and names it", async () => {
    await acquire({ pid: 4242, host: "pod-a" });

    const second = acquire({ pid: 5151, host: "pod-b" });

    await expect(second).rejects.toThrow(LockHeldError);
    await expect(acquire({ pid: 5151, host: "pod-b" })).rejects.toThrow(/another Night Shift holds the lock \(pid 4242 on pod-a\)/);
    expect(holder().pid).toBe(4242);
  });

  it("waits for a holder that lets go in time", async () => {
    const first = await acquire({ pid: 4242, host: "pod-a" });

    // The waiter's clock stands still, so its deadline cannot pass however long a slow machine takes
    // to get to the release below.
    const started = Date.now();
    const second = acquire({ pid: 5151, host: "pod-b", waitMs: 5000, now: () => started });
    await sleep(30);
    first.release();

    await expect(second).resolves.toMatchObject({ file });
    expect(holder()).toMatchObject({ pid: 5151, host: "pod-b" });
  });

  it("takes over at once the lock of a process on this host that no longer runs", async () => {
    leave({ pid: 4242, host: "pod-a" });

    await acquire({ pid: 5151, host: "pod-a", isAlive: (pid) => pid !== 4242 });

    expect(holder()).toMatchObject({ pid: 5151, host: "pod-a" });
    expect(readdirSync(join(dir, "data"))).toEqual([LOCK_FILE]);
  });

  it("takes over a lock that carries its own pid: the process before it in the container had the same", async () => {
    leave({ pid: 1, host: "pod-a" });

    await acquire({ pid: 1, host: "pod-a", isAlive: () => true });

    expect(holder().token).not.toBe("theirs");
  });

  it("does not take the fresh lock of a live process on this host", async () => {
    leave({ pid: 4242, host: "pod-a" });

    await expect(acquire({ pid: 5151, host: "pod-a", isAlive: () => true })).rejects.toThrow(LockHeldError);
  });

  it("cannot ask about a process on another host, so it goes by the heartbeat: fresh is held, old is stale", async () => {
    leave({ pid: 4242, host: "pod-a" }, 5000);
    await expect(acquire({ pid: 1, host: "pod-b", isAlive: () => false })).rejects.toThrow(/pid 4242 on pod-a/);

    leave({ pid: 4242, host: "pod-a" }, 25_000);
    await acquire({ pid: 1, host: "pod-b", isAlive: () => false });

    expect(holder()).toMatchObject({ pid: 1, host: "pod-b" });
  });

  it("waits out a dead pod's lock: it goes stale while the new pod waits", async () => {
    leave({ pid: 4242, host: "pod-a" }, 0);

    await acquire({ pid: 1, host: "pod-b", staleMs: 60, waitMs: 2000 });

    expect(holder()).toMatchObject({ pid: 1, host: "pod-b" });
  });

  it("treats a lock file it cannot read as held until it is stale", async () => {
    mkdirSync(dirname(file));
    writeFileSync(file, "not json");

    await expect(acquire()).rejects.toThrow(/holder unknown/);

    const seconds = (Date.now() - 60_000) / 1000;
    utimesSync(file, seconds, seconds);
    await acquire();
    expect(holder().pid).toBe(process.pid);
  });

  it("touches the lock on every heartbeat, so it never looks stale while the holder runs", async () => {
    await acquire({ heartbeatMs: 10 });
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(file, old, old);

    await vi.waitFor(() => {
      expect(Date.now() - statSync(file).mtimeMs).toBeLessThan(5000);
    });
  });

  it("tells its holder when the lock was taken over, stops touching it and leaves the new holder's file alone", async () => {
    const onLost = vi.fn();
    const lock = await acquire({ heartbeatMs: 10, onLost });
    leave({ pid: 9999, host: "pod-c" });

    await vi.waitFor(() => {
      expect(onLost).toHaveBeenCalledTimes(1);
    });
    await sleep(40);
    lock.release();

    expect(onLost).toHaveBeenCalledTimes(1);
    expect(holder()).toMatchObject({ pid: 9999, host: "pod-c", token: "theirs" });
  });

  it("does not remove a lock that is no longer its own on release", async () => {
    const lock = await acquire({ heartbeatMs: 60_000 });
    leave({ pid: 9999, host: "pod-c" });

    lock.release();

    expect(holder().token).toBe("theirs");
  });

  it("rejects with the file system's error when the lock cannot be created at all", async () => {
    writeFileSync(join(dir, "data"), "a file where the directory should be");

    await expect(acquireLock(file, quick)).rejects.toThrow(/EEXIST|ENOTDIR/);
  });
});

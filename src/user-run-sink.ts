import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { UserRun } from "./checks/user-runs.ts";
import type { RunLog } from "./log.ts";

/**
 * Where the per-namespace detail of user runs goes, and the only place it goes: a file under
 * `$DATA_DIR/private/` and an optional webhook for the dashboard or an admin channel. Nothing here
 * reaches the Clerk, an issue or the morning report. The run log gets counts, never a namespace.
 */

export type WebhookFetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number }>;

export interface UserRunSinkOptions {
  readonly dataDir: string;
  readonly log: Pick<RunLog, "info" | "warn">;
  /** `USER_RUN_WEBHOOK_URL`. Undefined: off. It is never logged. */
  readonly webhookUrl?: string | undefined;
  /** Default: the global `fetch`. */
  readonly fetch?: WebhookFetch;
  readonly timeoutMs?: number;
}

export interface UserRunSink {
  /** Writes the runs that are new today and posts them. It never rejects. */
  record(runs: readonly UserRun[], now: Date): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export function privateFile(dataDir: string, now: Date): string {
  return join(dataDir, "private", `user-runs-${now.toISOString().slice(0, 10)}.jsonl`);
}

function knownKeys(file: string): Set<string> {
  const keys = new Set<string>();
  if (!existsSync(file)) {
    return keys;
  }
  for (const line of readFileSync(file, "utf8").split("\n")) {
    try {
      const key = (JSON.parse(line) as { key?: unknown }).key;
      if (typeof key === "string") {
        keys.add(key);
      }
    } catch {
      // A line cut short by a kill.
    }
  }
  return keys;
}

export function fileUserRunSink(options: UserRunSinkOptions): UserRunSink {
  const send: WebhookFetch = options.fetch ?? ((url, init) => fetch(url, init));
  return {
    async record(runs, now) {
      if (runs.length === 0) {
        return;
      }
      const file = privateFile(options.dataDir, now);
      let fresh: UserRun[];
      try {
        mkdirSync(join(options.dataDir, "private"), { recursive: true });
        const known = knownKeys(file);
        fresh = runs.filter((item, index) => !known.has(item.key) && runs.findIndex((other) => other.key === item.key) === index);
        if (fresh.length > 0) {
          appendFileSync(file, fresh.map((item) => `${JSON.stringify(item)}\n`).join(""));
        }
      } catch (error) {
        options.log.warn("user-runs.write_failed", { error: error instanceof Error ? error.name : "error" });
        return;
      }
      options.log.info("user-runs.recorded", { runs: fresh.length });
      if (options.webhookUrl === undefined || fresh.length === 0) {
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      try {
        const response = await send(options.webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ runs: fresh }),
          signal: controller.signal,
        });
        options.log.info("user-runs.webhook", { status: response.status, runs: fresh.length });
      } catch (error) {
        // A code, never the message: it could hold the URL.
        options.log.warn("user-runs.webhook_failed", { error: error instanceof Error ? error.name : "error" });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

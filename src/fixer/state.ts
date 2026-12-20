import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/**
 * `$FIXER_DATA_DIR/state.json`: what the Fixer did with each SonarQube issue key. It is the record
 * the steps go by when a tick is resumed, and what part 2 (gate watcher, retry, merge, report) reads.
 */

export const ISSUE_STATUSES = ["picked", "setup-failed", "fixed", "rejected", "pr-open", "merged", "closed-needs-human", "closed-by-human"] as const;

export const pickSchema = z.object({
  key: z.string(),
  repo: z.string(),
  targetIndex: z.int().nonnegative(),
  rule: z.string(),
  ruleName: z.string(),
  description: z.string(),
  severity: z.string(),
  file: z.string(),
  line: z.int().optional(),
  message: z.string(),
  effort: z.int(),
});

export type FixPick = z.infer<typeof pickSchema>;

const issueStateSchema = z.object({
  key: z.string(),
  repo: z.string(),
  status: z.enum(ISSUE_STATUSES),
  branch: z.string(),
  pr: z.int().optional(),
  attempts: z.int().default(0),
  sessions: z.array(z.string()).default([]),
  cost: z.number().default(0),
  reasons: z.array(z.string()).default([]),
  pickedAt: z.string(),
  pickedTick: z.string(),
  pick: pickSchema,
  /** Set by the change checker: what the diff looked like and how lint and tests went. */
  checked: z
    .object({ files: z.array(z.string()), lines: z.int(), diffstat: z.string(), lint: z.string(), test: z.string() })
    .optional(),
  tirionStatus: z.string().optional(),
  /** How Tirion's last run ended (one line); set when it exited non-zero. */
  tirionSummary: z.string().optional(),
  /** The tick whose failed Tirion run left its worktree for a look; the next tick removes it. */
  worktreeKept: z.string().optional(),
  /** What the gate watcher saw last. `closing` and `merging` are written before the act, so a rerun knows who closed or merged the PR. */
  gate: z
    .object({
      result: z.enum(["waiting", "ready", "passed", "retrying", "merging", "closing", "closed"]),
      sha: z.string().optional(),
      conditions: z.array(z.string()).default([]),
    })
    .optional(),
  /** Set while a retry is in progress: the new commit is not pushed yet. */
  retry: z.object({ attempt: z.int(), failed: z.string() }).optional(),
});

export type IssueState = z.infer<typeof issueStateSchema>;

const stateSchema = z.object({ version: z.literal(1), issues: z.record(z.string(), issueStateSchema) });

export interface FixerState {
  get(key: string): IssueState | undefined;
  all(): IssueState[];
  /** Creates or changes an entry and writes the file before it returns. */
  put(entry: IssueState): void;
  update(key: string, patch: Partial<IssueState>): IssueState;
  /** How many issues of `repo` were picked on that UTC day (`YYYY-MM-DD`), whatever became of them, except those of `exceptTick`. */
  pickedOn(repo: string, day: string, exceptTick?: string): number;
  forTick(repo: string, tickId: string): IssueState[];
  /** Issues of `repo` from other ticks that are still `picked` or `fixed`: no PR yet, not rejected. */
  unfinished(repo: string, exceptTick: string): IssueState[];
}

export function fileFixerState(dataDir: string): FixerState {
  const file = join(dataDir, "state.json");

  function read(): z.infer<typeof stateSchema> {
    try {
      return stateSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
        return { version: 1, issues: {} };
      }
      throw new Error(`${file}: unusable fixer state`, { cause });
    }
  }

  function write(state: z.infer<typeof stateSchema>): void {
    mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 1), { flush: true });
    renameSync(tmp, file);
  }

  return {
    get: (key) => read().issues[key],
    all: () => Object.values(read().issues),
    put(entry) {
      const state = read();
      state.issues[entry.key] = entry;
      write(state);
    },
    update(key, patch) {
      const state = read();
      const current = state.issues[key];
      if (current === undefined) {
        throw new Error(`no fixer state for issue ${key}`);
      }
      const next = { ...current, ...patch };
      state.issues[key] = next;
      write(state);
      return next;
    },
    pickedOn: (repo, day, exceptTick) =>
      Object.values(read().issues).filter((entry) => entry.repo === repo && entry.pickedAt.startsWith(day) && entry.pickedTick !== exceptTick).length,
    unfinished: (repo, exceptTick) =>
      Object.values(read().issues).filter(
        (entry) => entry.repo === repo && entry.pickedTick !== exceptTick && (entry.status === "picked" || entry.status === "fixed" || entry.status === "setup-failed"),
      ),
    forTick: (repo, tickId) => Object.values(read().issues).filter((entry) => entry.repo === repo && entry.pickedTick === tickId),
  };
}

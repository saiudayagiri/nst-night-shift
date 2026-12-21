import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { safePath } from "./paths.ts";
import { z } from "zod";
import { defaultDataDir } from "./log.ts";

/**
 * What the deploy check remembers between ticks, one file per deploy target under
 * `<dataDir>/deploys`: the newest workflow run it has seen, and the deploys it follows or has
 * finished following. The Reporter reads the same files for its "Deploys" section.
 *
 * A file is rewritten whole (temporary file, then rename). A file that is missing, cut short or
 * not what the schema says is the same as no memory: the check then starts from the recent runs.
 */

/** A deploy is followed for this long after its roll-out commit. */
export const FOLLOW_MINUTES = 45;
/** Finished deploys are kept this long, for the morning report. */
export const KEEP_DAYS = 7;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * How a followed deploy ended. `following`: still inside its 45 minutes. `clean`: rolled out and
 * healthy throughout. `flagged`: a deploy rule fired for it. `superseded`: a newer deploy was
 * rolled out before its 45 minutes were over. `unwatched`: Night Shift could not follow it (no
 * roll-out commit found, or no tick ran in its window).
 */
export const DEPLOY_OUTCOMES = ["following", "clean", "flagged", "superseded", "unwatched"] as const;
export type DeployOutcome = (typeof DEPLOY_OUTCOMES)[number];

const trackedSchema = z.object({
  runId: z.number(),
  /** ISO time the workflow run started. */
  runAt: z.string(),
  sha: z.string(),
  prNumber: z.number().optional(),
  prTitle: z.string().optional(),
  rolloutSha: z.string().optional(),
  /** ISO time of the roll-out commit. */
  rolloutAt: z.string().optional(),
  /** The image tag the roll-out commit pins. */
  tag: z.string().optional(),
  /** The tag pinned before it. */
  previousTag: z.string().optional(),
  /** ISO time of the first tick that saw the new tag running and the rollout complete. */
  rolledOutAt: z.string().optional(),
  flagged: z.boolean().optional(),
  outcome: z.enum(DEPLOY_OUTCOMES),
});

export type TrackedDeploy = z.infer<typeof trackedSchema>;

const stateSchema = z.object({
  /** The target the file belongs to, so that a reader of the directory can name it. */
  repo: z.string().optional(),
  workflow: z.string().optional(),
  /** The newest successful run seen. Runs up to this id are not looked at again. */
  lastRunId: z.number().optional(),
  deploys: z.array(trackedSchema),
});

export type DeployState = z.infer<typeof stateSchema>;

export const EMPTY_DEPLOY_STATE: DeployState = { deploys: [] };

/** The file name of a target: its repo and workflow, as letters, digits and dashes. */
export function deployKey(repo: string, workflow: string): string {
  return `${repo}-${workflow}`
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part !== "")
    .join("-");
}

export interface DeployStore {
  load(key: string): DeployState;
  save(key: string, state: DeployState): void;
}

export function deployDir(dataDir: string): string {
  return safePath(dataDir, "deploys");
}

function parseState(text: string): DeployState | undefined {
  try {
    const result = stateSchema.safeParse(JSON.parse(text));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

export function fileDeployStore(dataDir: string = defaultDataDir()): DeployStore {
  const dir = deployDir(dataDir);
  return {
    load(key) {
      try {
        return parseState(readFileSync(safePath(dir, `${key}.json`), "utf8")) ?? EMPTY_DEPLOY_STATE;
      } catch {
        return EMPTY_DEPLOY_STATE;
      }
    },
    save(key, state) {
      mkdirSync(dir, { recursive: true });
      const file = safePath(dir, `${key}.json`);
      const temporary = `${file}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
      renameSync(temporary, file);
    },
  };
}

/** The state without the deploys whose roll-out is older than the keep time. */
export function pruneDeploys(state: DeployState, now: Date): DeployState {
  const cutoff = now.getTime() - KEEP_DAYS * DAY_MS;
  return {
    ...state,
    deploys: state.deploys.filter((deploy) => {
      const at = Date.parse(deploy.rolloutAt ?? deploy.runAt);
      return Number.isNaN(at) || at > cutoff;
    }),
  };
}

/** A deploy as the Reporter shows it. */
export interface DeployLine {
  readonly repo: string;
  readonly prNumber: number | undefined;
  readonly prTitle: string | undefined;
  readonly tag: string | undefined;
  /** ISO time of the roll-out commit. */
  readonly rolloutAt: string;
  /** Minutes from the roll-out commit until the new pods were running, as the ticks saw it. Undefined when never seen. */
  readonly rolloutMinutes: number | undefined;
  readonly outcome: DeployOutcome;
}

/** Minutes from the roll-out commit to the tick that saw it done, or undefined. */
export function rolloutMinutes(deploy: TrackedDeploy): number | undefined {
  const start = Date.parse(deploy.rolloutAt ?? "");
  const end = Date.parse(deploy.rolledOutAt ?? "");
  return Number.isNaN(start) || Number.isNaN(end) ? undefined : Math.max(0, Math.round((end - start) / MINUTE_MS));
}

/** Every deploy rolled out in `(from, to]`, oldest first, from all the files under `dataDir`. */
export function deploysBetween(dataDir: string, from: Date, to: Date): DeployLine[] {
  const dir = deployDir(dataDir);
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const lines: DeployLine[] = [];
  for (const name of names) {
    let state: DeployState | undefined;
    try {
      state = parseState(readFileSync(safePath(dir, name), "utf8"));
    } catch {
      state = undefined;
    }
    for (const deploy of state?.deploys ?? []) {
      const at = Date.parse(deploy.rolloutAt ?? "");
      if (Number.isNaN(at) || at <= from.getTime() || at > to.getTime()) {
        continue;
      }
      lines.push({
        repo: state?.repo ?? name.slice(0, -".json".length),
        prNumber: deploy.prNumber,
        prTitle: deploy.prTitle,
        tag: deploy.tag,
        rolloutAt: new Date(at).toISOString(),
        rolloutMinutes: rolloutMinutes(deploy),
        outcome: deploy.outcome,
      });
    }
  }
  return lines.sort((a, b) => Date.parse(a.rolloutAt) - Date.parse(b.rolloutAt));
}

/** A followed deploy of a target, for the Diagnostician: what rolled out, where and when. */
export interface DeployRef {
  readonly repo: string;
  readonly cluster: string;
  readonly url: string | undefined;
  readonly prNumber: number | undefined;
  readonly prTitle: string | undefined;
  readonly tag: string;
  /** ISO time of the roll-out commit. */
  readonly rolloutAt: string;
  /** The subject its findings carry. */
  readonly subject: string;
}

/** `deploy/<owner>/<repo>/<pr number>`, or `run-<id>` when the pull request is not known. */
export function deploySubject(repo: string, deploy: Pick<TrackedDeploy, "prNumber" | "runId">): string {
  return `deploy/${repo}/${deploy.prNumber === undefined ? `run-${String(deploy.runId)}` : String(deploy.prNumber)}`;
}

/** The deploys of a target whose roll-out commit is at most 45 minutes before `now`. */
export function recentDeployRefs(
  target: { readonly repo: string; readonly cluster: string; readonly url?: string | undefined },
  state: DeployState,
  now: Date,
): DeployRef[] {
  return state.deploys.flatMap((deploy): DeployRef[] => {
    const at = Date.parse(deploy.rolloutAt ?? "");
    if (deploy.tag === undefined || Number.isNaN(at) || now.getTime() < at || now.getTime() - at > FOLLOW_MINUTES * MINUTE_MS) {
      return [];
    }
    return [
      {
        repo: target.repo,
        cluster: target.cluster,
        url: target.url,
        prNumber: deploy.prNumber,
        prTitle: deploy.prTitle,
        tag: deploy.tag,
        rolloutAt: new Date(at).toISOString(),
        subject: deploySubject(target.repo, deploy),
      },
    ];
  });
}

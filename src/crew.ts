import { readFileSync } from "node:fs";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  chatCompletionsModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { z } from "zod";
import { diagnose, locatorFromConfig, type SlowContext } from "./agents/diagnostician.ts";
import { groupRoots } from "./agents/grouping.ts";
import { fileDeployStore, deployKey, recentDeployRefs, type DeployRef, type DeployStore } from "./deploy-state.ts";
import { BLIND_KINDS, fileClerkStore, runClerk, type HeartbeatInfo, type ClerkDeps, type ClerkResult, type ClerkStore } from "./agents/clerk.ts";
import { runReporter, type ReportOptions, type ReportRequest, type ReportResult } from "./agents/reporter.ts";
import { applyTriage, groupPullReviews, mergeTriaged, triageCandidates, triagePrompt } from "./agents/triage.ts";
import { verifyFindings, type Recheck, type SecondLook } from "./agents/verifier.ts";
import { restartCounts, scoutCluster, type ClusterCheckContext } from "./checks/cluster.ts";
import { checkDeployTarget, DEPLOYS_SCOPE } from "./checks/deploys.ts";
import { checkRepo, REPO_SCOPE } from "./checks/repo.ts";
import { podPressure, type PodPressure } from "./checks/pod-pressure.ts";
import { hostOfSubject, readJourneys, slowRequestFindings } from "./journeys.ts";
import { flappingFindings, readPulse } from "./pulse.ts";
import { fileUserRunSink, type UserRunSink, type WebhookFetch } from "./user-run-sink.ts";
import type { UserRun } from "./checks/user-runs.ts";
import { probeSites, siteSubject, SITES_SCOPE, type SiteProbeOptions } from "./checks/sites.ts";
import { checkSonar, SONAR_SCOPE } from "./checks/sonar.ts";
import { saveSonarStatuses } from "./sonar-state.ts";
import { checkTracker, TRACKER_SCOPE, type TrackerFetch } from "./checks/tracker.ts";
import type { ClusterConfig, Config, Diagnostics } from "./config.ts";
import { findingSchema, type Finding } from "./findings.ts";
import { fileHistory, type History } from "./history.ts";
import { createRunLog, defaultDataDir, type RunLog } from "./log.ts";
import { inQuietHours } from "./schedule.ts";
import type { TickRef } from "./ticks.ts";
import { githubIssuesFromEnv, type GitHubIssues } from "./tools/github.ts";
import { githubReaderFromEnv, type FixerPullReader, type RepoReader } from "./tools/github-read.ts";
import { clusterReaderFromKubeconfig, type ClusterReader, type RawPod } from "./tools/k8s.ts";
import { placeOf } from "./runbook-place.ts";
import { pruneCheckpoints, runCrashSafe, type ResumedFrom } from "./workflow/runner.ts";

/**
 * The crew: one tick of Night Shift as an Omega workflow, run through the crash-safe runner.
 *
 * ```
 * shift-lead → [cluster-scout ‖ site-prober ‖ repo-keeper ‖ data-checker ‖ sonar-watcher] → verifier → triage → clerk
 * ```
 *
 * Code gathers the facts and code decides what is filed. Every step but `triage` is a tool step,
 * which is plain code that Omega runs and checkpoints. `triage` is the one agent step: the Shift
 * Lead's model reads the verified Findings as JSON and may move a severity by one step and name a
 * likely cause. It is skipped when there is nothing to triage, and when it fails or answers
 * nonsense the tick goes on with the Findings as the checks made them. No tick fails for the model.
 *
 * | Step | Who | What |
 * |---|---|---|
 * | `shift-lead` | Shift Lead, code | opens the tick: the checklist from the config, old history pruned |
 * | the five checks | code | read the clusters, the sites, the repo, the tracker and SonarCloud, at once |
 * | `verifier` | Verifier, code | runs the check behind each candidate again and drops what does not show twice |
 * | `triage` | Shift Lead, model | severity by one step, one line of likely cause |
 * | `clerk` | Clerk, code | opens, updates and closes the issues |
 *
 * The Reporter is not a step of the tick. Its report is about many ticks, the one that just ended
 * included, so `runReport` runs after a tick is over: code gathers the night's facts, and a
 * workflow of one agent step (`night-shift-report`) asks the Reporter's model for the two or three
 * sentences on top. `src/agents/reporter.ts` checks that answer and writes everything else.
 *
 * What a step returns goes into the checkpoint, so it is JSON and holds no token. A killed process
 * continues at the step that was in flight. Every step can run twice: the checks and the Verifier
 * only read, and the Clerk is idempotent for one tick id.
 */

/** The provider id the crew's agents name as their model. The same in every process, as a checkpoint needs it. */
export const MODEL_ID = "night-shift";

export const STEPS = {
  shiftLead: "shift-lead",
  clusterScout: "cluster-scout",
  siteProber: "site-prober",
  repoKeeper: "repo-keeper",
  dataChecker: "data-checker",
  sonarWatcher: "sonar-watcher",
  verifier: "verifier",
  triage: "triage",
  clerk: "clerk",
} as const;

export const WORKFLOW_ID = "night-shift-tick";
/** The Reporter's own workflow: one agent step, run when a report is written. */
export const REPORT_WORKFLOW_ID = "night-shift-report";
export const REPORT_STEP = "summary";

const INPUT = "input";
const FINAL = "final";
const DEFAULT_MODEL_TIMEOUT_SECONDS = 300;

// --- the agents ---

function prompt(name: string): string {
  return readFileSync(new URL(`./prompts/${name}.md`, import.meta.url), "utf8").trim();
}

function crewAgent(id: string, name: string): AgentSpec {
  // `tools: []`: the model is offered no tools. It reads JSON and writes JSON. Temperature 0 keeps
  // its answer for the same Findings the same, so an issue is not rewritten for a change of words.
  return { id, name, instructions: prompt(id), model: MODEL_ID, tools: [], temperature: 0 };
}

/** Triages the verified Findings. Its prompt is `src/prompts/shift-lead.md`. */
export const shiftLeadAgent = crewAgent("shift-lead", "Shift Lead");
/** Writes the summary on top of the morning report. Its prompt is `src/prompts/reporter.md`. */
export const reporterAgent = crewAgent("reporter", "Reporter");
/** The crew's agents that have a model. The Verifier and the Clerk are code and have none. */
export const crewAgents: readonly AgentSpec[] = [shiftLeadAgent, reporterAgent];

// --- the model ---

function setting(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/** `MODEL_TIMEOUT_SECONDS`, or 300: how long one answer of the model may take. */
export function modelTimeoutMs(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const seconds = Number(setting(env.MODEL_TIMEOUT_SECONDS));
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_MODEL_TIMEOUT_SECONDS) * 1000;
}

/** The start of the Shift Lead's prompt, which marks its requests. */
const SHIFT_LEAD_MARK = "You are the Shift Lead of Night Shift.";

/**
 * `chatCompletionsModel` has no option for a plain `response_format: {type: "json_object"}` (its
 * native structured output needs an agent output schema, which a 3B model on Ollama does not
 * hold to), so this `fetch` adds it to the body of the Shift Lead's requests, found by its system
 * prompt. The Reporter's requests, which want prose, go through unchanged. The agents' temperature
 * is 0 (`crewAgent`).
 */
export function jsonModeFetch(base: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const body = init?.body;
    if (typeof body === "string" && body.includes(SHIFT_LEAD_MARK)) {
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        if (Array.isArray(parsed.messages) && parsed.response_format === undefined) {
          return base(input, { ...init, body: JSON.stringify({ ...parsed, response_format: { type: "json_object" } }) });
        }
      } catch {
        // Not JSON: send it as it is.
      }
    }
    return base(input, init);
  };
}

/**
 * The Shift Lead's model: any server that speaks Chat Completions at `MODEL_BASE_URL` (Ollama's
 * `/v1` does), asked for the model `MODEL_NAME`, with `MODEL_API_KEY` as the bearer token when it
 * is set. Undefined when the URL or the name is missing: the crew then runs without triage.
 */
export function modelFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): ModelProvider | undefined {
  const baseUrl = setting(env.MODEL_BASE_URL);
  const model = setting(env.MODEL_NAME);
  if (baseUrl === undefined || model === undefined) {
    return undefined;
  }
  const apiKey = setting(env.MODEL_API_KEY);
  return chatCompletionsModel({
    id: MODEL_ID,
    baseUrl,
    model,
    timeoutMs: modelTimeoutMs(env),
    // One more try and no long wait: a model that is down must cost the tick seconds, not minutes.
    retry: { maxRetries: 1 },
    fetch: jsonModeFetch(),
    ...(apiKey === undefined ? {} : { apiKey }),
  });
}

// --- what the steps hand on ---

const tickSchema = z.object({ id: z.string(), now: z.iso.datetime() });

const checkOutputSchema = z.object({
  findings: z.array(findingSchema),
  /** What was skipped or unread, as codes. Logged, never filed. */
  notes: z.array(z.string()),
  /** Scopes this check could not read in full. */
  unchecked: z.array(z.string()),
});
type CheckOutput = z.infer<typeof checkOutputSchema>;

const droppedSchema = z.object({
  fingerprint: z.string(),
  scope: z.string(),
  kind: z.string(),
  subject: z.string(),
  reason: z.enum(["not-reproduced", "unconfirmed"]),
});

const verifierOutputSchema = z.object({
  /** The Findings that showed twice, with the pull requests of a repo grouped into one digest. */
  findings: z.array(findingSchema),
  dropped: z.array(droppedSchema),
  /** Scopes the Clerk must not take for healthy: a first or a second look there was not complete. */
  uncheckedScopes: z.array(z.string()),
  /** Whether the model is asked. The edge to the `triage` step is taken only when this is true. */
  askModel: z.boolean(),
  /** Why the model is not asked. */
  skipReason: z.string().optional(),
  /** The user message for the model: the Findings as JSON. Empty when it is not asked. */
  prompt: z.string(),
});
type VerifierOutput = z.infer<typeof verifierOutputSchema>;

const triageSummarySchema = z.object({
  /** `applied`: the model's answer was used. `partial`: it covered only some findings; the rest stay untriaged. `skipped`: it was not asked. `unavailable`: it gave no answer. `rejected`: its answer broke a rule. */
  status: z.enum(["applied", "partial", "skipped", "unavailable", "rejected"]),
  reason: z.string().optional(),
  severityChanges: z.number(),
  causes: z.number(),
});
export type TriageSummary = z.infer<typeof triageSummarySchema>;

const refSchema = z.object({ fingerprint: z.string(), number: z.number(), url: z.string() });
const clerkResultSchema = z.object({
  tickId: z.string(),
  mode: z.enum(["live", "dry-run"]),
  ok: z.boolean(),
  created: z.array(refSchema),
  updated: z.array(refSchema),
  commented: z.array(refSchema),
  closed: z.array(refSchema),
  unchanged: z.number(),
  deferred: z.number(),
  writes: z.number(),
  stopped: z.enum(["write-budget", "rate-limit"]).optional(),
  errors: z.array(z.string()),
  open: z.array(refSchema),
});

const outcomeSchema = z.object({
  /** The Findings the Clerk was given. */
  findings: z.array(findingSchema),
  dropped: z.array(droppedSchema),
  uncheckedScopes: z.array(z.string()),
  triage: triageSummarySchema,
  clerk: clerkResultSchema,
});

/** What a tick came to: the output of its last step. */
export interface TickOutcome {
  readonly findings: readonly Finding[];
  readonly dropped: z.infer<typeof droppedSchema>[];
  readonly uncheckedScopes: readonly string[];
  readonly triage: TriageSummary;
  readonly clerk: ClerkResult;
}

/** A tool step's result as it sits in the run's state: the tool's return value is its `content`. */
function toolResult<T>(content: z.ZodType<T>): z.ZodType<{ content: T }> {
  return z.object({ content });
}

const verifierInputSchema = z.object({
  [INPUT]: tickSchema,
  [STEPS.clusterScout]: toolResult(checkOutputSchema),
  [STEPS.siteProber]: toolResult(checkOutputSchema),
  [STEPS.repoKeeper]: toolResult(checkOutputSchema),
  [STEPS.dataChecker]: toolResult(checkOutputSchema),
  [STEPS.sonarWatcher]: toolResult(checkOutputSchema),
});

const clerkInputSchema = z.object({
  [INPUT]: tickSchema,
  [STEPS.verifier]: toolResult(verifierOutputSchema),
  // Absent when the step was skipped. Without `content` when the model failed and the error handler took over.
  [STEPS.triage]: z.object({ content: z.string().optional() }).optional(),
});

/** A step's return value as the JSON that goes into the checkpoint: no `undefined`, no Date, no class. */
function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/** How many pull requests a `pr-unreviewed` finding (one) or a review digest (its first line says) stands for. */
function waitingPulls(kind: string, detail: string): number {
  return kind === "pr-unreviewed" ? 1 : Number(/^(\d+) pull request/.exec(detail)?.[1] ?? 0);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

// --- the crew ---

export interface CrewOptions {
  readonly config: Config;
  /** Defaults to `$DATA_DIR`, or `./data` when that is unset or empty. */
  readonly dataDir?: string;
  /** Defaults to the run log under `dataDir`. */
  readonly log?: RunLog;
  /** The clock of the default run log, as `main` passes its clock to `createRunLog`. Default: the real time. */
  readonly now?: () => Date;
  /** The Shift Lead's model, registered as `MODEL_ID`. Undefined: no triage, the Findings are filed as the checks made them. */
  readonly model?: ModelProvider | undefined;
  /** How long the `triage` step may take. Default: 300 s. */
  readonly modelTimeoutMs?: number;
  /** The reader of a cluster. Default: `clusterReaderFromKubeconfig` on the config's path. */
  readonly clusterReader?: (cluster: ClusterConfig) => ClusterReader;
  /** Passed to the Site Prober: a fake `fetch` and `tlsProbe` in tests. */
  readonly siteProbe?: SiteProbeOptions;
  /** The reader of the tracker repo. Undefined (no token): the repo is not checked and says so. */
  readonly repoReader?: RepoReader | undefined;
  /** Default: the global `fetch`. */
  readonly trackerFetch?: TrackerFetch;
  /** The SonarQube Watcher's fetch. Default: the global `fetch`. */
  readonly sonarFetch?: TrackerFetch;
  /** `SONAR_TOKEN`: optional, sent as basic auth. Unset: public projects are read without one. */
  readonly sonarToken?: string | undefined;
  /** The reader of a Fixer repository (`config.fixerRepos`), for the report's Fixer section. Undefined: no section. */
  readonly fixerReader?: ((repo: string) => FixerPullReader | undefined) | undefined;
  /** The Clerk's GitHub client. Undefined: a dry run, the Clerk logs what it would do and sends nothing. */
  readonly github?: GitHubIssues | undefined;
  /** Default: `fileClerkStore(dataDir)`. */
  readonly clerkStore?: ClerkStore;
  /** The Clerk's waiting rules (a warning waits for a second tick, a severity change for two). Default: the Clerk's own. */
  readonly clerkRules?: Pick<ClerkDeps, "openAfterPresentTicks" | "commentAfterSeverityTicks">;
  /** Set: the Clerk keeps the "Night Shift heartbeat" issue up to date at the end of every tick. `crewFromEnv` sets it. */
  readonly heartbeat?: HeartbeatInfo | undefined;
  /** What the deploy check remembers. Default: `fileDeployStore(dataDir)`. */
  readonly deployStore?: DeployStore;
  /**
   * The reader of the repo of a deploy target. Default: `repoReader` for `config.repo`, and a
   * reader from the environment's token for any other repo.
   */
  readonly deployReader?: (repo: string) => RepoReader | undefined;
  /** Where the per-namespace detail of user runs is posted (`USER_RUN_WEBHOOK_URL`). Undefined: off. */
  readonly userRunWebhook?: string | undefined;
  /** Default: the global `fetch`. */
  readonly userRunFetch?: WebhookFetch;
  /**
   * Wraps every code step (not the model's): `run` does the step's work. Only the demo sets it, to
   * print a line when a step starts and ends and to wait a little in between. Production never does.
   */
  readonly stepHook?: StepHook;
}

/** See `CrewOptions.stepHook`. `step` is the workflow step id; the result is the step's output. */
export type StepHook = (step: string, run: () => Promise<JsonValue>) => Promise<JsonValue>;

export interface TickResult {
  readonly tick: TickRef;
  readonly status: AgentWorkflowRunOutput["status"];
  /** Set when the tick continued from a checkpoint. `message` is the line for the log. */
  readonly resumedFrom?: ResumedFrom;
  /** Set when the tick's checkpoint could not be used and was moved aside. */
  readonly quarantined?: string;
  /** Set when the tick succeeded. */
  readonly outcome?: TickOutcome;
  /** Set when it did not. */
  readonly error?: string;
}

export interface Crew {
  readonly workflow: AgentWorkflow;
  /**
   * Runs the tick, or continues it when a checkpoint of this tick id is on disk. Pass the same
   * `id` and `now` after a crash: `src/ticks.ts` keeps them. It does not reject for a step that
   * fails: the result then has status `failed`.
   */
  runTick(tick: TickRef): Promise<TickResult>;
  /**
   * The Reporter: writes the report of `request` under `<dataDir>/reports` and posts it as a
   * comment on the "Morning report" issue, or logs it in a dry run. Safe to run again after a
   * crash. It does not reject for the model or for GitHub: see `ReportResult.outcome`.
   */
  runReport(request: ReportRequest, options?: ReportOptions): Promise<ReportResult>;
}

/** The crew with everything taken from the environment: tokens, the model, and real readers. */
export function crewFromEnv(
  config: Config,
  options: { readonly dryRun?: boolean; readonly dataDir?: string; readonly log?: RunLog; readonly env?: Readonly<Record<string, string | undefined>> } = {},
): Crew {
  const env = options.env ?? process.env;
  return buildCrew({
    config,
    model: modelFromEnv(env),
    modelTimeoutMs: modelTimeoutMs(env),
    repoReader: githubReaderFromEnv(config.repo, { env }),
    fixerReader: (repo) => githubReaderFromEnv(repo, { env }),
    userRunWebhook: setting(env.USER_RUN_WEBHOOK_URL),
    sonarToken: setting(env.SONAR_TOKEN),
    // A dry run has no client for the issues, whatever the environment holds.
    github: options.dryRun === true ? undefined : githubIssuesFromEnv(config.issuesRepo, { env }),
    heartbeat: {
      deployment: config.clusters.map((target) => target.name).join(", ") || undefined,
      ref: setting(env.NIGHT_SHIFT_REF),
      tickMinutes: config.schedule.tickMinutes,
    },
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    ...(options.log === undefined ? {} : { log: options.log }),
  });
}

/**
 * Builds the crew. Build it the same way in the process that starts a tick and in the one that
 * continues it: a checkpoint holds data, and the steps, the agents and the model id come from here.
 */
/** Night Shift's own namespace, and how long after the start its problems (Ollama starting) are not filed. */
const OWN_NAMESPACE = "night-shift";
const OWN_STARTUP_MS = 10 * 60_000;

export function buildCrew(options: CrewOptions): Crew {
  const { config } = options;

  const dataDir = options.dataDir ?? defaultDataDir();
  const log = options.log ?? createRunLog({ dataDir, ...(options.now === undefined ? {} : { now: options.now }) });
  const history = fileHistory({ dataDir, log });
  const clerkStore = options.clerkStore ?? fileClerkStore(dataDir);
  const timeoutMs = options.modelTimeoutMs ?? DEFAULT_MODEL_TIMEOUT_SECONDS * 1000;
  const userRuns = fileUserRunSink({
    dataDir,
    log,
    webhookUrl: options.userRunWebhook,
    ...(options.userRunFetch === undefined ? {} : { fetch: options.userRunFetch }),
  });
  /** The scopes this deployment checks: the clerk leaves the issues of any other scope alone (another copy owns them). */
  const checkedScopes = [
    ...config.clusters.map((cluster) => cluster.name),
    SITES_SCOPE,
    REPO_SCOPE,
    TRACKER_SCOPE,
    ...(config.deployTargets.length > 0 ? [DEPLOYS_SCOPE] : []),
    ...(config.sonarProjects.length > 0 ? [SONAR_SCOPE] : []),
  ];
  const personalScope = {
    patterns: config.personalNamespacePatterns,
    namespaces: unique(config.clusters.flatMap((cluster) => cluster.userNamespaces)).filter((name) => !config.personalWorkloadNamespaces.includes(name)),
    workloadNamespaces: config.personalWorkloadNamespaces,
  };
  const checks = createChecks(options, history, options.deployStore ?? fileDeployStore(dataDir), { dataDir, userRuns });

  /** A check never fails its step: whatever goes wrong, the scope is unread and the tick goes on. */
  async function guarded(step: string, tickId: string, scopes: readonly string[], look: () => Promise<CheckOutput>): Promise<JsonValue> {
    let output: CheckOutput;
    try {
      output = await look();
    } catch (error) {
      log.error("check.failed", { tickId, step, error });
      const name = error instanceof Error ? error.name : "error";
      output = { findings: [], notes: [`${step} did not finish: unexpected ${name}`], unchecked: [...scopes] };
    }
    for (const note of output.notes) {
      log.warn("check.note", { tickId, step, note });
    }
    log.info("check.finished", { tickId, step, findings: output.findings.length, unchecked: output.unchecked });
    return json(output);
  }

  function codeStep(name: string, description: string, execute: (input: JsonObject) => Promise<JsonValue> | JsonValue): ToolDefinition {
    // The input is a piece of the run's state. Each step checks the part it reads with zod.
    return tool({ name, description, inputSchema: { type: "object", additionalProperties: true }, execute });
  }

  const rawTools = {
    [STEPS.shiftLead]: codeStep("open_tick", "Shift Lead: open the tick and write down what will be checked.", (input) => {
      const tick = tickSchema.parse(input);
      const now = new Date(tick.now);
      const historyPruned = history.prune(now);
      const checklist = {
        clusters: config.clusters.map((cluster) => cluster.name),
        sites: config.urls,
        repo: config.repo,
        tracker: { url: config.tracker.url, periods: config.tracker.periods },
        quietHours: inQuietHours(now, config.schedule),
        triage: options.model === undefined ? "off: no model configured" : "on",
        issues: options.github === undefined ? "dry run" : config.issuesRepo,
      };
      log.info("tick.opened", { tickId: tick.id, now: tick.now, ...checklist, historyPruned });
      return json({ checklist, historyPruned });
    }),

    [STEPS.clusterScout]: codeStep("scout_clusters", "Cluster Scout: read every cluster and apply the rules.", (input) => {
      const tick = tickSchema.parse(input);
      const names = config.clusters.map((cluster) => cluster.name);
      return guarded(STEPS.clusterScout, tick.id, names, async () => {
        const looks = await Promise.all(config.clusters.map((cluster) => checks.cluster(cluster, new Date(tick.now), true)));
        return {
          findings: looks.flatMap((look) => look.findings),
          notes: [],
          unchecked: names.filter((_, index) => looks[index]?.complete !== true),
        };
      });
    }),

    [STEPS.siteProber]: codeStep("probe_sites", "Site Prober: one GET per URL.", (input) => {
      const tick = tickSchema.parse(input);
      return guarded(STEPS.siteProber, tick.id, [SITES_SCOPE], async () => {
        const look = await checks.sites(config.urls, new Date(tick.now), true);
        return { findings: [...look.findings], notes: [], unchecked: [] };
      });
    }),

    [STEPS.repoKeeper]: codeStep("check_repo", "Repo Keeper: pull requests, CI and alerts of the tracker repo, and every deploy.", (input) => {
      const tick = tickSchema.parse(input);
      return guarded(STEPS.repoKeeper, tick.id, [REPO_SCOPE, DEPLOYS_SCOPE], async () => {
        const now = new Date(tick.now);
        const [result, deploys] = await Promise.all([checks.repo(now), checks.deploys(now, true)]);
        return {
          findings: [...result.findings, ...deploys.findings],
          notes: [...result.notes, ...deploys.notes],
          unchecked: [...(result.complete ? [] : [REPO_SCOPE]), ...(deploys.complete ? [] : [DEPLOYS_SCOPE])],
        };
      });
    }),

    [STEPS.dataChecker]: codeStep("check_tracker", "Data Checker: the tracker's health and the age of its caches. GET only.", (input) => {
      const tick = tickSchema.parse(input);
      return guarded(STEPS.dataChecker, tick.id, [TRACKER_SCOPE], async () => {
        const result = await checks.tracker(new Date(tick.now), true);
        return { findings: result.findings, notes: result.notes, unchecked: result.complete ? [] : [TRACKER_SCOPE] };
      });
    }),

    [STEPS.sonarWatcher]: codeStep("check_sonar", "SonarQube Watcher: quality gate, open bugs and measures of the SonarCloud projects. GET only.", (input) => {
      const tick = tickSchema.parse(input);
      return guarded(STEPS.sonarWatcher, tick.id, [SONAR_SCOPE], async () => {
        const result = await checks.sonar(new Date(tick.now), true);
        return { findings: result.findings, notes: result.notes, unchecked: result.complete ? [] : [SONAR_SCOPE] };
      });
    }),

    [STEPS.verifier]: codeStep("verify_findings", "Verifier: run the check behind each candidate again and drop what does not show twice.", async (input) => {
      const nodes = verifierInputSchema.parse(input);
      const tick = nodes[INPUT];
      const first = [nodes[STEPS.clusterScout], nodes[STEPS.siteProber], nodes[STEPS.repoKeeper], nodes[STEPS.dataChecker], nodes[STEPS.sonarWatcher]].map(
        (node) => node.content,
      );
      const candidates = first.flatMap((check) => check.findings);
      const result = await verifyFindings(candidates, checks.recheck(new Date(tick.now)), log);
      const findings = groupPullReviews(result.verified);

      let skipReason: string | undefined;
      if (findings.length === 0) {
        skipReason = "nothing to triage";
      } else if (options.model === undefined) {
        skipReason = "no model configured (MODEL_BASE_URL and MODEL_NAME)";
      }
      // One call per tick, about the root findings only: linked symptoms add nothing a slow model can use.
      const asked = skipReason === undefined ? triageCandidates(findings, locator) : [];
      const output: VerifierOutput = {
        findings,
        dropped: result.dropped,
        // A scope whose first look was cut short stays unchecked even when the second look was whole:
        // what only the second look saw is not filed, and its open issue must not count as absent.
        uncheckedScopes: unique([...first.flatMap((check) => check.unchecked), ...result.uncheckedScopes]),
        askModel: skipReason === undefined,
        ...(skipReason === undefined ? {} : { skipReason }),
        prompt: skipReason === undefined ? triagePrompt(asked) : "",
      };
      log.info("verifier.finished", {
        tickId: tick.id,
        candidates: candidates.length,
        merged: result.merged,
        verified: result.verified.length,
        dropped: result.dropped.length,
        findings: findings.length,
        uncheckedScopes: output.uncheckedScopes,
      });
      return json(output);
    }),

    [STEPS.clerk]: codeStep("file_issues", "Clerk: open, update and close the night-shift issues.", async (input) => {
      const nodes = clerkInputSchema.parse(input);
      const tick = nodes[INPUT];
      const verified = nodes[STEPS.verifier].content;
      const now = new Date(tick.now);
      const slow = await checks.slowContext(verified.findings);
      if (slow.usageNote !== undefined) {
        log.warn("slow.usage_unavailable", { tickId: tick.id, note: slow.usageNote });
      }
      const { findings, triage } = settleTriage(tick.id, verified, nodes[STEPS.triage]?.content, checks.recentDeploys(now), slow);
      const clerk = await runClerk(
        { id: tick.id, now: new Date(tick.now), findings, uncheckedScopes: verified.uncheckedScopes },
        { github: options.github, repo: config.issuesRepo, store: clerkStore, log, urls: config.urls, access: config.access, place: (finding) => placeOf(config, finding.cluster, finding.subject), scopes: checkedScopes, personal: personalScope, dataDir, heartbeat: options.heartbeat, ...options.clerkRules },
      );
      const outcome: TickOutcome = { findings, dropped: verified.dropped, uncheckedScopes: verified.uncheckedScopes, triage, clerk };
      return json(outcome);
    }),
  };

  const hook = options.stepHook;
  const tools =
    hook === undefined
      ? rawTools
      : (Object.fromEntries(
          Object.entries(rawTools).map(([step, definition]) => [
            step,
            { ...definition, execute: (...args: Parameters<ToolDefinition["execute"]>) => hook(step, async () => definition.execute(...args)) },
          ]),
        ) as typeof rawTools);

  /**
   * What the Clerk files: the model's triage when there is a valid one, else the Findings as the
   * Verifier left them. Every way the model can fail ends here, in a log line.
   */
  const locator = locatorFromConfig(config);

  function settleTriage(
    tickId: string,
    verified: VerifierOutput,
    answer: string | undefined,
    deploys: readonly DeployRef[],
    slow: SlowContext,
  ): { findings: Finding[]; triage: TriageSummary } {
    const untriaged = (status: TriageSummary["status"], reason: string): { findings: Finding[]; triage: TriageSummary } => ({
      findings: groupRoots(diagnose(verified.findings, locator, deploys, slow)),
      triage: { status, reason, severityChanges: 0, causes: 0 },
    });
    if (!verified.askModel) {
      const reason = verified.skipReason ?? "not asked";
      log.info("triage.skipped", { tickId, reason });
      return untriaged("skipped", reason);
    }
    if (answer === undefined) {
      const reason = "the model gave no answer (unreachable, timed out or failed)";
      log.warn("triage.unavailable", { tickId, reason, fallback: "untriaged findings" });
      return untriaged("unavailable", reason);
    }
    const outcome = applyTriage(answer, triageCandidates(verified.findings, locator));
    if (!outcome.ok) {
      log.warn("triage.rejected", { tickId, reason: outcome.reason, fallback: "untriaged findings" });
      return untriaged("rejected", outcome.reason);
    }
    for (const dropped of outcome.droppedCauses) {
      log.info("triage.cause_dropped", { tickId, fingerprint: dropped.fingerprint, kind: dropped.kind, reason: dropped.reason });
    }
    const total = outcome.findings.length;
    const partial = outcome.covered < total;
    log.info("triage.applied", { tickId, severityChanges: outcome.severityChanges, causes: outcome.causes, covered: outcome.covered, of: total });
    return {
      findings: groupRoots(diagnose(mergeTriaged(verified.findings, outcome.findings), locator, deploys, slow)),
      triage: {
        status: partial ? "partial" : "applied",
        ...(partial ? { reason: `the answer covered ${String(outcome.covered)} of ${String(total)} findings` } : {}),
        severityChanges: outcome.severityChanges.length,
        causes: outcome.causes,
      },
    };
  }

  const checkSteps = [STEPS.clusterScout, STEPS.siteProber, STEPS.repoKeeper, STEPS.dataChecker, STEPS.sonarWatcher] as const;
  const { workflow } = defineWorkflow({
    id: WORKFLOW_ID,
    name: "Night Shift tick",
    steps: [
      inputStep(INPUT),
      toolStep(STEPS.shiftLead, tools[STEPS.shiftLead], { inputFrom: INPUT }),
      ...checkSteps.map((step) => toolStep(step, tools[step], { inputFrom: INPUT })),
      // `nodes` is every finished step's output: the Verifier reads the five checks from it.
      toolStep(STEPS.verifier, tools[STEPS.verifier], { inputFrom: "nodes" }),
      agentStep(STEPS.triage, shiftLeadAgent, {
        input: `{{nodes.${STEPS.verifier}.content.prompt}}`,
        config: { timeout: timeoutMs },
        // The model is down or too slow: on to the Clerk, which finds no answer and files the Findings untriaged.
        onError: () => ({ goto: [STEPS.clerk] }),
      }),
      toolStep(STEPS.clerk, tools[STEPS.clerk], { inputFrom: "nodes" }),
      outputStep(FINAL),
    ],
    edges: [
      workflowEdge(INPUT, STEPS.shiftLead),
      // Five edges out of one step: the checks run in the same superstep, at once, and share a checkpoint.
      ...checkSteps.map((step) => workflowEdge(STEPS.shiftLead, step)),
      ...checkSteps.map((step) => workflowEdge(step, STEPS.verifier)),
      workflowEdge(STEPS.verifier, STEPS.triage, { kind: "branch", condition: { path: "output.content.askModel", equals: true } }),
      workflowEdge(STEPS.verifier, STEPS.clerk, { kind: "fallback" }),
      workflowEdge(STEPS.triage, STEPS.clerk),
      workflowEdge(STEPS.clerk, FINAL),
    ],
  });

  const providers = new ProviderRegistry();
  if (options.model !== undefined) {
    providers.register(options.model);
  }
  const registry = new ToolRegistry();
  for (const definition of Object.values(tools)) {
    registry.register(definition);
  }
  // The runtime's own retry of a failed model call (three more tries, up to 20 s apart) is off: the
  // provider from `modelFromEnv` tries once more, and after that the tick goes on untriaged.
  const runtime = new OmegaRuntime({ providers, tools: registry, modelRetry: false });

  const reportWorkflow = defineWorkflow({
    id: REPORT_WORKFLOW_ID,
    name: "Night Shift morning report",
    steps: [
      inputStep(INPUT),
      agentStep(REPORT_STEP, reporterAgent, { input: `{{${INPUT}.prompt}}`, config: { timeout: timeoutMs } }),
      outputStep(FINAL),
    ],
    edges: [workflowEdge(INPUT, REPORT_STEP), workflowEdge(REPORT_STEP, FINAL)],
  }).workflow;

  /**
   * The Reporter's model, asked once. Undefined for every way it can fail: the report then gets the
   * summary that code writes. No checkpoint is kept: the report file is what a re-run goes by.
   */
  async function summarize(prompt: string): Promise<string | undefined> {
    try {
      const run = await new AgentWorkflowRunner({ runtime, agents: crewAgents, journal: false }).run(reportWorkflow, { input: { prompt } });
      const answer = run.status === "succeeded" ? z.object({ content: z.string() }).safeParse(run.output) : undefined;
      if (answer?.success === true) {
        return answer.data.content;
      }
      log.warn("reporter.model_failed", { status: run.status, error: errorOf(run) });
    } catch (error) {
      log.warn("reporter.model_failed", { error });
    }
    return undefined;
  }

  return {
    workflow,
    runReport(request, reportOptions) {
      return runReporter(
        request,
        { config, dataDir, log, history, clerkStore, github: options.github, fixerReader: options.fixerReader, summarize: options.model === undefined ? undefined : summarize },
        reportOptions,
      );
    },
    async runTick(tick) {
      const { run, resumedFrom, quarantined } = await runCrashSafe({
        runId: tick.id,
        workflow,
        input: { id: tick.id, now: tick.now },
        // No tool journal: a step that was in flight at a kill runs again, and every step here may.
        runner: { runtime, agents: crewAgents, journal: false },
        dataDir,
        log,
      });
      const parsed = run.status === "succeeded" ? toolResult(outcomeSchema).safeParse(run.output) : undefined;
      const outcome = parsed?.success === true ? (parsed.data.content as TickOutcome) : undefined;
      const error = outcome === undefined ? errorOf(run) : undefined;
      const status = run.status === "succeeded" && outcome === undefined ? "failed" : run.status;
      if (outcome === undefined) {
        log.error("tick.failed", { tickId: tick.id, now: tick.now, status, error });
      } else {
        log.info("tick.finished", {
          tickId: tick.id,
          now: tick.now,
          status,
          resumed: resumedFrom !== undefined,
          findings: outcome.findings.map(({ fingerprint, cluster, kind, severity, subject, rootCause, why, detail }) => ({
            fingerprint,
            scope: cluster,
            kind,
            severity,
            subject,
            ...(rootCause === undefined ? {} : { root: rootCause }),
            // The Diagnostician's line is published in the issue anyway; the Reporter's "Do these first" quotes it.
            ...(why === undefined ? {} : { why }),
            ...(kind === "pr-review-digest" || kind === "pr-unreviewed" ? { prs: waitingPulls(kind, detail) } : {}),
          })),
          dropped: outcome.dropped.length,
          uncheckedScopes: outcome.uncheckedScopes,
          triage: outcome.triage,
          clerk: { mode: outcome.clerk.mode, ok: outcome.clerk.ok, writes: outcome.clerk.writes, errors: outcome.clerk.errors.length },
        });
      }
      const deleted = pruneCheckpoints({ dataDir, current: tick.id });
      if (deleted.length > 0) {
        log.info("checkpoints.pruned", { tickId: tick.id, deleted });
      }
      return {
        tick,
        status,
        ...(resumedFrom === undefined ? {} : { resumedFrom }),
        ...(quarantined === undefined ? {} : { quarantined }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(error === undefined ? {} : { error }),
      };
    },
  };
}

function errorOf(run: AgentWorkflowRunOutput): string {
  const { output } = run;
  if (typeof output === "object" && output !== null && !Array.isArray(output) && typeof output.error === "string") {
    return output.error;
  }
  return run.status === "succeeded" ? "the tick's last step returned something unexpected" : `the run ended as ${run.status}`;
}

// --- the checks, as the first look and the second look run them ---

interface Checks {
  /** One cluster. `save` keeps the pods' restart counts for the tick an hour later: the first look does, the second does not. */
  cluster(cluster: ClusterConfig, now: Date, save: boolean): Promise<SecondLook>;
  sites(urls: readonly string[], now: Date, save: boolean): Promise<SecondLook>;
  repo(now: Date): ReturnType<typeof checkRepo>;
  /** Every deploy target. `save` keeps what was learned for the next tick: the first look does, the second does not. */
  deploys(now: Date, save: boolean): Promise<{ findings: Finding[]; notes: string[]; complete: boolean }>;
  /** The deploys that are at most 45 minutes past their roll-out commit, for the Diagnostician. */
  recentDeploys(now: Date): DeployRef[];
  /**
   * What the Diagnostician needs for the `slow-request` findings among `findings`: the journeys, and
   * the pods that serve them when they are near a CPU or memory limit (metrics API, GET list only).
   * Reads nothing when no finding is a slow request.
   */
  slowContext(findings: readonly Finding[]): Promise<SlowContext>;
  tracker(now: Date, save: boolean): ReturnType<typeof checkTracker>;
  /** The SonarCloud projects. `save` keeps what was read for the report: the first look does, the second does not. */
  sonar(now: Date, save: boolean): ReturnType<typeof checkSonar>;
  /** The Verifier's second look at a scope. It reads the same history as the first and saves nothing. */
  recheck(now: Date): Recheck;
}

function createChecks(options: CrewOptions, history: History, deployStore: DeployStore, where: { dataDir: string; userRuns: UserRunSink }): Checks {
  const startedAt = Date.now();
  /** A finding about our own namespace in the first 10 minutes after the start. Subjects read `<type>/<namespace>/...`. */
  const inOwnStartup = (found: { subject: string }, now: Date): boolean => {
    const age = now.getTime() - startedAt;
    return age >= 0 && age < OWN_STARTUP_MS && found.subject.split("/")[1] === OWN_NAMESPACE;
  };
  const { config } = options;
  const readers = new Map<string, ClusterReader>();
  function readerOf(cluster: ClusterConfig): ClusterReader {
    const known = readers.get(cluster.name);
    if (known !== undefined) {
      return known;
    }
    const made = options.clusterReader?.(cluster) ?? clusterReaderFromKubeconfig(cluster.kubeconfig);
    readers.set(cluster.name, made);
    return made;
  }

  const deployReaders = new Map<string, RepoReader | undefined>();
  function deployReaderOf(repo: string): RepoReader | undefined {
    if (!deployReaders.has(repo)) {
      const made = options.deployReader === undefined ? (repo === config.repo ? options.repoReader : githubReaderFromEnv(repo)) : options.deployReader(repo);
      deployReaders.set(repo, made);
    }
    return deployReaders.get(repo);
  }

  async function deploys(now: Date, save: boolean): Promise<{ findings: Finding[]; notes: string[]; complete: boolean }> {
    const findings: Finding[] = [];
    const notes: string[] = [];
    let complete = true;
    const sites = config.deployTargets.length === 0 ? [] : history.sitesBefore(now);
    for (const target of config.deployTargets) {
      const key = deployKey(target.repo, target.workflow);
      const cluster = config.clusters.find((candidate) => candidate.name === target.cluster);
      const deps = {
        reader: deployReaderOf(target.repo),
        cluster: cluster === undefined ? undefined : () => readerOf(cluster),
        sites,
      };
      try {
        const result = await checkDeployTarget(target, deployStore.load(key), deps, now);
        findings.push(...result.findings);
        notes.push(...result.notes);
        complete = complete && result.complete;
        if (save) {
          deployStore.save(key, result.state);
        }
      } catch {
        notes.push(`deploys: ${target.repo} did not finish: unexpected error`);
        complete = false;
      }
    }
    return { findings, notes, complete };
  }

  function recentDeploys(now: Date): DeployRef[] {
    return config.deployTargets.flatMap((target) =>
      recentDeployRefs(target, deployStore.load(deployKey(target.repo, target.workflow)), now),
    );
  }

  async function slowContext(findings: readonly Finding[]): Promise<SlowContext> {
    const journeys = config.journeys.map(({ name, url }) => ({ name, url }));
    const slow = findings.filter((finding) => finding.kind === "slow-request");
    if (slow.length === 0) {
      return { journeys, pressure: [] };
    }
    // The pods that serve a journey: the Deployment of the deploy target whose URL is on the same host.
    const hosts = new Set(
      slow.flatMap((finding) => {
        const host = hostOfSubject(finding.subject);
        return host === undefined ? [] : [host];
      }),
    );
    const serving = config.deployTargets.flatMap((target) =>
      target.url !== undefined && URL.canParse(target.url) && hosts.has(new URL(target.url).host)
        ? [{ cluster: target.cluster, serves: new URL(target.url).host, namespace: target.namespace, deployment: target.deployment }]
        : [],
    );
    const pressure: PodPressure[] = [];
    const notes = new Set<string>();
    for (const target of serving) {
      const owner = config.clusters.find((candidate) => candidate.name === target.cluster);
      const reader = owner === undefined ? undefined : readerOf(owner);
      if (reader?.listPodMetrics === undefined) {
        notes.add("this cluster has no metrics reader");
        continue;
      }
      try {
        const [usage, pods] = await Promise.all([reader.listPodMetrics(), reader.listPods()]);
        if (usage.length === 0) {
          notes.add("the metrics API is not installed or not readable");
        }
        pressure.push(...podPressure(target, pods, usage));
      } catch {
        notes.add("the metrics API could not be read");
      }
    }
    return { journeys, pressure, ...(notes.size === 0 ? {} : { usageNote: [...notes].join("; ") }) };
  }

  async function cluster(target: ClusterConfig, now: Date, save: boolean): Promise<SecondLook> {
    const reader = readerOf(target);
    const seen: { pods?: RawPod[] } = {};
    // The Scout returns Findings only. The pods are caught on their way to it, for their restart counts.
    const watching: ClusterReader = {
      listNodes: () => reader.listNodes(),
      listPods: async () => {
        seen.pods = await reader.listPods();
        return seen.pods;
      },
      listEvents: () => reader.listEvents(),
      listPVCs: () => reader.listPVCs(),
      listIngressTLS: () => reader.listIngressTLS(),
      listDeployments: () => reader.listDeployments(),
      listCronJobs: () => reader.listCronJobs(),
      listJobs: () => reader.listJobs(),
      listFleet: () => reader.listFleet?.() ?? Promise.resolve([]),
      ...(reader.readNodeFs === undefined ? {} : { readNodeFs: (name: string) => reader.readNodeFs?.(name) ?? Promise.resolve(undefined) }),
      readLogSignals: (request) => reader.readLogSignals(request),
    };
    const anHourAgo = history.restartsAnHourAgo(now, target.name);
    const runs: UserRun[] = [];
    const findings = await scoutCluster(watching, {
      cluster: target.name,
      now,
      thresholds: config.thresholds,
      ...(anHourAgo === undefined ? {} : { restartsAnHourAgo: anHourAgo.counts }),
      ...diagnosticsOf(config.diagnostics, target.name),
      ...(target.userNamespacePrefix === null ? {} : { userNamespacePrefix: target.userNamespacePrefix }),
      userNamespaces: unique([...target.userNamespaces, ...config.personalWorkloadNamespaces]),
      // `null` switches the student rules off for this cluster; a prefix other than the default adds its glob.
      personalNamespacePatterns:
        target.userNamespacePrefix === null ? [] : unique([...config.personalNamespacePatterns, ...(target.userNamespacePrefix === "s-" ? [] : [`${target.userNamespacePrefix}*`])]),
      userRunWindowMs: config.schedule.tickMinutes * 60_000,
      onUserRuns: (found: readonly UserRun[]) => void runs.push(...found),
    }).then((all) => all.filter((found) => !inOwnStartup(found, now)));
    if (save) {
      await where.userRuns.record(runs, now);
    }
    if (save && seen.pods !== undefined) {
      history.saveRestarts(now, target.name, restartCounts(seen.pods));
    }
    return { findings, complete: !findings.some((finding) => BLIND_KINDS.has(finding.kind)) };
  }

  async function sites(urls: readonly string[], now: Date, save: boolean): Promise<SecondLook> {
    const context = { now, thresholds: config.thresholds, history: history.sitesBefore(now) };
    const { findings, measurements } = await probeSites(urls, context, options.siteProbe);
    if (save) {
      history.saveSites(now, measurements);
    }
    // The pulse since the last tick: the same samples for the first look and the second.
    const intervalMs = config.pulseSeconds * 1000;
    const since = new Date(now.getTime() - config.schedule.tickMinutes * 60_000);
    if (config.pulseUrls.length > 0) {
      findings.push(...flappingFindings(readPulse(where.dataDir, since, now), intervalMs, now));
    }
    if (config.journeys.length > 0) {
      findings.push(...slowRequestFindings(readJourneys(where.dataDir, since, now), config.journeys, now));
    }
    return { findings, complete: true };
  }

  function repo(now: Date): ReturnType<typeof checkRepo> {
    return checkRepo(options.repoReader, { now, thresholds: config.thresholds, refreshWorkflow: config.diagnostics.refreshWorkflow });
  }

  async function tracker(now: Date, save: boolean): ReturnType<typeof checkTracker> {
    const context = { now, thresholds: config.thresholds, history: history.trackerBefore(now) };
    const result = await checkTracker(config.tracker, context, options.trackerFetch === undefined ? {} : { fetch: options.trackerFetch });
    if (save) {
      history.saveTracker(now, result.measurements);
    }
    return result;
  }

  async function sonar(now: Date, save: boolean): ReturnType<typeof checkSonar> {
    const result = await checkSonar(
      config.sonarProjects,
      { now, token: options.sonarToken },
      options.sonarFetch === undefined ? {} : { fetch: options.sonarFetch },
    );
    if (save && config.sonarProjects.length > 0) {
      saveSonarStatuses(where.dataDir, config.sonarProjects.map((project) => project.key), result.projects);
    }
    return result;
  }

  /** The configured URLs the candidates are about: a site's own URL, and every URL on a host whose certificate is the subject. */
  function urlsBehind(candidates: readonly Finding[]): string[] {
    const subjects = new Set(candidates.map((candidate) => candidate.subject));
    const picked = config.urls.filter(
      (url) => subjects.has(siteSubject(url)) || (URL.canParse(url) && subjects.has(`tls/${new URL(url).host}`)),
    );
    return picked.length > 0 ? picked : [...config.urls];
  }

  function recheck(now: Date): Recheck {
    return async (scope, candidates) => {
      const target = config.clusters.find((candidate) => candidate.name === scope);
      if (target !== undefined) {
        return cluster(target, now, false);
      }
      switch (scope) {
        case SITES_SCOPE:
          return sites(urlsBehind(candidates), now, false);
        case REPO_SCOPE: {
          const result = await repo(now);
          return { findings: result.findings, complete: result.complete };
        }
        case DEPLOYS_SCOPE:
          return deploys(now, false);
        case TRACKER_SCOPE: {
          const result = await tracker(now, false);
          return { findings: result.findings, complete: result.complete };
        }
        case SONAR_SCOPE: {
          const result = await sonar(now, false);
          return { findings: result.findings, complete: result.complete };
        }
        default:
          // A scope no check owns: nothing can confirm its Findings.
          return { findings: [], complete: false };
      }
    };
  }

  return { cluster, sites, repo, deploys, recentDeploys, slowContext, tracker, sonar, recheck };
}

/**
 * The CronJobs and the log signals of one cluster, from the config. An entry that names a cluster
 * is for that cluster alone, and its CronJob must be there. An entry without one is for every cluster.
 */
export function diagnosticsOf(diagnostics: Diagnostics, cluster: string): Pick<ClusterCheckContext, "cronJobs" | "logSignals"> {
  const here = (entry: { readonly cluster?: string | undefined }): boolean => entry.cluster === undefined || entry.cluster === cluster;
  return {
    cronJobs: diagnostics.cronJobs
      .filter(here)
      .map(({ namespace, name, cluster: named }) => ({ namespace, name, required: named !== undefined })),
    logSignals: {
      selectors: diagnostics.logs.selectors.filter(here).map(({ namespace, labelSelector }) => ({ namespace, labelSelector })),
      patterns: Object.entries(diagnostics.logs.patterns).map(([name, contains]) => ({ name, contains })),
    },
  };
}

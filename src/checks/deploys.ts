import { parseAllDocuments } from "yaml";
import type { DeployTarget } from "../config.ts";
import { makeFinding, type Finding } from "../findings.ts";
import { FOLLOW_MINUTES, deploySubject, pruneDeploys, type DeployState, type TrackedDeploy } from "../deploy-state.ts";
import type { SiteMeasurement } from "./sites.ts";
import { ClusterReadError, type ClusterReader, type RawDeployment, type RawFleetObject, type RawPod } from "../tools/k8s.ts";
import type { CommitInfo, RepoReader, WorkflowRun } from "../tools/github-read.ts";
import { GitHubError } from "../tools/github-transport.ts";

/**
 * The Deploy Watcher, part of the Repo Keeper's step. For each deploy target (a GitHub Actions
 * workflow that builds an image and pins its tag in a manifest, and the Deployment that should run
 * it) it finds the deploys since the last tick, follows each for 45 minutes after its roll-out
 * commit, and reports a build that failed, a roll-out that did not happen, a roll-out that is
 * stuck, and a deploy after which the new pods or the site went bad. A deploy that goes cleanly is
 * no finding: it is kept in the state file for the morning report.
 *
 * Plain code, read-only: the GitHub reader and the cluster reader are the only ways out. Findings
 * are scoped `deploys`; a finding names the pull request by number and title, and holds no link
 * to the tracker repo (docs/PLAN.md, hard limit 2) and nothing of a log.
 */

export type DeployFindingKind = "deploy-build-failing" | "deploy-not-rolled-out" | "deploy-stuck" | "deploy-regressed";

/** Deploy findings are about no cluster: this is what they carry in `Finding.cluster`. */
export const DEPLOYS_SCOPE = "deploys";

/** After this many minutes without the new tag running, the roll-out is late; with the rollout unfinished, it is stuck. */
export const ROLLOUT_DEADLINE_MINUTES = 15;

const BRANCH = "main";
const MINUTE_MS = 60_000;
/** With no memory, runs of this age or younger are taken as deploys that may still be followed. */
const FIRST_LOOK_MINUTES = 90;
/** How many commits down from the tip of main the roll-out commit is looked for. */
const MAX_COMMIT_WALK = 12;
const MAX_TITLE_CHARS = 120;
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);
const ROLLOUT_COMMIT = /^chore\(deploy\): roll out ([0-9a-f]{7,40})\b/i;
const MERGE_COMMIT = /^Merge pull request #(\d+) from /;
const SQUASH_SUFFIX = /\(#(\d+)\)$/;

export interface DeployCheckDeps {
  /** The reader of `target.repo`. Undefined (no token): nothing is checked. */
  readonly reader: RepoReader | undefined;
  /** The reader of `target.cluster`. Called only while a deploy is being followed. Undefined: the cluster side is not checked. */
  readonly cluster: (() => ClusterReader) | undefined;
  /** The site probes of earlier ticks, for the target's url. */
  readonly sites: readonly SiteMeasurement[];
}

export interface DeployCheckResult {
  readonly findings: Finding[];
  /** What was skipped or unread, as codes. */
  readonly notes: string[];
  /** False when a read failed, so a missing finding may only be unread. */
  readonly complete: boolean;
  /** The state to keep if this is the tick's first look. */
  readonly state: DeployState;
}

// --- small helpers ---

function oneLine(text: string): string {
  const line = text.split(/\s+/).join(" ").trim();
  return line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS)}…` : line;
}

function reasonOf(error: unknown): string {
  if (error instanceof GitHubError || error instanceof ClusterReadError) {
    return error.reason;
  }
  return "unexpected error";
}

function minutesBetween(from: number, to: number): number {
  return Math.floor((to - from) / MINUTE_MS);
}

function rolloutTime(deploy: TrackedDeploy): number {
  return Date.parse(deploy.rolloutAt ?? "");
}

/** The tag of an image reference, or its digest. Undefined for an image with neither. */
export function imageTag(image: string | undefined): string | undefined {
  if (image === undefined) {
    return undefined;
  }
  const at = image.indexOf("@");
  if (at !== -1) {
    return image.slice(at + 1) || undefined;
  }
  const colon = image.lastIndexOf(":");
  return colon > image.lastIndexOf("/") ? image.slice(colon + 1) || undefined : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function containerImages(spec: unknown): { name: string | undefined; image: string | undefined }[] {
  const containers = isRecord(spec) && isRecord(spec.template) && isRecord(spec.template.spec) ? spec.template.spec.containers : undefined;
  return (Array.isArray(containers) ? (containers as unknown[]) : []).filter(isRecord).map((container) => ({
    name: typeof container.name === "string" ? container.name : undefined,
    image: typeof container.image === "string" ? container.image : undefined,
  }));
}

/**
 * The container whose image carries the tag: the one named `containerName`; without it the one
 * named like the Deployment; else the first. A named container that is not there is none.
 */
function pick<T extends { name?: string | undefined }>(containers: readonly T[], target: Pick<DeployTarget, "deployment" | "containerName">): T | undefined {
  if (target.containerName !== undefined) {
    return containers.find((container) => container.name === target.containerName);
  }
  return containers.find((container) => container.name === target.deployment) ?? containers[0];
}

/**
 * The image tag a manifest pins for the target's Deployment, in the container `pick` chooses. The
 * manifest may hold several documents.
 */
export function pinnedTag(manifest: string, target: Pick<DeployTarget, "deployment" | "containerName">): string | undefined {
  try {
    const deployments = parseAllDocuments(manifest)
      .map((document) => document.toJS() as unknown)
      .filter((document): document is Record<string, unknown> => isRecord(document) && document.kind === "Deployment");
    const named = deployments.find((document) => isRecord(document.metadata) && document.metadata.name === target.deployment);
    const containers = containerImages((named ?? deployments[0])?.spec);
    const container = pick(containers, target);
    if (container !== undefined) {
      return imageTag(container.image);
    }
  } catch {
    // Fall through to the plain look at the text.
  }
  return imageTag(imageInText(manifest));
}

/** The value of the first `image:` line (optionally a list item, optionally quoted), found without a backtracking pattern. */
export function imageInText(text: string): string | undefined {
  for (const line of text.split("\n")) {
    let rest = line.trimStart();
    if (rest.startsWith("-")) {
      rest = rest.slice(1).trimStart();
    }
    if (!rest.startsWith("image:")) {
      continue;
    }
    rest = rest.slice("image:".length).trimStart();
    if (rest.startsWith('"') || rest.startsWith("'")) {
      rest = rest.slice(1);
    }
    const end = rest.search(/[\s"']/);
    const value = end === -1 ? rest : rest.slice(0, end);
    if (value !== "") {
      return value;
    }
  }
  return undefined;
}

/** The pull request a commit on main came from: a merge commit, or a squash commit ending in `(#123)`. */
export function pullOf(message: string, fallbackTitle?: string): { number: number | undefined; title: string | undefined } {
  const lines = message.split("\n").map((line) => line.trim());
  const first = lines[0] ?? "";
  const merged = MERGE_COMMIT.exec(first);
  if (merged !== null) {
    const title = lines.slice(1).find((line) => line !== "");
    return { number: Number(merged[1]), title: title === undefined ? undefined : oneLine(title) };
  }
  const squashed = SQUASH_SUFFIX.exec(first);
  if (squashed !== null) {
    return { number: Number(squashed[1]), title: oneLine(first.slice(0, squashed.index).trimEnd()) };
  }
  const titled = fallbackTitle === undefined ? null : MERGE_COMMIT.exec(fallbackTitle);
  return { number: titled === null ? undefined : Number(titled[1]), title: undefined };
}

/** `PR #189 "title"`, or the run when the pull request is not known. */
function labelOf(deploy: Pick<TrackedDeploy, "prNumber" | "prTitle" | "runId">): string {
  if (deploy.prNumber === undefined) {
    return `run ${String(deploy.runId)}`;
  }
  return deploy.prTitle === undefined ? `PR #${String(deploy.prNumber)}` : `PR #${String(deploy.prNumber)} "${deploy.prTitle}"`;
}

function short(sha: string | undefined): string {
  return sha === undefined ? "unknown" : sha.slice(0, 7);
}

// --- finding the deploys ---

interface Discovery {
  readonly deploys: TrackedDeploy[];
  readonly lastRunId: number | undefined;
  readonly notes: string[];
  readonly complete: boolean;
}

/** Registers the successful runs that are new since `state`, each with its pull request, roll-out commit and tags. */
async function discover(target: DeployTarget, state: DeployState, runs: readonly WorkflowRun[], reader: RepoReader, now: Date): Promise<Discovery> {
  const successes = runs.filter((run) => run.conclusion === "success").toSorted((a, b) => a.id - b.id);
  const newest = successes.at(-1)?.id;
  const known = state.lastRunId;
  const fresh = successes.filter((run) =>
    known === undefined ? now.getTime() - Date.parse(run.createdAt) <= FIRST_LOOK_MINUTES * MINUTE_MS : run.id > known,
  );
  const deploys: TrackedDeploy[] = [];
  const notes: string[] = [];
  let chain: CommitInfo[] | undefined;

  /** The newest commits on main, tip first. Read once per tick. */
  async function walk(): Promise<CommitInfo[]> {
    if (chain !== undefined) {
      return chain;
    }
    const found: CommitInfo[] = [];
    let ref: string | undefined = BRANCH;
    while (ref !== undefined && found.length < MAX_COMMIT_WALK) {
      const commit: CommitInfo | undefined = await reader.getCommit(ref);
      if (commit === undefined) {
        break;
      }
      found.push(commit);
      ref = commit.parents[0];
    }
    chain = found;
    return found;
  }

  for (const run of fresh) {
    try {
      const sha = run.headSha ?? "";
      const commit = sha === "" ? undefined : await reader.getCommit(sha);
      const pull = pullOf(commit?.message ?? "", run.title);
      const rollout =
        sha === ""
          ? undefined
          : (await walk()).find((candidate) => {
              const pinned = ROLLOUT_COMMIT.exec(candidate.message.split("\n")[0] ?? "")?.[1]?.toLowerCase();
              return pinned !== undefined && sha.toLowerCase().startsWith(pinned);
            });
      let tag: string | undefined;
      let previousTag: string | undefined;
      if (rollout !== undefined) {
        const manifest = await reader.readFile(target.manifestPath, rollout.sha);
        tag = manifest === undefined ? undefined : pinnedTag(manifest, target);
        const parent = rollout.parents[0];
        const before = parent === undefined ? undefined : await reader.readFile(target.manifestPath, parent);
        previousTag = before === undefined ? undefined : pinnedTag(before, target);
      }
      const rolloutAt = rollout?.date;
      const watched = rolloutAt !== undefined && tag !== undefined;
      if (!watched) {
        notes.push(`deploys: no roll-out commit or tag found for run ${String(run.id)}`);
      }
      deploys.push({
        runId: run.id,
        runAt: run.createdAt,
        sha,
        ...(pull.number === undefined ? {} : { prNumber: pull.number }),
        ...(pull.title === undefined ? {} : { prTitle: pull.title }),
        ...(rollout === undefined ? {} : { rolloutSha: rollout.sha }),
        ...(rolloutAt === undefined ? {} : { rolloutAt }),
        ...(tag === undefined ? {} : { tag }),
        ...(previousTag === undefined ? {} : { previousTag }),
        outcome: watched ? "following" : "unwatched",
      });
    } catch (error) {
      // This run is not registered, so it is not skipped: the next tick starts again at it.
      notes.push(`deploys: could not read run ${String(run.id)}: ${reasonOf(error)}`);
      return { deploys, lastRunId: Math.max(known ?? 0, run.id - 1), notes, complete: false };
    }
  }
  return { deploys, lastRunId: known === undefined ? newest : Math.max(known, newest ?? known), notes, complete: true };
}

// --- the rules ---

interface Snapshot {
  readonly deployment: RawDeployment | undefined;
  readonly pods: readonly RawPod[];
}

function containerOf(deployment: RawDeployment, target: DeployTarget): { name?: string; image?: string } | undefined {
  return pick(deployment.spec?.containers ?? [], target);
}

function rolloutProgress(deployment: RawDeployment): { complete: boolean; wanted: number; updated: number; available: number; deadline: boolean } {
  const wanted = deployment.spec?.replicas ?? 1;
  const updated = deployment.status?.updatedReplicas ?? 0;
  const available = deployment.status?.availableReplicas ?? 0;
  const total = deployment.status?.replicas ?? wanted;
  const deadline = (deployment.status?.conditions ?? []).some((condition) => condition.type === "Progressing" && condition.reason === "ProgressDeadlineExceeded");
  return { complete: updated >= wanted && available >= wanted && total <= wanted && !deadline, wanted, updated, available, deadline };
}

/** The pods of the Deployment (their names start with its own) that run the tag. */
function newPods(snapshot: Snapshot, target: DeployTarget, tag: string): RawPod[] {
  return snapshot.pods.filter(
    (pod) =>
      pod.metadata?.namespace === target.namespace &&
      (pod.metadata.name ?? "").startsWith(`${target.deployment}-`) &&
      (pod.spec?.containers ?? []).some((container) => imageTag(container.image) === tag),
  );
}

function waitingReasons(pod: RawPod): string[] {
  return (pod.status?.containerStatuses ?? []).flatMap((status) => (status.state?.waiting?.reason === undefined ? [] : [status.state.waiting.reason]));
}

/** New pods that crash-loop, and new pods with a container killed for memory since the roll-out commit. */
function brokenPods(pods: readonly RawPod[], rolloutAt: number): { crashing: number; oomKilled: number } {
  let crashing = 0;
  let oomKilled = 0;
  for (const pod of pods) {
    if (waitingReasons(pod).includes("CrashLoopBackOff")) {
      crashing += 1;
    }
    const killed = (pod.status?.containerStatuses ?? []).some((status) =>
      [status.state?.terminated, status.lastState?.terminated].some((ended) => {
        if (ended === undefined || (ended.reason !== "OOMKilled" && ended.exitCode !== 137)) {
          return false;
        }
        const at = Date.parse(ended.finishedAt ?? "");
        return Number.isNaN(at) || at >= rolloutAt;
      }),
    );
    if (killed) {
      oomKilled += 1;
    }
  }
  return { crashing, oomKilled };
}

function normalUrl(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") {
    end -= 1;
  }
  return url.slice(0, end);
}

/**
 * The site probe of `url` that is bad after the roll-out when the last probe before it was fine.
 * Undefined when the site was not fine before, is fine now, or was not probed on both sides.
 */
function urlTurnedBad(measurements: readonly SiteMeasurement[], url: string | undefined, rolloutAt: number): SiteMeasurement | undefined {
  if (url === undefined) {
    return undefined;
  }
  const own = measurements
    .filter((measurement) => normalUrl(measurement.url) === normalUrl(url))
    .toSorted((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const before = own.findLast((measurement) => Date.parse(measurement.timestamp) <= rolloutAt);
  const after = own.findLast((measurement) => Date.parse(measurement.timestamp) > rolloutAt);
  return before?.ok === true && after !== undefined && !after.ok ? after : undefined;
}

function fleetText(objects: readonly RawFleetObject[], target: DeployTarget): string {
  const here = objects.filter(
    (object) => object.targetNamespace === target.namespace || object.name.includes(target.namespace) || object.name.includes(target.deployment),
  );
  const unwell = here.filter((object) => object.ready === false || (object.state !== undefined && object.state !== "Ready"));
  const shown = (unwell.length > 0 ? unwell : here).slice(0, 2);
  if (shown.length === 0) {
    return "";
  }
  const parts = shown.map((object) => {
    const state = object.state ?? (object.ready === true ? "Ready" : "not ready");
    return `${object.kind} ${object.name} is ${state}${object.message === undefined ? "" : ` (${oneLine(object.message)})`}`;
  });
  return ` Fleet: ${parts.join("; ")}.`;
}

interface Verdict {
  readonly findings: Finding[];
  readonly deploy: TrackedDeploy;
}

/** The rules for the deploy being followed: its roll-out commit is at most 45 minutes old. */
async function followDeploy(
  deploy: TrackedDeploy,
  target: DeployTarget,
  snapshot: Snapshot,
  fleet: (() => Promise<RawFleetObject[]>) | undefined,
  sites: readonly SiteMeasurement[],
  now: Date,
): Promise<Verdict> {
  const rolloutAt = rolloutTime(deploy);
  const tag = deploy.tag ?? "";
  const age = minutesBetween(rolloutAt, now.getTime());
  const subject = deploySubject(target.repo, deploy);
  const label = labelOf(deploy);
  const finding = (kind: DeployFindingKind, detail: string): Finding =>
    makeFinding({ cluster: DEPLOYS_SCOPE, kind, severity: "critical", subject, detail, firstSeen: now });
  const findings: Finding[] = [];
  let next = deploy;

  const { deployment } = snapshot;
  if (deployment === undefined) {
    return { findings, deploy };
  }
  const running = imageTag(containerOf(deployment, target)?.image);
  const progress = rolloutProgress(deployment);
  const rolledOut = running === tag;

  if (rolledOut && progress.complete && deploy.rolledOutAt === undefined) {
    next = { ...next, rolledOutAt: now.toISOString() };
  }

  if (!rolledOut && age >= ROLLOUT_DEADLINE_MINUTES) {
    let view = "";
    try {
      view = fleet === undefined ? "" : fleetText(await fleet(), target);
    } catch {
      // No Fleet view: the finding stands without it.
    }
    findings.push(
      finding(
        "deploy-not-rolled-out",
        `${label}: the roll-out commit ${short(deploy.rolloutSha)} pinned tag ${tag} ${String(age)} min ago, but Deployment ${target.deployment} in namespace ${target.namespace} still runs tag ${running ?? "unknown"}.${view}`,
      ),
    );
  }

  if (rolledOut) {
    const fresh = newPods(snapshot, target, tag);
    const broken = brokenPods(fresh, rolloutAt);
    const bad = urlTurnedBad(sites, target.url, rolloutAt);
    const plural = (count: number): string => (count === 1 ? "" : "s");
    const reasons = [
      broken.crashing > 0 ? `${String(broken.crashing)} new pod${plural(broken.crashing)} in a crash loop` : "",
      broken.oomKilled > 0 ? `${String(broken.oomKilled)} new pod${plural(broken.oomKilled)} killed for memory` : "",
      bad === undefined
        ? ""
        : `${target.url ?? "the site"} turned bad after the deploy (${bad.status === null ? "no answer" : `HTTP ${String(bad.status)}`}) when it was fine before`,
    ].filter((reason) => reason !== "");
    if (reasons.length > 0) {
      findings.push(
        finding("deploy-regressed", `${label}: ${String(age)} min after rolling out tag ${tag}: ${reasons.join("; ")}. The tag before it was ${deploy.previousTag ?? "unknown"}.`),
      );
    }

    const pulling = fresh.filter((pod) => waitingReasons(pod).some((reason) => reason === "ImagePullBackOff" || reason === "ErrImagePull")).length;
    if (age >= ROLLOUT_DEADLINE_MINUTES && (!progress.complete || pulling > 0)) {
      const parts = [
        `updated ${String(progress.updated)} of ${String(progress.wanted)}, available ${String(progress.available)} of ${String(progress.wanted)}`,
        progress.deadline ? "ProgressDeadlineExceeded" : "",
        pulling > 0 ? `${String(pulling)} new pod${plural(pulling)} cannot pull the image` : "",
      ].filter((part) => part !== "");
      findings.push(
        finding("deploy-stuck", `${label}: tag ${tag} was pinned ${String(age)} min ago and the rollout of ${target.deployment} is not finished (${parts.join(", ")}).`),
      );
    }
  }

  if (findings.length > 0) {
    next = { ...next, flagged: true };
  }
  return { findings, deploy: next };
}

/** Closes the books on the deploy whose 45 minutes are over, and marks the older ones superseded. */
function settle(deploys: readonly TrackedDeploy[], now: Date): TrackedDeploy[] {
  const current = deploys.filter((deploy) => deploy.outcome === "following").toSorted((a, b) => rolloutTime(a) - rolloutTime(b)).at(-1);
  return deploys.map((deploy): TrackedDeploy => {
    if (deploy.outcome !== "following") {
      return deploy;
    }
    if (deploy !== current) {
      return { ...deploy, outcome: "superseded" };
    }
    if (minutesBetween(rolloutTime(deploy), now.getTime()) <= FOLLOW_MINUTES) {
      return deploy;
    }
    if (deploy.flagged === true) {
      return { ...deploy, outcome: "flagged" };
    }
    return { ...deploy, outcome: deploy.rolledOutAt === undefined ? "unwatched" : "clean" };
  });
}

// --- the check ---

/** The workflow's runs on main, newest first. */
function runsOf(runs: readonly WorkflowRun[], target: DeployTarget): WorkflowRun[] {
  return runs.filter((run) => run.workflow === target.workflow).toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id);
}

/**
 * One tick's look at one deploy target. `previous` is what the last tick kept; `state` in the
 * result is what to keep. The check keeps nothing itself: whoever calls it saves the state, and the
 * Verifier's second look, which does not, sees the same findings from the same `previous`.
 */
export async function checkDeployTarget(target: DeployTarget, previous: DeployState, deps: DeployCheckDeps, now: Date): Promise<DeployCheckResult> {
  const { reader } = deps;
  const base: DeployState = { ...previous, repo: target.repo, workflow: target.workflow };
  if (reader === undefined) {
    return { findings: [], notes: ["deploys: no GitHub token, the deploys are not checked"], complete: false, state: base };
  }
  const findings: Finding[] = [];
  const notes: string[] = [];
  let runs: WorkflowRun[];
  try {
    runs = runsOf(await reader.listRuns(BRANCH), target);
  } catch (error) {
    return { findings, notes: [`deploys: could not read the runs: ${reasonOf(error)}`], complete: false, state: base };
  }

  // A build that failed.
  const latest = runs.find((run) => run.conclusion === "success" || FAILED_CONCLUSIONS.has(run.conclusion ?? ""));
  if (latest !== undefined && FAILED_CONCLUSIONS.has(latest.conclusion ?? "")) {
    let pull: { number: number | undefined; title: string | undefined } = { number: undefined, title: undefined };
    try {
      const commit = latest.headSha === undefined ? undefined : await reader.getCommit(latest.headSha);
      pull = pullOf(commit?.message ?? "", latest.title);
    } catch (error) {
      notes.push(`deploys: could not read the commit of run ${String(latest.id)}: ${reasonOf(error)}`);
    }
    findings.push(
      makeFinding({
        cluster: DEPLOYS_SCOPE,
        kind: "deploy-build-failing",
        severity: "critical",
        subject: `deploy/${target.repo}/build`,
        detail: `The latest run of workflow "${oneLine(target.workflow)}" on ${BRANCH} ended as ${latest.conclusion ?? "failure"} for ${labelOf({ prNumber: pull.number, prTitle: pull.title, runId: latest.id })}: the image was not built or rolled out, so the cluster still runs the previous tag.`,
        firstSeen: now,
      }),
    );
  }

  // The deploys since the last tick.
  const found = await discover(target, previous, runs, reader, now);
  notes.push(...found.notes);
  let complete = found.complete;
  let deploys = settle(pruneDeploys({ deploys: [...previous.deploys, ...found.deploys] }, now).deploys, now);

  // The deploy that is being followed.
  const current = deploys.filter((deploy) => deploy.outcome === "following").toSorted((a, b) => rolloutTime(a) - rolloutTime(b)).at(-1);
  if (current !== undefined) {
    if (deps.cluster === undefined) {
      notes.push("deploys: no cluster reader, the roll-out is not checked");
      complete = false;
    } else {
      try {
        const cluster = deps.cluster();
        const [deployment, pods] = await Promise.all([
          cluster.listDeployments().then((list) => list.find((item) => item.metadata?.namespace === target.namespace && item.metadata.name === target.deployment)),
          cluster.listPods(),
        ]);
        if (deployment === undefined) {
          notes.push(`deploys: deployment ${target.deployment} not found in namespace ${target.namespace}`);
        }
        const fleet = cluster.listFleet === undefined ? undefined : () => cluster.listFleet?.() ?? Promise.resolve([]);
        const verdict = await followDeploy(current, target, { deployment, pods }, fleet, deps.sites, now);
        findings.push(...verdict.findings);
        deploys = deploys.map((deploy) => (deploy === current ? verdict.deploy : deploy));
      } catch (error) {
        notes.push(`deploys: could not read the cluster: ${reasonOf(error)}`);
        complete = false;
      }
    }
  }

  return {
    findings,
    notes,
    complete,
    state: { ...base, ...(found.lastRunId === undefined ? {} : { lastRunId: found.lastRunId }), deploys },
  };
}

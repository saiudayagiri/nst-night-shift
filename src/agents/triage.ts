import { z } from "zod";
import { REPO_SCOPE } from "../checks/repo.ts";
import { diagnose, type ClusterLocator } from "./diagnostician.ts";
import { makeFinding, SEVERITIES, severitySteps, worse, type Finding, type Severity } from "../findings.ts";

/**
 * Triage: what happens to the verified Findings of a tick before the Clerk files them.
 *
 * Two parts. Grouping is plain code: the `pr-unreviewed` Findings of one repo become one digest
 * Finding. The rest is the Shift Lead's model, which reads the Findings as JSON and may do two
 * things only: move a severity by one step, and write one line about a likely cause that links
 * Findings. Its answer is checked here before anything is done with it. An answer that adds or
 * leaves out a Finding, changes a fingerprint or moves a severity by two steps is thrown away
 * whole, and the tick goes on with the Findings as the checks made them.
 */

export const PR_UNREVIEWED = "pr-unreviewed";
export const PR_REVIEW_DIGEST = "pr-review-digest";

/** A digest lists this many pull requests in full and only the numbers of the rest. */
export const MAX_DIGEST_LINES = 10;
/** The model sees at most this many root Findings: a CPU model of 3B parameters needs a short prompt to answer in time. */
export const MAX_TRIAGE_FINDINGS = 12;
export const MAX_CAUSE_CHARS = 200;

const MAX_PROMPT_DETAIL_CHARS = 160;
const PULL_SUBJECT = /^pr\/([\w.-]+\/[\w.-]+)\/(\d+)$/;
const EMAIL = /[\w.+-]{1,256}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,16}/g;

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

// --- grouping, by code ---

interface WaitingPull {
  readonly number: string;
  readonly finding: Finding;
}

function digestFinding(repo: string, pulls: readonly WaitingPull[]): Finding {
  const listed = pulls.slice(0, MAX_DIGEST_LINES);
  const rest = pulls.slice(MAX_DIGEST_LINES);
  const lines = [
    `${plural(pulls.length, "pull request")} of ${repo} ${pulls.length === 1 ? "waits" : "wait"} for a first review:`,
    ...listed.map(({ finding }) => oneLine(finding.detail)),
    ...(rest.length > 0 ? [`and ${String(rest.length)} more: ${rest.map(({ number }) => `#${number}`).join(", ")}`] : []),
  ];
  return makeFinding({
    cluster: REPO_SCOPE,
    kind: PR_REVIEW_DIGEST,
    severity: pulls.map(({ finding }) => finding.severity).reduce<Severity>((acc, severity) => worse(acc, severity), "info"),
    // The repo and nothing else: the fingerprint stays the same while pull requests come and go.
    subject: repo,
    detail: lines.join("\n"),
    firstSeen: pulls.map(({ finding }) => finding.firstSeen).reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a), pulls[0]?.finding.firstSeen ?? ""),
  });
}

/**
 * Replaces the `pr-unreviewed` Findings of each repo by one `pr-review-digest` Finding whose
 * subject is the repo and whose detail lists the pull requests, one per line. One issue then
 * follows the whole queue, where one issue per pull request would open and close all week.
 * The digest stands where the repo's first pull request stood. Every other Finding passes as it is.
 */
export function groupPullReviews(findings: readonly Finding[]): Finding[] {
  const byRepo = new Map<string, WaitingPull[]>();
  for (const finding of findings) {
    const match = finding.kind === PR_UNREVIEWED ? PULL_SUBJECT.exec(finding.subject) : null;
    const [, repo, number] = match ?? [];
    if (repo !== undefined && number !== undefined) {
      byRepo.set(repo, [...(byRepo.get(repo) ?? []), { number, finding }]);
    }
  }

  const grouped: Finding[] = [];
  const done = new Set<string>();
  for (const finding of findings) {
    const repo = finding.kind === PR_UNREVIEWED ? PULL_SUBJECT.exec(finding.subject)?.[1] : undefined;
    const pulls = repo === undefined ? undefined : byRepo.get(repo);
    if (repo === undefined || pulls === undefined) {
      grouped.push(finding);
    } else if (!done.has(repo)) {
      done.add(repo);
      grouped.push(digestFinding(repo, pulls));
    }
  }
  return grouped;
}

// --- what the model is shown ---

/**
 * The Findings the model is asked about: the roots of the Diagnostician's cause chains (linked
 * symptoms add nothing the code has not said), the most serious first, at most MAX_TRIAGE_FINDINGS.
 * The same input gives the same list, so the Verifier and the Clerk step agree on it.
 */
export function triageCandidates(findings: readonly Finding[], clusterOf?: ClusterLocator): Finding[] {
  const roots = new Set(
    diagnose(findings, clusterOf)
      .filter((finding) => finding.rootCause === finding.fingerprint)
      .map((finding) => finding.fingerprint),
  );
  return findings
    .filter((finding) => roots.has(finding.fingerprint))
    .map((finding, index) => ({ finding, index }))
    .toSorted((a, b) => severitySteps(a.finding.severity, b.finding.severity) || a.index - b.index)
    .slice(0, MAX_TRIAGE_FINDINGS)
    .map(({ finding }) => finding);
}

/** The Findings with the triaged versions of the candidates put in their places. */
export function mergeTriaged(findings: readonly Finding[], triaged: readonly Finding[]): Finding[] {
  const byFingerprint = new Map(triaged.map((finding) => [finding.fingerprint, finding]));
  return findings.map((finding) => byFingerprint.get(finding.fingerprint) ?? finding);
}

/** The short id the model sees for the candidate at `index` (0-based): f1, f2, ... Code maps it back to the fingerprint. */
export function triageId(index: number): string {
  return `f${String(index + 1)}`;
}

/**
 * The user message for the Shift Lead's model: the Findings as JSON and nothing else, each with a
 * short id (f1, f2, ... in list order) in place of its fingerprint, which a 3B model copies badly.
 * The instructions are the agent's prompt, `src/prompts/shift-lead.md`.
 */
export function triagePrompt(findings: readonly Finding[]): string {
  return JSON.stringify({
    findings: findings.map(({ cluster, kind, severity, subject, detail }, index) => {
      const line = oneLine(detail);
      return {
        id: triageId(index),
        scope: cluster,
        kind,
        severity,
        subject,
        detail: line.length > MAX_PROMPT_DETAIL_CHARS ? `${line.slice(0, MAX_PROMPT_DETAIL_CHARS)}…` : line,
      };
    }),
  });
}

// --- what the model may answer ---

const answerSchema = z.object({
  findings: z.array(
    z.object({
      /** The short id from the prompt. A fingerprint is accepted too. */
      id: z.string().optional(),
      fingerprint: z.string().optional(),
      severity: z.enum(SEVERITIES),
      likelyCause: z.string().nullish(),
      related: z.array(z.string()).nullish(),
    }).refine((entry) => entry.id !== undefined || entry.fingerprint !== undefined, { path: ["id"] }),
  ),
});

export interface TriageChange {
  readonly fingerprint: string;
  readonly from: Severity;
  readonly to: Severity;
}

export type TriageOutcome =
  | {
      readonly ok: true;
      /** The Findings that went in, in the same order, with the model's severity and likely cause. */
      readonly findings: Finding[];
      readonly severityChanges: TriageChange[];
      /** How many Findings carry a likely cause. */
      readonly causes: number;
      /** How many Findings the answer covered; the others (`findings.length - covered`) came back as they went in. */
      readonly covered: number;
    }
  | {
      readonly ok: false;
      /** Why the answer was thrown away, for the run log. It never quotes the answer. */
      readonly reason: string;
    };

/** Parses the text between the first `open` and the last `close`, or undefined. */
function between(text: string, open: string, close: string): unknown {
  const start = text.indexOf(open);
  const end = text.lastIndexOf(close);
  if (start === -1 || end <= start) {
    return undefined;
  }
  try {
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The JSON in the answer. A small model likes to wrap it in a code fence or a sentence: fences are
 * stripped, and text before the first `{` (or `[`) and after the last `}` (or `]`) is ignored.
 * A bare list is taken as the list of findings.
 */
function jsonIn(answer: string): unknown {
  const text = answer.replaceAll(/```[\w-]*/g, "");
  const object = between(text, "{", "}");
  if (object !== undefined) {
    return object;
  }
  const list = between(text, "[", "]");
  if (Array.isArray(list)) {
    return { findings: list };
  }
  throw new SyntaxError("no JSON");
}

/** The model's line, made fit to print: one line, no e-mail address (docs/PLAN.md, hard limit 4), not too long. */
function causeOf(text: string | null | undefined): string | undefined {
  const line = oneLine(text ?? "").replaceAll(EMAIL, "[e-mail removed]");
  if (line === "") {
    return undefined;
  }
  return line.length > MAX_CAUSE_CHARS ? `${line.slice(0, MAX_CAUSE_CHARS)}…` : line;
}

/**
 * Checks the model's answer against the Findings it was given and applies it.
 *
 * The model names Findings by the ids of `triagePrompt` (f1, f2, ...; a fingerprint also works).
 * It may not invent a Finding or name one twice. It may cover only some of them: those are
 * applied and the rest stay as the checks made them (an answer that covers none is rejected).
 * A severity may differ from the check's by one step. `related` may only name other Findings of
 * this tick. Any other broken rule makes the whole answer invalid.
 *
 * Only `severity`, `likelyCause` and `related` are taken from the answer. Kind, subject, detail
 * and fingerprint stay what the checks wrote. A link is made to hold both ways.
 */
export function applyTriage(answer: string, findings: readonly Finding[]): TriageOutcome {
  let raw: unknown;
  try {
    raw = jsonIn(answer);
  } catch {
    return { ok: false, reason: "the answer is not JSON" };
  }
  const parsed = answerSchema.safeParse(raw);
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join(".") ?? "";
    return { ok: false, reason: `the answer does not have the agreed shape${where === "" ? "" : ` (at ${where})`}` };
  }

  const known = new Map(findings.map((finding) => [finding.fingerprint, finding]));
  const byName = new Map<string, string>(findings.map((finding, index) => [triageId(index), finding.fingerprint]));
  for (const finding of findings) {
    byName.set(finding.fingerprint, finding.fingerprint);
  }
  /** The fingerprint a name from the answer stands for. */
  const resolve = (name: string | undefined): string | undefined => (name === undefined ? undefined : byName.get(name.trim()));

  const answers = new Map<string, (typeof parsed.data.findings)[number]>();
  for (const entry of parsed.data.findings) {
    const fingerprint = resolve(entry.id) ?? resolve(entry.fingerprint);
    if (fingerprint === undefined) {
      return { ok: false, reason: "the answer adds a finding, or changes a fingerprint" };
    }
    if (answers.has(fingerprint)) {
      return { ok: false, reason: "the answer lists a finding twice" };
    }
    answers.set(fingerprint, entry);
  }
  if (answers.size === 0 && known.size > 0) {
    return { ok: false, reason: `the answer leaves out ${plural(known.size, "finding")}` };
  }

  const links = new Map<string, Set<string>>(findings.map((finding) => [finding.fingerprint, new Set<string>()]));
  for (const [fingerprint, entry] of answers) {
    const before = known.get(fingerprint);
    if (before !== undefined && Math.abs(severitySteps(before.severity, entry.severity)) > 1) {
      return { ok: false, reason: `the answer moves a severity by two steps (${before.severity} to ${entry.severity})` };
    }
    for (const name of entry.related ?? []) {
      const other = resolve(name);
      if (other === undefined) {
        return { ok: false, reason: "the answer links to a finding that is not there" };
      }
      if (other !== fingerprint) {
        links.get(fingerprint)?.add(other);
        links.get(other)?.add(fingerprint);
      }
    }
  }

  const severityChanges: TriageChange[] = [];
  const triaged = findings.map((finding): Finding => {
    const entry = answers.get(finding.fingerprint);
    const severity = entry?.severity ?? finding.severity;
    if (severity !== finding.severity) {
      severityChanges.push({ fingerprint: finding.fingerprint, from: finding.severity, to: severity });
    }
    const likelyCause = causeOf(entry?.likelyCause);
    const related = [...(links.get(finding.fingerprint) ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const { fingerprint, cluster, kind, subject, detail, firstSeen, node, affects } = finding;
    return {
      fingerprint,
      cluster,
      kind,
      severity,
      subject,
      detail,
      firstSeen,
      // Facts for the Diagnostician (which pod runs where, which workloads cannot mount): not the model's to change.
      ...(node === undefined ? {} : { node }),
      ...(affects === undefined ? {} : { affects }),
      ...(likelyCause === undefined ? {} : { likelyCause }),
      ...(related.length === 0 ? {} : { related }),
    };
  });
  return {
    ok: true,
    findings: triaged,
    severityChanges,
    causes: triaged.filter((finding) => finding.likelyCause !== undefined).length,
    covered: answers.size,
  };
}

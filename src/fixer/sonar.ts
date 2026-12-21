import { z } from "zod";
import type { FixerTarget } from "./config.ts";

/** Reading SonarCloud: the open issues of a public project (a token is optional) and the text of a rule. */

export const SONAR_API = "https://sonarcloud.io";

/** The part of `fetch` the Fixer uses. Tests pass a fake. */
export type SonarFetch = (
  url: string,
  init: { readonly headers: Readonly<Record<string, string>>; readonly signal?: AbortSignal },
) => Promise<{ readonly ok: boolean; readonly status: number; json(): Promise<unknown> }>;

const issueSchema = z.object({
  key: z.string().min(1),
  rule: z.string().min(1),
  severity: z.string().default("MAJOR"),
  component: z.string(),
  line: z.int().optional(),
  message: z.string().default(""),
  type: z.string().default("CODE_SMELL"),
  effort: z.string().optional(),
});

export type SonarIssue = z.infer<typeof issueSchema>;

const issuesSchema = z.object({ issues: z.array(issueSchema), paging: z.object({ total: z.int() }).optional() });
const ruleSchema = z.object({
  rule: z.object({
    name: z.string().default(""),
    htmlDesc: z.string().optional(),
    descriptionSections: z.array(z.object({ content: z.string() })).optional(),
  }),
});

export class SonarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SonarError";
  }
}

function headersOf(token: string | undefined): Record<string, string> {
  return token === undefined || token === "" ? { accept: "application/json" } : { accept: "application/json", authorization: `Bearer ${token}` };
}

async function getJson(fetchFn: SonarFetch, url: string, token: string | undefined): Promise<unknown> {
  let response;
  try {
    response = await fetchFn(url, { headers: headersOf(token), signal: AbortSignal.timeout(30_000) });
  } catch (cause) {
    throw new SonarError(`sonar request failed: ${cause instanceof Error ? cause.name : "error"}`);
  }
  if (!response.ok) {
    throw new SonarError(`sonar answered HTTP ${String(response.status)}`);
  }
  return response.json();
}

/** The open BUG and CODE_SMELL issues on the base branch. */
export async function fetchSonarIssues(fetchFn: SonarFetch, target: FixerTarget, token: string | undefined): Promise<SonarIssue[]> {
  const query = new URLSearchParams({
    componentKeys: target.sonarProject,
    branch: target.baseBranch,
    resolved: "false",
    types: "BUG,CODE_SMELL",
    ps: "100",
  });
  const data = await getJson(fetchFn, `${SONAR_API}/api/issues/search?${query.toString()}`, token);
  const parsed = issuesSchema.safeParse(data);
  if (!parsed.success) {
    throw new SonarError("sonar answered with an unexpected issue list");
  }
  return parsed.data.issues;
}

export interface GateCondition {
  readonly metric: string;
  readonly status: string;
  readonly actual: string | undefined;
  readonly comparator: string | undefined;
  readonly threshold: string | undefined;
}

export interface GateStatus {
  /** `OK`, `WARN`, `ERROR` or `NONE` (SonarCloud has no analysis of the pull request yet). */
  readonly status: string;
  readonly conditions: GateCondition[];
}

const gateSchema = z.object({
  projectStatus: z.object({
    status: z.string(),
    conditions: z
      .array(
        z.object({
          status: z.string(),
          metricKey: z.string(),
          comparator: z.string().optional(),
          errorThreshold: z.string().optional(),
          actualValue: z.string().optional(),
        }),
      )
      .default([]),
  }),
});

/** The quality gate of one pull request of a public project (a token is optional). */
export async function fetchGateStatus(fetchFn: SonarFetch, project: string, pullRequest: number, token: string | undefined): Promise<GateStatus> {
  const query = new URLSearchParams({ projectKey: project, pullRequest: String(pullRequest) });
  const parsed = gateSchema.safeParse(await getJson(fetchFn, `${SONAR_API}/api/qualitygates/project_status?${query.toString()}`, token));
  if (!parsed.success) {
    throw new SonarError("sonar answered with an unexpected gate status");
  }
  return {
    status: parsed.data.projectStatus.status,
    conditions: parsed.data.projectStatus.conditions.map((condition) => ({
      metric: condition.metricKey,
      status: condition.status,
      actual: condition.actualValue,
      comparator: condition.comparator,
      threshold: condition.errorThreshold,
    })),
  };
}

/** One failed condition as a short text: `new_coverage is 40 (the limit is LT 80)`. */
export function conditionText(condition: GateCondition): string {
  const limit = condition.threshold === undefined ? "" : ` (limit ${[condition.comparator, condition.threshold].filter((part) => part !== undefined).join(" ")})`;
  return `${condition.metric}${condition.actual === undefined ? "" : ` is ${condition.actual}`}${limit}`;
}

/** The open issues SonarCloud found in the new code of one pull request. */
export async function fetchPullRequestIssues(fetchFn: SonarFetch, project: string, pullRequest: number, token: string | undefined): Promise<SonarIssue[]> {
  const query = new URLSearchParams({ componentKeys: project, pullRequest: String(pullRequest), resolved: "false", ps: "100" });
  const parsed = issuesSchema.safeParse(await getJson(fetchFn, `${SONAR_API}/api/issues/search?${query.toString()}`, token));
  if (!parsed.success) {
    throw new SonarError("sonar answered with an unexpected issue list");
  }
  return parsed.data.issues;
}

/** `html` without the `<script>` and `<style>` elements (each becomes a space). Linear: it stops at the first opening tag that has no closing one. */
function removeBlocks(html: string): string {
  const open = /<(?:script|style)/gi;
  const close = /<\/(?:script|style)>/gi;
  let result = "";
  let from = 0;
  for (;;) {
    open.lastIndex = from;
    const start = open.exec(html);
    if (start === null) {
      break;
    }
    close.lastIndex = start.index + start[0].length;
    const end = close.exec(html);
    if (end === null) {
      break;
    }
    result += `${html.slice(from, start.index)} `;
    from = end.index + end[0].length;
  }
  return result + html.slice(from);
}

/** `html` without its tags (`<` up to the next `>`); a `<` with no `>` after it stays. Linear. */
function removeTags(html: string): string {
  let result = "";
  let from = 0;
  for (;;) {
    const start = html.indexOf("<", from);
    const end = start === -1 ? -1 : html.indexOf(">", start + 1);
    if (end === -1) {
      return result + html.slice(from);
    }
    result += html.slice(from, start);
    from = end + 1;
  }
}

/** Every stretch of white space that holds two or more line breaks becomes one blank line (the spaces outside the first and last break stay). */
function collapseBlankLines(text: string): string {
  return text.replaceAll(/\s+/g, (run) => {
    const first = run.indexOf("\n");
    const last = run.lastIndexOf("\n");
    return first === last ? run : `${run.slice(0, first)}\n\n${run.slice(last + 1)}`;
  });
}

/** A rule's HTML description as plain text. */
export function stripHtml(html: string): string {
  const text = removeTags(removeBlocks(html).replaceAll(/<\/(?:p|li|h\d|pre|div)>/gi, "\n"))
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
  return collapseBlankLines(text).trim();
}

export interface RuleText {
  readonly name: string;
  readonly description: string;
}

/** A rule's name and description as plain text, cut at `maxChars`. Empty text when SonarCloud cannot say. */
export async function fetchRuleText(fetchFn: SonarFetch, rule: string, token: string | undefined, maxChars = 1500, organization?: string): Promise<RuleText> {
  try {
    // SonarCloud's rules/show answers nothing without the organization.
    const query = new URLSearchParams({ key: rule, ...(organization === undefined || organization === "" ? {} : { organization }) });
    const data = await getJson(fetchFn, `${SONAR_API}/api/rules/show?${query.toString()}`, token);
    const parsed = ruleSchema.parse(data).rule;
    const html = parsed.htmlDesc ?? (parsed.descriptionSections ?? []).map((section) => section.content).join("\n");
    const text = stripHtml(html);
    return { name: parsed.name, description: text.length > maxChars ? `${text.slice(0, maxChars)}…` : text };
  } catch {
    return { name: "", description: "" };
  }
}

/** Sonar's effort text (`10min`, `1h30min`, `2d`) in minutes. A day is 8 hours. Undefined when there is none. */
export function effortMinutes(effort: string | undefined): number | undefined {
  if (effort === undefined) {
    return undefined;
  }
  const match = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)min)?$/.exec(effort.trim());
  if (match === null || effort.trim() === "") {
    return undefined;
  }
  return Number(match[1] ?? 0) * 480 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

const SEVERITY_ORDER = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];

function severityRank(severity: string): number {
  const index = SEVERITY_ORDER.indexOf(severity);
  return index === -1 ? SEVERITY_ORDER.length : index;
}

/** The repository path of an issue's component (`project:src/a.ts` is `src/a.ts`). */
export function fileOfComponent(component: string): string {
  const colon = component.indexOf(":");
  return colon === -1 ? component : component.slice(colon + 1);
}

const TEST_FILE = /(?:(?:^|\/)(?:tests?|__tests__|__mocks__|e2e|cypress)\/)|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/i;

export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path);
}

export function inAllowedPaths(path: string, allowed: readonly string[]): boolean {
  if (path.split("/").includes("..") || path.startsWith("/")) {
    return false;
  }
  return allowed.some((prefix) => (prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix || path.startsWith(`${prefix}/`)));
}

function denied(rule: string, denylist: readonly string[]): boolean {
  return denylist.some((entry) => entry === rule || rule.endsWith(`:${entry}`));
}

export interface Candidate {
  readonly issue: SonarIssue;
  readonly file: string;
  readonly effort: number;
}

/**
 * The issues the Fixer may work on: in an allowed path, not a test file, within the effort limit,
 * a rule that is not denied, and a type that is a bug or a code smell. At most one per file, most
 * severe first and then the lowest effort (then key, so the order is the same on a rerun).
 * `handled` says whether an issue key was already worked on or has an open PR.
 */
export function selectCandidates(issues: readonly SonarIssue[], target: FixerTarget, handled: (key: string) => boolean): Candidate[] {
  const kept = issues
    .filter((issue) => issue.type === "BUG" || issue.type === "CODE_SMELL")
    .filter((issue) => !denied(issue.rule, target.ruleDenylist))
    .flatMap((issue): Candidate[] => {
      const file = fileOfComponent(issue.component);
      const effort = effortMinutes(issue.effort) ?? 0;
      const fine = inAllowedPaths(file, target.allowedPaths) && !isTestFile(file) && effort <= target.maxEffortMinutes && !handled(issue.key);
      return fine ? [{ issue, file, effort }] : [];
    })
    .sort(
      (a, b) =>
        severityRank(a.issue.severity) - severityRank(b.issue.severity) ||
        a.effort - b.effort ||
        a.issue.key.localeCompare(b.issue.key),
    );
  const files = new Set<string>();
  return kept.filter((candidate) => {
    if (files.has(candidate.file)) {
      return false;
    }
    files.add(candidate.file);
    return true;
  });
}

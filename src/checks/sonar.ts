import { makeFinding, type Finding } from "../findings.ts";
import type { TrackerFetch } from "./tracker.ts";

/**
 * The SonarQube Watcher. For each configured SonarCloud project it reads the quality gate of the
 * branch, the open bugs and vulnerabilities and four measures, and turns them into Findings.
 * Plain code, no model.
 *
 * It only ever sends GET to sonarcloud.io, to three paths (`SONAR_ROUTES`), and `get` is the one
 * place a request leaves from. Public projects need no token; `SONAR_TOKEN`, when set, goes out as
 * basic auth (the token is the user name, the password empty). Only counts, rule keys and file
 * paths reach a Finding: never an issue's message.
 */

export type SonarFindingKind = "sonar-gate-failed" | "sonar-new-bugs" | "sonar-unreachable";

/** Sonar findings are about no cluster: this is what they carry in `Finding.cluster`. */
export const SONAR_SCOPE = "sonar";
export const SONAR_ORIGIN = "https://sonarcloud.io";
/** The whole surface. */
export const SONAR_ROUTES = {
  gate: "/api/qualitygates/project_status",
  issues: "/api/issues/search",
  measures: "/api/measures/component",
} as const;

const MAX_LISTED = 5;
const TIMEOUT_MS = 20_000;
const METRICS = "bugs,vulnerabilities,security_hotspots,coverage";

export interface SonarProjectConfig {
  readonly key: string;
  readonly branch: string;
  readonly repo: string;
}

/** What the report shows for one project: the last read that worked. */
export interface SonarProjectStatus {
  readonly key: string;
  readonly repo: string;
  readonly branch: string;
  /** False while SonarCloud has no analysis of the branch. The numbers are then null. */
  readonly analysed: boolean;
  /** `OK`, `ERROR`, `WARN` or null when not analysed. */
  readonly gate: string | null;
  readonly bugs: number | null;
  readonly vulnerabilities: number | null;
  readonly hotspots: number | null;
  readonly coverage: number | null;
  /** ISO time of the tick that read it. */
  readonly readAt: string;
}

export interface SonarCheckContext {
  readonly now: Date;
  /** `SONAR_TOKEN`. Unset: no Authorization header. */
  readonly token?: string | undefined;
}

export interface SonarCheckOptions {
  readonly fetch?: TrackerFetch;
  readonly timeoutMs?: number;
}

export interface SonarCheckResult {
  readonly findings: Finding[];
  /** One per project that could be read, in config order. */
  readonly projects: SonarProjectStatus[];
  readonly notes: string[];
  /** False when a project could not be read, so a missing finding may only be unread. */
  readonly complete: boolean;
}

/** `sonar/<project key>`. */
export function sonarSubject(key: string): string {
  return `sonar/${key}`;
}

/** The project's page on SonarCloud. */
export function sonarLink(project: Pick<SonarProjectConfig, "key" | "branch">): string {
  return `${SONAR_ORIGIN}/dashboard?id=${encodeURIComponent(project.key)}&branch=${encodeURIComponent(project.branch)}`;
}

// --- one request ---

type Reply = { readonly answered: true; readonly status: number; readonly data: unknown } | { readonly answered: false; readonly reason: string };

function errorCode(error: unknown): string {
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code !== "") {
      return code;
    }
    current = current.cause;
  }
  return error instanceof Error ? error.name : "error";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The one place a request leaves from. The method is a literal and the path comes from `SONAR_ROUTES`. It never rejects. */
async function get(
  doFetch: TrackerFetch,
  route: keyof typeof SONAR_ROUTES,
  query: Readonly<Record<string, string>>,
  token: string | undefined,
  timeoutMs: number,
): Promise<Reply> {
  const url = new URL(SONAR_ROUTES[route], SONAR_ORIGIN);
  url.search = new URLSearchParams(query).toString();
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "nst-night-shift (sonar watcher)" };
  if (token !== undefined && token !== "") {
    headers.authorization = `Basic ${Buffer.from(`${token}:`).toString("base64")}`;
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("timeout"));
      controller.abort();
    }, timeoutMs);
  });
  const answer = async (): Promise<Reply> => {
    const response = await doFetch(url.href, { method: "GET", headers, redirect: "follow", signal: controller.signal });
    const data = await response.json().catch(() => undefined);
    return { answered: true, status: response.status, data };
  };
  try {
    return await Promise.race([answer(), timeout]);
  } catch (error) {
    return { answered: false, reason: controller.signal.aborted ? `timeout after ${String(timeoutMs / 1000)} s` : errorCode(error) };
  } finally {
    clearTimeout(timer);
  }
}

// --- reading the answers ---

interface GateCondition {
  readonly metric: string;
  readonly actual: string;
  readonly threshold: string;
  readonly comparator: string;
}

interface Gate {
  readonly status: string;
  readonly failed: GateCondition[];
}

function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "?";
}

function gateOf(data: unknown): Gate | undefined {
  const status = isRecord(data) && isRecord(data.projectStatus) ? data.projectStatus : undefined;
  if (status === undefined || typeof status.status !== "string") {
    return undefined;
  }
  const conditions = Array.isArray(status.conditions) ? status.conditions : [];
  const failed = conditions.flatMap((entry): GateCondition[] =>
    isRecord(entry) && entry.status === "ERROR"
      ? [{ metric: text(entry.metricKey), actual: text(entry.actualValue), threshold: text(entry.errorThreshold), comparator: text(entry.comparator) }]
      : [],
  );
  return { status: status.status, failed };
}

/** `new_coverage is 45.2, needs at least 80`: actual against threshold. GT means an error above the threshold, LT below. */
function conditionText(condition: GateCondition): string {
  const need = condition.comparator === "LT" ? "needs at least" : condition.comparator === "GT" ? "allows at most" : "limit";
  return `${condition.metric} is ${condition.actual}, ${need} ${condition.threshold}`;
}

interface IssueList {
  readonly total: number;
  readonly top: string[];
}

/** `typescript:S1234 src/a.ts:12`. The component is `<project key>:<path>`. */
function issuesOf(data: unknown, key: string): IssueList | undefined {
  if (!isRecord(data)) {
    return undefined;
  }
  const total = typeof data.total === "number" ? data.total : isRecord(data.paging) && typeof data.paging.total === "number" ? data.paging.total : undefined;
  if (total === undefined) {
    return undefined;
  }
  const issues = Array.isArray(data.issues) ? data.issues : [];
  const top = issues.slice(0, MAX_LISTED).flatMap((issue): string[] => {
    if (!isRecord(issue)) {
      return [];
    }
    const component = typeof issue.component === "string" ? issue.component.replace(`${key}:`, "") : "?";
    const line = typeof issue.line === "number" ? `:${String(issue.line)}` : "";
    return [`${text(issue.rule)} ${component}${line}`];
  });
  return { total, top };
}

function measuresOf(data: unknown): Map<string, number> | undefined {
  const component = isRecord(data) && isRecord(data.component) ? data.component : undefined;
  if (component === undefined) {
    return undefined;
  }
  const out = new Map<string, number>();
  for (const measure of Array.isArray(component.measures) ? component.measures : []) {
    if (isRecord(measure) && typeof measure.metric === "string" && typeof measure.value === "string" && !Number.isNaN(Number(measure.value))) {
      out.set(measure.metric, Number(measure.value));
    }
  }
  return out;
}

// --- the check ---

interface ProjectResult {
  readonly findings: Finding[];
  readonly status?: SonarProjectStatus;
  readonly note?: string;
  readonly complete: boolean;
}

async function checkProject(project: SonarProjectConfig, context: SonarCheckContext, doFetch: TrackerFetch, timeoutMs: number): Promise<ProjectResult> {
  const subject = sonarSubject(project.key);
  const make = (kind: SonarFindingKind, severity: "info" | "warning" | "critical", detail: string): Finding =>
    makeFinding({ cluster: SONAR_SCOPE, kind, severity, subject, detail, firstSeen: context.now });
  const [gate, issues, measures] = await Promise.all([
    get(doFetch, "gate", { projectKey: project.key, branch: project.branch }, context.token, timeoutMs),
    get(
      doFetch,
      "issues",
      { componentKeys: project.key, branch: project.branch, resolved: "false", types: "BUG,VULNERABILITY", ps: "50" },
      context.token,
      timeoutMs,
    ),
    get(doFetch, "measures", { component: project.key, branch: project.branch, metricKeys: METRICS }, context.token, timeoutMs),
  ]);

  const unreachable = (reason: string): ProjectResult => ({
    findings: [make("sonar-unreachable", "info", `SonarCloud could not be read for ${project.key}: ${reason}`)],
    note: `sonar: ${project.key}: ${reason}`,
    complete: false,
  });
  for (const reply of [gate, issues, measures]) {
    if (!reply.answered) {
      return unreachable(`no answer: ${reply.reason}`);
    }
  }
  if (!gate.answered || !issues.answered || !measures.answered) {
    return unreachable("no answer");
  }
  const none = (): ProjectResult => ({
    findings: [],
    status: { key: project.key, repo: project.repo, branch: project.branch, analysed: false, gate: null, bugs: null, vulnerabilities: null, hotspots: null, coverage: null, readAt: context.now.toISOString() },
    note: `sonar: ${project.key}: not analysed yet`,
    complete: true,
  });
  // A project or branch SonarCloud does not know yet answers 404 (or gate NONE): nothing to judge.
  if (gate.status === 404) {
    return none();
  }
  const gateRead = gate.status === 200 ? gateOf(gate.data) : undefined;
  if (gateRead === undefined) {
    return unreachable(`HTTP ${String(gate.status)}`);
  }
  if (gateRead.status === "NONE") {
    return none();
  }
  const issueRead = issues.status === 200 ? issuesOf(issues.data, project.key) : undefined;
  if (issueRead === undefined) {
    return unreachable(`HTTP ${String(issues.status)}`);
  }
  // The measures are only for the report: a failed read leaves them out and does not hide the rest.
  const measured = measures.status === 200 ? (measuresOf(measures.data) ?? new Map<string, number>()) : new Map<string, number>();

  const findings: Finding[] = [];
  if (gateRead.status === "ERROR") {
    const conditions = gateRead.failed.length === 0 ? "no failed condition listed" : gateRead.failed.map(conditionText).join("; ");
    findings.push(make("sonar-gate-failed", "critical", `quality gate failed on ${project.branch}: ${conditions}. ${sonarLink(project)}`));
  }
  if (issueRead.total > 0) {
    const noun = issueRead.total === 1 ? "bug or vulnerability" : "bugs and vulnerabilities";
    findings.push(make("sonar-new-bugs", "warning", `${String(issueRead.total)} open ${noun} on ${project.branch}. Top ${String(issueRead.top.length)}: ${issueRead.top.join("; ")}`));
  }
  return {
    findings,
    complete: true,
    status: {
      key: project.key,
      repo: project.repo,
      branch: project.branch,
      analysed: true,
      gate: gateRead.status,
      bugs: measured.get("bugs") ?? issueRead.total,
      vulnerabilities: measured.get("vulnerabilities") ?? null,
      hotspots: measured.get("security_hotspots") ?? null,
      coverage: measured.get("coverage") ?? null,
      readAt: context.now.toISOString(),
    },
  };
}

export async function checkSonar(projects: readonly SonarProjectConfig[], context: SonarCheckContext, options: SonarCheckOptions = {}): Promise<SonarCheckResult> {
  const doFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const results = await Promise.all(projects.map((project) => checkProject(project, context, doFetch, timeoutMs)));
  return {
    findings: results.flatMap((result) => result.findings),
    projects: results.flatMap((result) => (result.status === undefined ? [] : [result.status])),
    notes: results.flatMap((result) => (result.note === undefined ? [] : [result.note])),
    complete: results.every((result) => result.complete),
  };
}

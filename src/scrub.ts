import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeFinding, type Finding } from "./findings.ts";
import type { CommentRef, GitHubIssues, Issue, IssueComment, IssuePatch, NewIssue } from "./tools/github.ts";

/**
 * PRIVACY, last line: personal namespaces (a student's name is in them) and the workloads inside
 * them must never reach GitHub. The checks keep them out of the findings (`user-runs.ts`); this
 * module is the guard behind that. Every public text (issue title, body, comment, morning report)
 * passes `scrubPublic` right before it is sent: `scrubbedIssues` wraps the GitHub client so that no
 * write can skip it.
 */

/** `s-*` are the student namespaces of the dashboard, `proj-*` the projects they start by hand. */
export const DEFAULT_PERSONAL_NAMESPACE_PATTERNS: readonly string[] = ["s-*", "proj-*"];
export const PERSONAL_PLACEHOLDER = "(personal workload)";
/** Shared namespaces in which every workload is personal (config `personalWorkloadNamespaces`). */
export const DEFAULT_PERSONAL_WORKLOAD_NAMESPACES: readonly string[] = ["ai-platform", "apps"];
/** Most personal names kept between ticks. */
export const MAX_REMEMBERED_NAMES = 500;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The glob as a regular expression body: `*` is one or more namespace characters. */
function globBody(glob: string): string {
  return glob.split("*").map(escapeRegExp).join("[a-z0-9-]+");
}

export function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${globBody(glob.toLowerCase())}$`, "i");
}

/** What counts as personal: namespaces that match a glob, and the namespaces listed by name. */
export interface PersonalScope {
  readonly patterns: readonly string[];
  /** Exact names (config `userNamespaces`). */
  readonly namespaces?: readonly string[] | undefined;
  /**
   * Shared namespaces (config `personalWorkloadNamespaces`): the namespace is public, every workload
   * in it is personal. Public text keeps `<kind>/<ns>/` and loses the name.
   */
  readonly workloadNamespaces?: readonly string[] | undefined;
}

export function isPersonalNamespace(namespace: string | undefined, scope: PersonalScope): boolean {
  if (namespace === undefined || namespace === "") {
    return false;
  }
  return (scope.namespaces ?? []).includes(namespace) || (scope.workloadNamespaces ?? []).includes(namespace) || scope.patterns.some((pattern) => globToRegExp(pattern).test(namespace));
}

/** What `scrubPublic` removes: the scope, and the namespaces and workload names a tick has been seen to use. */
export interface ScrubContext extends PersonalScope {
  /** Personal namespaces seen in the tick's findings. */
  readonly found?: readonly string[];
  /** Workload and pod names that live in a personal namespace. */
  readonly names?: readonly string[];
}

const unique = <T>(items: readonly T[]): T[] => [...new Set(items)];

/** Where a finding's subject names a namespace: `<kind>/<namespace>/<name>…`. */
function subjectParts(subject: string): string[] {
  return subject.split("/");
}

/** The personal namespaces and the names inside them that the findings mention. */
export function scrubContextOf(findings: readonly Pick<Finding, "subject">[], scope: PersonalScope): ScrubContext {
  const found: string[] = [];
  const names: string[] = [];
  for (const finding of findings) {
    const parts = subjectParts(finding.subject);
    const index = parts.findIndex((part, at) => at > 0 && isPersonalNamespace(part, scope));
    if (index > 0) {
      if (!(scope.workloadNamespaces ?? []).includes(parts[index] ?? "")) {
        found.push(parts[index] ?? "");
      }
      names.push(...parts.slice(index + 1).filter((part) => part !== ""));
    }
  }
  return { ...scope, found: unique(found), names: unique(names) };
}

/** Replaces the personal namespaces, and the workloads and pods in them, with `(personal workload)`. */
export function scrubPublic(text: string, ctx: ScrubContext): string {
  const replace = (input: string, regex: RegExp): string => input.replace(regex, PERSONAL_PLACEHOLDER);
  let out = text;
  // Shared namespaces: `<kind>/<ns>/<name>` and `<ns>/<name>` keep the namespace and lose the name.
  for (const namespace of unique([...(ctx.workloadNamespaces ?? [])])) {
    out = out.replace(
      new RegExp(`(?<![a-z0-9-])((?:[a-z][a-z0-9-]*/)?${escapeRegExp(namespace)}/)[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?`, "gi"),
      `$1${PERSONAL_PLACEHOLDER}`,
    );
  }
  // Names first: a pod is `<workload>-<hash>-<id>`, so the name takes its suffix with it.
  const names = unique([...(ctx.names ?? [])].filter((name) => name.length >= 2)).toSorted((a, b) => b.length - a.length || a.localeCompare(b));
  for (const name of names) {
    out = replace(out, new RegExp(`(?<![a-z0-9])${escapeRegExp(name)}(?:-[a-z0-9]+)*(?![a-z0-9])`, "gi"));
  }
  // A namespace found in the findings goes wherever it stands, also inside a longer name.
  const found = unique([...(ctx.found ?? [])]).toSorted((a, b) => b.length - a.length);
  for (const namespace of found) {
    out = replace(out, new RegExp(escapeRegExp(namespace), "gi"));
  }
  const shared = new Set(ctx.workloadNamespaces ?? []);
  for (const namespace of unique([...(ctx.namespaces ?? [])]).filter((name) => !shared.has(name))) {
    out = replace(out, new RegExp(`(?<![a-z0-9-])${escapeRegExp(namespace)}(?![a-z0-9-])`, "gi"));
  }
  // Any other namespace of the patterns.
  for (const pattern of ctx.patterns) {
    out = replace(out, new RegExp(`(?<![a-z0-9-])${globBody(pattern.toLowerCase())}(?![a-z0-9-])`, "gi"));
  }
  return out;
}

/** A title of an existing GitHub issue, quoted in public text: always passed through `scrubPublic`. */
export function quoteIssueTitle(title: string, ctx: ScrubContext): string {
  return scrubPublic(title, ctx);
}

const namesFile = (dataDir: string): string => join(dataDir, "scrub", "personal-names.json");

/** The personal names remembered from earlier ticks, newest first. Unreadable file: none. */
export function loadPersonalNames(dataDir: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(namesFile(dataDir), "utf8"));
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string").slice(0, MAX_REMEMBERED_NAMES) : [];
  } catch {
    return [];
  }
}

/** Saves `names` in front of the remembered ones (newest first, no repeats, at most 500). Returns the whole list. */
export function rememberPersonalNames(dataDir: string, names: readonly string[]): string[] {
  const all = unique([...names, ...loadPersonalNames(dataDir)]).slice(0, MAX_REMEMBERED_NAMES);
  const file = namesFile(dataDir);
  if (names.length > 0) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, `${JSON.stringify(all)}\n`);
    renameSync(`${file}.tmp`, file);
  }
  return all;
}

/** `ctx` plus the names of earlier ticks; the names of this one are saved. Without `dataDir` nothing is kept. */
export function withRememberedNames(ctx: ScrubContext, dataDir: string | undefined): ScrubContext {
  if (dataDir === undefined) {
    return ctx;
  }
  const all = rememberPersonalNames(dataDir, ctx.names ?? []);
  return { ...ctx, names: unique([...(ctx.names ?? []), ...all]) };
}

/**
 * The findings that are about a personal namespace leave as counts: one finding per cluster and
 * kind of `user-runs/<cluster>`, with the rule names and numbers only.
 */
export function countsOnly(findings: readonly Finding[], scope: PersonalScope): Finding[] {
  const personal = (finding: Finding): boolean => subjectParts(finding.subject).some((part, at) => at > 0 && isPersonalNamespace(part, scope));
  const kept = findings.filter((finding) => !personal(finding));
  const moved = findings.filter(personal);
  if (moved.length === 0) {
    return [...findings];
  }
  const clusters = unique(moved.map((finding) => finding.cluster));
  const result = [...kept];
  for (const cluster of clusters) {
    const mine = moved.filter((finding) => finding.cluster === cluster);
    for (const kind of ["user-run-stopped", "user-run-waiting"] as const) {
      const group = mine.filter((finding) => (finding.severity === "info") === (kind === "user-run-waiting"));
      if (group.length === 0) {
        continue;
      }
      const counts = new Map<string, number>();
      for (const finding of group) {
        counts.set(finding.kind, (counts.get(finding.kind) ?? 0) + 1);
      }
      const text = [...counts].toSorted(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([name, count]) => `${name} ${String(count)}`).join(", ");
      const addition = `${String(group.length)} more in personal namespaces: ${text}`;
      const subject = `user-runs/${cluster}`;
      const index = result.findIndex((finding) => finding.cluster === cluster && finding.kind === kind && finding.subject === subject);
      const existing = result[index];
      if (existing !== undefined) {
        result[index] = { ...existing, detail: `${existing.detail}; ${addition}` };
      } else {
        const firstSeen = group.map((finding) => finding.firstSeen).toSorted((a, b) => a.localeCompare(b))[0] ?? new Date(0).toISOString();
        result.push(makeFinding({ cluster, kind, severity: kind === "user-run-stopped" ? "warning" : "info", subject, detail: addition, firstSeen: new Date(firstSeen) }));
      }
    }
  }
  return result;
}

/** The GitHub client with every text it sends passed through `scrubPublic`. Reads are untouched. */
export function scrubbedIssues(github: GitHubIssues, ctx: ScrubContext): GitHubIssues {
  const clean = (text: string): string => scrubPublic(text, ctx);
  return {
    get repo(): string {
      return github.repo;
    },
    listIssues: (query): Promise<Issue[]> => github.listIssues(query),
    createIssue: (issue: NewIssue): Promise<Issue> => github.createIssue({ ...issue, title: clean(issue.title), body: clean(issue.body) }),
    updateIssue: (number: number, patch: IssuePatch): Promise<Issue> => github.updateIssue(number, patch.body === undefined ? patch : { ...patch, body: clean(patch.body) }),
    createComment: (number: number, body: string): Promise<CommentRef> => github.createComment(number, clean(body)),
    listComments: (number, query): Promise<IssueComment[]> => github.listComments(number, query),
    ensureLabel: (label) => github.ensureLabel({ ...label, description: clean(label.description) }),
    rateLimit: () => github.rateLimit(),
  };
}

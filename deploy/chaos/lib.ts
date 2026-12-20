import { parse, stringify } from "yaml";

/** Pure helpers of the chaos test (Task 12): the config merge and the PASS/FAIL table of `chaos.sh check`. */

export const UP_ANNOTATION = "chaos-up-at";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Objects merge key by key, lists are appended, anything else is replaced by the overlay. */
export function mergeValues(base: unknown, overlay: unknown): unknown {
  if (Array.isArray(base) && Array.isArray(overlay)) {
    return [...(base as unknown[]), ...(overlay as unknown[])];
  }
  if (isObject(base) && isObject(overlay)) {
    const merged: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(overlay)) {
      merged[key] = key in base ? mergeValues(base[key], value) : value;
    }
    return merged;
  }
  return overlay;
}

/**
 * The night-shift-config ConfigMap (as in deploy/config.yaml) with `overlay` merged into the config.yaml it carries,
 * and the time of `up` as an annotation. Returns the ConfigMap as YAML.
 */
export function mergeConfigMap(baseConfigMapYaml: string, overlayYaml: string, upAt: string): { yaml: string; config: unknown } {
  const map = parse(baseConfigMapYaml) as { metadata: Record<string, unknown>; data: Record<string, string> };
  const config = mergeValues(parse(map.data["config.yaml"] ?? ""), parse(overlayYaml));
  const merged = {
    ...map,
    metadata: { ...map.metadata, annotations: { [UP_ANNOTATION]: upAt } },
    data: { ...map.data, "config.yaml": stringify(config) },
  };
  return { yaml: stringify(merged), config };
}

// --- check ---

export interface FindingSeen {
  readonly kind: string;
  readonly subject: string;
}

export interface Expectation {
  readonly problem: string;
  readonly kind: string;
  readonly subject: RegExp;
}

export const EXPECTATIONS: readonly Expectation[] = [
  { problem: "crashloop", kind: "pod-crashloop", subject: /crashloop/ },
  { problem: "oom", kind: "oom-killed", subject: /oom/ },
  { problem: "imagepull", kind: "image-pull", subject: /imagepull/ },
  { problem: "pending", kind: "pod-pending", subject: /pending/ },
  { problem: "degraded", kind: "deployment-degraded", subject: /degraded/ },
  { problem: "cron (suspended)", kind: "refresh-cycle-stopped", subject: /cron/ },
  { problem: "chaos-web /503", kind: "no-backend", subject: /chaos-web/ },
  { problem: "chaos-web /530", kind: "tunnel-down", subject: /chaos-web/ },
  { problem: "chaos-web /slow", kind: "slow-request", subject: /chaos-web/ },
  { problem: "chaos-web /flap", kind: "site-flapping", subject: /chaos-web/ },
  { problem: "student job exit 1", kind: "user-run-stopped", subject: /user-runs/ },
  { problem: "student pod 64 CPU", kind: "user-run-waiting", subject: /user-runs/ },
];

export interface Row {
  readonly name: string;
  readonly pass: boolean;
  readonly note: string;
}

export function evaluateFindings(findings: readonly FindingSeen[], expectations: readonly Expectation[] = EXPECTATIONS): Row[] {
  return expectations.map((expected) => {
    const hit = findings.find((finding) => finding.kind === expected.kind && expected.subject.test(finding.subject));
    return {
      name: `${expected.kind} (${expected.problem})`,
      pass: hit !== undefined,
      note: hit === undefined ? `not seen; subject should match ${String(expected.subject)}` : `seen: ${hit.subject}`,
    };
  });
}

export const STUDENT_NAMESPACE = "s-chaos-test";

export interface PrivacyInput {
  /** Text of every issue and comment of the issues repo. `undefined`: it could not be read. */
  readonly github: string | undefined;
  /** Text of the posted reports. `undefined`: not read. */
  readonly report: string | undefined;
  /** Text of the private user-runs files (or just their names). */
  readonly privateFiles: string | undefined;
}

export function evaluatePrivacy(input: PrivacyInput): Row[] {
  const absent = (name: string, text: string | undefined): Row =>
    text === undefined
      ? { name, pass: false, note: "could not be read" }
      : text.includes(STUDENT_NAMESPACE)
        ? { name, pass: false, note: `LEAK: ${STUDENT_NAMESPACE} appears there` }
        : { name, pass: true, note: "name absent" };
  return [
    absent("PRIVACY: no student name in GitHub issues/comments", input.github),
    absent("PRIVACY: no student name in the report", input.report),
    input.privateFiles === undefined
      ? { name: "PRIVACY: student name kept in private/user-runs-*.jsonl", pass: false, note: "could not be read" }
      : {
          name: "PRIVACY: student name kept in private/user-runs-*.jsonl",
          pass: input.privateFiles.includes(STUDENT_NAMESPACE) || input.privateFiles.includes("user-runs-"),
          note: input.privateFiles.length > 0 ? "found" : "not found",
        },
  ];
}

/** The findings of the `tick.finished` lines at or after `since`. Lines that do not parse are skipped. */
export function findingsSince(lines: readonly string[], since: string): FindingSeen[] {
  const from = Date.parse(since);
  const seen: FindingSeen[] = [];
  for (const line of lines) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(entry) || entry.event !== "tick.finished" || typeof entry.ts !== "string" || Date.parse(entry.ts) < from) {
      continue;
    }
    for (const finding of Array.isArray(entry.findings) ? (entry.findings as unknown[]) : []) {
      if (isObject(finding) && typeof finding.kind === "string" && typeof finding.subject === "string") {
        seen.push({ kind: finding.kind, subject: finding.subject });
      }
    }
  }
  return seen;
}

export function renderTable(rows: readonly Row[]): string {
  const width = Math.max(...rows.map((row) => row.name.length));
  const lines = rows.map((row) => `${row.pass ? "PASS" : "FAIL"}  ${row.name.padEnd(width)}  ${row.note}`);
  const failed = rows.filter((row) => !row.pass).length;
  return [...lines, "", failed === 0 ? "ALL PASS" : `${String(failed)} FAILED`].join("\n");
}

export function allPassed(rows: readonly Row[]): boolean {
  return rows.every((row) => row.pass);
}

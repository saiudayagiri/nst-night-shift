import { createHash } from "node:crypto";
import { z } from "zod";

/** From the least to the most serious. One step is the distance between two neighbours. */
export const SEVERITIES = ["info", "warning", "critical"] as const;

export type Severity = (typeof SEVERITIES)[number];

/** One problem found by a check. Every check (cluster, sites, repo, tracker) emits this shape. */
export interface Finding {
  /**
   * Names the problem across ticks: a hash of (cluster, kind, subject) and nothing else.
   * The Verifier merges on it and the Clerk keys issues on it (`<!-- fp:<fingerprint> -->`).
   */
  readonly fingerprint: string;
  /** The cluster the finding is about. Checks that are not about a cluster name their own scope here. */
  readonly cluster: string;
  /** The rule that fired, for example `node-not-ready`. */
  readonly kind: string;
  readonly severity: Severity;
  /** What the problem is on, for example `deployment/tracker/api`. It must not hold a value that changes while the problem lasts. */
  readonly subject: string;
  /** For a human. This is where the changing values go: counts, ages, messages. */
  readonly detail: string;
  /** ISO time. A check sets it to the time of its tick; whoever keeps state across ticks keeps the earliest. */
  readonly firstSeen: string;
  /**
   * One line from the triage model: its guess at the cause. No check sets it and it is not a fact:
   * the Clerk shows it apart from `detail` and never decides anything by it.
   */
  readonly likelyCause?: string | undefined;
  /** Fingerprints of the other findings of the tick that the triage model put down to the same cause. */
  readonly related?: readonly string[] | undefined;
  /** Set by the Diagnostician (code, not the model): the fingerprint of the root of this finding's cause chain. Its own fingerprint when it is the root. */
  readonly rootCause?: string | undefined;
  /** Set by the Diagnostician: one plain line on why this is happening. */
  readonly why?: string | undefined;
  /** Set by a pod rule: the node the pod (the first one of a group) runs on, from `spec.nodeName`. Only the Diagnostician reads it. */
  readonly node?: string | undefined;
  /** Set by `volume-mount-failed`: the workload subjects of the pods that cannot mount. Only the Diagnostician reads it. */
  readonly affects?: readonly string[] | undefined;
}

export const FINGERPRINT = /^[0-9a-f]{16}$/;

/** A Finding that came back from JSON: a checkpoint, a file, a step's input. */
export const findingSchema = z.object({
  fingerprint: z.string().regex(FINGERPRINT),
  cluster: z.string().min(1),
  kind: z.string().min(1),
  severity: z.enum(SEVERITIES),
  subject: z.string().min(1),
  detail: z.string(),
  firstSeen: z.string(),
  likelyCause: z.string().optional(),
  related: z.array(z.string().regex(FINGERPRINT)).readonly().optional(),
  rootCause: z.string().regex(FINGERPRINT).optional(),
  why: z.string().optional(),
  node: z.string().optional(),
  affects: z.array(z.string()).readonly().optional(),
});

/** How many steps `to` is above `from`: 1 from warning to critical, -2 from critical to info. */
export function severitySteps(from: Severity, to: Severity): number {
  return SEVERITIES.indexOf(to) - SEVERITIES.indexOf(from);
}

/** The more serious of the two. */
export function worse(a: Severity, b: Severity): Severity {
  return severitySteps(a, b) > 0 ? b : a;
}

/**
 * The stable id of a problem: the first 16 hex digits of sha256 over (cluster, kind, subject).
 * Severity, detail and firstSeen are left out on purpose, so a restart count that climbs or a
 * warning that turns critical is still the same problem on the next tick.
 */
export function fingerprintOf(cluster: string, kind: string, subject: string): string {
  // JSON keeps the three parts apart: ("a", "b/c") and ("a/b", "c") must not collide.
  return createHash("sha256")
    .update(JSON.stringify([cluster, kind, subject]))
    .digest("hex")
    .slice(0, 16);
}

export interface FindingParts {
  readonly cluster: string;
  readonly kind: string;
  readonly severity: Severity;
  readonly subject: string;
  readonly detail: string;
  readonly firstSeen: Date | string;
}

/** Builds a Finding and computes its fingerprint, so the two can never disagree. */
export function makeFinding(parts: FindingParts): Finding {
  const { cluster, kind, severity, subject, detail, firstSeen } = parts;
  return {
    fingerprint: fingerprintOf(cluster, kind, subject),
    cluster,
    kind,
    severity,
    subject,
    detail,
    firstSeen: typeof firstSeen === "string" ? firstSeen : firstSeen.toISOString(),
  };
}

/** What older ticks wrote when nothing explained a finding: it only restated the title. Undefined for such a line. */
export function usefulWhy(why: string | undefined): string | undefined {
  if (why === undefined || /\bNo other finding of this tick explains it\.?\s*$/.test(why)) {
    return undefined;
  }
  return why;
}

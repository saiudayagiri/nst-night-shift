import { createHash } from "node:crypto";

export type Severity = "info" | "warning" | "critical";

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

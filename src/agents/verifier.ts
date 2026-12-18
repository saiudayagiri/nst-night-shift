import { severitySteps, type Finding } from "../findings.ts";
import type { RunLog } from "../log.ts";

/**
 * The Verifier. Every candidate Finding is checked a second time before it is filed (docs/PLAN.md,
 * hard limit 6): the check behind it runs once more, and a Finding that the second look does not
 * show is dropped. One slow request or one pod caught in the middle of a restart then opens no issue.
 *
 * Plain code, no model. It is the only place where a Finding of a tick is dropped.
 */

/** What the check of one scope says when it is run again. */
export interface SecondLook {
  readonly findings: readonly Finding[];
  /**
   * False when the second look could not read everything, so a Finding that is missing from it
   * may only be unread. Such a Finding is not filed, and its scope is reported as unchecked so
   * that the Clerk does not take the silence for health.
   */
  readonly complete: boolean;
}

/** Runs the check of one scope (`Finding.cluster`) again, given the candidates it has to confirm. */
export type Recheck = (scope: string, candidates: readonly Finding[]) => Promise<SecondLook>;

export interface DroppedFinding {
  readonly fingerprint: string;
  readonly scope: string;
  readonly kind: string;
  readonly subject: string;
  /** `not-reproduced`: the second look was complete and did not show it. `unconfirmed`: the second look could not tell. */
  readonly reason: "not-reproduced" | "unconfirmed";
}

export interface VerifierResult {
  /** The Findings both looks showed, as the second look saw them, in the order of the candidates. */
  readonly verified: Finding[];
  readonly dropped: DroppedFinding[];
  /** Candidates that shared a fingerprint with another one and were merged into it. */
  readonly merged: number;
  /** Scopes whose second look was not complete. */
  readonly uncheckedScopes: string[];
}

export type VerifierLog = Pick<RunLog, "info" | "warn">;

/** One Finding per fingerprint, the most severe, in the order they first appeared. */
export function mergeByFingerprint(findings: readonly Finding[]): Finding[] {
  const merged = new Map<string, Finding>();
  for (const finding of findings) {
    const known = merged.get(finding.fingerprint);
    if (known === undefined || severitySteps(known.severity, finding.severity) > 0) {
      merged.set(finding.fingerprint, finding);
    }
  }
  return [...merged.values()];
}

/**
 * Checks every candidate once more and keeps the ones that show again. It never rejects: a second
 * look that throws counts as one that could read nothing.
 *
 * Each scope is looked at once, however many candidates it has, and the scopes are looked at
 * together. A Finding that only the second look shows is left out: it has been seen once, and the
 * next tick will make it a candidate.
 */
export async function verifyFindings(candidates: readonly Finding[], recheck: Recheck, log?: VerifierLog): Promise<VerifierResult> {
  const distinct = mergeByFingerprint(candidates);
  const byScope = new Map<string, Finding[]>();
  for (const candidate of distinct) {
    byScope.set(candidate.cluster, [...(byScope.get(candidate.cluster) ?? []), candidate]);
  }

  const looks = new Map<string, SecondLook>(
    await Promise.all(
      [...byScope].map(async ([scope, scoped]): Promise<[string, SecondLook]> => {
        try {
          return [scope, await recheck(scope, scoped)];
        } catch (error) {
          log?.warn("verifier.recheck_failed", { scope, error: error instanceof Error ? error.name : "error" });
          return [scope, { findings: [], complete: false }];
        }
      }),
    ),
  );

  const verified: Finding[] = [];
  const dropped: DroppedFinding[] = [];
  for (const candidate of distinct) {
    const look = looks.get(candidate.cluster);
    const again = look?.findings.find((finding) => finding.fingerprint === candidate.fingerprint);
    if (again !== undefined) {
      verified.push(again);
      continue;
    }
    const reason = look?.complete === true ? "not-reproduced" : "unconfirmed";
    const { fingerprint, cluster: scope, kind, subject } = candidate;
    dropped.push({ fingerprint, scope, kind, subject, reason });
    log?.info("verifier.dropped", { fingerprint, scope, kind, subject, reason });
  }

  return {
    verified,
    dropped,
    merged: candidates.length - distinct.length,
    uncheckedScopes: [...looks].filter(([, look]) => !look.complete).map(([scope]) => scope),
  };
}

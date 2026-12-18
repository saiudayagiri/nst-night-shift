import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mergeByFingerprint, verifyFindings, type Recheck, type SecondLook } from "../../src/agents/verifier.ts";
import { makeFinding, type Finding, type FindingParts } from "../../src/findings.ts";
import { createRunLog } from "../../src/log.ts";
import { readRunLog } from "../workflow/helpers.ts";

const NOW = "2026-12-18T12:00:00.000Z";

function finding(parts: Partial<FindingParts> = {}): Finding {
  return makeFinding({
    cluster: "pune",
    kind: "pod-crashloop",
    severity: "critical",
    subject: "deployment/tracker/api",
    detail: "pod api-7d9f8b6c5-x2k4q: container api: CrashLoopBackOff, 12 restarts",
    firstSeen: NOW,
    ...parts,
  });
}

const crash = finding();
const pending = finding({ kind: "pod-pending", severity: "warning", subject: "deployment/tracker/worker", detail: "Pending for 14 min" });
const slow = finding({ cluster: "sites", kind: "slow", severity: "warning", subject: "site/os.nstsdc.org", detail: "p95 latency 4200 ms" });
const stale = finding({ cluster: "tracker", kind: "tracker-stale", severity: "warning", subject: "tracker/os.nstsdc.org/all", detail: "49 h old" });

/** A second look that answers each scope from a table and remembers what it was asked. */
function recheckFrom(looks: Record<string, SecondLook | Error>): Recheck & { asked: [scope: string, subjects: string[]][] } {
  const asked: [string, string[]][] = [];
  const recheck: Recheck = (scope, candidates) => {
    asked.push([scope, candidates.map((candidate) => candidate.subject)]);
    const look = looks[scope];
    if (look === undefined) {
      return Promise.resolve({ findings: [], complete: true });
    }
    return look instanceof Error ? Promise.reject(look) : Promise.resolve(look);
  };
  return Object.assign(recheck, { asked });
}

describe("verifyFindings", () => {
  it("keeps a finding that shows again and drops one that does not", async () => {
    const recheck = recheckFrom({ pune: { findings: [crash], complete: true } });

    const result = await verifyFindings([crash, pending], recheck);

    expect(result.verified).toEqual([crash]);
    expect(result.dropped).toEqual([
      { fingerprint: pending.fingerprint, scope: "pune", kind: "pod-pending", subject: "deployment/tracker/worker", reason: "not-reproduced" },
    ]);
    expect(result.uncheckedScopes).toEqual([]);
    expect(result.merged).toBe(0);
  });

  it("looks at each scope once, with all of its candidates, and at no scope without one", async () => {
    const recheck = recheckFrom({});

    await verifyFindings([crash, slow, pending], recheck);

    expect(recheck.asked).toEqual([
      ["pune", ["deployment/tracker/api", "deployment/tracker/worker"]],
      ["sites", ["site/os.nstsdc.org"]],
    ]);
  });

  it("asks nobody when there are no candidates", async () => {
    const recheck = recheckFrom({});

    expect(await verifyFindings([], recheck)).toEqual({ verified: [], dropped: [], merged: 0, uncheckedScopes: [] });
    expect(recheck.asked).toEqual([]);
  });

  it("passes on the finding as the second look saw it", async () => {
    const later = { ...crash, detail: "pod api-7d9f8b6c5-x2k4q: container api: CrashLoopBackOff, 13 restarts" };

    const result = await verifyFindings([crash], recheckFrom({ pune: { findings: [later], complete: true } }));

    expect(result.verified).toEqual([later]);
  });

  it("leaves out what only the second look shows: it has been seen once", async () => {
    const result = await verifyFindings([crash], recheckFrom({ pune: { findings: [pending, crash], complete: true } }));

    expect(result.verified).toEqual([crash]);
    expect(result.dropped).toEqual([]);
  });

  it("merges candidates with one fingerprint and keeps the more severe", async () => {
    const warning = { ...crash, severity: "warning" as const };
    const recheck = recheckFrom({ pune: { findings: [crash], complete: true } });

    const result = await verifyFindings([warning, crash, warning], recheck);

    expect(result.merged).toBe(2);
    expect(result.verified).toEqual([crash]);
    expect(recheck.asked).toEqual([["pune", ["deployment/tracker/api"]]]);
    expect(mergeByFingerprint([warning, crash, slow, warning])).toEqual([crash, slow]);
    expect(mergeByFingerprint([crash, warning])).toEqual([crash]);
  });

  it("does not file what an incomplete second look could not confirm, and names the scope as unchecked", async () => {
    const unreachable = finding({ kind: "cluster-unreachable", subject: "cluster/pune", detail: "Kubernetes API not reachable" });
    const recheck = recheckFrom({ pune: { findings: [unreachable], complete: false }, tracker: { findings: [stale], complete: true } });

    const result = await verifyFindings([crash, stale], recheck);

    expect(result.verified).toEqual([stale]);
    expect(result.dropped).toMatchObject([{ fingerprint: crash.fingerprint, reason: "unconfirmed" }]);
    expect(result.uncheckedScopes).toEqual(["pune"]);
  });

  it("still files what an incomplete second look did show", async () => {
    const result = await verifyFindings([crash, pending], recheckFrom({ pune: { findings: [pending], complete: false } }));

    expect(result.verified).toEqual([pending]);
    expect(result.dropped).toMatchObject([{ fingerprint: crash.fingerprint, reason: "unconfirmed" }]);
    expect(result.uncheckedScopes).toEqual(["pune"]);
  });

  describe("with a run log", () => {
    let dataDir: string;

    beforeEach(() => {
      dataDir = mkdtempSync(join(tmpdir(), "night-shift-verifier-"));
    });

    afterEach(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    it("does not reject when a second look throws: the scope counts as unread", async () => {
      const recheck = recheckFrom({ pune: new TypeError("the reader broke: token=abc"), sites: { findings: [slow], complete: true } });

      const result = await verifyFindings([crash, slow], recheck, createRunLog({ dataDir }));

      expect(result.verified).toEqual([slow]);
      expect(result.dropped).toMatchObject([{ fingerprint: crash.fingerprint, reason: "unconfirmed" }]);
      expect(result.uncheckedScopes).toEqual(["pune"]);
      // The error's name and never its message, which may hold anything.
      expect(readRunLog(dataDir)).toMatchObject([
        { event: "verifier.recheck_failed", level: "warn", scope: "pune", error: "TypeError" },
        { event: "verifier.dropped", level: "info", fingerprint: crash.fingerprint, scope: "pune", kind: "pod-crashloop", reason: "unconfirmed" },
      ]);
      expect(JSON.stringify(readRunLog(dataDir))).not.toContain("token=abc");
    });
  });
});

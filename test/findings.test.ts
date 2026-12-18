import { describe, expect, it } from "vitest";
import { fingerprintOf, makeFinding } from "../src/findings.ts";

describe("fingerprintOf", () => {
  it("is 16 hex digits and the same for the same (cluster, kind, subject)", () => {
    const fingerprint = fingerprintOf("pune", "pod-crashloop", "deployment/tracker/api");

    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprintOf("pune", "pod-crashloop", "deployment/tracker/api")).toBe(fingerprint);
  });

  it("differs when the cluster, the kind or the subject differs", () => {
    const all = [
      fingerprintOf("pune", "pod-crashloop", "deployment/tracker/api"),
      fingerprintOf("rishihood", "pod-crashloop", "deployment/tracker/api"),
      fingerprintOf("pune", "pod-restarts", "deployment/tracker/api"),
      fingerprintOf("pune", "pod-crashloop", "deployment/tracker/web"),
    ];

    expect(new Set(all).size).toBe(all.length);
  });

  it("keeps the three parts apart", () => {
    expect(fingerprintOf("a", "b", "c/d")).not.toBe(fingerprintOf("a", "b/c", "d"));
    expect(fingerprintOf("a\",\"b", "c", "d")).not.toBe(fingerprintOf("a", "b\",\"c", "d"));
  });
});

describe("makeFinding", () => {
  const parts = {
    cluster: "pune",
    kind: "pod-crashloop",
    severity: "critical",
    subject: "deployment/tracker/api",
    detail: "42 restarts",
    firstSeen: new Date("2026-12-19T20:00:00.000Z"),
  } as const;

  it("adds the fingerprint and writes firstSeen as ISO", () => {
    expect(makeFinding(parts)).toEqual({
      ...parts,
      fingerprint: fingerprintOf("pune", "pod-crashloop", "deployment/tracker/api"),
      firstSeen: "2026-12-19T20:00:00.000Z",
    });
  });

  it("keeps the fingerprint when only the changing values change", () => {
    const later = makeFinding({
      ...parts,
      severity: "warning",
      detail: "57 restarts",
      firstSeen: "2026-12-19T20:30:00.000Z",
    });

    expect(later.fingerprint).toBe(makeFinding(parts).fingerprint);
    expect(later.firstSeen).toBe("2026-12-19T20:30:00.000Z");
  });
});

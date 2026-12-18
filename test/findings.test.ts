import { describe, expect, it } from "vitest";
import { findingSchema, fingerprintOf, makeFinding, SEVERITIES, severitySteps, worse } from "../src/findings.ts";

describe("severities", () => {
  it("run from info over warning to critical", () => {
    expect(SEVERITIES).toEqual(["info", "warning", "critical"]);
  });

  it("are counted in steps, up and down", () => {
    expect(severitySteps("warning", "critical")).toBe(1);
    expect(severitySteps("warning", "warning")).toBe(0);
    expect(severitySteps("critical", "info")).toBe(-2);
    expect(severitySteps("info", "critical")).toBe(2);
  });

  it("have a worse of any two", () => {
    expect(worse("warning", "critical")).toBe("critical");
    expect(worse("critical", "info")).toBe("critical");
    expect(worse("info", "info")).toBe("info");
  });
});

describe("findingSchema", () => {
  const finding = makeFinding({
    cluster: "pune",
    kind: "pod-crashloop",
    severity: "critical",
    subject: "deployment/tracker/api",
    detail: "42 restarts",
    firstSeen: "2026-12-19T20:00:00.000Z",
  });

  it("reads back a Finding that went through JSON, with or without the triage's fields", () => {
    const triaged = { ...finding, likelyCause: "Likely the node.", related: [fingerprintOf("pune", "node-not-ready", "node/pune-w-2")] };

    expect(findingSchema.parse(JSON.parse(JSON.stringify(finding)))).toEqual(finding);
    expect(findingSchema.parse(JSON.parse(JSON.stringify(triaged)))).toEqual(triaged);
  });

  it.each([
    ["a fingerprint that is not 16 hex digits", { ...finding, fingerprint: "abc" }],
    ["a severity that is not one of the three", { ...finding, severity: "urgent" }],
    ["a missing subject", { ...finding, subject: undefined }],
    ["a related entry that is not a fingerprint", { ...finding, related: ["#12"] }],
  ])("refuses %s", (_name, value) => {
    expect(findingSchema.safeParse(value).success).toBe(false);
  });
});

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

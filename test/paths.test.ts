import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assertInside, PathEscapeError, safePath, safePathIn } from "../src/paths.ts";

describe("safePath", () => {
  it("joins a plain relative path and keeps a relative base relative", () => {
    expect(safePath("data", "clerk/state.json")).toBe(join("data", "clerk", "state.json"));
    expect(safePath("/var/data", "a.json")).toBe("/var/data/a.json");
  });

  it("normalises . and inner .. that stay inside", () => {
    expect(resolve(safePath("/var/data", "a/./b/../c.json"))).toBe("/var/data/a/c.json");
    expect(safePath("/var/data", ".")).toBe(join("/var/data", "."));
  });

  it("throws on ../ escapes", () => {
    expect(() => safePath("/var/data", "../etc/passwd")).toThrow(PathEscapeError);
    expect(() => safePath("/var/data", "a/../../etc")).toThrow(PathEscapeError);
    expect(() => safePath("/var/data", "..")).toThrow(PathEscapeError);
    expect(() => safePath("data", "../../x")).toThrow(PathEscapeError);
  });

  it("throws on an absolute path outside, accepts one inside", () => {
    expect(() => safePath("/var/data", "/etc/passwd")).toThrow(PathEscapeError);
    expect(() => safePath("/var/data", "/var/data-other/x")).toThrow(PathEscapeError);
    expect(safePath("/var/data", "/var/data/x.json")).toBe("/var/data/x.json");
  });

  it("throws on a NUL byte", () => {
    expect(() => safePath("/var/data", "a\0b")).toThrow(PathEscapeError);
  });
});

describe("safePathIn and assertInside", () => {
  it("takes the first base that holds the path", () => {
    expect(safePathIn(["/a", "/b"], "/b/x")).toBe("/b/x");
    expect(() => safePathIn(["/a", "/b"], "/c/x")).toThrow(PathEscapeError);
    expect(() => safePathIn(["/a"], "../b")).toThrow(PathEscapeError);
  });

  it("checks a path that already contains its base", () => {
    expect(assertInside("data", join("data", "reports", "x.md"))).toBe(join("data", "reports", "x.md"));
    expect(() => assertInside("data", join("data", "..", "x.md"))).toThrow(PathEscapeError);
    expect(() => assertInside("data", "/etc/passwd")).toThrow(PathEscapeError);
  });
});

describe("loadFixerConfig", () => {
  it("refuses a config file outside the allowed directories", async () => {
    const { loadFixerConfig, FixerConfigError } = await import("../src/fixer/config.ts");
    expect(() => loadFixerConfig("/etc/hosts", ["/var/nowhere"])).toThrow(FixerConfigError);
    expect(() => loadFixerConfig("../../outside.yaml", ["/var/nowhere"])).toThrow(FixerConfigError);
  });
});

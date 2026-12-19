import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { imageInText, pullOf } from "../src/checks/deploys.ts";
import { ConfigError, loadConfig } from "../src/config.ts";

const LIMIT_MS = 500;

function timed(run: () => void): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

describe("pullOf on adversarial input", () => {
  it("still reads a squash commit", () => {
    expect(pullOf("Fix the thing  (#42)")).toEqual({ number: 42, title: "Fix the thing" });
    expect(pullOf("Fix the thing (#42) trailing")).toEqual({ number: undefined, title: undefined });
  });

  it("finishes fast on long whitespace and repeated markers", () => {
    expect(timed(() => pullOf(`a${" ".repeat(200_000)}(#`))).toBeLessThan(LIMIT_MS);
    expect(timed(() => pullOf("(#1)".repeat(50_000) + " x"))).toBeLessThan(LIMIT_MS);
  });
});

describe("imageInText", () => {
  it("finds the first image line", () => {
    expect(imageInText("a: 1\n  - image: \"nginx:1\"\nimage: x")).toBe("nginx:1");
    expect(imageInText("image:   redis:7")).toBe("redis:7");
    expect(imageInText("image: \nfoo")).toBeUndefined();
  });

  it("finishes fast on long whitespace", () => {
    expect(timed(() => imageInText(`${" ".repeat(200_000)}-${" ".repeat(200_000)}image:${" ".repeat(200_000)}`))).toBeLessThan(LIMIT_MS);
    expect(timed(() => imageInText(`${" \t".repeat(100_000)}x`))).toBeLessThan(LIMIT_MS);
  });
});

describe("loadConfig path checks", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "night-shift-path-"));
    vi.stubEnv("NIGHT_SHIFT_CONFIG_DIR", dir);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it("rejects a NUL in the path and a non-config extension", async () => {
    await expect(loadConfig(join(dir, "c.yaml\0.txt"))).rejects.toThrow(ConfigError);
    await expect(loadConfig(join(dir, "c.txt"))).rejects.toThrow(/unsupported config format/);
  });

  it("accepts a path inside a root, with dot segments", async () => {
    await writeFile(join(dir, "c.yaml"), "not: [valid");
    await expect(loadConfig(join(dir, "x", "..", "c.yaml"))).rejects.toThrow(/cannot parse config file/);
  });

  it("rejects a ../ escape and an absolute path outside the roots", async () => {
    await expect(loadConfig(join(dir, "..", "..", "etc", "c.yaml"))).rejects.toThrow(/must be inside/);
    await expect(loadConfig("/usr/share/c.yaml")).rejects.toThrow(/must be inside/);
  });
});

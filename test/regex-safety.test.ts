import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pullOf } from "../src/checks/deploys.ts";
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

describe("loadConfig path checks", () => {
  it("rejects a NUL in the path and a non-config extension", async () => {
    await expect(loadConfig("/etc/night-shift/config.yaml\0.txt")).rejects.toThrow(ConfigError);
    await expect(loadConfig("/etc/passwd")).rejects.toThrow(/unsupported config format/);
  });

  it("loads a relative path with dot segments", async () => {
    const dir = await mkdtemp(join(tmpdir(), "night-shift-path-"));
    try {
      await writeFile(join(dir, "c.yaml"), "not: [valid");
      await expect(loadConfig(join(dir, "x", "..", "c.yaml"))).rejects.toThrow(/cannot parse config file/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

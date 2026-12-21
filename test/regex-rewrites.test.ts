import { describe, expect, it } from "vitest";
import { withoutTrailingComment } from "../src/agents/reporter.ts";
import { isTestFile, stripHtml } from "../src/fixer/sonar.ts";

const LIMIT_MS = 500;

function timed(run: () => void): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

describe("withoutTrailingComment", () => {
  it("cuts a comment after two or more spaces", () => {
    expect(withoutTrailingComment("kubectl get pods  # list them")).toBe("kubectl get pods");
    expect(withoutTrailingComment("ls \t # x")).toBe("ls");
    expect(withoutTrailingComment("echo a  # b  # c")).toBe("echo a");
  });

  it("keeps a # after one space or none", () => {
    expect(withoutTrailingComment("echo a # b")).toBe("echo a # b");
    expect(withoutTrailingComment("curl http://x/#top")).toBe("curl http://x/#top");
    expect(withoutTrailingComment("echo a # b  # c")).toBe("echo a # b");
  });

  it("is fast on long white space and many #", () => {
    expect(timed(() => withoutTrailingComment(`a${" ".repeat(200_000)}b`))).toBeLessThan(LIMIT_MS);
    expect(timed(() => withoutTrailingComment(`a ${"# ".repeat(100_000)}`))).toBeLessThan(LIMIT_MS);
  });
});

describe("stripHtml", () => {
  it("drops script/style, tags, decodes entities, keeps paragraphs", () => {
    expect(stripHtml("<p>Use &lt;b&gt; <b>now</b></p><script>x()</script><style>a{}</style><p>Next &amp; last</p>")).toBe("Use <b> now\n  Next & last");
    expect(stripHtml("<SCRIPT>x</STYLE>kept")).toBe("kept");
  });

  it("keeps text of an unclosed script and a lone <", () => {
    expect(stripHtml("a <script>b")).toBe("a b");
    expect(stripHtml("1 < 2")).toBe("1 < 2");
  });

  it("collapses blank lines like \\n\\s*\\n+", () => {
    expect(stripHtml("a\n  \n\n  b")).toBe("a\n\n  b");
    expect(stripHtml("a\n b")).toBe("a\n b");
  });

  it("is fast on adversarial input", () => {
    expect(timed(() => stripHtml("<script".repeat(50_000)))).toBeLessThan(LIMIT_MS);
    expect(timed(() => stripHtml("<a".repeat(100_000)))).toBeLessThan(LIMIT_MS);
    expect(timed(() => stripHtml(`a${"\n ".repeat(100_000)}x`))).toBeLessThan(LIMIT_MS);
  });
});

describe("isTestFile", () => {
  it("matches test directories and test file names only as intended", () => {
    expect(isTestFile("test/a.ts")).toBe(true);
    expect(isTestFile("src/__tests__/a.ts")).toBe(true);
    expect(isTestFile("src/a.test.ts")).toBe(true);
    expect(isTestFile("src/a.spec.mjs")).toBe(true);
    expect(isTestFile("src/latest/a.ts")).toBe(false);
    expect(isTestFile("src/a.test.ts.bak")).toBe(false);
    expect(isTestFile("src/contest.ts")).toBe(false);
  });
});

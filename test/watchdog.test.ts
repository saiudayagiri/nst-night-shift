import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { heartbeatBody } from "../src/agents/clerk.ts";
import { decide, heartbeatTime, recoveredComment, silentComment, silentIssueBody, SILENT_AFTER_MINUTES } from "../scripts/watchdog.mjs";

const NOW = new Date("2026-12-22T10:00:00.000Z");
const body = (minutesAgo: number): string => heartbeatBody("tick-1", new Date(NOW.getTime() - minutesAgo * 60_000), "ok");

describe("watchdog decision", () => {
  it("reads the marker the Clerk writes", () => {
    expect(heartbeatTime(body(10))).toBe(NOW.getTime() - 600_000);
    expect(heartbeatTime("no marker")).toBeUndefined();
    expect(heartbeatTime('<!-- night-shift:heartbeat {"ts":"nope"} -->')).toBeUndefined();
    expect(heartbeatTime("<!-- night-shift:heartbeat {broken} -->")).toBeUndefined();
    expect(heartbeatTime(undefined)).toBeUndefined();
  });

  it("does nothing while the heartbeat is fresh", () => {
    expect(decide({ heartbeatBody: body(30), now: NOW })).toMatchObject({ action: "none", ageMinutes: 30 });
    expect(decide({ heartbeatBody: body(SILENT_AFTER_MINUTES), now: NOW }).action).toBe("none");
  });

  it("opens an issue when the heartbeat is older than 75 minutes", () => {
    expect(decide({ heartbeatBody: body(76), now: NOW })).toEqual({ action: "open", ageMinutes: 76, lastHeartbeat: new Date(NOW.getTime() - 76 * 60_000).toISOString() });
  });

  it("comments on the open silent issue instead of opening another", () => {
    expect(decide({ heartbeatBody: body(120), now: NOW, silentIssue: 42 })).toMatchObject({ action: "comment", issue: 42 });
  });

  it("closes the silent issue when the heartbeat is fresh again", () => {
    expect(decide({ heartbeatBody: body(5), now: NOW, silentIssue: 42 })).toMatchObject({ action: "close", issue: 42 });
  });

  it("treats a heartbeat issue without a readable time as silent, and a missing one as nothing to judge", () => {
    expect(decide({ heartbeatBody: "edited by hand", now: NOW }).action).toBe("open");
    expect(decide({ heartbeatBody: undefined, now: NOW, silentIssue: 3 }).action).toBe("none");
  });

  it("writes the first commands and the last heartbeat in the issue and comments", () => {
    const text = silentIssueBody("2026-12-22T08:00:00.000Z", 120);
    expect(text).toContain("2026-12-22T08:00:00.000Z");
    expect(text).toContain("ssh nst-cluster 'kubectl -n night-shift get pods -o wide'");
    expect(text).toContain("ssh nst-cluster 'kubectl -n night-shift describe pod -l app=night-shift | tail -20'");
    expect(silentComment(undefined, undefined, NOW)).toContain("no readable time");
    expect(recoveredComment("2026-12-22T09:55:00.000Z", NOW)).toContain("Closing");
  });
});

describe("watchdog workflow", () => {
  const text = readFileSync(new URL("../.github/workflows/watchdog.yml", import.meta.url), "utf8");
  const workflow = parse(text) as { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, { steps: { uses?: string }[] }> };

  it("runs every 30 minutes and by hand, with issues: write (and contents: read for the checkout)", () => {
    expect(workflow.on).toMatchObject({ schedule: [{ cron: "*/30 * * * *" }], workflow_dispatch: null });
    expect(workflow.permissions).toEqual({ contents: "read", issues: "write" });
  });

  it("uses no secret and no action except checkout, pinned by commit sha", () => {
    expect(text).not.toMatch(/secrets\.(?!GITHUB_TOKEN)/);
    const uses = Object.values(workflow.jobs).flatMap((job) => job.steps.flatMap((step) => (step.uses === undefined ? [] : [step.uses])));
    expect(uses.length).toBeGreaterThan(0);
    for (const use of uses) {
      expect(use).toMatch(/^actions\/(checkout|github-script)@[0-9a-f]{40}(\s|$)/);
    }
    expect(text).toContain("scripts/watchdog.mjs");
  });
});

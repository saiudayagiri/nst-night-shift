import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRequest } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MORNING_REPORT_MARKER, reportMarker } from "../src/agents/reporter.ts";
import { buildCrew, MODEL_ID } from "../src/crew.ts";
import { main } from "../src/main.ts";
import { newTick } from "../src/ticks.ts";
import { fakeWorld, ISSUES_REPO, SITE_URLS, T0, WORLD_CONFIG, type FakeWorld } from "./helpers/fake-world.ts";
import { readRunLog, type LogEntry } from "./workflow/helpers.ts";

/**
 * One whole night, end to end: the real `main` loop and the real crew over the fake world, from
 * 17:30 IST on 18 Dec 2026 to the 07:00 IST tick of 19 Dec, which writes and posts the report.
 * The report is kept as a snapshot in `__snapshots__/morning-report.md`.
 *
 * What happens in the night:
 *
 * - From the start: node `pune-w-2` is down, CI fails on the tracker repo's main, two pull requests
 *   wait for a review, and the tracker's `all` and `month` caches are stale. Five issues, all still
 *   open in the morning.
 * - 23:30 to 00:30: cluster.nstsdc.org answers 502. Its issue is opened, and closed at 02:00.
 * - 03:00: memory.airis.org.in fails once and answers on the Verifier's second look: one drop.
 * - 04:00: the cluster's API does not answer for one tick. Its issue is opened, and closed at 05:30.
 * - 05:00: the process dies as the tick starts, and the next one continues it.
 * - From 06:00: memory.airis.org.in answers 502 and stays that way: a sixth open issue, new tonight.
 * - 20:00: a person puts the `night-shift:ack` label on the CI issue: the Clerk leaves it alone and
 *   the report lists it under Acknowledged, not Needs a human.
 */

const MINUTE_MS = 60_000;
const [OS_URL = "", CLUSTER_URL = "", MEMORY_URL = ""] = SITE_URLS;

/** A time of the night as epoch milliseconds: `HH:MM` IST, on 18 Dec from noon and on 19 Dec before. */
function ist(clockTime: string): number {
  const [hours = 0, minutes = 0] = clockTime.split(":").map(Number);
  const day = hours >= 12 ? "2026-12-18" : "2026-12-19";
  return Date.parse(`${day}T00:00:00.000Z`) + (hours * 60 + minutes - 330) * MINUTE_MS;
}

const LAST_TICK = ist("07:00");

interface Brief {
  needsHuman: { count: number; critical: number };
  fixedItself: { count: number };
  run: { ticks: number; ticksDone: number };
}

let dir: string;
let dataDir: string;
let world: FakeWorld;
let printed: string[];
/** Every request the Reporter's model got. */
let asked: ModelRequest[];

/** Sets the world up for the tick at `now`. */
function script(now: number): void {
  // The tracker rebuilds the week's cache every hour, as it should.
  world.tracker.periods.week = { cachedAt: new Date(now - 20 * MINUTE_MS).toISOString(), count: 412 };

  world.sites.answers.set(OS_URL, (request) => ({ status: 200, latencyMs: 150 + (request % 4) * 30 }));
  if (now >= ist("23:30") && now <= ist("00:30")) {
    world.sites.answers.set(CLUSTER_URL, { status: 502 });
  } else {
    world.sites.answers.delete(CLUSTER_URL);
  }

  if (now === ist("03:00")) {
    // Both tries of the first look fail, the Verifier's look is answered.
    let tries = 0;
    world.sites.answers.set(MEMORY_URL, () => {
      tries += 1;
      return tries <= 2 ? { status: 502 } : { status: 200 };
    });
  } else if (now >= ist("06:00")) {
    world.sites.answers.set(MEMORY_URL, { status: 502 });
  } else {
    world.sites.answers.delete(MEMORY_URL);
  }

  world.cluster.down = now === ist("04:00");

  if (now === ist("20:00")) {
    const ci = world.github.issues.find((issue) => issue.title.startsWith("CI failing"));
    ci?.labels.push("night-shift:ack");
    world.github.labels.add("night-shift:ack");
  }

  if (now === ist("05:00")) {
    // What a process leaves behind when it is killed right after it began the tick.
    mkdirSync(join(dataDir, "ticks"), { recursive: true });
    writeFileSync(join(dataDir, "ticks", "current.json"), JSON.stringify(newTick(now)));
  }
}

/** The user message the Reporter's model got: the facts as JSON. */
function shownToReporter(): string {
  const content = asked[0]?.messages.at(-1)?.content;
  return typeof content === "string" ? content : "";
}

function logged(event: string): LogEntry[] {
  return readRunLog(dataDir).filter((entry) => entry.event === event);
}

function reportText(): string {
  return readFileSync(join(dataDir, "reports", "2026-12-19.md"), "utf8");
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "night-shift-night-"));
  vi.stubEnv("NIGHT_SHIFT_CONFIG_DIR", dir);
  dataDir = join(dir, "data");
  const configFile = join(dir, "night-shift.json");
  writeFileSync(configFile, JSON.stringify(WORLD_CONFIG));
  world = fakeWorld();
  printed = [];
  asked = [];

  const model = functionModel({
    id: MODEL_ID,
    respond: (request) => {
      const content = request.messages.at(-1)?.content;
      const text = typeof content === "string" ? content : "{}";
      if (request.agent.id === "reporter") {
        asked.push(request);
        // What a model that keeps to its prompt writes: only numbers it was given.
        const brief = JSON.parse(text) as Brief;
        return (
          `${String(brief.needsHuman.count)} problems need a human this morning, ${String(brief.needsHuman.critical)} of them critical. ` +
          `${String(brief.fixedItself.count)} more came up overnight and went away on their own. ` +
          `All ${String(brief.run.ticks)} ticks of the night ran.`
        );
      }
      const shown = JSON.parse(text) as { findings: { id: string; severity: string }[] };
      return JSON.stringify({ findings: shown.findings.map(({ id, severity }) => ({ id, severity })) });
    },
  });

  let now = T0;
  const stop = new AbortController();
  script(now);
  const code = await main({
    argv: ["--config", configFile],
    env: { DATA_DIR: dataDir },
    print: (line) => void printed.push(line),
    clock: () => now,
    sleep: (ms) => {
      now += ms;
      if (now > LAST_TICK) {
        stop.abort();
      } else {
        script(now);
      }
      return Promise.resolve();
    },
    signal: stop.signal,
    crew: (config, options) => buildCrew({ ...world.options(), config, dataDir: options.dataDir, log: options.log, model }),
    lock: { waitMs: 50, pollMs: 10 },
  });
  expect(code).toBe(0);
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("the morning report after one night", () => {
  it("is written to reports/YYYY-MM-DD.md by the first tick at or after 07:00 IST, and reads as the snapshot", async () => {
    expect(logged("report.due")).toMatchObject([{ tickId: newTick(LAST_TICK).id }]);
    expect(logged("reporter.written")).toMatchObject([{ date: "2026-12-19", from: new Date(ist("19:00")).toISOString(), to: new Date(LAST_TICK).toISOString(), summary: "model" }]);

    await expect(reportText()).toMatchFileSnapshot("__snapshots__/morning-report.md");
  });

  it("puts what needs a human first, then what fixed itself, the table and how the night ran, and ends with the one line", () => {
    const text = reportText();
    const order = ["## Headline", "## Do these first", "## The night at a glance", "## Systems", "## Compared with last night", "<summary>Fixed itself overnight</summary>", "<summary>Acknowledged and notes</summary>", "<summary>How the night ran</summary>", "Night Shift ran 24 ticks unattended from 19:30 to 07:00 IST."];

    expect(order.map((part) => text.indexOf(part))).toEqual(order.map((part) => text.indexOf(part)).toSorted((a, b) => a - b));
    expect(order.every((part) => text.includes(part))).toBe(true);
    expect(text.trimEnd().split("\n").slice(-5)).toEqual(["Night Shift ran 24 ticks unattended from 19:30 to 07:00 IST.", "", "</details>", "", reportMarker("2026-12-19")]);
  });

  it("links every open critical and warning issue, and the two that came and went", () => {
    const text = reportText();
    const open = world.github.open().filter((issue) => issue.title !== "Morning report");

    expect(open).toHaveLength(6);
    for (const issue of open) {
      expect(text).toContain(`[#${String(issue.number)}](https://github.com/${ISSUES_REPO}/issues/${String(issue.number)})`);
    }
    const closed = world.github.issues.filter((issue) => issue.state === "closed");
    expect(closed.map((issue) => issue.title)).toEqual(["Site error: site/cluster.nstsdc.org (sites)", "Cluster unreachable: cluster/pune (pune)"]);
    for (const issue of closed) {
      expect(text).toMatch(new RegExp(`- \\[#${String(issue.number)}\\]\\(.*\\) .* \\(opened \\d\\d:\\d\\d, closed \\d\\d:\\d\\d IST\\)`));
    }
  });

  it("is posted once, as a comment on an issue that is found by its marker and asks to be pinned by hand", () => {
    const reports = world.github.issues.filter((issue) => issue.body.includes(MORNING_REPORT_MARKER));

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ title: "Morning report", state: "open", labels: ["night-shift"] });
    expect(reports[0]?.body).toMatch(/pin this issue by hand/i);
    expect(reports[0]?.comments).toEqual([reportText()]);
    expect(printed.at(-1)).toBe(
      `morning report 2026-12-19: written to ${join(dataDir, "reports", "2026-12-19.md")}, posted as https://github.com/${ISSUES_REPO}/issues/${String(reports[0]?.number)}#issuecomment-${String((reports[0]?.number ?? 0) * 1000 + 1)}`,
    );
    expect(world.github.unexpected).toEqual([]);
  });

  it("asks the Reporter's model once, with the facts as JSON under the Reporter's prompt, and uses its sentences", () => {
    expect(asked).toHaveLength(1);
    expect(asked[0]?.agent.instructions).toBe(readFileSync(new URL("../src/prompts/reporter.md", import.meta.url), "utf8").trim());
    expect(JSON.parse(shownToReporter())).toMatchObject({
      needsHuman: { count: 5, critical: 2, warning: 3 },
      fixedItself: { count: 2 },
      run: { ticks: 24, ticksDone: 24, ticksFailed: 0, resumesAfterCrash: 1, verifierDrops: 1, modelTriage: "on" },
    });
    expect(reportText()).toContain("5 problems need a human this morning, 2 of them critical. 2 more came up overnight and went away on their own. All 24 ticks of the night ran.");
  });

  it("names no student and no e-mail address, in the report or in what the model is shown", () => {
    // The pull requests' authors and titles are in the digest issue, where a pull request is the subject.
    const digest = world.github.open().find((issue) => issue.title.startsWith("PRs waiting for a review"));
    expect(digest?.body).toContain("octo-student");

    for (const text of [reportText(), shownToReporter()]) {
      expect(text).not.toMatch(/octo-student|second-student|weekly leaderboard filter|streak count/i);
      expect(text).not.toContain("@");
    }
  });

  it("never touched the tracker with anything but a GET", () => {
    expect(world.tracker.requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
  });
});

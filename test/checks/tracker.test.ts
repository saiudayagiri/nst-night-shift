import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkTracker,
  countDropFinding,
  periodSubject,
  staleFinding,
  TRACKER_ROUTES,
  TRACKER_SCOPE,
  trackerSubject,
  type TrackerCheckContext,
  type TrackerCheckResult,
  type TrackerFetch,
  type TrackerMeasurement,
  type TrackerRequest,
} from "../../src/checks/tracker.ts";
import { parseConfig, type TrackerConfig } from "../../src/config.ts";
import { fingerprintOf, type Finding } from "../../src/findings.ts";

const source = readFileSync(new URL("../../src/checks/tracker.ts", import.meta.url), "utf8");

const URL_ = "https://os.nstsdc.org";
const tracker: TrackerConfig = { url: URL_, periods: ["all", "week", "month"] };

/** 18 Dec 2026, a little after noon UTC: the day the real tracker was looked at. */
const now = new Date("2026-12-18T12:00:00.000Z");
const timestamp = now.toISOString();
const HOUR_MS = 3_600_000;

const context: TrackerCheckContext = {
  now,
  thresholds: { trackerStaleHours: 2, trackerCountDropPercent: 5, siteTimeoutSeconds: 10 },
};

function hoursAgo(hours: number): string {
  return new Date(now.getTime() - hours * HOUR_MS).toISOString();
}

interface Answer {
  readonly status: number;
  /** Sent as JSON. Undefined plays a body that is not JSON. */
  readonly body?: unknown;
}

/** An answer, a rejection, or a request that never settles. */
type Reply = Answer | Error | "hang";

interface FakeTracker {
  readonly fetch: TrackerFetch;
  readonly calls: { url: string; init: TrackerRequest }[];
  health: Reply;
  readonly periods: Record<string, Reply>;
}

function cache(cachedAt: string | null, count: number): Answer {
  // The real answer carries two more fields, which the checker has no use for.
  return { status: 200, body: { cachedAt, fresh: false, count, ...(cachedAt === null ? {} : { cooldownMs: 300_000 }) } };
}

/** A tracker that is up, with every period rebuilt half an hour ago. A path it does not know fails the test. */
function fakeTracker(): FakeTracker {
  const api: FakeTracker = {
    calls: [],
    health: { status: 200, body: { ok: true } },
    periods: { all: cache(hoursAgo(0.5), 3024), week: cache(hoursAgo(0.5), 412), month: cache(hoursAgo(0.5), 1290) },
    fetch: (url, init) => {
      api.calls.push({ url, init });
      const { pathname, searchParams } = new URL(url);
      const reply = pathname === "/api/health" ? api.health : api.periods[searchParams.get("period") ?? ""];
      if (reply === undefined || (pathname !== "/api/health" && pathname !== "/api/refresh")) {
        return Promise.reject(new Error(`unexpected request to ${url}`));
      }
      if (reply === "hang") {
        return new Promise(() => undefined);
      }
      if (reply instanceof Error) {
        return Promise.reject(reply);
      }
      const { status, body } = reply;
      return Promise.resolve({
        status,
        json: () => (body === undefined ? Promise.reject(new SyntaxError("Unexpected token <")) : Promise.resolve(body)),
      });
    },
  };
  return api;
}

let api: FakeTracker;

function check(extra: Partial<TrackerCheckContext> = {}, config: TrackerConfig = tracker): Promise<TrackerCheckResult> {
  return checkTracker(config, { ...context, ...extra }, { fetch: api.fetch });
}

/** The parts of a Finding a rule decides, without the fingerprint and firstSeen every Finding shares. */
function summary(findings: readonly Finding[]): [kind: string, severity: string, subject: string, detail: string][] {
  return findings.map(({ kind, severity, subject, detail }) => [kind, severity, subject, detail]);
}

function requested(): string[] {
  return api.calls.map((call) => `${call.init.method} ${call.url}`);
}

function measured(period: string, count: number, at: string, cachedAt: string | null = hoursAgo(0.5)): TrackerMeasurement {
  return { period, timestamp: at, cachedAt, count };
}

/** A request the Data Checker may make: a GET to the health check or to the cache metadata of one period. */
const ALLOWED_REQUEST = /^GET https:\/\/os\.nstsdc\.org\/api\/(?:health|refresh\?period=[\w-]+)$/;

beforeEach(() => {
  api = fakeTracker();
});

afterEach(() => {
  // The hard rule, checked after every test in this file: whatever happened, only GETs left, and only to the two read paths.
  expect(api.calls.filter((call) => (call.init.method as string) !== "GET")).toEqual([]);
  expect(requested().filter((request) => !ALLOWED_REQUEST.test(request))).toEqual([]);
});

describe("checkTracker: a healthy tracker", () => {
  it("finds nothing, and returns one measurement per period for the next tick", async () => {
    await expect(check()).resolves.toEqual({
      findings: [],
      measurements: [
        { period: "all", timestamp, cachedAt: hoursAgo(0.5), count: 3024 },
        { period: "week", timestamp, cachedAt: hoursAgo(0.5), count: 412 },
        { period: "month", timestamp, cachedAt: hoursAgo(0.5), count: 1290 },
      ],
      notes: [],
      complete: true,
    });
  });

  it("sends one GET for the health check and one per period, in order, and nothing else", async () => {
    await check();

    expect(requested()).toEqual([
      "GET https://os.nstsdc.org/api/health",
      "GET https://os.nstsdc.org/api/refresh?period=all",
      "GET https://os.nstsdc.org/api/refresh?period=week",
      "GET https://os.nstsdc.org/api/refresh?period=month",
    ]);
    for (const { init } of api.calls) {
      expect(init).toMatchObject({ method: "GET", redirect: "follow", headers: { accept: "application/json" } });
      expect(init).not.toHaveProperty("body");
    }
  });

  it("asks for the periods the config lists", async () => {
    api.periods["2026-12"] = cache(hoursAgo(1), 80);

    const { measurements } = await check({}, { url: "https://os.nstsdc.org/", periods: ["2026-12", "week"] });

    expect(measurements.map((measurement) => measurement.period)).toEqual(["2026-12", "week"]);
    expect(requested().slice(1)).toEqual([
      "GET https://os.nstsdc.org/api/refresh?period=2026-12",
      "GET https://os.nstsdc.org/api/refresh?period=week",
    ]);
  });

  it("checks all, week and month with the default config", () => {
    const config = parseConfig({ clusters: [{ name: "pune", kubeconfig: "/k" }], urls: [URL_], repo: "nst-sdc/Open-Source-Tracker-NST" });

    expect(config.tracker).toEqual(tracker);
  });
});

describe("checkTracker: tracker-down", () => {
  it.each<[string, Reply, string]>([
    ["answers 503", { status: 503, body: { ok: false } }, "GET /api/health: HTTP 503"],
    ["answers 200 with ok false", { status: 200, body: { ok: false } }, "GET /api/health: HTTP 200 without ok: true"],
    ["answers 200 with something that is not the health object", { status: 200, body: "ok" }, "GET /api/health: HTTP 200 without ok: true"],
    ["answers 200 with a page that is not JSON", { status: 200 }, "GET /api/health: HTTP 200 without ok: true"],
    ["answers 530 with an error page", { status: 530 }, "GET /api/health: HTTP 530"],
    [
      "refuses the connection",
      new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 203.0.113.7:443"), { code: "ECONNREFUSED" }) }),
      "GET /api/health: no answer: ECONNREFUSED",
    ],
    ["fails with an error that has no code", new Error("something with a secret in it"), "GET /api/health: no answer: Error"],
  ])("is critical when the health check %s", async (_name, reply, detail) => {
    api.health = reply;

    const { findings, measurements, notes, complete } = await check();

    expect(findings).toEqual([
      {
        fingerprint: fingerprintOf("tracker", "tracker-down", "tracker/os.nstsdc.org"),
        cluster: "tracker",
        kind: "tracker-down",
        severity: "critical",
        subject: "tracker/os.nstsdc.org",
        detail,
        firstSeen: timestamp,
      },
    ]);
    expect(measurements).toEqual([]);
    expect(notes).toEqual(["tracker periods not checked: /api/health is not ok"]);
    expect(complete).toBe(false);
  });

  it("does not ask a server that is down for its periods", async () => {
    api.health = { status: 502 };

    await check();

    expect(requested()).toEqual(["GET https://os.nstsdc.org/api/health"]);
  });

  it("gives up on a health check that does not answer within the timeout", async () => {
    api.health = "hang";

    const { findings } = await check({ thresholds: { ...context.thresholds, siteTimeoutSeconds: 0.02 } });

    expect(summary(findings)).toEqual([
      ["tracker-down", "critical", "tracker/os.nstsdc.org", "GET /api/health: no answer: timeout after 0.02 s"],
    ]);
    expect(api.calls[0]?.init.signal.aborted).toBe(true);
  });
});

describe("checkTracker: tracker-stale", () => {
  it("reports what the real tracker showed on 18 Dec: all and month two days old, week fresh", async () => {
    api.periods.all = cache("2026-12-16T10:46:32.592Z", 3024);
    api.periods.month = cache("2026-12-16T10:46:32.592Z", 1290);
    api.periods.week = cache("2026-12-18T11:52:10.000Z", 412);

    const { findings, measurements, notes, complete } = await check();

    expect(findings).toEqual([
      {
        fingerprint: fingerprintOf("tracker", "tracker-stale", "tracker/os.nstsdc.org/all"),
        cluster: "tracker",
        kind: "tracker-stale",
        severity: "warning",
        subject: "tracker/os.nstsdc.org/all",
        detail:
          "the cache for period all was last rebuilt 49 h 13 min ago, at 2026-12-16T10:46:32.592Z (limit 2 h); it holds 3024 entries",
        firstSeen: timestamp,
      },
      {
        fingerprint: fingerprintOf("tracker", "tracker-stale", "tracker/os.nstsdc.org/month"),
        cluster: "tracker",
        kind: "tracker-stale",
        severity: "warning",
        subject: "tracker/os.nstsdc.org/month",
        detail:
          "the cache for period month was last rebuilt 49 h 13 min ago, at 2026-12-16T10:46:32.592Z (limit 2 h); it holds 1290 entries",
        firstSeen: timestamp,
      },
    ]);
    expect(new Set(findings.map((finding) => finding.fingerprint)).size).toBe(2);
    expect(measurements.map((measurement) => [measurement.period, measurement.cachedAt])).toEqual([
      ["all", "2026-12-16T10:46:32.592Z"],
      ["week", "2026-12-18T11:52:10.000Z"],
      ["month", "2026-12-16T10:46:32.592Z"],
    ]);
    expect({ notes, complete }).toEqual({ notes: [], complete: true });
  });

  it("is critical when a period has no cache at all", async () => {
    api.periods.week = { status: 200, body: { cachedAt: null, fresh: false, count: 0 } };

    const { findings, measurements } = await check();

    expect(summary(findings)).toEqual([
      [
        "tracker-stale",
        "critical",
        "tracker/os.nstsdc.org/week",
        "the tracker has no cache for period week: cachedAt is null and the count is 0",
      ],
    ]);
    expect(measurements[1]).toEqual({ period: "week", timestamp, cachedAt: null, count: 0 });
  });

  it.each<[string, string, boolean]>([
    ["exactly at the limit", hoursAgo(2), false],
    ["a second over the limit", new Date(now.getTime() - 2 * HOUR_MS - 1000).toISOString(), true],
    ["rebuilt a minute ago", hoursAgo(1 / 60), false],
    ["dated in the future by a skewed clock", hoursAgo(-1), false],
  ])("treats a cache %s as stale or not", async (_name, cachedAt, stale) => {
    api.periods.all = cache(cachedAt, 3024);

    expect((await check()).findings).toHaveLength(stale ? 1 : 0);
  });

  it("takes the limit from trackerStaleHours", async () => {
    api.periods.all = cache(hoursAgo(5), 1);

    expect((await check({ thresholds: { ...context.thresholds, trackerStaleHours: 6 } })).findings).toEqual([]);
    expect(summary((await check({ thresholds: { ...context.thresholds, trackerStaleHours: 0.25 } })).findings)).toEqual([
      ["tracker-stale", "warning", "tracker/os.nstsdc.org/all", `the cache for period all was last rebuilt 5 h 0 min ago, at ${hoursAgo(5)} (limit 0.25 h); it holds 1 entry`],
      ["tracker-stale", "warning", "tracker/os.nstsdc.org/week", `the cache for period week was last rebuilt 30 min ago, at ${hoursAgo(0.5)} (limit 0.25 h); it holds 412 entries`],
      ["tracker-stale", "warning", "tracker/os.nstsdc.org/month", `the cache for period month was last rebuilt 30 min ago, at ${hoursAgo(0.5)} (limit 0.25 h); it holds 1290 entries`],
    ]);
  });

  it("is undefined for a fresh measurement", () => {
    expect(staleFinding(URL_, measured("all", 10, timestamp), context)).toBeUndefined();
  });
});

describe("checkTracker: tracker-count-drop", () => {
  const previousTick = hoursAgo(0.5);

  it("reports a count that fell by more than 5% since the previous tick", async () => {
    api.periods.all = cache(hoursAgo(0.2), 2800);

    const { findings, measurements } = await check({ history: [measured("all", 3024, previousTick), measured("week", 412, previousTick)] });

    expect(findings).toEqual([
      {
        fingerprint: fingerprintOf("tracker", "tracker-count-drop", "tracker/os.nstsdc.org/all"),
        cluster: "tracker",
        kind: "tracker-count-drop",
        severity: "warning",
        subject: "tracker/os.nstsdc.org/all",
        detail: `the count for period all fell from 3024 to 2800 (7.4%, limit 5%) since the tick at ${previousTick}`,
        firstSeen: timestamp,
      },
    ]);
    // The lower count is what the next tick compares with.
    expect(measurements[0]).toEqual({ period: "all", timestamp, cachedAt: hoursAgo(0.2), count: 2800 });
  });

  it.each<[string, number, number, boolean]>([
    ["exactly 5%", 1000, 950, false],
    ["just over 5%", 1000, 949, true],
    ["a little", 3024, 3000, false],
    ["not at all", 3024, 3024, false],
    ["the other way", 3024, 3500, false],
    ["to zero with the cache still there", 3024, 0, true],
  ])("compares a count that moved %s", async (_name, before, after, dropped) => {
    api.periods.all = cache(hoursAgo(0.2), after);

    const { findings } = await check({ history: [measured("all", before, previousTick)] });

    expect(findings.map((finding) => finding.kind)).toEqual(dropped ? ["tracker-count-drop"] : []);
  });

  it("compares with the newest earlier tick of the same period, not with an older one or with this tick", async () => {
    api.periods.all = cache(hoursAgo(0.2), 2800);
    const history = [
      measured("all", 9000, hoursAgo(1.5)),
      measured("all", 2810, previousTick),
      measured("all", 9000, hoursAgo(1)),
      // A second look in the same tick (the Verifier) must not compare the count with itself.
      measured("all", 100_000, timestamp),
      measured("month", 100_000, previousTick),
    ];

    const { findings } = await check({ history });

    expect(findings.map((finding) => [finding.kind, finding.subject])).toEqual([["tracker-count-drop", "tracker/os.nstsdc.org/month"]]);
  });

  it("needs a previous count: without a history, or with a previous count of zero, it is quiet", async () => {
    api.periods.all = cache(hoursAgo(0.2), 5);

    expect((await check()).findings).toEqual([]);
    expect((await check({ history: [measured("all", 0, previousTick, null)] })).findings).toEqual([]);
  });

  it("leaves a period whose cache is gone to tracker-stale, as one problem", async () => {
    api.periods.all = cache(null, 0);

    const { findings } = await check({ history: [measured("all", 3024, previousTick)] });

    expect(findings.map((finding) => [finding.kind, finding.severity])).toEqual([["tracker-stale", "critical"]]);
  });

  it("can fire next to tracker-stale for the same period, as two findings", async () => {
    api.periods.all = cache(hoursAgo(50), 2000);

    const { findings } = await check({ history: [measured("all", 3024, previousTick)] });

    expect(findings.map((finding) => finding.kind)).toEqual(["tracker-stale", "tracker-count-drop"]);
    expect(findings[0]?.subject).toBe(findings[1]?.subject);
    expect(findings[0]?.fingerprint).not.toBe(findings[1]?.fingerprint);
  });

  it("takes the limit from trackerCountDropPercent", () => {
    const strict: TrackerCheckContext = {
      ...context,
      thresholds: { ...context.thresholds, trackerCountDropPercent: 50 },
      history: [measured("all", 1000, previousTick)],
    };

    expect(countDropFinding(URL_, measured("all", 500, timestamp), strict)).toBeUndefined();
    expect(countDropFinding(URL_, measured("all", 250, timestamp), strict)?.detail).toContain("(75%, limit 50%)");
  });
});

describe("checkTracker: periods that cannot be read", () => {
  it.each<[string, Reply, string]>([
    ["answers 500", { status: 500, body: { error: "boom" } }, "HTTP 500"],
    ["answers 404", { status: 404 }, "HTTP 404"],
    ["answers with a page that is not JSON", { status: 200 }, "unexpected answer"],
    ["answers with a list", { status: 200, body: [] }, "unexpected answer"],
    ["has no count", { status: 200, body: { cachedAt: null } }, "unexpected answer"],
    ["has a count that is not a number", { status: 200, body: { cachedAt: null, count: "3024" } }, "unexpected answer"],
    ["has a negative count", { status: 200, body: { cachedAt: null, count: -1 } }, "unexpected answer"],
    ["has a date that cannot be read", { status: 200, body: { cachedAt: "yesterday", count: 5 } }, "unexpected answer"],
    ["has a date that is not a string", { status: 200, body: { cachedAt: 1_797_000_000, count: 5 } }, "unexpected answer"],
    ["resets the connection", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }), "ECONNRESET"],
  ])("notes a period that %s, checks the others, and is not complete", async (_name, reply, reason) => {
    api.periods.week = reply;
    api.periods.month = cache(hoursAgo(30), 1290);

    const { findings, measurements, notes, complete } = await check({ history: [measured("week", 412, hoursAgo(0.5))] });

    expect(notes).toEqual([`tracker period week not checked: ${reason}`]);
    expect(complete).toBe(false);
    expect(measurements.map((measurement) => measurement.period)).toEqual(["all", "month"]);
    expect(findings.map((finding) => [finding.kind, finding.subject])).toEqual([["tracker-stale", "tracker/os.nstsdc.org/month"]]);
  });

  it("gives up on a period that does not answer within the timeout", async () => {
    api.periods.all = "hang";

    const { notes } = await check({ thresholds: { ...context.thresholds, siteTimeoutSeconds: 0.02 } });

    expect(notes).toEqual(["tracker period all not checked: timeout after 0.02 s"]);
  });
});

describe("checkTracker: what leaves it", () => {
  it("carries nothing of an answer but cachedAt and count, so no student's name can reach a finding", async () => {
    const entries = [{ name: "Asha Verma", email: "asha.verma@example.org", github: "asha-codes", score: 310 }];
    api.health = { status: 200, body: { ok: true, admin: "Ravi Kumar" } };
    api.periods.all = { status: 200, body: { cachedAt: "2026-12-16T10:46:32.592Z", fresh: false, count: 3024, entries, top: "Asha Verma" } };
    api.periods.week = { status: 200, body: { cachedAt: null, count: 0, entries, lastError: "failed for Asha Verma" } };
    api.periods.month = { status: 500, body: { error: "rebuild failed for asha-codes", entries } };

    const result = await check({ history: [measured("all", 9000, hoursAgo(0.5))] });

    expect(result.findings.map((finding) => finding.kind)).toEqual(["tracker-stale", "tracker-count-drop", "tracker-stale"]);
    const text = JSON.stringify(result);
    for (const leaked of ["Asha", "Verma", "asha", "Ravi", "example.org", "310", "entries\":["]) {
      expect(text).not.toContain(leaked);
    }
    expect(Object.keys(result.measurements[0] ?? {})).toEqual(["period", "timestamp", "cachedAt", "count"]);
  });

  it("files everything under the tracker scope, with the host and the period in the subject", () => {
    expect(TRACKER_SCOPE).toBe("tracker");
    expect(trackerSubject("https://os.nstsdc.org/")).toBe("tracker/os.nstsdc.org");
    expect(periodSubject("http://localhost:3000", "week")).toBe("tracker/localhost:3000/week");
  });
});

describe("checkTracker over the real fetch", () => {
  let server: Server;
  let seen: { method: string; url: string; body: string }[];

  beforeEach(async () => {
    seen = [];
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        seen.push({ method: request.method ?? "", url: request.url ?? "", body });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify(request.url === "/api/health" ? { ok: true } : { cachedAt: "2026-12-16T10:46:32.592Z", fresh: false, count: 3024, cooldownMs: 300_000 }),
        );
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
  });

  afterEach(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  it("sends GETs without a body with the global fetch, and reads the answers", async () => {
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

    const { findings, measurements, complete } = await checkTracker({ url, periods: ["all", "week"] }, context);

    expect(seen).toEqual([
      { method: "GET", url: "/api/health", body: "" },
      { method: "GET", url: "/api/refresh?period=all", body: "" },
      { method: "GET", url: "/api/refresh?period=week", body: "" },
    ]);
    expect(findings.map((finding) => finding.kind)).toEqual(["tracker-stale", "tracker-stale"]);
    expect(measurements).toHaveLength(2);
    expect(complete).toBe(true);
  });

  it("reports a server that is not there as down", async () => {
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => {
      server.close(resolve);
    });

    const { findings } = await checkTracker({ url: `http://127.0.0.1:${String(port)}`, periods: ["all"] }, context);

    expect(summary(findings)).toEqual([
      ["tracker-down", "critical", `tracker/127.0.0.1:${String(port)}`, "GET /api/health: no answer: ECONNREFUSED"],
    ]);
  });
});

describe("GET-only guard on src/checks/tracker.ts", () => {
  /** Any HTTP method that is not GET, as a word, in any case: in code, in a string or in a comment. */
  const otherMethod = /\b(?:post|put|patch|delete)\b/gi;
  const methodLiteral = /method:\s*["'`]?([\w.]+)/g;
  /** Every place a request leaves the process. */
  const fetchCall = /\b(?:doFetch|fetch)\(/g;
  const pathLiteral = /["'`](\/\w[^"'`\s]*)["'`]/g;

  it("sends from one place, with the method spelled out as GET", () => {
    expect(source.match(fetchCall)).toEqual(["doFetch("]);
    expect([...source.matchAll(methodLiteral)].map((match) => match[1])).toEqual(["GET", "GET"]);
    expect(source).toContain('readonly method: "GET";');
  });

  it("names no other method anywhere in the file", () => {
    expect(source.match(otherMethod) ?? []).toEqual([]);
  });

  it("knows two paths, the health check and the cache metadata, and no admin path", () => {
    expect(TRACKER_ROUTES).toEqual({ health: "/api/health", refresh: "/api/refresh" });
    expect([...source.matchAll(pathLiteral)].map((match) => match[1])).toEqual(["/api/health", "/api/refresh"]);
    expect(source).not.toMatch(/admin/i);
  });

  it("never sends a body", () => {
    expect(source).not.toMatch(/\bbody\s*:/);
  });

  it("sends nothing but GET in any situation: up, down, slow, broken or with a history", async () => {
    const situations: (() => void)[] = [
      () => undefined,
      () => {
        api.health = { status: 503 };
      },
      () => {
        api.health = new Error("down");
      },
      () => {
        api.periods.all = { status: 500 };
        api.periods.week = cache(null, 0);
        api.periods.month = cache(hoursAgo(72), 10);
      },
    ];
    for (const arrange of situations) {
      api = fakeTracker();
      arrange();
      await check({ history: [measured("month", 5000, hoursAgo(0.5))] });
      expect(api.calls.length).toBeGreaterThan(0);
      expect(api.calls.filter((call) => (call.init.method as string) !== "GET")).toEqual([]);
      expect(requested().filter((request) => !ALLOWED_REQUEST.test(request))).toEqual([]);
    }
  });

  it("would catch a request that is not a GET, a third path and a second way out", () => {
    for (const line of ['method: "POST"', "method: 'put'", "fetch(url, { method: `PATCH` })", "// then DELETE the cache", "method: request.method"]) {
      const methods = [...line.matchAll(methodLiteral)].map((match) => match[1]);
      expect((line.match(otherMethod) ?? []).length + methods.filter((method) => method !== "GET").length, line).toBeGreaterThan(0);
    }
    expect([...'get(doFetch, origin, "/api/admin/rebuild")'.matchAll(pathLiteral)].map((match) => match[1])).toEqual(["/api/admin/rebuild"]);
    expect("await fetch(url)".match(fetchCall)).not.toBeNull();
    expect(ALLOWED_REQUEST.test("POST https://os.nstsdc.org/api/refresh?period=all")).toBe(false);
    expect(ALLOWED_REQUEST.test("GET https://os.nstsdc.org/api/admin/users")).toBe(false);
    expect(ALLOWED_REQUEST.test("GET https://os.nstsdc.org/api/refresh?period=all")).toBe(true);
  });
});

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import {
  createServer as createTcpServer,
  type AddressInfo,
  type Server as TcpServer,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  classifyResponse,
  nodeTlsProbe,
  p95,
  probeSites,
  siteSubject,
  TlsProbeError,
  type SiteCheckContext,
  type SiteFetch,
  type SiteMeasurement,
  type SiteProbeOptions,
  type SiteRequest,
  type TlsProbe,
  type TlsTarget,
} from "../../src/checks/sites.ts";
import { fingerprintOf, type Finding } from "../../src/findings.ts";

const OS = "https://os.nstsdc.org";
const CLUSTER = "https://cluster.nstsdc.org";
const MEMORY = "https://memory.airis.org.in";

const now = new Date("2026-12-19T20:00:00.000Z");
const timestamp = now.toISOString();
const DAY_MS = 86_400_000;

const context: SiteCheckContext = {
  now,
  thresholds: { siteTimeoutSeconds: 10, siteSlowP95Ms: 3000, certExpiryDays: 14 },
};

const cloudflare = { server: "cloudflare", "cf-ray": "8f1a2b3c4d5e6f70-BOM" };

/** What Cloudflare sends a client that is not a browser when a tunnel has no connector. */
const tunnelErrorText = "error code: 1033";

/** The same error as a browser gets it, cut down to the parts that carry the code. */
const tunnelErrorPage = `<!DOCTYPE html>
<html lang="en-US">
<head><title>Cloudflare Tunnel error | os.nstsdc.org | Cloudflare</title></head>
<body>
  <h1><span data-translate="error">Error</span>
    <span>1033</span></h1>
  <h2>Cloudflare Tunnel error</h2>
  <p>Error code: 1033</p>
</body>
</html>`;

/** A Cloudflare origin error page, cut down the same way. */
function originErrorPage(code: number, title: string): string {
  return `<!DOCTYPE html>
<html lang="en-US">
<head><title>os.nstsdc.org | ${String(code)}: ${title}</title></head>
<body>
  <h1><span class="cf-error-type">Error</span>
    <span class="cf-error-code">${String(code)}</span></h1>
  <a href="https://www.cloudflare.com/5xx-error-landing">Cloudflare</a>
</body>
</html>`;
}

function days(count: number): string {
  return new Date(now.getTime() + count * DAY_MS).toISOString();
}

/** An error the way `fetch` reports a network failure: a TypeError with the system error as its cause. */
function fetchFailed(code: string): TypeError {
  const cause = Object.assign(new Error(`connect ${code} 203.0.113.7:443`), { code });
  return new TypeError("fetch failed", { cause });
}

interface Answer {
  readonly status: number;
  readonly body?: string;
  readonly headers?: Record<string, string>;
  /** How far the fake clock moves while this answer arrives. */
  readonly latencyMs?: number;
}

/** An answer, a rejection, or a request that never settles. */
type Reply = Answer | Error | "hang";

interface FakeSites {
  readonly fetch: SiteFetch;
  readonly clock: () => number;
  readonly calls: { url: string; init: SiteRequest }[];
}

/** A fetch that plays each URL's replies in order. An unexpected request fails the test. */
function fakeSites(replies: Record<string, readonly Reply[]>): FakeSites {
  const queues = new Map(Object.entries(replies).map(([url, list]) => [url, [...list]]));
  const calls: FakeSites["calls"] = [];
  let time = 0;
  const fetch: SiteFetch = (url, init) => {
    calls.push({ url, init });
    const reply = queues.get(url)?.shift();
    if (reply === undefined) {
      return Promise.reject(new Error(`unexpected request to ${url}`));
    }
    if (reply === "hang") {
      return new Promise(() => undefined);
    }
    if (reply instanceof Error) {
      return Promise.reject(reply);
    }
    time += reply.latencyMs ?? 120;
    return Promise.resolve(new Response(reply.body ?? "ok", { status: reply.status, headers: reply.headers ?? {} }));
  };
  return { fetch, clock: () => time, calls };
}

interface FakeTls {
  readonly probe: TlsProbe;
  readonly targets: TlsTarget[];
}

/** A TLS probe that answers by host: a `validTo`, or an error to reject with. Other hosts have 60 days left. */
function fakeTls(byHost: Record<string, string | Error> = {}): FakeTls {
  const targets: TlsTarget[] = [];
  const probe: TlsProbe = (target) => {
    targets.push(target);
    const answer = byHost[target.host] ?? days(60);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ validTo: answer });
  };
  return { probe, targets };
}

interface Run {
  readonly findings: Finding[];
  readonly measurements: SiteMeasurement[];
  readonly calls: FakeSites["calls"];
  readonly targets: TlsTarget[];
}

interface RunOptions {
  readonly tls?: Record<string, string | Error>;
  readonly context?: SiteCheckContext;
  readonly options?: SiteProbeOptions;
}

/** Probes the URLs that have replies, with the fakes and no pause before the retry. */
async function run(replies: Record<string, readonly Reply[]>, extra: RunOptions = {}): Promise<Run> {
  const sites = fakeSites(replies);
  const tls = fakeTls(extra.tls);
  const result = await probeSites(Object.keys(replies), extra.context ?? context, {
    fetch: sites.fetch,
    clock: sites.clock,
    tlsProbe: tls.probe,
    retryDelayMs: 0,
    ...extra.options,
  });
  return { ...result, calls: sites.calls, targets: tls.targets };
}

/** The parts of a Finding a rule decides, without the fingerprint and firstSeen every Finding shares. */
function summary(findings: readonly Finding[]): [kind: string, severity: string, subject: string, detail: string][] {
  return findings.map(({ kind, severity, subject, detail }) => [kind, severity, subject, detail]);
}

function headers(values: Record<string, string> = {}): Headers {
  return new Headers(values);
}

describe("classifyResponse", () => {
  it.each([200, 204, 301, 401, 404, 499])("finds nothing wrong with HTTP %d", (status) => {
    expect(classifyResponse(status, headers(cloudflare), tunnelErrorText)).toBeUndefined();
  });

  const tunnelDown = "HTTP 530, Cloudflare error 1033: the tunnel has no connected cloudflared";

  it.each<[string, number, Record<string, string>, string, string, string]>([
    ["a 530 with the plain 1033 body", 530, cloudflare, tunnelErrorText, "tunnel-down", tunnelDown],
    ["a 530 with the 1033 page and no Cloudflare header", 530, {}, tunnelErrorPage, "tunnel-down", tunnelDown],
    ["a 530 with the plain 1033 body and no header", 530, {}, tunnelErrorText, "tunnel-down", tunnelDown],
    [
      "a 530 with another Cloudflare error",
      530,
      cloudflare,
      "error code: 1016",
      "tunnel-down",
      "HTTP 530, Cloudflare error 1016: Cloudflare cannot reach the origin",
    ],
    ["a 530 with an empty body", 530, cloudflare, "", "tunnel-down", "HTTP 530: Cloudflare cannot reach the origin"],
    [
      "a 1033 page under another status",
      502,
      cloudflare,
      tunnelErrorPage,
      "tunnel-down",
      "HTTP 502, Cloudflare error 1033: the tunnel has no connected cloudflared",
    ],
    [
      "Traefik's 503 for a service with no ready pod",
      503,
      {},
      "no available server\n",
      "no-backend",
      'HTTP 503 "no available server": Traefik has no ready pod behind this route',
    ],
    ["any other 503", 503, {}, "Service Unavailable", "site-error", "HTTP 503"],
    ["a 500", 500, {}, "Internal Server Error", "site-error", "HTTP 500"],
    ["a 502 that Cloudflare passes on", 502, cloudflare, "Bad Gateway", "site-error", "HTTP 502"],
    [
      "a Cloudflare 522, by its headers",
      522,
      cloudflare,
      "",
      "site-error",
      "HTTP 522 from Cloudflare: the connection to the origin timed out",
    ],
    [
      "a Cloudflare 521, by its page",
      521,
      {},
      originErrorPage(521, "Web server is down"),
      "site-error",
      "HTTP 521 from Cloudflare: the origin refused the connection",
    ],
    ["a Cloudflare 527, which has no meaning listed", 527, cloudflare, "", "site-error", "HTTP 527"],
    ["a 522 that nothing ties to Cloudflare", 522, {}, "", "site-error", "HTTP 522"],
    [
      "an application error that only looks like a Cloudflare code",
      500,
      {},
      "Error 1033: connection lost",
      "site-error",
      "HTTP 500",
    ],
    [
      "a code beyond the part of the body that is searched",
      502,
      cloudflare,
      `${" ".repeat(70_000)}${tunnelErrorText}`,
      "site-error",
      "HTTP 502",
    ],
  ])("reads %s", (_name, status, headerValues, body, kind, detail) => {
    expect(classifyResponse(status, headers(headerValues), body)).toEqual({ kind, detail });
  });
});

describe("siteSubject", () => {
  it.each([
    ["https://os.nstsdc.org", "site/os.nstsdc.org"],
    ["https://os.nstsdc.org/", "site/os.nstsdc.org"],
    ["https://os.nstsdc.org/api/health", "site/os.nstsdc.org/api/health"],
    ["https://os.nstsdc.org/?period=week", "site/os.nstsdc.org?period=week"],
    ["http://cluster.nstsdc.org:8080/", "site/cluster.nstsdc.org:8080"],
    ["not a url", "site/not a url"],
  ])("files %s under %s", (url, subject) => {
    expect(siteSubject(url)).toBe(subject);
  });
});

describe("p95", () => {
  it("has no value for no samples", () => {
    expect(p95([])).toBeUndefined();
  });

  it("is the largest of fewer than 20 samples", () => {
    expect(p95([300])).toBe(300);
    expect(p95([300, 9000, 200, 250, 100])).toBe(9000);
  });

  it("leaves one outlier in 20 out, and five in 100", () => {
    const twenty = [9000, ...Array.from({ length: 19 }, (_unused, index) => 100 + index)];
    const hundred = Array.from({ length: 100 }, (_unused, index) => 100 - index);

    expect(p95(twenty)).toBe(118);
    expect(p95(hundred)).toBe(95);
  });

  it("does not reorder its input", () => {
    const values = [3, 1, 2];

    p95(values);

    expect(values).toEqual([3, 1, 2]);
  });
});

describe("probeSites", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks a healthy site once and reports nothing", async () => {
    const { findings, measurements, calls } = await run({ [OS]: [{ status: 200, latencyMs: 180 }] });

    expect(findings).toEqual([]);
    expect(measurements).toEqual([{ url: OS, timestamp, status: 200, latencyMs: 180, tlsDaysLeft: 60, ok: true }]);
    expect(calls).toHaveLength(1);
  });

  it("reports the Cloudflare 1033 that os.nstsdc.org answered with as tunnel-down", async () => {
    const reply = { status: 530, headers: cloudflare, body: tunnelErrorPage, latencyMs: 40 };
    const { findings, measurements, calls } = await run({ [OS]: [reply, reply] });

    expect(findings).toEqual([
      {
        fingerprint: fingerprintOf("sites", "tunnel-down", "site/os.nstsdc.org"),
        cluster: "sites",
        kind: "tunnel-down",
        severity: "critical",
        subject: "site/os.nstsdc.org",
        detail: "HTTP 530, Cloudflare error 1033: the tunnel has no connected cloudflared; retried once",
        firstSeen: timestamp,
      },
    ]);
    expect(measurements).toEqual([{ url: OS, timestamp, status: 530, latencyMs: 40, tlsDaysLeft: 60, ok: false }]);
    expect(calls).toHaveLength(2);
  });

  it("reports the Traefik 503 that memory.airis.org.in answered with as no-backend", async () => {
    const reply = { status: 503, body: "no available server\n", latencyMs: 15 };
    const { findings, measurements } = await run({ [MEMORY]: [reply, reply] });

    expect(summary(findings)).toEqual([
      [
        "no-backend",
        "critical",
        "site/memory.airis.org.in",
        'HTTP 503 "no available server": Traefik has no ready pod behind this route; retried once',
      ],
    ]);
    expect(measurements).toEqual([{ url: MEMORY, timestamp, status: 503, latencyMs: 15, tlsDaysLeft: 60, ok: false }]);
  });

  it("reports any other 5xx as site-error, and says what a Cloudflare 52x means", async () => {
    const badGateway = { status: 502, body: "Bad Gateway" };
    const timedOut = { status: 522, headers: cloudflare, body: originErrorPage(522, "Connection timed out") };
    const { findings } = await run({ [OS]: [badGateway, badGateway], [CLUSTER]: [timedOut, timedOut] });

    expect(summary(findings)).toEqual([
      ["site-error", "critical", "site/os.nstsdc.org", "HTTP 502; retried once"],
      [
        "site-error",
        "critical",
        "site/cluster.nstsdc.org",
        "HTTP 522 from Cloudflare: the connection to the origin timed out; retried once",
      ],
    ]);
  });

  it("reports a site that does not answer as site-down, by the error's code and not its message", async () => {
    const refused = fetchFailed("ECONNREFUSED");
    const { findings, measurements } = await run({ [OS]: [refused, refused] });

    expect(summary(findings)).toEqual([
      ["site-down", "critical", "site/os.nstsdc.org", "no answer: ECONNREFUSED; retried once"],
    ]);
    expect(measurements).toEqual([{ url: OS, timestamp, status: null, latencyMs: null, tlsDaysLeft: 60, ok: false }]);
  });

  it("names an error that has no code", async () => {
    const { findings } = await run({ [OS]: [new RangeError("bad"), new RangeError("bad")] });

    expect(findings.map(({ detail }) => detail)).toEqual(["no answer: RangeError; retried once"]);
  });

  it("gives up on a request that does not answer within the timeout, and aborts it", async () => {
    const impatient = { ...context, thresholds: { ...context.thresholds, siteTimeoutSeconds: 0.02 } };
    const { findings, measurements, calls } = await run({ [OS]: ["hang", "hang"] }, { context: impatient });

    expect(summary(findings)).toEqual([
      ["site-down", "critical", "site/os.nstsdc.org", "no answer: timeout after 0.02 s; retried once"],
    ]);
    expect(measurements).toEqual([{ url: OS, timestamp, status: null, latencyMs: null, tlsDaysLeft: 60, ok: false }]);
    expect(calls.map(({ init }) => init.signal.aborted)).toEqual([true, true]);
  });

  it("counts a body that never ends as no answer", async () => {
    const impatient = { ...context, thresholds: { ...context.thresholds, siteTimeoutSeconds: 0.02 } };
    const stalled: SiteFetch = () =>
      Promise.resolve({ status: 200, headers: headers(), text: () => new Promise<string>(() => undefined) });
    const { findings } = await run({ [OS]: [] }, { context: impatient, options: { fetch: stalled } });

    expect(findings.map(({ kind, detail }) => [kind, detail])).toEqual([
      ["site-down", "no answer: timeout after 0.02 s; retried once"],
    ]);
  });

  it.each<[string, Reply]>([
    ["a network error", fetchFailed("ECONNRESET")],
    ["a 503", { status: 503, body: "no available server" }],
    ["a Cloudflare 530", { status: 530, headers: cloudflare, body: tunnelErrorText }],
  ])("retries once after %s and takes the second answer", async (_name, first) => {
    const { findings, measurements, calls } = await run({ [OS]: [first, { status: 200, latencyMs: 90 }] });

    expect(findings).toEqual([]);
    expect(measurements).toEqual([{ url: OS, timestamp, status: 200, latencyMs: 90, tlsDaysLeft: 60, ok: true }]);
    expect(calls).toHaveLength(2);
  });

  it("reports the second attempt when both fail, and never asks a third time", async () => {
    const noBackend = { status: 503, body: "no available server" };
    const { findings, measurements, calls } = await run({
      [OS]: [fetchFailed("ETIMEDOUT"), noBackend, { status: 200 }],
    });

    expect(findings.map(({ kind }) => kind)).toEqual(["no-backend"]);
    expect(measurements.map(({ status, ok }) => [status, ok])).toEqual([[503, false]]);
    expect(calls).toHaveLength(2);
  });

  it("takes a 4xx for an answer: no retry, no finding, and the site counts as up", async () => {
    const { findings, measurements, calls } = await run({ [OS]: [{ status: 404 }] });

    expect(findings).toEqual([]);
    expect(measurements.map(({ status, ok }) => [status, ok])).toEqual([[404, true]]);
    expect(calls).toHaveLength(1);
  });

  it("waits a second before the retry", async () => {
    vi.useFakeTimers();
    const sites = fakeSites({ [OS]: [fetchFailed("ECONNRESET"), { status: 200 }] });
    const probing = probeSites([OS], context, { fetch: sites.fetch, clock: sites.clock, tlsProbe: fakeTls().probe });

    await vi.advanceTimersByTimeAsync(999);
    expect(sites.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(sites.calls).toHaveLength(2);
    expect((await probing).findings).toEqual([]);
  });

  it("sends GET and nothing else", async () => {
    const failing = { status: 500 };
    const { calls } = await run({ [OS]: [failing, failing], [MEMORY]: [{ status: 200 }] });

    expect(calls).toHaveLength(3);
    for (const { init } of calls) {
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("follow");
      expect(init.headers["user-agent"]).toBe("nst-night-shift (site prober)");
    }
  });

  it("probes every URL and keeps their order", async () => {
    const tunnel = { status: 530, headers: cloudflare, body: tunnelErrorText };
    const noBackend = { status: 503, body: "no available server" };
    const { findings, measurements } = await run({
      [OS]: [tunnel, tunnel],
      [CLUSTER]: [{ status: 200 }],
      [MEMORY]: [noBackend, noBackend],
    });

    expect(findings.map(({ kind, subject }) => [kind, subject])).toEqual([
      ["tunnel-down", "site/os.nstsdc.org"],
      ["no-backend", "site/memory.airis.org.in"],
    ]);
    expect(measurements.map(({ url, status, ok }) => [url, status, ok])).toEqual([
      [OS, 530, false],
      [CLUSTER, 200, true],
      [MEMORY, 503, false],
    ]);
  });

  it("turns a fetch that throws into site-down instead of rejecting", async () => {
    const broken: SiteFetch = () => {
      throw new Error("boom");
    };
    const { findings } = await run({ [OS]: [] }, { options: { fetch: broken } });

    expect(findings.map(({ kind, detail }) => [kind, detail])).toEqual([
      ["site-down", "no answer: Error; retried once"],
    ]);
  });

  it("reports a URL that cannot be parsed as down, and asks for no certificate", async () => {
    const invalid = Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL" });
    const { findings, measurements, targets } = await run({ "not a url": [invalid, invalid] });

    expect(summary(findings)).toEqual([
      ["site-down", "critical", "site/not a url", "no answer: ERR_INVALID_URL; retried once"],
    ]);
    expect(measurements.map(({ tlsDaysLeft }) => tlsDaysLeft)).toEqual([null]);
    expect(targets).toEqual([]);
  });

  describe("slow", () => {
    /** One earlier measurement per latency, half an hour apart, the oldest first. Null is a probe with no answer. */
    function earlier(url: string, latencies: readonly (number | null)[]): SiteMeasurement[] {
      return latencies.map((latencyMs, index) => ({
        url,
        timestamp: new Date(now.getTime() - (latencies.length - index) * 1_800_000).toISOString(),
        status: latencyMs === null ? null : 200,
        latencyMs,
        tlsDaysLeft: 60,
        ok: latencyMs !== null,
      }));
    }

    async function slowFindings(history: SiteMeasurement[], reply: Reply, limit = 3000): Promise<Finding[]> {
      const thresholds = { ...context.thresholds, siteSlowP95Ms: limit };
      const replies = { [OS]: [reply, reply] };
      return (await run(replies, { context: { now, thresholds, history } })).findings;
    }

    it("reports a site whose p95 latency is over the threshold", async () => {
      const findings = await slowFindings(earlier(OS, [3200, 3400, 3100, 3900]), { status: 200, latencyMs: 3500 });

      expect(findings).toEqual([
        {
          fingerprint: fingerprintOf("sites", "slow", "site/os.nstsdc.org"),
          cluster: "sites",
          kind: "slow",
          severity: "warning",
          subject: "site/os.nstsdc.org",
          detail: "p95 latency 3900 ms over the last 5 probes (threshold 3000 ms); this probe took 3500 ms",
          firstSeen: timestamp,
        },
      ]);
    });

    it("takes the threshold from the config", async () => {
      const history = earlier(OS, [3200, 3400, 3100, 3900]);

      expect(await slowFindings(history, { status: 200, latencyMs: 3500 }, 3900)).toEqual([]);
      expect(await slowFindings(history, { status: 200, latencyMs: 3500 }, 3899)).toHaveLength(1);
    });

    it("does not fire on fewer than 5 samples, so never without a history", async () => {
      const slow = { status: 200, latencyMs: 9000 };

      expect(await slowFindings([], slow)).toEqual([]);
      expect(await slowFindings(earlier(OS, [9000, 9000, 9000]), slow)).toEqual([]);
      expect(await slowFindings(earlier(OS, [9000, 9000, 9000, 9000]), slow)).toHaveLength(1);
    });

    it("takes one slow answer in twenty for an outlier, and two for a slow site", async () => {
      const fast = Array.from({ length: 18 }, () => 200);
      const now200 = { status: 200, latencyMs: 200 };

      expect(await slowFindings(earlier(OS, [9000, ...fast]), now200)).toEqual([]);
      expect(summary(await slowFindings(earlier(OS, [9000, 8000, ...fast.slice(1)]), now200))).toEqual([
        [
          "slow",
          "warning",
          "site/os.nstsdc.org",
          "p95 latency 8000 ms over the last 20 probes (threshold 3000 ms); this probe took 200 ms",
        ],
      ]);
    });

    it("looks at the newest 20 samples, whatever order the history comes in", async () => {
      const old = Array.from({ length: 10 }, () => 9000);
      const recent = Array.from({ length: 19 }, () => 200);
      const history = earlier(OS, [...old, ...recent]).reverse();

      expect(await slowFindings(history, { status: 200, latencyMs: 200 })).toEqual([]);
    });

    it("counts only the good probes of the same URL", async () => {
      const history = [
        ...earlier(MEMORY, [9000, 9000, 9000, 9000, 9000, 9000]),
        ...earlier(OS, [9000, 9000, 9000, 9000, 9000, 9000]).map((measurement) => ({
          ...measurement,
          status: 503,
          ok: false,
        })),
        ...earlier(OS, [null, 200, 200, 200, 200]),
      ];

      expect(await slowFindings(history, { status: 200, latencyMs: 200 })).toEqual([]);
    });

    it("does not call a site slow while it is down", async () => {
      const history = earlier(OS, [9000, 9000, 9000, 9000, 9000, 9000]);
      const findings = await slowFindings(history, { status: 503, body: "no available server", latencyMs: 9000 });

      expect(findings.map(({ kind }) => kind)).toEqual(["no-backend"]);
    });
  });

  describe("TLS", () => {
    const healthy = { [OS]: [{ status: 200 }] };

    it("reports a certificate with under 14 days left", async () => {
      const { findings, measurements, targets } = await run(healthy, { tls: { "os.nstsdc.org": days(10.5) } });

      expect(findings).toEqual([
        {
          fingerprint: fingerprintOf("sites", "tls-expiring", "tls/os.nstsdc.org"),
          cluster: "sites",
          kind: "tls-expiring",
          severity: "warning",
          subject: "tls/os.nstsdc.org",
          detail: "the certificate expires in 10 days (2026-12-30T08:00:00.000Z)",
          firstSeen: timestamp,
        },
      ]);
      expect(measurements).toEqual([{ url: OS, timestamp, status: 200, latencyMs: 120, tlsDaysLeft: 10, ok: true }]);
      expect(targets).toEqual([{ host: "os.nstsdc.org", port: 443, timeoutMs: 10_000 }]);
    });

    it("draws the line at exactly 14 days", async () => {
      const atTheLine = await run(healthy, { tls: { "os.nstsdc.org": days(14) } });
      const justUnder = await run(healthy, { tls: { "os.nstsdc.org": days(14 - 1 / 86_400) } });

      expect(atTheLine.findings).toEqual([]);
      expect(atTheLine.measurements.map(({ tlsDaysLeft }) => tlsDaysLeft)).toEqual([14]);
      expect(justUnder.findings.map(({ kind, detail }) => [kind, detail])).toEqual([
        ["tls-expiring", "the certificate expires in 13 days (2027-01-02T19:59:59.000Z)"],
      ]);
    });

    it("takes the threshold from the config", async () => {
      const thresholds = { ...context.thresholds, certExpiryDays: 30 };
      const { findings } = await run(healthy, { tls: { "os.nstsdc.org": days(20) }, context: { now, thresholds } });

      expect(findings.map(({ detail }) => detail)).toEqual([
        "the certificate expires in 20 days (2027-01-08T20:00:00.000Z)",
      ]);
    });

    it("is critical once the certificate has expired", async () => {
      const { findings, measurements } = await run(healthy, { tls: { "os.nstsdc.org": days(-2.5) } });

      expect(summary(findings)).toEqual([
        [
          "tls-expiring",
          "critical",
          "tls/os.nstsdc.org",
          "the certificate expired 2 days ago (2026-12-17T08:00:00.000Z)",
        ],
      ]);
      expect(measurements.map(({ tlsDaysLeft }) => tlsDaysLeft)).toEqual([-3]);
    });

    it("reads a handshake refused for an expired certificate as expired, next to the site being down", async () => {
      const expired = fetchFailed("CERT_HAS_EXPIRED");
      const { findings, measurements } = await run(
        { [OS]: [expired, expired] },
        { tls: { "os.nstsdc.org": new TlsProbeError("CERT_HAS_EXPIRED") } },
      );

      expect(summary(findings)).toEqual([
        ["site-down", "critical", "site/os.nstsdc.org", "no answer: CERT_HAS_EXPIRED; retried once"],
        [
          "tls-expiring",
          "critical",
          "tls/os.nstsdc.org",
          "the certificate has expired (the TLS handshake fails with CERT_HAS_EXPIRED)",
        ],
      ]);
      expect(measurements.map(({ tlsDaysLeft }) => tlsDaysLeft)).toEqual([null]);
    });

    it.each<[string, string | Error]>([
      ["a probe that timed out", new TlsProbeError("timeout after 10 s")],
      ["a probe that failed with some other error", Object.assign(new Error("reset"), { code: "ECONNRESET" })],
      ["a date that does not parse", "soon"],
    ])("leaves the days unknown after %s, and reports nothing", async (_name, answer) => {
      const { findings, measurements } = await run(healthy, { tls: { "os.nstsdc.org": answer } });

      expect(findings).toEqual([]);
      expect(measurements).toEqual([{ url: OS, timestamp, status: 200, latencyMs: 120, tlsDaysLeft: null, ok: true }]);
    });

    it("survives a probe that throws", async () => {
      const broken: TlsProbe = () => {
        throw new Error("boom");
      };
      const { findings, measurements } = await run(healthy, { options: { tlsProbe: broken } });

      expect(findings).toEqual([]);
      expect(measurements.map(({ tlsDaysLeft, ok }) => [tlsDaysLeft, ok])).toEqual([[null, true]]);
    });

    it("asks for no certificate on an http URL", async () => {
      const { measurements, targets } = await run({ "http://cluster.nstsdc.org": [{ status: 200 }] });

      expect(measurements.map(({ tlsDaysLeft }) => tlsDaysLeft)).toEqual([null]);
      expect(targets).toEqual([]);
    });

    it("reads a host's certificate once, however many of its URLs are probed", async () => {
      const { findings, measurements, targets } = await run(
        { [OS]: [{ status: 200 }], [`${OS}/api/health`]: [{ status: 200 }] },
        { tls: { "os.nstsdc.org": days(3) } },
      );

      expect(targets).toHaveLength(1);
      expect(findings.map(({ kind, subject }) => [kind, subject])).toEqual([["tls-expiring", "tls/os.nstsdc.org"]]);
      expect(measurements.map(({ tlsDaysLeft }) => tlsDaysLeft)).toEqual([3, 3]);
    });

    it("uses the URL's port, and unwraps an IPv6 address", async () => {
      const { findings, targets } = await run(
        { "https://cluster.nstsdc.org:8443/": [{ status: 200 }], "https://[2001:db8::1]/": [{ status: 200 }] },
        { tls: { "cluster.nstsdc.org": days(1) } },
      );

      expect(targets).toEqual([
        { host: "cluster.nstsdc.org", port: 8443, timeoutMs: 10_000 },
        { host: "2001:db8::1", port: 443, timeoutMs: 10_000 },
      ]);
      expect(findings.map(({ subject, detail }) => [subject, detail])).toEqual([
        ["tls/cluster.nstsdc.org:8443", "the certificate expires in 1 day (2026-12-20T20:00:00.000Z)"],
      ]);
    });
  });
});

/** A port on this machine that nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await stop(server);
  return port;
}

function stop(server: HttpServer | TcpServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

describe("probeSites with the real fetch, against a server on this machine", () => {
  let server: HttpServer;
  let base: string;
  const requests: string[] = [];

  beforeAll(async () => {
    server = createHttpServer((request, response) => {
      requests.push(`${request.method ?? ""} ${request.url ?? ""}`);
      if (request.url === "/tunnel") {
        response.writeHead(530, { server: "cloudflare", "content-type": "text/plain" });
        response.end(tunnelErrorText);
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<h1>ok</h1>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await stop(server);
  });

  it("measures a site that answers and reads a Cloudflare error from one that does not", async () => {
    const { findings, measurements } = await probeSites([`${base}/`, `${base}/tunnel`], context, { retryDelayMs: 0 });

    expect(summary(findings)).toEqual([
      [
        "tunnel-down",
        "critical",
        `site/${new URL(base).host}/tunnel`,
        "HTTP 530, Cloudflare error 1033: the tunnel has no connected cloudflared; retried once",
      ],
    ]);
    expect(measurements).toEqual([
      { url: `${base}/`, timestamp, status: 200, latencyMs: expect.any(Number) as number, tlsDaysLeft: null, ok: true },
      {
        url: `${base}/tunnel`,
        timestamp,
        status: 530,
        latencyMs: expect.any(Number) as number,
        tlsDaysLeft: null,
        ok: false,
      },
    ]);
    expect(requests.toSorted()).toEqual(["GET /", "GET /tunnel", "GET /tunnel"]);
  });

  it("reports a refused connection as site-down", async () => {
    const url = `http://127.0.0.1:${String(await closedPort())}/`;
    const { findings, measurements } = await probeSites([url], context, { retryDelayMs: 0 });

    expect(findings.map(({ kind, detail }) => [kind, detail])).toEqual([
      ["site-down", "no answer: ECONNREFUSED; retried once"],
    ]);
    expect(measurements).toEqual([{ url, timestamp, status: null, latencyMs: null, tlsDaysLeft: null, ok: false }]);
  });
});

describe("nodeTlsProbe", () => {
  it("reports a refused connection by its code", async () => {
    const probing = nodeTlsProbe()({ host: "127.0.0.1", port: await closedPort(), timeoutMs: 5000 });

    await expect(probing).rejects.toBeInstanceOf(TlsProbeError);
    await expect(probing).rejects.toMatchObject({ reason: "ECONNREFUSED", message: "TLS probe failed: ECONNREFUSED" });
  });

  it("gives up after the timeout on a server that never starts the handshake", async () => {
    const held: Socket[] = [];
    const silent = createTcpServer((socket) => held.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as AddressInfo;

    try {
      await expect(nodeTlsProbe()({ host: "127.0.0.1", port, timeoutMs: 50 })).rejects.toMatchObject({
        name: "TlsProbeError",
        reason: "timeout after 0.05 s",
      });
    } finally {
      for (const socket of held) {
        socket.destroy();
      }
      await stop(silent);
    }
  });

  // The handshake itself needs a certificate, and a throwaway one needs openssl to make it.
  const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

  describe.skipIf(!hasOpenssl)("against a TLS server on this machine", () => {
    let dir: string;
    let certificate: string;
    let server: TcpServer;
    let port: number;

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), "night-shift-tls-"));
      const keyPath = join(dir, "key.pem");
      const certificatePath = join(dir, "cert.pem");
      // Self-signed, for localhost, valid for 10 days. The key never leaves the temp dir.
      execFileSync(
        "openssl",
        ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-days", "10"].concat(
          ["-keyout", keyPath],
          ["-out", certificatePath],
        ),
        { stdio: "ignore" },
      );
      certificate = readFileSync(certificatePath, "utf8");
      server = createTlsServer({ key: readFileSync(keyPath), cert: certificate });
      await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
      port = (server.address() as AddressInfo).port;
    });

    afterAll(async () => {
      await stop(server);
      rmSync(dir, { recursive: true, force: true });
    });

    it("reads when the server's certificate expires", async () => {
      const { validTo } = await nodeTlsProbe({ ca: certificate })({ host: "localhost", port, timeoutMs: 5000 });
      const daysLeft = (Date.parse(validTo) - Date.now()) / DAY_MS;

      expect(validTo).toBe(new Date(validTo).toISOString());
      expect(daysLeft).toBeGreaterThan(9.9);
      expect(daysLeft).toBeLessThanOrEqual(10);
    });

    it("refuses a certificate it cannot verify, by the code of the refusal", async () => {
      const probing = nodeTlsProbe()({ host: "localhost", port, timeoutMs: 5000 });

      await expect(probing).rejects.toMatchObject({ name: "TlsProbeError", reason: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    });

    it("feeds probeSites: 10 days left is a tls-expiring warning", async () => {
      const url = `https://localhost:${String(port)}/`;
      const sites = fakeSites({ [url]: [{ status: 200 }] });
      const { findings, measurements } = await probeSites(
        [url],
        { now: new Date(), thresholds: context.thresholds },
        { fetch: sites.fetch, clock: sites.clock, tlsProbe: nodeTlsProbe({ ca: certificate }) },
      );

      expect(findings.map(({ kind, severity, subject }) => [kind, severity, subject])).toEqual([
        ["tls-expiring", "warning", `tls/localhost:${String(port)}`],
      ]);
      expect(findings[0]?.detail).toMatch(/^the certificate expires in 9 days \(/);
      expect(measurements.map(({ tlsDaysLeft, ok }) => [tlsDaysLeft, ok])).toEqual([[9, true]]);
    });
  });
});

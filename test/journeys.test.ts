import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diagnose, locatorFromConfig } from "../src/agents/diagnostician.ts";
import { podPressure } from "../src/checks/pod-pressure.ts";
import type { DeployRef } from "../src/deploy-state.ts";
import { makeFinding } from "../src/findings.ts";
import { buildCrew } from "../src/crew.ts";
import {
  HostGate,
  journeyLines,
  journeyStats,
  percentile,
  readJourneys,
  sampleJourney,
  slowRequestFindings,
  slowestHour,
  type JourneyFetch,
  type JourneySample,
} from "../src/journeys.ts";
import { readPulse, startPulse } from "../src/pulse.ts";
import { newTick } from "../src/ticks.ts";
import type { RawPod, RawPodUsage } from "../src/tools/k8s.ts";
import { fakeWorld, T0 } from "./helpers/fake-world.ts";

const NOW = new Date(T0);
const home = { name: "tracker-home", url: "https://os.nstsdc.org/", cluster: "pune", everySeconds: 60, warnMs: 3000, critMs: 10_000 };

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-journeys-"));
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

/** One sample per minute for `minutes`, the newest one minute ago, each taking `ms(minutesAgo)` ms in all. */
function samples(journey: string, minutes: number, ms: (minutesAgo: number) => number | "timeout", ttfb = 100): JourneySample[] {
  return Array.from({ length: minutes }, (_, index) => {
    const minutesAgo = minutes - index;
    const took = ms(minutesAgo);
    const ts = new Date(T0 - minutesAgo * 60_000).toISOString();
    return took === "timeout"
      ? { journey, ts, status: null, ms: 10_000, ttfbMs: null, timedOut: true as const }
      : { journey, ts, status: 200, ms: took, ttfbMs: Math.min(ttfb, took) };
  });
}

describe("sampleJourney", () => {
  it("sends one GET with the User-Agent and no cookies, and times the first byte and the whole body", async () => {
    let now = 1000;
    const seen: { url: string; method: string; headers: Record<string, string> }[] = [];
    const fetchJourney: JourneyFetch = (url, init) => {
      seen.push({ url, method: init.method, headers: init.headers });
      now += 300;
      return Promise.resolve({
        status: 200,
        arrayBuffer: () => {
          now += 900;
          return Promise.resolve(new ArrayBuffer(0));
        },
      });
    };

    const sample = await sampleJourney(home, { fetch: fetchJourney, clock: () => now });

    expect(sample).toEqual({ journey: "tracker-home", ts: new Date(1000).toISOString(), status: 200, ms: 1200, ttfbMs: 300 });
    expect(seen).toEqual([{ url: "https://os.nstsdc.org/", method: "GET", headers: { "user-agent": "nst-night-shift" } }]);
  });

  it("records a request that is cut at critMs as timed out, and a refusal as no time at all", async () => {
    const hung: JourneyFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    const cut = await sampleJourney({ ...home, critMs: 20 }, { fetch: hung });
    const refused = await sampleJourney(home, { fetch: () => Promise.reject(new Error("ECONNREFUSED")) });

    expect(cut).toMatchObject({ status: null, timedOut: true, ttfbMs: null });
    expect(cut.ms).toBeGreaterThanOrEqual(20);
    expect(refused).toMatchObject({ status: null, ms: null, ttfbMs: null });
    expect(refused).not.toHaveProperty("timedOut");
  });
});

describe("HostGate", () => {
  it("runs the requests of one host one at a time, and other hosts at the same time", async () => {
    const gate = new HostGate();
    const running = new Map<string, number>();
    const most = new Map<string, number>();
    const work = (url: string) => async (): Promise<void> => {
      const host = new URL(url).host;
      running.set(host, (running.get(host) ?? 0) + 1);
      most.set(host, Math.max(most.get(host) ?? 0, running.get(host) ?? 0));
      await new Promise((resolve) => setTimeout(resolve, 10));
      running.set(host, (running.get(host) ?? 1) - 1);
    };
    const urls = ["https://a.example/1", "https://a.example/2", "https://a.example/3", "https://b.example/1"];

    const started = Promise.all(urls.map((url) => gate.run(url, work(url))));
    await new Promise((resolve) => setTimeout(resolve, 3));
    const both = (running.get("a.example") ?? 0) + (running.get("b.example") ?? 0);
    await started;

    expect(most.get("a.example")).toBe(1);
    expect(both).toBe(2);
  });
});

describe("journeyStats and slowRequestFindings", () => {
  it("takes p50, p95 and max by nearest rank, counts the samples over warnMs, and leaves out a failed connection", () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    const list: JourneySample[] = [...samples("tracker-home", 20, (ago) => (ago === 1 ? 4000 : 200)), { journey: "tracker-home", ts: NOW.toISOString(), status: null, ms: null, ttfbMs: null }];

    expect(journeyStats(list, home)).toMatchObject({ samples: 20, p50: 200, p95: 200, max: 4000, over: 1, timedOut: 0 });
    expect(journeyStats([], home)).toBeUndefined();
  });

  it("files nothing for a quick journey, or for one or two slow samples among many", () => {
    expect(slowRequestFindings(samples("tracker-home", 30, () => 300), [home], NOW)).toEqual([]);
    // One slow sample of 30 is above the 95th percentile; two of 60 are too.
    expect(slowRequestFindings(samples("tracker-home", 30, (ago) => (ago === 1 ? 3500 : 300)), [home], NOW)).toEqual([]);
    expect(slowRequestFindings(samples("tracker-home", 60, (ago) => (ago <= 2 ? 3500 : 300)), [home], NOW)).toEqual([]);
    expect(slowRequestFindings([], [home], NOW)).toEqual([]);
  });

  it("warns for three samples over warnMs, with the times and where they went (server work)", () => {
    const [found, ...rest] = slowRequestFindings(samples("tracker-home", 60, (ago) => (ago <= 3 ? 3500 : 300), 3200), [home], NOW);

    expect(rest).toEqual([]);
    expect(found).toMatchObject({ cluster: "sites", kind: "slow-request", severity: "warning", subject: "host/os.nstsdc.org" });
    expect(found?.detail).toBe(
      [
        "1 of 1 journeys are slow; the worst is tracker-home at p95 300 ms: time to first byte p95 300 ms of 300 ms in all: the server is slow to start answering (server work)",
        "journey | p50 | p95 | max | over limit",
        "tracker-home | 300 ms | 300 ms | 3500 ms | 3 of 60 (over 3000 ms)",
      ].join("\n"),
    );
  });

  it("warns for a p95 over warnMs, and says a fast first byte with a slow total is a big page or the network", () => {
    const [found] = slowRequestFindings(samples("tracker-home", 10, () => 4000, 150), [home], NOW);

    expect(found?.severity).toBe("warning");
    expect(found?.detail).toContain("tracker-home | 4000 ms | 4000 ms | 4000 ms");
    expect(found?.detail).toContain("at p95 4000 ms");
    expect(found?.detail).toContain("the first byte is fast and the rest is slow (a big page or the network)");
  });

  it("is critical for a p95 over critMs, and for any sample that timed out", () => {
    const slow = slowRequestFindings(samples("tracker-home", 10, () => 12_000), [home], NOW)[0];
    const timeout = slowRequestFindings(samples("tracker-home", 30, (ago) => (ago === 5 ? "timeout" : 300)), [home], NOW)[0];

    expect(slow?.severity).toBe("critical");
    expect(timeout?.severity).toBe("critical");
    expect(timeout?.detail).toContain("1 timed out");
    const allCut = slowRequestFindings(samples("tracker-home", 5, () => "timeout"), [home], NOW)[0];
    expect(allCut?.severity).toBe("critical");
    expect(allCut?.detail).toContain("5 timed out; the worst is tracker-home at p95 10000 ms: no first byte arrived");
  });

  it("judges each journey by its own limits, and keeps the fingerprint when the severity changes", () => {
    const strict = { ...home, name: "strict", warnMs: 100, critMs: 5000 };
    const list = [...samples("tracker-home", 10, () => 400), ...samples("strict", 10, () => 400)];
    const found = slowRequestFindings(list, [home, strict], NOW);

    // One finding for the host, with both journeys in its table; the strict one makes it slow.
    expect(found.map((finding) => finding.subject)).toEqual(["host/os.nstsdc.org"]);
    expect(found[0]?.detail).toContain("1 of 2 journeys are slow; the worst is strict");
    expect(found[0]?.detail).toContain("tracker-home | 400 ms");
    const worse = slowRequestFindings(samples("strict", 10, () => 6000), [strict], NOW)[0];
    expect(worse?.severity).toBe("critical");
    expect(worse?.fingerprint).toBe(found[0]?.fingerprint);
  });
});

describe("slowRequestFindings: one finding per host", () => {
  it("groups the journeys of a host into one finding whose severity is the worst journey's, with a table of all of them", () => {
    const api = { ...home, name: "tracker-api", url: "https://os.nstsdc.org/api/leaderboard" };
    const dash = { ...home, name: "pune-dashboard", url: "https://cluster.nstsdc.org" };
    const list = [...samples("tracker-home", 10, () => 4000), ...samples("tracker-api", 10, () => 12_000), ...samples("pune-dashboard", 10, () => 200)];

    const found = slowRequestFindings(list, [home, api, dash], NOW);

    expect(found.map((finding) => [finding.subject, finding.severity])).toEqual([["host/os.nstsdc.org", "critical"]]);
    const lines = found[0]?.detail.split("\n") ?? [];
    expect(lines[0]).toContain("2 of 2 journeys are slow; the worst is tracker-api at p95 12000 ms");
    expect(lines.slice(1)).toEqual([
      "journey | p50 | p95 | max | over limit",
      "tracker-home | 4000 ms | 4000 ms | 4000 ms | 10 of 10 (over 3000 ms)",
      "tracker-api | 12000 ms | 12000 ms | 12000 ms | 10 of 10 (over 3000 ms)",
    ]);
  });

  it("files one finding for each host that has a slow journey, and keeps its fingerprint when the journeys come and go", () => {
    const dash = { ...home, name: "pune-dashboard", url: "https://cluster.nstsdc.org" };
    const both = slowRequestFindings([...samples("tracker-home", 10, () => 4000), ...samples("pune-dashboard", 10, () => 4000)], [home, dash], NOW);
    const alone = slowRequestFindings(samples("tracker-home", 10, () => 4000), [home, { ...home, name: "other", url: "https://os.nstsdc.org/x" }], NOW);

    expect(both.map((finding) => finding.subject)).toEqual(["host/os.nstsdc.org", "host/cluster.nstsdc.org"]);
    expect(alone[0]?.fingerprint).toBe(both[0]?.fingerprint);
    expect(alone[0]?.detail).toContain("1 of 1 journeys");
  });
});

describe("the pulse file", () => {
  it("is read back by journey, and readPulse does not mistake a journey sample for a pulse sample", () => {
    mkdirSync(join(dataDir, "pulse"));
    const list = samples("tracker-home", 5, () => 300);
    appendFileSync(join(dataDir, "pulse", "2026-12-18.jsonl"), `${list.map((sample) => JSON.stringify(sample)).join("\n")}\n{"journey":"tracker-home","ts`);
    appendFileSync(join(dataDir, "pulse", "2026-12-18.jsonl"), `\n${JSON.stringify({ url: "https://x.example", ts: NOW.toISOString(), ok: true, status: 200, ms: 5 })}\n`);

    expect(readJourneys(dataDir, new Date(T0 - 3 * 60_000), NOW).map((sample) => sample.ts)).toEqual(list.slice(3).map((sample) => sample.ts));
    expect(readPulse(dataDir, new Date(T0 - 3 * 60_000), NOW).map((sample) => sample.url)).toEqual(["https://x.example"]);
  });

  it("gets the samples of the journeys from the pulse loop, and never two requests at once to one host", async () => {
    let inFlight = 0;
    let most = 0;
    const asked: string[] = [];
    const slowFetch: JourneyFetch = async (url) => {
      asked.push(url);
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) };
    };
    const journeys = [home, { ...home, name: "tracker-api", url: "https://os.nstsdc.org/api/leaderboard", everySeconds: 5 }];
    const pulse = startPulse({
      urls: ["https://os.nstsdc.org/api/health"],
      intervalMs: 5000,
      dataDir,
      log: { warn: () => undefined },
      fetch: async () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return { status: 200 };
      },
      journeys,
      journeyFetch: slowFetch,
      clock: () => T0,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    pulse.stop();

    const lines = readFileSync(join(dataDir, "pulse", "2026-12-18.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(most).toBe(1);
    expect(asked.sort()).toEqual(["https://os.nstsdc.org/", "https://os.nstsdc.org/api/leaderboard"]);
    expect(lines.filter((line) => "journey" in line).map((line) => Object.keys(line).sort())).toEqual([
      ["journey", "ms", "status", "ts", "ttfbMs"],
      ["journey", "ms", "status", "ts", "ttfbMs"],
    ]);
    expect(lines.filter((line) => "url" in line)).toHaveLength(1);
  });

  it("runs journeys alone when there are no pulse URLs", async () => {
    const pulse = startPulse({
      urls: [],
      intervalMs: 5000,
      dataDir,
      log: { warn: () => undefined },
      journeys: [home],
      journeyFetch: () => Promise.resolve({ status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) }),
      clock: () => T0,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    pulse.stop();

    expect(readFileSync(join(dataDir, "pulse", "2026-12-18.jsonl"), "utf8")).toContain('"journey":"tracker-home"');
  });
});

describe("the morning report's numbers", () => {
  it("has a line per journey with samples, and finds the slowest hour counted from the start of the night", () => {
    const from = new Date(T0 - 3 * 3_600_000);
    // Slow in the second hour only.
    const list = samples("tracker-home", 180, (ago) => (ago > 60 && ago <= 120 ? 5000 : 200));
    const lines = journeyLines(list, [home, { ...home, name: "quiet" }]);

    expect(lines.map((line) => line.name)).toEqual(["tracker-home"]);
    expect(lines[0]?.stats).toMatchObject({ p50: 200, max: 5000 });
    const hour = slowestHour(list, [home], from);
    expect(hour).toMatchObject({ name: "tracker-home", p95: 5000, samples: 60 });
    expect(hour?.start).toBe(new Date(T0 - 2 * 3_600_000).toISOString());
    expect(slowestHour([], [home], from)).toBeUndefined();
  });
});

describe("podPressure", () => {
  const serving = { cluster: "pune", serves: "os.nstsdc.org", namespace: "opensource-tracker", deployment: "opensource-tracker" };
  const pod = (name: string, namespace = "opensource-tracker"): RawPod => ({
    metadata: { name, namespace },
    spec: { containers: [{ name: "tracker", limits: { cpu: "500m", memory: "512Mi" } }, { name: "nolimit" }] },
  });
  const usage = (name: string, cpuMillis: number, memoryBytes: number): RawPodUsage => ({
    namespace: "opensource-tracker",
    name,
    containers: [
      { name: "tracker", cpuMillis, memoryBytes },
      { name: "nolimit", cpuMillis: 9999, memoryBytes: 1e12 },
    ],
  });

  it("names the serving pods at 85% or more of a CPU or memory limit", () => {
    const found = podPressure(serving, [pod("opensource-tracker-6d5f-a"), pod("opensource-tracker-6d5f-b")], [
      usage("opensource-tracker-6d5f-a", 450, 100 * 1024 ** 2),
      usage("opensource-tracker-6d5f-b", 100, 480 * 1024 ** 2),
    ]);

    expect(found).toEqual([
      { cluster: "pune", serves: "os.nstsdc.org", pod: "opensource-tracker-6d5f-a", container: "tracker", resource: "cpu", percent: 90 },
      { cluster: "pune", serves: "os.nstsdc.org", pod: "opensource-tracker-6d5f-b", container: "tracker", resource: "memory", percent: 94 },
    ]);
  });

  it("is silent below 85%, for other pods and namespaces, and without usage", () => {
    expect(podPressure(serving, [pod("opensource-tracker-6d5f-a")], [usage("opensource-tracker-6d5f-a", 400, 400 * 1024 ** 2)])).toEqual([]);
    expect(podPressure(serving, [pod("other-6d5f-a"), pod("opensource-tracker-6d5f-a", "elsewhere")], [usage("other-6d5f-a", 500, 512 * 1024 ** 2)])).toEqual([]);
    expect(podPressure(serving, [pod("opensource-tracker-6d5f-a")], [])).toEqual([]);
  });
});

describe("diagnose: slow-request", () => {
  const slow = makeFinding({ cluster: "sites", kind: "slow-request", severity: "warning", subject: "host/os.nstsdc.org", detail: "p95 4000 ms", firstSeen: NOW.toISOString() });
  const locate = locatorFromConfig({
    urls: ["https://os.nstsdc.org"],
    urlClusters: { "https://os.nstsdc.org": "pune" },
    urlNamespaces: { "https://os.nstsdc.org": "opensource-tracker" },
    tracker: { cluster: "pune" },
    diagnostics: {},
    journeys: [{ name: "tracker-home", url: "https://os.nstsdc.org/", cluster: "pune" }],
  });
  const slowContext = { journeys: [{ name: "tracker-home", url: "https://os.nstsdc.org/" }], pressure: [] };
  const deploy = (minutesBefore: number): DeployRef => ({
    repo: "nst-sdc/Open-Source-Tracker-NST",
    cluster: "pune",
    url: "https://os.nstsdc.org",
    prNumber: 189,
    prTitle: "Add the programs page",
    tag: "4f9c2d1",
    rolloutAt: new Date(T0 - minutesBefore * 60_000).toISOString(),
    subject: "deploy/nst-sdc/Open-Source-Tracker-NST/189",
  });
  const why = (...others: ReturnType<typeof makeFinding>[]): string | undefined =>
    diagnose([slow, ...others], locate, [], slowContext).find((finding) => finding.kind === "slow-request")?.why;
  const other = (kind: string, subject: string, cluster = "pune") => makeFinding({ cluster, kind, severity: "critical", subject, detail: "x", firstSeen: NOW.toISOString() });

  it("blames a deploy rolled out in the last 45 minutes, and not an older one", () => {
    const blamed = diagnose([slow], locate, [deploy(20)], slowContext)[0];

    expect(blamed?.why).toBe('Started 20 min after PR #189 "Add the programs page" (tag 4f9c2d1) was rolled out, so a user request is slow, likely because of that deploy.');
    expect(blamed?.rootCause).toBe(slow.fingerprint);
    expect(diagnose([slow], locate, [deploy(50)], slowContext)[0]?.why).toMatch(/^Cause unknown/);
  });

  it("makes the deploy's own finding the root when it has one", () => {
    const regressed = other("deploy-regressed", "deploy/nst-sdc/Open-Source-Tracker-NST/189", "deploys");
    const found = diagnose([slow, regressed], locate, [deploy(20)], slowContext)[0];

    expect(found?.rootCause).toBe(regressed.fingerprint);
  });

  it("names a serving pod that is near its CPU or memory limit", () => {
    const pressure = [{ cluster: "pune", serves: "os.nstsdc.org", pod: "opensource-tracker-6d5f-a", container: "tracker", resource: "memory" as const, percent: 93 }];
    const found = diagnose([slow], locate, [], { ...slowContext, pressure })[0];

    expect(found?.why).toBe("Likely cause: the serving pod opensource-tracker-6d5f-a (container tracker) uses 93% of its memory limit, so a user request is slow.");
    const elsewhere = pressure.map((entry) => ({ ...entry, serves: "other.example" }));
    expect(diagnose([slow], locate, [], { ...slowContext, pressure: elsewhere })[0]?.why).toMatch(/^Cause unknown/);
  });

  it("blames OOM kills, restarts, GitHub rate limits and store writes of the same cluster, but not of another", () => {
    for (const [kind, subject] of [
      ["oom-killed", "pod/opensource-tracker/api"],
      ["pod-restarts", "pod/opensource-tracker/api"],
      ["github-rate-limited", "logs/opensource-tracker"],
      ["store-write-failing", "logs/opensource-tracker"],
    ] as const) {
      const cause = other(kind, subject);
      const found = diagnose([slow, cause], locate, [], slowContext).find((finding) => finding.kind === "slow-request");

      expect(found?.rootCause, kind).toBe(cause.fingerprint);
    }
    expect(why(other("oom-killed", "pod/x/y", "rishihood"))).toMatch(/^Cause unknown/);
  });

  it("says the cause is unknown, and why pod usage was not read, when nothing explains it", () => {
    expect(why()).toBe("Cause unknown, see the p95 trend of this journey.");
    const noted = diagnose([slow], locate, [], { ...slowContext, usageNote: "the metrics API is not installed or not readable" })[0];
    expect(noted?.why).toBe("Cause unknown, see the p95 trend of this journey. Pod usage was not read: the metrics API is not installed or not readable.");
  });

  it("does not change what the other kinds say about pod restarts", () => {
    const restarts = other("pod-restarts", "deployment/tracker/api");
    const node = other("node-not-ready", "node/pune-w-2");

    expect(diagnose([restarts, node], locate)[0]?.rootCause).toBe(restarts.fingerprint);
  });
});

describe("the tick and slow requests", () => {
  const tracker = (name: string): RawPod => ({
    metadata: { name, namespace: "opensource-tracker" },
    spec: { containers: [{ name: "tracker", limits: { cpu: "1", memory: "256Mi" } }] },
    status: { phase: "Running" },
  });

  function writeSamples(list: readonly JourneySample[]): void {
    mkdirSync(join(dataDir, "pulse"), { recursive: true });
    appendFileSync(join(dataDir, "pulse", "2026-12-18.jsonl"), list.map((sample) => `${JSON.stringify(sample)}\n`).join(""));
  }

  it("files `slow-request` from the journey samples of the tick window, with the pod near its memory limit as the cause", async () => {
    writeSamples(samples("tracker-home", 20, () => 4000));
    const world = fakeWorld();
    world.cluster.pods = [tracker("opensource-tracker-6d5f-a")];
    const base = world.options();
    const reads: string[] = [];
    const clusterReader = (cluster: Parameters<NonNullable<typeof base.clusterReader>>[0]) => ({
      ...base.clusterReader?.(cluster),
      listPodMetrics: () => {
        reads.push(cluster.name);
        return Promise.resolve<RawPodUsage[]>([{ namespace: "opensource-tracker", name: "opensource-tracker-6d5f-a", containers: [{ name: "tracker", cpuMillis: 100, memoryBytes: 250 * 1024 ** 2 }] }]);
      },
    });

    const result = await buildCrew({ ...base, clusterReader: clusterReader as NonNullable<typeof base.clusterReader>, dataDir }).runTick(newTick(T0));

    const found = result.outcome?.findings.filter((finding) => finding.kind === "slow-request") ?? [];
    expect(found.map((finding) => [finding.subject, finding.severity])).toEqual([["host/os.nstsdc.org", "warning"]]);
    expect(found[0]?.why).toContain("uses 98% of its memory limit");
    expect(reads).toEqual(["pune"]);
    expect(world.github.open().some((issue) => issue.title.startsWith("Slow request: host/os.nstsdc.org"))).toBe(true);
  });

  it("goes on with the cause unknown, and a note, when the metrics API cannot be read; and reads nothing without a slow request", async () => {
    writeSamples(samples("tracker-home", 20, () => 4000));
    const world = fakeWorld();
    world.cluster.nodes = world.cluster.nodes.slice(0, 1);
    const result = await buildCrew({ ...world.options(), dataDir }).runTick(newTick(T0));

    const found = result.outcome?.findings.find((finding) => finding.kind === "slow-request");
    expect(found?.why).toBe("Cause unknown, see the p95 trend of this journey. Pod usage was not read: this cluster has no metrics reader.");

    const quiet = fakeWorld();
    let asked = 0;
    const base = quiet.options();
    const reader = (cluster: Parameters<NonNullable<typeof base.clusterReader>>[0]) => ({
      ...base.clusterReader?.(cluster),
      listPodMetrics: () => {
        asked += 1;
        return Promise.resolve<RawPodUsage[]>([]);
      },
    });
    rmSync(join(dataDir, "pulse"), { recursive: true });
    await buildCrew({ ...base, clusterReader: reader as NonNullable<typeof base.clusterReader>, dataDir }).runTick(newTick(T0));
    expect(asked).toBe(0);
  });

  it("does not read the journeys when `journeys` is empty", async () => {
    writeSamples(samples("tracker-home", 20, () => 4000));
    const world = fakeWorld();
    const result = await buildCrew({ ...world.options(), config: { ...world.config, journeys: [] }, dataDir }).runTick(newTick(T0));

    expect(result.outcome?.findings.some((finding) => finding.kind === "slow-request")).toBe(false);
  });
});

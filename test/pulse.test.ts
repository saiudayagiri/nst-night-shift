import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diagnose } from "../src/agents/diagnostician.ts";
import { makeFinding } from "../src/findings.ts";
import { flappingFindings, outagesOf, readPulse, samplePulse, startPulse, type PulseSample } from "../src/pulse.ts";
import { buildCrew } from "../src/crew.ts";
import { newTick } from "../src/ticks.ts";
import { fakeWorld, T0 } from "./helpers/fake-world.ts";

const URL_A = "https://cluster.airis.org.in";
const NOW = new Date(T0);
const INTERVAL = 30_000;

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-pulse-"));
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

/** Samples every 30 s from `minutesAgo` up to now, down where `down(second)` says so. */
function samples(url: string, minutesAgo: number, down: (secondsAgo: number) => boolean): PulseSample[] {
  const out: PulseSample[] = [];
  for (let secondsAgo = minutesAgo * 60; secondsAgo > 0; secondsAgo -= 30) {
    const bad = down(secondsAgo);
    out.push({ url, ts: new Date(T0 - secondsAgo * 1000).toISOString(), ok: !bad, status: bad ? 530 : 200, ms: bad ? 40 : 120 });
  }
  return out;
}

describe("samplePulse", () => {
  it("is up under 500, down for a 5xx, a refusal and a timeout, and never rejects", async () => {
    let now = 1000;
    const clock = (): number => (now += 50);
    const answer = (status: number) => ({ fetch: () => Promise.resolve({ status }), clock });

    expect(await samplePulse(URL_A, answer(200))).toMatchObject({ ok: true, status: 200, ms: 50 });
    expect(await samplePulse(URL_A, answer(404))).toMatchObject({ ok: true, status: 404 });
    expect(await samplePulse(URL_A, answer(530))).toMatchObject({ ok: false, status: 530 });
    expect(await samplePulse(URL_A, { fetch: () => Promise.reject(new Error("ECONNREFUSED")), clock })).toMatchObject({ ok: false, status: null, ms: null });
    const hung = await samplePulse(URL_A, { fetch: (_url, init) => new Promise((_resolve, reject) => { init.signal.addEventListener("abort", () => { reject(new Error("aborted")); }); }), timeoutMs: 10 });
    expect(hung).toMatchObject({ ok: false, status: null });
  });
});

describe("startPulse", () => {
  it("appends {url, ts, ok, status, ms} to pulse/<day>.jsonl, every round, until it is stopped", async () => {
    const log = { warn: () => undefined };
    const urls = [URL_A, "https://os.nstsdc.org/api/health"];
    const asked: string[] = [];
    const pulse = startPulse({ urls, intervalMs: 20, dataDir, log, fetch: (url) => (asked.push(url), Promise.resolve({ status: 200 })), clock: () => T0 });
    await new Promise((resolve) => setTimeout(resolve, 90));
    pulse.stop();
    const count = asked.length;
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(asked.length).toBe(count);
    expect(count).toBeGreaterThanOrEqual(4);
    const lines = readFileSync(join(dataDir, "pulse", "2026-12-18.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(["ms", "ok", "status", "ts", "url"]);
    expect(new Set(lines.map((line) => line.url))).toEqual(new Set(urls));
  });
});

describe("outagesOf and flappingFindings", () => {
  it("counts separate outages and their length, and ends one at the next good sample", () => {
    // Down 60 s, up, down 30 s, up.
    const list = samples(URL_A, 10, (ago) => (ago <= 300 && ago > 240) || (ago <= 120 && ago > 90));
    const outages = outagesOf(list, INTERVAL);

    expect(outages.map((outage) => outage.end - outage.start)).toEqual([60_000, 30_000]);
  });

  it("warns when a URL had two separate outages, with the count, the time down and the longest", () => {
    const list = samples(URL_A, 30, (ago) => (ago <= 900 && ago > 870) || (ago <= 300 && ago > 240));

    const [found, ...rest] = flappingFindings(list, INTERVAL, NOW);

    expect(rest).toEqual([]);
    expect(found).toMatchObject({ cluster: "sites", kind: "site-flapping", severity: "warning", subject: "site/cluster.airis.org.in" });
    expect(found?.detail).toBe("2 outages in the last tick interval (pulse every 30 s), 90 s down in all, longest 60 s");
  });

  it("warns for one long outage of two minutes or more, but not for one shorter outage", () => {
    expect(flappingFindings(samples(URL_A, 30, (ago) => ago <= 600 && ago > 480), INTERVAL, NOW)[0]?.detail).toMatch(/^1 outage .*, 2 min down in all, longest 2 min$/);
    expect(flappingFindings(samples(URL_A, 30, (ago) => ago <= 600 && ago > 510), INTERVAL, NOW)).toEqual([]);
    expect(flappingFindings(samples(URL_A, 30, () => false), INTERVAL, NOW)).toEqual([]);
  });

  it("judges each URL on its own", () => {
    const flapping = samples(URL_A, 30, (ago) => (ago <= 900 && ago > 870) || (ago <= 300 && ago > 270));
    const quiet = samples("https://cluster.nstsdc.org", 30, (ago) => ago <= 300 && ago > 270);

    expect(flappingFindings([...flapping, ...quiet], INTERVAL, NOW).map((found) => found.subject)).toEqual(["site/cluster.airis.org.in"]);
  });
});

describe("readPulse", () => {
  it("reads the window across midnight, skips a cut line and leaves out what is outside", () => {
    mkdirSync(join(dataDir, "pulse"));
    const line = (ts: string, ok = true): string => `${JSON.stringify({ url: URL_A, ts, ok, status: 200, ms: 1 })}\n`;
    appendFileSync(join(dataDir, "pulse", "2026-12-17.jsonl"), line("2026-12-17T23:50:00.000Z") + line("2026-12-17T23:59:30.000Z") + '{"url":"x","ts');
    appendFileSync(join(dataDir, "pulse", "2026-12-18.jsonl"), line("2026-12-18T00:00:30.000Z") + line("2026-12-18T00:10:00.000Z"));

    const found = readPulse(dataDir, new Date("2026-12-17T23:55:00.000Z"), new Date("2026-12-18T00:05:00.000Z"));

    expect(found.map((sample) => sample.ts)).toEqual(["2026-12-17T23:59:30.000Z", "2026-12-18T00:00:30.000Z"]);
  });
});

describe("the tick reads the pulse", () => {
  const down = (ago: number): boolean => (ago <= 900 && ago > 870) || (ago <= 300 && ago > 240);

  function writePulse(list: readonly PulseSample[]): void {
    mkdirSync(join(dataDir, "pulse"), { recursive: true });
    appendFileSync(join(dataDir, "pulse", "2026-12-18.jsonl"), list.map((sample) => `${JSON.stringify(sample)}\n`).join(""));
  }

  it("files `site-flapping` from the samples since the last tick, and keeps it through the Verifier", async () => {
    writePulse(samples(URL_A, 60, down));
    const world = fakeWorld();
    const result = await buildCrew({ ...world.options(), dataDir }).runTick(newTick(T0));

    const flapping = result.outcome?.findings.filter((finding) => finding.kind === "site-flapping") ?? [];
    expect(flapping.map((finding) => finding.subject)).toEqual(["site/cluster.airis.org.in"]);
    expect(world.github.open().some((issue) => issue.title.startsWith("Site flapping: site/cluster.airis.org.in"))).toBe(true);
  });

  it("ignores outages from before the last tick", async () => {
    // The two outages are 40 and 35 minutes old: before the 30-minute window.
    writePulse(samples(URL_A, 60, (ago) => (ago <= 2400 && ago > 2370) || (ago <= 2100 && ago > 2040)));
    const result = await buildCrew({ ...fakeWorld().options(), dataDir }).runTick(newTick(T0));

    expect(result.outcome?.findings.some((finding) => finding.kind === "site-flapping")).toBe(false);
  });

  it("does not read the pulse when pulseUrls is empty", async () => {
    writePulse(samples(URL_A, 60, down));
    const world = fakeWorld();
    const config = { ...world.config, pulseUrls: [] };
    const result = await buildCrew({ ...world.options(), config, dataDir }).runTick(newTick(T0));

    expect(result.outcome?.findings.some((finding) => finding.kind === "site-flapping")).toBe(false);
  });
});

describe("the Diagnostician and a flapping site", () => {
  const flapping = makeFinding({ cluster: "sites", kind: "site-flapping", severity: "warning", subject: "site/cluster.airis.org.in", detail: "2 outages", firstSeen: NOW });
  const cloudflared = makeFinding({ cluster: "rishihood", kind: "pod-restarts", severity: "warning", subject: "deployment/cloudflare/cloudflared", detail: "9 restarts", firstSeen: NOW });
  const other = makeFinding({ cluster: "rishihood", kind: "pod-restarts", severity: "warning", subject: "deployment/tracker/api", detail: "9 restarts", firstSeen: NOW });
  const locate = (finding: { cluster: string }): string | undefined => (finding.cluster === "sites" ? "rishihood" : finding.cluster);

  it("puts it down to the control machine losing internet when cloudflared restarted in the same tick", () => {
    const found = diagnose([flapping, cloudflared], locate).find((finding) => finding.kind === "site-flapping");

    expect(found?.rootCause).toBe(cloudflared.fingerprint);
    expect(found?.why).toMatch(/control machine is losing internet/);
  });

  it("says nothing of the sort for another pod, another cluster, or no restarts", () => {
    expect(diagnose([flapping, other], locate)[0]?.why).toMatch(/^No cause known beyond what the check saw: 2 outages/);
    expect(diagnose([flapping, { ...cloudflared, cluster: "pune" }], locate)[0]?.rootCause).toBe(flapping.fingerprint);
    expect(diagnose([flapping], locate)[0]?.rootCause).toBe(flapping.fingerprint);
  });
});

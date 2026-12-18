import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseConfig } from "../src/config.ts";

const valid = {
  clusters: [{ name: "pune", kubeconfig: "/secrets/pune.kubeconfig" }],
  urls: ["https://os.nstsdc.org"],
  repo: "nst-sdc/Open-Source-Tracker-NST",
};

const defaultThresholds = {
  podRestartsPerHour: 5,
  podPendingMinutes: 10,
  pvcUsagePercent: 80,
  certExpiryDays: 14,
  siteTimeoutSeconds: 10,
  siteSlowP95Ms: 3000,
  prUnreviewedDays: 3,
  trackerStaleHours: 2,
  trackerCountDropPercent: 5,
};

const issuesRepo = "saiudayagiri/nst-night-shift";
const defaultTracker = { url: "https://os.nstsdc.org", periods: ["all", "week", "month"] };
const defaultSchedule = { tickMinutes: 30, timeZone: "Asia/Kolkata", quietHours: { start: "22:00", end: "07:00" } };

describe("parseConfig", () => {
  it("fills in the default thresholds, the default issues repo, the default tracker and the default schedule", () => {
    expect(parseConfig(valid)).toEqual({ ...valid, issuesRepo, tracker: defaultTracker, schedule: defaultSchedule, thresholds: defaultThresholds });
  });

  it("takes the tracker's URL and periods from the config, and defaults the one that is missing", () => {
    expect(parseConfig({ ...valid, tracker: { url: "http://tracker.tracker.svc:3000/" } }).tracker).toEqual({
      url: "http://tracker.tracker.svc:3000/",
      periods: ["all", "week", "month"],
    });
    expect(parseConfig({ ...valid, tracker: { periods: ["week", "2026-12"] } }).tracker).toEqual({
      url: "https://os.nstsdc.org",
      periods: ["week", "2026-12"],
    });
  });

  it("takes the issues repo from the config", () => {
    expect(parseConfig({ ...valid, issuesRepo: "nst-sdc/night-shift-issues" }).issuesRepo).toBe(
      "nst-sdc/night-shift-issues",
    );
  });

  it("takes the tick interval, the time zone and the quiet hours from the config, and defaults what is missing", () => {
    expect(parseConfig({ ...valid, schedule: { tickMinutes: 15 } }).schedule).toEqual({ ...defaultSchedule, tickMinutes: 15 });
    expect(parseConfig({ ...valid, schedule: { timeZone: "UTC", quietHours: { end: "06:30" } } }).schedule).toEqual({
      tickMinutes: 30,
      timeZone: "UTC",
      quietHours: { start: "22:00", end: "06:30" },
    });
  });

  it("keeps the thresholds that are given and defaults the rest", () => {
    const config = parseConfig({ ...valid, thresholds: { certExpiryDays: 30 } });

    expect(config.thresholds).toEqual({ ...defaultThresholds, certExpiryDays: 30 });
  });

  it.each<[string, unknown, RegExp]>([
    ["an empty document", null, /invalid config/],
    ["a missing clusters list", { ...valid, clusters: undefined }, /clusters/],
    ["an empty clusters list", { ...valid, clusters: [] }, /at least one cluster/],
    [
      "duplicate cluster names",
      { ...valid, clusters: [...valid.clusters, ...valid.clusters] },
      /cluster names must be unique/,
    ],
    ["a cluster without a kubeconfig", { ...valid, clusters: [{ name: "pune" }] }, /kubeconfig/],
    ["an upper-case cluster name", { ...valid, clusters: [{ ...valid.clusters[0], name: "Pune" }] }, /lowercase/],
    ["a cluster named like another check's scope", { ...valid, clusters: [{ ...valid.clusters[0], name: "sites" }] }, /taken by the other checks/],
    ["a tick interval under 5 minutes", { ...valid, schedule: { tickMinutes: 1 } }, /tickMinutes/],
    ["a tick interval that is not a whole number", { ...valid, schedule: { tickMinutes: 7.5 } }, /tickMinutes/],
    ["a time zone that does not exist", { ...valid, schedule: { timeZone: "Asia/Pune" } }, /IANA time zone/],
    ["a report time that is not a time of day", { ...valid, schedule: { quietHours: { end: "7am" } } }, /HH:MM/],
    ["an hour past 23", { ...valid, schedule: { quietHours: { start: "24:00" } } }, /HH:MM/],
    ["an unknown schedule key", { ...valid, schedule: { cron: "*/30 * * * *" } }, /cron/],
    ["an empty URL list", { ...valid, urls: [] }, /at least one URL/],
    ["a URL that is not http(s)", { ...valid, urls: ["ftp://os.nstsdc.org"] }, /http\(s\) URL/],
    ["a URL without a scheme", { ...valid, urls: ["os.nstsdc.org"] }, /http\(s\) URL/],
    ["duplicate URLs", { ...valid, urls: [...valid.urls, ...valid.urls] }, /URLs must be unique/],
    ["a repo without an owner", { ...valid, repo: "Open-Source-Tracker-NST" }, /owner\/name/],
    ["an issues repo that is a URL", { ...valid, issuesRepo: "https://github.com/a/b" }, /owner\/name[\s\S]*issuesRepo/],
    ["an unknown key", { ...valid, kubeconfigs: [] }, /kubeconfigs/],
    ["a tracker URL with a path", { ...valid, tracker: { url: "https://os.nstsdc.org/api/refresh" } }, /origin without a path/],
    ["a tracker URL with a query", { ...valid, tracker: { url: "https://os.nstsdc.org/?period=all" } }, /origin without a path/],
    ["a tracker URL that is not http(s)", { ...valid, tracker: { url: "ftp://os.nstsdc.org" } }, /http\(s\) URL/],
    ["an empty list of tracker periods", { ...valid, tracker: { periods: [] } }, /at least one period/],
    ["duplicate tracker periods", { ...valid, tracker: { periods: ["all", "all"] } }, /periods must be unique/],
    ["a tracker period that is more than a name", { ...valid, tracker: { periods: ["all&x=1"] } }, /letters, digits, dashes/],
    ["an unknown tracker key", { ...valid, tracker: { method: "GET" } }, /method/],
    ["the old name of the tracker threshold", { ...valid, thresholds: { trackerRefreshMaxAgeHours: 2 } }, /trackerRefreshMaxAgeHours/],
    ["a threshold out of range", { ...valid, thresholds: { pvcUsagePercent: 150 } }, /pvcUsagePercent/],
    ["a threshold of the wrong type", { ...valid, thresholds: { certExpiryDays: "14" } }, /certExpiryDays/],
  ])("rejects %s", (_name, input, message) => {
    const parse = () => parseConfig(input, "night-shift.yaml");

    expect(parse).toThrow(ConfigError);
    expect(parse).toThrow(message);
    expect(parse).toThrow(/^night-shift\.yaml: /);
  });
});

describe("loadConfig", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "night-shift-config-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function fixture(name: string, text: string): Promise<string> {
    const path = join(dir, name);
    await writeFile(path, text);
    return path;
  }

  it("loads config/example.yaml", async () => {
    const example = fileURLToPath(new URL("../config/example.yaml", import.meta.url));

    await expect(loadConfig(example)).resolves.toEqual({
      clusters: [
        { name: "pune", kubeconfig: "/secrets/pune.kubeconfig" },
        { name: "rishihood", kubeconfig: "/secrets/rishihood.kubeconfig" },
      ],
      urls: ["https://os.nstsdc.org", "https://cluster.nstsdc.org", "https://memory.airis.org.in"],
      repo: "nst-sdc/Open-Source-Tracker-NST",
      issuesRepo,
      tracker: defaultTracker,
      schedule: defaultSchedule,
      thresholds: defaultThresholds,
    });
  });

  it("loads JSON", async () => {
    const path = await fixture("night-shift.json", JSON.stringify(valid));

    await expect(loadConfig(path)).resolves.toEqual({ ...valid, issuesRepo, tracker: defaultTracker, schedule: defaultSchedule, thresholds: defaultThresholds });
  });

  it("loads .yml the same as .yaml", async () => {
    const path = await fixture(
      "night-shift.YML",
      [
        "clusters:",
        "  - { name: pune, kubeconfig: /secrets/pune.kubeconfig }",
        "urls: [https://os.nstsdc.org]",
        "repo: nst-sdc/Open-Source-Tracker-NST",
      ].join("\n"),
    );

    await expect(loadConfig(path)).resolves.toEqual({ ...valid, issuesRepo, tracker: defaultTracker, schedule: defaultSchedule, thresholds: defaultThresholds });
  });

  it("rejects an unknown file extension without reading the file", async () => {
    await expect(loadConfig(join(dir, "night-shift.toml"))).rejects.toThrow(/unsupported config format/);
  });

  it("rejects a missing file", async () => {
    const load = loadConfig(join(dir, "missing.yaml"));

    await expect(load).rejects.toThrow(ConfigError);
    await expect(load).rejects.toThrow(/cannot read config file/);
  });

  it.each([
    ["night-shift.yaml", "clusters: [unclosed"],
    ["night-shift.json", '{ "clusters": '],
  ])("rejects a %s that does not parse", async (name, text) => {
    const load = loadConfig(await fixture(name, text));

    await expect(load).rejects.toThrow(ConfigError);
    await expect(load).rejects.toThrow(/cannot parse config file/);
  });

  it.each(["night-shift.yaml", "night-shift.json"])("rejects a %s that parses but is invalid", async (name) => {
    const path = await fixture(name, JSON.stringify({ ...valid, repo: "not a repo" }));

    await expect(loadConfig(path)).rejects.toThrow(/invalid config[\s\S]*owner\/name/);
  });

  it("rejects an empty file", async () => {
    const path = await fixture("night-shift.yaml", "");

    await expect(loadConfig(path)).rejects.toThrow(/invalid config/);
  });
});

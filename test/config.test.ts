import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  cronStaleMinutes: 60,
};

const issuesRepo = "saiudayagiri/nst-night-shift";
const defaultTracker = { url: "https://os.nstsdc.org", periods: ["all", "week", "month"] };
const defaultPatterns = {
  "github-rate-limited": ["GitHub API rate limit exceeded", "Secondary rate limit", "GraphQL rate limit exhausted"],
  "store-write-failing": ["other side closed", "SummaryCacheWriteError", "StoreUnavailableError"],
};
const defaultDiagnostics = {
  cronJobs: [{ namespace: "opensource-tracker", name: "opensource-tracker-refresh" }],
  logs: { selectors: [{ namespace: "opensource-tracker", labelSelector: "app=opensource-tracker" }], patterns: defaultPatterns },
  refreshWorkflow: "Incremental Cache Refresh",
};
const trackerDeploy = {
  repo: "nst-sdc/Open-Source-Tracker-NST",
  workflow: "Build, push and roll out",
  manifestPath: "k8s/02-deployment.yaml",
  cluster: "pune",
  namespace: "opensource-tracker",
  deployment: "opensource-tracker",
  url: "https://os.nstsdc.org",
};
const defaultPulse = {
  pulseSeconds: 30,
  pulseUrls: ["https://cluster.airis.org.in", "https://cluster.nstsdc.org", "https://os.nstsdc.org/api/health"],
  personalNamespacePatterns: ["s-*", "proj-*"],
  personalWorkloadNamespaces: ["ai-platform", "apps"],
  // The defaults have their own test below.
  journeys: expect.any(Array) as unknown,
};
const userPrefix = { userNamespacePrefix: "s-", userNamespaces: [] };
const defaultSchedule = { tickMinutes: 30, timeZone: "Asia/Kolkata", quietHours: { start: "22:00", end: "07:00" } };

describe("parseConfig", () => {
  it("fills in the default thresholds, the default issues repo, the default tracker, the default diagnostics and the default schedule", () => {
    expect(parseConfig(valid)).toEqual({
      ...valid,
      clusters: [{ ...valid.clusters[0], ...userPrefix }],
      ...defaultPulse,
      urlClusters: {},
      urlNamespaces: {},
      issuesRepo,
      fixerRepos: [],
      sonarProjects: [],
      tracker: defaultTracker,
      diagnostics: defaultDiagnostics,
      deployTargets: [trackerDeploy],
      schedule: defaultSchedule,
      thresholds: defaultThresholds,
    });
  });

  it("takes the watched CronJobs, the log selectors and patterns and the refresh workflow from the config, and defaults what is missing", () => {
    const cronJobs = [{ cluster: "pune", namespace: "tracker", name: "refresh.v2" }];
    const selectors = [{ cluster: "pune", namespace: "tracker", labelSelector: "app.kubernetes.io/name=tracker,tier=web" }];

    expect(parseConfig({ ...valid, diagnostics: { cronJobs } }).diagnostics).toEqual({ ...defaultDiagnostics, cronJobs });
    expect(parseConfig({ ...valid, diagnostics: { logs: { selectors } } }).diagnostics.logs).toEqual({ selectors, patterns: defaultPatterns });
    // Patterns that are given replace the defaults: they are not merged.
    expect(parseConfig({ ...valid, diagnostics: { logs: { patterns: { "db-down": ["ECONNREFUSED"] } } } }).diagnostics.logs).toEqual({
      selectors: defaultDiagnostics.logs.selectors,
      patterns: { "db-down": ["ECONNREFUSED"] },
    });
    expect(parseConfig({ ...valid, diagnostics: { refreshWorkflow: " Nightly refresh " } }).diagnostics.refreshWorkflow).toBe("Nightly refresh");
  });

  it("turns a diagnostic off with an empty list or null", () => {
    const off = parseConfig({ ...valid, diagnostics: { cronJobs: [], logs: { selectors: [], patterns: {} }, refreshWorkflow: null } }).diagnostics;

    expect(off).toEqual({ cronJobs: [], logs: { selectors: [], patterns: {} }, refreshWorkflow: null });
  });

  it("takes an optional label for a site and a journey, and gives the default journeys one", () => {
    const config = parseConfig({
      ...valid,
      urls: ["https://os.nstsdc.org", { url: "https://memory.airis.org.in", label: "Team Memory" }],
      journeys: [{ name: "a-b", label: "Page A", url: "https://os.nstsdc.org/a" }, { name: "c", url: "https://os.nstsdc.org/c" }],
    });
    expect(config.siteLabels).toEqual({ "https://memory.airis.org.in": "Team Memory" });
    expect(config.journeys.map((journey) => journey.label)).toEqual(["Page A", undefined]);
    expect(parseConfig(valid).siteLabels).toBeUndefined();
    expect(parseConfig(valid).journeys.map((journey) => journey.label)).toEqual(["Tracker home page", "Leaderboard API", "Organizations page", "Contributors page", "Pune dashboard", "Rishihood dashboard"]);
    expect(() => parseConfig({ ...valid, urls: [{ url: "https://os.nstsdc.org", label: "" }] })).toThrow(ConfigError);
  });

  it("times six user journeys by default, with a cluster only where the config reads it", () => {
    const journeys = parseConfig(valid).journeys;

    expect(journeys.map(({ name, url }) => [name, url])).toEqual([
      ["tracker-home", "https://os.nstsdc.org/"],
      ["tracker-leaderboard-api", "https://os.nstsdc.org/api/leaderboard"],
      ["tracker-organizations", "https://os.nstsdc.org/organizations"],
      ["tracker-contributors", "https://os.nstsdc.org/contributors"],
      ["pune-dashboard", "https://cluster.nstsdc.org"],
      ["rishihood-dashboard", "https://cluster.airis.org.in"],
    ]);
    expect(journeys.every((journey) => journey.warnMs === 3000 && journey.critMs === 10_000)).toBe(true);
    expect(journeys.map((journey) => journey.cluster)).toEqual(["pune", "pune", "pune", "pune", "pune", undefined]);
    // The fragile tracker is probed every 5 minutes, the dashboards every minute.
    expect(journeys.map((journey) => journey.everySeconds)).toEqual([300, 300, 300, 300, 60, 60]);
    const both = parseConfig({ ...valid, clusters: [...valid.clusters, { name: "rishihood", kubeconfig: "/secrets/r.kubeconfig" }] }).journeys;
    expect(both.at(-1)?.cluster).toBe("rishihood");
  });

  it("takes the journeys from the config, checks them, and switches them off with an empty list", () => {
    const journey = { name: "home", url: "https://os.nstsdc.org/", cluster: "pune" };

    expect(parseConfig({ ...valid, journeys: [journey] }).journeys).toEqual([{ ...journey, everySeconds: 300, warnMs: 3000, critMs: 10_000 }]);
    expect(parseConfig({ ...valid, journeys: [{ ...journey, name: "dash", url: "https://cluster.nstsdc.org" }] }).journeys[0]?.everySeconds).toBe(60);
    expect(parseConfig({ ...valid, journeys: [{ ...journey, everySeconds: 120 }] }).journeys[0]?.everySeconds).toBe(120);
    expect(parseConfig({ ...valid, journeys: [] }).journeys).toEqual([]);
    expect(parseConfig({ ...valid, journeys: [{ ...journey, cluster: "nowhere" }] }).journeys[0]?.cluster).toBe("nowhere");
    expect(() => parseConfig({ ...valid, journeys: [journey, journey] })).toThrow(/unique/);
    expect(() => parseConfig({ ...valid, journeys: [{ ...journey, warnMs: 5000, critMs: 4000 }] })).toThrow(/critMs/);
    expect(() => parseConfig({ ...valid, journeys: [{ ...journey, url: "ftp://x" }] })).toThrow(/http/);
    expect(() => parseConfig({ ...valid, journeys: [{ ...journey, everySeconds: 1 }] })).toThrow();
  });

  it("watches the tracker's own deploy by default, in the cluster the tracker runs in", () => {
    expect(parseConfig(valid).deployTargets).toEqual([trackerDeploy]);
    expect(parseConfig({ ...valid, repo: "acme/tracker", tracker: { url: "https://t.example.org" } }).deployTargets).toEqual([
      { ...trackerDeploy, repo: "acme/tracker", url: "https://t.example.org" },
    ]);
    const two = { clusters: [{ name: "a", kubeconfig: "/a" }, { name: "b", kubeconfig: "/b" }], urls: valid.urls, repo: valid.repo };
    expect(parseConfig({ ...two, tracker: { cluster: "b" } }).deployTargets).toEqual([{ ...trackerDeploy, cluster: "b" }]);
    // No cluster named pune and none named for the tracker: there is nowhere to look, so no default target.
    expect(parseConfig(two).deployTargets).toEqual([]);
  });

  it("takes deploy targets from the config, and [] turns the check off", () => {
    const target = { repo: "acme/app", workflow: "Release", manifestPath: "deploy/app.yaml", cluster: "pune", namespace: "app", deployment: "web", containerName: "web", url: "https://app.example.org" };

    expect(parseConfig({ ...valid, deployTargets: [target] }).deployTargets).toEqual([target]);
    expect(parseConfig({ ...valid, deployTargets: [] }).deployTargets).toEqual([]);
    expect(() => parseConfig({ ...valid, deployTargets: [{ ...target, cluster: "nowhere" }] })).toThrow(/nowhere is not in clusters/);
    expect(() => parseConfig({ ...valid, deployTargets: [{ ...target, manifestPath: "../secret.yaml" }] })).toThrow(/directory/);
    expect(() => parseConfig({ ...valid, deployTargets: [{ ...target, workflow: " " }] })).toThrow(/workflow/);
    expect(() => parseConfig({ ...valid, deployTargets: [{ ...target, extra: 1 }] })).toThrow();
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

  it("defaults the user namespace prefix and the pulse, and takes them from the config", () => {
    const config = parseConfig({
      ...valid,
      clusters: [{ ...valid.clusters[0], userNamespacePrefix: "u-" }, { name: "pune2", kubeconfig: "/k", userNamespacePrefix: null }, { name: "pune3", kubeconfig: "/k" }],
      pulseSeconds: 10,
      pulseUrls: [],
    });
    expect(config.clusters.map((cluster) => cluster.userNamespacePrefix)).toEqual(["u-", null, "s-"]);
    expect(config.pulseSeconds).toBe(10);
    expect(config.pulseUrls).toEqual([]);
    expect(() => parseConfig({ ...valid, pulseSeconds: 1 })).toThrow(/pulseSeconds/);
    expect(() => parseConfig({ ...valid, pulseUrls: ["ftp://x.example"] })).toThrow(/pulseUrls/);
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
    ["an empty access string", { ...valid, access: { pune: "" } }, /access/],
    ["an empty kubeconfig", { ...valid, clusters: [{ name: "pune", kubeconfig: "" }] }, /kubeconfig/],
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
    ["a CronJob limit of zero", { ...valid, thresholds: { cronStaleMinutes: 0 } }, /cronStaleMinutes/],
    ["a watched CronJob without a namespace", { ...valid, diagnostics: { cronJobs: [{ name: "refresh" }] } }, /namespace/],
    ["a watched CronJob whose name is not a Kubernetes name", { ...valid, diagnostics: { cronJobs: [{ namespace: "tracker", name: "Refresh Job" }] } }, /Kubernetes object name/],
    [
      "a watched CronJob in a cluster that is not read",
      { ...valid, diagnostics: { cronJobs: [{ cluster: "rishihood", namespace: "tracker", name: "refresh" }] } },
      /rishihood is not in clusters[\s\S]*diagnostics\.cronJobs/,
    ],
    [
      "a log selector in a cluster that is not read",
      { ...valid, diagnostics: { logs: { selectors: [{ cluster: "mumbai", namespace: "tracker", labelSelector: "app=tracker" }] } } },
      /mumbai is not in clusters[\s\S]*diagnostics\.logs\.selectors/,
    ],
    ["a log selector that is more than a selector", { ...valid, diagnostics: { logs: { selectors: [{ namespace: "tracker", labelSelector: "app=tracker&follow=true" }] } } }, /label selector/],
    ["a log selector in a namespace that is not a name", { ...valid, diagnostics: { logs: { selectors: [{ namespace: "tracker/pods", labelSelector: "app=tracker" }] } } }, /namespace name/],
    ["a log signal with a name that is not a kind", { ...valid, diagnostics: { logs: { patterns: { "Rate Limited": ["rate limit"] } } } }, /Invalid key in record[\s\S]*Rate Limited/],
    ["a log signal with no pattern", { ...valid, diagnostics: { logs: { patterns: { "rate-limited": [] } } } }, /at least one pattern/],
    ["a log pattern that would match every line", { ...valid, diagnostics: { logs: { patterns: { "rate-limited": [" e "] } } } }, /at least 3 characters/],
    ["an empty refresh workflow name", { ...valid, diagnostics: { refreshWorkflow: "  " } }, /workflow name must not be empty/],
    ["an unknown diagnostics key", { ...valid, diagnostics: { execInto: "pod" } }, /execInto/],
    ["a threshold of the wrong type", { ...valid, thresholds: { certExpiryDays: "14" } }, /certExpiryDays/],
  ])("rejects %s", (_name, input, message) => {
    const parse = () => parseConfig(input, "night-shift.yaml");

    expect(parse).toThrow(ConfigError);
    expect(parse).toThrow(message);
    expect(parse).toThrow(/^night-shift\.yaml: /);
  });
});

describe("in-cluster http URLs", () => {
  it("accepts plain http service URLs in urls, pulseUrls and journeys", () => {
    const base = "http://chaos-web.night-shift-chaos:8080";
    const config = parseConfig({
      ...valid,
      urls: [{ url: `${base}/503`, cluster: "pune" }, `${base}/530`],
      pulseUrls: [`${base}/flap`],
      journeys: [{ name: "chaos-slow", url: `${base}/slow?ms=4000`, everySeconds: 30 }],
    });
    expect(config.urls).toEqual([`${base}/503`, `${base}/530`]);
    expect(config.pulseUrls).toEqual([`${base}/flap`]);
    expect(config.journeys[0]).toMatchObject({ url: `${base}/slow?ms=4000`, everySeconds: 30 });
  });
});

describe("loadConfig", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "night-shift-config-"));
    vi.stubEnv("NIGHT_SHIFT_CONFIG_DIR", dir);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  async function fixture(name: string, text: string): Promise<string> {
    const path = join(dir, name);
    await writeFile(path, text);
    return path;
  }

  it("takes an optional namespace for a site, and rejects one that is not a namespace name", () => {
    const config = parseConfig({ ...valid, urls: [{ url: "https://memory.airis.org.in", cluster: "pune", namespace: "team-memory" }, "https://cluster.nstsdc.org"] });
    expect(config.urlNamespaces).toEqual({ "https://memory.airis.org.in": "team-memory" });
    expect(parseConfig({ ...valid, urls: ["https://cluster.nstsdc.org"] }).urlNamespaces).toEqual({});
    expect(() => parseConfig({ ...valid, urls: [{ url: "https://memory.airis.org.in", namespace: "Not A Name" }] })).toThrow();
  });

  it("takes a cluster for a URL, the tracker and the refresh, and rejects one that is not in clusters", () => {
    const config = parseConfig({
      ...valid,
      urls: [{ url: "https://os.nstsdc.org", cluster: "pune" }, "https://cluster.nstsdc.org"],
      tracker: { cluster: "pune" },
    });
    expect(config.urls).toEqual(["https://os.nstsdc.org", "https://cluster.nstsdc.org"]);
    expect(config.urlClusters).toEqual({ "https://os.nstsdc.org": "pune" });
    // A URL, a journey and the tracker may name a cluster that is not read.
    expect(parseConfig({ ...valid, urls: [{ url: "https://os.nstsdc.org", cluster: "nowhere" }] }).urlClusters).toEqual({ "https://os.nstsdc.org": "nowhere" });
    expect(parseConfig({ ...valid, tracker: { cluster: "nowhere" } }).tracker.cluster).toBe("nowhere");
    expect(() => parseConfig({ ...valid, diagnostics: { cluster: "nowhere" } })).toThrow(/nowhere is not in clusters/);
    expect(parseConfig({ ...valid, clusters: [{ name: "rishihood", kubeconfig: "in-cluster" }, { name: "x" }] }).clusters[1]?.kubeconfig).toBeUndefined();
  });

  it("loads config/example.yaml", async () => {
    const example = fileURLToPath(new URL("../config/example.yaml", import.meta.url));

    await expect(loadConfig(example)).resolves.toEqual({
      access: { pune: "ssh nst-cluster, then sudo kubectl", rishihood: "ssh nst-rn1, then sudo -n k3s kubectl" },
      clusters: [
        { name: "pune", kubeconfig: "/secrets/pune.kubeconfig", ...userPrefix },
        { name: "rishihood", kubeconfig: "/secrets/rishihood.kubeconfig", ...userPrefix },
      ],
      ...defaultPulse,
      urls: ["https://os.nstsdc.org", "https://cluster.nstsdc.org", "https://memory.airis.org.in"],
      repo: "nst-sdc/Open-Source-Tracker-NST",
      urlClusters: {
        "https://os.nstsdc.org": "pune",
        "https://cluster.nstsdc.org": "pune",
        "https://memory.airis.org.in": "rishihood",
      },
      urlNamespaces: {},
      siteLabels: { "https://os.nstsdc.org": "Tracker", "https://cluster.nstsdc.org": "Pune dashboard", "https://memory.airis.org.in": "Team Memory" },
      issuesRepo,
      fixerRepos: ["saiudayagiri/Open-Source-Tracker-NST"],
      sonarProjects: [
        { key: "saiudayagiri_nst-night-shift", branch: "main", repo: "saiudayagiri/nst-night-shift" },
        { key: "saiudayagiri_Open-Source-Tracker-NST", branch: "main", repo: "saiudayagiri/Open-Source-Tracker-NST" },
      ],
      tracker: { ...defaultTracker, cluster: "pune" },
      // The example names the cluster the tracker runs in, so a CronJob that is missing there is a finding.
      diagnostics: {
        cluster: "pune",
        cronJobs: [{ cluster: "pune", namespace: "opensource-tracker", name: "opensource-tracker-refresh" }],
        logs: { selectors: [{ cluster: "pune", namespace: "opensource-tracker", labelSelector: "app=opensource-tracker" }], patterns: defaultPatterns },
        refreshWorkflow: "Incremental Cache Refresh",
      },
      deployTargets: [trackerDeploy],
      schedule: defaultSchedule,
      thresholds: defaultThresholds,
    });
  });

  it("loads JSON", async () => {
    const path = await fixture("night-shift.json", JSON.stringify(valid));

    await expect(loadConfig(path)).resolves.toEqual({
      ...valid,
      clusters: [{ ...valid.clusters[0], ...userPrefix }],
      ...defaultPulse,
      urlClusters: {},
      urlNamespaces: {},
      issuesRepo,
      fixerRepos: [],
      sonarProjects: [],
      tracker: defaultTracker,
      diagnostics: defaultDiagnostics,
      deployTargets: [trackerDeploy],
      schedule: defaultSchedule,
      thresholds: defaultThresholds,
    });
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

    await expect(loadConfig(path)).resolves.toEqual({
      ...valid,
      clusters: [{ ...valid.clusters[0], ...userPrefix }],
      ...defaultPulse,
      urlClusters: {},
      urlNamespaces: {},
      issuesRepo,
      fixerRepos: [],
      sonarProjects: [],
      tracker: defaultTracker,
      diagnostics: defaultDiagnostics,
      deployTargets: [trackerDeploy],
      schedule: defaultSchedule,
      thresholds: defaultThresholds,
    });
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

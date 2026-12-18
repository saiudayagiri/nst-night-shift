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
  trackerRefreshMaxAgeHours: 2,
};

const issuesRepo = "saiudayagiri/nst-night-shift";

describe("parseConfig", () => {
  it("fills in the default thresholds and the default issues repo", () => {
    expect(parseConfig(valid)).toEqual({ ...valid, issuesRepo, thresholds: defaultThresholds });
  });

  it("takes the issues repo from the config", () => {
    expect(parseConfig({ ...valid, issuesRepo: "nst-sdc/night-shift-issues" }).issuesRepo).toBe(
      "nst-sdc/night-shift-issues",
    );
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
    ["an empty URL list", { ...valid, urls: [] }, /at least one URL/],
    ["a URL that is not http(s)", { ...valid, urls: ["ftp://os.nstsdc.org"] }, /http\(s\) URL/],
    ["a URL without a scheme", { ...valid, urls: ["os.nstsdc.org"] }, /http\(s\) URL/],
    ["duplicate URLs", { ...valid, urls: [...valid.urls, ...valid.urls] }, /URLs must be unique/],
    ["a repo without an owner", { ...valid, repo: "Open-Source-Tracker-NST" }, /owner\/name/],
    ["an issues repo that is a URL", { ...valid, issuesRepo: "https://github.com/a/b" }, /owner\/name[\s\S]*issuesRepo/],
    ["an unknown key", { ...valid, kubeconfigs: [] }, /kubeconfigs/],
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
      thresholds: defaultThresholds,
    });
  });

  it("loads JSON", async () => {
    const path = await fixture("night-shift.json", JSON.stringify(valid));

    await expect(loadConfig(path)).resolves.toEqual({ ...valid, issuesRepo, thresholds: defaultThresholds });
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

    await expect(loadConfig(path)).resolves.toEqual({ ...valid, issuesRepo, thresholds: defaultThresholds });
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

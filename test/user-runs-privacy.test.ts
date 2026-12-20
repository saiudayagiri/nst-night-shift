import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reportNow } from "../src/agents/reporter.ts";
import type { UserRun } from "../src/checks/user-runs.ts";
import { buildCrew, MODEL_ID } from "../src/crew.ts";
import { newTick } from "../src/ticks.ts";
import { fileUserRunSink, privateFile, type WebhookFetch } from "../src/user-run-sink.ts";
import { fakeWorld, T0, type FakeWorld } from "./helpers/fake-world.ts";

let dataDir: string;
let world: FakeWorld;
/** Everything the model was shown. */
let prompts: string[];
let webhook: { url: string; body: string }[];

const ago = (minutes: number): string => new Date(T0 - minutes * 60_000).toISOString();
const NAMESPACES = ["s-alice", "s-bob", "s-carol", "s-dave", "s-erin", "s-fay"];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "night-shift-user-runs-"));
  world = fakeWorld();
  prompts = [];
  webhook = [];
  world.cluster.pods = [
    {
      metadata: { namespace: "s-alice", name: "train-1" },
      status: { phase: "Running", containerStatuses: [{ name: "main", lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: ago(10) } } }] },
    },
    {
      metadata: { namespace: "s-bob", name: "oom-2" },
      status: { phase: "Running", containerStatuses: [{ name: "main", lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: ago(5) } } }] },
    },
    {
      metadata: { namespace: "s-carol", name: "big-gpu", creationTimestamp: ago(90) },
      status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", message: "0/4 nodes are available: Insufficient nvidia.com/gpu." }] },
    },
    // A student's pod that crash-loops: the generic rules must not file it by namespace.
    {
      metadata: { namespace: "s-dave", name: "crashy", creationTimestamp: ago(600) },
      status: { phase: "Running", containerStatuses: [{ name: "c", restartCount: 50, state: { waiting: { reason: "CrashLoopBackOff" } } }] },
    },
  ];
  world.cluster.events = [{ involvedObject: { kind: "Pod", namespace: "s-erin", name: "w-1" }, reason: "NodeNotReady", lastTimestamp: ago(3) }];
  world.cluster.deployments = [
    { metadata: { namespace: "s-fay", name: "workspace" }, spec: { replicas: 1 }, status: { availableReplicas: 0, conditions: [{ type: "Available", status: "False", lastTransitionTime: ago(8) }] } },
  ];
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function crew(): ReturnType<typeof buildCrew> {
  const userRunFetch: WebhookFetch = (url, init) => {
    webhook.push({ url, body: init.body });
    return Promise.resolve({ status: 204 });
  };
  return buildCrew({
    ...world.options(),
    dataDir,
    userRunWebhook: "https://admin.example.org/hook?token=secret-token",
    userRunFetch,
    model: functionModel({
      id: MODEL_ID,
      respond: (request) => {
        const content = request.messages.at(-1)?.content;
        prompts.push(typeof content === "string" ? content : "");
        const shown = (JSON.parse(typeof content === "string" ? content : "{}") as { findings?: { fingerprint: string; severity: string }[] }).findings ?? [];
        return JSON.stringify({ findings: shown.map(({ fingerprint, severity }) => ({ fingerprint, severity })) });
      },
    }),
  });
}

/** All text of every issue and comment on GitHub, titles included. */
function everythingOnGitHub(): string {
  return JSON.stringify(world.github.issues);
}

function allFiles(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? allFiles(join(dir, entry.name)) : [join(dir, entry.name)]));
}

describe("user runs: privacy", () => {
  it("never lets a student namespace reach the Clerk, an issue, the model or the posted morning report", async () => {
    const night = crew();
    const result = await night.runTick(newTick(T0));
    expect(result.error).toBeUndefined();
    const outcome = result.outcome;

    // The public side has counts per cluster and reason, in two Findings.
    const publicFindings = outcome?.findings.filter((finding) => finding.kind.startsWith("user-run")) ?? [];
    expect(publicFindings.map((finding) => finding.detail).sort()).toEqual([
      "1 user run waiting over 30 min on pune: waiting for GPU 1",
      "4 user runs stopped on pune since the last tick: OOMKilled 2, no replicas available 1, node down 1",
    ]);
    expect(JSON.stringify(outcome?.findings)).not.toMatch(/\bs-[a-z]/);
    // The crash-looping student pod is nowhere in the generic findings either.
    expect(outcome?.findings.some((finding) => finding.kind === "pod-crashloop")).toBe(false);

    const report = await night.runReport(reportNow(new Date(T0 + 60_000), world.config.schedule.timeZone));
    expect(report.outcome).toBe("posted");

    const titles = world.github.issues.map((issue) => issue.title);
    expect(titles).toContain("User runs stopped: user-runs/pune (pune)");
    for (const text of [everythingOnGitHub(), report.text, JSON.stringify(outcome), prompts.join("\n"), allFiles(join(dataDir, "clerk")).map((file) => readFileSync(file, "utf8")).join("\n")]) {
      expect(text).not.toMatch(/\bs-[a-z]/);
      for (const namespace of NAMESPACES) {
        expect(text).not.toContain(namespace);
      }
    }
    // The posted comment on the report issue is among what was scanned.
    expect(world.github.issues.some((issue) => issue.comments.length > 0)).toBe(true);
  });

  it("writes the detail to the private file and the webhook, once, and keeps the webhook URL out of the run log", async () => {
    const night = crew();
    await night.runTick(newTick(T0));
    // The same tick again after a crash: nothing is written or posted twice.
    await night.runTick(newTick(T0));

    const lines = readFileSync(privateFile(dataDir, new Date(T0)), "utf8").trim().split("\n").map((line) => JSON.parse(line) as UserRun);
    expect(lines.map((run) => `${run.namespace}/${run.name}: ${run.reason}`).sort()).toEqual([
      "s-alice/train-1: OOMKilled",
      "s-bob/oom-2: OOMKilled",
      "s-carol/big-gpu: waiting for GPU",
      "s-erin/w-1: node down",
      "s-fay/workspace: no replicas available",
    ]);
    expect(lines.every((run) => run.cluster === "pune" && run.advice !== "")).toBe(true);
    expect(webhook).toHaveLength(1);
    expect(webhook[0]?.url).toBe("https://admin.example.org/hook?token=secret-token");
    expect((JSON.parse(webhook[0]?.body ?? "{}") as { runs: UserRun[] }).runs).toHaveLength(5);

    const runLog = allFiles(join(dataDir, "runlog")).map((file) => readFileSync(file, "utf8")).join("\n");
    expect(runLog).not.toContain("secret-token");
    expect(runLog).not.toMatch(/\bs-[a-z]/);
  });

  it("does nothing for a cluster with the prefix switched off", async () => {
    const off = fakeWorld();
    const config = { ...off.config, clusters: off.config.clusters.map((cluster) => ({ ...cluster, userNamespacePrefix: null })) };
    world = { ...world, config };
    const night = buildCrew({ ...world.options(), config, dataDir });
    const result = await night.runTick(newTick(T0));

    expect(result.outcome?.findings.some((finding) => finding.kind.startsWith("user-run"))).toBe(false);
    expect(existsSync(join(dataDir, "private"))).toBe(false);
  });
});

describe("personal workloads outside student namespaces: privacy", () => {
  const waiting = (reason: string) => [{ name: "c", image: "ghcr.io/x/y:1", restartCount: 50, state: { waiting: { reason } } }];
  const NAMES = /alice123|bob456|carol-train|dave-worker/;

  beforeEach(() => {
    world.cluster.pods = [
      { metadata: { namespace: "apps", name: "alice123-kortex-7d9f", creationTimestamp: ago(600) }, status: { phase: "Running", containerStatuses: waiting("ImagePullBackOff") } },
      { metadata: { namespace: "apps", name: "bob456-api-1", creationTimestamp: ago(600) }, status: { phase: "Running", containerStatuses: waiting("CrashLoopBackOff") } },
      // Not a student namespace, but the pod carries an owner label.
      { metadata: { namespace: "research", name: "carol-train-1", creationTimestamp: ago(600), labels: { "nst.io/owner": "set" } }, status: { phase: "Running", containerStatuses: waiting("CrashLoopBackOff") } },
      // A neighbour without a label is a normal finding.
      { metadata: { namespace: "research", name: "shared-tool-1", creationTimestamp: ago(600) }, status: { phase: "Running", containerStatuses: waiting("CrashLoopBackOff") } },
    ];
    world.cluster.events = [];
    world.cluster.deployments = [
      { metadata: { namespace: "apps", name: "alice123-kortex" }, spec: { replicas: 1 }, status: { availableReplicas: 0 } },
      { metadata: { namespace: "research", name: "dave-worker", labels: { owner: "set" } }, spec: { replicas: 1 }, status: { availableReplicas: 0 } },
    ];
  });

  function personalCrew(): ReturnType<typeof buildCrew> {
    const config = { ...world.config, clusters: world.config.clusters.map((cluster) => ({ ...cluster, userNamespaces: ["apps"] })) };
    return buildCrew({
      ...world.options(),
      config,
      dataDir,
      model: functionModel({
        id: MODEL_ID,
        respond: (request) => {
          const content = request.messages.at(-1)?.content;
          prompts.push(typeof content === "string" ? content : "");
          return JSON.stringify({ findings: [] });
        },
      }),
    });
  }

  it("never lets a personal workload name reach GitHub, a title, the report or the model, but counts and private detail exist", async () => {
    const night = personalCrew();
    const result = await night.runTick(newTick(T0));
    expect(result.error).toBeUndefined();
    const findings = result.outcome?.findings ?? [];

    expect(findings.filter((finding) => finding.kind === "user-run-stopped").map((finding) => finding.detail)).toEqual([
      "5 user runs stopped on pune since the last tick: crash-looping 2, deployment degraded 2, image pull failing 1",
    ]);
    // Only the unlabelled neighbour stays a normal finding, and nothing else about personal workloads.
    expect(findings.filter((finding) => ["pod-crashloop", "image-pull", "deployment-degraded"].includes(finding.kind)).map((finding) => finding.subject)).toEqual([
      "pod/research/shared-tool-1",
    ]);
    expect(JSON.stringify(findings)).not.toMatch(NAMES);

    const report = await night.runReport(reportNow(new Date(T0 + 60_000), world.config.schedule.timeZone));
    expect(report.outcome).toBe("posted");
    expect(world.github.issues.map((issue) => issue.title)).toContain("User runs stopped: user-runs/pune (pune)");
    for (const text of [everythingOnGitHub(), report.text, JSON.stringify(result.outcome), prompts.join("\n"), allFiles(join(dataDir, "clerk")).map((file) => readFileSync(file, "utf8")).join("\n")]) {
      expect(text).not.toMatch(NAMES);
    }
    expect(world.github.issues.some((issue) => issue.comments.length > 0)).toBe(true);

    const lines = readFileSync(privateFile(dataDir, new Date(T0)), "utf8").trim().split("\n").map((line) => JSON.parse(line) as UserRun);
    expect(lines.map((line) => `${line.namespace}/${line.name}: ${line.reason}`).sort()).toEqual([
      "apps/alice123-kortex-7d9f: image pull failing",
      "apps/alice123-kortex: deployment degraded",
      "apps/bob456-api-1: crash-looping",
      "research/carol-train-1: crash-looping",
      "research/dave-worker: deployment degraded",
    ]);
    expect(lines.every((line) => line.detail !== undefined && line.advice !== "")).toBe(true);
    const runLog = allFiles(join(dataDir, "runlog")).map((file) => readFileSync(file, "utf8")).join("\n");
    expect(runLog).not.toMatch(NAMES);
  });
});

describe("Night Shift's own namespace at start", () => {
  it("files nothing about night-shift in the first 10 minutes, and the usual after that", async () => {
    world.cluster.pods = [
      { metadata: { namespace: "night-shift", name: "ollama-0", creationTimestamp: new Date(Date.now() - 600_000).toISOString() }, status: { phase: "Running", containerStatuses: [{ name: "c", restartCount: 9, state: { waiting: { reason: "CrashLoopBackOff" } } }] } },
    ];
    world.cluster.events = [];
    world.cluster.deployments = [];
    const night = crew();
    const crashes = (tickAt: number) =>
      night.runTick(newTick(tickAt)).then((result) => result.outcome?.findings.filter((finding) => finding.subject === "pod/night-shift/ollama-0").length);
    expect(await crashes(Date.now() + 60_000)).toBe(0);
    expect(await crashes(Date.now() + 11 * 60_000)).toBe(1);
  });
});

describe("user-run sink", () => {
  const run = (key: string): UserRun => ({ key, cluster: "c", namespace: "s-x", name: "p", kind: "user-run-stopped", reason: "OOMKilled", advice: "more memory", at: new Date(T0).toISOString() });
  const log = { info: () => undefined, warn: () => undefined };

  it("survives a webhook that fails, and logs a code only", async () => {
    const warned: unknown[] = [];
    const sink = fileUserRunSink({
      dataDir,
      log: { info: () => undefined, warn: (event, fields) => void warned.push([event, fields]) },
      webhookUrl: "https://admin.example.org/secret",
      fetch: () => Promise.reject(new Error("connect failed for https://admin.example.org/secret")),
    });

    await expect(sink.record([run("a")], new Date(T0))).resolves.toBeUndefined();

    expect(JSON.stringify(warned)).not.toContain("secret");
    expect(readFileSync(privateFile(dataDir, new Date(T0)), "utf8")).toContain('"key":"a"');
  });

  it("is off without a URL, and writes nothing for no runs", async () => {
    const calls: string[] = [];
    const sink = fileUserRunSink({ dataDir, log, fetch: (url) => (calls.push(url), Promise.resolve({ status: 200 })) });

    await sink.record([], new Date(T0));
    await sink.record([run("a"), run("a")], new Date(T0));

    expect(calls).toEqual([]);
    expect(readFileSync(privateFile(dataDir, new Date(T0)), "utf8").trim().split("\n")).toHaveLength(1);
  });
});

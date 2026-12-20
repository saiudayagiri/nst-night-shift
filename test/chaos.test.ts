import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { parseConfig } from "../src/config.ts";
import { EXPECTATIONS, STUDENT_NAMESPACE, UP_ANNOTATION, allPassed, evaluateFindings, evaluatePrivacy, findingsSince, mergeConfigMap, mergeValues, renderTable } from "../deploy/chaos/lib.ts";

const dir = new URL("../deploy/chaos/", import.meta.url);
const read = (name: string, base: URL = dir): string => readFileSync(new URL(name, base), "utf8");

interface Doc {
  kind: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string> };
  spec?: { template?: { metadata?: { labels?: Record<string, string> }; spec?: PodSpec }; jobTemplate?: { spec?: { template?: { spec?: PodSpec } } } } & PodSpec;
  [key: string]: unknown;
}
interface PodSpec {
  nodeSelector?: Record<string, string>;
  containers?: { name: string; image: string; resources?: { limits?: Record<string, string>; requests?: Record<string, string> } }[];
}

function docs(name: string): Doc[] {
  const documents = parseAllDocuments(read(name));
  for (const document of documents) {
    expect(document.errors, name).toEqual([]);
  }
  return documents.map((document) => document.toJS() as Doc);
}

const all = [...docs("workloads.yaml"), ...docs("student.yaml")];
const NAMESPACES = ["night-shift-chaos", "s-chaos-test"];

function podSpecs(doc: Doc): PodSpec[] {
  const spec = doc.spec;
  if (doc.kind === "Pod") {
    return [spec as PodSpec];
  }
  const templated = spec?.template?.spec ?? spec?.jobTemplate?.spec?.template?.spec;
  return templated === undefined ? [] : [templated];
}

describe("chaos manifests", () => {
  it("parse, and hold exactly the two namespaces", () => {
    expect(all.filter((doc) => doc.kind === "Namespace").map((doc) => doc.metadata.name).sort()).toEqual(NAMESPACES);
    for (const doc of all) {
      if (doc.kind !== "Namespace") {
        expect(NAMESPACES, `${doc.kind} ${doc.metadata.name}`).toContain(doc.metadata.namespace);
      }
    }
  });

  it("labels every object and every pod template night-shift-chaos=true", () => {
    for (const doc of all) {
      expect(doc.metadata.labels?.["night-shift-chaos"], `${doc.kind} ${doc.metadata.name}`).toBe("true");
      const template = doc.spec?.template?.metadata?.labels;
      if (doc.spec?.template !== undefined) {
        expect(template?.["night-shift-chaos"], `${doc.metadata.name} pod template`).toBe("true");
      }
    }
  });

  it("pins every pod to node3, sets resource limits, and asks for no GPU", () => {
    const pods = all.flatMap((doc) => podSpecs(doc).map((pod) => ({ doc, pod })));
    expect(pods.length).toBeGreaterThanOrEqual(9);
    for (const { doc, pod } of pods) {
      expect(pod.nodeSelector, doc.metadata.name).toEqual({ "kubernetes.io/hostname": "node3" });
      for (const container of pod.containers ?? []) {
        expect(container.resources?.limits?.memory, `${doc.metadata.name} memory limit`).toBeTruthy();
        expect(container.resources?.limits?.cpu, `${doc.metadata.name} cpu limit`).toBeTruthy();
      }
    }
    expect(read("workloads.yaml") + read("student.yaml")).not.toMatch(/gpu/i);
  });

  it("uses only pinned busybox and node images, except the missing image on purpose", () => {
    const images = all.flatMap((doc) => podSpecs(doc).flatMap((pod) => (pod.containers ?? []).map((container) => container.image)));
    for (const image of images) {
      expect(image).toMatch(/^(busybox:1\.36|node:22-slim|docker\.io\/library\/night-shift-does-not-exist:0\.0\.1)$/);
    }
  });

  it("makes the problems it promises", () => {
    const byName = (name: string, kind?: string): Doc => {
      const found = all.find((doc) => doc.metadata.name === name && (kind === undefined ? doc.kind !== "Namespace" : doc.kind === kind));
      if (found === undefined) {
        throw new Error(`${name} is missing`);
      }
      return found;
    };
    expect(byName("oom").spec?.template?.spec?.containers?.[0]?.resources?.limits?.memory).toBe("32Mi");
    expect(byName("pending").spec?.containers?.[0]?.resources?.requests?.cpu).toBe("64");
    expect((byName("cron").spec as { suspend?: boolean }).suspend).toBe(true);
    expect(byName("waiting").metadata.namespace).toBe("s-chaos-test");
    expect((byName("stopped").spec as { backoffLimit?: number }).backoffLimit).toBe(0);
    expect(byName("chaos-web", "Service").kind).toBe("Service");
  });

  it("has a chaos-web script that parses and answers the five routes", () => {
    const map = all.find((doc) => doc.metadata.name === "chaos-web-script") as unknown as { data: Record<string, string> };
    const script = map.data["server.js"] ?? "";
    expect(() => new Script(script)).not.toThrow();
    for (const route of ["/ok", "/slow", "/503", "/530", "/flap"]) {
      expect(script).toContain(`"${route}"`);
    }
    expect(script).toContain("error code: 1033");
    expect(script).toContain("no available server");
  });
});

describe("chaos config overlay", () => {
  const baseText = read("config.yaml", new URL("../deploy/", import.meta.url));
  const { yaml, config } = mergeConfigMap(baseText, read("config-overlay.yaml"), "2026-01-01T00:00:00Z");

  it("merges into a config that validates", () => {
    const parsed = parseConfig(config, "merged");
    expect(parsed.schedule.tickMinutes).toBe(5);
    expect(parsed.urls).toContain("http://chaos-web.night-shift-chaos:8080/503");
    expect(parsed.urls).toContain("http://chaos-web.night-shift-chaos:8080/530");
    expect(parsed.urls).toHaveLength(6);
    expect(parsed.urlClusters["http://chaos-web.night-shift-chaos:8080/530"]).toBe("rishihood");
    expect(parsed.pulseUrls).toContain("http://chaos-web.night-shift-chaos:8080/flap");
    expect(parsed.journeys.find((journey) => journey.name === "chaos-slow")).toMatchObject({ everySeconds: 30, warnMs: 3000 });
    expect(parsed.journeys.find((journey) => journey.name === "chaos-crit")).toMatchObject({ everySeconds: 30, critMs: 10_000 });
    expect(parsed.journeys).toHaveLength(9);
    expect(parsed.diagnostics.cronJobs).toEqual([{ cluster: "rishihood", namespace: "night-shift-chaos", name: "cron" }]);
  });

  it("keeps the ConfigMap's identity and records the up time", () => {
    const map = parse(yaml) as { metadata: { name: string; namespace: string; annotations: Record<string, string> }; data: Record<string, string> };
    expect(map.metadata).toMatchObject({ name: "night-shift-config", namespace: "night-shift", annotations: { [UP_ANNOTATION]: "2026-01-01T00:00:00Z" } });
    expect(parseConfig(parse(map.data["config.yaml"] ?? ""))).toBeTruthy();
  });

  it("merges objects, appends lists and replaces scalars", () => {
    expect(mergeValues({ a: { b: 1, c: [1] }, d: 1 }, { a: { c: [2] }, d: 2, e: 3 })).toEqual({ a: { b: 1, c: [1, 2] }, d: 2, e: 3 });
  });
});

describe("chaos check table", () => {
  const seen = EXPECTATIONS.map((expected) => ({ kind: expected.kind, subject: `rishihood/night-shift-chaos/${expected.problem.split(" ")[0] ?? ""} chaos-web user-runs/rishihood` }));
  const clean = { github: "issue text", report: "report text", privateFiles: "/data/private/user-runs-2026-01-01.jsonl" };

  it("passes when every expected finding is seen and the privacy rules hold", () => {
    const rows = [...evaluateFindings(seen), ...evaluatePrivacy(clean)];
    expect(rows.filter((row) => !row.pass)).toEqual([]);
    expect(allPassed(rows)).toBe(true);
    expect(renderTable(rows)).toContain("ALL PASS");
  });

  it("fails the missing ones, and a kind seen on the wrong subject", () => {
    const rows = evaluateFindings([
      { kind: "pod-crashloop", subject: "rishihood/night-shift-chaos/crashloop-1" },
      { kind: "oom-killed", subject: "rishihood/somewhere-else/web-1" },
    ]);
    expect(rows.find((row) => row.name.startsWith("pod-crashloop"))?.pass).toBe(true);
    expect(rows.find((row) => row.name.startsWith("oom-killed"))?.pass).toBe(false);
    expect(rows.find((row) => row.name.startsWith("tunnel-down"))?.pass).toBe(false);
    expect(allPassed(rows)).toBe(false);
    expect(renderTable(rows)).toMatch(/FAIL {2}tunnel-down/);
    expect(renderTable(rows)).toMatch(/\d+ FAILED/);
  });

  it("fails privacy on a leak in GitHub or the report, or when the private file lacks the name", () => {
    expect(evaluatePrivacy({ ...clean, github: `Pod in ${STUDENT_NAMESPACE} stopped` }).map((row) => row.pass)).toEqual([false, true, true]);
    expect(evaluatePrivacy({ ...clean, report: STUDENT_NAMESPACE }).map((row) => row.pass)).toEqual([true, false, true]);
    expect(evaluatePrivacy({ ...clean, privateFiles: "" }).map((row) => row.pass)).toEqual([true, true, false]);
    expect(evaluatePrivacy({ github: undefined, report: undefined, privateFiles: undefined }).every((row) => !row.pass)).toBe(true);
  });

  it("reads findings only from tick.finished lines since up", () => {
    const line = (ts: string, event: string, kind: string): string => JSON.stringify({ ts, event, findings: [{ kind, subject: "x" }] });
    expect(
      findingsSince(
        [line("2026-01-01T00:00:00.000Z", "tick.finished", "old"), line("2026-01-01T01:00:00.000Z", "tick.finished", "new"), line("2026-01-01T01:00:00.000Z", "tick.failed", "no"), "not json", ""],
        "2026-01-01T00:30:00Z",
      ),
    ).toEqual([{ kind: "new", subject: "x" }]);
  });
});

describe("chaos.sh", () => {
  it("is an executable bash script that parses, with up, check and down", () => {
    expect(statSync(new URL("chaos.sh", dir)).mode & 0o111).not.toBe(0);
    execFileSync("bash", ["-n", new URL("chaos.sh", dir).pathname]);
    const text = read("chaos.sh");
    for (const word of ["up)", "check)", "down)", "deploy/target.sh", "$KUBECTL_REMOTE", "--ignore-not-found"]) {
      expect(text).toContain(word);
    }
  });
});

import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments, parse } from "yaml";
import { parseConfig } from "../src/config.ts";

const dir = new URL("../deploy/", import.meta.url);
const files = readdirSync(dir).sort();
const manifests = files.filter((name) => name.endsWith(".yaml"));
const PUNE_CONFIG = "config.pune.yaml";

interface Doc {
  kind: string;
  metadata: { name: string; namespace?: string };
  [key: string]: unknown;
}

function docsOf(name: string): Doc[] {
  const documents = parseAllDocuments(readFileSync(new URL(name, dir), "utf8"));
  for (const document of documents) {
    expect(document.errors, name).toEqual([]);
  }
  return documents.map((document) => document.toJS() as Doc);
}
const all = manifests.filter((name) => name !== PUNE_CONFIG).flatMap((name) => docsOf(name).map((doc) => ({ name, doc })));
const CLUSTER_SCOPED = new Set(["Namespace", "ClusterRoleBinding", "ClusterRole"]);

function first<T>(list: readonly T[]): T {
  const [item] = list;
  if (item === undefined) {
    throw new Error("the list is empty");
  }
  return item;
}

function shellcheckInstalled(): boolean {
  try {
    execFileSync("shellcheck", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** The Night Shift Deployment (the one that is not ollama). */
function nightShift(kind: string): Doc | undefined {
  return all.find(({ doc }) => doc.kind === kind && doc.metadata.name === "night-shift")?.doc;
}

describe("deploy manifests", () => {
  it("parse, and every namespaced object is in night-shift", () => {
    expect(manifests).toEqual(["config.pune.yaml", "config.yaml", "deployment.yaml", "namespace.yaml", "ollama-pull.yaml", "ollama.yaml", "pvc.yaml", "rbac.yaml"]);
    for (const { name, doc } of all) {
      expect(doc.kind, name).toBeTruthy();
      if (!CLUSTER_SCOPED.has(doc.kind)) {
        expect(doc.metadata.namespace, `${name} ${doc.kind}`).toBe("night-shift");
      }
    }
    expect(all.find(({ doc }) => doc.kind === "Namespace")?.doc.metadata.name).toBe("night-shift");
  });

  it("binds only view and night-shift-read-nodes to the night-shift ServiceAccount, and the latter reads nodes only", () => {
    const kinds = all.map(({ doc }) => doc.kind);
    expect(kinds.filter((kind) => /^(Cluster)?Role(Binding)?$/.test(kind)).sort()).toEqual(["ClusterRole", "ClusterRoleBinding", "ClusterRoleBinding"]);
    const bindings = all.filter(({ doc }) => doc.kind === "ClusterRoleBinding").map(
      ({ doc }) => doc as unknown as { roleRef: { kind: string; name: string }; subjects: unknown[] },
    );
    expect(bindings.map((binding) => binding.roleRef).sort((x, y) => x.name.localeCompare(y.name))).toEqual([
      { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "night-shift-read-nodes" },
      { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" },
    ]);
    for (const binding of bindings) {
      expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "night-shift", namespace: "night-shift" }]);
    }
    const role = all.find(({ doc }) => doc.kind === "ClusterRole")?.doc as unknown as { metadata: { name: string }; rules: unknown[] };
    expect(role.metadata.name).toBe("night-shift-read-nodes");
    expect(role.rules).toEqual([{ apiGroups: [""], resources: ["nodes"], verbs: ["get", "list", "watch"] }]);
  });

  it("has no Secret object and no secret value, and wires the optional keys as optional", () => {
    expect(all.map(({ doc }) => doc.kind)).not.toContain("Secret");
    const text = manifests.map((name) => readFileSync(new URL(name, dir), "utf8")).join("\n");
    expect(text).not.toMatch(/gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|-----BEGIN|https?:\/\/[^\s/]*:[^\s/@]*@/);
    const deployment = nightShift("Deployment") as unknown as {
      spec: { template: { spec: { containers: { env: { name: string; valueFrom?: { secretKeyRef: { name: string; optional?: boolean } } }[] }[] } } };
    };
    const refs = deployment.spec.template.spec.containers[0]?.env.filter((entry) => entry.valueFrom !== undefined) ?? [];
    expect(refs.map((entry) => entry.name)).toEqual(["GITHUB_TOKEN", "GITHUB_READ_TOKEN", "MODEL_API_KEY", "USER_RUN_WEBHOOK_URL"]);
    for (const entry of refs) {
      expect(entry.valueFrom?.secretKeyRef).toMatchObject({ name: "night-shift-secrets", optional: true });
    }
  });

  it("pins the pod to node3 with one Recreate replica, non-root, and the limits asked for", () => {
    const deployment = nightShift("Deployment") as unknown as {
      spec: {
        replicas: number;
        strategy: { type: string };
        template: {
          spec: {
            nodeSelector: Record<string, string>;
            serviceAccountName: string;
            automountServiceAccountToken: boolean;
            terminationGracePeriodSeconds: number;
            securityContext: Record<string, unknown>;
            containers: { command: string[]; resources: unknown; securityContext: Record<string, unknown> }[];
          };
        };
      };
    };
    const pod = deployment.spec.template.spec;
    expect(deployment.spec.replicas).toBe(1);
    expect(deployment.spec.strategy.type).toBe("Recreate");
    expect(pod.nodeSelector).toEqual({ "kubernetes.io/hostname": "node3" });
    expect(pod.serviceAccountName).toBe("night-shift");
    expect(pod.automountServiceAccountToken).toBe(true);
    expect(pod.terminationGracePeriodSeconds).toBe(30);
    expect(pod.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1000, fsGroup: 1000 });
    expect(pod.containers[0]?.resources).toEqual({ requests: { cpu: "100m", memory: "256Mi" }, limits: { cpu: "1", memory: "768Mi" } });
    expect(pod.containers[0]?.securityContext).toMatchObject({ readOnlyRootFilesystem: true });
    expect(pod.containers[0]?.command).toEqual(["node", "src/main.ts", "--config", "/etc/night-shift/config.yaml"]);
    const text = readFileSync(new URL("deployment.yaml", dir), "utf8");
    expect(text).toContain("NIGHT_SHIFT_REF_PLACEHOLDER");
    expect(text).not.toMatch(/soul-master|optiplex|node4|soul00/);
  });

  it("keeps a 1Gi local-path claim, and the ServiceAccount does not auto-mount a token", () => {
    const pvc = all.find(({ doc }) => doc.kind === "PersistentVolumeClaim" && doc.metadata.name === "night-shift-data")?.doc as unknown as { metadata: { name: string }; spec: { storageClassName: string; resources: { requests: { storage: string } } } };
    expect(pvc.metadata.name).toBe("night-shift-data");
    expect(pvc.spec).toMatchObject({ storageClassName: "local-path", resources: { requests: { storage: "1Gi" } } });
    expect(all.find(({ doc }) => doc.kind === "ServiceAccount")?.doc.automountServiceAccountToken).toBe(false);
  });

  it("carries a config the program accepts, with rishihood read in-cluster and pune left out", () => {
    const map = all.find(({ doc }) => doc.kind === "ConfigMap")?.doc as unknown as { data: Record<string, string> };
    const config = parseConfig(parse(map.data["config.yaml"] ?? ""), "deploy/config.yaml");
    expect(config.clusters.map((cluster) => [cluster.name, cluster.kubeconfig])).toEqual([["rishihood", "in-cluster"]]);
    expect(config.repo).toBe("nst-sdc/Open-Source-Tracker-NST");
    expect(config.issuesRepo).toBe("saiudayagiri/nst-night-shift");
    expect(config.access).toEqual({ pune: "ssh nst-cluster, then sudo kubectl", rishihood: "ssh nst-rn1, then sudo -n k3s kubectl" });
    expect(config.urls).toHaveLength(4);
    expect(config.urlClusters["https://os.nstsdc.org"]).toBe("pune");
    expect(config.urlClusters["https://memory.airis.org.in"]).toBe("rishihood");
  });

  it("probes the fragile tracker lightly: its journeys every 5 minutes, and only its health route in the 30 s pulse", () => {
    const map = all.find(({ doc }) => doc.kind === "ConfigMap")?.doc as unknown as { data: Record<string, string> };
    const config = parseConfig(parse(map.data["config.yaml"] ?? ""), "deploy/config.yaml");

    expect(config.pulseSeconds).toBe(30);
    expect(config.pulseUrls.filter((url) => url.includes("os.nstsdc.org"))).toEqual(["https://os.nstsdc.org/api/health"]);
    for (const journey of config.journeys) {
      expect(journey.everySeconds, journey.name).toBe(journey.url.includes("os.nstsdc.org") ? 300 : 60);
    }
  });
});

describe("container env", () => {
  it("never names a variable twice in one container", () => {
    for (const { name, doc } of all) {
      const spec = doc as unknown as { spec?: { template?: { spec?: { containers?: { name: string; env?: { name: string }[] }[]; initContainers?: { name: string; env?: { name: string }[] }[] } } } };
      const pod = spec.spec?.template?.spec;
      for (const container of [...(pod?.containers ?? []), ...(pod?.initContainers ?? [])]) {
        const names = (container.env ?? []).map((entry) => entry.name);
        expect(names.filter((entry, index) => names.indexOf(entry) !== index), `${name} ${container.name}`).toEqual([]);
      }
    }
  });
});

describe("the CPU model", () => {
  interface Container {
    image: string;
    env?: { name: string; value?: string }[];
    command?: string[];
    resources: { requests: Record<string, string>; limits: Record<string, string> };
    volumeMounts?: { name: string; mountPath: string }[];
  }
  const ollama = all.find(({ doc }) => doc.kind === "Deployment" && doc.metadata.name === "ollama")?.doc as unknown as {
    spec: { replicas: number; template: { spec: { nodeSelector: Record<string, string>; initContainers?: unknown; containers: Container[] } } };
  };
  const container = first(ollama.spec.template.spec.containers);

  it("is in night-shift, pinned to node3, on a pinned image, with no GPU and the asked-for limits", () => {
    expect(ollama.spec.replicas).toBe(1);
    expect(ollama.spec.template.spec.nodeSelector).toEqual({ "kubernetes.io/hostname": "node3" });
    expect(container.image).toMatch(/^ollama\/ollama:\d+\.\d+\.\d+$/);
    expect(container.resources).toEqual({ requests: { cpu: "500m", memory: "3Gi" }, limits: { cpu: "3", memory: "5Gi" } });
    expect(JSON.stringify(container.resources)).not.toMatch(/gpu/i);
    expect(ollama.spec.template.spec.initContainers).toBeUndefined();
    expect(Object.fromEntries((container.env ?? []).map((entry) => [entry.name, entry.value]))).toEqual({ OLLAMA_NUM_PARALLEL: "1", OLLAMA_KEEP_ALIVE: "24h" });
  });

  it("keeps its models on a 10Gi local-path claim and serves them on a ClusterIP Service on 11434", () => {
    const pvc = all.find(({ doc }) => doc.kind === "PersistentVolumeClaim" && doc.metadata.name === "ollama-models")?.doc as unknown as { spec: { storageClassName: string; resources: { requests: { storage: string } } } };
    expect(pvc.spec).toMatchObject({ storageClassName: "local-path", resources: { requests: { storage: "10Gi" } } });
    expect(container.volumeMounts).toEqual([{ name: "models", mountPath: "/root/.ollama" }]);
    const service = all.find(({ doc }) => doc.kind === "Service")?.doc as unknown as { metadata: { name: string }; spec: { type: string; ports: { port: number }[] } };
    expect(service.metadata.name).toBe("ollama");
    expect(service.spec).toMatchObject({ type: "ClusterIP", ports: [{ port: 11434 }] });
  });

  it("pulls qwen2.5:3b once through a Job against the Service, and Night Shift points at it with plain env", () => {
    const job = all.find(({ doc }) => doc.kind === "Job")?.doc as unknown as { metadata: { name: string; namespace: string }; spec: { template: { spec: { containers: Container[] } } } };
    const pull = first(job.spec.template.spec.containers);
    expect(job.metadata).toMatchObject({ name: "ollama-pull", namespace: "night-shift" });
    expect(pull.command).toEqual(["ollama", "pull", "qwen2.5:3b"]);
    expect(pull.env).toEqual([{ name: "OLLAMA_HOST", value: "http://ollama:11434" }]);
    expect(pull.image).toBe(container.image);

    const app = nightShift("Deployment") as unknown as { spec: { template: { spec: { containers: Container[] } } } };
    const plain = Object.fromEntries((app.spec.template.spec.containers[0]?.env ?? []).filter((entry) => entry.value !== undefined).map((entry) => [entry.name, entry.value]));
    expect(plain).toMatchObject({ MODEL_BASE_URL: "http://ollama.night-shift:11434/v1", MODEL_NAME: "qwen2.5:3b", MODEL_TIMEOUT_SECONDS: "300" });
  });

  it("is applied by deploy.sh, which says how to run the pull Job", () => {
    const script = readFileSync(new URL("deploy.sh", dir), "utf8");
    expect(script).toContain("deploy/ollama.yaml");
    expect(script).toContain("deploy/ollama-pull.yaml");
  });
});

describe("deploy scripts", () => {
  const scripts = files.filter((name) => name.endsWith(".sh"));

  it("are executable bash scripts that parse", () => {
    expect(scripts).toEqual(["deploy.sh", "logs.sh", "pull-the-plug.sh", "secrets.sh", "target.sh"]);
    for (const name of scripts) {
      expect(statSync(new URL(name, dir)).mode & 0o111, name).not.toBe(0);
      execFileSync("bash", ["-n", new URL(name, dir).pathname]);
    }
  });

  it("take secrets from the environment, not arguments", () => {
    const text = readFileSync(new URL("secrets.sh", dir), "utf8");
    expect(text).not.toMatch(/\$1|\$@|\$\*/);
    expect(text).toContain("${!key:-}");
  });

  it("deploy.sh refuses a dirty tree or an unpushed HEAD, and pins the ref", () => {
    const text = readFileSync(new URL("deploy.sh", dir), "utf8");
    expect(text).toContain("git status --porcelain");
    expect(text).toContain("git branch -r --contains");
    expect(text).toContain("git rev-parse HEAD");
    expect(text).toContain("--dry-run=server");
  });

  it.skipIf(!shellcheckInstalled())("are shellcheck-clean when shellcheck is installed", () => {
    expect(() => { shellcheck(); }).not.toThrow();
  });

  function shellcheck(): void {
    execFileSync("shellcheck", scripts.map((name) => new URL(name, dir).pathname));
  }
});

function targetVars(target: string, extra: Record<string, string> = {}): Record<string, string> {
  const out = execFileSync(
    "bash",
    ["-c", '. deploy/target.sh; printf "%s\\n" "$HOST" "$KUBECTL_REMOTE" "$NODE" "$CONFIG" "$CLUSTER" "$OLLAMA_NODE"'],
    { cwd: new URL("../", import.meta.url).pathname, env: { PATH: process.env.PATH ?? "", TARGET: target, ...extra }, encoding: "utf8" },
  ).split("\n");
  return { host: out[0] ?? "", kubectl: out[1] ?? "", node: out[2] ?? "", config: out[3] ?? "", cluster: out[4] ?? "", ollamaNode: out[5] ?? "" };
}

describe("deploy targets", () => {
  it("has a table: rishihood is the default, pune uses nst-cluster, plain kubectl and nst-n4", () => {
    const rishihood = { host: "nst-rn1", kubectl: "sudo -n k3s kubectl", node: "node3", config: "deploy/config.yaml", cluster: "rishihood", ollamaNode: "node3" };
    expect(targetVars("rishihood")).toEqual(rishihood);
    expect(targetVars("")).toEqual(rishihood);
    expect(targetVars("pune")).toEqual({ host: "nst-cluster", kubectl: "kubectl", node: "nst-n4", config: "deploy/config.pune.yaml", cluster: "pune", ollamaNode: "nst-n2" });
    expect(() => targetVars("mars")).toThrow();
  });

  it("never picks nst-n8..nst-n11", () => {
    const text = readFileSync(new URL("target.sh", dir), "utf8");
    for (const target of ["rishihood", "pune"]) {
      expect(targetVars(target).node).not.toMatch(/^nst-n(8|9|10|11)$/);
      expect(targetVars(target).ollamaNode).not.toMatch(/^nst-n(8|9|10|11)$/);
    }
    expect(text).toMatch(/nst-n8 \| nst-n9 \| nst-n10 \| nst-n11\)/);
    expect(text.match(/\bNODE=/g)).toHaveLength(2);
    expect(text.match(/OLLAMA_NODE=/g)).toHaveLength(2);
  });

  it("pins Night Shift to NODE and Ollama (and its pull) to OLLAMA_NODE", () => {
    for (const [name, fn, node] of [["deployment.yaml", "for_target", "nst-n4"], ["ollama.yaml", "for_ollama", "nst-n2"], ["ollama-pull.yaml", "for_ollama", "nst-n2"]] as const) {
      const out = execFileSync("bash", ["-c", `. deploy/target.sh; ${fn} deploy/${name}`], {
        cwd: new URL("../", import.meta.url).pathname,
        env: { PATH: process.env.PATH ?? "", TARGET: "pune" },
        encoding: "utf8",
      });
      expect(out, name).toContain(`kubernetes.io/hostname: ${node}`);
      expect(out, name).not.toMatch(/hostname: node3/);
    }
  });

  it("has a config.pune.yaml the program accepts, with the in-cluster cluster named pune and the tracker checks on", () => {
    const [doc] = docsOf(PUNE_CONFIG) as unknown as { kind: string; metadata: { name: string; namespace: string }; data: Record<string, string> }[];
    expect(doc?.metadata).toEqual({ name: "night-shift-config", namespace: "night-shift" });
    const config = parseConfig(parse(doc?.data["config.yaml"] ?? ""), PUNE_CONFIG);
    expect(config.clusters.map((cluster) => [cluster.name, cluster.kubeconfig, cluster.userNamespacePrefix])).toEqual([["pune", "in-cluster", "s-"]]);
    expect(config.access?.pune).toBe("ssh nst-cluster, then kubectl");
    expect(config.urlClusters["https://cluster.airis.org.in"]).toBe("rishihood");
    expect(config.pulseUrls).toContain("https://cluster.airis.org.in");
    expect(config.diagnostics.cronJobs).toEqual([expect.objectContaining({ cluster: "pune", namespace: "opensource-tracker", name: "opensource-tracker-refresh" })]);
    expect(config.deployTargets.map((target) => [target.cluster, target.namespace])).toEqual([["pune", "opensource-tracker"]]);
    expect(config.journeys.length).toBeGreaterThan(0);
  });

  it("deploy.sh TARGET=pune in dry mode talks to nst-cluster with plain kubectl and pins nst-n4", () => {
    const bin = mkdtempSync(join(tmpdir(), "nst-deploy-"));
    const log = join(bin, "ssh.log");
    const fake = (name: string, body: string): void => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    fake("ssh", `echo "ARGS $*" >> "${log}"; cat >> "${log}"`);
    fake("git", 'case "$1" in status) ;; rev-parse) echo abc123 ;; branch) echo origin/main ;; esac');
    const out = execFileSync("bash", ["deploy/deploy.sh"], {
      cwd: new URL("../", import.meta.url).pathname,
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, TARGET: "pune", DRY: "1" },
      encoding: "utf8",
    });
    const calls = readFileSync(log, "utf8");
    expect(out).toContain("deploying abc123 to pune (node nst-n4, ollama on nst-n2)");
    expect(calls).toContain("ARGS nst-cluster kubectl apply --dry-run=server -f -");
    const argLines = calls.split("\n").filter((line) => line.startsWith("ARGS "));
    expect(argLines.length).toBeGreaterThan(3);
    for (const line of argLines) {
      expect(line).toMatch(/^ARGS nst-cluster kubectl apply --dry-run=server -f -$/);
    }
    expect(calls).toContain("kubernetes.io/hostname: nst-n4");
    expect(calls).toContain("kubernetes.io/hostname: nst-n2");
    expect(calls).not.toContain("hostname: node3");
    expect(calls).toContain("name: pune");
    expect(calls).toContain("abc123");
    expect(calls).not.toContain("NIGHT_SHIFT_REF_PLACEHOLDER");
  });
});

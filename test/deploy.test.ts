import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAllDocuments, parse } from "yaml";
import { parseConfig } from "../src/config.ts";

const dir = new URL("../deploy/", import.meta.url);
const files = readdirSync(dir).sort();
const manifests = files.filter((name) => name.endsWith(".yaml"));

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
const all = manifests.flatMap((name) => docsOf(name).map((doc) => ({ name, doc })));
const CLUSTER_SCOPED = new Set(["Namespace", "ClusterRoleBinding", "ClusterRole"]);

describe("deploy manifests", () => {
  it("parse, and every namespaced object is in night-shift", () => {
    expect(manifests).toEqual(["config.yaml", "deployment.yaml", "namespace.yaml", "pvc.yaml", "rbac.yaml"]);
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
    const deployment = all.find(({ doc }) => doc.kind === "Deployment")?.doc as unknown as {
      spec: { template: { spec: { containers: { env: { name: string; valueFrom?: { secretKeyRef: { name: string; optional?: boolean } } }[] }[] } } };
    };
    const refs = deployment.spec.template.spec.containers[0]?.env.filter((entry) => entry.valueFrom !== undefined) ?? [];
    expect(refs.map((entry) => entry.name)).toEqual(["GITHUB_TOKEN", "GITHUB_READ_TOKEN", "MODEL_BASE_URL", "MODEL_NAME", "USER_RUN_WEBHOOK_URL"]);
    for (const entry of refs) {
      expect(entry.valueFrom?.secretKeyRef).toMatchObject({ name: "night-shift-secrets", optional: true });
    }
  });

  it("pins the pod to node3 with one Recreate replica, non-root, and the limits asked for", () => {
    const deployment = all.find(({ doc }) => doc.kind === "Deployment")?.doc as unknown as {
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
    const pvc = all.find(({ doc }) => doc.kind === "PersistentVolumeClaim")?.doc as unknown as { metadata: { name: string }; spec: { storageClassName: string; resources: { requests: { storage: string } } } };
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
});

describe("deploy scripts", () => {
  const scripts = files.filter((name) => name.endsWith(".sh"));

  it("are executable bash scripts that parse", () => {
    expect(scripts).toEqual(["deploy.sh", "logs.sh", "pull-the-plug.sh", "secrets.sh"]);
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

  it("are shellcheck-clean when shellcheck is installed", (context) => {
    let installed = true;
    try {
      execFileSync("shellcheck", ["--version"], { stdio: "ignore" });
    } catch {
      installed = false;
    }
    if (!installed) {
      context.skip();
    }
    execFileSync("shellcheck", scripts.map((name) => new URL(name, dir).pathname));
  });
});

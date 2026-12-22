/**
 * Where a problem is, for the commands a runbook gives. The runbooks are written for the tracker's
 * namespace; a finding about another namespace, or a site that config does not place, must not get
 * that namespace's commands.
 */

/** The namespace the runbooks are written with. */
export const RUNBOOK_NAMESPACE = "opensource-tracker";

/** Subjects that are `<resource>/<namespace>/<name>`. */
const NAMESPACED = new Set(["deployment", "replicaset", "daemonset", "statefulset", "job", "cronjob", "pod", "pvc", "service", "ingress", "tls"]);

/** The namespace a finding's own subject names, or undefined for a subject that is not namespaced. */
export function subjectNamespace(subject: string | undefined): string | undefined {
  const [head, namespace, name] = (subject ?? "").split("/");
  return head !== undefined && NAMESPACED.has(head) && namespace !== undefined && namespace !== "" && name !== undefined && name !== "" ? namespace : undefined;
}

/** The host of a `site/<host><path>`, `host/<host>` or `tracker/<host>` subject. */
export function subjectHost(subject: string | undefined): string | undefined {
  return /^(?:site|host|tracker)\/([^/]+)/.exec(subject ?? "")?.[1];
}

/** The part of the config that places a site. */
export interface SitePlacement {
  readonly urls: readonly string[];
  readonly urlClusters?: Readonly<Record<string, string>> | undefined;
  readonly urlNamespaces?: Readonly<Record<string, string>> | undefined;
  readonly tracker: { readonly url: string };
}

function hostOfUrl(url: string): string {
  return URL.canParse(url) ? new URL(url).host : url;
}

export interface Place {
  /** The cluster whose shell to use. */
  readonly cluster?: string;
  /** The namespace the commands name. Undefined: not known, so no kubectl command may guess one. */
  readonly namespace?: string;
  /** The tracker's own namespace is the one the runbooks are written for. */
  readonly runbookDefault: boolean;
}

/**
 * The cluster and namespace of a finding: its own namespaced subject, or for a site the config's
 * `urls[].cluster` and `urls[].namespace`. The tracker and its deploys are in the runbooks' namespace.
 */
export function placeOf(config: SitePlacement & { readonly clusters: readonly { readonly name: string }[] }, scope: string | undefined, subject: string | undefined): Place {
  const clusterScope = scope !== undefined && config.clusters.some((cluster) => cluster.name === scope) ? scope : undefined;
  const own = subjectNamespace(subject);
  if (own !== undefined) {
    return { ...(clusterScope === undefined ? {} : { cluster: clusterScope }), namespace: own, runbookDefault: false };
  }
  const host = subjectHost(subject);
  if (host !== undefined) {
    const url = config.urls.find((candidate) => hostOfUrl(candidate) === host);
    const cluster = url === undefined ? undefined : config.urlClusters?.[url];
    const namespace = url === undefined ? undefined : config.urlNamespaces?.[url];
    const tracker = host === hostOfUrl(config.tracker.url);
    return {
      ...(cluster === undefined ? (clusterScope === undefined ? {} : { cluster: clusterScope }) : { cluster }),
      ...(namespace === undefined ? {} : { namespace }),
      runbookDefault: tracker && namespace === undefined,
    };
  }
  return { ...(clusterScope === undefined ? {} : { cluster: clusterScope }), runbookDefault: scope === "tracker" || scope === "deploys" };
}

const ACCESS_COMMENT = "# <access for this cluster>";

/**
 * Runbook text with the namespace of the finding. With a namespace, every `-n opensource-tracker` is
 * replaced. Without one, a command line is dropped unless the problem is the tracker's own, and a
 * command inside a sentence names `<namespace>`: a wrong namespace is worse than none.
 */
export function withNamespace(text: string, namespace: string | undefined, runbookDefault: boolean): string {
  const flag = `-n ${RUNBOOK_NAMESPACE}`;
  if (namespace !== undefined) {
    return text.replaceAll(flag, `-n ${namespace}`);
  }
  if (runbookDefault || !text.includes(flag)) {
    return text;
  }
  const kept = text
    .split("\n")
    .flatMap((line) => {
      if (!line.includes(flag)) {
        return [line];
      }
      return /^\s*(?:sudo\s+)?kubectl\b/.test(line) ? [] : [line.replaceAll(flag, "-n <namespace>")];
    });
  const rest = kept.join("\n");
  return rest.replaceAll("<access for this cluster>", "").includes("kubectl") ? rest : kept.filter((line) => line.trim() !== ACCESS_COMMENT).join("\n");
}

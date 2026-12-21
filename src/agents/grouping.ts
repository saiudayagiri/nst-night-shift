import { fingerprintOf, SEVERITIES, type Finding, type Severity } from "../findings.ts";

/**
 * Root-cause grouping, after the Diagnostician (plain code, no model). Two groups:
 *
 * - `volume-mount-failed` on two or more nodes of one scope in one tick: one root of subject
 *   `cluster/<scope>/volumes`. Its fingerprint does not depend on the nodes.
 * - the findings of one host (`site-down`, `no-backend`, `site-flapping`, `slow-request`), two or more
 *   in one tick: one root per host. The worst symptom (site-down/no-backend > site-flapping >
 *   slow-request) gives the root its kind and title; the fingerprint is (scope, "site-health", host),
 *   so it holds when the worst symptom changes.
 *
 * The grouped findings stay in the list as symptoms (`rootCause` is the group's fingerprint, so the
 * Clerk gives them no issue and lists them under "Also affected").
 */

const VOLUME_KIND = "volume-mount-failed";
const SITE_HEALTH = "site-health";
/** From the worst to the least bad. */
const SITE_PRECEDENCE = ["site-down", "no-backend", "site-flapping", "slow-request"] as const;
const SITE_KINDS: readonly string[] = SITE_PRECEDENCE;
const MAX_PART_CHARS = 200;

const VOLUME_ROOT_SUBJECT = /^cluster\/[^/]+\/volumes$/;
const SITE_ROOT_SUBJECT = /^site\/([^/]+)$/;

function worst(a: Severity, b: Severity): Severity {
  return SEVERITIES.indexOf(a) >= SEVERITIES.indexOf(b) ? a : b;
}

function firstLine(text: string): string {
  const line = (text.split("\n")[0] ?? "").replaceAll(/\s+/g, " ").trim();
  return line.length > MAX_PART_CHARS ? `${line.slice(0, MAX_PART_CHARS - 1)}…` : line;
}

/** The host a site-health member is about: `site/<host><path>` or `host/<host>`. */
function hostOfMember(finding: Finding): string | undefined {
  return /^(?:site|host)\/([^/?]+)/.exec(finding.subject)?.[1];
}

export function volumeGroupFingerprint(scope: string): string {
  return fingerprintOf(scope, VOLUME_KIND, `cluster/${scope}/volumes`);
}

export function siteHealthFingerprint(scope: string, host: string): string {
  return fingerprintOf(scope, SITE_HEALTH, host);
}

/** Whether a finding is a root made by `groupRoots`. Its detail then keeps one line per member. */
export function isGroupRoot(finding: Finding): boolean {
  if (finding.kind === VOLUME_KIND && VOLUME_ROOT_SUBJECT.test(finding.subject)) {
    return finding.fingerprint === volumeGroupFingerprint(finding.cluster);
  }
  const host = SITE_ROOT_SUBJECT.exec(finding.subject)?.[1];
  return host !== undefined && SITE_KINDS.includes(finding.kind) && finding.fingerprint === siteHealthFingerprint(finding.cluster, host);
}

/** The number of nodes a grouped volume root names (from its detail's first line, `5 nodes: ...`). */
export function groupedNodeCount(finding: Finding): number | undefined {
  const match = /^(\d+) nodes\b/.exec(finding.detail);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

function earliest(findings: readonly Finding[]): string {
  return findings.map((finding) => finding.firstSeen).toSorted((a, b) => Date.parse(a) - Date.parse(b))[0] ?? "";
}

function isRoot(finding: Finding): boolean {
  return finding.rootCause === undefined || finding.rootCause === finding.fingerprint;
}

function volumeLine(finding: Finding): string {
  const node = /^node\/([^/]+)/.exec(finding.subject)?.[1] ?? finding.subject;
  const match = /^(\d+) pods? on .*\((\d+) failures?\)/.exec(finding.detail);
  return match === null ? `${node}: ${firstLine(finding.detail)}` : `${node}: ${match[1] ?? "?"} pods, ${match[2] ?? "?"} failures`;
}

function groupVolumes(findings: readonly Finding[]): Finding[] {
  const byScope = new Map<string, Finding[]>();
  for (const finding of findings) {
    if (finding.kind === VOLUME_KIND && finding.subject.startsWith("node/") && isRoot(finding)) {
      byScope.set(finding.cluster, [...(byScope.get(finding.cluster) ?? []), finding]);
    }
  }
  const roots: Finding[] = [];
  for (const [scope, members] of byScope) {
    const nodes = new Set(members.map((member) => /^node\/([^/]+)/.exec(member.subject)?.[1] ?? member.subject));
    if (nodes.size < 2) {
      continue;
    }
    const sorted = members.toSorted((a, b) => a.subject.localeCompare(b.subject));
    const fingerprint = volumeGroupFingerprint(scope);
    roots.push({
      fingerprint,
      cluster: scope,
      kind: VOLUME_KIND,
      severity: members.reduce<Severity>((sum, member) => worst(sum, member.severity), "info"),
      subject: `cluster/${scope}/volumes`,
      detail: [`${String(nodes.size)} nodes cannot mount their volumes:`, ...sorted.map(volumeLine)].join("\n"),
      firstSeen: earliest(members),
      rootCause: fingerprint,
      why: `Root cause: pods on ${String(nodes.size)} nodes cannot mount their volumes (storage, not one node). No other finding of this tick explains it.`,
      affects: [...new Set(members.flatMap((member) => member.affects ?? []))].toSorted((a, b) => a.localeCompare(b)),
    });
  }
  return roots;
}

function groupSites(findings: readonly Finding[]): Finding[] {
  const byHost = new Map<string, Finding[]>();
  for (const finding of findings) {
    const host = hostOfMember(finding);
    if (host !== undefined && SITE_KINDS.includes(finding.kind) && isRoot(finding)) {
      const key = JSON.stringify([finding.cluster, host]);
      byHost.set(key, [...(byHost.get(key) ?? []), finding]);
    }
  }
  const roots: Finding[] = [];
  for (const [key, members] of byHost) {
    if (members.length < 2) {
      continue;
    }
    const [scope = "", host = ""] = JSON.parse(key) as string[];
    const ranked = members.toSorted((a, b) => SITE_KINDS.indexOf(a.kind) - SITE_KINDS.indexOf(b.kind) || a.subject.localeCompare(b.subject));
    const top = ranked[0];
    if (top === undefined) {
      continue;
    }
    const fingerprint = siteHealthFingerprint(scope, host);
    roots.push({
      fingerprint,
      cluster: scope,
      kind: top.kind,
      severity: members.reduce<Severity>((sum, member) => worst(sum, member.severity), "info"),
      subject: `site/${host}`,
      detail: [`${String(members.length)} problems on ${host}:`, ...ranked.map((member) => `${member.kind} ${member.subject}: ${firstLine(member.detail)}`)].join("\n"),
      firstSeen: earliest(members),
      rootCause: fingerprint,
      why: `Root cause: ${host} has ${String(members.length)} related problems; the worst is ${top.kind}. No other finding of this tick explains it.`,
    });
  }
  return roots;
}

/**
 * Adds the group roots to the diagnosed findings and points the grouped findings (and whatever was
 * blamed on them) at the new root. The order of the others is kept; the roots come last.
 */
export function groupRoots(findings: readonly Finding[]): Finding[] {
  const roots = [...groupVolumes(findings), ...groupSites(findings)];
  if (roots.length === 0) {
    return [...findings];
  }
  // old root fingerprint -> group root
  const moved = new Map<string, Finding>();
  for (const root of roots) {
    for (const finding of findings) {
      const member =
        root.kind === VOLUME_KIND && VOLUME_ROOT_SUBJECT.test(root.subject)
          ? finding.kind === VOLUME_KIND && finding.cluster === root.cluster && finding.subject.startsWith("node/") && isRoot(finding)
          : SITE_KINDS.includes(finding.kind) && finding.cluster === root.cluster && `site/${hostOfMember(finding) ?? ""}` === root.subject && isRoot(finding);
      if (member) {
        moved.set(finding.fingerprint, root);
      }
    }
  }
  const regrouped = findings.map((finding) => {
    const target = moved.get(finding.rootCause ?? finding.fingerprint);
    if (target === undefined) {
      return finding;
    }
    const own = finding.rootCause === undefined || finding.rootCause === finding.fingerprint;
    return {
      ...finding,
      rootCause: target.fingerprint,
      why: own ? `Part of the grouped problem: ${firstLine(target.why ?? "")}`.replace("Root cause: ", "") : finding.why,
    };
  });
  return [...regrouped, ...roots.filter((root) => !regrouped.some((finding) => finding.fingerprint === root.fingerprint))];
}

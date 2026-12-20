import { describe, expect, it } from "vitest";
import {
  applyTriage,
  groundingProblem,
  groupPullReviews,
  MAX_CAUSE_CHARS,
  MAX_DIGEST_LINES,
  MAX_TRIAGE_FINDINGS,
  mergeTriaged,
  PR_REVIEW_DIGEST,
  triageCandidates,
  triagePrompt,
  type TriageOutcome,
} from "../../src/agents/triage.ts";
import { fingerprintOf, makeFinding, type Finding, type FindingParts } from "../../src/findings.ts";

const REPO = "nst-sdc/Open-Source-Tracker-NST";
const NOW = "2026-12-18T12:00:00.000Z";

function finding(parts: Partial<FindingParts> = {}): Finding {
  return makeFinding({
    cluster: "tracker",
    kind: "tracker-stale",
    severity: "warning",
    subject: "tracker/os.nstsdc.org/all",
    detail: "the cache for period all was last rebuilt 49 h 14 min ago",
    firstSeen: NOW,
    ...parts,
  });
}

function pull(number: number, days: number, parts: Partial<FindingParts> = {}): Finding {
  return finding({
    cluster: "repo",
    kind: "pr-unreviewed",
    subject: `pr/${REPO}/${String(number)}`,
    detail: `#${String(number)} "Change ${String(number)}" by student-${String(number)}: open for ${String(days)} days with no review (limit 3 days)`,
    ...parts,
  });
}

const staleAll = finding();
const staleMonth = finding({ subject: "tracker/os.nstsdc.org/month", detail: "the cache for period month was last rebuilt 49 h 14 min ago" });
const ci = finding({ cluster: "repo", kind: "ci-failing", subject: `ci/${REPO}/main`, detail: 'the latest run of "Incremental Cache Refresh" failed' });
const node = finding({ cluster: "pune", kind: "node-not-ready", severity: "critical", subject: "node/pune-w-2", detail: "Ready is Unknown" });
const three = [staleAll, staleMonth, ci];

interface Entry {
  fingerprint: string;
  severity: string;
  likelyCause?: string | null;
  related?: string[] | null;
}

/** An answer that returns every finding as it is. */
function entries(findings: readonly Finding[]): Entry[] {
  return findings.map(({ fingerprint, severity }) => ({ fingerprint, severity }));
}

function answer(list: readonly Entry[]): string {
  return JSON.stringify({ findings: list });
}

/** The item at `index`, which the test knows is there. */
function nth<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) {
    throw new Error(`the list has no item ${String(index)}`);
  }
  return item;
}

function accepted(outcome: TriageOutcome): Extract<TriageOutcome, { ok: true }> {
  if (!outcome.ok) {
    throw new Error(`rejected: ${outcome.reason}`);
  }
  return outcome;
}

function rejected(outcome: TriageOutcome): string {
  if (outcome.ok) {
    throw new Error("the answer was accepted");
  }
  return outcome.reason;
}

describe("groupPullReviews", () => {
  it("replaces the pr-unreviewed findings of a repo by one digest, where the first of them stood", () => {
    const grouped = groupPullReviews([node, pull(101, 9), ci, pull(102, 5)]);

    expect(grouped.map((found) => found.kind)).toEqual(["node-not-ready", PR_REVIEW_DIGEST, "ci-failing"]);
    expect(grouped[0]).toBe(node);
    expect(grouped[2]).toBe(ci);
    expect(grouped[1]).toEqual({
      fingerprint: fingerprintOf("repo", PR_REVIEW_DIGEST, REPO),
      cluster: "repo",
      kind: PR_REVIEW_DIGEST,
      severity: "warning",
      subject: REPO,
      detail: [
        `2 pull requests of ${REPO} wait for a first review:`,
        '#101 "Change 101" by student-101: open for 9 days with no review (limit 3 days)',
        '#102 "Change 102" by student-102: open for 5 days with no review (limit 3 days)',
      ].join("\n"),
      firstSeen: NOW,
    });
  });

  it("keeps the fingerprint when pull requests come and go, so one issue follows the queue", () => {
    const [two] = groupPullReviews([pull(101, 9), pull(102, 5)]);
    const [one] = groupPullReviews([pull(102, 6)]);
    const [other] = groupPullReviews([pull(240, 4), pull(241, 4), pull(242, 4)]);

    expect(one?.fingerprint).toBe(two?.fingerprint);
    expect(other?.fingerprint).toBe(two?.fingerprint);
    expect(one?.detail).toBe(
      `1 pull request of ${REPO} waits for a first review:\n#102 "Change 102" by student-102: open for 6 days with no review (limit 3 days)`,
    );
  });

  it("makes one digest per repo", () => {
    const elsewhere = pull(7, 4, { subject: "pr/nst-sdc/another-repo/7" });

    const grouped = groupPullReviews([pull(101, 9), elsewhere, pull(102, 5)]);

    expect(grouped.map((found) => found.subject)).toEqual([REPO, "nst-sdc/another-repo"]);
    expect(grouped[1]?.detail).toContain("1 pull request of nst-sdc/another-repo waits");
  });

  it(`lists ${String(MAX_DIGEST_LINES)} pull requests in full and the rest by number`, () => {
    const many = Array.from({ length: 13 }, (_, index) => pull(200 + index, 20 - index));

    const [digest] = groupPullReviews(many);

    const lines = digest?.detail.split("\n") ?? [];
    expect(lines).toHaveLength(12);
    expect(lines[0]).toBe(`13 pull requests of ${REPO} wait for a first review:`);
    expect(lines[10]).toMatch(/^#209 /);
    expect(lines[11]).toBe("and 3 more: #210, #211, #212");
  });

  it("takes the most serious severity and the earliest first sighting of its pull requests", () => {
    const [digest] = groupPullReviews([pull(101, 9), pull(102, 5, { severity: "critical", firstSeen: "2026-12-17T12:00:00.000Z" })]);

    expect(digest).toMatchObject({ severity: "critical", firstSeen: "2026-12-17T12:00:00.000Z" });
  });

  it("leaves a list without waiting pull requests as it is, and a pr-unreviewed subject it cannot read alone", () => {
    const odd = pull(1, 4, { subject: "pr/not-a-repo" });

    expect(groupPullReviews([node, ci])).toEqual([node, ci]);
    expect(groupPullReviews([odd])).toEqual([odd]);
    expect(groupPullReviews([])).toEqual([]);
  });
});

describe("triagePrompt", () => {
  it("is the findings as JSON: short id, scope, kind, severity, subject and a one-line detail", () => {
    const digest = nth(groupPullReviews([pull(101, 9), pull(102, 5)]), 0);

    expect(JSON.parse(triagePrompt([node, digest]))).toEqual({
      findings: [
        { id: "f1", scope: "pune", kind: "node-not-ready", severity: "critical", subject: "node/pune-w-2", detail: "Ready is Unknown" },
        {
          id: "f2",
          scope: "repo",
          kind: PR_REVIEW_DIGEST,
          severity: "warning",
          subject: REPO,
          detail: `${digest.detail.replaceAll("\n", " ").slice(0, 160)}…`,
        },
      ],
    });
  });

  it("cuts a long detail short", () => {
    const shown = JSON.parse(triagePrompt([finding({ detail: "x".repeat(900) })])) as { findings: { detail: string }[] };

    expect(shown.findings[0]?.detail).toBe(`${"x".repeat(160)}…`);
  });

  it("does not pass on an earlier tick's likely cause", () => {
    expect(triagePrompt([{ ...node, likelyCause: "Likely the switch.", related: [ci.fingerprint] }])).not.toContain("switch");
  });
});

describe("applyTriage", () => {
  it("keeps the node and the affected workloads a check recorded: the Diagnostician needs them", () => {
    const pod = { ...finding({ cluster: "pune", kind: "pod-pending", severity: "warning", subject: "pod/n8n/postgres-0", detail: "Pending" }), node: "nst-n7" };
    const volumes = { ...finding({ cluster: "pune", kind: "volume-mount-failed", severity: "critical", subject: "node/nst-n7/volumes", detail: "cannot mount" }), affects: ["pod/n8n/postgres-0"] };
    const both = [pod, volumes];
    const outcome = accepted(applyTriage(answer(entries(both)), both));

    expect(outcome.findings.map(({ node: n, affects }) => [n, affects])).toEqual([["nst-n7", undefined], [undefined, ["pod/n8n/postgres-0"]]]);
  });

  it("accepts an answer that returns every finding, and changes nothing when the model changed nothing", () => {
    const outcome = accepted(applyTriage(answer(entries(three)), three));

    expect(outcome.findings).toEqual(three);
    expect(outcome.severityChanges).toEqual([]);
    expect(outcome.causes).toBe(0);
  });

  it("applies a severity one step up and one step down", () => {
    const outcome = accepted(
      applyTriage(
        answer([
          { fingerprint: ci.fingerprint, severity: "critical" },
          { fingerprint: node.fingerprint, severity: "warning" },
          { fingerprint: staleAll.fingerprint, severity: "info" },
        ]),
        [ci, node, staleAll],
      ),
    );

    expect(outcome.findings.map((found) => found.severity)).toEqual(["critical", "warning", "info"]);
    expect(outcome.severityChanges).toEqual([
      { fingerprint: ci.fingerprint, from: "warning", to: "critical" },
      { fingerprint: node.fingerprint, from: "critical", to: "warning" },
      { fingerprint: staleAll.fingerprint, from: "warning", to: "info" },
    ]);
  });

  it("adds the likely cause and links the findings both ways, whichever of them named the other", () => {
    const cause = "Likely the failing Incremental Cache Refresh workflow: the caches are not rebuilt.";
    const outcome = accepted(
      applyTriage(
        answer([
          { fingerprint: staleAll.fingerprint, severity: "warning", likelyCause: cause, related: [staleMonth.fingerprint, ci.fingerprint] },
          { fingerprint: staleMonth.fingerprint, severity: "warning", likelyCause: cause },
          { fingerprint: ci.fingerprint, severity: "warning", likelyCause: cause, related: [] },
          { fingerprint: node.fingerprint, severity: "critical", likelyCause: null, related: null },
        ]),
        [...three, node],
      ),
    );

    expect(outcome.causes).toBe(3);
    const [all, month, failing, down] = outcome.findings;
    expect(all).toEqual({ ...staleAll, likelyCause: cause, related: [staleMonth.fingerprint, ci.fingerprint].sort() });
    expect(month).toEqual({ ...staleMonth, likelyCause: cause, related: [staleAll.fingerprint] });
    expect(failing).toEqual({ ...ci, likelyCause: cause, related: [staleAll.fingerprint] });
    expect(down).toEqual(node);
  });

  it("takes only severity, likely cause and links from the answer: the facts stay the check's", () => {
    const outcome = accepted(
      applyTriage(
        JSON.stringify({
          findings: [
            { fingerprint: node.fingerprint, severity: "critical", kind: "all-clear", subject: "node/other", detail: "nothing is wrong", cluster: "rishihood", firstSeen: "2020-01-01T00:00:00.000Z" },
          ],
          note: "I also closed the issue.",
        }),
        [node],
      ),
    );

    expect(outcome.findings).toEqual([node]);
  });

  it("keeps the order the findings came in, not the answer's", () => {
    const outcome = accepted(applyTriage(answer(entries([ci, staleMonth, staleAll])), three));

    expect(outcome.findings.map((found) => found.fingerprint)).toEqual(three.map((found) => found.fingerprint));
  });

  it("reads an answer wrapped in a code fence or a sentence", () => {
    const wrapped = `Here is the triage:\n\`\`\`json\n${answer(entries(three))}\n\`\`\`\nLet me know if you need more.`;

    expect(accepted(applyTriage(wrapped, three)).findings).toEqual(three);
  });

  it("makes the likely cause one line, removes an e-mail address and cuts it short", () => {
    const [first, second] = accepted(
      applyTriage(
        answer([
          { fingerprint: staleAll.fingerprint, severity: "warning", likelyCause: "  Likely the tracker cache.\nAsk  student@nst.example  about it. " },
          { fingerprint: staleMonth.fingerprint, severity: "warning", likelyCause: `tracker ${"y".repeat(500)}` },
          { fingerprint: ci.fingerprint, severity: "warning", likelyCause: "   " },
        ]),
        three,
      ),
    ).findings;

    expect(first?.likelyCause).toBe("Likely the tracker cache. Ask [e-mail removed] about it.");
    expect(second?.likelyCause).toBe(`${`tracker ${"y".repeat(500)}`.slice(0, MAX_CAUSE_CHARS)}…`);
  });

  it("drops a likely cause an earlier triage left on a finding when the model gives none now", () => {
    const before = { ...staleAll, likelyCause: "Likely the cron job.", related: [staleMonth.fingerprint] };

    expect(accepted(applyTriage(answer(entries([before, staleMonth])), [before, staleMonth])).findings).toEqual([staleAll, staleMonth]);
  });

  describe("grounding of the likely cause", () => {
    const volumes = finding({ cluster: "pune", kind: "volume-mount-failed", severity: "critical", subject: "node/nst-n7/volumes", detail: "FailedMount on 2 pods" });
    const crashloop = finding({ cluster: "pune", kind: "pod-crashloop", severity: "warning", subject: "deployment/night-shift-chaos/crashloop", detail: "restarting" });
    const overleaf = finding({ cluster: "pune", kind: "deployment-degraded", severity: "warning", subject: "deployment/overleaf/overleaf", detail: "0 of 1 ready" });

    it("drops the real ungrounded causes and keeps a grounded one, and says why", () => {
      const found = [volumes, crashloop, overleaf];
      const outcome = accepted(
        applyTriage(
          answer([
            { fingerprint: volumes.fingerprint, severity: "critical", likelyCause: "Likely a misconfiguration or bug in the cache refresh workflow." },
            { fingerprint: crashloop.fingerprint, severity: "warning", likelyCause: "Likely the failing cache refresh workflow." },
            { fingerprint: overleaf.fingerprint, severity: "warning", likelyCause: "overleaf container exits with code 1 on start" },
          ]),
          found,
        ),
      );

      expect(outcome.findings.map((one) => one.likelyCause)).toEqual([undefined, undefined, "overleaf container exits with code 1 on start"]);
      expect(outcome.causes).toBe(1);
      expect(outcome.droppedCauses).toEqual([
        { fingerprint: volumes.fingerprint, kind: "volume-mount-failed", reason: "names another system (cache refresh)" },
        { fingerprint: crashloop.fingerprint, kind: "pod-crashloop", reason: "names another system (cache refresh)" },
      ]);
    });

    it("needs a significant word of the finding, and generic words do not count", () => {
      expect(groundingProblem(volumes, "The volume on nst-n7 cannot be attached.")).toBeUndefined();
      expect(groundingProblem(volumes, "Likely a bug.")).toBe("mentions nothing of the finding");
      expect(groundingProblem(volumes, "The node failed.")).toBe("mentions nothing of the finding");
    });

    it("drops a grounded cause that also names a different system", () => {
      expect(groundingProblem(overleaf, "overleaf is down because the tracker is slow")).toBe("names another system (tracker)");
      expect(groundingProblem(staleAll, "the tracker cache refresh workflow stopped")).toBeUndefined();
    });
  });

  it("accepts an empty answer for no findings", () => {
    expect(accepted(applyTriage('{"findings":[]}', [])).findings).toEqual([]);
  });

  describe("small-model answers", () => {
    const body = '{"findings":[{"id":"f1","severity":"critical","likelyCause":"Likely pune lost power."},{"id":"f2","severity":"info"},{"id":"f3","severity":"warning"}]}';
    const real = [node, staleAll, ci];
    const info = finding({ severity: "info", subject: "tracker/os.nstsdc.org/week" });

    it.each<[string, string]>([
      ["plain", body],
      ["fenced as json", `\`\`\`json\n${body}\n\`\`\``],
      ["fenced without a language", `\`\`\`\n${body}\n\`\`\``],
      ["after leading prose", `Sure! Here is the triage you asked for:\n\n${body}`],
      ["before trailing prose", `${body}\n\nI kept f3 as it was. Hope this helps {as you wish}.`],
      ["a bare list", JSON.stringify((JSON.parse(body) as { findings: unknown[] }).findings)],
      ["a bare list after prose", `Answer: ${JSON.stringify((JSON.parse(body) as { findings: unknown[] }).findings)} done.`],
    ])("reads the answer %s", (_name, text) => {
      const outcome = accepted(applyTriage(text, real));

      expect(outcome.findings.map((found) => found.severity)).toEqual(["critical", "info", "warning"]);
      expect(outcome.findings[0]?.likelyCause).toBe("Likely pune lost power.");
      expect(outcome.covered).toBe(3);
    });

    it("maps ids back to fingerprints, in related too", () => {
      const text = '{"findings":[{"id":"f2","severity":"warning","likelyCause":"Likely CI.","related":["f3"]},{"id":"f3","severity":"warning"}]}';
      const [, second, third] = accepted(applyTriage(text, real)).findings;

      expect(second?.related).toEqual([ci.fingerprint]);
      expect(third?.related).toEqual([staleAll.fingerprint]);
    });

    it("accepts the findings an answer covers and leaves the rest as they were", () => {
      const text = '{"findings":[{"id":"f2","severity":"critical","likelyCause":"Likely the stale tracker cache."}]}';
      const outcome = accepted(applyTriage(text, real));

      expect(outcome.covered).toBe(1);
      expect(outcome.findings[0]).toEqual(node);
      expect(outcome.findings[2]).toEqual(ci);
      expect(outcome.findings[1]).toMatchObject({ severity: "critical", likelyCause: "Likely the stale tracker cache." });
      expect(outcome.severityChanges).toEqual([{ fingerprint: staleAll.fingerprint, from: "warning", to: "critical" }]);
    });

    it("still rejects an id it was not given, and a covered finding that breaks a rule", () => {
      expect(rejected(applyTriage('{"findings":[{"id":"f1","severity":"critical"},{"id":"f9","severity":"info"}]}', real))).toBe(
        "the answer adds a finding, or changes a fingerprint",
      );
      expect(rejected(applyTriage('{"findings":[{"id":"f3","severity":"critical"}]}', [info]))).toBe("the answer adds a finding, or changes a fingerprint");
      expect(rejected(applyTriage('{"findings":[{"id":"f1","severity":"critical"}]}', [info]))).toBe(
        "the answer moves a severity by two steps (info to critical)",
      );
    });
  });

  describe("rejects, whole,", () => {
    it.each<[string, string, string]>([
      ["text that is not JSON", "Looks bad. Page someone.", "the answer is not JSON"],
      ["JSON that is cut off", '{"findings":[{"fingerprint":"', "the answer is not JSON"],
      ["an empty answer", "", "the answer is not JSON"],
            ["an object without findings", '{"triage":[]}', "the answer does not have the agreed shape (at findings)"],
      [
        "a severity that is not one of the three",
        answer([{ ...entries(three)[0], severity: "urgent" } as Entry, ...entries(three).slice(1)]),
        "the answer does not have the agreed shape (at findings.0.severity)",
      ],
      [
        "a finding without a fingerprint",
        JSON.stringify({ findings: [{ severity: "warning" }] }),
        "the answer does not have the agreed shape (at findings.0.id)",
      ],
      [
        "a likely cause that is not text",
        answer([{ ...entries(three)[0], likelyCause: ["a", "b"] } as unknown as Entry, ...entries(three).slice(1)]),
        "the answer does not have the agreed shape (at findings.0.likelyCause)",
      ],
    ])("%s", (_name, text, reason) => {
      expect(rejected(applyTriage(text, three))).toBe(reason);
    });

    it("an answer that adds a finding", () => {
      const invented = { fingerprint: "0123456789abcdef", severity: "critical", likelyCause: "The database is on fire." };

      expect(rejected(applyTriage(answer([...entries(three), invented]), three))).toBe("the answer adds a finding, or changes a fingerprint");
    });

    it("an answer that covers none of the findings", () => {
      expect(rejected(applyTriage('{"findings":[]}', three))).toBe("the answer leaves out 3 findings");
    });

    it("an answer that changes a fingerprint", () => {
      const [, ...rest] = entries(three);
      const changed = { ...nth(entries(three), 0), fingerprint: `${staleAll.fingerprint.slice(0, 15)}0` };

      expect(rejected(applyTriage(answer([changed, ...rest]), three))).toBe("the answer adds a finding, or changes a fingerprint");
    });

    it("an answer that merges two findings into one entry, listed twice", () => {
      const all = entries(three);

      expect(rejected(applyTriage(answer([nth(all, 0), nth(all, 0), nth(all, 2)]), three))).toBe("the answer lists a finding twice");
    });

    it("a severity moved by two steps, up or down", () => {
      const info = finding({ severity: "info", subject: "tracker/os.nstsdc.org/week" });

      expect(rejected(applyTriage(answer([{ fingerprint: node.fingerprint, severity: "info" }]), [node]))).toBe(
        "the answer moves a severity by two steps (critical to info)",
      );
      expect(rejected(applyTriage(answer([{ fingerprint: info.fingerprint, severity: "critical" }]), [info]))).toBe(
        "the answer moves a severity by two steps (info to critical)",
      );
    });

    it("a link to a finding that is not in the tick", () => {
      const linked = [{ ...nth(entries(three), 0), likelyCause: "Likely the same.", related: ["fedcba9876543210"] }, ...entries(three).slice(1)];

      expect(rejected(applyTriage(answer(linked), three))).toBe("the answer links to a finding that is not there");
    });

    it("and never quotes the answer in the reason", () => {
      const secret = "ghp_notARealTokenButItLooksLikeOne";

      expect(rejected(applyTriage(`${secret} is not JSON`, three))).not.toContain(secret);
      expect(rejected(applyTriage(answer([...entries(three), { fingerprint: secret, severity: "info" }]), three))).not.toContain(secret);
    });
  });

  it("ignores a finding that names itself as related", () => {
    const outcome = accepted(
      applyTriage(answer([{ fingerprint: node.fingerprint, severity: "critical", likelyCause: "Likely the power of pune.", related: [node.fingerprint] }]), [node]),
    );

    expect(outcome.findings).toEqual([{ ...node, likelyCause: "Likely the power of pune." }]);
  });
});

describe("triageCandidates and the size of the prompt", () => {
  const locator = (one: Finding): string => one.cluster;

  it("keeps only root findings, the most serious first, at most 12", () => {
    const crash = finding({ cluster: "pune", kind: "pod-crashloop", subject: "deployment/ns/web", severity: "critical" });
    const degraded = finding({ cluster: "pune", kind: "deployment-degraded", subject: "deployment/ns/web", severity: "critical" });
    const many = Array.from({ length: 20 }, (_, index) => finding({ subject: `tracker/host-${String(index)}/all`, severity: index === 19 ? "critical" : "warning" }));
    const picked = triageCandidates([degraded, ...many, crash], locator);

    expect(picked).toHaveLength(MAX_TRIAGE_FINDINGS);
    expect(picked).not.toContain(degraded);
    expect(picked.slice(0, 2).map((one) => one.severity)).toEqual(["critical", "critical"]);
    expect(triageCandidates([degraded, crash], locator)).toEqual([crash]);
  });

  it("merges the triaged candidates back into the full list in place", () => {
    const a = finding({ subject: "tracker/a/all" });
    const b = finding({ subject: "tracker/b/all" });
    const changed = { ...a, severity: "critical" as const };

    expect(mergeTriaged([a, b], [changed])).toEqual([changed, b]);
  });

  it("stays under 6,000 characters for 40 findings with long details", () => {
    const forty = Array.from({ length: 40 }, (_, index) =>
      finding({ cluster: "pune", kind: "pod-crashloop", subject: `deployment/some-long-namespace/some-long-workload-name-${String(index)}`, detail: "y".repeat(600) }),
    );

    expect(triagePrompt(triageCandidates(forty, locator)).length).toBeLessThan(6000);
  });
});

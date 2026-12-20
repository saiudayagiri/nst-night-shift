import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunLog } from "../../src/log.ts";
import { parseFixerConfig, type FixerConfig } from "../../src/fixer/config.ts";
import type { Exec, ExecResult } from "../../src/fixer/exec.ts";
import type { CheckRun, FixerGitHub, PullRequest } from "../../src/fixer/github.ts";
import type { SonarFetch, SonarIssue } from "../../src/fixer/sonar.ts";
import { buildFixer, type FixerCrew, type FixerDeps } from "../../src/fixer/tick.ts";

export const REPO = "saiudayagiri/Open-Source-Tracker-NST";
export const TOKEN = "ghp_SECRETTOKEN0123456789";
export const TICK = { id: "tick-2026-12-20T01-00-00Z", now: "2026-12-20T01:00:00.000Z" };

export function config(target: Record<string, unknown> = {}, rest: Record<string, unknown> = {}): FixerConfig {
  return parseFixerConfig({
    targets: [
      {
        repo: REPO,
        sonarProject: "saiudayagiri_Open-Source-Tracker-NST",
        allowedPaths: ["app/", "lib/"],
        testCommand: "npx vitest run",
        lintCommand: "npx eslint",
        ...target,
      },
    ],
    ...rest,
  });
}

export function issue(key: string, over: Partial<SonarIssue> & { file?: string } = {}): SonarIssue {
  const { file = "app/x.ts", ...rest } = over;
  return {
    key,
    rule: "typescript:S1481",
    severity: "MAJOR",
    component: `saiudayagiri_Open-Source-Tracker-NST:${file}`,
    line: 3,
    message: "Remove this unused variable.",
    type: "CODE_SMELL",
    effort: "5min",
    ...rest,
  };
}

export interface FakeSonar {
  fetch: SonarFetch;
  urls: string[];
  /** What `api/qualitygates/project_status` answers. */
  gate: { status: string; conditions: { status: string; metricKey: string; comparator?: string; errorThreshold?: string; actualValue?: string }[] };
  /** What `api/issues/search?pullRequest=` answers. */
  prIssues: SonarIssue[];
}

export function sonar(issues: SonarIssue[]): FakeSonar {
  const urls: string[] = [];
  const fake: FakeSonar = {
    urls,
    gate: { status: "OK", conditions: [] },
    prIssues: [],
    fetch: (url) => {
      urls.push(url);
      let body: unknown;
      if (url.includes("/api/rules/show")) {
        body = { rule: { name: "Unused locals", htmlDesc: "<p>Dead code is <b>bad</b>.</p>" } };
      } else if (url.includes("/api/qualitygates/project_status")) {
        body = { projectStatus: fake.gate };
      } else if (url.includes("pullRequest=")) {
        body = { issues: fake.prIssues, paging: { total: fake.prIssues.length } };
      } else {
        body = { issues, paging: { total: issues.length } };
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    },
  };
  return fake;
}

export interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
}

export interface FakeExecOptions {
  /** `git diff --numstat` text. Default: one line in app/. */
  numstat?: string;
  /** `git diff --name-only` text. */
  names?: string;
  /** `git status --porcelain` text. Default: clean. */
  status?: string;
  /** Make a command fail: the result for a call, or undefined to let it work. */
  fail?: (call: Call) => ExecResult | undefined;
}

export function fakeExec(options: FakeExecOptions = {}): { exec: Exec; calls: Call[]; gitCalls: () => string[][]; pushes: () => string[] } {
  const calls: Call[] = [];
  let committed = false;
  const exec: Exec = (command, args, execOptions = {}) => {
    const call: Call = { command, args: [...args], cwd: execOptions.cwd, env: execOptions.env };
    calls.push(call);
    const failed = options.fail?.(call);
    if (failed !== undefined) {
      return Promise.resolve(failed);
    }
    let stdout = "";
    if (command === "git") {
      const rest = args.slice(2);
      const verb = rest[0];
      if (verb === "diff" && rest.includes("--numstat")) {
        stdout = options.numstat ?? "1\t1\tapp/x.ts\n";
      } else if (verb === "diff" && rest.includes("--name-only")) {
        stdout = options.names ?? "app/x.ts\n";
      } else if (verb === "diff" && rest.includes("--stat")) {
        stdout = " app/x.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n";
      } else if (verb === "rev-list") {
        stdout = committed ? "1\n" : "0\n";
      } else if (verb === "status") {
        stdout = options.status ?? "";
      } else if (verb === "rev-parse") {
        stdout = "abc123def456\n";
      } else if (rest.includes("commit")) {
        committed = true;
      }
    }
    return Promise.resolve({ code: 0, stdout, stderr: "" });
  };
  const gitCalls = (): string[][] => calls.filter((call) => call.command === "git").map((call) => call.args.slice(2).map(String));
  const pushes = (): string[] => gitCalls().filter((args) => args[0] === "push").map((args) => args.join(" "));
  return { exec, calls, gitCalls, pushes };
}

export function fakeTirion(cost = 0.42): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  let n = 0;
  const exec: Exec = (command, args, options = {}) => {
    calls.push({ command, args: [...args], cwd: options.cwd, env: options.env });
    n += 1;
    return Promise.resolve({
      code: 0,
      stdout: JSON.stringify({ session_id: `sess_fake${String(n)}`, outcome: { status: "completed" }, cost }),
      stderr: `tirion: completed in 2m, $${String(cost)}, session sess_fake${String(n)}\n`,
    });
  };
  return { exec, calls };
}

export interface FakeGitHub extends FixerGitHub {
  readonly pulls: PullRequest[];
  readonly writes: string[];
  /** `#<number>: <text>`, one per comment. */
  readonly comments: string[];
  /** What `listCheckRuns` answers. */
  runs: CheckRun[];
  failLabelsOnce: boolean;
}

export function fakeGitHub(): FakeGitHub {
  const pulls: PullRequest[] = [];
  const writes: string[] = [];
  const comments: string[] = [];
  const change = (number: number, patch: Partial<{ -readonly [K in keyof PullRequest]: PullRequest[K] }>): void => {
    const index = pulls.findIndex((pull) => pull.number === number);
    const current = pulls[index];
    if (current !== undefined) {
      pulls[index] = { ...current, ...patch };
    }
  };
  const fake: FakeGitHub = {
    repo: REPO,
    pulls,
    writes,
    comments,
    runs: [],
    failLabelsOnce: false,
    listPullsByHead: (branch) => Promise.resolve(pulls.filter((pull) => pull.head === branch && pull.state === "open")),
    createPull(pull) {
      writes.push(`createPull ${pull.head}->${pull.base}`);
      const created: PullRequest = { number: pulls.length + 1, url: "https://github.com/x/pull/1", state: "open", merged: false, head: pull.head, headSha: "abc", body: pull.body };
      pulls.push(created);
      return Promise.resolve(created);
    },
    getPull: (number) => Promise.resolve(pulls.find((pull) => pull.number === number) ?? Promise.reject(new Error("no such pull"))),
    addLabels(number, labels) {
      if (fake.failLabelsOnce) {
        fake.failLabelsOnce = false;
        return Promise.reject(new Error("connection reset"));
      }
      writes.push(`labels ${String(number)} ${labels.join(",")}`);
      return Promise.resolve();
    },
    comment(number, body) {
      comments.push(`#${String(number)}: ${body}`);
      return Promise.resolve();
    },
    merge(number) {
      writes.push(`merge ${String(number)}`);
      change(number, { merged: true, state: "closed" });
      return Promise.resolve({ merged: true });
    },
    close(number, options = {}) {
      writes.push(`close ${String(number)}`);
      change(number, { state: "closed", ...(options.body === undefined ? {} : { body: options.body }) });
      return Promise.resolve();
    },
    setBody(number, body) {
      writes.push(`body ${String(number)}`);
      change(number, { body });
      return Promise.resolve();
    },
    listCheckRuns: () => Promise.resolve(fake.runs),
  };
  return fake;
}

export interface World {
  readonly dataDir: string;
  readonly deps: FixerDeps;
  readonly crew: FixerCrew;
  readonly exec: ReturnType<typeof fakeExec>;
  readonly tirion: ReturnType<typeof fakeTirion>;
  readonly github: FakeGitHub;
  readonly sonar: ReturnType<typeof sonar>;
}

export function world(
  options: {
    issues?: SonarIssue[];
    config?: FixerConfig;
    dryRun?: boolean;
    exec?: FakeExecOptions;
    github?: FakeGitHub;
    githubFor?: FixerDeps["github"];
    dataDir?: string;
    env?: Record<string, string | undefined>;
  } = {},
): World {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "fixer-"));
  const exec = fakeExec(options.exec);
  const tirion = fakeTirion();
  const github = options.github ?? fakeGitHub();
  const sonarFake = sonar(options.issues ?? [issue("AZ-key-0001")]);
  const dryRun = options.dryRun ?? false;
  const deps: FixerDeps = {
    config: options.config ?? config(),
    dataDir,
    log: createRunLog({ dataDir, now: () => new Date("2026-12-20T01:00:05.000Z") }),
    dryRun,
    env: options.env ?? { FIXER_GITHUB_TOKEN: TOKEN, PATH: "/usr/bin" },
    sonarFetch: sonarFake.fetch,
    exec: exec.exec,
    tirion: tirion.exec,
    github: options.githubFor ?? (() => (dryRun ? undefined : github)),
  };
  return { dataDir, deps, crew: buildFixer(deps), exec, tirion, github, sonar: sonarFake };
}

export function firstTarget(from: FixerConfig = config()): FixerConfig["targets"][number] {
  const [target] = from.targets;
  if (target === undefined) {
    throw new Error("no target");
  }
  return target;
}

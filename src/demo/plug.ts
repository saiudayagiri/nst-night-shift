import { spawn as spawnProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEMO_DATA_DIR } from "./run.ts";
import { readDemoIssues } from "./fake-github.ts";

/**
 * `npm run demo:plug`: the pull-the-plug test, automated. It starts the demo as a child process,
 * waits until a chosen step has started, sends SIGKILL (no clean-up, like a pulled plug), starts the
 * demo again, and checks that the second process resumed from the checkpoint and finished with the
 * same issues that an uninterrupted run files. Exit code 0 for PASS, 1 for FAIL.
 */

/** What the test needs of a child process. Tests pass a fake. */
export interface PlugChild {
  /** Every line of output so far, then every new one. */
  onLine(listener: (line: string) => void): void;
  kill(signal: "SIGKILL"): void;
  /** Resolves with the exit code (null when a signal ended it) once the process is gone. */
  readonly exited: Promise<number | null>;
}

export type PlugSpawn = (args: readonly string[]) => PlugChild;

export interface PlugOptions {
  readonly spawn: PlugSpawn;
  /** The issues in the data directory `dir`, as the demo's file holds them. */
  readonly readIssues: (dir: string) => readonly { readonly title: string }[];
  /** Deletes a data directory. */
  readonly remove: (dir: string) => void;
  /** Where the runs keep their data: `<root>/killed` and `<root>/reference`. */
  readonly root: string;
  /** The step to kill the first process in. Default: `verifier`. */
  readonly step?: string;
  /** How long to wait for the step to start. Default: 60 s. */
  readonly timeoutMs?: number;
  readonly print?: (line: string) => void;
}

export interface PlugResult {
  readonly pass: boolean;
  readonly reason: string;
}

const DEFAULT_STEP = "verifier";
const DEFAULT_TIMEOUT_MS = 60_000;

/** Resolves true when a line matches, false when the process ends or the time runs out first. */
function waitForLine(child: PlugChild, pattern: RegExp, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (found: boolean): void => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(found);
      }
    };
    const timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);
    child.onLine((line) => {
      if (pattern.test(line)) {
        finish(true);
      }
    });
    void child.exited.then(() => {
      finish(false);
    });
  });
}

function titlesOf(issues: readonly { readonly title: string }[]): string[] {
  return issues.map((issue) => issue.title).toSorted((a, b) => a.localeCompare(b));
}

export async function runPlug(options: PlugOptions): Promise<PlugResult> {
  const print = options.print ?? console.log;
  const step = options.step ?? DEFAULT_STEP;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const killedDir = join(options.root, "killed");
  const referenceDir = join(options.root, "reference");
  options.remove(killedDir);
  options.remove(referenceDir);

  // The reference: the same demo, never interrupted. It says what the issues should be.
  const reference = options.spawn(["--data-dir", referenceDir]);
  const referenceExit = reference.exited;

  print(`pull-the-plug test: starting the demo, it will be killed when step ${step} starts`);
  const first = options.spawn(["--data-dir", killedDir]);
  const started = await waitForLine(first, new RegExp(`step ${step.replaceAll(/[^\w-]/g, "")} \\.\\.\\.\\s*$`), timeoutMs);
  if (!started) {
    first.kill("SIGKILL");
    await first.exited;
    return { pass: false, reason: `step ${step} did not start within ${String(timeoutMs / 1000)} s (or the demo ended first)` };
  }
  first.kill("SIGKILL");
  await first.exited;
  print(`killed the demo with SIGKILL while step ${step} was running (${String(readIssues(options, killedDir).length)} issues so far)`);

  print("starting the demo again");
  const second = options.spawn(["--data-dir", killedDir]);
  const lines: string[] = [];
  second.onLine((line) => {
    lines.push(line);
    print(`  ${line}`);
  });
  const code = await second.exited;
  const resumed = lines.find((line) => /resumed from checkpoint \S+ at step \S+/.test(line));
  if (code !== 0) {
    return { pass: false, reason: `the second run exited with code ${String(code)}` };
  }
  if (resumed === undefined) {
    return { pass: false, reason: "the second run did not print 'resumed from checkpoint': it started again from the beginning" };
  }

  const referenceCode = await referenceExit;
  if (referenceCode !== 0) {
    return { pass: false, reason: `the uninterrupted reference run exited with code ${String(referenceCode)}` };
  }
  const got = titlesOf(readIssues(options, killedDir));
  const expected = titlesOf(readIssues(options, referenceDir));
  if (new Set(got).size !== got.length) {
    return { pass: false, reason: `an issue was created twice: ${got.join("; ")}` };
  }
  if (expected.length === 0) {
    return { pass: false, reason: "the uninterrupted run filed no issue, so there is nothing to compare" };
  }
  if (got.join("\n") !== expected.join("\n")) {
    return { pass: false, reason: `the issues differ from an uninterrupted run: ${String(got.length)} instead of ${String(expected.length)}` };
  }
  return { pass: true, reason: `${resumed.replace(/^\[[^\]]*\]\s*/, "")}; ${String(got.length)} issues, the same as an uninterrupted run, none twice` };
}

function readIssues(options: PlugOptions, dir: string): readonly { readonly title: string }[] {
  return options.readIssues(dir);
}

/** The real child: `node src/demo/main.ts <args>`, its output read line by line. */
export function processSpawn(): PlugSpawn {
  const script = fileURLToPath(new URL("./main.ts", import.meta.url));
  return (args) => {
    const child = spawnProcess(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "inherit"] });
    const seen: string[] = [];
    const listeners: ((line: string) => void)[] = [];
    createInterface({ input: child.stdout }).on("line", (line) => {
      seen.push(line);
      for (const listener of listeners) {
        listener(line);
      }
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once("close", (code) => {
        resolve(code);
      });
    });
    return {
      onLine(listener) {
        for (const line of seen) {
          listener(line);
        }
        listeners.push(listener);
      },
      kill: (signal) => child.kill(signal),
      exited,
    };
  };
}

export async function main(argv: readonly string[] = process.argv.slice(2), print: (line: string) => void = console.log): Promise<number> {
  const { values } = parseArgs({ args: [...argv], options: { step: { type: "string" } } });
  const result = await runPlug({
    spawn: processSpawn(),
    readIssues: (dir) => readDemoIssues(join(dir, "github.json")),
    remove: (dir) => {
      rmSync(dir, { recursive: true, force: true });
    },
    root: join(DEMO_DATA_DIR, "plug"),
    ...(values.step === undefined ? {} : { step: values.step }),
    print,
  });
  print(result.pass ? `PASS: ${result.reason}` : `FAIL: ${result.reason}`);
  return result.pass ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await main());
}

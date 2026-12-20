import { spawn } from "node:child_process";

/**
 * Running programs. Every program the Fixer starts (git, the lint and test commands, tirion) goes
 * through an `Exec`, so tests pass a fake and nothing else spawns a process. No shell is involved:
 * the command and its arguments are separate, and `env`, when given, is the whole environment.
 */

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}

export interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

export type Exec = (command: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

const MAX_OUTPUT = 4_000_000;

/** Never rejects for a program that fails or is missing: that is `code` 127 (or the exit code) with the reason in `stderr`. */
export const realExec: Exec = (command, args, options = {}) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, options.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-MAX_OUTPUT);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_OUTPUT);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
    });
  });

/**
 * The environment child programs (setup, lint, tests, tirion) run in. When the Fixer is started with
 * `npm run`, npm puts `npm_config_local_prefix`, `npm_config_loglevel`, `npm_package_*`, `INIT_CWD`,
 * `NODE` and more into the environment; a child `npm ci` in another directory would then use the
 * Fixer's own repo as its prefix (and stay silent with loglevel silent). So every `npm_*` variable
 * (any case), `INIT_CWD`, `NODE` and the GitHub token are dropped; PATH, HOME and the rest stay.
 */
export function childEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (value === undefined || upper.startsWith("NPM_") || upper === "INIT_CWD" || upper === "NODE" || name === "FIXER_GITHUB_TOKEN") {
      continue;
    }
    out[name] = value;
  }
  return out;
}

/** The text with every secret replaced. Used on anything from a program that is logged or stored. */
export function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== undefined && secret.length >= 4) {
      out = out.replaceAll(secret, "[redacted]");
    }
  }
  return out;
}

export function lastLines(text: string, count: number): string {
  return text.trimEnd().split("\n").slice(-count).join("\n");
}

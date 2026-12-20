import { z } from "zod";
import type { FixerConfig } from "./config.ts";
import type { FixPick } from "./state.ts";

/** Running the `tirion` CLI on one issue, and reading what it says. */

export function promptFor(pick: FixPick, testCommand: string | undefined): string {
  const where = pick.line === undefined ? pick.file : `${pick.file}:${String(pick.line)}`;
  return [
    `# Fix one SonarQube issue`,
    ``,
    `- Rule: ${pick.rule}${pick.ruleName === "" ? "" : ` (${pick.ruleName})`}`,
    `- Severity: ${pick.severity}`,
    `- Location: ${where}`,
    `- Message: ${pick.message}`,
    ``,
    `## About the rule`,
    ``,
    pick.description === "" ? "(no description available)" : pick.description,
    ``,
    `## Instructions`,
    ``,
    `- Fix ONLY this issue. Make the smallest change that resolves it.`,
    `- Keep the behaviour of the code exactly as it is. Do not refactor, rename or reformat anything else.`,
    `- Change files only under the repository paths this issue concerns; do not touch tests unless the fix needs it.`,
    testCommand === undefined ? `- Check your change before you finish.` : `- Run the test command \`${testCommand}\` and make sure it passes.`,
    `- Do NOT commit and do not create branches. Leave your change in the working tree.`,
    ``,
  ].join("\n");
}

/** The arguments of `tirion` for one fix. The prompt file is passed as `@file`. */
export function tirionArgs(promptFile: string, tirion: FixerConfig["tirion"], resume?: string): string[] {
  return [
    ...(resume === undefined ? [] : ["--resume", resume]),
    "--prompt",
    `@${promptFile}`,
    "--access",
    "workspace",
    `--allow-network=${tirion.allowNetwork}`,
    "--build-base-model",
    tirion.model,
    "--reasoning-effort",
    tirion.reasoningEffort,
    "--max-model-requests",
    String(tirion.maxModelRequests),
    "--format",
    "result-json",
    "--timeout",
    String(tirion.timeoutSeconds),
  ];
}

const resultSchema = z.looseObject({
  session_id: z.string().optional(),
  outcome: z.looseObject({ status: z.string().optional() }).optional(),
  final_text: z.string().optional(),
  summary: z.string().optional(),
  cost: z.union([z.number(), z.looseObject({ usd: z.number().optional(), total_usd: z.number().optional() })]).optional(),
  cost_usd: z.number().optional(),
  usage: z.looseObject({ cost_usd: z.number().optional() }).optional(),
});

export interface TirionOutcome {
  readonly sessionId: string | undefined;
  readonly status: string | undefined;
  readonly cost: number;
  /** One line saying how the run ended: the result's `summary` or `final_text`, else the last line of stderr. */
  readonly summary: string;
}

function summaryOf(parsed: { summary?: string | undefined; final_text?: string | undefined } | undefined, stderr: string): string {
  const fromResult = (parsed?.summary ?? parsed?.final_text ?? "").trim();
  const lastErr = stderr.trimEnd().split("\n").at(-1) ?? "";
  const text = fromResult === "" ? lastErr : fromResult;
  const line = text.replaceAll(/\s+/g, " ").trim();
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

/** The cost from the last line of stderr, `tirion: completed in 3m, $0.42, session sess_…`. */
function costFromStderr(stderr: string): number | undefined {
  const line = stderr
    .split("\n")
    .toReversed()
    .find((text) => text.startsWith("tirion: completed"));
  const match = line === undefined ? undefined : /\$(\d+(?:\.\d+)?)/.exec(line);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

function sessionFromStderr(stderr: string): string | undefined {
  return /session (sess_[A-Za-z0-9]+)/.exec(stderr)?.[1];
}

/** Reads the result JSON on stdout (the last JSON object in it) and the stderr summary line. */
export function parseTirionResult(stdout: string, stderr: string): TirionOutcome {
  let parsed: z.infer<typeof resultSchema> | undefined;
  const text = stdout.trim();
  for (const candidate of [text, text.slice(text.lastIndexOf("\n{") + 1)]) {
    try {
      const result = resultSchema.safeParse(JSON.parse(candidate));
      if (result.success) {
        parsed = result.data;
        break;
      }
    } catch {
      // try the next form
    }
  }
  const nested = typeof parsed?.cost === "object" ? (parsed.cost.total_usd ?? parsed.cost.usd) : parsed?.cost;
  return {
    sessionId: parsed?.session_id ?? sessionFromStderr(stderr),
    status: parsed?.outcome?.status,
    cost: nested ?? parsed?.cost_usd ?? parsed?.usage?.cost_usd ?? costFromStderr(stderr) ?? 0,
    summary: summaryOf(parsed, stderr),
  };
}

export interface RetryFeedback {
  readonly attempt: number;
  readonly failed: readonly string[];
  /** New SonarQube issues on the pull request, one line each. */
  readonly sonarIssues: readonly string[];
  /** The failing checks' titles and summaries. */
  readonly checks: readonly string[];
}

/** What a resumed Tirion session is told after the pull request failed its gate or tests. */
export function retryPromptFor(feedback: RetryFeedback, testCommand: string | undefined): string {
  const list = (items: readonly string[], none: string): string[] => (items.length === 0 ? [none] : items.map((item) => `- ${item}`));
  return [
    `# Attempt ${String(feedback.attempt)}: your pull request did not pass`,
    ``,
    `You fixed a SonarQube issue and opened a pull request. It failed:`,
    ``,
    ...list(feedback.failed, "(no detail)"),
    ``,
    `## New SonarQube issues on the pull request`,
    ``,
    ...list(feedback.sonarIssues, "(none reported)"),
    ``,
    `## Failing checks`,
    ``,
    ...list(feedback.checks, "(none reported)"),
    ``,
    `## Instructions`,
    ``,
    `- Change the code so the quality gate and the checks pass. Keep the original fix; touch as little as you can.`,
    `- Keep the behaviour of the code exactly as it is. Do not refactor, rename or reformat anything else.`,
    testCommand === undefined ? `- Check your change before you finish.` : `- Run the test command \`${testCommand}\` and make sure it passes.`,
    `- Do NOT commit and do not create branches. Leave your change in the working tree.`,
    ``,
  ].join("\n");
}

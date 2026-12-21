import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { safePathIn } from "../paths.ts";

/**
 * The Fixer's config (`config/fixer.yaml`). The Fixer writes to GitHub, so two limits are checked
 * twice, once when the config loads and once again in code that acts (`assertTargetAllowed`,
 * `assertFixBranch`): only repositories of an owner in `allowedOwners`, and only branches named
 * `night-shift/fix-<key>`, never the base branch.
 */

export class FixerConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "FixerConfigError";
  }
}

/** Rules the Fixer never touches: broad refactors and anything security-sensitive. Giving `ruleDenylist` replaces this. */
export const DEFAULT_RULE_DENYLIST: readonly string[] = [
  "S3776", // cognitive complexity
  "S1541", // cyclomatic complexity
  "S104", // file too long
  "S138", // function too long
  "S134", // nesting too deep
  "S107", // too many parameters
  "S1479", // too many switch cases
  "S2068", // hard-coded credentials
  "S5122", // CORS
  "S4423", // weak TLS
  "S5332", // clear-text protocols
  "S2245", // weak random numbers
  "S4790", // weak hashes
  "S5042", // archive expansion
  "S6350", // regex flags (security-adjacent churn)
];

const REPO = /^[\w.-]+\/[\w.-]+$/;

const pathPrefix = z
  .string()
  .trim()
  .min(1)
  .refine((path) => !path.startsWith("/") && !path.split("/").includes(".."), "use a path inside the repository");

const targetSchema = z.strictObject({
  repo: z.string().regex(REPO, "expected owner/name"),
  sonarProject: z.string().trim().min(1),
  /** SonarCloud organization, needed by `api/rules/show`. Default: the project key up to the first `_`. */
  sonarOrganization: z.string().trim().min(1).optional(),
  /** Run in the fresh worktree before Tirion (for example `npm ci`), by the Fixer itself. A failure is retried next tick. */
  setupCommand: z.string().trim().min(1).optional(),
  setupTimeoutSeconds: z.int().min(1).default(600),
  baseBranch: z.string().trim().min(1).default("main"),
  allowedPaths: z.array(pathPrefix).min(1, "list at least one allowed path"),
  testCommand: z.string().trim().min(1).optional(),
  lintCommand: z.string().trim().min(1).optional(),
  maxPerNight: z.int().min(0).max(20).default(3),
  maxFilesChanged: z.int().min(1).default(5),
  maxLinesChanged: z.int().min(1).default(150),
  maxEffortMinutes: z.int().min(1).default(30),
  ruleDenylist: z.array(z.string().trim().min(1)).default([...DEFAULT_RULE_DENYLIST]),
  /** The gate watcher squash-merges a PR whose gate and checks passed. Off: it labels the PR `night-shift-fix:ready`. */
  autoMerge: z.boolean().default(false),
  /** The name of the check run of the SonarQube workflow job (it fails when the gate fails). */
  gateCheckName: z.string().trim().min(1).default("SonarQube"),
  /** How often one issue is worked on: the first fix and the retries after a failed gate. At most 2 (the tick gives up at 3). */
  maxAttempts: z.int().min(1).max(2).default(2),
});

/** The SonarCloud organization of a target: `sonarOrganization`, else the project key before its first `_`. */
export function sonarOrganizationOf(target: { sonarProject: string; sonarOrganization?: string | undefined }): string | undefined {
  if (target.sonarOrganization !== undefined) {
    return target.sonarOrganization;
  }
  const index = target.sonarProject.indexOf("_");
  return index > 0 ? target.sonarProject.slice(0, index) : undefined;
}

const tirionSchema = z.strictObject({
  model: z.string().trim().min(1).default("claude-sonnet-5-5"),
  reasoningEffort: z.enum(["low", "medium", "high"]).default("medium"),
  maxModelRequests: z.int().min(1).default(30),
  timeoutSeconds: z.int().min(10).default(1200),
  allowNetwork: z.string().trim().min(1).default("registry.npmjs.org"),
});

export const fixerConfigSchema = z
  .strictObject({
    tickMinutes: z.int().min(1).default(60),
    allowedOwners: z.array(z.string().trim().min(1)).min(1).default(["saiudayagiri"]),
    targets: z.array(targetSchema).min(1, "list at least one target"),
    tirion: tirionSchema.prefault({}),
  })
  .superRefine((config, ctx) => {
    config.targets.forEach((target, index) => {
      const owner = ownerOf(target.repo);
      if (!config.allowedOwners.includes(owner)) {
        ctx.addIssue({ code: "custom", path: ["targets", index, "repo"], message: `owner ${owner} is not in allowedOwners` });
      }
    });
  });

export type FixerConfig = z.infer<typeof fixerConfigSchema>;
export type FixerTarget = FixerConfig["targets"][number];

export function ownerOf(repo: string): string {
  return repo.split("/", 1)[0] ?? "";
}

export function parseFixerConfig(raw: unknown, source = "fixer config"): FixerConfig {
  const result = fixerConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new FixerConfigError(`${source}: invalid\n${z.prettifyError(result.error)}`, { cause: result.error });
  }
  return result.data;
}

/**
 * Reads the config file at `requested` (from argv or env). It must lie under one of `allowedDirs`
 * (default: the working directory, which holds `config/`), else a `FixerConfigError`.
 */
export function loadFixerConfig(requested: string, allowedDirs: readonly string[] = [process.cwd()]): FixerConfig {
  let path: string;
  try {
    path = safePathIn(allowedDirs, requested);
  } catch (cause) {
    throw new FixerConfigError(`${requested}: config file is outside the allowed directories`, { cause });
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    throw new FixerConfigError(`${path}: cannot read config file`, { cause });
  }
  let raw: unknown;
  try {
    raw = path.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
  } catch (cause) {
    throw new FixerConfigError(`${path}: cannot parse config file`, { cause });
  }
  return parseFixerConfig(raw, path);
}

/** Throws for a target whose owner is not allowed. Called again where the Fixer acts, whatever built the config. */
export function assertTargetAllowed(config: Pick<FixerConfig, "allowedOwners">, target: Pick<FixerTarget, "repo">): void {
  const owner = ownerOf(target.repo);
  if (!REPO.test(target.repo) || !config.allowedOwners.includes(owner)) {
    throw new FixerConfigError(`refusing target ${target.repo}: owner ${owner} is not in allowedOwners`);
  }
}

const BRANCH_PREFIX = "night-shift/fix-";

/** `night-shift/fix-<short issue key>`: the key's letters, digits, `_` and `-`, its last 12 characters. */
export function fixBranchOf(issueKey: string): string {
  const clean = issueKey.replaceAll(/[^A-Za-z0-9_-]/g, "").slice(-12);
  if (clean === "") {
    throw new FixerConfigError(`issue key ${JSON.stringify(issueKey)} cannot name a branch`);
  }
  return `${BRANCH_PREFIX}${clean}`;
}

/** Throws unless the branch is one the Fixer may push: a fix branch, and not the base branch. */
export function assertFixBranch(branch: string, baseBranch: string): void {
  if (branch === baseBranch || !/^night-shift\/fix-[A-Za-z0-9_-]{1,12}$/.test(branch)) {
    throw new FixerConfigError(`refusing to push ${JSON.stringify(branch)}: only night-shift/fix-<key> branches, never ${baseBranch}`);
  }
}

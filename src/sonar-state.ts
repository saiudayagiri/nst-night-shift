import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { safePath } from "./paths.ts";
import type { SonarProjectStatus } from "./checks/sonar.ts";

/** What the SonarQube Watcher last read per project, for the morning report: `<dataDir>/sonar/latest.json`. */
export function sonarFile(dataDir: string): string {
  return safePath(dataDir, join("sonar", "latest.json"));
}

const statusSchema = z.object({
  key: z.string(),
  repo: z.string(),
  branch: z.string(),
  analysed: z.boolean(),
  gate: z.string().nullable(),
  bugs: z.number().nullable(),
  vulnerabilities: z.number().nullable(),
  hotspots: z.number().nullable(),
  coverage: z.number().nullable(),
  readAt: z.string(),
});

/** The saved statuses, in file order. A missing or unreadable file is an empty list. */
export function readSonarStatuses(dataDir: string): SonarProjectStatus[] {
  try {
    const parsed = z.array(statusSchema).safeParse(JSON.parse(readFileSync(sonarFile(dataDir), "utf8")));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

/**
 * Keeps `fresh` and, for a project of `keys` that was not read this time, what was known before.
 * Written whole to a temp file and renamed, so a kill leaves the old file or the new one.
 */
export function saveSonarStatuses(dataDir: string, keys: readonly string[], fresh: readonly SonarProjectStatus[]): void {
  const previous = readSonarStatuses(dataDir);
  const merged = keys.flatMap((key) => {
    const found = fresh.find((status) => status.key === key) ?? previous.find((status) => status.key === key);
    return found === undefined ? [] : [found];
  });
  const file = sonarFile(dataDir);
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(merged, null, 2)}\n`);
  renameSync(temporary, file);
}

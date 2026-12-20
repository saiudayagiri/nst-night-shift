import { readFileSync } from "node:fs";
import { parseConfig } from "../../src/config.ts";
import { UP_ANNOTATION, allPassed, evaluateFindings, evaluatePrivacy, findingsSince, mergeConfigMap, renderTable } from "./lib.ts";

/**
 * The node side of chaos.sh.
 *   merge <config.yaml ConfigMap> <overlay> <up-at>   prints the merged ConfigMap (after validating the config in it)
 *   up-at                                             reads a ConfigMap as JSON on stdin, prints its chaos-up-at annotation
 *   check <up-at> <runlog> <github> <report> <private> prints the table; exit 1 when anything fails
 */

function readOptional(path: string | undefined): string | undefined {
  if (path === undefined || path === "" || path === "-") {
    return undefined;
  }
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function main(argv: string[]): number {
  const [command, ...args] = argv;
  switch (command) {
    case "merge": {
      const [basePath, overlayPath, upAt] = args;
      if (basePath === undefined || overlayPath === undefined || upAt === undefined) {
        throw new Error("usage: merge <base> <overlay> <up-at>");
      }
      const { yaml, config } = mergeConfigMap(readFileSync(basePath, "utf8"), readFileSync(overlayPath, "utf8"), upAt);
      parseConfig(config, "merged chaos config");
      process.stdout.write(yaml);
      return 0;
    }
    case "up-at": {
      const map = JSON.parse(readFileSync(0, "utf8")) as { metadata?: { annotations?: Record<string, string> } };
      const upAt = map.metadata?.annotations?.[UP_ANNOTATION];
      if (upAt === undefined) {
        process.stderr.write("the ConfigMap has no chaos-up-at annotation: run `chaos.sh up` first\n");
        return 2;
      }
      process.stdout.write(`${upAt}\n`);
      return 0;
    }
    case "check": {
      const [upAt, runlog, github, report, privateFiles] = args;
      if (upAt === undefined || runlog === undefined) {
        throw new Error("usage: check <up-at> <runlog> <github> <report> <private>");
      }
      const lines = (readOptional(runlog) ?? "").split("\n");
      const rows = [
        ...evaluateFindings(findingsSince(lines, upAt)),
        ...evaluatePrivacy({ github: readOptional(github), report: readOptional(report), privateFiles: readOptional(privateFiles) }),
      ];
      process.stdout.write(`${renderTable(rows)}\n`);
      return allPassed(rows) ? 0 : 1;
    }
    default:
      throw new Error("usage: tool.ts merge|up-at|check");
  }
}

process.exitCode = main(process.argv.slice(2));

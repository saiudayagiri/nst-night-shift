import { parseArgs } from "node:util";
import { DEMO_DATA_DIR, runDemo } from "./run.ts";

/**
 * `npm run demo`: the real crew over a simulated world, for anyone with Node and nothing else.
 *
 * ```
 * node src/demo/main.ts [--rounds N] [--fix-after N] [--report] [--reset]
 * ```
 */

const USAGE = [
  "Usage: node src/demo/main.ts [--rounds <n>] [--fix-after <n>] [--report] [--reset]",
  "",
  "  --rounds <n>     Rounds to run back to back (default 1; there is no 30-minute wait).",
  "  --fix-after <n>  The simulated problems clear after round n. Night Shift closes the issues after 3 clean rounds.",
  "  --report         Print the morning report for the data in demo-data and exit.",
  "  --reset          Delete demo-data and exit.",
  "  --data-dir <dir> Keep the data somewhere else (default demo-data; the pull-the-plug test uses it).",
  "",
  "Press Ctrl-C in the middle of a round and run it again: it resumes from the checkpoint.",
].join("\n");

function whole(name: string, value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`--${name} needs a whole number, got ${JSON.stringify(value)}`);
  }
  return parsed;
}

export async function main(argv: readonly string[] = process.argv.slice(2), print: (line: string) => void = console.log): Promise<number> {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        rounds: { type: "string" },
        "fix-after": { type: "string" },
        report: { type: "boolean" },
        reset: { type: "boolean" },
        "data-dir": { type: "string" },
        help: { type: "boolean" },
      },
    });
    if (values.help === true) {
      print(USAGE);
      return 0;
    }
    return await runDemo({
      dataDir: values["data-dir"] ?? DEMO_DATA_DIR,
      report: values.report === true,
      reset: values.reset === true,
      ...(values.rounds === undefined ? {} : { rounds: whole("rounds", values.rounds) ?? 1 }),
      fixAfter: whole("fix-after", values["fix-after"]),
      print,
    });
  } catch (error) {
    print(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
}

if (import.meta.main) {
  process.exit(await main());
}

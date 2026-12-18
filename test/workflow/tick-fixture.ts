import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { functionModel } from "@future-agi/omega-core/testing";
import { buildCrew, MODEL_ID } from "../../src/crew.ts";
import { main } from "../../src/main.ts";
import { fakeWorld } from "../helpers/fake-world.ts";
import type { FakeIssue } from "../helpers/fake-github.ts";

/**
 * Night Shift as the crash test starts it: the real `main` with `--once`, and the real crew over
 * the fake world. Plain `node` runs this file, so nothing here needs a test framework.
 *
 * - `DATA_DIR`: where everything is kept, the fake GitHub's issues included (`fake-github.json`),
 *   so that a second process sees the issues the first one opened.
 * - `FIXTURE_NOW`: the wall clock, in epoch milliseconds. It stands still.
 * - `FIXTURE_HOLD_FILE`: while this file exists, the Verifier's second look at the tracker repo does
 *   not come back. That is the moment the test kills the process.
 *
 * Every read of the repo's pull requests is logged as `fixture.pulls_listed` with the process id:
 * the first of a tick is the Repo Keeper's, the second is the Verifier's.
 */

const dataDir = process.env.DATA_DIR ?? "";
const holdFile = process.env.FIXTURE_HOLD_FILE ?? "";
const now = Number(process.env.FIXTURE_NOW);
const githubFile = join(dataDir, "fake-github.json");

process.exitCode = await main({
  argv: ["--once", "--config", join(dataDir, "config.json")],
  clock: () => now,
  crew: (config, { log }) => {
    const world = fakeWorld();

    if (existsSync(githubFile)) {
      const saved = JSON.parse(readFileSync(githubFile, "utf8")) as { issues: FakeIssue[]; labels: string[] };
      world.github.issues.push(...saved.issues);
      for (const label of saved.labels) {
        world.github.labels.add(label);
      }
    }
    world.github.after = (request) => {
      if (request.method !== "GET") {
        writeFileSync(githubFile, JSON.stringify({ issues: world.github.issues, labels: [...world.github.labels] }));
      }
    };

    world.repo.beforePulls = async (listing) => {
      // In a process that started the tick, the second listing is the Verifier's. In one that resumed at the Verifier, the first is.
      log.info("fixture.pulls_listed", { pid: process.pid, listing });
      if (holdFile !== "" && existsSync(holdFile) && listing === 2) {
        log.info("fixture.holding", { pid: process.pid, step: "verifier" });
        while (existsSync(holdFile)) {
          await sleep(20);
        }
      }
    };

    const model = functionModel({
      id: MODEL_ID,
      respond: (request) => {
        log.info("fixture.model_called", { pid: process.pid, agent: request.agent.id });
        const content = request.messages.at(-1)?.content;
        const shown = JSON.parse(typeof content === "string" ? content : "{}") as { findings: { fingerprint: string; severity: string }[] };
        return JSON.stringify({ findings: shown.findings.map(({ fingerprint, severity }) => ({ fingerprint, severity })) });
      },
    });
    return buildCrew({ ...world.options(), config, dataDir, log, model });
  },
});

# NST Night Shift

Night Shift does the nightly rounds that nobody does: it checks our two k3s clusters (Pune and Rishihood), the sites they serve and the tracker repo every 30 minutes, opens one GitHub issue per real problem, and leaves a morning report.
It is built as an Omega crew (`@future-agi/omega-core`, `@future-agi/omega-sdk`) for the WeMakeDevs Night Shift hackathon (17–23 Dec 2026).

The plan, including the hard limits (read-only on clusters, issues and comments only on GitHub, GET only on the tracker), is in [docs/PLAN.md](docs/PLAN.md).

## Status

Tasks 1 to 5 of [docs/TIRION_TASKS.md](docs/TIRION_TASKS.md) are done: project setup, config loading, the run log, the crash-safe workflow runner (proved on a two-step spike with a fake model), the Cluster Scout, the Site Prober and the Clerk.
The repo and tracker checks, the crew and the morning report come next.

## Development

Needs Node 22.18 or newer (the minimum for Omega 1.5.0).

```sh
npm install
npm run lint
npm run typecheck
npm test          # vitest with coverage, writes coverage/lcov.info
```

Every dependency is pinned to an exact version in `package.json`.
TypeScript stays on 6.0.x because typescript-eslint 8.76.0 supports `typescript <6.1.0` only.

### Omega imports

The Omega libraries are `@future-agi/omega-core` and `@future-agi/omega-sdk`, both 1.5.0 and ESM only. There is no `@omega/*` scope.
Checked against `node_modules`:

```ts
// The runtime pieces the plan names are all exported from the core root.
import {
  AgentWorkflowRunner,
  FileDurableRunStore,
  SqliteDurableRunStore,
  chatCompletionsModel,
  defineCrew,
  tool,
} from "@future-agi/omega-core";

// Core also has subpath exports, for example:
import { AgentWorkflowRunner } from "@future-agi/omega-core/workflow";
import { scriptedModel } from "@future-agi/omega-core/testing"; // fake models for tests

// The SDK is the client and harness layer. It also exports `agent` and `tool`.
import { defineHarness, runAgent } from "@future-agi/omega-sdk";
```

`@future-agi/omega-sdk` has two more entry points, `/react` and `/langgraph`. Night Shift uses neither, and `react` is an optional peer dependency that is not installed.

## Configure

The config is a YAML or JSON file that lists the clusters (name and kubeconfig path), the URLs to probe, the tracker repo, the repo the issues go to (`issuesRepo`, default `saiudayagiri/nst-night-shift`) and optional thresholds.
Start from [config/example.yaml](config/example.yaml). `loadConfig()` in [src/config.ts](src/config.ts) validates it and reports every problem it finds.

Secrets never go in the config or the repo: kubeconfigs are mounted from Kubernetes Secrets and tokens come from the environment.

## Issues (the Clerk)

[src/agents/clerk.ts](src/agents/clerk.ts) keeps one open issue labelled `night-shift` per problem in `issuesRepo`. Each issue says what is wrong, where, since when and which `kubectl` or `curl` command shows it, and ends with a hidden `<!-- fp:<fingerprint> -->` line that the Clerk finds it by. The issue is rewritten when the finding changes, gets a comment only when the severity or the wording changes, and is closed after the problem has been absent for 3 ticks.

The token comes from `GITHUB_TOKEN` (fine-grained, that one repo, issues read and write). Without it the Clerk does a dry run: it logs the issues it would open and sends nothing.

[src/tools/github.ts](src/tools/github.ts) can list, create and update issues, add a comment and make sure a label exists, and nothing else; a test fails if another endpoint is added. A tick that runs twice writes nothing the second time, and no tick makes more than 20 writes.

## Run log

[src/log.ts](src/log.ts) appends one JSON line per event to `$DATA_DIR/runlog/YYYY-MM-DD.jsonl` (UTC date, `./data` when `DATA_DIR` is unset).

## Crash-safe runs

[src/workflow/runner.ts](src/workflow/runner.ts) runs an Omega workflow so that a killed process can continue it. It saves every checkpoint to `$DATA_DIR/checkpoints/<runId>.json` (write to a tmp file, then rename) and, when that file exists on start, resumes from it. The run log then shows `resumed from checkpoint <id> at step <name>`.

`test/workflow/crash.test.ts` proves it: it starts the spike in a child process, kills it with `SIGKILL` during step 2, starts it again, and checks that step 1 did not run again and that the run finished. To try it by hand:

```sh
export DATA_DIR=/tmp/night-shift RUN_ID=demo SPIKE_HOLD_FILE=/tmp/night-shift-hold
touch "$SPIKE_HOLD_FILE"
node src/workflow/spike.ts &      # step 2 waits while the hold file exists
sleep 3 && kill -9 $!
rm "$SPIKE_HOLD_FILE"
node src/workflow/spike.ts        # prints: resumed from checkpoint <id> at step verifier
```

What Omega 1.5.0 really does with checkpoints is written down in [docs/NOTES.md](docs/NOTES.md).

## CI

[.github/workflows/ci.yml](.github/workflows/ci.yml) runs lint, typecheck, tests with coverage, SonarQube Cloud analysis and gitleaks.
The SonarQube step is skipped while the `SONAR_TOKEN` repository secret is empty.
The organization and project key in [sonar-project.properties](sonar-project.properties) are placeholders until the SonarQube Cloud project exists.

## AI tools used

- **Tirion**: writes the code.
- **Claude Code**: planning and review.

## License

[Apache-2.0](LICENSE)

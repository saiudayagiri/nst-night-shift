# NST Night Shift

Night Shift does the nightly rounds that nobody does: it checks our two k3s clusters (Pune and Rishihood), the sites they serve and the tracker repo every 30 minutes, opens one GitHub issue per real problem, and leaves a morning report.
It is built as an Omega crew (`@future-agi/omega-core`, `@future-agi/omega-sdk`) for the WeMakeDevs Night Shift hackathon (17–23 Dec 2026).

The plan, including the hard limits (read-only on clusters, issues and comments only on GitHub, GET only on the tracker), is in [docs/PLAN.md](docs/PLAN.md).

## Status

Skeleton only (task 1 of [docs/TIRION_TASKS.md](docs/TIRION_TASKS.md)): project setup, config loading and the run log.
The checks and the agents come next.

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

The config is a YAML or JSON file that lists the clusters (name and kubeconfig path), the URLs to probe, the tracker repo and optional thresholds.
Start from [config/example.yaml](config/example.yaml). `loadConfig()` in [src/config.ts](src/config.ts) validates it and reports every problem it finds.

Secrets never go in the config or the repo: kubeconfigs are mounted from Kubernetes Secrets and tokens come from the environment.

## Run log

[src/log.ts](src/log.ts) appends one JSON line per event to `$DATA_DIR/runlog/YYYY-MM-DD.jsonl` (UTC date, `./data` when `DATA_DIR` is unset).

## CI

[.github/workflows/ci.yml](.github/workflows/ci.yml) runs lint, typecheck, tests with coverage, SonarQube Cloud analysis and gitleaks.
The SonarQube step is skipped while the `SONAR_TOKEN` repository secret is empty.
The organization and project key in [sonar-project.properties](sonar-project.properties) are placeholders until the SonarQube Cloud project exists.

## AI tools used

- **Tirion**: writes the code.
- **Claude Code**: planning and review.

## License

[Apache-2.0](LICENSE)

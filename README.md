# NST Night Shift

Night Shift does the nightly rounds that nobody does: it checks our two k3s clusters (Pune and Rishihood), the sites they serve and the tracker repo every 30 minutes, opens one GitHub issue per real problem, and leaves a morning report.
It is built as an Omega crew (`@future-agi/omega-core`, `@future-agi/omega-sdk`) for the WeMakeDevs Night Shift hackathon (17–23 Dec 2026).

The plan, including the hard limits (read-only on clusters, issues and comments only on GitHub, GET only on the tracker), is in [docs/PLAN.md](docs/PLAN.md).

## Status

Tasks 1 to 8 and 10a of [docs/TIRION_TASKS.md](docs/TIRION_TASKS.md) are done: project setup, config loading, the run log, the crash-safe workflow runner, the Cluster Scout, the Site Prober, the Clerk, the Repo Keeper, the Data Checker, the crew that runs them as one tick every 30 minutes, the morning report, and the tracker diagnostics.
The deployment (task 9) and the root causes and runbooks (task 10b) come next.

## Run

```sh
# One tick, reading everything and writing nothing to GitHub. The run log shows the issues it would open.
DATA_DIR=/tmp/night-shift node src/main.ts --once --dry-run --config config/example.yaml

# The loop: a tick now, then one at every slot start, until it is stopped.
node src/main.ts --config config/night-shift.yaml

# A report for the last 12 hours, printed. No tick, no file, nothing posted: safe next to a running loop.
node src/main.ts --report-now --dry-run --config config/night-shift.yaml
```

| Variable | What for |
|---|---|
| `DATA_DIR` | run logs, checkpoints, history, the morning reports, the lock. Default `./data` |
| `NIGHT_SHIFT_CONFIG` | the config file when `--config` is not given. Default `config/night-shift.yaml` |
| `MODEL_BASE_URL`, `MODEL_NAME` | the model for triage and for the report's summary, any Chat Completions server (Ollama: `http://ollama.team-memory:11434/v1`, `qwen2.5:7b`). Without them there is no triage and code writes the summary |
| `MODEL_API_KEY`, `MODEL_TIMEOUT_SECONDS` | optional: a bearer token, and how long one answer may take (120) |
| `GITHUB_TOKEN` | the issues repo. Without it, or with `--dry-run` or `DRY_RUN=1`, the Clerk writes nothing and the report is logged, not posted |
| `GITHUB_READ_TOKEN` | the tracker repo, read only. Falls back to `GITHUB_TOKEN` |

## One tick (the crew)

[src/crew.ts](src/crew.ts) runs one tick as an Omega workflow through the crash-safe runner:

```
shift-lead → [cluster-scout ‖ site-prober ‖ repo-keeper ‖ data-checker] → verifier → triage → clerk
```

- Code gathers the facts and decides what is filed. Every step but `triage` is plain code.
- The Verifier ([src/agents/verifier.ts](src/agents/verifier.ts)) runs the check behind each candidate finding once more and drops what does not show twice. Nothing else drops a finding.
- The pull requests of the tracker repo that wait for a review become one digest issue, not one issue each.
- `triage` is the Shift Lead's model. It gets the verified findings as JSON and may move a severity by one step and write one line of likely cause that links findings ([src/prompts/shift-lead.md](src/prompts/shift-lead.md)). [src/agents/triage.ts](src/agents/triage.ts) checks its answer with zod: an answer that adds, drops or renames a finding is thrown away whole. When the model is down, slow or wrong, the tick files the findings untriaged and logs why. No tick fails for the model.
- Each tick's site and tracker measurements and the pods' restart counts are kept under `$DATA_DIR/history` for 7 days and handed to the next ticks, so `slow`, `tracker-count-drop` and the restart rule can fire ([src/history.ts](src/history.ts)).
- A scope that could not be read in full is passed to the Clerk as unchecked, so its open issues are not closed.

[src/main.ts](src/main.ts) is the loop. It holds a file lock in `$DATA_DIR`, keeps the id and time of the tick in flight in `$DATA_DIR/ticks/current.json`, and continues that tick from its checkpoint when the process starts again. The schedule (`tickMinutes`, `timeZone`, `quietHours`) is in the config; the morning report is due at the first tick at or after `quietHours.end` (07:00 IST).

## Morning report (the Reporter)

After the first tick at or after 07:00 IST, [src/agents/reporter.ts](src/agents/reporter.ts) writes `$DATA_DIR/reports/YYYY-MM-DD.md` and posts the same text as a comment on the "Morning report" issue in `issuesRepo`. It covers the time since the previous report (the last 12 hours the first time). An example is the test snapshot, [test/__snapshots__/morning-report.md](test/__snapshots__/morning-report.md).

- **Order:** two or three sentences, then *Needs a human* (open critical and warning issues, each with its link and since when), *Fixed itself overnight* (issues opened and closed again in the window), one table of quiet stats (uptime and p95 latency per site, ticks read OK per cluster, cache age per tracker period), *How the night ran* (ticks done, resumes after a crash, Verifier drops, model triage on or off), and one last line.
- **Code computes every number**, from the run log, the history and the Clerk's state. The model ([src/prompts/reporter.md](src/prompts/reporter.md)) writes only the sentences on top. Its text is used only when it is one short plain paragraph and every number in it is one of the facts it was shown. With no model, or an answer that fails that check, code writes the sentences.
- **The issue** is found by a hidden `<!-- night-shift:morning-report -->` line and created once when it is missing. **Pin it by hand:** pinning is not available over the REST API, and the issue's text says so.
- **One comment per date.** Each report ends with `<!-- night-shift:report YYYY-MM-DD -->`. A run after a crash posts the file that is already on disk, and posts nothing when a comment with that line is there. A report that could not be posted stays due and is tried again after every tick.
- **The agents never push to git.** The Reporter writes the markdown file under `$DATA_DIR` and the comment, nothing else. Copy `reports/` out of the pod by hand to keep it in the repo.
- **Dry run:** the file is written and the full text goes to the run log as `reporter.dry_run`. Nothing is sent to GitHub.
- **No personal data:** the report shows issue titles, hosts, cluster and period names, counts and times. It never shows a finding's detail, where a pull request's title and its author's login are, and e-mail addresses are removed from what it does show.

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

The config is a YAML or JSON file that lists the clusters (name and kubeconfig path), the URLs to probe, the tracker repo, the repo the issues go to (`issuesRepo`, default `saiudayagiri/nst-night-shift`), the tracker to read (`tracker.url` and `tracker.periods`, default `https://os.nstsdc.org` and `all`, `week`, `month`) and optional thresholds.
The optional `diagnostics` section names what the tracker diagnostics look at: the CronJobs to watch, the pods whose logs are counted and the patterns to count, and the refresh workflow (see below).
The config file must be inside the working directory, `/etc/night-shift`, or the directory in `NIGHT_SHIFT_CONFIG_DIR` (when set); other paths are rejected.

Start from [config/example.yaml](config/example.yaml). `loadConfig()` in [src/config.ts](src/config.ts) validates it and reports every problem it finds.

Secrets never go in the config or the repo: kubeconfigs are mounted from Kubernetes Secrets and tokens come from the environment.

## Issues (the Clerk)

[src/agents/clerk.ts](src/agents/clerk.ts) keeps one open issue labelled `night-shift` per problem in `issuesRepo`. Each issue says what is wrong, where, since when and which `kubectl`, `curl` or `gh` command shows it, and ends with a hidden `<!-- fp:<fingerprint> -->` line that the Clerk finds it by. The issue is rewritten when the finding changes, gets a comment only when the severity or the wording changes, and is closed after the problem has been absent for 3 ticks.

The token comes from `GITHUB_TOKEN` (fine-grained, that one repo, issues read and write). Without it the Clerk does a dry run: it logs the issues it would open and sends nothing.

To file the issues on the tracker repo itself, set `issuesRepo: nst-sdc/Open-Source-Tracker-NST` (label `night-shift`). The token must then be a fine-grained personal access token whose resource owner is `nst-sdc`, limited to that one repository, with the Issues permission set to read and write. The organization may need to approve the token before it works.

Each issue also says **Why** (the cause chain from [src/agents/diagnostician.ts](src/agents/diagnostician.ts), plain code that blames the most basic finding of the tick) and **What to do** (the Check and Fix of the kind's runbook in [src/runbooks](src/runbooks), one file per kind). A problem that a root cause explains says "Caused by #N" and leaves the steps to that issue. The morning report groups what needs a human by root cause.

[src/tools/github.ts](src/tools/github.ts) can list, create and update issues, read and add comments and make sure a label exists, and nothing else; a test fails if another endpoint is added. A tick that runs twice writes nothing the second time, and no tick makes more than 20 writes.

## Repo and tracker checks

[src/checks/repo.ts](src/checks/repo.ts) reads the tracker repo and reports pull requests that have been open for more than 3 days with no review, workflows whose latest run on `main` failed, and open Dependabot alerts. A finding about a pull request names its number, its title and the author's GitHub login, and nothing else about a person.
It reads through [src/tools/github-read.ts](src/tools/github-read.ts), a second client with six routes that are all GET. It shares the rate-limit handling with the issue client ([src/tools/github-transport.ts](src/tools/github-transport.ts)) and none of its routes, and a test fails if either client gains a route or the reader gains a method.
The token is `GITHUB_READ_TOKEN`, or `GITHUB_TOKEN` when that is unset. Dependabot alerts need a token with that right on the tracker repo; without it they are skipped with a note.

[src/checks/tracker.ts](src/checks/tracker.ts) reads the tracker itself: `GET /api/health`, then `GET /api/refresh?period=<period>` for each configured period, which returns the cache's age and count and starts nothing. It reports `tracker-down`, `tracker-stale` (a period's cache is older than `trackerStaleHours`, or missing) and `tracker-count-drop` (a period's count fell by more than `trackerCountDropPercent` since the previous tick).
It never sends anything but GET, and never to any other path. `test/checks/tracker.test.ts` fails if it does.

## Tracker diagnostics

Why the tracker's caches go stale, from what has really gone wrong with it. Everything here only reads.

| Finding | From | Fires when |
|---|---|---|
| `refresh-cycle-stopped` | Cluster Scout | a CronJob listed in `diagnostics.cronJobs` is suspended, or has had no successful run for `cronStaleMinutes` (60). The detail gives the reason from its newest Job's pod: `ImagePullBackOff`, `Error, exit code 22`, or why it is Pending |
| `deployment-degraded` | Cluster Scout | a Deployment has fewer replicas available than it asks for. Critical when none is |
| `oom-killed` | Cluster Scout | a container was killed for memory (`OOMKilled` or exit code 137) in the last 6 hours |
| `github-rate-limited`, `store-write-failing` | Cluster Scout | the logs of the pods in `diagnostics.logs.selectors` hold a line with one of the signal's patterns |
| `refresh-trigger-failing` | Repo Keeper | the latest run of `diagnostics.refreshWorkflow` failed. The cause is read from the failed job's log: tunnel down (530 or Cloudflare 1033), `CRON_SECRET` or auth (401, 403), app error (another 5xx), or unknown |
| `refresh-schedule-gap` (info) | Repo Keeper | no scheduled run of that workflow has succeeded for 2 hours. GitHub runs schedules late, so the in-cluster CronJob is the trigger to rely on |

- **Logs are counted, never kept.** [src/tools/k8s.ts](src/tools/k8s.ts) reads the last 30 minutes of each container's log (at most 2000 lines) and returns only how many lines matched each pattern and the times of the first and the last. The lines can hold students' GitHub logins, and no function returns one.
- **The same for a job's log.** [src/tools/github-read.ts](src/tools/github-read.ts) takes the HTTP status codes out of it and returns those. A finding holds the cause and the code.
- **Still read-only.** The cluster client calls list methods and one read, `readNamespacedPodLog`, which is a GET that the `view` ClusterRole allows. `test/tools/k8s.test.ts` names every client call and fails on any other. The GitHub reader's two new routes (the jobs of a run, the log of a job) are GETs, and `test/tools/github-read.test.ts` allows that one log path and no other.
- Reading a job's log needs a `GITHUB_READ_TOKEN` with `Actions: read` on the tracker repo. Without it the finding is still filed, with cause unknown.

## Run log

[src/log.ts](src/log.ts) appends one JSON line per event to `$DATA_DIR/runlog/YYYY-MM-DD.jsonl` (UTC date, `./data` when `DATA_DIR` is unset).

## Crash-safe runs

[src/workflow/runner.ts](src/workflow/runner.ts) runs an Omega workflow so that a killed process can continue it. It saves every checkpoint to `$DATA_DIR/checkpoints/<runId>.json` (write to a tmp file, then rename) and, when that file exists on start, resumes from it. The run log then shows `resumed from checkpoint <id> at step <name>`.

After each tick the checkpoint files of all but the last 10 earlier ticks are deleted. A checkpoint file that cannot be read is moved to `checkpoints/bad/` and the tick starts again from its first step.

`test/workflow/crash.test.ts` proves it twice. On the two-step spike: it starts the spike in a child process, kills it with `SIGKILL` during step 2, starts it again, and checks that step 1 did not run again and that the run finished. And on the real tick over fakes: it kills `src/main.ts --once` during the Verifier step, starts it again, and checks that the tick continues at the Verifier with the same id and that every problem has exactly one issue. To try the spike by hand:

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

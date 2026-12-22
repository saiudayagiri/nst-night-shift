# NST Night Shift

Night Shift does the nightly rounds nobody wants to do. It watches our two k3s clusters (Pune and Rishihood), our public open-source tracker [os.nstsdc.org](https://os.nstsdc.org) and its repo `nst-sdc/Open-Source-Tracker-NST`. It files one deduplicated GitHub issue per root cause, with the why and what to do. At 07:00 IST it writes a morning report. SonarQube issues go to Tirion through the Fixer, which opens pull requests that GitHub merges only when SonarQube passes.

Built for the WeMakeDevs Night Shift hackathon (17–23 Dec 2026). The plan and its hard limits are in [docs/PLAN.md](docs/PLAN.md).

## Proof, live

| What | Where |
|---|---|
| Issues board | <https://github.com/saiudayagiri/nst-night-shift/issues?q=label%3Anight-shift> |
| Morning report | <https://github.com/saiudayagiri/nst-night-shift/issues/20> |
| SonarQube (gate passing on main) | <https://sonarcloud.io/project/overview?id=saiudayagiri_nst-night-shift> |
| Unattended run log | [runs/2026-12-20-pune-unattended.jsonl](runs/2026-12-20-pune-unattended.jsonl): 20 h 48 min, 42/42 ticks. Read [runs/README.md](runs/README.md) first |
| Pull the plug on the real cluster | [runs/pull-the-plug-2026-12-21.log](runs/pull-the-plug-2026-12-21.log) |
| Fixer PRs, merged only after SonarQube passed | [7 merged PRs](https://github.com/saiudayagiri/Open-Source-Tracker-NST/pulls?q=is%3Apr+is%3Amerged), for example [PR 1](https://github.com/saiudayagiri/Open-Source-Tracker-NST/pull/1). SonarQube then closed the issues (bugs 66 → 57) |
| Night Shift catching its own gate failing | Issue #185. Tirion fixed all 30 new SonarQube issues (commit `83da776`) and the gate is green again |
| Heartbeat and watchdog | Issue [#255](https://github.com/saiudayagiri/nst-night-shift/issues/255) is rewritten after every tick. [watchdog.yml](.github/workflows/watchdog.yml) opens "Night Shift is silent" when it is older than 75 minutes |

## The crew

One tick (every 30 minutes) is an Omega workflow: `shift-lead → [cluster-scout ‖ site-prober ‖ repo-keeper ‖ data-checker ‖ sonar-watcher] → verifier → triage → clerk` ([src/crew.ts](src/crew.ts)). Code decides what is true and what is filed. The model only advises.

**Watch crew**

| Agent (step name) | Job | Code or model |
|---|---|---|
| Shift Lead (`shift-lead`) | opens the tick, makes the checklist from the config, prunes old history | code |
| Cluster checker (`cluster-scout`) | nodes, pods, events, volumes, certificates, CronJobs, log signals, student-run counts | code |
| Sites checker (`site-prober`) | GET each site, TLS expiry, p95 latency, flapping, slow requests per host | code |
| Tracker checker (`data-checker`) | tracker health and cache age | code |
| Repo checker (`repo-keeper`) | unreviewed PRs, failing CI, Dependabot alerts | code |
| Deploy checker | build and roll-out of deploys (part of the repo and cluster checks) | code |
| User-run checker | counts of students' runs, never names | code |
| Sonar checker (`sonar-watcher`) | quality gate and new bugs on SonarCloud | code |
| Verifier (`verifier`) | runs the check behind each finding again, drops what does not show twice | code |
| Diagnostician (after triage) | root-cause chain, the "why", runbook steps | code |
| Triage (`triage`) | moves a severity by one step, one line of likely cause, links related findings | **model** (optional; skipped with no model) |
| Clerk (`clerk`) | opens, updates, comments on and closes issues; waits for two ticks before a warning; 20-write budget | code |
| Reporter (after the tick) | the morning report; the model writes only 2–3 summary sentences, which code checks | code, plus an optional **model** summary |

**Fixer crew** ([src/fixer/tick.ts](src/fixer/tick.ts), workflow `fixer-tick`)

| Agent (step name) | Job | Code or model |
|---|---|---|
| Gate watcher (`gate-watcher`) | watches open fix PRs: checks, SonarQube gate, merge, retry or close | code |
| Sonar scout (`sonar-scout`) | picks open SonarQube issues of the target repo | code |
| Tirion worker (`tirion-worker`) | runs Tirion on one issue in its own git worktree | **model** (Tirion) |
| Change checker (`change-checker`) | allowed paths, size limits, lint, tests | code |
| Publisher (`publisher`) | commits, pushes a `night-shift/fix-<key>` branch, opens or updates the PR | code |

Noise rules: info findings appear only in the report. A warning needs two ticks in a row. Critical outages are filed at once. An issue is closed after three ticks without the problem. A person silences an issue with the label `night-shift:ack`.

## Tirion + SonarQube working together

The Fixer loop:

1. SonarQube reports an issue on the fork of the tracker.
2. Tirion fixes it in a separate git worktree.
3. Night Shift runs lint and tests, then opens a pull request.
4. The required **SonarQube analysis** check and the quality gate must pass. Then the PR is merged.
5. If they fail, Tirion gets one retry. It resumes the same session with SonarQube's feedback.
6. If the retry fails too, the PR is closed and the issue is marked needs-a-human.

Branch protection on the fork makes GitHub enforce this. Night Shift cannot merge around it.

## Omega

- `AgentWorkflowRunner` runs both crews ([src/workflow/runner.ts](src/workflow/runner.ts)). Workflows are built with `defineWorkflow`, `toolStep` and `agentStep`.
- Omega saves no checkpoints itself, so `runCrashSafe` writes one after every step to `$DATA_DIR/checkpoints/<runId>.json` (tmp file, flush, rename).
- Resume is crash-safe. The next process finds the file and calls `runner.resume`. The log says `resumed from checkpoint <id> at step <name>`.
- The step that was in flight re-runs from its start. The Clerk is idempotent: GitHub is the record (a hidden fingerprint line in each issue), so nothing is filed twice.

Details: [docs/NOTES.md](docs/NOTES.md).

## Run it yourself (judges)

You need only Node 22 (22.18 or later). No cluster, no token, no model, no network. The demo runs the real crew over a simulated world and a local fake GitHub (`demo-data/github.json`).

```bash
git clone https://github.com/saiudayagiri/nst-night-shift.git && cd nst-night-shift
npm ci
npm run demo          # one round, about 8 s
# run it again, press Ctrl-C in the middle of the round, then:
npm run demo          # "resumed from checkpoint <id> at step <name>": it finishes the round, no issue twice
npm run demo:plug     # automated pull-the-plug: SIGKILL at the verifier, restart, prints PASS or FAIL
```

More: `npm run demo -- --rounds 3 --fix-after 1` (problems clear after round 1, issues close after 3 clean rounds), `npm run demo -- --report` (the morning report for the demo data), `npm run demo -- --reset` (delete `demo-data/`). Each step waits about 2 s, a delay only the demo adds.

**Real run, read-only:**

```sh
DATA_DIR=/tmp/night-shift node src/main.ts --once --dry-run --config config/example.yaml
node src/main.ts --report-now --dry-run --config config/night-shift.yaml   # report to stdout
```

Config starts from [config/example.yaml](config/example.yaml). Secrets come from the environment, never from the config.

| Variable | What for |
|---|---|
| `DATA_DIR` | run logs, checkpoints, history, reports, the lock. Default `./data` |
| `MODEL_BASE_URL`, `MODEL_NAME` | the runtime model: any OpenAI-compatible server. Not set: model steps are skipped |
| `MODEL_API_KEY`, `MODEL_TIMEOUT_SECONDS` | optional bearer token; seconds per answer |
| `GITHUB_TOKEN` | the issues repo. Not set: dry run |
| `GITHUB_READ_TOKEN` | the tracker repo, read only. Falls back to `GITHUB_TOKEN` |
| `SONAR_TOKEN` | optional, for SonarCloud reads |
| `FIXER_GITHUB_TOKEN` | the Fixer's token for the fork |

**Deploy** (one pod per cluster; steps in [deploy/README.md](deploy/README.md)):

```sh
TARGET=pune ./deploy/deploy.sh        # or TARGET=rishihood
TARGET=pune ./deploy/pull-the-plug.sh # needs gh, logged in
```

**Fixer** (runs on the owner's Mac, where `tirion` is installed and logged in):

```sh
cp config/fixer.example.yaml config/fixer.yaml
npm run fixer -- --once --dry-run                 # reads SonarCloud, changes nothing
FIXER_GITHUB_TOKEN=... npm run fixer -- --once    # live, one tick
```

Checks: `npm run lint`, `npm run typecheck`, `npm test`.

## Safety

- **Clusters are read-only.** The role is the built-in `view` ClusterRole plus `get, list, watch` on nodes ([deploy/rbac.yaml](deploy/rbac.yaml)). No Secret reads. A test fails on any other k8s call.
- **The tracker is GET only.** A test fails if a check sends anything else.
- **GitHub route allowlist.** [src/tools/github.ts](src/tools/github.ts) can only list, create and update issues, read and add comments and make sure a label exists. A test fails if a route is added. At most 20 writes per tick.
- **The Fixer works on the fork only.** Its owner must be in `allowedOwners`. It never pushes the base branch, only `night-shift/fix-<key>` branches. Its token reaches git through `GIT_ASKPASS`, never argv.
- **Privacy guard.** Student and personal namespaces become counts. `scrubPublic` ([src/scrub.ts](src/scrub.ts)) filters every public title, body, comment and report right before it is sent.
- **Secrets are never committed.** CI runs gitleaks.
- **Dry run without a token.** With no `GITHUB_TOKEN` (or `--dry-run`) nothing is written to GitHub.

## What went wrong and what we fixed

- **Two copies fought.** An old copy on the Rishihood cluster kept closing and reopening the new copy's issues. Each copy now owns only the issues of the clusters it checks.
- **Names leaked.** A personal namespace name reached a public issue. Every public write now passes one privacy filter, and the old text was redacted.
- **Night Shift went down for 8 hours and nobody noticed** (22 Dec). Its node ran out of disk and Kubernetes evicted it. It now checks node pressure, writes a heartbeat issue every tick, and a GitHub Actions watchdog raises an alarm when the heartbeat stops.
- **A wrong link.** A slow tracker was filed under an unrelated crash loop in the same cluster. A workload now explains a site only when it runs in that site's namespace.
- **The morning report contradicted itself** ("nothing needs a person" above a critical problem). Code now checks the model's summary against the facts.
- **The CPU model was slow.** Triage has a time budget and the tick goes on without it.

The longer account is in [runs/README.md](runs/README.md#what-went-wrong-honestly). The build, session by session, is in [docs/BUILD_LOG.md](docs/BUILD_LOG.md).

## AI tools used

- **Tirion** (main tool): wrote all the code. Its sessions are in [docs/BUILD_LOG.md](docs/BUILD_LOG.md).
- **Claude Code** (Anthropic): planned the tasks, reviewed Tirion's output and ran the deploys. It wrote [docs/PLAN.md](docs/PLAN.md), [docs/TIRION_TASKS.md](docs/TIRION_TASKS.md) and [runs/README.md](runs/README.md).
- **Ollama `qwen2.5:3b`**: the model Night Shift uses at runtime for triage. Any OpenAI-compatible server works. With none configured, the model steps are skipped and code fallbacks are used.

## License

[Apache-2.0](LICENSE)

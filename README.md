# NST Night Shift

Night Shift is an Omega crew that does the nightly rounds nobody does, for the infrastructure its author runs.

- Every 30 minutes it reads two k3s clusters, the sites they serve and the tracker's GitHub repo, read-only.
- It opens **one GitHub issue per real problem**, with the check to run by hand, a runbook and a likely root cause. It comments only when something changes and closes the issue when the problem has been gone for three ticks.
- Warnings must show in two ticks in a row before they become an issue, and info findings never do. A person silences an issue with the label `night-shift:ack`.
- At 07:00 IST it posts a **morning report** a maintainer can act on in a minute: one status row per system, what to do first (with the why and the first command), a chart of the night, per-system numbers, and what changed since last night.
- Kill the pod in the middle of a tick and the next pod resumes from the checkpoint, with no duplicate issue.

Built for the WeMakeDevs Night Shift hackathon (17–23 Dec 2026). The plan and its hard limits are in [docs/PLAN.md](docs/PLAN.md).

## Try it yourself (2 minutes)

You need only Node 22 (22.18 or later): no cluster, no token, no model, no network. The demo runs the real crew (the same Omega workflow, Verifier, Diagnostician, Clerk and Reporter) over a simulated world: a crash-looping deployment, a node whose pods cannot mount volumes (three stuck pods that end up under one root), a site that times out, a slow site, a student namespace with a failed run (counts only) and a pull request waiting for a review. GitHub is a local fake tracker in `demo-data/github.json`.

```bash
git clone https://github.com/saiudayagiri/nst-night-shift.git && cd nst-night-shift
npm ci
npm run demo          # one round, about 8 s: a line when each step starts and ends
# run it again and press Ctrl-C in the middle of the round (or close the terminal), then:
npm run demo          # "resumed from checkpoint <id> at step <name>": it finishes the round, no issue twice
npm run demo:plug     # automated pull-the-plug: SIGKILL at the verifier, restart, prints PASS or FAIL (exit 0/1)
```

More: `npm run demo -- --rounds 3 --fix-after 1` (the problems clear after round 1; the issues are closed after 3 clean rounds, so it runs 4), `npm run demo -- --report` (the morning report for the demo data), `npm run demo -- --reset` (delete `demo-data/`). Each step waits about 2 s, a delay that only the demo adds, so there is time to pull the plug.

## The chore

Nobody wants to check dashboards, two clusters and a CI page at 3 a.m. Night Shift does it, keeps the noise down, and leaves a human a morning report that starts with what needs them.

**What it watches** (all the author's own systems):

- the NST Open-Source-Tracker contributions: `os.nstsdc.org`, its leaderboard caches, refresh CronJob and workflow, pull requests, CI, deploys and Dependabot alerts (the tracker is fragile, so it is probed lightly: GET only, one request at a time, journeys every 5 minutes);
- the cluster-watch dashboards: `cluster.nstsdc.org`, `cluster.airis.org.in`, `memory.airis.org.in`;
- the Pune and Rishihood k3s clusters the author runs: nodes, pods, restarts, OOM kills, volumes, certificates, tunnels, and student runs (counts only).

## The crew

One tick is an Omega workflow: `shift-lead → [cluster-scout ‖ site-prober ‖ repo-keeper ‖ data-checker] → verifier → triage → clerk` ([src/crew.ts](src/crew.ts)). Code decides what is true and what is filed; the model only advises.

| Agent / step | Job | Code or model |
|---|---|---|
| Shift Lead (`shift-lead`) | opens the tick: checklist from the config, old history pruned | code |
| Cluster Scout (`cluster-scout`) | nodes, pods, events, volumes, certificates, CronJobs, log signals, student-run counts | code |
| Site Prober (`site-prober`) | GET each site, TLS expiry, p95 latency, pulse flapping, slow requests grouped per host | code |
| Repo Keeper (`repo-keeper`) | unreviewed PRs, failing CI, Dependabot, deploys | code |
| Data Checker (`data-checker`) | tracker health and cache age per period | code |
| Verifier (`verifier`) | runs the check behind each finding once more; drops what does not show twice | code |
| Triage (`triage`) | moves a severity by one step, one line of likely cause, links related findings | **model** (optional; skipped with no model) |
| Diagnostician (after triage) | root-cause chain, "why", runbook steps | code |
| Clerk (`clerk`) | opens, updates, comments, closes issues; hysteresis, acknowledge, 20-write budget | code |
| Reporter (after the tick) | the morning report; the model writes only the 2–3 sentences on top, which code checks | code, plus an optional **model** summary |

Noise rules (Night Shift v2): info findings appear only in the report's *Notes*; a warning needs two ticks in a row, while critical outages are filed at once; a severity change is commented only after it held for two ticks; slow requests are one issue per host with a table of its journeys; an issue labelled `night-shift:ack` is left alone until it gets worse and is listed under *Acknowledged* in the report.

**Omega pieces used** (`@future-agi/omega-core` 1.5.0, see [docs/NOTES.md](docs/NOTES.md)):

- `AgentWorkflowRunner`: built in [src/workflow/runner.ts](src/workflow/runner.ts) and runs the workflow that [src/crew.ts](src/crew.ts) defines with `defineWorkflow`, `toolStep` and `agentStep`.
- A **checkpoint saver**: Omega saves nothing, so `runCrashSafe` in [src/workflow/runner.ts](src/workflow/runner.ts) writes every checkpoint event to `$DATA_DIR/checkpoints/<runId>.json` (tmp file, flush, rename).
- **Resume**: `runner.resume(workflow, input, { checkpoint })`, called by the same module when that file exists at start. Every step is idempotent, so a rerun writes nothing twice.

## Safety limits

- **Clusters are read-only.** RBAC is the built-in `view` ClusterRole plus `get, list, watch` on nodes ([deploy/rbac.yaml](deploy/rbac.yaml)); no Secret reads. The k8s client calls only list methods and one pod-log read, and a test fails on any other call.
- **The tracker is GET only.** A test fails if the checks send anything else.
- **GitHub client allowlist.** [src/tools/github.ts](src/tools/github.ts) can list, create and update issues, read and add comments and make sure a label exists, nothing else. Reads of the tracker repo go through a second client with six GET routes. A test fails if either gains a route. At most 20 writes per tick.
- **Privacy of student namespaces.** Student runs (`s-*` namespaces) are reduced to counts per reason; their names go only to a private file and an optional webhook. A test scans issues, comments, the report, model prompts and state for any `s-` name. Reports show titles, hosts, counts and times, never details or personal data.
- **Dry run without a token.** With no `GITHUB_TOKEN` (or `--dry-run`) nothing is written to GitHub; the run log shows the issues it would open and the full report.

## Pull the plug

The tick in flight is recorded in `$DATA_DIR/ticks/current.json` and Omega's checkpoints are in `$DATA_DIR/checkpoints`. If the process dies, the next one finds the unfinished tick and resumes it; the run log says `resumed from checkpoint <id> at step <name>`. GitHub is the record for issues (a hidden fingerprint line in each body), so even a lost state file creates no duplicate.

```sh
deploy/pull-the-plug.sh   # needs gh, logged in
```

It prints the open `night-shift` issue count, waits for a tick in progress, deletes the pod mid-tick, waits for the new pod, then prints the resume line and the count again. The count must not change. Details: [deploy/README.md](deploy/README.md).

## Run locally

Needs Node 22.18 or newer. Config: start from [config/example.yaml](config/example.yaml) (validated by [src/config.ts](src/config.ts)); secrets come from the environment, never from the config.

```sh
npm install
# One tick, reading everything and writing nothing to GitHub. The run log shows the issues it would open.
DATA_DIR=/tmp/night-shift node src/main.ts --once --dry-run --config config/example.yaml
# The loop: a tick now, then one at every slot start.
node src/main.ts --config config/night-shift.yaml
# The morning report for the last 12 hours, printed to stdout: no tick, nothing posted.
node src/main.ts --report-now --dry-run --config config/night-shift.yaml
```

| Variable | What for |
|---|---|
| `DATA_DIR` | run logs, checkpoints, history, reports, the lock. Default `./data` |
| `MODEL_BASE_URL`, `MODEL_NAME` | the runtime model: any OpenAI-compatible server. Not set: model steps are skipped and code fallbacks are used |
| `MODEL_API_KEY`, `MODEL_TIMEOUT_SECONDS` | optional bearer token; seconds per answer (120) |
| `GITHUB_TOKEN` | the issues repo. Not set: dry run |
| `GITHUB_READ_TOKEN` | the tracker repo, read only. Falls back to `GITHUB_TOKEN` |

Checks: `npm run lint`, `npm run typecheck`, `npm test`.

## The Fixer (second crew)

Runs on the owner's Mac, where the `tirion` CLI is installed and logged in. Each tick it picks open SonarQube issues of the target repo, has Tirion fix each in its own git worktree, checks the diff (allowed paths, size limits, lint, tests) and opens a `night-shift/fix-<key>` pull request labelled `night-shift-fix`. It refuses owners outside `allowedOwners` and never pushes the base branch.

```sh
cp config/fixer.example.yaml config/fixer.yaml
npm run fixer -- --once --dry-run          # reads SonarCloud, changes nothing
FIXER_GITHUB_TOKEN=... npm run fixer       # live, one tick every tickMinutes
```

State and logs: `$FIXER_DATA_DIR` (default `data/fixer`). Details: [docs/NOTES.md](docs/NOTES.md).

## Deploy

Night Shift runs as one pod on the Rishihood k3s cluster. Manifests, the config map, secrets and the steps are in [deploy/README.md](deploy/README.md) (`deploy/deploy.sh`, `deploy/secrets.sh`, `deploy/logs.sh`).

## Code quality and build log

- SonarQube Cloud: <https://sonarcloud.io/project/overview?id=saiudayagiri_nst-night-shift>
- How it was built, session by session: [docs/BUILD_LOG.md](docs/BUILD_LOG.md). The task list is [docs/TIRION_TASKS.md](docs/TIRION_TASKS.md).

## AI tools used

- **Tirion** (main tool): wrote all the code. Its sessions are in [docs/BUILD_LOG.md](docs/BUILD_LOG.md).
- **Claude Code**: planned the tasks in [docs/TIRION_TASKS.md](docs/TIRION_TASKS.md), reviewed Tirion's output, and ran the deploys and checks.
- **Model used by the agents at runtime:** any OpenAI-compatible server (`MODEL_BASE_URL` / `MODEL_NAME`). With none configured, the model steps are skipped and code fallbacks are used.

## License

[Apache-2.0](LICENSE)

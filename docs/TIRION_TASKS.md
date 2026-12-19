# Tasks for Tirion

Paste one task at a time into `tirion`, run from the repo root. Keep Vortex on. After each task:
- the tests pass (`npm test`)
- Vortex shows no new issues
- commit
- add a line to `docs/BUILD_LOG.md` (date, session id, task, Vortex result)

Read `docs/PLAN.md` first. Each task assumes that context.

---

## 1. Skeleton

> Read docs/PLAN.md. Create a TypeScript (strict, ESM, Node 22) project for Night Shift. Use vitest with coverage, ESLint, and an npm `test` script. Add the Omega libraries `@future-agi/omega-core` and `@future-agi/omega-sdk` (check the real import path in node_modules; do not use `@omega/*`). Add `src/config.ts`, which loads a YAML or JSON config listing clusters (name, kubeconfig path), URLs, repo, and thresholds, validated with zod. Add `src/log.ts`, which writes JSON lines to `$DATA_DIR/runlog/YYYY-MM-DD.jsonl`. Add a GitHub Actions workflow that runs lint, tests and SonarQube Cloud analysis (`sonar-project.properties`, coverage from lcov), plus gitleaks. Add an Apache-2.0 LICENSE and a README stub that lists other AI tools used: Claude Code (planning and review).

## 2. Checkpoint spike (do this before anything else is built on it)

> Build `src/workflow/runner.ts`: a two-step Omega workflow run with `AgentWorkflowRunner`. Its `onEvent` saver writes each `workflow.checkpointed` event to `$DATA_DIR/checkpoints/<runId>.json` atomically (write to tmp, then rename). On start, if a checkpoint exists for the current run, call `runner.resume`. Use a fake model. Add a test that spawns the runner as a child process, sends SIGKILL during step 2, starts it again, and asserts that step 1 did not run again and that the run finished. If Omega's resume does not work this way, try `SqliteDurableRunStore` and write down in docs/NOTES.md what works.

## 3. Cluster Scout

> Add `src/tools/k8s.ts` with a `ClusterReader` interface (listNodes, listPods, listEvents, listPVCs, listIngressTLS) and an implementation using `@kubernetes/client-node` with a kubeconfig path. It is read-only, and the code must not call any write verb. Add `src/checks/cluster.ts`, which turns raw objects into `Finding { fingerprint, cluster, kind, severity, subject, detail, firstSeen }` for: node NotReady; pod CrashLoopBackOff or restarts > N in 1 h; Pending > 10 min with its reason; ImagePullBackOff; PVC usage > 80% when metrics are available; TLS cert expiring within 14 days. Write unit tests with fixture JSON for each rule.

## 4. Site Prober

> Add `src/checks/sites.ts`. For each URL: status, latency, TLS days left, and detection of a Cloudflare 1033 or 52x error page from body or headers. The fetch is injectable for tests, the timeout is 10 s, and there is one retry. Emit Findings. Add tests.

## 5. Clerk (idempotent GitHub writes)

> Add `src/tools/github.ts` (REST via fetch, token from env, behind an interface). Add `src/agents/clerk.ts`: for each verified Finding, find an open issue labelled `night-shift` whose body contains `<!-- fp:<fingerprint> -->`. Update it if found, otherwise create it. Close issues whose fingerprint has been absent for 3 ticks. Every write uses an idempotency key and is a no-op when repeated. Add tests with a fake GitHub that prove that running the same tick twice creates nothing new.

## 6. Repo Keeper and Data Checker

> Add `src/checks/repo.ts` for the tracker repo: open PRs with no review for more than 3 days, failing latest CI run on main, and open Dependabot alerts if the token can read them (otherwise skip and note it). Add `src/checks/tracker.ts`: GET-only checks that the leaderboard summary count equals the roster count and that the last refresh is under 2 h old. Hard rule: it must never send POST to the tracker; add a test that fails if any non-GET method is used. No student names in Findings.

## 7. Crew: Shift Lead, Verifier, triage

> Wire the Omega crew in `src/crew.ts` with agents Shift Lead, Verifier and Reporter. The model is `chatCompletionsModel` from env `MODEL_BASE_URL` / `MODEL_NAME`. Code gathers facts; the model only triages and groups the JSON Findings. The Verifier re-runs the check behind each candidate Finding once and drops it if it no longer reproduces. One tick = Shift Lead → checks in parallel → Verifier → Clerk, run through the crash-safe runner from task 2. Add `src/main.ts`: a loop every 30 min, with a file lock in `$DATA_DIR`.

## 8. Morning report

> Reporter: at the first tick after 07:00 Asia/Kolkata, write `reports/YYYY-MM-DD.md` covering the night (ticks run, what broke, what fixed itself, what needs a human with links to issues, and quiet stats such as uptime % per URL). Post it as a comment on a pinned "Morning report" issue. It must be readable in 30 seconds: needs-a-human first, then a short table. Add a snapshot test.

## 9. Deploy

> Add a Dockerfile (node:22-slim, non-root) and `deploy/` manifests: namespace `night-shift`, a ServiceAccount bound to the built-in `view` ClusterRole only, a 1 Gi PVC at /data, a Secret for the GitHub token and the Pune kubeconfig, and a 1-replica Deployment. Add `deploy/README.md` with the steps for the pull-the-plug demo (`kubectl delete pod` mid-tick, then show the resume line in the log and the unchanged issue count).

---

## 10a. Tracker diagnostics (added 19 Dec, from real incidents)

What actually goes wrong with the tracker (nst-sdc/Open-Source-Tracker-NST, namespace `opensource-tracker` on the Pune cluster):
- The Cloudflare tunnel drops: every nstsdc.org site returns 530 / error 1033.
- The refresh cycle stops. Two triggers exist: the in-cluster CronJob `opensource-tracker-refresh` (curlimages/curl, every 15 min, POSTs http://opensource-tracker/api/refresh/incremental) and the GitHub Actions workflow "Incremental Cache Refresh" (same POST over the public URL). On 17–18 Dec the workflow failed 3× with `curl: (22) ... error: 530` (tunnel down) and the caches went 50 h stale. GitHub also runs the "*/15" schedule only every 3–6 h.
- The tracker's GitHub token hits rate limits. The app logs "GitHub API rate limit exceeded", "Secondary rate limit ...", "GraphQL rate limit exhausted ...".
- Store writes fail: logs "other side closed", SummaryCacheWriteError, StoreUnavailableError; pods exit 137 (OOMKilled, 768Mi limit) during heavy rebuilds.
- Nodes n8–n11 cannot pull from Docker Hub, so pods scheduled there sit in ImagePullBackOff.

> Read docs/PLAN.md, docs/TIRION_TASKS.md (incl. this section) and docs/NOTES.md. Do Task 10a only.
> 1. Cluster Scout additions (still read-only; the `view` role allows these GETs): CronJobs (batch/v1): `refresh-cycle-stopped` when a configured CronJob is suspended, or its status.lastSuccessfulTime is older than `cronStaleMinutes` (default 60), with the reason from its newest Job's pod (ImagePullBackOff, Error + exit code, Pending reason). Deployments: `deployment-degraded` when available < desired. Pods: `oom-killed` when a container's lastState.terminated.reason is OOMKilled or exit code 137 within the last 6 h.
> 2. Log signals: read the last 30 min (tailLines ≤ 2000) of logs from pods matching configured selectors (default: namespace opensource-tracker, app=opensource-tracker) with readNamespacedPodLog (GET). Count lines matching named patterns, configurable in config with defaults for the messages above: `github-rate-limited`, `store-write-failing`. Findings carry only the pattern name, count and first/last time — NEVER raw log lines (they contain student logins). Update the read-only guard test to allow exactly this one extra GET.
> 3. Refresh workflow diagnosis (read-only GitHub client, new GET routes for jobs of a run and a job's log): for the configured workflow name, `refresh-trigger-failing` when the latest run failed, with the cause classified from the failed job log: curl 530 / 1033 → tunnel down; 401/403 → CRON_SECRET or auth; other 5xx → app error; else unknown. Only the classification and HTTP code go in the Finding, never the log text (it may hold URLs). Also `refresh-schedule-gap` (info severity) when the last successful scheduled run is older than 2 h, noting that GitHub delays scheduled workflows and the in-cluster CronJob is the reliable trigger.
> Keep lint, typecheck and npm test green (fixtures for every new rule). Do not commit. Summarize.

## 10b. Why and what to do: root cause + runbooks

> Read the docs. Do Task 10b only.
> 1. `src/agents/diagnostician.ts`, plain code rules (no model): link findings of one tick into cause chains, with this order of blame: cluster-unreachable > tunnel-down > node NotReady > deployment-degraded / crash-loop / oom-killed / image-pull > github-rate-limited / store-write-failing > refresh-trigger-failing / refresh-cycle-stopped > tracker-stale / site errors. Examples: tunnel-down + site 530s + refresh-trigger-failing(tunnel) + tracker-stale → one root (tunnel-down). refresh-cycle-stopped(ImagePullBackOff) + tracker-stale → root is the CronJob. Each finding gets `rootCause` (fingerprint of its root) and a one-line `why` in plain words. The model triage from Task 7 may add its guess, but the code chain wins.
> 2. Runbooks: `runbooks/<kind>.md` for every Finding kind: "What it means", "Check" (exact commands for our setup: `ssh nst-cluster`, `sudo kubectl -n opensource-tracker ...`, cloudflared status, `gh run list ...`, `curl .../api/refresh?period=all`), "Fix" (safe steps first; for a stale cache: rebuild from the admin panel, never POST /api/refresh?period=<dated period> because it takes the pod down). A test fails if any kind has no runbook.
> 3. The Clerk: issue body gets "Why" (the chain), "What to do" (the runbook's Check and Fix), and child issues say "Caused by #N" and link the root issue instead of repeating its steps. The morning report groups needs-a-human by root cause.
> 4. Services: besides config URLs, discover hosts from Ingress rules in each cluster (read-only) and probe them too, with a config `ignoreHosts` list. A host that appears or disappears is reported in the morning report, not as an issue.
> 5. `issuesRepo` can be `nst-sdc/Open-Source-Tracker-NST` (label `night-shift`); document in README the token needed (fine-grained, owner nst-sdc, that repo, Issues read/write; the org may need to approve it).
> Keep lint, typecheck and npm test green. Do not commit. Summarize.

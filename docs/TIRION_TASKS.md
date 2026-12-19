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

## 10c. Watch every deploy (added 19 Dec)

How the tracker deploys: a merge to main runs the workflow "Build, push and roll out" (build-and-push.yml). It builds the image, pushes it, pins the new tag in k8s/02-deployment.yaml and commits "chore(deploy): roll out <sha> [skip ci]". Rancher Fleet applies that to the Pune cluster (namespace opensource-tracker, Deployment opensource-tracker). Nobody checks that Fleet rolled it out or that the new version is healthy.

> Read the docs. Do Task 10c only.
> 1. Config `deployTargets`: list of { repo, workflow, manifestPath, cluster, namespace, deployment, containerName?, url? }. Default one entry for the tracker as above (url https://os.nstsdc.org).
> 2. Each tick, per target (read-only GitHub client; new GET routes only: the workflow's runs, a commit, file contents at a ref): find deploys since the last tick: successful runs of the workflow on main → the merged PR (number, title) and the image tag pinned at the newest roll-out commit. Remember the last seen deploy in $DATA_DIR state.
> 3. Follow each deploy for 45 min after the roll-out commit, using the cluster reader (read-only):
>    - `deploy-build-failing` (critical): the workflow's latest run on main failed (name the PR).
>    - `deploy-not-rolled-out` (critical): 15 min after the roll-out commit the Deployment's image tag is still the old one. Add Fleet's view if readable: GET the fleet.cattle.io Bundle / BundleDeployment for that namespace and include its ready state and message (the "invalid ownership metadata" case has happened before).
>    - `deploy-stuck` (critical): rollout not complete after 15 min (updatedReplicas < replicas or available < replicas, ProgressDeadlineExceeded, new pods in ImagePullBackOff, which happens when pods land on nodes n8-n11 that cannot reach Docker Hub).
>    - `deploy-regressed` (critical): within 45 min new pods crash-loop, get OOMKilled, or the target url / tracker health turns bad when it was fine before the deploy. The finding names the PR and links it, and the runbook says how to roll back (revert the PR, or pin the previous tag in k8s/02-deployment.yaml).
>    - A deploy that goes cleanly is not an issue: it is listed in the morning report under "Deploys" with PR, tag, time to roll out.
> 4. Diagnostician: a site/tracker failure that starts within 45 min of a deploy gets that deploy as its likely root cause.
> 5. Runbooks for each new kind. Fixtures and tests for every rule. Keep lint, typecheck and npm test green. Do not commit. Summarize.

## 10d. Rishihood: user runs and the dashboard connection (added 19 Dec)

cluster.airis.org.in is the Rishihood cluster dashboard (cluster-watch). Students run jobs, apps and workspaces in namespaces `s-<name>`. Its Cloudflare tunnel drops in ~30 s bursts when the control machine loses internet (seen as 1033/530); a 30-min tick misses those.

> Read the docs. Do Task 10d only.
> 1. Pulse prober: a light loop inside the same process, every `pulseSeconds` (default 30), GET on configured `pulseUrls` (default https://cluster.airis.org.in, https://cluster.nstsdc.org, https://os.nstsdc.org/api/health) with a 5 s timeout. It only appends {url, ts, ok, status, ms} to $DATA_DIR/pulse/YYYY-MM-DD.jsonl; no model, no GitHub. The tick reads the pulse since the last tick and makes `site-flapping` (warning) when a url had ≥ 2 separate outages or ≥ 2 min total down in the window, with count, total downtime and longest outage. Combine with cluster findings: cloudflared/coredns pods on the control node restarting at the same times → likely cause "control machine losing internet".
> 2. User runs on clusters with `userNamespacePrefix` (default `s-`): `user-run-stopped` when, since the last tick, a Job failed (backoffLimit reached / DeadlineExceeded), a pod was OOMKilled or Evicted or Preempted, a workspace/app Deployment went to 0 available, or a pod was killed because its node went NotReady. `user-run-waiting` when a pod has been Pending > 30 min (e.g. asks for 2 GPUs but every machine has one 24 GB card; or quota). Each has reason and a plain "what to do" for the student (more memory in the dashboard; ask for ≤ 1 card; use Run again; wait for node).
> 3. PRIVACY: namespaces carry student names. Findings about user runs must NEVER go to a GitHub issue or the posted morning-report comment by namespace. The public side gets only counts per cluster and reason ("3 user runs stopped on rishihood: OOMKilled 2, node down 1"). The per-namespace detail goes to $DATA_DIR/private/user-runs-YYYY-MM-DD.jsonl and to an optional `userRunWebhook` (env USER_RUN_WEBHOOK_URL; POST JSON; off by default) so the dashboard or an admin channel can tell the student. Test that no `s-` namespace ever reaches the Clerk or the posted report.
> 4. Runbooks for the new kinds. Tests for every rule. Keep lint, typecheck and npm test green. Do not commit. Summarize.

## 10e. Slow user requests (added 19 Dec)

The owner wants to know whenever a request a user makes takes more than a few seconds, and why.

> Read docs/NOTES.md (short) and this section. Do Task 10e only.
> 1. Journeys: config `journeys`: list of { name, url, cluster, everySeconds (default 60), warnMs (default 3000), critMs (default 10000) }. Defaults: tracker home https://os.nstsdc.org/, leaderboard API https://os.nstsdc.org/api/leaderboard, organizations https://os.nstsdc.org/organizations, contributors https://os.nstsdc.org/contributors (cluster pune, every 60 s); dashboards https://cluster.nstsdc.org (pune) and https://cluster.airis.org.in (rishihood) every 60 s. Only GET, no cookies, a `User-Agent: nst-night-shift` header, one request at a time per host (never parallel bursts: the tracker pod is fragile). Run them from the pulse loop (Task 10d), appending {journey, ts, status, ms, ttfbMs} to the pulse file.
> 2. Findings per journey from the samples since the last tick: `slow-request` warning when p95 > warnMs or ≥ 3 samples > warnMs; critical when p95 > critMs or any sample timed out at critMs. Detail: p50, p95, max, how many samples over the limit, time to first byte vs total (slow first byte = server work; slow total with fast first byte = big page/network).
> 3. Likely cause, plain code rules in the diagnostician: a deploy within 45 min (Task 10c) → blame the deploy; the serving pod's CPU or memory near its limit → read pod usage from the metrics API (metrics.k8s.io PodMetrics, GET list only; the `view` role can read it when metrics-server is installed; if it is not readable, skip with a note) and compare with the container limits; OOM kills or restarts in the same window; github-rate-limited or store-write-failing in the same window; otherwise "unknown, see p95 trend". Update the k8s read-only guard for the one new list call.
> 4. Morning report: a "Slow requests" table per journey (p50, p95, max, samples over limit) and the slowest hour of the night.
> 5. Runbook `slow-request` (check: the curl -w timing command, kubectl top pods, recent deploys; fix: roll back a bad deploy, raise limits, cache).
> Tests for every rule and the guard. Run only related tests while working; full suite, lint and typecheck once at the end. Do not commit. Summary ≤ 15 lines.

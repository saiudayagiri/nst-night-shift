# Notes (condensed)

Facts a task must know to avoid breaking things. Details and history: `docs/notes-archive.md`.

## Omega 1.5.0 (`@future-agi/omega-core`, not `@omega/core`)
- Runner: `AgentWorkflowRunner({ runtime, agents, onEvent })`; `.run(wf, {input})`, `.resume(wf, {input}, {checkpoint})`. Runtime: `OmegaRuntime` + `ProviderRegistry`. Workflow: `defineWorkflow`, `agentStep`, `toolStep(id, tool({...}))` with `ToolRegistry`.
- Omega saves nothing: we save each `workflow.checkpointed` event (`event.checkpoint`) in `onEvent`. Saver throwing fails the run.
- `src/workflow/runner.ts` `runCrashSafe`: `$DATA_DIR/checkpoints/<runId>.json` (tmp, flush, rename); resumes if the file exists. Run ids: letters, digits, `.-_` only.
- Resume: `after_superstep` runs the remaining steps; `failed` reruns the failed steps; `finished` returns saved output. The step in flight at a kill reruns from its start, so every step's outside writes must be idempotent. Parallel steps share one checkpoint and all rerun.
- A failed step returns `status:"failed"`, it does not throw. Runner uses `journal:false`, `modelRetry:false`, provider `retry:{maxRetries:1}`.
- Changed step config -> `WorkflowGraphChangedError`; `runCrashSafe` moves the checkpoint aside and starts fresh. Removed step -> plain `Error` (not caught; tick ends failed, `--once` exits 1). Adding the Reporter as a tick step would change the graph: it is deliberately not a step.
- With `edges`, add `inputStep("input")` and `outputStep("final")` yourself. `inputFrom:"nodes"` gives all finished outputs; tool output at `nodes.<id>.content`. Build runner identically (model id `night-shift`, agents, tools) on every start.

## Crew and tick
- Steps: `shift-lead` (code), four checks in one superstep (code), `verifier` (code, no model), `triage` (the only model call, skipped when nothing to triage or no model), `clerk` (code). Reporter runs after the tick in `main`.
- Triage prompt shows each candidate as `f1, f2...` (list order); the answer uses `id` (a fingerprint is also accepted) and code maps back. JSON mode: `chatCompletionsModel` has no option for plain `response_format: json_object` (only the agent-schema form), so `jsonModeFetch` in `src/crew.ts` adds it to Shift Lead requests (found by prompt text); temperature 0 is the agent's. Parse strips fences/prose and takes a bare list. A partial answer is applied for the ids it covers (`tick.finished.triage.status: partial`, log `triage.applied` has `covered`/`of`); none covered is rejected.
- `applyTriage` rejects the whole answer on bad JSON/shape, unknown/duplicate id, covering none, severity moved 2 steps, bad `related`. Only `severity`, `likelyCause` (<=200 chars, one line), `related` are used. Only root findings (Diagnostician) are sent, max 12, details cut at 160 chars; one call per tick; `MODEL_TIMEOUT_SECONDS` default 300.
- Tick id `tick-<time to second>`; `ticks/current.json` before step 1 (continue if younger than one interval, else `tick.abandoned`); `ticks/last.json` after. Id and `now` are in the workflow input and must be identical on rerun.
- Lock `$DATA_DIR/night-shift.lock` (`wx`, touched every 5 s, stale after 20 s; dead same-host pid taken at once; wait 25 s then exit 1). SIGTERM releases.

## Diagnosis and runbooks (Task 10b)
- `src/agents/diagnostician.ts` (code) runs after triage in `settleTriage` and sets `rootCause` (fingerprint; own when root) and `why` on every finding. Code chain wins over model `related`. Clerk state `issues[fp].root` feeds the report grouping.
- Runbooks: `src/runbooks/<kind>.md` (copied to dist by `npm run build`); a test fails if a kind in the Clerk's TITLES has none. Issues show Check and Fix; a child issue says "Caused by #N" instead.
- Later task: discover hosts from cluster Ingress rules and probe them (`ignoreHosts`; appear/disappear in the morning report). Not done.

## Pulse and user runs (Task 10d)
- Pulse (`src/pulse.ts`, started by `main` unless `--once`): GET every `pulseSeconds` on `pulseUrls`, 5 s, appends `pulse/<utc day>.jsonl`. The site-prober step reads the last tick interval and files `site-flapping` (>=2 outages or >=2 min down); the Verifier's second look reads the same samples. With cloudflared/coredns restarting in the same tick the Diagnostician says "control machine losing internet". Pulse files are not pruned yet.
- User runs (`src/checks/user-runs.ts`): per cluster `userNamespacePrefix` (default `s-`, `null` = off). `scoutCluster` strips those namespaces from every other rule and makes `user-run-stopped` (warning) / `user-run-waiting` (info) Findings with counts only, subject `user-runs/<cluster>`. Window = `tickMinutes`.
- Personal workloads (Task 17): per cluster `userNamespaces` (exact names, default `[]`, Pune: `apps`) and any pod/deployment/job with label `nst.io/owner` or `owner` (the reader keeps only that the label exists). `splitPersonal` keeps them out of the generic rules; `personalRuns` (cluster.ts) runs the pod, OOM and Deployment rules on them and turns image-pull, pod-crashloop, oom-killed, pod-pending, deployment-degraded, pod-restarts into private `UserRun`s (with `detail`) and counts under `user-run-stopped`/`user-run-waiting`, subject `user-runs/<cluster>`. Findings about namespace `night-shift` are dropped for 10 min after `buildCrew` (Ollama starting).
- PRIVACY: the namespaced `UserRun`s go only to `private/user-runs-<day>.jsonl` and the optional `USER_RUN_WEBHOOK_URL` (POST `{runs}`; failure is logged as a code). Guard: `test/user-runs-privacy.test.ts` scans issues, comments, report, model prompts and Clerk state for any `s-` name.

## Slow requests (Task 10e)
- Journeys (`src/journeys.ts`, config `journeys`, default six: tracker home, leaderboard API, organizations, contributors, two dashboards; `[]` = off) run inside the pulse loop (`startPulse`), every `everySeconds`; GET only, `User-Agent: nst-night-shift`, one request at a time per host (`HostGate`, shared with the pulse URLs). Samples `{journey, ts, status, ms, ttfbMs, timedOut?}` go to the same `pulse/<day>.jsonl`; `readPulse` skips them (no `url`), `readJourneys` reads them. A request is cut at `critMs`.
- The site-prober step (and the Verifier's second look at scope `sites`) files `slow-request` (subject `journey/<name>`): p95 > `warnMs` or >=3 samples over -> warning; p95 > `critMs` or any timeout -> critical. Nearest-rank p95, so with 30 samples one slow one is not enough.
- Diagnostician (`diagnoseSlow`, order): deploy within 45 min -> serving pod >= 85% of a CPU/memory limit -> same-cluster findings (OOM, pod-restarts, node, rate limit, store write) -> "Cause unknown, see the p95 trend". The Clerk step calls `checks.slowContext`, which only when a slow-request exists reads `listPodMetrics` (metrics.k8s.io, `view` role) and the pods of the deploy target on the journey's host (`src/checks/pod-pressure.ts`). Not readable -> note in the `why` and `slow.usage_unavailable` in the log.
- Report: "Slow requests" table (p50, p95, max, samples over) and the slowest hour; no section without samples.

## Night Shift v2: noise rules (Task 11)
- Clerk (`src/agents/clerk.ts`): info findings never become issues (report "Notes", from the last tick's log line). A warning is filed after 2 ticks in a row (`state.pending`); critical findings, `site-down`/`tunnel-down`/`tracker-down`/`no-backend`/`cluster-unreachable` and `deploy-*` at once (`isImmediate`). Close after 3 absent ticks as before.
- Severity: the issue marker's `severity` is the one last *announced*; the text and label show the current one. A comment (and the marker change) happens only when the new severity held 2 ticks (`state.hold`). Detail-signature comments are unchanged. `openAfterPresentTicks`/`commentAfterSeverityTicks` are deps (crew option `clerkRules`; tests use 1).
- Label `night-shift:ack` (from the list-issues route): no update or comment unless severity is worse than announced; the state's `ack` flag puts it under "Acknowledged" in the report.
- Slow requests: one finding per host, subject `host/<host>`, detail = summary line + table lines (`journey | p50 | p95 | max | over limit`). Journeys default `everySeconds` 300 on os.nstsdc.org, 60 elsewhere; pulse only `/api/health` there.
- Migration (`state.migrated`): first tick closes open issues that are info or titled `Slow request: journey/…` with the comment "Superseded by grouped/quieter rules (Night Shift v2)"; keys `migrate-v2/*`; continues next tick if the write budget stops it.
- Known: 3 tests in `test/crew.test.ts` ("the Reporter, run by the crew") fail at HEAD too: they depend on the real clock.

## Fixer crew (Task 20a, `src/fixer/`)
- Second Omega crew: `node src/fixer/main.ts [--config config/fixer.yaml] [--once] [--dry-run]` (`npm run fixer`; example `config/fixer.example.yaml`). Runs on the owner's Mac where `tirion` is installed and logged in. Data in `$FIXER_DATA_DIR` (default `data/fixer`): `state.json`, `runlog/`, `checkpoints/`, `ticks/`, `fixer.lock`, `repos/<owner>__<name>`, `worktrees/`, `prompts/`, `bin/askpass.sh`.
- Workflow `fixer-tick`, four code steps in a row (`runCrashSafe`, run id = tick id): `sonar-scout` -> `tirion-worker` -> `change-checker` -> `publisher`. Each step goes by `state.json` (per issue key: status `picked|fixed|rejected|pr-open|merged|closed-needs-human`, branch, pr, attempts, sessions[], cost, reasons[], `pick`, `checked`), so a rerun does the same: worker re-runs Tirion only for `picked` issues from a clean worktree (`worktree add -B`), checker only for unchecked `fixed`, publisher commits once (skips when HEAD is ahead of base), pushes the same commit and reuses an open PR for the head branch. Issues left `picked`/`fixed` by an earlier tick are finished first (max 3 attempts). `maxPerNight` counts everything picked on the UTC day.
- HARD RULES (tests): owner must be in `allowedOwners` (default `["saiudayagiri"]`; checked at config load and again in each step); only branches `night-shift/fix-<last 12 safe chars of key>` are pushed (`assertFixBranch`), never `baseBranch`; the GitHub writer (`src/fixer/github.ts`) has 8 routes and a test fails if it gains one (transport gained `PUT` for merge).
- Token: only `FIXER_GITHUB_TOKEN`; git gets it through `GIT_ASKPASS` (script reads the env var), never argv or URL; tirion, lint and test run without it in their env; anything from a program is `redact`ed before log/state.
- Dry run (flag, `DRY_RUN=1`, or no token): reads Sonar, logs `fixer.would_*`; no state file, clone, Tirion run, push or PR. Tirion result JSON: `session_id`, `outcome.status`, cost (the field name is guessed: `cost`, `cost_usd`, `usage.cost_usd`, else the stderr line); not yet run against the real CLI.
- Part 2 (not done): gate watcher on the PR checks (`listCheckRuns`), retry (`attempt` in the PR marker), merge (`autoMerge`), morning report of fixes.

## State (`$DATA_DIR`)
- `history/{sites,tracker,restarts}/<day>.jsonl` (7 d), `clerk/`, `reporter/`, `reports/`, `checkpoints/`, `ticks/`, `pulse/`, `private/`.

## Clerk idempotency
- GitHub is the record: open `night-shift` issues listed first; body ends with `<!-- night-shift:state {...} -->` and `<!-- fp:<fingerprint> -->`. Create skipped if an open issue has the fp line; rewrite skipped if hash equals; duplicate fp -> newer closed.
- Comment owed when body note `after: <count>` and comment count not above it (at most once). Comment only on severity change or `detailSignature` change (digit-words ignored). Close = one PATCH, no comment.
- Write keys `<tick id>/<create|update|comment|close>/<fp or number>` kept 48 h. Max 20 writes per tick, count saved before each write. Absent 3 ticks -> close. Open issues only.
- Scopes in `uncheckedScopes`, or with `cluster-unreachable`/`cluster-read-failed` findings, are left alone. Pass every verified finding.

## Reporter
- Report issue: oldest open issue with `<!-- night-shift:morning-report -->`; comment ends with `<!-- night-shift:report YYYY-MM-DD -->`; checked via `listComments` before posting. File `reports/<date>.md` written once and reposted as is. `pending` saved before `ticks/last.json`; GitHub down -> retried each tick/start. Max 3 writes per report.
- Model summary via one-step workflow, no checkpoint; `checkSummary` rejects >500 chars, markdown, `@`, links, numbers not in prompt; fallback is code-written. Model never sees detail or names.
- `--report-now [--dry-run]`: no lock, no tick, never posts or writes a file; prints the whole report to stdout (preview).
- Layout (Task 15), in order: title + status row (one `Name ✅/⚠️/❌ note` per system), Headline (model or plain), "Do these first" (<=3 open ROOT issues by severity, then longest open, then most symptoms; each with the runbook's meaning, the Diagnostician's `why` and the first command of its Check; "Also open" lists the rest), "The night at a glance" (Mermaid gantt in the schedule's zone, <=15 rows, rest counted), "Systems" (one table each; only rows with data), "Compared with last night", then `<details>`: Fixed itself, Slow request table, Acknowledged and notes, How the night ran.
- Systems (`systemsOf` in `reporter.ts`): Tracker (tracker host, scope `tracker`), one per cluster (its scope, plus dashboards: host `cluster.*` or journey name with `dashboard`), any other site on its own (named by its `label`), Student runs, Tracker repo & deploys. Status in code: ❌ = a critical root issue open or a site under 90% up; ⚠️ = other open problems or slow journey hours (p95 over `warnMs`); ✅ otherwise.
- Labels: optional `label` on journeys and on `urls` entries (`config.siteLabels`); else the host, or the journey name written readably. Findings are named `Kind: label`. The run log's `tick.finished` findings carry `why` and `prs` for this; an issue only in the Clerk's state is named from its title.
- `reports/YYYY-MM-DD.json` (written before the `.md`, once) keeps the open problems and system statuses; the next report compares with the latest earlier one (new / fixed / worse / still open). Unreadable file = no comparison.
- "Refresh runs" = cache rebuilds seen in the ticks' cache times; "rate-limit hits" = ticks that saw `github-rate-limited`; both only shown with data.

## Read-only guards and allowed calls
- k8s (`src/tools/k8s.ts`, guarded by `test/tools/k8s.test.ts`): twelve client calls (the new one: PodMetrics list, `metrics.k8s.io`), all `list…` except one `core.readNamespacedPodLog` (no `follow`/`previous`, `sinceSeconds` 1800, `tailLines` <=2000, <=20 containers per selector). No word starting create/patch/replace/delete/exec/connect/attach/portforward/evict (even `Map.delete`, comments), no Secret reads. No log text leaves k8s.ts (counts only).
- GitHub reader (`github-read.ts`, `test/tools/github-read.test.ts`): six GET routes: pulls, pulls/{n}/reviews, actions/runs, dependabot/alerts, run jobs, and `/repos/{owner}/{repo}/actions/jobs/{number}/logs` (only `/logs` path allowed). `getOnly` rejects non-GET. Tokens: `GITHUB_READ_TOKEN` else `GITHUB_TOKEN`.

## Privacy and hard limits
- Hard limit 2: issues/comments only, no links to tracker repo. Exception: when `issuesRepo` is the deploy target's own repo (production plan), a deploy's PR is a plain `#189` that GitHub links; if issues go to another repo it stays in code (`owner/repo#189`) so it is never an autolink.
- Hard limit 4: no personal data. Reports use titles, hosts, counts, times, never `detail`/`likelyCause`. Errors give codes, never raw messages. Reader projections drop env, annotations, most labels.

## Config keys
- `clusters`, `tracker: {url, periods}` (`trackerStaleHours`, `trackerCountDropPercent`; old `trackerRefreshMaxAgeHours` rejected), `prUnreviewedDays`, `siteTimeoutSeconds`, `cronStaleMinutes`, `quietHours`/`timeZone`.
- `diagnostics: {cronJobs, logs: {selectors, patterns}, refreshWorkflow}`: all optional; `[]`/`{}`/`null` switch a read off; `patterns` replace defaults (case-insensitive text, >=3 chars; name becomes finding kind); `labelSelector` equality only. `cluster` on an entry limits it to that cluster. Unknown cluster name is a config error. `config/example.yaml` is the reference.

## Known limits
- Nothing has been run against real GitHub, a real cluster or a real model: watch `triage.*`, `reporter.summary_rejected`.

Details: docs/notes-archive.md

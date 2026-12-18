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

# Build log

One line per Tirion session. All code in this repo is written by Tirion; Claude Code hands it the tasks from TIRION_TASKS.md and reviews the result.

| Date (IST) | Task | Tirion session | Model | Result | Cost |
|---|---|---|---|---|---|
| 2026-12-18 | 1. Skeleton (config, run log, CI, Sonar, gitleaks) | sess_95d97fada0b3528d | claude-fable-5-2 | lint clean, 35/35 tests, 100% line coverage. Vortex not yet connected | $2.66 + $1.23 |
| 2026-12-18 | 2. Crash-safe runner + SIGKILL test | sess_b11e32ea64f26775 | claude-fable-5-2 | 63/63 tests; SIGKILL during step 2 → resume, step 1 not re-run. Findings in docs/NOTES.md. Vortex not yet connected | $4.55 |
| 2026-12-18 | 3. Cluster Scout (read-only k8s reader + rules, tunnel-down, cluster-unreachable) | sess_0345b618474edb7b | claude-fable-5-2 | 121/121 tests, 99.8% lines; @kubernetes/client-node 2.0.3; GET-only asserted. Vortex not yet connected | $6.59 + $1.99 |
| 2026-12-18 | 4. Site Prober (status, latency, TLS, Cloudflare 1033/530, Traefik no-backend) | sess_4bf97e3daea2b969 | claude-fable-5-2 | 197/197 tests; live probe 18 Dec: os 200, cluster site-down, memory no-backend (real page) correctly classified. Vortex not yet connected | $4.62 |
| 2026-12-18 | 5. Clerk (idempotent GitHub issues, crash-after-create test, 6-route allowlist) | sess_b1c4278fec7bbe77 | claude-fable-5-2 | 316/316 tests, 99.1% lines. Vortex not yet connected | $7.44 |
| 2026-12-18 | 6. Repo Keeper + Data Checker (GET-only tracker, read-only GitHub client) | sess_f9a434a2bd90b67c | claude-fable-5-2 | 486/486 tests. Live run: all/month caches 49 h stale; "Incremental Cache Refresh" failing on main; 10 unreviewed PRs. Vortex not yet connected | $8.25 |
| 2026-12-18 | 7. Crew + main loop (Shift Lead, Verifier, triage, history, lock, PR digest) | sess_bd8cb73276b7470e | claude-fable-5-2 | 678/678 tests, 98.1% lines; SIGKILL during Verifier → resume, one issue per problem. Live dry-run tick: 9 steps, 8 findings, nothing written. Vortex not yet connected | $15.76 |
| 2026-12-18 | 8. Morning report (code-computed facts, model-written summary with number check, idempotent daily comment, --report-now) | sess_b77acb7358f2c6f0 | claude-fable-5-2 | 773/773 tests ×3; test timeout raised to 20 s for slow machines. Vortex not yet connected | $11.99 + $1.21 |
| 2026-12-19 | 10a. Tracker diagnostics (CronJob cycle, degraded deploys, OOM, log signals as counts only, refresh workflow cause) | sess_20b2451005f0aeb4 | claude-fable-5-2 | 901/901 tests; real 18 Dec failed run classified tunnel-down (530). Vortex not yet connected | $13.67 |
| 2026-12-19 | NOTES.md condensed to 6 KB (archive kept) | sess_e43bb4c19485a1cf | claude-sonnet-5-5 (low) | docs only | $0.19 |
| 2026-12-19 | 10b. Root-cause chains, 29 runbooks, Why / What to do / Caused by #N; blame scoped per cluster | sess_5db42ed6228eee94 | claude-sonnet-5-5 (medium) | 913/913 tests. Vortex not yet connected | $0.75 + $0.32 |
| 2026-12-19 | 10c. Deploy watch (build, Fleet roll-out, stuck, regressed; blame failures on the deploy; report section) | sess_9ed1f198da684786 | claude-sonnet-5-5 (medium) | 933/933 tests; Fleet fields not yet checked on a real cluster. Vortex not yet connected | $2.47 + $0.61 |
| 2026-12-19 | 10d. Pulse every 30 s (site-flapping), students' runs stopped/waiting with private detail + optional webhook | sess_c8221f3f558c94c5 | claude-sonnet-5-5 (medium) | 960/960 tests; privacy test: no s- namespace in issues, comments, report, Clerk state or model prompts. Vortex not yet connected | $1.44 |
| 2026-12-19 | 10e. Slow user requests (journeys every 60 s, p50/p95/max, TTFB, cause: deploy / pod at limit / OOM / rate limit) | sess_7257c8492b4902b5 | claude-sonnet-5-5 (medium) | 991/991 tests. SonarQube Cloud project created; Vortex needs a paid Sonar plan | $1.68 |
| 2026-12-19 | SonarQube fixes: 9 bugs, 1 vulnerability, 7 regex smells from the first Cloud analysis | sess_211ab6aa2b355e66 | claude-sonnet-5-5 (medium) | 995/995 tests; issues fed from SonarQube Cloud API (Vortex needs a paid Sonar plan) | $0.24 |
| 2026-12-19 | SonarQube fixes, round 2: config path confined to allowed roots (S8707), S7737, last regex | sess_211ab6aa2b355e66 | claude-sonnet-5-5 (medium) | 998/998 tests | $0.21 |
| 2026-12-19 | 9. Deploy to Rishihood (node:22-slim + pinned-commit fetch, view-only RBAC, local-path PVC on node3, deploy/secrets/logs/pull-the-plug scripts) | sess_347342f28ac1d2e5 | claude-sonnet-5-5 (medium) | 1010/1010 tests | $0.47 |
| 2026-12-19 | 9b. Fixes from the first live run: read-only nodes role (view lacks nodes, HTTP 403), per-cluster access text in runbooks | sess_347342f28ac1d2e5 | claude-sonnet-5-5 (medium) | 1012/1012 tests | $0.33 |

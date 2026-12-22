# Run logs

Real logs from Night Shift's runs. Each line is one event written by the crew's run log (`src/log.ts`), unchanged except
that the names of three people's personal workloads were replaced with `(personal workload)` before the file was
committed.

## 2026-12-21 → 2026-12-22: second unattended night on Pune (the cleaner one)

File: [`2026-12-21-pune-unattended.jsonl`](2026-12-21-pune-unattended.jsonl) (1,631 events)

| | |
|---|---|
| Code | commit `6301496` (grouping of one-cause issues, privacy guard, scope-owned issues), deployed 2026-12-21 12:08 UTC |
| First tick | 2026-12-21 12:30 UTC (18:00 IST) |
| Last event in this file | 2026-12-22 02:32 UTC (08:02 IST); the pod kept running after the export |
| Unattended | **14 h+**, nobody touched the pod or its config |
| Ticks | **29 of 29 succeeded**, none resumed (no crash); median 96 s, longest 218 s |
| Issues | **0 new issues opened** by this copy all night. 124 updates, 30 closed, 30 reopened (see below) |
| Triage model | applied on 28 ticks, unavailable on 1; 50 model guesses about causes were dropped because no check backed them (the guard added in `d367034`) |
| Morning report | posted 2026-12-22 01:32 UTC (07:02 IST) on issue #20 |

Root causes it kept open all night: Longhorn volumes failing on 5 Pune nodes (one issue, #191), overleaf crash loop, students'
runs stopped/waiting (counts only), Team Memory with no backend, tracker PRs waiting for review, new bugs on the tracker's
SonarQube project, and the tracker's refresh schedule falling behind.

**What went wrong:** the old copy on Rishihood was still running with the old token. From Rishihood, Cloudflare resets
connections to our sites, so it filed false "tracker down" and "slow request" issues (#192–#227) and closed this copy's
real issues. This copy reopened its 30 real issues (the same numbers, no duplicates) and closed the 30 false ones once its
own checks showed the sites were fine. Deleting the old token ends this; it does not need a code change.

## 2026-12-20 → 2026-12-21: unattended run on the Pune cluster

File: [`2026-12-20-pune-unattended.jsonl`](2026-12-20-pune-unattended.jsonl) (2,217 events)

| | |
|---|---|
| Where | Pune k3s cluster, pod `night-shift` on node `nst-n7`, with Ollama `qwen2.5:3b` on CPU next to it |
| Code | commit `fd4e642` … `13b1f0d` line (morning report v2, Pune target, personal workloads counts-only) |
| First event | 2026-12-20 12:43:48 UTC (18:13 IST), the pod starting |
| Last event | 2026-12-21 09:31:43 UTC (15:01 IST) |
| Unattended | **20 h 48 min**: nobody deployed, restarted or changed the pod or its config in this window |
| Ticks | **42 of 42 succeeded** (every 30 min, 13:00 → 09:30 UTC), none resumed (no crash) |
| Tick time | median 91 s, shortest 36 s, longest 293 s (the 07:00 IST tick, which also wrote the morning report) |
| Triage model | applied on 39 ticks, unavailable on 3 (the CPU model timed out; the issues were still filed, without its note) |
| GitHub | 80 issues opened, 214 updated, 60 closed, 12 comments; 1 write failed with HTTP 502 from GitHub (00:31 UTC) and was retried on the next tick; once (07:32 UTC) the Clerk hit its own write budget of 20 per tick and deferred 4 writes to the next tick |
| Morning report | posted 2026-12-21 01:31 UTC (07:01 IST) on issue #20 |

### What it found (root causes, counted once per tick they were seen)

| Kind | Ticks | What it was |
|---|---|---|
| `volume-mount-failed` | 112 (several nodes) | Longhorn volumes cannot attach on nst-n7 … nst-n11; Prometheus, Loki, alertmanager, n8n's Postgres and others stuck |
| `pod-crashloop` | 42 | overleaf crash-looping all night |
| `node-long-down` | 39 | node nst-n2 NotReady since 2026-10-12 |
| `no-backend` | 42 | memory.airis.org.in (Team Memory scaled to 0 on purpose) |
| `user-run-stopped` / `user-run-waiting` | 42 / 42 | students' runs; public issues carry counts only |
| `pr-review-digest` | 42 | tracker PRs waiting for review |
| `refresh-schedule-gap`, `refresh-cycle-stopped` | 25, 3 | the tracker's cache refresh falling behind |
| `github-rate-limited` | 2 | the tracker hitting GitHub's API limit |
| `oom-killed`, `pod-restarts`, `pod-pending`, `site-flapping`, `slow-request`, `deployment-degraded` | 6, 10, 2, 2, 4, 1 | |

### What went wrong (honestly)

- **80 issues in one night is too many.** An older copy of Night Shift was still running on the Rishihood cluster
  (its control node dropped off our network, so we could not stop it) with the same GitHub token. It closed issues for
  problems it could not see, and this copy opened them again under new numbers. Fixed in commit `85bcc3f`: each copy
  now only touches issues for the clusters it checks itself, and reopens the same issue instead of opening a new one.
  Pune was given its own new token; deleting the old one stops the Rishihood copy from writing at all.
- **A personal namespace name reached a public issue and the morning report.** The `proj-*` namespaces were not on the
  personal list. We removed the names from GitHub by hand, and commit `85bcc3f` added `scrubPublic`, a filter every
  public text passes through before it is sent, with `proj-*` personal by default.
- **The CPU model is slow**: 3 ticks got no triage note.

## Pull-the-plug test on Pune

File: [`pull-the-plug-2026-12-21.log`](pull-the-plug-2026-12-21.log), 2026-12-21 11:29–11:32 UTC, commit `83da776`.

- The script waited for the 11:30 UTC tick to start, then deleted the pod in the middle of it.
- The new pod logged `resumed from checkpoint workflow_checkpoint_cd8661c1-… at step verifier` and the tick finished
  with `status: succeeded, resumed: true`.
- Open issues went from 16 to 17, and no fingerprint appears twice among the open issues. The one extra is not a
  duplicate: in that tick the Clerk **reopened** #182 and #183, which the old Rishihood copy had closed while the
  problems were still there (the behaviour added in `85bcc3f`), and one other issue had closed meanwhile.

## 22 Dec: the outage (Night Shift was down for 8 hours)

- **What happened:** node `nst-n7` on Pune reached disk pressure (828 of 980 GB used). At 05:30 UTC the kubelet evicted Night Shift and its Ollama pod, and refused new pods on that node. Their volumes were pinned to the node, so nothing could restart elsewhere.
- **How long:** 05:30 to about 13:30 UTC. No tick ran, no issue was filed, and nothing told anyone. A person noticed during a deploy.
- **What we did:** moved Night Shift to `nst-n4` and Ollama to `nst-n2` with new volumes. The old volumes are kept on `nst-n7`; nothing was deleted there. History before the move is in the two log files above.
- **What changed in the code (commit `1ec88f8`):**
  - a `node-pressure` check: it filed [#252](https://github.com/saiudayagiri/nst-night-shift/issues/252) for `nst-n7` on its first tick
  - a heartbeat issue ([#255](https://github.com/saiudayagiri/nst-night-shift/issues/255)), rewritten at the end of every tick
  - a watchdog workflow that opens "Night Shift is silent" when the heartbeat is older than 75 minutes
- **Also fixed that day (commit `27bff53`):** the slow-request issue for the tracker was closed as "Now tracked in" an unrelated crash loop. A workload now explains a site only when it runs in that site's namespace.


# Chaos test (Task 12)

Runs on the real Rishihood cluster. Everything is tiny, pinned to node3, labelled `night-shift-chaos=true`, and lives in
`night-shift-chaos` or `s-chaos-test` (a fake student). Nothing else is touched except the `night-shift-config` ConfigMap
(merged with `config-overlay.yaml` during the test, restored from `deploy/config.yaml` by `down`).

```
./deploy/chaos/chaos.sh up      # apply, merge config, restart night-shift
./deploy/chaos/chaos.sh check   # PASS/FAIL table; exit 1 on any FAIL
./deploy/chaos/chaos.sh down    # delete both namespaces, restore config, restart (safe to repeat)
```

## What triggers what

| Object | Finding |
| --- | --- |
| Deployment `crashloop` (`exit 1`) | `pod-crashloop` |
| Deployment `oom` (32Mi limit, 64Mi written to a memory emptyDir) | `oom-killed` |
| Deployment `imagepull` (image does not exist) | `image-pull` |
| Pod `pending` (64 CPU) | `pod-pending` |
| Deployment `degraded` (readiness always fails) | `deployment-degraded` |
| CronJob `cron` (suspended; watched through the overlay) | `refresh-cycle-stopped` |
| `chaos-web` `/503` ("no available server") | `no-backend` |
| `chaos-web` `/530` ("error code: 1033") | `tunnel-down` |
| journeys `chaos-slow` (4 s) and `chaos-crit` (12 s, cut at 10 s) | `slow-request` (subject `host/chaos-web…`) |
| `chaos-web` `/flap` (200 in even UTC minutes, 503 in odd ones) | `site-flapping` |
| `s-chaos-test` Job `exit 1` | `user-run-stopped` (counts only) |
| `s-chaos-test` Pod (64 CPU) | `user-run-waiting` (info: a note in the report, never an issue) |

## How long to wait

Ticks run every 5 minutes (overlay). A warning becomes an issue after 2 ticks in a row, so wait **10 minutes** or more
after `up`. Criticals and `no-backend`/`tunnel-down` are filed at once. `slow-request` and `site-flapping` need samples
(journeys every 30 s; flapping needs 2 outages or 2 minutes down in a tick interval), and `refresh-cycle-stopped` waits for
`cronStaleMinutes` (60), so `check` once at about 15 minutes and again later. `check` looks at every `tick.finished` line
since `up` (stored in the ConfigMap annotation `chaos-up-at`).

`check` also does the privacy test: it FAILs when `s-chaos-test` appears in any issue or comment of the issues repo
(`gh`, else `GITHUB_TOKEN`) or in a posted report, and PASSes when it is found in `/data/private/user-runs-*.jsonl`.

## Cleaning up

After `down` the chaos issues close by themselves 3 ticks after the problems are gone. The overlay is gone too, so ticks
are back to 30 minutes: allow up to 90 minutes. Nothing is closed by hand.

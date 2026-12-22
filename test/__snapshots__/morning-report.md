# Night Shift morning report: Sat 19 Dec 2026

Tracker ⚠️ 2 open problems · Pune cluster ❌ critical all night · memory.airis.org.in ❌ down for 60 min · Rishihood dashboard ✅ · Student runs ✅ · Tracker repo & deploys ⚠️ 1 open problem

Covers 18 Dec, 19:00 to 19 Dec, 07:00 IST.

## Headline

5 problems need a human this morning, 2 of them critical. 2 more came up overnight and went away on their own. All 24 ticks of the night ran.

## Do these first

1. **Node not Ready: node pune-w-2** (critical) · open since 18 Dec, 17:30 IST · [#1](https://github.com/saiudayagiri/nst-night-shift/issues/1)
   - What it means: A node is not Ready. Its pods may be stopped and nothing new is scheduled on it.
   - Why: No cause known beyond what the check saw: Ready is Unknown (NodeStatusUnknown: Kubelet stopped posting node status.)
   - Start with: `sudo kubectl get nodes -o wide`
2. **Site error: memory.airis.org.in** (critical, new tonight) · open since 19 Dec, 06:00 IST · [#8](https://github.com/saiudayagiri/nst-night-shift/issues/8)
   - What it means: The site answers with a server error (5xx).
   - Why: No cause known beyond what the check saw: HTTP 502; retried once
   - Start with: `curl -sS -i https://memory.airis.org.in | head -n 20`
3. **Tracker data stale: tracker data (month)** (warning) · open since 18 Dec, 17:30 IST · [#3](https://github.com/saiudayagiri/nst-night-shift/issues/3)
   - What it means: The tracker has not rebuilt the leaderboard cache of one period for too long, so that leaderboard shows old data.
   - Why: No cause known beyond what the check saw: the cache for period month was last rebuilt 62 h 30 min ago, at 2026-12-16T11:00:00.000Z (limit 2 h); it holds 1290 entries
   - Start with: `curl -sS https://os.nstsdc.org/api/refresh?period=all`

Also open, explained by these or less urgent (2): Tracker data stale: tracker data (all) ([#4](https://github.com/saiudayagiri/nst-night-shift/issues/4)); PRs waiting for a review: nst-sdc/Open-Source-Tracker-NST ([#5](https://github.com/saiudayagiri/nst-night-shift/issues/5))

## The night at a glance

```mermaid
gantt
    title Incidents, IST
    dateFormat YYYY-MM-DD HH:mm
    axisFormat %H:%M
    section Tracker
    Tracker data stale tracker data (month) :active, 2026-12-18 19:00, 2026-12-19 07:00
    Tracker data stale tracker data (all) :active, 2026-12-18 19:00, 2026-12-19 07:00
    section Pune cluster
    Node not Ready node pune-w-2 :crit, 2026-12-18 19:00, 2026-12-19 07:00
    Site error cluster.nstsdc.org :done, 2026-12-18 23:30, 2026-12-19 02:00
    Cluster unreachable Pune cluster :done, 2026-12-19 04:00, 2026-12-19 05:30
    section memory.airis.org.in
    Site error memory.airis.org.in :crit, 2026-12-19 06:00, 2026-12-19 07:00
    section Tracker repo and deploys
    PRs waiting for a review nst-sdc/Open-Source-Tracker-NST :active, 2026-12-18 19:00, 2026-12-19 07:00
```
Red: critical and still open. Blue: warning and still open. Grey: fixed itself.

## Systems

### Tracker ⚠️

| What | Overnight |
|---|---|
| Uptime, os.nstsdc.org | 100% (24/24 probes, p95 480 ms) |
| Cache age, all | 62 h (rebuilt 16 Dec, 16:30 IST) |
| Cache age, week | 20 min (rebuilt 19 Dec, 06:40 IST) |
| Cache age, month | 62 h (rebuilt 16 Dec, 16:30 IST) |
| Refresh runs | 23 cache rebuilds seen |

### Pune cluster ❌

| What | Overnight |
|---|---|
| Uptime, cluster.nstsdc.org | 87.5% (21/24 probes, p95 240 ms) |
| Cluster reads | 23/24 ticks read OK |

### memory.airis.org.in ❌

| What | Overnight |
|---|---|
| Uptime, memory.airis.org.in | 83.3% (20/24 probes, p95 120 ms) |

### Tracker repo & deploys ⚠️

| What | Overnight |
|---|---|
| PRs waiting for a review | 2 |

## Compared with last night

No earlier report to compare with.

<details>
<summary>Fixed itself overnight</summary>

- [#6](https://github.com/saiudayagiri/nst-night-shift/issues/6) Site error: cluster.nstsdc.org (opened 23:30, closed 02:00 IST)
- [#7](https://github.com/saiudayagiri/nst-night-shift/issues/7) Cluster unreachable: Pune cluster (opened 04:00, closed 05:30 IST)

</details>

<details>
<summary>Acknowledged and notes</summary>

Acknowledged:

- [#2](https://github.com/saiudayagiri/nst-night-shift/issues/2) `CI failing: ci/nst-sdc/Open-Source-Tracker-NST/main (repo)` (warning)

</details>

<details>
<summary>How the night ran</summary>

- Ticks done: 24 of 24
- Resumes after a crash: 1
- Verifier drops: 1
- Model triage, ticks: applied 24, partial 0, unavailable 0

Night Shift ran 24 ticks unattended from 19:30 to 07:00 IST.

</details>

<!-- night-shift:report 2026-12-19 -->

# Night Shift morning report: Sat 19 Dec 2026

Covers 18 Dec, 19:00 to 19 Dec, 07:00 IST.

6 problems need a human this morning, 2 of them critical. 2 more came up overnight and went away on their own. All 24 ticks of the night ran.

## Needs a human

- **critical** [#1](https://github.com/saiudayagiri/nst-night-shift/issues/1) `Node not Ready: node/pune-w-2 (pune)`, since 18 Dec, 17:30 IST
- **critical** [#8](https://github.com/saiudayagiri/nst-night-shift/issues/8) `Site error: site/memory.airis.org.in (sites)`, since 19 Dec, 06:00 IST (new tonight)
- **warning** [#2](https://github.com/saiudayagiri/nst-night-shift/issues/2) `CI failing: ci/nst-sdc/Open-Source-Tracker-NST/main (repo)`, since 18 Dec, 17:30 IST
- **warning** [#3](https://github.com/saiudayagiri/nst-night-shift/issues/3) `Tracker data stale: tracker/os.nstsdc.org/month (tracker)`, since 18 Dec, 17:30 IST
- **warning** [#4](https://github.com/saiudayagiri/nst-night-shift/issues/4) `Tracker data stale: tracker/os.nstsdc.org/all (tracker)`, since 18 Dec, 17:30 IST
- **warning** [#5](https://github.com/saiudayagiri/nst-night-shift/issues/5) `PRs waiting for a review: nst-sdc/Open-Source-Tracker-NST (repo)`, since 18 Dec, 17:30 IST

## Fixed itself overnight

- [#6](https://github.com/saiudayagiri/nst-night-shift/issues/6) `Site error: site/cluster.nstsdc.org (sites)`: opened 23:30, closed 02:00 IST
- [#7](https://github.com/saiudayagiri/nst-night-shift/issues/7) `Cluster unreachable: cluster/pune (pune)`: opened 04:00, closed 05:30 IST

## Quiet stats

| What | Overnight | Detail |
|---|---|---|
| Site `os.nstsdc.org` | 100% up | p95 480 ms, 24/24 probes answered |
| Site `cluster.nstsdc.org` | 87.5% up | p95 240 ms, 21/24 probes answered |
| Site `memory.airis.org.in` | 83.3% up | p95 120 ms, 20/24 probes answered |
| Cluster `pune` | 23/24 ticks read OK |  |
| Tracker cache `all` | 62 h old | rebuilt 16 Dec, 16:30 IST |
| Tracker cache `week` | 20 min old | rebuilt 19 Dec, 06:40 IST |
| Tracker cache `month` | 62 h old | rebuilt 16 Dec, 16:30 IST |

## How the night ran

- Ticks done: 24 of 24
- Resumes after a crash: 1
- Verifier drops: 1
- Model triage: on (applied in 24 ticks)

Night Shift ran 24 ticks unattended from 19:30 to 07:00 IST.

<!-- night-shift:report 2026-12-19 -->

# NST Night Shift — plan

Hackathon: WeMakeDevs Night Shift, 17–23 Dec 2026. Submissions close **Wed 23 Dec, 11:59 PM IST**.
Planning written 18 Dec 2026 with Claude Code (planning and review only). Tirion writes the code.

## The chore

Every night someone on the NST team should check our two k3s clusters, the sites they serve, and the tracker repo.
In practice nobody does, and we find out when a student messages us (the 24 Nov outage: Cloudflare 1033 for about 90 minutes).

Night Shift does the rounds all night and leaves a **morning report**. It also opens one issue per real problem, never a duplicate.

## What it watches (all ours, all real)

| System | What |
|---|---|
| Pune k3s cluster | nodes, pods, PVCs, events, ingress certs |
| Rishihood k3s cluster (GPU) | same, plus GPU shares (HAMi) |
| Sites | os.nstsdc.org, cluster.nstsdc.org, memory.airis.org.in |
| Repo | nst-sdc/Open-Source-Tracker-NST: open PRs, CI on main, dependency advisories |
| Tracker data | freshness of the leaderboard cache (read-only GETs) |

## Hard limits (why a team would leave it running)

1. **Read-only on clusters.** A ServiceAccount bound to the built-in `view` ClusterRole. No exec, no secrets, no delete.
2. **GitHub writes are issues and comments only**, in this repo, label `night-shift`. No pushes, no merges. Filing on the tracker repo itself waits for a maintainer's OK.
3. **Tracker: GET only.** Never `POST /api/refresh?period=<dated>`. That request has taken the pod down twice.
4. **No personal data in reports.** No student names or emails. GitHub logins only where a PR is the subject.
5. Secrets come from env and Kubernetes Secrets. Nothing goes in the repo. Run gitleaks in CI.
6. **Every finding is checked twice before it is filed** (the Verifier), so one slow request does not page anyone.

## Agents (Omega crew)

| Agent | Job | Tools (all `tool()` functions we write) |
|---|---|---|
| **Shift Lead** | Builds tonight's checklist from config and yesterday's open findings. Decides what to re-check. | read state |
| **Cluster Scout** | Finds nodes NotReady, CrashLoopBackOff or restarts over N, Pending pods with their reason, image-pull failures, PVCs over 80%, certs expiring within 14 days, GPU shares held but idle | k8s read (per cluster) |
| **Site Prober** | Checks status, latency and TLS days left for each URL, and detects Cloudflare 1033 and 52x | HTTP |
| **Repo Keeper** | Finds PRs with no review for more than 3 days, failing CI on main, and Dependabot or npm advisories | GitHub REST (read) |
| **Data Checker** | Checks that the tracker summary count equals the roster and that the last refresh tick is under 2 h old | HTTP GET |
| **Verifier** | Re-checks each candidate finding once. Drops flaps and merges duplicates by fingerprint. | the same tools, re-run |
| **Clerk** | Opens, updates or closes the `night-shift` issue for each fingerprint (idempotent) | GitHub issues (write) |
| **Reporter** | At 07:00 IST writes `reports/YYYY-MM-DD.md` and pins it in an issue: what broke, what fixed itself, what needs a human, plus quiet-night stats | GitHub (write) |

Facts are gathered by plain code. The model only triages, groups and writes. That keeps a small self-hosted model good enough and the output checkable.

## One tick (every 30 min)

```
Shift Lead → [Cluster Scout ‖ Site Prober ‖ Repo Keeper ‖ Data Checker]
           → Verifier → Clerk → (07:00 only) Reporter
```

## Crash-safe (the pull-the-plug test)

- Use Omega's `AgentWorkflowRunner` with an `onEvent` saver. It writes each `workflow.checkpointed` event to `/data/checkpoints/<run>.json` (write to tmp, then rename). On start, if a checkpoint exists, it calls `runner.resume(...)`.
- Every external write carries an **idempotency key** (`fingerprint + date`). The Clerk checks for an existing issue with that key before creating one. A step that runs twice after a crash therefore changes nothing.
- The run log is one JSON line per event in `/data/runlog/YYYY-MM-DD.jsonl`, plus `OMEGA_TRACE_FILE`. This is the 6-hour evidence.
- Demo: start a tick, then `kubectl delete pod` in the middle of the Verifier. The new pod logs `resumed from checkpoint <id> at step verifier`. The issue count is unchanged.
- **Test this on day 1.** Omega's docs disagree on what is checkpointed for you, so confirm it before building on it.

## Where it runs

- **Image**: node:22-slim. Mounts a 1 Gi PVC at `/data`.
- **Deployment** (1 replica) in namespace `night-shift` with an internal 30-min loop and a file lock. A Deployment restarts itself, which is what the pull-the-plug test needs.
- **Cluster**: Rishihood, next to the existing Ollama (`qwen2.5:7b`, already serving Team Memory). The Pune cluster is read with a second read-only kubeconfig stored as a Secret.
- **Model**: `chatCompletionsModel({ id: "local", baseUrl: "http://ollama.team-memory:11434/v1", model: "qwen2.5:7b" })`. No API bill. A hosted key is the fallback if tool calling is weak.
- Local dev runs in a `node:22` Docker container, because this Mac has no Node.

## SonarQube

- TypeScript strict, ESLint, vitest with coverage. k8s, GitHub and HTTP are behind interfaces with fakes, so tests need no network.
- Connect SonarQube Cloud on day 1, keep the gate green from the first commit, and turn Tirion Vortex on.
- The gate must pass on **real code**, not an empty repo.

## Evidence for judges

- `docs/BUILD_LOG.md`: one line per Tirion session (date, session id, what it built, Vortex result).
- Git history. Screenshots of the Vortex rows.
- `reports/` and the run logs from the 6-hour night.
- README lists other AI tools used: Claude Code (planning and review).

## Schedule

| Day | Goal |
|---|---|
| Thu 17 / Fri 18 | Register. Install Tirion and Omega. Create the repo and the SonarQube project. Tasks 1–2 (skeleton and checkpoint spike) |
| Sat 19 | Tasks 3–5 (Cluster Scout, Site Prober, Clerk) |
| Sun 20 | Tasks 6–8 (Repo Keeper, Data Checker, Verifier, Reporter) |
| Mon 21 | Task 9 (deploy). First overnight run (practice) |
| **Tue 22 night** | **Official 6-hour-plus unattended run** (Wednesday night is the spare) |
| Wed 23 | Pull-the-plug recording, 3-min video, feedback form, submit before 11:59 PM IST |

## Needs from the user (Claude cannot do these)

- Register on the event page (WeMakeDevs account). Teammates, if any, register too.
- Install Tirion and pick its model. Sign up for SonarQube Cloud with GitHub.
- Read-only kubeconfigs for both clusters, made by a cluster admin. The Rishihood control node still needs a key or kubeconfig handover.
- A GitHub token for the agents: fine-grained, this repo only, issues read and write. Plus public read for the tracker.
- Approve deploying to the cluster.

## Risks

| Risk | Plan |
|---|---|
| Omega resume does not behave as documented | Day-1 spike (Task 2). If it fails, fall back to `SqliteDurableRunStore` |
| qwen2.5:7b fumbles tool calls | Tools are called by code, and the model gets only "triage this JSON". Hosted key is the fallback |
| Rishihood GPU is full | Ollama already has its share. Night Shift adds no GPU |
| Tirion beta breaks | Keep sessions small. `tirion doctor`. Log every session |

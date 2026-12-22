# Deploying Night Shift to the Rishihood k3s cluster (or Pune)

`deploy.sh`, `secrets.sh`, `logs.sh`, `pull-the-plug.sh` and `chaos/chaos.sh` take `TARGET=rishihood|pune` (default
`rishihood`, so nothing changes for existing use). The table lives in `deploy/target.sh`:

| TARGET | ssh host | kubectl | node (nodeSelector) | Ollama node | config |
| --- | --- | --- | --- | --- | --- |
| `rishihood` | `nst-rn1` | `sudo -n k3s kubectl` | `node3` | `node3` | `deploy/config.yaml` |
| `pune` | `nst-cluster` | `kubectl` (no sudo) | `nst-n4` | `nst-n2` | `deploy/config.pune.yaml` |

The manifests say `node3`; the scripts replace the `kubernetes.io/hostname` value for the target when applying
(`deployment.yaml` uses `NODE`; `ollama.yaml` and `ollama-pull.yaml` use `OLLAMA_NODE`). `nst-n8`..`nst-n11` cannot reach Docker Hub: `target.sh` refuses them.
The commands below are written for rishihood; for Pune put `TARGET=pune` in front and use the host and kubectl of the table.

## Deploying to Pune

```sh
TARGET=pune DRY=1 deploy/deploy.sh      # optional; the first run fails on objects in the not yet existing namespace
TARGET=pune deploy/deploy.sh
GITHUB_TOKEN=... GITHUB_READ_TOKEN=... TARGET=pune deploy/secrets.sh
ssh nst-cluster 'kubectl -n night-shift rollout restart deployment/night-shift'
TARGET=pune deploy/logs.sh
```

Pune reads its own cluster in-cluster (the cluster name `pune` comes from `config.pune.yaml`): the tracker namespace
`opensource-tracker` (pods, deployments, the `opensource-tracker-refresh` CronJob, tracker logs), deploy rollouts, student
`s-*` namespaces (counts only), sites and journeys, and the tracker repo. Rishihood is not read (no kubeconfig yet;
`cluster.airis.org.in` is still a site and a pulse URL). `config.pune.yaml` has a commented example of a second cluster
through a kubeconfig Secret. Pull the model once as `deploy.sh` prints at the end. Pune's `nst-n2` is NotReady: expect a
node finding for it.

## Only ONE target at a time

Two running Night Shifts would both post morning reports and issues. Before deploying to one target, scale the other to 0:

```sh
# going to Pune: stop Rishihood (if its control node is unreachable it is not running anyway; repeat when it is back)
ssh nst-rn1 'sudo -n k3s kubectl -n night-shift scale deployment/night-shift --replicas=0'
# going back to Rishihood: stop Pune
ssh nst-cluster 'kubectl -n night-shift scale deployment/night-shift --replicas=0'
```

`deploy.sh` sets replicas back to 1 on its own target.

Target: the Rishihood k3s cluster, namespace `night-shift`, pinned to **node3** (never the control node, never the
tainted nodes). Storage is `local-path`, so the PVC lives on node3. There is no local kubeconfig: every command goes
through `ssh nst-rn1 'sudo -n k3s kubectl ...'`.

There is no image registry. The pod runs the stock `node:22-slim` image. An init container fetches the exact commit
being deployed (`NIGHT_SHIFT_REF`, set by `deploy.sh` to `git rev-parse HEAD`) from GitHub as a tarball (the image has no
git), runs `npm ci --omit=dev --ignore-scripts` into an emptyDir, and the main container runs
`node src/main.ts --config /etc/night-shift/config.yaml` (Node 22.18+ strips the TypeScript types). The repo must be
readable without a token from the pod (public), or the fetch fails with an HTTP status in the init container log.

## Manifests

| File | What |
| --- | --- |
| `namespace.yaml` | Namespace `night-shift` |
| `rbac.yaml` | ServiceAccount `night-shift` and a ClusterRoleBinding to the built-in `view` ClusterRole. Nothing else. |
| `config.yaml` | ConfigMap `night-shift-config` (the real config, no secrets) mounted at `/etc/night-shift` |
| `pvc.yaml` | `night-shift-data`, 1Gi `local-path`, mounted at `/data` |
| `deployment.yaml` | 1 replica, `Recreate`, node3, non-root (1000), read-only root filesystem, 100m/256Mi requests, 1 CPU/768Mi limits, 30 s grace (SIGTERM releases the lock). Liveness: the lock file `/data/night-shift.lock` must have been touched in the last minute (the process touches it every 5 s). |
| `ollama.yaml` | A small CPU model for the agents: PVC `ollama-models` (10Gi `local-path`, `/root/.ollama`), Deployment `ollama` (`ollama/ollama:0.5.7`, node3, no GPU, 500m/3Gi requests, 3 CPU/5Gi limits, `OLLAMA_NUM_PARALLEL=1`, `OLLAMA_KEEP_ALIVE=24h`) and ClusterIP Service `ollama` on 11434. Applied by `deploy.sh`. |
| `ollama-pull.yaml` | Job `ollama-pull`: runs `ollama pull qwen2.5:3b` against the Service. Run once by hand (below); it is not applied by `deploy.sh`. |

## The model (CPU, in the namespace)

`deployment.yaml` sets `MODEL_BASE_URL=http://ollama.night-shift:11434/v1`, `MODEL_NAME=qwen2.5:3b` and
`MODEL_TIMEOUT_SECONDS=300` (CPU answers are slow) as plain env: they are not secrets (edit them to use another model). `MODEL_API_KEY` stays an optional key of
`night-shift-secrets` (`deploy/secrets.sh`).
Nothing is downloaded when the ollama pod starts. Pull the model once, after `deploy.sh` has applied `ollama.yaml`
(`deploy.sh` prints these commands):

```sh
ssh nst-rn1 'sudo -n k3s kubectl -n night-shift delete job ollama-pull --ignore-not-found'
ssh nst-rn1 'sudo -n k3s kubectl apply -f -' < deploy/ollama-pull.yaml
ssh nst-rn1 'sudo -n k3s kubectl -n night-shift logs -f job/ollama-pull'
```

Until the model is there, triage and the report summary fail soft: the tick files findings untriaged and code writes the
summary.

The Secret `night-shift-secrets` is **not** in git (see below).

## Steps

1. Commit and push what you want to run. `deploy/deploy.sh` refuses a dirty tree or a HEAD that is not on origin.
2. Optional check: `DRY=1 deploy/deploy.sh` applies everything with `--dry-run=server`. (On the very first deploy the
   namespace does not exist yet, so the dry run of the objects inside it fails; run it for real.)
3. `deploy/deploy.sh`. It applies the manifests, then waits for `rollout status`.
4. Secrets (all optional, read from the environment, never from arguments):
   `GITHUB_TOKEN=... GITHUB_READ_TOKEN=... deploy/secrets.sh`, then
   `ssh nst-rn1 'sudo -n k3s kubectl -n night-shift rollout restart deployment/night-shift'`.
   Keys: `GITHUB_TOKEN`, `GITHUB_READ_TOKEN`, `MODEL_API_KEY`, `USER_RUN_WEBHOOK_URL`. Without
   `GITHUB_TOKEN` the Clerk stays in dry run (the run log shows the issues it would open).
5. `deploy/logs.sh` tails the pod log (`deploy/logs.sh --since=1h` for a window).

## The pull-the-plug demo

`deploy/pull-the-plug.sh` (needs `gh`, logged in): prints the open `night-shift` issue count, waits until a tick is in
progress (`/data/ticks/current.json`), deletes the pod mid-tick, waits for the new pod, and prints the
`resumed from checkpoint <id> at step <name>` line and the issue count again. The count must not change.

## Reading the run log from the PVC

```sh
ssh nst-rn1 'sudo -n k3s kubectl -n night-shift exec deploy/night-shift -- ls /data/runlog'
ssh nst-rn1 'sudo -n k3s kubectl -n night-shift exec deploy/night-shift -- cat /data/runlog/2025-01-01.jsonl' | tail -50
```

Other state is in `/data` too (`reports/`, `ticks/`, `checkpoints/`, `pulse/`).

## In-cluster access and the Pune cluster

A cluster in the config with `kubeconfig: in-cluster` (or no `kubeconfig`) is read with the pod's ServiceAccount, which is
bound to `view` only. `rishihood` uses it. A URL, journey or the tracker may name a cluster that is not read (`pune`
today): it still decides whose problems are blamed.

`pune` is left out of `config.yaml` until its read-only kubeconfig exists. Then:

```sh
ssh nst-rn1 'sudo -n k3s kubectl -n night-shift create secret generic night-shift-pune-kubeconfig --from-file=kubeconfig=/dev/stdin' < pune.kubeconfig
```

Mount it in `deployment.yaml` (volume `secret: {secretName: night-shift-pune-kubeconfig}`, mount at
`/etc/night-shift/kube/pune`, read-only), add `- { name: pune, kubeconfig: /etc/night-shift/kube/pune/kubeconfig }` to
the clusters in `config.yaml`, restore the `diagnostics.cronJobs`/`logs.selectors` and `deployTargets` entries from
`config/example.yaml`, and deploy. The kubeconfig must be bound to `view`.

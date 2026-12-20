#!/usr/bin/env bash
# Deploys the commit at HEAD to the Rishihood k3s cluster through `ssh nst-rn1 'sudo -n k3s kubectl ...'`.
# Refuses when the working tree is dirty or HEAD is not pushed. DRY=1: --dry-run=server, nothing changes.
set -euo pipefail
cd "$(dirname "$0")/.."

KUBECTL_REMOTE=${KUBECTL_REMOTE:-"sudo -n k3s kubectl"}
HOST=${NST_HOST:-nst-rn1}

kubectl_apply() {
  # shellcheck disable=SC2029
  ssh "$HOST" "$KUBECTL_REMOTE apply ${EXTRA[*]:-} -f -"
}
kubectl_remote() {
  # shellcheck disable=SC2029
  ssh "$HOST" "$KUBECTL_REMOTE $*"
}

if [ -n "$(git status --porcelain)" ]; then
  echo "refusing: the working tree is dirty (commit or stash first)" >&2
  exit 1
fi
REF=$(git rev-parse HEAD)
git fetch --quiet origin
if ! git branch -r --contains "$REF" | grep -q .; then
  echo "refusing: HEAD ($REF) is not pushed to origin" >&2
  exit 1
fi

EXTRA=()
if [ "${DRY:-}" = "1" ]; then
  EXTRA=(--dry-run=server)
  echo "dry run (server side): nothing will change"
fi

echo "deploying $REF"
# Order matters: namespace first, then what lives in it. The Deployment gets the commit to fetch.
kubectl_apply < deploy/namespace.yaml
kubectl_apply < deploy/rbac.yaml
kubectl_apply < deploy/config.yaml
kubectl_apply < deploy/pvc.yaml
kubectl_apply < deploy/ollama.yaml
sed "s/NIGHT_SHIFT_REF_PLACEHOLDER/$REF/" deploy/deployment.yaml | kubectl_apply

if [ "${DRY:-}" = "1" ]; then
  exit 0
fi
kubectl_remote -n night-shift rollout status deployment/night-shift --timeout=600s
echo
echo "The model is pulled once, by hand (it is the only download; skip it if qwen2.5:3b is already on the PVC):"
echo "  ssh $HOST '$KUBECTL_REMOTE -n night-shift delete job ollama-pull --ignore-not-found'"
echo "  ssh $HOST '$KUBECTL_REMOTE apply -f -' < deploy/ollama-pull.yaml"
echo "  ssh $HOST '$KUBECTL_REMOTE -n night-shift logs -f job/ollama-pull'"

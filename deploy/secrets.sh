#!/usr/bin/env bash
# Creates or updates the Secret night-shift-secrets from the ENVIRONMENT (never arguments, so nothing shows in `ps`).
# Keys that are not set are left out; all are optional. Example:
#   GITHUB_TOKEN=... GITHUB_READ_TOKEN=... deploy/secrets.sh
# Without GITHUB_TOKEN the Clerk stays in dry run.
set -euo pipefail

HOST=${NST_HOST:-nst-rn1}
KEYS=(GITHUB_TOKEN GITHUB_READ_TOKEN MODEL_BASE_URL MODEL_NAME USER_RUN_WEBHOOK_URL)

yaml=$'apiVersion: v1\nkind: Secret\nmetadata:\n  name: night-shift-secrets\n  namespace: night-shift\ntype: Opaque\ndata:\n'
count=0
for key in "${KEYS[@]}"; do
  value=${!key:-}
  if [ -n "$value" ]; then
    yaml+="  $key: $(printf '%s' "$value" | base64 | tr -d '\n')"$'\n'
    count=$((count + 1))
  fi
done
if [ "$count" -eq 0 ]; then
  echo "none of ${KEYS[*]} is set: nothing to do" >&2
  exit 1
fi
# The manifest goes over stdin; the values never appear in a command line.
printf '%s' "$yaml" | ssh "$HOST" 'sudo -n k3s kubectl apply -f -'
echo "night-shift-secrets updated with $count key(s). Restart to pick it up: ssh $HOST 'sudo -n k3s kubectl -n night-shift rollout restart deployment/night-shift'"

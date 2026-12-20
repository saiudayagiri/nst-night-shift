#!/usr/bin/env bash
# Creates or updates the Secret night-shift-secrets from the ENVIRONMENT (never arguments, so nothing shows in `ps`).
# Keys that are not set are left out; all are optional. Example:
#   GITHUB_TOKEN=... GITHUB_READ_TOKEN=... deploy/secrets.sh
# Without GITHUB_TOKEN the Clerk stays in dry run.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=deploy/target.sh
. deploy/target.sh
KEYS=(GITHUB_TOKEN GITHUB_READ_TOKEN MODEL_API_KEY USER_RUN_WEBHOOK_URL)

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
# shellcheck disable=SC2029
printf '%s' "$yaml" | ssh "$HOST" "$KUBECTL_REMOTE apply -f -"
echo "night-shift-secrets updated with $count key(s). Restart to pick it up: ssh $HOST '$KUBECTL_REMOTE -n night-shift rollout restart deployment/night-shift'"

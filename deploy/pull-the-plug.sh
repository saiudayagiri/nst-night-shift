#!/usr/bin/env bash
# The crash demo: wait for a tick in progress, delete the pod mid-tick, and show that the new pod resumes from the
# checkpoint without duplicating issues. Prints the open night-shift issue count before and after (needs `gh`, logged in,
# or GITHUB_TOKEN; ISSUES_REPO defaults to the config's issuesRepo).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=deploy/target.sh
. deploy/target.sh
ISSUES_REPO=${ISSUES_REPO:-saiudayagiri/nst-night-shift}
K="ssh $HOST $KUBECTL_REMOTE -n night-shift"

count_issues() {
  gh issue list --repo "$ISSUES_REPO" --label night-shift --state open --limit 500 --json number --jq length
}
# shellcheck disable=SC2086
kube() { $K "$@"; }

echo "open night-shift issues before: $(count_issues)"
echo "waiting for a tick in progress (ticks/current.json without ticks/last.json for it)..."
for _ in $(seq 1 120); do
  current=$(kube exec deploy/night-shift -c night-shift -- cat /data/ticks/current.json 2>/dev/null || true)
  if [ -n "$current" ]; then
    echo "tick in progress: $current"
    break
  fi
  sleep 5
done
if [ -z "${current:-}" ]; then
  echo "no tick in progress after 10 minutes; try again" >&2
  exit 1
fi
OLD=$(kube get pod -l app=night-shift -o name)
echo "deleting $OLD mid-tick"
kube delete "$OLD" --wait=false
echo "waiting for the new pod..."
sleep 5
kube rollout status deployment/night-shift --timeout=600s
echo "looking for the resume line:"
for _ in $(seq 1 60); do
  line=$(kube logs deployment/night-shift -c night-shift 2>/dev/null | grep -m1 "resumed from checkpoint" || true)
  if [ -n "$line" ]; then
    echo "$line"
    break
  fi
  sleep 5
done
[ -n "${line:-}" ] || echo "no 'resumed from checkpoint' line yet (the kill may have come between steps): check deploy/logs.sh" >&2
echo "open night-shift issues after: $(count_issues)"

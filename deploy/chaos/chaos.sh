#!/usr/bin/env bash
# End-to-end chaos test on the TARGET cluster (rishihood by default, or pune) (Task 12). See deploy/chaos/README.md.
#   chaos.sh up     apply the fake problems, merge the overlay into the night-shift config, restart night-shift
#   chaos.sh check  print a PASS/FAIL table of what Night Shift found since `up`; exit 1 on any FAIL
#   chaos.sh down   delete both namespaces, restore deploy/config.yaml, restart night-shift (idempotent)
set -euo pipefail
cd "$(dirname "$0")/../.."

# shellcheck source=deploy/target.sh
. deploy/target.sh
ISSUES_REPO=${ISSUES_REPO:-saiudayagiri/nst-night-shift}
TOOL=(node deploy/chaos/tool.ts)

kubectl_apply() {
  # shellcheck disable=SC2029
  ssh "$HOST" "$KUBECTL_REMOTE apply -f -"
}
kubectl_remote() {
  # shellcheck disable=SC2029
  ssh "$HOST" "$KUBECTL_REMOTE $*"
}
restart_night_shift() {
  kubectl_remote -n night-shift rollout restart deployment/night-shift
  kubectl_remote -n night-shift rollout status deployment/night-shift --timeout=600s
}

cmd_up() {
  local up_at merged
  up_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  merged=$(mktemp)
  trap 'rm -f "$merged"' RETURN
  # Validates the merged config before anything is applied.
  sed "s/cluster: rishihood/cluster: $CLUSTER/" deploy/chaos/config-overlay.yaml > "$merged.overlay"
  "${TOOL[@]}" merge "$CONFIG" "$merged.overlay" "$up_at" > "$merged"
  rm -f "$merged.overlay"
  for_target deploy/chaos/workloads.yaml | kubectl_apply
  for_target deploy/chaos/student.yaml | kubectl_apply
  kubectl_apply < "$merged"
  restart_night_shift
  echo
  echo "chaos is up since $up_at (ticks every 5 minutes)."
  echo "Run './deploy/chaos/chaos.sh check' in about 10-15 minutes (2 ticks for warnings), and again later for the slow/flap rows."
}

# Prints the text of every issue and comment of the issues repo, or nothing (exit 1) when it cannot be read.
github_text() {
  if command -v gh > /dev/null 2>&1; then
    gh api --paginate "repos/$ISSUES_REPO/issues?state=all&per_page=100" \
      && gh api --paginate "repos/$ISSUES_REPO/issues/comments?per_page=100"
  elif [ -n "${GITHUB_TOKEN:-}" ]; then
    local path
    for path in "issues?state=all&per_page=100" "issues/comments?per_page=100"; do
      curl -fsS -H "Authorization: Bearer $GITHUB_TOKEN" -H "Accept: application/vnd.github+json" "https://api.github.com/repos/$ISSUES_REPO/$path"
    done
  else
    return 1
  fi
}

cmd_check() {
  local dir up_at
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' RETURN
  kubectl_remote -n night-shift get configmap night-shift-config -o json > "$dir/cm.json"
  up_at=$("${TOOL[@]}" up-at < "$dir/cm.json")
  echo "findings since $up_at"

  kubectl_remote -n night-shift exec deploy/night-shift -- sh -c "'grep -h tick.finished /data/runlog/*.jsonl'" > "$dir/runlog" || true
  github_text > "$dir/github" 2> /dev/null || rm -f "$dir/github"
  kubectl_remote -n night-shift exec deploy/night-shift -- sh -c "'cat /data/reports/*.md'" > "$dir/report" 2> /dev/null || rm -f "$dir/report"
  # Only the names of the private files that hold the student, never their content.
  kubectl_remote -n night-shift exec deploy/night-shift -- sh -c "'grep -l s-chaos-test /data/private/user-runs-*.jsonl; true'" > "$dir/private" 2> /dev/null || rm -f "$dir/private"

  "${TOOL[@]}" check "$up_at" "$dir/runlog" "$dir/github" "$dir/report" "$dir/private"
}

cmd_down() {
  kubectl_remote delete namespace night-shift-chaos s-chaos-test --ignore-not-found --wait=false
  kubectl_apply < "$CONFIG"
  restart_night_shift
  echo
  echo "chaos is down. Its issues close by themselves 3 ticks after the problems are gone (30-minute ticks again: up to 90 minutes)."
}

case "${1:-}" in
  up) cmd_up ;;
  check) cmd_check ;;
  down) cmd_down ;;
  *)
    echo "usage: $0 up|check|down" >&2
    exit 2
    ;;
esac

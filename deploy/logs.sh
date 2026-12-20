#!/usr/bin/env bash
# Tails the Night Shift pod log (follows by default; pass kubectl logs flags to change, e.g. --since=1h).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=deploy/target.sh
. deploy/target.sh
ARGS=${*:---tail=100 -f}
# shellcheck disable=SC2029
ssh "$HOST" "$KUBECTL_REMOTE -n night-shift logs deployment/night-shift -c night-shift $ARGS"

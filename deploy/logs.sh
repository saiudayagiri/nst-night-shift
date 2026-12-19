#!/usr/bin/env bash
# Tails the Night Shift pod log (follows by default; pass kubectl logs flags to change, e.g. --since=1h).
set -euo pipefail
HOST=${NST_HOST:-nst-rn1}
ARGS=${*:---tail=100 -f}
# shellcheck disable=SC2029
ssh "$HOST" "sudo -n k3s kubectl -n night-shift logs deployment/night-shift -c night-shift $ARGS"

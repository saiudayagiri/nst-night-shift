#!/usr/bin/env bash
# shellcheck disable=SC2034  # HOST, CONFIG, CLUSTER etc. are consumed by the scripts that source this file.
# Sourced by the deploy scripts: resolves TARGET=rishihood|pune (default rishihood) into
#   HOST (ssh host), KUBECTL_REMOTE (kubectl on that host), NODE (nodeSelector hostname), CONFIG (ConfigMap file), CLUSTER.
# NST_HOST and KUBECTL_REMOTE in the environment still override the first two. Only ONE target may run at a time
# (both would post reports): see deploy/README.md.
TARGET=${TARGET:-rishihood}
case "$TARGET" in
  rishihood)
    T_HOST=nst-rn1
    T_KUBECTL="sudo -n k3s kubectl"
    NODE=node3
    CONFIG=deploy/config.yaml
    CLUSTER=rishihood
    ;;
  pune)
    T_HOST=nst-cluster
    T_KUBECTL="kubectl"
    NODE=nst-n4
    CONFIG=deploy/config.pune.yaml
    CLUSTER=pune
    ;;
  *)
    echo "unknown TARGET '$TARGET' (rishihood or pune)" >&2
    exit 2
    ;;
esac
HOST=${NST_HOST:-$T_HOST}
KUBECTL_REMOTE=${KUBECTL_REMOTE:-$T_KUBECTL}
# nst-n8..nst-n11 cannot pull from Docker Hub: never schedule there.
case "$NODE" in
  nst-n8 | nst-n9 | nst-n10 | nst-n11)
    echo "refusing: node $NODE cannot reach Docker Hub" >&2
    exit 2
    ;;
esac

# Prints a manifest with the nodeSelector hostname of this target (the files say node3).
for_target() {
  sed "s|kubernetes.io/hostname: node3|kubernetes.io/hostname: $NODE|g" "$@"
}

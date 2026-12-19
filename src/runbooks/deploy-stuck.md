## What it means
The new image tag is in the Deployment, but 15 minutes later the rollout is not finished: fewer pods are updated or available than wanted, new pods cannot pull the image (ImagePullBackOff), or Kubernetes gave up (ProgressDeadlineExceeded). Old pods keep serving meanwhile.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker rollout status deployment/opensource-tracker --timeout=10s
sudo kubectl -n opensource-tracker get pods -o wide   # new pods: status and node
sudo kubectl -n opensource-tracker describe pod <new pod>   # Events: the pull error
```

## Fix
1. ImagePullBackOff on nodes n8-n11: they cannot reach Docker Hub. Delete the stuck pod so it lands elsewhere; if it keeps landing there, cordon those nodes (`sudo kubectl cordon <node>`).
2. A tag that does not exist: the image was not pushed. Check the build run with `gh run list --repo nst-sdc/Open-Source-Tracker-NST --limit 5`.
3. Not enough room (Pending): see pod-pending. If the new version cannot start at all, roll back as in deploy-regressed.

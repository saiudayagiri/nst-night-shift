## What it means
A pod cannot pull its container image, so it does not start (ImagePullBackOff).

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker describe pod <pod>   # Events: the pull error
sudo kubectl -n opensource-tracker get pod <pod> -o wide   # which node
```

## Fix
1. Pods on nodes n8-n11 cannot reach Docker Hub. Delete the pod so it is rescheduled; if it keeps landing there, cordon those nodes.
2. A tag that does not exist: the image was not pushed. Check the "Build, push and roll out" run (`gh run list --repo nst-sdc/Open-Source-Tracker-NST --limit 5`).
3. Docker Hub rate limit or auth: wait, or fix the pull secret.

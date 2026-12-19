## What it means
A container was killed for using more memory than its limit (OOMKilled, exit code 137) in the last 6 hours.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker describe pod <pod>   # Last State: OOMKilled
sudo kubectl -n opensource-tracker top pod
```

## Fix
1. A rebuild of the cache is the usual trigger. Never POST /api/refresh?period=<dated period>: it takes the pod down. Rebuild from the admin panel.
2. If it repeats, raise the memory limit in k8s/02-deployment.yaml (a PR, Fleet applies it).
3. Look at what changed in the last deploy: a leak or a bigger query.

## What it means
The site answers with a server error (5xx).

## Check
```sh
curl -sS -i <url> | head -n 20
# <access for this cluster>
sudo kubectl -n opensource-tracker get pods
sudo kubectl -n opensource-tracker logs deploy/opensource-tracker --tail=100
```

## Fix
1. 530 or 1033: tunnel is down, see tunnel-down.
2. 502/503/504: pods are not ready, see deployment-degraded.
3. 500 after a deploy: roll back (revert the PR, or pin the previous tag in k8s/02-deployment.yaml).

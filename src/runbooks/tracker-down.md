## What it means
The tracker's server does not pass its own health check.

## Check
```sh
curl -sS -i https://os.nstsdc.org/api/health
# <access for this cluster>
sudo kubectl -n opensource-tracker get pods
sudo kubectl -n opensource-tracker logs deploy/opensource-tracker --tail=100
```

## Fix
1. 530 or 1033: see tunnel-down.
2. Pods not Ready: see deployment-degraded and pod-crashloop.
3. After a deploy: roll back (revert the PR, or pin the previous tag in k8s/02-deployment.yaml).

## What it means
The ingress has no ready pod to send this site's requests to.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker get ingress,svc,endpoints
sudo kubectl -n opensource-tracker get pods -o wide
```

## Fix
1. Endpoints empty: no pod is Ready, see deployment-degraded and pod-crashloop.
2. The Service selector does not match the pod labels: fix the manifest in k8s/.
3. After a deploy: roll back (revert the PR).

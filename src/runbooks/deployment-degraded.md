## What it means
A Deployment has fewer replicas available than it asks for.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker get deploy,pods -o wide
sudo kubectl -n opensource-tracker describe deploy <name>   # Conditions, Events
sudo kubectl -n opensource-tracker rollout status deploy/<name> --timeout=10s
```

## Fix
1. Look at the pods that are not Ready: crash loop, image pull, pending (see those runbooks).
2. If it started after a deploy: `sudo kubectl -n opensource-tracker rollout undo deploy/<name>`, then revert the PR so Fleet does not re-apply it.
3. A node that is down: see node-not-ready.

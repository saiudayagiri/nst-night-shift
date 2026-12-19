## What it means
A container keeps crashing. Kubernetes waits longer before each restart (CrashLoopBackOff).

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker get pods -o wide
sudo kubectl -n opensource-tracker logs <pod> --previous --tail=100
sudo kubectl -n opensource-tracker describe pod <pod>   # last state, exit code
```

## Fix
1. Read the previous logs for the error: bad config or secret, missing env, store unreachable.
2. If it began after a deploy, roll back: revert the PR, or pin the previous image tag in k8s/02-deployment.yaml.
3. Exit code 137 means memory: see oom-killed.
4. After the cause is fixed: `sudo kubectl -n opensource-tracker delete pod <pod>` (the Deployment recreates it).

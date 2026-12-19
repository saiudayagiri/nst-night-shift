## What it means
A pod restarts more often than it should. It may still be running, but something kills or crashes it.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker get pods
sudo kubectl -n opensource-tracker describe pod <pod>   # Last State, Reason, Exit Code
sudo kubectl -n opensource-tracker logs <pod> --previous --tail=100
```

## Fix
1. Reason OOMKilled: raise the memory limit (see oom-killed).
2. Reason Error: read the previous logs and fix the cause.
3. Liveness probe failures in the events: the app is slow or stuck, check CPU and the store.

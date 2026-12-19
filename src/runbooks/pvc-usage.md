## What it means
A volume is nearly full. When it is full, writes fail.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker get pvc
sudo kubectl -n opensource-tracker exec <pod> -- df -h   # run by a human, not by Night Shift
```

## Fix
1. Find what grows: old caches, logs, dumps. Delete what is safe to delete.
2. Grow the volume if the storage class allows it: edit the PVC `spec.resources.requests.storage`.
3. Never delete the PVC of the tracker's store.

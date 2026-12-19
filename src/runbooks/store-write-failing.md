## What it means
The tracker's logs show writes to its store failing, so a refresh cannot save what it fetched.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker logs -l app=opensource-tracker --since=30m --tail=200 | grep -iE 'StoreUnavailable|CacheWrite|closed'
sudo kubectl -n opensource-tracker get pods,pvc
```

The log lines can name people: do not paste them in the issue.

## Fix
1. Store pod down or restarting: see pod-crashloop. The tracker recovers when the store is back.
2. Volume full: see pvc-usage.
3. Restart the tracker pod once the store is healthy: `sudo kubectl -n opensource-tracker rollout restart deploy/opensource-tracker`.

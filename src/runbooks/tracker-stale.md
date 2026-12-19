## What it means
The tracker has not rebuilt the leaderboard cache of one period for too long, so that leaderboard shows old data.

## Check
```sh
curl -sS https://os.nstsdc.org/api/refresh?period=all   # GET reads the cache age and count only
# <access for this cluster>
sudo kubectl -n opensource-tracker get cronjob,jobs
gh run list --repo nst-sdc/Open-Source-Tracker-NST --limit 10
```

## Fix
1. Find the cause first: see refresh-cycle-stopped, refresh-trigger-failing, github-rate-limited.
2. Rebuild the cache from the admin panel.
3. Never POST /api/refresh?period=<dated period>: it takes the pod down.

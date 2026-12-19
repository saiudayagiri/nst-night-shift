## What it means
A request that visitors make (a page or an API call that Night Shift times every minute) is slow: its p95 is over the warning limit, or several samples are, or one timed out. The finding says where the time went. A slow first byte means the server is working; a fast first byte and a slow total means a big page or the network.

## Check
```sh
curl -sS -o /dev/null -w 'dns %{time_namelookup} connect %{time_connect} tls %{time_appconnect} first-byte %{time_starttransfer} total %{time_total}\n' <url>
# <access for this cluster>
sudo kubectl top pods -n opensource-tracker
sudo kubectl -n opensource-tracker get pods
sudo kubectl -n opensource-tracker logs deploy/opensource-tracker --tail=100
git log --since='2 hours ago' --oneline   # recent deploys: the roll-out commit "chore(deploy): roll out <sha>"
```

## Fix
1. Slow since a deploy: roll it back (revert the PR, or pin the previous tag in k8s/02-deployment.yaml).
2. A pod near its CPU or memory limit (`kubectl top pods`): raise the limits in k8s/02-deployment.yaml, or add replicas.
3. OOM kills or restarts at the same time: see oom-killed and pod-restarts.
4. github-rate-limited or store-write-failing in the same period: see those runbooks.
5. Slow for a page that rarely changes: cache it, or serve it from the leaderboard cache.

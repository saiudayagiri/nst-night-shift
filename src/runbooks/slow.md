## What it means
The site answers, but slowly.

## Check
```sh
curl -sS -o /dev/null -w '%{http_code} in %{time_total} s\n' <url>
# <access for this cluster>
sudo kubectl -n opensource-tracker top pod
sudo kubectl top node
```

## Fix
1. A rebuild of the cache running: wait. Do not start another one.
2. A pod near its memory or CPU limit: see oom-killed.
3. A node under load: look at `top` on the node.
4. A slow internet link of the control machine slows tunnel traffic: see tunnel-down.

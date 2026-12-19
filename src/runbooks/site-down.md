## What it means
The site does not answer (connection refused, DNS failure or timeout).

## Check
```sh
curl -sS -o /dev/null -w '%{http_code} in %{time_total} s\n' <url>
dig +short <host>
# <access for this cluster>
sudo kubectl -n opensource-tracker get pods,ingress
```

## Fix
1. A Cloudflare 530 or 1033 is a tunnel problem: see tunnel-down.
2. DNS wrong: fix the record in Cloudflare.
3. Pods not running: see deployment-degraded.

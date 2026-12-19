## What it means
The latest run of the GitHub Actions workflow that triggers the cache refresh failed. The issue gives the cause read from the job log.

## Check
```sh
gh run list --repo nst-sdc/Open-Source-Tracker-NST --workflow <name> --limit 10
gh run view <run id> --repo nst-sdc/Open-Source-Tracker-NST --log-failed
curl -sS -i https://os.nstsdc.org/api/refresh?period=all   # GET reads the cache age only
```

## Fix
1. Tunnel down (530, 1033): see tunnel-down.
2. 401 or 403: the CRON_SECRET in the repo's secrets does not match the app's. Set both to the same value.
3. Other 5xx: the app fails, see deployment-degraded and its logs.
4. Re-run: `gh run rerun <run id>`. Never POST /api/refresh?period=<dated period>: it takes the pod down.

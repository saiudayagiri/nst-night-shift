## What it means
The tracker's logs show GitHub turning its requests down for the rate limit, so a refresh cannot fetch new data.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker logs -l app=opensource-tracker --since=30m --tail=2000 | grep -ci 'rate limit'
gh api rate_limit --jq .resources   # with the token the tracker uses
```

The log lines can name people: do not paste them in the issue.

## Fix
1. Wait for the reset time shown by `rate_limit`. The next refresh recovers.
2. If it repeats, check that the tracker's GitHub token is set and valid, and that refreshes are not run more often than the CronJob schedule.

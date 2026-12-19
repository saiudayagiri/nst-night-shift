## What it means
The leaderboard cache of one period holds clearly fewer entries than one tick earlier.

## Check
```sh
curl -sS https://os.nstsdc.org/api/refresh?period=all   # GET: count and age
# <access for this cluster>
sudo kubectl -n opensource-tracker logs deploy/opensource-tracker --since=2h --tail=200
```

## Fix
1. A refresh that ended half-way (rate limit, store error) can leave a short cache: see github-rate-limited and store-write-failing.
2. Rebuild the cache from the admin panel, never POST /api/refresh?period=<dated period>.
3. If the count stays low, a query or data change is the cause: compare with the last deploy.

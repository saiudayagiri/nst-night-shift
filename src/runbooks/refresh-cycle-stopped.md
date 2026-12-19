## What it means
The CronJob that refreshes the tracker's caches is suspended or has no recent success, so the caches go stale.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker get cronjob
sudo kubectl -n opensource-tracker get jobs,pods -o wide
sudo kubectl -n opensource-tracker describe pod <newest job pod>   # the reason it fails
curl -sS https://os.nstsdc.org/api/refresh?period=all   # GET: reads cache age only
```

## Fix
1. Suspended: `sudo kubectl -n opensource-tracker patch cronjob <name> -p '{"spec":{"suspend":false}}'`.
2. ImagePullBackOff or Pending: see image-pull and pod-pending (the job's pod may sit on n8-n11).
3. Error exit: read the job pod's logs.
4. Stale cache: rebuild it from the admin panel. Never POST /api/refresh?period=<dated period>: it takes the pod down.

## What it means
No scheduled run of the refresh workflow has succeeded for a while. GitHub often delays scheduled workflows by hours, so this alone is not a fault.

## Check
```sh
gh run list --repo nst-sdc/Open-Source-Tracker-NST --workflow <name> --event schedule --limit 10
# <access for this cluster>
sudo kubectl -n opensource-tracker get cronjob
```

## Fix
The in-cluster CronJob is the reliable trigger. If it is healthy and the cache is fresh, do nothing. If not, see refresh-cycle-stopped.

## What it means
Within 45 minutes of a deploy the new pods crash-loop or are killed for memory, or the site (or the tracker's health) turned bad when it was fine before the deploy. The issue names the pull request that was deployed and the tag before it.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker get pods -o wide
sudo kubectl -n opensource-tracker logs deployment/opensource-tracker --previous --tail=50
curl -sS -i https://os.nstsdc.org/api/health
gh pr view <number> --repo nst-sdc/Open-Source-Tracker-NST
```

## Fix
Roll back first, then find the cause.
1. Revert the PR: `gh pr revert <number> --repo nst-sdc/Open-Source-Tracker-NST`, merge it, and let "Build, push and roll out" deploy the revert.
2. Faster: edit k8s/02-deployment.yaml on main and pin the previous tag (named in the issue). Fleet applies it within minutes.
3. Never POST /api/refresh?period=<dated period> to test: it takes the pod down. For stale data rebuild from the admin panel.

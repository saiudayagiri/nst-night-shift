## What it means
The workflow "Build, push and roll out" failed on the latest change to main. No new image was pushed and nothing was rolled out: the cluster still runs the previous version, and the merged change is not live.

## Check
```sh
gh run list --repo nst-sdc/Open-Source-Tracker-NST --workflow "Build, push and roll out" --branch main --limit 5
gh run view <run id> --repo nst-sdc/Open-Source-Tracker-NST --log-failed
```
The issue names the pull request that was merged.

## Fix
1. Build or test error from the merged code: fix forward with a small PR, or revert the PR (`gh pr revert <number> --repo nst-sdc/Open-Source-Tracker-NST`).
2. Docker Hub login or push error: check the repo's registry secrets, then re-run: `gh run rerun <run id> --repo nst-sdc/Open-Source-Tracker-NST`.
3. The issue closes by itself after the next successful run.

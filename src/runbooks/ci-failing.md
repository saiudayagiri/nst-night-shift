## What it means
The latest run of a workflow on the tracker repo's main branch failed.

## Check
```sh
gh run list --repo nst-sdc/Open-Source-Tracker-NST --branch main --limit 10
gh run view <run id> --repo nst-sdc/Open-Source-Tracker-NST --log-failed
```

## Fix
1. A flaky test or a network error: re-run with `gh run rerun <run id> --failed`.
2. A real failure: fix forward, or revert the PR that broke main.
3. If it is "Build, push and roll out", nothing is deployed until it passes.

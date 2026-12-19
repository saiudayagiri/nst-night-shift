## What it means
A pull request on the tracker repo has waited longer than the limit and nobody has reviewed it.

## Check
```sh
gh pr view <number> --repo nst-sdc/Open-Source-Tracker-NST
gh pr list --repo nst-sdc/Open-Source-Tracker-NST --search 'review:none draft:false sort:created-asc'
```

## Fix
Ask a maintainer to review it, or assign a reviewer. Close the PR if it is abandoned. The issue closes itself once it is reviewed.

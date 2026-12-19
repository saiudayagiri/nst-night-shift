## What it means
Several pull requests wait for a review. This one issue lists all of them.

## Check
```sh
gh pr list --repo nst-sdc/Open-Source-Tracker-NST --search 'review:none draft:false sort:created-asc'
```

## Fix
Review the oldest first, or assign reviewers. The list shrinks as PRs get reviewed.

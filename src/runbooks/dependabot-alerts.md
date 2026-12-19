## What it means
The tracker repo has open Dependabot alerts: a dependency has a known vulnerability.

## Check
```sh
gh api --method GET 'repos/nst-sdc/Open-Source-Tracker-NST/dependabot/alerts?state=open&per_page=100' --jq '.[] | [.security_advisory.severity, .dependency.package.name, .html_url] | @tsv'
gh pr list --repo nst-sdc/Open-Source-Tracker-NST --author 'app/dependabot'
```

## Fix
Merge the Dependabot PR for each alert after CI passes, starting with critical and high. If there is none, update the package by hand.

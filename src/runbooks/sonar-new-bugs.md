## What it means
SonarCloud lists open bugs or vulnerabilities on the main branch of a watched project. The detail shows the count and the first five as rule and file:line.

## Check
```sh
open "https://sonarcloud.io/project/issues?id=<project key>&resolved=false&types=BUG,VULNERABILITY"
```

## Fix
1. Open each issue, read its rule and fix the code, or mark a false positive in SonarCloud.
2. Hand a batch to the Fixer (`npm run fixer`) if the fixes are small and local.

## What it means
The SonarCloud quality gate of a watched project fails on its main branch: a condition such as coverage or new bugs is outside its limit. The failed conditions, with actual value and limit, are in the detail.

## Check
```sh
open "<project link from the detail>"   # the SonarCloud dashboard of the project and branch
```
Read the failed condition on the project page, then open its Issues or Measures tab.

## Fix
1. Fix the code behind the failed condition (bugs, vulnerabilities, missing tests), or hand it to the Fixer (`npm run fixer`), which opens a `night-shift-fix` PR.
2. If the limit is wrong for the project, change the gate in SonarCloud instead of the code.
3. The finding closes after 3 ticks with the gate passing.

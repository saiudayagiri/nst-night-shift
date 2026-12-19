## What it means
Runs that students started from the dashboard stopped since the last tick: a job failed or ran past its deadline, a container was OOMKilled, a pod was evicted or preempted, an app or workspace has no replica available, or its node went down. This issue shows counts per reason only. Student namespaces are never written here.

## Check
The detail per student is in `$DATA_DIR/private/user-runs-<date>.jsonl` on the control machine (and the admin webhook, when `USER_RUN_WEBHOOK_URL` is set). Each line has the reason and what to tell the student.
```sh
sudo kubectl get nodes
sudo kubectl get events -A --field-selector type=Warning --sort-by=.lastTimestamp | tail -n 30
```

## Fix
1. OOMKilled: the student gives the run more memory in the dashboard.
2. Job failed or deadline exceeded: read the logs, fix the job, use Run again.
3. Evicted, preempted or node down: use Run again; fix the node first if it is NotReady.
4. A burst of the same reason on one node points at the node, not at the students.

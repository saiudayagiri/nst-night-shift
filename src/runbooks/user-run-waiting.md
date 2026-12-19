## What it means
Runs that students started have been Pending for over 30 minutes. Typical reasons: a request for more GPUs than any machine has (each has one 24 GB card), a used-up quota, or no machine with free room. This issue shows counts per reason only. Student namespaces are never written here.

## Check
The detail per student is in `$DATA_DIR/private/user-runs-<date>.jsonl` on the control machine (and the admin webhook, when `USER_RUN_WEBHOOK_URL` is set).
```sh
sudo kubectl get nodes
sudo kubectl describe nodes | grep -A8 "Allocated resources"
```

## Fix
1. GPU: the student asks for at most 1 card.
2. Quota: the student stops an old run, or an admin raises the quota.
3. No room: wait for a run to finish, or ask for less.

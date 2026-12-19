## What it means
Night Shift could not read part of this cluster (often a permission or a timeout), so its checks there are incomplete.

## Check
```sh
# <access for this cluster>
sudo kubectl auth can-i list pods -A --as=<night-shift user>
sudo kubectl get --raw /readyz?verbose | tail -n 20
```

The issue's detail names what failed.

## Fix
1. A forbidden error: the Night Shift account needs the `view` role (read only) on that resource.
2. A timeout: the API server is loaded, see cluster-unreachable.

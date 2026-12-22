## What it means
A node reports DiskPressure, MemoryPressure or PIDPressure. The kubelet evicts pods from it and refuses new ones until the pressure is gone. Local-path volumes pin their pods to this node, so those workloads cannot move elsewhere: they stay down until the node recovers.

## Check
```sh
# <access for this cluster>
kubectl describe node <node>   # Conditions, Allocated resources and Events
```
On the node itself:
```sh
sudo du -xh --max-depth=2 /var/lib | sort -h | tail
```

## Fix
1. Disk: free space under `/var/lib` (old container images, `/var/lib/rancher`, logs, unused volumes), for example `sudo k3s crictl rmi --prune`.
2. Memory or PIDs: find the heavy pod with `kubectl top pods -A --sort-by=memory` and stop or limit it.
3. The condition clears a few minutes after usage drops below the kubelet's threshold. Evicted pods stay listed as Failed: delete them with `kubectl delete pod --field-selector=status.phase=Failed -A`.
4. Pods with local-path volumes only restart on this node, so check they came back after the pressure cleared.

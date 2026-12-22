## What it means
A pod was evicted from a node under disk, memory or PID pressure. It is a symptom of that node's `node-pressure` finding and clears with it.

## Check
```sh
# <access for this cluster>
kubectl describe node <node>   # Conditions
kubectl get pods -A --field-selector=status.phase=Failed | grep Evicted
```

## Fix
Fix the node first (see its Node under pressure issue). Then delete the evicted pods: `kubectl delete pod --field-selector=status.phase=Failed -A`. A pod with a local-path volume is pinned to the node and restarts only there.

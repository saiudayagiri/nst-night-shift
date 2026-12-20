## What it means
A node has been not Ready for more than 7 days. It will not come back by itself.

## Check
```sh
# <access for this cluster>
sudo kubectl get nodes -o wide
sudo kubectl describe node <node>   # Ready condition: since when, and why
```

## Fix
1. Try to bring it back: power, network, `sudo systemctl status k3s-agent` on the machine.
2. If it is gone for good, cordon it (`sudo kubectl cordon <node>`) and remove it from the cluster (`sudo kubectl delete node <node>` after you drained it or confirmed nothing needs it).
3. Pods stuck on other nodes are not caused by this node: look at their own issues.

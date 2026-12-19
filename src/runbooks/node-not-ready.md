## What it means
A node is not Ready. Its pods may be stopped and nothing new is scheduled on it.

## Check
```sh
# <access for this cluster>
sudo kubectl get nodes -o wide
sudo kubectl describe node <node>   # Conditions and Events
```

## Fix
1. Wait a few minutes: a node that is rebooting comes back by itself.
2. Check the machine: power, network, disk full (`df -h`), `sudo systemctl status k3s` (or `k3s-agent`).
3. Restart the service: `sudo systemctl restart k3s-agent`.
4. If the node stays down, cordon it (`sudo kubectl cordon <node>`) so pods land elsewhere, and fix the machine.

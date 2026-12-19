## What it means
The Kubernetes API of this cluster does not answer. Night Shift cannot see inside it, and its other findings there are unknown, not gone.

## Check
```sh
ping -c 3 <control node>
# <access for this cluster>
sudo systemctl status k3s
sudo kubectl get nodes
```

## Fix
1. SSH fails: the machine or its network is down. Check power and internet.
2. SSH works but kubectl does not: `sudo systemctl restart k3s`, then read `sudo journalctl -u k3s -n 100`.
3. Kubeconfig on the Night Shift machine is old or expired: fetch a fresh one.

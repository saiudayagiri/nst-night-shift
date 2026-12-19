## What it means
A pod is stuck in Pending: it was not scheduled, or it cannot start.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker describe pod <pod>   # Events at the bottom say why
sudo kubectl get nodes
sudo kubectl -n opensource-tracker get pvc
```

## Fix
1. "Insufficient cpu/memory": free resources or lower the pod's requests.
2. "node(s) not ready" or taints: see node-not-ready.
3. "unbound PersistentVolumeClaim": check the volume and storage class.
4. A pod that sits on nodes n8-n11 cannot reach Docker Hub: see image-pull.

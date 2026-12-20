## What it means
Pods on one node cannot mount their volumes (FailedMount / FailedAttachVolume), so they stay in ContainerCreating. Often a Longhorn device is still mounted on the node ("already mounted or mount point busy").

## Check
```sh
# <access for this cluster>
sudo kubectl -n <namespace> describe pod <pod>   # Events: FailedMount
sudo kubectl -n longhorn-system get volumes.longhorn.io
ssh nst-cluster   # then on the node: mount | grep longhorn ; ls /dev/longhorn
```

## Fix
1. In the Longhorn UI, detach the volume and let it attach again.
2. Or restart the pod, after you confirmed the volume is not in use by another pod or node.
3. If the same node keeps failing, check its disk and the Longhorn instance-manager pod there.

## What it means
A deploy was built and the roll-out commit ("chore(deploy): roll out <sha> [skip ci]") pinned the new image tag in k8s/02-deployment.yaml, but 15 minutes later the Deployment still runs the old tag. Rancher Fleet, which applies that file to the cluster, has not rolled it out. The issue shows Fleet's state and message when Night Shift could read them.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker get deployment opensource-tracker -o jsonpath='{.spec.template.spec.containers[*].image}{"\n"}'
sudo kubectl -n fleet-default get bundle,bundledeployment | grep opensource-tracker
sudo kubectl -n fleet-default describe bundle <bundle>   # Conditions: the message
```

## Fix
1. "invalid ownership metadata" (has happened before): the objects were once applied by hand. Add the Helm ownership labels and annotations Fleet names in the message, or delete the object so Fleet recreates it, then wait for the next sync.
2. Fleet agent not running: `sudo kubectl -n cattle-fleet-system get pods`, restart a pod that crash-loops.
3. As a stop-gap, apply the tag by hand: `sudo kubectl -n opensource-tracker set image deployment/opensource-tracker <container>=<image>:<tag>`; fix Fleet afterwards, or it will undo it.

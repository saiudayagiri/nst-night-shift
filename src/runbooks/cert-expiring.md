## What it means
A TLS certificate in the cluster is close to its expiry date, or past it. cert-manager should renew it.

## Check
```sh
# <access for this cluster>
sudo kubectl -n opensource-tracker get certificate,ingress
sudo kubectl -n opensource-tracker describe certificate <name>   # Events: renewal errors
sudo kubectl -n cert-manager logs deploy/cert-manager --tail=100
```

## Fix
1. A failing challenge (DNS or HTTP-01 not reachable) is the usual cause: fix routing, then wait for the retry.
2. Force a renewal: `cmctl renew <name> -n opensource-tracker`, or delete the Certificate's Secret so it is re-issued.

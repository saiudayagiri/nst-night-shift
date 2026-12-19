## What it means
The site's TLS certificate is close to its expiry date, or past it.

## Check
```sh
curl -sSvI https://<host> 2>&1 | grep -i 'expire date'
# <access for this cluster>
sudo kubectl -n opensource-tracker get certificate,ingress
```

## Fix
If the site is behind Cloudflare, the edge certificate is Cloudflare's: check the SSL/TLS page there. Otherwise see cert-expiring (cert-manager renewal).

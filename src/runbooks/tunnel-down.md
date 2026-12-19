## What it means
A Cloudflare tunnel is down. Sites behind it fail from outside with 530 or 1033, although the pods may be fine.

## Check
```sh
# <access for this cluster>
sudo systemctl status cloudflared          # if it runs on the host
sudo kubectl -n cloudflare get pods        # if it runs in the cluster (namespace may differ)
ping -c 3 1.1.1.1                          # does the machine have internet?
curl -sS -i https://os.nstsdc.org/api/health
```

## Fix
1. No internet on the machine: fix the network; the tunnel reconnects by itself.
2. Restart: `sudo systemctl restart cloudflared`, or `sudo kubectl -n cloudflare rollout restart deploy/cloudflared`.
3. Check the tunnel's state in the Cloudflare Zero Trust dashboard (Networks, Tunnels).

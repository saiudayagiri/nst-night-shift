## What it means
The pulse probe (a GET every 30 s) saw a site drop at least twice since the last tick, or stay down for 2 minutes or more in all. The tick's own probe may have found it up. Cloudflare tunnel drops of ~30 s (errors 1033 or 530) look like this. If cloudflared or coredns also restarted, the likely cause is the control machine losing internet.

## Check
```sh
# <access for this cluster>
ping -c 20 1.1.1.1                          # packet loss or gaps?
sudo journalctl -u cloudflared --since "1 hour ago" | grep -i -E "connection|retry|lost"
sudo kubectl -n kube-system get pods -l k8s-app=kube-dns      # restarts?
curl -sS -i https://cluster.airis.org.in | head -n 20
```
The samples are in `$DATA_DIR/pulse/<date>.jsonl`.

## Fix
1. Check the machine's network and uplink; the tunnel reconnects by itself once the internet is stable.
2. If cloudflared keeps failing to reconnect: `sudo systemctl restart cloudflared`.
3. Repeated drops: check the router, the ISP and the Cloudflare Zero Trust dashboard (Networks, Tunnels).

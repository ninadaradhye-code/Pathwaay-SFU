# Pathwaay SFU

A self-hosted replacement for Cloudflare Realtime SFU. It serves **the same HTTPS API** Kaenyon already uses with Cloudflare, so switching is a change of three environment variables in Kaenyon. [mediasoup](https://mediasoup.org) does the media forwarding.

| Cloudflare call | Supported |
|---|---|
| `POST /v1/apps/{appId}/sessions/new` | yes |
| `POST .../sessions/{id}/tracks/new`, `location: "local"` (publish, with the browser's offer) | yes |
| `POST .../sessions/{id}/tracks/new`, `location: "remote"` (subscribe, `simulcast.preferredRid`) | yes |
| `PUT .../sessions/{id}/renegotiate` | yes |
| `PUT .../sessions/{id}/tracks/close` with `force: true` | yes (without `force`: not supported; Kaenyon never uses it) |

Auth is `Authorization: Bearer <APP_TOKEN>`, like Cloudflare. Only Kaenyon's server holds the token; browsers never call this API, they only send media to the address in the SDP.

How it works, briefly: each session is one browser `RTCPeerConnection` and one mediasoup transport. The SFU translates browser SDP into mediasoup producers and consumers and back ([Src/sdp.js](Src/sdp.js), [Src/sessions.js](Src/sessions.js)). Sessions are spread over one mediasoup worker per CPU core; a track published on one worker is piped to the others on demand.

## Switch Kaenyon to this SFU

In Kaenyon's environment (Vercel → Settings → Environment Variables), then redeploy:

```
CF_REALTIME_API_ROOT=https://sfu.your-domain.com/v1/apps
CF_REALTIME_APP_ID=<APP_ID from the SFU's .env>
CF_REALTIME_APP_TOKEN=<APP_TOKEN from the SFU's .env>
```

To go back to Cloudflare, remove `CF_REALTIME_API_ROOT` and restore the Cloudflare id and token.

## Deploy on an Oracle Cloud VM (Ubuntu)

1. **VM**: Ampere A1 (ARM) with Ubuntu 22.04 or 24.04. 2 OCPU / 12 GB is a good start. Give it a reserved public IP.
2. **Firewall, in two places** (Oracle has both):
   - VCN → Security List → Ingress rules: TCP 80, TCP 443, and **UDP + TCP 40000–4000N** (N = number of CPU cores − 1).
   - On the VM itself:
     ```bash
     sudo iptables -I INPUT -p tcp -m multiport --dports 80,443 -j ACCEPT
     sudo iptables -I INPUT -p udp --dport 40000:40015 -j ACCEPT
     sudo iptables -I INPUT -p tcp --dport 40000:40015 -j ACCEPT
     sudo netfilter-persistent save
     ```
3. **Install** Node.js 22 LTS, build tools (`sudo apt install -y build-essential python3 python3-pip`; mediasoup compiles its worker if no prebuilt one matches the VM) and the app:
   ```bash
   git clone https://github.com/ninadaradhye-code/Pathwaay-SFU.git && cd Pathwaay-SFU
   npm ci --omit=dev
   cp .env.example .env   # set APP_TOKEN and ANNOUNCED_IP=<the VM's public IP>
   ```
4. **HTTPS** with [Caddy](https://caddyserver.com) (automatic certificates). Point a DNS name at the VM, then `/etc/caddy/Caddyfile`:
   ```
   sfu.your-domain.com {
     reverse_proxy 127.0.0.1:3000
   }
   ```
5. **Keep it running** with systemd, `/etc/systemd/system/pathwaay-sfu.service`:
   ```ini
   [Unit]
   Description=Pathwaay SFU
   After=network.target

   [Service]
   WorkingDirectory=/home/ubuntu/Pathwaay-SFU
   ExecStart=/usr/bin/node Src/server.js
   Restart=always
   User=ubuntu
   LimitNOFILE=65536

   [Install]
   WantedBy=multi-user.target
   ```
   `sudo systemctl enable --now pathwaay-sfu`, logs with `journalctl -u pathwaay-sfu -f`.
6. **Check**: `curl https://sfu.your-domain.com/` returns `{"status":"ok",...}`.

Before switching every student over, test with real phones on mobile data and on college Wi-Fi, and run a load test with the number of students you expect at once.

## Test on your LAN (PC + phone)

1. Copy `.env.example` to `.env`; set `APP_TOKEN` and `ANNOUNCED_IP` to the PC's Wi-Fi IPv4 address.
2. Phones need HTTPS for the camera. Install [mkcert](https://github.com/FiloSottile/mkcert), run `mkcert -install`, then in the project root:
   ```powershell
   New-Item -ItemType Directory -Force certs
   mkcert -key-file certs/lan-key.pem -cert-file certs/lan.pem localhost 127.0.0.1 ::1 <YOUR_LAN_IP>
   ```
   On the phone, install and trust the root CA from `mkcert -CAROOT` (Android: as a **CA certificate**; iPhone: install the profile, then enable full trust in **Settings > General > About > Certificate Trust Settings**).
3. Run, in two terminals:
   ```powershell
   npm start
   ```
   ```powershell
   cd test-client
   npm install
   npm run dev:https
   ```
4. Open `https://localhost:5173/` on the PC and `https://<YOUR_LAN_IP>:5173/` on the phone, and join the same room.

Allow Node.js through Windows Defender Firewall on **Private** networks for TCP `5173` and UDP/TCP `40000` upward (one port per CPU core). The phone and PC must be on the same Wi-Fi with client/AP isolation off.

The test page makes the same calls Kaenyon makes. Its Vite dev server plays the part of Kaenyon's server: it adds the token to requests, so the token never reaches the browser.

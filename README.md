# Pathwaay SFU local LAN test

This project keeps mediasoup as the SFU. Browser media is sent to the SFU on UDP (preferred) or TCP ports `40000-49999`; participants do not establish full-mesh peer connections.

## One-time Windows HTTPS setup

1. Install [mkcert](https://github.com/FiloSottile/mkcert) and run `mkcert -install` in PowerShell.
2. Copy `.env.example` to `.env` and set `LAN_IP` to the Wi-Fi IPv4 address shown by `ipconfig` (for example, `192.168.29.89`).
3. In the project root run:

   ```powershell
   New-Item -ItemType Directory -Force certs
   mkcert -key-file certs/lan-key.pem -cert-file certs/lan.pem localhost 127.0.0.1 ::1 <YOUR_LAN_IP>
   ```

4. On the phone, install and trust the root CA file printed by `mkcert -CAROOT`. Copy its `rootCA.pem` to the phone. Android requires installing it as a **CA certificate**; iPhone requires installing the profile and enabling full trust in **Settings > General > About > Certificate Trust Settings**.

The certificate is deliberately ignored by Git. If the PC LAN IP changes, update `.env` and regenerate the certificate using the new address.

## Run

Open two PowerShell terminals in the project root.

```powershell
# Terminal 1
npm run start:https
```

```powershell
# Terminal 2
cd test-client
npm run dev:https
```

Open `https://localhost:5173/` on the PC and `https://<YOUR_LAN_IP>:5173/` on the phone. Use the same room ID on both.

Allow Node.js through Windows Defender Firewall on **Private** networks for TCP ports `3000` and `5173`, and UDP/TCP ports `40000-49999`. The phone and PC must be on the same Wi-Fi, with client/AP isolation disabled.

For desktop-only HTTP development, use `npm start` and `cd test-client; npm run dev`. Phone camera/microphone will not work with that mode.

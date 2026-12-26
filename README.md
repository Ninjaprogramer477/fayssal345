# Drop — Personal Clipboard & File Transfer

A lightweight, zero-dependency, single-user web app for instantly sharing text, links, code snippets, and files between your PC and phone over WebSockets.

- **Zero dependencies** — pure Node.js (`>= 16`), no `npm install` needed
- **Instant real-time sync** — custom RFC 6455 WebSocket server with auto-reconnect
- **Direct file streaming** — drag-and-drop, click to browse, or `Ctrl+V` paste screenshots with live progress bar and cancel support (APKs, ZIPs, PDFs, images, videos, anything)
- **Dark-mode responsive UI** — clean desktop 2-column & mobile single-column layout with one-click Copy (works even over plain HTTP LAN), image lightbox preview, Download, Delete, and two-tap Clear All
- **Persistent history** — stored locally in `./data/` across restarts

---

## Quick Start (Local Network / Wi-Fi)

Make sure **Node.js 16+** is installed, then run:

```bash
cd "c:\Users\chama\3D Objects\2027\send msg"
node server.js
```

You will see something like:

```text
  Drop — Personal Clipboard & File Transfer
  -----------------------------------------
  Local:   http://localhost:3000
  Network: http://192.168.1.42:3000  (Wi-Fi)
  Uploads: ...\data\uploads  (max 2048 MB / file)
```

1. Open the **Local** URL (`http://localhost:3000`) on your PC.
2. Open the **Network** URL (also available via the **Connect** button in the top bar) on your phone connected to the same Wi-Fi.
3. Optional: tap **Add to Home Screen** on your phone browser for an app-like experience.

> **Windows Firewall tip:** If your phone cannot reach the Network URL, allow TCP port `3000` on your **Private** network once (run PowerShell as Administrator):
>
> ```powershell
> New-NetFirewallRule -DisplayName "Drop Clipboard 3000" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3000 -Profile Private
> ```

---

## Configuration (Optional)

All settings use environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `HOST` | `0.0.0.0` | Network interface (`127.0.0.1` for local-only) |
| `MAX_FILE_SIZE_MB` | `2048` | Max file size in MB (`0` = unlimited) |
| `DATA_DIR` | `./data` | Where `history.json` and uploaded files are saved |

**PowerShell example (custom port & unlimited file size):**

```powershell
$env:PORT=8080; $env:MAX_FILE_SIZE_MB=0; node server.js
```

**macOS / Linux / Termux example:**

```bash
PORT=8080 MAX_FILE_SIZE_MB=0 node server.js
```

---

## Easy Hosting Options

### 1. Access outside your Wi-Fi privately (Tailscale — recommended)
Install [Tailscale](https://tailscale.com) on both PC and phone, start `node server.js`, and open `http://<pc-tailscale-ip>:3000` from anywhere.

### 2. Free/cheap temporary public URL (Cloudflare Tunnel)
```bash
cloudflared tunnel --url http://localhost:3000
```

### 3. Host 24/7 on a VPS or PaaS (Render / Railway / Fly.io)
Because there are zero dependencies and `package.json` includes `"start": "node server.js"`, most hosts run it out of the box:

- **Build command:** *(leave blank)*
- **Start command:** `npm start`
- **Env:** set `DATA_DIR` to a persistent disk mount path if you want uploaded files to survive redeploys.

> **Note:** By design, there is no login screen or encryption. Run it on your trusted home Wi-Fi, Tailscale, or a private URL you don't share.

---

## Terminal Upload Shortcut (Optional)

```bash
# Send text
curl -X POST http://localhost:3000/api/text \
  -H "Content-Type: application/json" \
  -d '{"content":"Hello from terminal"}'

# Upload a file
curl -X POST http://localhost:3000/api/upload \
  -H "X-Filename: app.apk" \
  --data-binary "@app.apk"
```

---

## Storage & Reset

- History metadata: `data/history.json`
- Uploaded files: `data/uploads/`
- Use **Clear All** in the UI (click twice to confirm) to wipe both history and uploaded files, or stop the server and delete the `data/` folder.

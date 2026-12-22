<div align="center">

# WarpDrop

Fast, zero-friction photo, file, and text transfer between phone and computer.  
Powered by **WebRTC P2P** with automatic **WebSocket Binary Relay**, **QR Code**, and **CircleCode**.

**`#PrivacyFirst`** — No accounts. No database. No cloud file storage. Ephemeral rooms only.

**[English](README.md)** • **[ภาษาไทย](README.th.md)** • **[日本語](README.ja.md)**  
**[Live Web App: warpdrop.minta1234.com](https://warpdrop.minta1234.com)** • **[Download Latest Release (v1.3.0)](https://github.com/Minta1234/WarpDrop/releases/latest)**

</div>

---

## Features (v1.3.0)

- **Zero-Config Smart Route Probing**: On connection, WarpDrop silently runs a `96 KB` (`450 ms`) WebRTC speed probe. Fast LAN uses direct `16 KB`-framed **P2P**; throttled/VPN UDP automatically locks **both** devices onto fast `128 KB` **Encrypted TCP Relay** from byte 1 — no manual toggle needed.

- **Post-Quantum Hybrid E2EE (`ML-KEM-768 + X25519 + AES-256-GCM`)**: Every peer session derives an ephemeral 256-bit key via **NIST FIPS 203 `ML-KEM-768` + `X25519` + `HKDF-SHA-256`**. Control messages (filenames, sizes, text) and every `64 KB` file chunk are encrypted with **`AES-256-GCM`** + per-chunk sequence AAD and anti-truncation verification (`PQ` badge shown beside connected devices; works on HTTPS and plain HTTP LAN via `@noble/ciphers` fallback).

- **`#PrivacyFirst` Architecture**: Zero login, zero tracking, zero server-side file storage. Files stream directly peer-to-peer over **WebRTC DataChannel** (`64 KB` chunks with flow control), falling back automatically to **WebSocket Binary Relay** behind strict NAT/CGNAT.
- **Low-RAM Edition (Tauri v2 + Go + OPFS)**: Lightweight **~4 MB Rust/Tauri v2** desktop shell paired with a **~7 MB Go** Personal server and **OPFS (Origin Private File System)** disk streaming for files `>= 16 MB`, keeping RAM usage minimal even on large transfers.
- **`Public | Personal` Mode Switch**: Switch seamlessly between the 24/7 public Cloudflare Worker (`warpdrop.minta1234.com`) and your own self-hosted Personal server with an automatic `cloudflared` HTTPS Quick Tunnel.
- **2-Stage Production Readiness Gate**: Personal-mode tunnels verify **Cloudflare `1.1.1.1` DoH DNS → System DNS `/api/health` (`200 OK`) → WebSocket `/ws` (`101 Switching Protocols`)** before showing the link and QR Code, preventing local `NXDOMAIN` cache poisoning.
- **Room Security (Host Kick & Ban)**: The room creator (`hostId`) can **Kick** unwanted devices. Kicked devices are moved to a fresh room and blocked from auto-rejoining the old room (enforced across Go, Node.js, and Cloudflare Durable Objects).
- **Per-Item Delete (`×`) & Clear**: Delete individual files or messages from the Transfers list at any time, immediately freeing Blob URL RAM and OPFS temp files.
- **QR Code + Fast CircleCode (Rust WASM)**: Switch between standard **QR Code** (`BarcodeDetector` + `jsQR`) and **CircleCode** (`LonCle` / `Circle` via `@axphia/circlecode`), decoded in a Web Worker using a `68 KB` Rust WASM scanner.
- **In-App Auto-Updater**: One-click download & install inside the app for **Windows** (Setup/Portable) and **Android** (native Capacitor `ApkUpdater` plugin with progress percentage and automatic system installer launch).
- **Send Anything**: Mobile camera snapshots, multi-file drag & drop, `Ctrl+V` clipboard images, text/links with one-click copy, and **Auto-download** toggle.

## Downloads (GitHub Releases)

Grab ready-to-use binaries from the [Releases page](https://github.com/Minta1234/WarpDrop/releases/latest) — built automatically by [`.github/workflows/build.yml`](.github/workflows/build.yml):

| Platform | File | Notes |
|---|---|---|
| **Windows (Low-RAM)** | `WarpDrop-<version>-win-x64-lowram-setup.exe` / `portable.zip` | **Recommended** — Tauri v2 + Go (~11 MB), ultra-low RAM |
| **Windows (Electron)** | `WarpDrop-<version>-win-x64-setup.exe` / `portable.exe` | Classic Electron installer & portable builds |
| **Linux (Low-RAM)** | `WarpDrop-<version>-linux-x64-lowram.tar.gz` | Tauri v2 + Go, ultra-low RAM |
| **Linux (Electron)** | `WarpDrop-<version>-linux-x64.AppImage` / `.deb` | Classic Electron packages |
| **macOS** | `WarpDrop-<version>-mac-arm64.dmg` / `x64.dmg` / `.zip` | Apple Silicon & Intel |
| **Android** | `WarpDrop-android.apk` | Sideload-ready with in-app APK auto-updater |
| **iOS** | `WarpDrop-ios-unsigned.ipa` | Install via AltStore / Sideloadly or sign in Xcode |

## Quick Start

### 1. Instant Public HTTPS (No Login Required)
Open a public `https://` link over the internet with live mobile camera scanning **without creating any account**:

```bash
npm install
npm run public
```
Uses `cloudflared` Quick Tunnel (`https://*.trycloudflare.com`) if installed (recommended), or built-in `ssh` via `localhost.run` (`https://*.lhr.life`).

### 2. Local Network (LAN / Same Wi-Fi)
```bash
npm install
npm start
```
Open `http://localhost:3000` on your PC. A LAN URL (`http://192.168.x.x:3000/join/XXXXXX`) and QR/CircleCode appear automatically.

### 3. Go Personal Server (Low-RAM Backend)
```bash
npm run server:go   # run directly with Go
npm run build:go    # build dist-go/warpdrop-server.exe
```
Defaults to port `3000` (set `PORT=0` to let the OS pick a free port automatically, which the Tauri desktop app does).

### 4. Low-RAM Desktop App (Tauri v2 + Rust)
```bash
npm run tauri:check
cargo build --release --manifest-path src-tauri/Cargo.toml
```
Place `warpdrop.exe`, `warpdrop-server.exe`, and `public/` in the same folder to run portably.

### 5. Electron Desktop App (Windows, Linux & macOS)
```bash
npm install --no-save electron electron-builder
npm run desktop        # connects to https://warpdrop.minta1234.com
npm run desktop:self   # self-hosted mode + auto public HTTPS tunnel
```
Build locally:
```bash
npm run build:win
npm run build:linux
npm run build:mac
```

### 6. Permanent 24/7 Hosting — Cloudflare Workers (Free Account)
```bash
npx wrangler login
npm run cf:dev     # test locally
npm run cf:deploy  # deploy to https://warpdrop.<your-subdomain>.workers.dev
```

### 7. Automated Builds & Releases via GitHub Actions
Push a version tag to build all 7 platform targets and publish a GitHub Release automatically:
```bash
git tag v1.2.0
git push origin v1.2.0
```
Or run manually from **Actions** → **Build Desktop & Mobile Apps** → **Run workflow**.

> **Note on unsigned mobile apps**  
> - **Android**: Allow **"Install unknown apps"** once to install `WarpDrop-android.apk` and use the in-app auto-updater.  
> - **iOS**: Install the unsigned `.ipa` with AltStore or Sideloadly, or open in Xcode (`npx cap add ios && npx cap open ios`) to sign with your Apple Developer account.

## License
[MIT](LICENSE)

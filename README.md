<div align="center">

# WarpDrop

Fast, zero-friction photo, file, and text transfer between phone and computer.  
Powered by **WebRTC P2P** with automatic **WebSocket Binary Relay**, **QR Code**, and **CircleCode**.

**[English](README.md)** • **[ภาษาไทย](README.th.md)** • **[日本語](README.ja.md)**  
**[Live Web App: warpdrop.minta1234.com](https://warpdrop.minta1234.com)**

</div>

---

## Features
- **Fastest Transfer**: Direct **WebRTC DataChannel (P2P)** streaming in `64 KB` chunks with flow control, plus automatic **WebSocket Binary Relay** fallback behind strict NAT/CGNAT.
- **QR Code + CircleCode**: Switch between standard **QR Code** (scannable with any phone camera) and **CircleCode** (`LonCle` / `Circle` via `@axphia/circlecode`).
- **Dual Camera Scanner**: Built-in scanner reads **both** QR Code (`BarcodeDetector` + `jsQR`) and CircleCode (`scanImageData`) from live camera or captured/uploaded photos.
- **Send Anything**: Mobile camera snapshots, multi-file drag & drop, `Ctrl+V` clipboard images, and text/links with one-click copy.
- **Auto-Download**: Toggle automatic saving on your PC so phone photos land in Downloads immediately.
- **Multi-Platform**: Local LAN, zero-login public HTTPS tunnel, **Cloudflare Workers**, PWA, Desktop App (Windows/macOS), and Mobile App (Android `.apk` / iOS `.ipa`).

## Quick Start

### 1. Instant Public HTTPS (No Login Required)
Want a public `https://` link that works over the internet and enables live mobile camera scanning **without creating any account**?

```bash
npm install
npm run public
```
This starts WarpDrop locally and opens a free **no-login HTTPS tunnel** via:
1. `cloudflared` Quick Tunnel (`https://*.trycloudflare.com`) if installed (recommended), or
2. `ssh` via `localhost.run` (`https://*.lhr.life`) built into Windows 10/11, macOS, and Linux.

> **Tip**: For permanent 24/7 hosting without keeping your PC on, deploy to Cloudflare Workers (below — requires a free account).

### 2. Local Network (LAN / Same Wi-Fi)
```bash
npm install
npm start
```
Open `http://localhost:3000` on your PC. A LAN URL (`http://192.168.x.x:3000/join/XXXXXX`) and QR/CircleCode will appear automatically.

### 3. Permanent Public Hosting — Cloudflare Workers (Free Account)
```bash
npx wrangler login
npm run cf:dev     # test locally
npm run cf:deploy  # deploy to https://warpdrop.<your-subdomain>.workers.dev
```

### 4. Desktop App (Windows & macOS)
Run locally (connects to production `https://warpdrop.minta1234.com`):
```bash
npm install --no-save electron electron-builder
npm run desktop
```
Run the **Self-Hosted Edition** (runs the built-in server + auto public HTTPS tunnel on your own PC):
```bash
npm run desktop:self
```
Or point the Desktop App to your own Cloudflare / custom server URL:
```bash
WARPDROP_URL=https://warpdrop.<your-subdomain>.workers.dev npm run desktop
```
Build installers locally:
```bash
npm run build:win   # Windows .exe (NSIS installer & portable)
npm run build:mac   # macOS .dmg & .zip (arm64 + x64)
```

### 5. Automated Builds via GitHub Actions
The workflow [`.github/workflows/build.yml`](.github/workflows/build.yml) automatically builds:
- **Windows**: `WarpDrop-<version>-win-x64.exe` (NSIS installer & portable)
- **macOS**: `WarpDrop-<version>-mac-arm64.dmg` / `x64.dmg` / `.zip`
- **Android**: `WarpDrop-android.apk` (ready to sideload)
- **iOS**: `WarpDrop-ios-unsigned.ipa` (install via AltStore / Sideloadly or sign in Xcode)

Push a version tag to build and create a GitHub Release automatically:
```bash
git tag v1.0.0
git push origin v1.0.0
```
Or run it manually from **Actions** → **Build Desktop & Mobile Apps** → **Run workflow**.

> **Note on unsigned mobile apps**  
> - **Android**: Allow "Install from unknown sources" to install `WarpDrop-android.apk`.  
> - **iOS**: Install the unsigned `.ipa` with AltStore or Sideloadly, or open in Xcode (`npx cap add ios && npx cap open ios`) to sign with your Apple Developer account.

## License
[MIT](LICENSE)

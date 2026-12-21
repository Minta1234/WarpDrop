<div align="center">

# WarpDrop

Fast, zero-friction photo, file, and text transfer between phone and computer.  
Powered by **WebRTC P2P** with automatic **WebSocket Binary Relay**, **QR Code**, and **CircleCode**.

**[English](#english)** • **[ภาษาไทย](#ภาษาไทย)** • **[日本語](#日本語)**

</div>

---

<a id="english"></a>
## English

### Features
- **Fastest Transfer**: Direct **WebRTC DataChannel (P2P)** streaming in `64 KB` chunks with flow control, plus automatic **WebSocket Binary Relay** fallback when behind strict NAT/CGNAT.
- **QR Code + CircleCode**: Switch between standard **QR Code** (scannable with any phone camera) and **CircleCode** (`LonCle` / `Circle` styles via `@axphia/circlecode`).
- **Dual Camera Scanner**: Built-in scanner reads **both** QR Code (`BarcodeDetector` + `jsQR`) and CircleCode (`scanImageData`) from live camera or uploaded/captured photos.
- **Send Anything**: Photos straight from mobile camera, multiple files via drag & drop, `Ctrl+V` clipboard images, and text/links with one-click copy.
- **Auto-Download**: Toggle automatic saving on your PC so phone snapshots land in Downloads immediately.
- **Runs Everywhere**:
  - Local Network (LAN) via Node.js
  - Public HTTPS on **Cloudflare Workers + Durable Objects**
  - **Web App / PWA** (installable on desktop and mobile)
  - **Desktop App** for Windows (`.exe`) and macOS (`.dmg` / `.zip`) via Electron
  - **Mobile App** for Android (`.apk`) and iOS (unsigned `.ipa`) via Capacitor

### Quick Start

#### 1. Local Network (LAN / Same Wi-Fi)
```bash
npm install
npm start
```
Open `http://localhost:3000` on your PC. A LAN link (`http://192.168.x.x:3000/join/XXXXXX`) and QR/CircleCode will appear automatically.

#### 2. Cloudflare Workers (Public HTTPS — Works Anywhere + Live Camera)
Mobile browsers require HTTPS for live camera scanning and PWA installation. Deploy straight to Cloudflare:
```bash
npx wrangler login
npm run cf:dev     # test locally
npm run cf:deploy  # deploy to https://warpdrop.<your-subdomain>.workers.dev
```
Or expose your local server temporarily without deploying:
```bash
cloudflared tunnel --url http://localhost:3000
```

#### 3. Desktop App (Windows & macOS)
Run locally:
```bash
npm install --no-save electron electron-builder
npm run desktop
```
Point the Desktop App directly to your Cloudflare server:
```bash
WARPDROP_URL=https://warpdrop.<your-subdomain>.workers.dev npm run desktop
```
Build installers locally:
```bash
npm run build:win   # Windows .exe (installer & portable)
npm run build:mac   # macOS .dmg & .zip (arm64 + x64)
```

#### 4. Automated Builds via GitHub Actions
The included workflow [`.github/workflows/build.yml`](.github/workflows/build.yml) automatically builds:
- **Windows**: `WarpDrop-<version>-win-x64.exe` (NSIS installer & portable)
- **macOS**: `WarpDrop-<version>-mac-arm64.dmg` / `x64.dmg` / `.zip`
- **Android**: `WarpDrop-android.apk` (ready to sideload)
- **iOS**: `WarpDrop-ios-unsigned.ipa` (install via AltStore / Sideloadly / TestFlight signing)

To trigger a build and publish a GitHub Release:
```bash
git tag v1.0.0
git push origin v1.0.0
```
You can also run it manually from the **Actions** tab → **Build Desktop & Mobile Apps** → **Run workflow**.

> **Note on unsigned mobile apps**:  
> - **Android**: Allow "Install from unknown sources" to install `WarpDrop-android.apk`.  
> - **iOS**: Unsigned `.ipa` can be installed using AltStore, Sideloadly, or signed with your own Apple Developer certificate in Xcode (`npx cap add ios && npx cap open ios`).

---

<a id="ภาษาไทย"></a>
## ภาษาไทย

### ฟีเจอร์หลัก
- **ส่งไฟล์เร็วที่สุด**: ส่งตรงแบบ **WebRTC DataChannel (P2P)** แบ่ง chunk `64 KB` พร้อม flow control และสลับไปใช้ **WebSocket Binary Relay** อัตโนมัติเมื่อเครือข่ายติด Firewall หรือ CGNAT
- **รองรับทั้ง QR Code และ CircleCode**: เลือกใช้ **QR Code** (สแกนด้วยกล้องมือถือได้ทุกเครื่อง) หรือ **CircleCode** (`LonCle` / `Circle` จาก `@axphia/circlecode`) ได้ทันที
- **ตัวสแกนคู่ (Dual Scanner)**: อ่านได้ทั้ง **QR Code** (`BarcodeDetector` + `jsQR`) และ **CircleCode** (`scanImageData`) ทั้งจากกล้องสดและจากปุ่ม **"ถ่ายรูป / เลือกรูปสแกน"**
- **ส่งได้ทุกอย่าง**: ถ่ายรูปจากกล้องมือถือส่งทันที, ลากไฟล์หลายไฟล์พร้อมกัน, กด `Ctrl+V` วางรูปจากคลิปบอร์ด, และส่งข้อความ/ลิงก์พร้อมปุ่มคัดลอก
- **บันทึกอัตโนมัติ**: เปิดสวิตช์บนคอม เพื่อให้รูปและไฟล์ที่ส่งจากมือถือบันทึกลงเครื่องทันที
- **ใช้งานได้ทุกรูปแบบ**: LAN ในบ้าน, **Cloudflare Workers** (HTTPS สาธารณะ), PWA, Desktop App (Windows/macOS), และ Mobile App (Android `.apk` / iOS `.ipa`)

### วิธีใช้งาน

#### 1. ใช้งานในวง LAN (Wi-Fi เดียวกัน)
```bash
npm install
npm start
```
เปิด `http://localhost:3000` บนคอม ระบบจะแสดงลิงก์ LAN และ QR Code / CircleCode ให้มือถือสแกนทันที

#### 2. รันบน Cloudflare Workers (Public HTTPS — ใช้ได้จากทุกที่)
เบราว์เซอร์บนมือถือบังคับใช้ **HTTPS** เพื่อเปิดกล้องสดและติดตั้ง PWA:
```bash
npx wrangler login
npm run cf:dev     # ทดสอบในเครื่อง
npm run cf:deploy  # deploy ขึ้น https://warpdrop.<your-subdomain>.workers.dev
```
หรือเปิด Tunnel ชั่วคราวจากเครื่องตัวเอง:
```bash
cloudflared tunnel --url http://localhost:3000
```

#### 3. แอป Desktop (Windows & macOS)
รันโดยตรง:
```bash
npm install --no-save electron electron-builder
npm run desktop
```
เชื่อมต่อกับเซิร์ฟเวอร์ Cloudflare โดยตรง:
```bash
WARPDROP_URL=https://warpdrop.<your-subdomain>.workers.dev npm run desktop
```
Build ตัวติดตั้งในเครื่อง:
```bash
npm run build:win   # Windows .exe (installer + portable)
npm run build:mac   # macOS .dmg + .zip (arm64 + x64)
```

#### 4. Build อัตโนมัติด้วย GitHub Actions
ไฟล์ [`.github/workflows/build.yml`](.github/workflows/build.yml) จะ build ให้ครบทุกแพลตฟอร์มอัตโนมัติ:
- **Windows**: `WarpDrop-<version>-win-x64.exe` (ตัวติดตั้ง NSIS และ portable)
- **macOS**: `WarpDrop-<version>-mac-arm64.dmg` / `x64.dmg` / `.zip`
- **Android**: `WarpDrop-android.apk` (ติดตั้งลงเครื่อง Android ได้เลย)
- **iOS**: `WarpDrop-ios-unsigned.ipa` (นำไป sign/sideload ผ่าน AltStore หรือ Sideloadly)

สั่ง build และสร้าง GitHub Release อัตโนมัติด้วยการ push tag:
```bash
git tag v1.0.0
git push origin v1.0.0
```
หรือกดรันเองได้ที่แท็บ **Actions** → **Build Desktop & Mobile Apps** → **Run workflow**

---

<a id="日本語"></a>
## 日本語

### 主な機能
- **最速ファイル転送**: `64 KB` チャンクとフロー制御を備えた **WebRTC DataChannel (P2P)** 直接送信に対応。NAT/CGNAT 環境では自動的に **WebSocket バイナリリレー** に切り替わります。
- **QR Code & CircleCode 対応**: どのスマホカメラでも読める標準 **QR Code** と、`@axphia/circlecode` による **CircleCode**（`LonCle` / `Circle`）をワンタップで切替可能。
- **デュアルスキャナー**: ライブカメラおよび写真アップロードの両方で **QR Code**（`BarcodeDetector` + `jsQR`）と **CircleCode**（`scanImageData`）を自動判別して読み取ります。
- **あらゆるデータを送信**: スマホカメラ撮影送信、複数ファイルドラッグ&ドロップ、`Ctrl+V` 画像貼り付け、テキスト/URL 共有（ワンクリックコピー）。
- **自動ダウンロード**: PC 側で有効にすると、スマホから届いたファイルを即座に保存します。
- **マルチプラットフォーム**: LAN、**Cloudflare Workers**、PWA、Desktop（Windows/macOS）、Mobile（Android `.apk` / iOS `.ipa`）。

### クイックスタート

#### 1. ローカルネットワーク (LAN / 同一 Wi-Fi)
```bash
npm install
npm start
```
PC で `http://localhost:3000` を開くと、LAN 用 URL と QR/CircleCode が表示されます。

#### 2. Cloudflare Workers (公開 HTTPS — 外出先からも利用可能)
スマホブラウザでライブカメラや PWA を使うには HTTPS が必要です。
```bash
npx wrangler login
npm run cf:dev     # ローカル検証
npm run cf:deploy  # https://warpdrop.<your-subdomain>.workers.dev へデプロイ
```
デプロイせずに一時的に公開する場合:
```bash
cloudflared tunnel --url http://localhost:3000
```

#### 3. デスクトップアプリ (Windows & macOS)
起動:
```bash
npm install --no-save electron electron-builder
npm run desktop
```
Cloudflare サーバーへ直接接続:
```bash
WARPDROP_URL=https://warpdrop.<your-subdomain>.workers.dev npm run desktop
```
ローカルビルド:
```bash
npm run build:win   # Windows .exe (NSIS / portable)
npm run build:mac   # macOS .dmg / .zip (arm64 + x64)
```

#### 4. GitHub Actions による自動ビルド
[`.github/workflows/build.yml`](.github/workflows/build.yml) により、以下を自動ビルド・配布できます:
- **Windows**: `WarpDrop-<version>-win-x64.exe`
- **macOS**: `WarpDrop-<version>-mac-arm64.dmg` / `x64.dmg` / `.zip`
- **Android**: `WarpDrop-android.apk`（そのまま sideload 可能）
- **iOS**: `WarpDrop-ios-unsigned.ipa`（AltStore / Sideloadly 等でインストール可能）

タグをプッシュするとビルドと GitHub Release の作成が自動で実行されます:
```bash
git tag v1.0.0
git push origin v1.0.0
```
GitHub の **Actions** タブ → **Build Desktop & Mobile Apps** → **Run workflow** から手動実行も可能です。

---

## License
MIT

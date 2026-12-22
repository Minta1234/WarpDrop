<div align="center">

# WarpDrop

ส่งรูปภาพ ไฟล์ทุกประเภท และข้อความระหว่างมือถือกับคอมพิวเตอร์แบบเร็วที่สุด  
ขับเคลื่อนด้วย **WebRTC P2P** พร้อม **WebSocket Binary Relay**, **QR Code** และ **CircleCode**

**`#PrivacyFirst`** — ไม่ต้องสมัครสมาชิก ไม่มีฐานข้อมูล ไม่เก็บไฟล์บนคลาวด์ ห้องแชร์ชั่วคราวเท่านั้น

**[English](README.md)** • **[ภาษาไทย](README.th.md)** • **[日本語](README.ja.md)**  
**[ใช้งานผ่านเว็บได้ทันที: warpdrop.minta1234.com](https://warpdrop.minta1234.com)** • **[ดาวน์โหลดเวอร์ชันล่าสุด (v1.3.0)](https://github.com/Minta1234/WarpDrop/releases/latest)**

</div>

---

## ฟีเจอร์หลัก (v1.3.0)

- **Zero-Config Smart Route Probing**: ทดสอบความเร็วเส้นทางอัตโนมัติในพื้นหลัง (`96 KB` / `450 ms`) ทันทีที่เชื่อมต่อ — วง LAN เร็วใช้ **P2P (`16 KB`)** ถ้าติด VPN/UDP ช้าจะสลับทั้งสองเครื่องเป็น **Encrypted TCP Relay (`128 KB`)** ตั้งแต่ไฟล์แรกโดยไม่ต้องกดปุ่มใดๆ

- **การเข้ารหัสและคุ้มครองไฟล์ระดับโพสต์ควอนตัม (`ML-KEM-768 + X25519 + AES-256-GCM`)**: ทุกการเชื่อมต่อสร้างกุญแจชั่วคราวแบบไฮบริดด้วย **NIST FIPS 203 `ML-KEM-768` + `X25519` + `HKDF-SHA-256`** เข้ารหัสทั้งข้อมูลควบคุม (ชื่อไฟล์, ขนาด, ข้อความ) และไฟล์ทีละ chunk (`64 KB`) ด้วย **`AES-256-GCM`** พร้อมผูกเลขลำดับ AAD และตรวจป้องกันไฟล์ขาด/ถูกดัดแปลง (แสดงป้าย **`PQ`** ข้างชื่อเครื่อง รองรับทั้ง HTTPS และ LAN HTTP ผ่าน `@noble/ciphers` fallback)

- **แนวคิด `#PrivacyFirst`**: ไม่ต้องล็อกอิน ไม่มีการติดตาม และไม่มีการเก็บไฟล์บนเซิร์ฟเวอร์ ไฟล์ถูกส่งตรงระหว่างเครื่องผ่าน **WebRTC DataChannel** (chunk `64 KB` พร้อม flow control) และสลับเป็น **WebSocket Binary Relay** อัตโนมัติเมื่อเครือข่ายติด Firewall หรือ CGNAT
- **รุ่นกินแรมน้อย (Low-RAM Edition: Tauri v2 + Go + OPFS)**: ตัวแอป Desktop **Rust/Tauri v2 (~4 MB)** คู่กับเซิร์ฟเวอร์ **Go (~7 MB)** และระบบ **OPFS (Origin Private File System)** สำหรับสตรีมไฟล์ใหญ่ (`>= 16 MB`) ลงดิสก์โดยตรง ช่วยให้กิน RAM น้อยมาก
- **ปุ่มสลับโหมด `Public | Personal`**: สลับได้ทันทีระหว่างเซิร์ฟเวอร์กลาง Cloudflare Worker (`warpdrop.minta1234.com`) กับโหมด Personal ที่เปิดเซิร์ฟเวอร์ในเครื่อง + สร้าง HTTPS Quick Tunnel ให้อัตโนมัติ
- **2-Stage Production Readiness Gate**: ในโหมด Personal แอปจะตรวจสอบ **Cloudflare `1.1.1.1` DoH DNS → System DNS `/api/health` (`200 OK`) → WebSocket `/ws` (`101 Switching Protocols`)** ให้พร้อมจริงก่อนแสดงลิงก์และ QR Code เพื่อป้องกันปัญหาเครื่องติด `NXDOMAIN` cache
- **จัดการความปลอดภัยในห้อง (Host Kick & Ban)**: เครื่องที่สร้างห้อง (`hostId`) สามารถกด **Kick** เตะอุปกรณ์อื่นออกจากห้องได้ โดยเครื่องที่ถูกเตะจะถูกย้ายไปห้องใหม่และบล็อกไม่ให้ auto-reconnect กลับเข้าห้องเดิม (รองรับครบทั้ง Go, Node.js และ Cloudflare Durable Objects)
- **ลบทีละรายการ (`×`) & Clear**: ลบไฟล์หรือข้อความทีละรายการในหน้า Transfers ได้ทันที พร้อมคืน RAM จาก Blob URL และลบไฟล์ชั่วคราวใน OPFS อัตโนมัติ
- **QR Code + CircleCode ความเร็วสูง (Rust WASM)**: สลับระหว่าง **QR Code** (`BarcodeDetector` + `jsQR`) และ **CircleCode** (`LonCle` / `Circle` จาก `@axphia/circlecode`) พร้อมตัวสแกน Rust WASM ขนาด `68 KB` ใน Web Worker
- **ตัวอัปเดตในแอปอัตโนมัติ**: กดอัปเดตในแอปได้ทันทีทั้งบน **Windows** (Setup/Portable) และ **Android** (plugin `ApkUpdater` ใน Capacitor พร้อมแถบเปอร์เซ็นต์ดาวน์โหลดและเปิดหน้าติดตั้งอัตโนมัติ)
- **ส่งได้ทุกอย่าง**: ถ่ายรูปจากกล้องมือถือส่งทันที, ลากไฟล์หลายไฟล์พร้อมกัน, กด `Ctrl+V` วางรูปจากคลิปบอร์ด, ส่งข้อความ/ลิงก์พร้อมปุ่มคัดลอก และสวิตช์ **Auto-download**

## ดาวน์โหลด (GitHub Releases)

ดาวน์โหลดไฟล์สำเร็จรูปได้ที่ [หน้า Releases](https://github.com/Minta1234/WarpDrop/releases/latest) — สร้างอัตโนมัติโดย [`.github/workflows/build.yml`](.github/workflows/build.yml):

| แพลตฟอร์ม | ไฟล์ | หมายเหตุ |
|---|---|---|
| **Windows (Low-RAM)** | `WarpDrop-<version>-win-x64-lowram-setup.exe` / `portable.zip` | **แนะนำ** — Tauri v2 + Go (~11 MB) กินแรมน้อยมาก |
| **Windows (Electron)** | `WarpDrop-<version>-win-x64-setup.exe` / `portable.exe` | ตัวติดตั้งและ portable รุ่น Electron |
| **Linux (Low-RAM)** | `WarpDrop-<version>-linux-x64-lowram.tar.gz` | Tauri v2 + Go กินแรมน้อยมาก |
| **Linux (Electron)** | `WarpDrop-<version>-linux-x64.AppImage` / `.deb` | แพ็กเกจรุ่น Electron |
| **macOS** | `WarpDrop-<version>-mac-arm64.dmg` / `x64.dmg` / `.zip` | รองรับ Apple Silicon และ Intel |
| **Android** | `WarpDrop-android.apk` | พร้อมตัวโหลดและติดตั้งอัปเดตอัตโนมัติในแอป |
| **iOS** | `WarpDrop-ios-unsigned.ipa` | ติดตั้งผ่าน AltStore / Sideloadly หรือ sign ด้วย Xcode |

## วิธีใช้งาน (สำหรับนักพัฒนา)

### 1. Public HTTPS แบบไม่ต้องล็อกอิน (ใช้งานทันที)
```bash
npm install
npm run public
```
ใช้ `cloudflared` Quick Tunnel (`https://*.trycloudflare.com`) หากติดตั้งไว้ในเครื่อง หรือ `ssh` ผ่าน `localhost.run` (`https://*.lhr.life`)

### 2. ใช้งานในวง LAN (Wi-Fi เดียวกัน)
```bash
npm install
npm start
```
เปิด `http://localhost:3000` บนคอม ระบบจะแสดงลิงก์ LAN (`http://192.168.x.x:3000/join/XXXXXX`) และ QR Code / CircleCode ให้อัตโนมัติ

### 3. เซิร์ฟเวอร์ Personal ด้วย Go (กินแรมน้อย)
```bash
npm run server:go   # รันตรงด้วย Go
npm run build:go    # build ไฟล์ dist-go/warpdrop-server.exe
```
ค่าเริ่มต้นคือพอร์ต `3000` (ตั้ง `PORT=0` เพื่อให้ระบบสุ่มพอร์ตว่างอัตโนมัติเหมือนที่แอป Tauri ใช้งาน)

### 4. แอป Desktop รุ่น Low-RAM (Tauri v2 + Rust)
```bash
npm run tauri:check
cargo build --release --manifest-path src-tauri/Cargo.toml
```
วางไฟล์ `warpdrop.exe`, `warpdrop-server.exe` และโฟลเดอร์ `public/` ไว้ด้วยกันเพื่อรันแบบ portable ได้ทันที

### 5. แอป Desktop รุ่น Electron (Windows, Linux & macOS)
```bash
npm install --no-save electron electron-builder
npm run desktop        # เชื่อมต่อ https://warpdrop.minta1234.com
npm run desktop:self   # โฮสต์เองในเครื่อง + เปิด Public HTTPS Tunnel อัตโนมัติ
```
Build ในเครื่อง:
```bash
npm run build:win
npm run build:linux
npm run build:mac
```

### 6. โฮสต์ถาวร 24 ชม. บน Cloudflare Workers (บัญชีฟรี)
```bash
npx wrangler login
npm run cf:dev     # ทดสอบในเครื่อง
npm run cf:deploy  # deploy ขึ้น https://warpdrop.<your-subdomain>.workers.dev
```

### 7. Build และปล่อย Release อัตโนมัติผ่าน GitHub Actions
Push tag เพื่อ build ครบทุกแพลตฟอร์มและสร้าง GitHub Release อัตโนมัติ:
```bash
git tag v1.2.0
git push origin v1.2.0
```
หรือสั่งรันเองได้ที่แท็บ **Actions** → **Build Desktop & Mobile Apps** → **Run workflow**

> **หมายเหตุสำหรับไฟล์ติดตั้งมือถือแบบ unsigned**  
> - **Android**: อนุญาตสิทธิ์ **"Install unknown apps"** ครั้งแรกเพื่อติดตั้ง `WarpDrop-android.apk` และใช้งานระบบอัปเดตอัตโนมัติในแอป  
> - **iOS**: ติดตั้ง `.ipa` ผ่าน AltStore หรือ Sideloadly หรือเปิดด้วย Xcode (`npx cap add ios && npx cap open ios`) เพื่อ sign ด้วย Apple Developer account ของตัวเอง

## สัญญาอนุญาต
[MIT](LICENSE)

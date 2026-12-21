<div align="center">

# WarpDrop

ส่งรูปภาพ ไฟล์ทุกประเภท และข้อความระหว่างมือถือกับคอมพิวเตอร์แบบเร็วที่สุด  
ขับเคลื่อนด้วย **WebRTC P2P** พร้อม **WebSocket Binary Relay**, **QR Code** และ **CircleCode**

**[English](README.md)** • **[ภาษาไทย](README.th.md)** • **[日本語](README.ja.md)**  
**[ใช้งานผ่านเว็บได้ทันที: warpdrop.minta1234.com](https://warpdrop.minta1234.com)**

</div>

---

## ฟีเจอร์หลัก
- **ส่งไฟล์เร็วที่สุด**: ส่งตรงแบบ **WebRTC DataChannel (P2P)** แบ่ง chunk `64 KB` พร้อม flow control และสลับไปใช้ **WebSocket Binary Relay** อัตโนมัติหากเครือข่ายติด Firewall หรือ CGNAT
- **รองรับทั้ง QR Code และ CircleCode**: สลับระหว่าง **QR Code** (สแกนด้วยกล้องมือถือได้ทุกเครื่อง) และ **CircleCode** (`LonCle` / `Circle` จาก `@axphia/circlecode`)
- **ตัวสแกนคู่ (Dual Scanner)**: อ่านได้ทั้ง **QR Code** (`BarcodeDetector` + `jsQR`) และ **CircleCode** (`scanImageData`) ทั้งจากกล้องสดและจากปุ่ม **"Scan from Photo"**
- **ส่งได้ทุกอย่าง**: ถ่ายรูปจากกล้องมือถือส่งทันที, ลากไฟล์หลายไฟล์พร้อมกัน, กด `Ctrl+V` วางรูปจากคลิปบอร์ด, และส่งข้อความ/ลิงก์พร้อมปุ่มคัดลอก
- **บันทึกอัตโนมัติ**: เปิดสวิตช์ Auto-download บนคอม เพื่อให้ไฟล์จากมือถือบันทึกลงเครื่องทันที
- **ใช้งานได้ทุกรูปแบบ**: วง LAN, Public HTTPS แบบไม่ต้องล็อกอิน, **Cloudflare Workers**, PWA, Desktop App (Windows/macOS) และ Mobile App (Android `.apk` / iOS `.ipa`)

## วิธีใช้งาน

### 1. Public HTTPS แบบไม่ต้องล็อกอิน (แนะนำที่สุดสำหรับใช้งานทันที)
เปิดลิงก์ `https://` สาธารณะที่ใช้งานได้ผ่านอินเทอร์เน็ตและเปิดกล้องสแกนบนมือถือได้ **โดยไม่ต้องสมัครสมาชิกหรือล็อกอินใดๆ**:

```bash
npm install
npm run public
```
คำสั่งนี้จะเปิดเซิร์ฟเวอร์ในเครื่องและสร้าง **HTTPS Tunnel ฟรีแบบไม่ต้องล็อกอิน** ให้อัตโนมัติ โดยจะเลือกใช้:
1. `cloudflared` Quick Tunnel (`https://*.trycloudflare.com`) หากติดตั้งไว้ในเครื่อง (เร็วและเสถียรที่สุด), หรือ
2. `ssh` ผ่าน `localhost.run` (`https://*.lhr.life`) ซึ่งมีติดมากับ Windows 10/11, macOS และ Linux อยู่แล้ว

> **หมายเหตุ**: โฮสต์แบบเปิดทิ้งไว้ 24 ชม. โดยไม่ต้องเปิดคอม (เช่น Cloudflare Workers, Render) จำเป็นต้องสมัครบัญชีฟรีเพื่อผูกโดเมนและดูแลเซิร์ฟเวอร์ ส่วนแบบไม่ต้องล็อกอินเลยจะรันผ่าน Tunnel จากคอมของเราเองครับ

### 2. ใช้งานในวง LAN (Wi-Fi เดียวกัน)
```bash
npm install
npm start
```
เปิด `http://localhost:3000` บนคอม ระบบจะแสดงลิงก์ LAN (`http://192.168.x.x:3000/join/XXXXXX`) และ QR Code / CircleCode ให้อัตโนมัติ

### 3. โฮสต์ถาวรบน Cloudflare Workers (ใช้บัญชีฟรี)
```bash
npx wrangler login
npm run cf:dev     # ทดสอบในเครื่อง
npm run cf:deploy  # deploy ขึ้น https://warpdrop.<your-subdomain>.workers.dev
```

### 4. แอป Desktop (Windows & macOS)
รันแบบเชื่อมต่อ Production (`https://warpdrop.minta1234.com`):
```bash
npm install --no-save electron electron-builder
npm run desktop
```
รันแบบ **Self-Hosted (โฮสต์เองในเครื่อง + เปิด Public HTTPS Tunnel อัตโนมัติ)**:
```bash
npm run desktop:self
```
หรือเชื่อมต่อกับ URL ของ Cloudflare / เซิร์ฟเวอร์ตัวเอง:
```bash
WARPDROP_URL=https://warpdrop.<your-subdomain>.workers.dev npm run desktop
```
Build ตัวติดตั้งในเครื่อง:
```bash
npm run build:win   # Windows .exe (NSIS installer & portable)
npm run build:mac   # macOS .dmg & .zip (arm64 + x64)
```

### 5. Build อัตโนมัติผ่าน GitHub Actions
ไฟล์ [`.github/workflows/build.yml`](.github/workflows/build.yml) จะ build ให้ครบทั้ง 4 แพลตฟอร์มอัตโนมัติ:
- **Windows**: `WarpDrop-<version>-win-x64.exe` (ตัวติดตั้ง NSIS และ portable)
- **macOS**: `WarpDrop-<version>-mac-arm64.dmg` / `x64.dmg` / `.zip`
- **Android**: `WarpDrop-android.apk` (พร้อมติดตั้งแบบ sideload)
- **iOS**: `WarpDrop-ios-unsigned.ipa` (ติดตั้งผ่าน AltStore / Sideloadly หรือ sign ด้วย Xcode)

Push tag เพื่อ build และสร้าง GitHub Release อัตโนมัติ:
```bash
git tag v1.0.0
git push origin v1.0.0
```
หรือสั่งรันเองได้ที่แท็บ **Actions** → **Build Desktop & Mobile Apps** → **Run workflow**

> **หมายเหตุสำหรับไฟล์ติดตั้งมือถือแบบ unsigned**  
> - **Android**: อนุญาตการติดตั้งจากแหล่งที่ไม่รู้จัก (Install from unknown sources) เพื่อติดตั้ง `WarpDrop-android.apk`  
> - **iOS**: ติดตั้ง `.ipa` ผ่าน AltStore หรือ Sideloadly หรือเปิดด้วย Xcode (`npx cap add ios && npx cap open ios`) เพื่อ sign ด้วย Apple Developer account ของตัวเอง

## สัญญาอนุญาต
[MIT](LICENSE)

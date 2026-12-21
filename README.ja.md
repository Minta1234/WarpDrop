<div align="center">

# WarpDrop

スマホと PC の間で写真・ファイル・テキストを高速かつ簡単に送受信。  
**WebRTC P2P**（自動 **WebSocket バイナリリレー** フォールバック）、**QR Code**、**CircleCode** に対応。

**[English](README.md)** • **[ภาษาไทย](README.th.md)** • **[日本語](README.ja.md)**  
**[Web 版をすぐ使う: warpdrop.minta1234.com](https://warpdrop.minta1234.com)**

</div>

---

## 主な機能
- **最速ファイル転送**: `64 KB` チャンクとフロー制御を備えた **WebRTC DataChannel (P2P)** 直接送信に対応。NAT/CGNAT 環境では自動的に **WebSocket バイナリリレー** に切り替わります。
- **QR Code & CircleCode**: 標準 **QR Code**（全スマホの標準カメラで読み取り可能）と、`@axphia/circlecode` による **CircleCode**（`LonCle` / `Circle`）をワンタップで切替可能。
- **デュアルスキャナー**: ライブカメラおよび写真アップロードの両方で **QR Code**（`BarcodeDetector` + `jsQR`）と **CircleCode**（`scanImageData`）を自動判別して読み取ります。
- **あらゆるデータを送信**: スマホカメラ撮影送信、複数ファイルドラッグ&ドロップ、`Ctrl+V` 画像貼り付け、テキスト/URL 共有（ワンクリックコピー）。
- **自動ダウンロード**: PC 側で Auto-download を有効にすると、受信ファイルを即座に保存します。
- **マルチプラットフォーム**: LAN、ログイン不要の公開 HTTPS トンネル、**Cloudflare Workers**、PWA、Desktop（Windows/macOS）、Mobile（Android `.apk` / iOS `.ipa`）。

## クイックスタート

### 1. ログイン不要の公開 HTTPS トンネル（すぐ使いたい場合）
アカウント登録やログインなしで、インターネット越しに使える公開 `https://` URL を発行できます:

```bash
npm install
npm run public
```
ローカルサーバーを起動しつつ、以下を自動で試みます:
1. `cloudflared` クイックトンネル（`https://*.trycloudflare.com` — インストール済みの場合・推奨）
2. `ssh` 経由の `localhost.run`（`https://*.lhr.life` — Windows 10/11、macOS、Linux 標準搭載）

> **補足**: PC の電源を落としたまま 24 時間常時公開するホスティング（Cloudflare Workers など）には無料アカウントの作成が必要です。ログイン不要で使う場合は上記トンネル方式を使用します。

### 2. ローカルネットワーク (LAN / 同一 Wi-Fi)
```bash
npm install
npm start
```
PC で `http://localhost:3000` を開くと、LAN URL（`http://192.168.x.x:3000/join/XXXXXX`）と QR/CircleCode が表示されます。

### 3. 常時公開 — Cloudflare Workers（無料アカウント）
```bash
npx wrangler login
npm run cf:dev     # ローカル検証
npm run cf:deploy  # https://warpdrop.<your-subdomain>.workers.dev へデプロイ
```

### 4. デスクトップアプリ (Windows & macOS)
本番サーバー（`https://warpdrop.minta1234.com`）に接続して起動:
```bash
npm install --no-save electron electron-builder
npm run desktop
```
**セルフホスト版**（自分の PC 内でサーバー起動 + 公開 HTTPS トンネル自動作成）:
```bash
npm run desktop:self
```
自身の Cloudflare サーバー / カスタム URL に接続:
```bash
WARPDROP_URL=https://warpdrop.<your-subdomain>.workers.dev npm run desktop
```
ローカルビルド:
```bash
npm run build:win   # Windows .exe (NSIS / portable)
npm run build:mac   # macOS .dmg / .zip (arm64 + x64)
```

### 5. GitHub Actions による自動ビルド
[`.github/workflows/build.yml`](.github/workflows/build.yml) により、以下を自動ビルド・配布できます:
- **Windows**: `WarpDrop-<version>-win-x64.exe`（NSIS / portable）
- **macOS**: `WarpDrop-<version>-mac-arm64.dmg` / `x64.dmg` / `.zip`
- **Android**: `WarpDrop-android.apk`（そのまま sideload 可能）
- **iOS**: `WarpDrop-ios-unsigned.ipa`（AltStore / Sideloadly 等でインストール可能）

タグをプッシュするとビルドと GitHub Release の作成が自動で実行されます:
```bash
git tag v1.0.0
git push origin v1.0.0
```
GitHub の **Actions** タブ → **Build Desktop & Mobile Apps** → **Run workflow** から手動実行も可能です。

> **署名なしモバイルアプリについて**  
> - **Android**: 「提供元不明のアプリのインストール」を許可して `WarpDrop-android.apk` をインストールしてください。  
> - **iOS**: AltStore や Sideloadly でインストールするか、Xcode（`npx cap add ios && npx cap open ios`）でご自身の Apple Developer 証明書で署名してください。

## ライセンス
[MIT](LICENSE)

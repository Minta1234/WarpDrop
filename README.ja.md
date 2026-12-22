<div align="center">

# WarpDrop

スマホと PC の間で写真・ファイル・テキストを高速かつ簡単に送受信。  
**WebRTC P2P**（自動 **WebSocket バイナリリレー** フォールバック）、**QR Code**、**CircleCode** に対応。

**`#PrivacyFirst`** — アカウント不要・データベース不要・クラウド保存なし・一時ルームのみ。

**[English](README.md)** • **[ภาษาไทย](README.th.md)** • **[日本語](README.ja.md)**  
**[Web 版をすぐ使う: warpdrop.minta1234.com](https://warpdrop.minta1234.com)** • **[最新リリースをダウンロード (v1.3.0)](https://github.com/Minta1234/WarpDrop/releases/latest)**

</div>

---

## 主な機能 (v1.3.0)

- **ゼロ設定スマートルート判定**: 接続直後に `96 KB`（`450 ms`）の速度プローブを自動実行。高速な LAN では **P2P (`16 KB`)**、VPN 等で UDP が遅い環境では手動切替なしで両端末を高速な **暗号化 TCP Relay (`128 KB`)** へ自動固定します。

- **耐量子ハイブリッド E2EE（`ML-KEM-768 + X25519 + AES-256-GCM`）**: ピアごとに **NIST FIPS 203 `ML-KEM-768` + `X25519` + `HKDF-SHA-256`** で一時鍵を生成し、制御メッセージ（ファイル名・サイズ・テキスト）と全 `64 KB` チャンクを **`AES-256-GCM`**（チャンク番号 AAD＋切り詰め検証）で保護します（接続端末に **`PQ`** バッジを表示。HTTPS および LAN HTTP 両対応）。

- **`#PrivacyFirst` 設計**: ログイン不要・トラッキングなし・サーバー側へのファイル保存なし。`64 KB` チャンクとフロー制御を備えた **WebRTC DataChannel (P2P)** で直接転送し、厳しい NAT/CGNAT 環境では自動的に **WebSocket バイナリリレー** へ切り替わります。
- **省メモリ版 (Low-RAM Edition: Tauri v2 + Go + OPFS)**: 軽量な **Rust/Tauri v2 (~4 MB)** デスクトップシェルと **Go (~7 MB)** 製 Personal サーバーを採用。`16 MB` 以上の受信ファイルは **OPFS (Origin Private File System)** 経由でディスクへ直接ストリーミングし、メモリ消費を最小限に抑えます。
- **`Public | Personal` モード切替**: 24 時間稼働の公開 Cloudflare Worker（`warpdrop.minta1234.com`）と、PC 内で起動する Personal サーバー＋自動 `cloudflared` HTTPS クイックトンネルをワンクリックで切り替え可能。
- **2 段階の本番準備完了チェック**: Personal モードでは **Cloudflare `1.1.1.1` DoH DNS → システム DNS `/api/health` (`200 OK`) → WebSocket `/ws` (`101 Switching Protocols`)** の確認が完了するまで URL/QR を表示しないため、ローカルの `NXDOMAIN` キャッシュ汚染を防ぎます。
- **ルーム管理（ホスト専用 Kick & Ban）**: ルーム作成者（`hostId`）は不要な端末を **Kick** できます。追放された端末は新しいルームへ移動され、元のルームへの自動再接続がサーバー側（Go / Node.js / Cloudflare Durable Objects）でブロックされます。
- **個別削除 (`×`) & 一括消去**: 転送一覧のファイルやテキストを 1 件ずつ削除でき、Blob URL のメモリと OPFS 一時ファイルを即座に解放します。
- **QR Code + 高速 CircleCode (Rust WASM)**: 標準 **QR Code**（`BarcodeDetector` + `jsQR`）と **CircleCode**（`LonCle` / `Circle`、`@axphia/circlecode`）を切替可能。`68 KB` の Rust WASM スキャナーが Web Worker 上で高速に読み取ります。
- **アプリ内自動アップデーター**: **Windows**（Setup / Portable）および **Android**（Capacitor ネイティブ `ApkUpdater` プラグインで進捗表示＋インストーラー自動起動）でアプリ内アップデートに対応。
- **あらゆるデータを送信**: スマホカメラ撮影送信、複数ファイルドラッグ&ドロップ、`Ctrl+V` 画像貼り付け、テキスト/URL 共有、**Auto-download** トグル。

## ダウンロード (GitHub Releases)

ビルド済みバイナリは [Releases ページ](https://github.com/Minta1234/WarpDrop/releases/latest) から入手できます（[`.github/workflows/build.yml`](.github/workflows/build.yml) により自動生成）:

| プラットフォーム | ファイル | 備考 |
|---|---|---|
| **Windows (Low-RAM)** | `WarpDrop-<version>-win-x64-lowram-setup.exe` / `portable.zip` | **推奨** — Tauri v2 + Go (~11 MB)、超省メモリ |
| **Windows (Electron)** | `WarpDrop-<version>-win-x64-setup.exe` / `portable.exe` | 従来版 Electron インストーラー / portable |
| **Linux (Low-RAM)** | `WarpDrop-<version>-linux-x64-lowram.tar.gz` | Tauri v2 + Go、超省メモリ |
| **Linux (Electron)** | `WarpDrop-<version>-linux-x64.AppImage` / `.deb` | 従来版 Electron パッケージ |
| **macOS** | `WarpDrop-<version>-mac-arm64.dmg` / `x64.dmg` / `.zip` | Apple Silicon & Intel 対応 |
| **Android** | `WarpDrop-android.apk` | アプリ内 APK 自動アップデーター対応 |
| **iOS** | `WarpDrop-ios-unsigned.ipa` | AltStore / Sideloadly 等でインストール可能 |

## クイックスタート

### 1. ログイン不要の公開 HTTPS トンネル
```bash
npm install
npm run public
```
`cloudflared` クイックトンネル（`https://*.trycloudflare.com`）または OS 標準の `ssh` 経由 `localhost.run`（`https://*.lhr.life`）を使用します。

### 2. ローカルネットワーク (LAN / 同一 Wi-Fi)
```bash
npm install
npm start
```
PC で `http://localhost:3000` を開くと、LAN URL（`http://192.168.x.x:3000/join/XXXXXX`）と QR/CircleCode が表示されます。

### 3. Go 製 Personal サーバー（省メモリバックエンド）
```bash
npm run server:go   # Go で直接起動
npm run build:go    # dist-go/warpdrop-server.exe をビルド
```
デフォルトはポート `3000` です（`PORT=0` を指定すると OS が空きポートを自動選択します。Tauri 版デスクトップアプリでも使用）。

### 4. 省メモリ版デスクトップアプリ (Tauri v2 + Rust)
```bash
npm run tauri:check
cargo build --release --manifest-path src-tauri/Cargo.toml
```
`warpdrop.exe`、`warpdrop-server.exe`、`public/` を同じフォルダに配置すればポータブルに動作します。

### 5. Electron 版デスクトップアプリ (Windows / Linux / macOS)
```bash
npm install --no-save electron electron-builder
npm run desktop        # https://warpdrop.minta1234.com に接続
npm run desktop:self   # セルフホストモード + 公開 HTTPS トンネル自動起動
```
ローカルビルド:
```bash
npm run build:win
npm run build:linux
npm run build:mac
```

### 6. 常時公開 — Cloudflare Workers（無料アカウント）
```bash
npx wrangler login
npm run cf:dev     # ローカル検証
npm run cf:deploy  # https://warpdrop.<your-subdomain>.workers.dev へデプロイ
```

### 7. GitHub Actions による自動ビルド & リリース
タグをプッシュすると全 7 ターゲットのビルドと GitHub Release 作成が自動実行されます:
```bash
git tag v1.2.0
git push origin v1.2.0
```
GitHub の **Actions** タブ → **Build Desktop & Mobile Apps** → **Run workflow** から手動実行も可能です。

> **署名なしモバイルアプリについて**  
> - **Android**: 初回のみ「不明なアプリのインストール」を許可すると、`WarpDrop-android.apk` のインストールおよびアプリ内自動アップデートを利用できます。  
> - **iOS**: AltStore や Sideloadly でインストールするか、Xcode（`npx cap add ios && npx cap open ios`）でご自身の Apple Developer 証明書で署名してください。

## ライセンス
[MIT](LICENSE)

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder};

const PRODUCTION_URL: &str = "https://warpdrop.minta1234.com";

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

// Injected synchronously before page scripts on every navigation so loadServerInfo() never sees undefined warpdropDesktop
const PRELOAD_SHIM: &str = r#"
(() => {
  if (window.warpdropDesktop && window.warpdropDesktop.engine === 'tauri') return;
  const getInvoke = () => {
    if (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === 'function') {
      return window.__TAURI__.core.invoke.bind(window.__TAURI__.core);
    }
    if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {
      return window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
    }
    return null;
  };
  const waitForInvoke = (timeoutMs = 5000) => new Promise((resolve, reject) => {
    const existing = getInvoke();
    if (existing) return resolve(existing);
    const t0 = Date.now();
    const check = () => {
      const fn = getInvoke();
      if (fn) return resolve(fn);
      if (Date.now() - t0 > timeoutMs) return reject(new Error('Tauri invoke bridge unavailable'));
      setTimeout(check, 10);
    };
    check();
  });
  const waitForListen = (timeoutMs = 5000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const check = () => {
      const ev = window.__TAURI__ && window.__TAURI__.event;
      if (ev && typeof ev.listen === 'function') return resolve(ev.listen.bind(ev));
      if (Date.now() - t0 > timeoutMs) return reject(new Error('Tauri event bridge unavailable'));
      setTimeout(check, 10);
    };
    check();
  });
  const invoke = (cmd, args) => waitForInvoke().then((fn) => fn(cmd, args));
  const switchMode = (mode) => invoke('switch_mode', { mode });
  window.warpdropDesktop = {
    isDesktop: true,
    engine: 'tauri',
    getAppVersion: () => invoke('get_version'),
    getMode: () => invoke('get_mode'),
    switchMode,
    setMode: switchMode,
    getPublicStatus: () => invoke('get_public_status'),
    retryTunnel: () => invoke('retry_tunnel'),
    openExternal: (url) => invoke('open_external', { url }),
    onPublicStatus: (callback) => {
      let unlisten = null;
      let cancelled = false;
      waitForListen().then((listen) => {
        if (cancelled) return;
        listen('warpdrop:public-status', (ev) => callback(ev.payload))
          .then((fn) => {
            if (cancelled) fn();
            else unlisten = fn;
          })
          .catch(() => {});
      }).catch(() => {});
      return () => {
        cancelled = true;
        if (unlisten) unlisten();
      };
    },
    checkForUpdates: () => invoke('check_for_updates'),
    downloadAndInstallUpdate: (url) => invoke('download_and_install_update', { url }),
    pickSavePath: (defaultName) => invoke('pick_save_path', { defaultName }),
    pickSaveFolder: () => invoke('pick_save_folder'),
    beginFolderSave: (folderId, fileName) => invoke('begin_folder_save', { folderId, fileName }),
    writeSaveChunk: (saveId, chunk) => invoke('write_save_chunk', { saveId, chunk }),
    finishSaveFile: (saveId, cancel = false) => invoke('finish_save_file', { saveId, cancel: Boolean(cancel) }),
    onUpdateAvailable: (callback) => {
      let unlisten = null;
      let cancelled = false;
      waitForListen().then((listen) => {
        if (cancelled) return;
        listen('warpdrop:update-available', (ev) => callback(ev.payload))
          .then((fn) => {
            if (cancelled) fn();
            else unlisten = fn;
          })
          .catch(() => {});
      }).catch(() => {});
      return () => {
        cancelled = true;
        if (unlisten) unlisten();
      };
    },
    onUpdateProgress: (callback) => {
      let unlisten = null;
      let cancelled = false;
      waitForListen().then((listen) => {
        if (cancelled) return;
        listen('warpdrop:update-progress', (ev) => callback(ev.payload))
          .then((fn) => {
            if (cancelled) fn();
            else unlisten = fn;
          })
          .catch(() => {});
      }).catch(() => {});
      return () => {
        cancelled = true;
        if (unlisten) unlisten();
      };
    }
  };
})();
"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PublicStatus {
    state: String,
    url: String,
    message: String,
}

struct SharedState {
    mode: String,
    generation: u64,
    public_status: PublicStatus,
    go_server: Option<Child>,
    tunnel: Option<Child>,
    local_port: u16,
    next_id: u64,
    open_saves: HashMap<String, (File, PathBuf)>,
    open_folders: HashMap<String, PathBuf>,
}

impl Default for SharedState {
    fn default() -> Self {
        Self {
            mode: "public".to_string(),
            generation: 0,
            public_status: PublicStatus {
                state: "ready".to_string(),
                url: PRODUCTION_URL.to_string(),
                message: "Connected to Public server".to_string(),
            },
            go_server: None,
            tunnel: None,
            local_port: 0,
            next_id: 1,
            open_saves: HashMap::new(),
            open_folders: HashMap::new(),
        }
    }
}

type AppState = Arc<Mutex<SharedState>>;

fn log_path() -> PathBuf {
    std::env::temp_dir().join("warpdrop-tauri.log")
}

fn init_log() {
    let path = log_path();
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 256 * 1024 {
            let _ = std::fs::write(&path, "");
        }
    }
    log_line("WarpDrop Tauri starting");
}

fn log_line(msg: &str) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path()) {
        let _ = writeln!(file, "[{ts}] {msg}");
    }
}

fn hide_console(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

fn splash_html(text: &str) -> String {
    let escaped = text
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let html = format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8">
<style>
  html, body {{ margin:0; height:100%; background:#f6f6f4; color:#141413; font-family:Inter,system-ui,-apple-system,sans-serif; display:grid; place-items:center; }}
  .wrap {{ display:flex; flex-direction:column; align-items:center; gap:14px; }}
  .mark {{ width:48px; height:48px; border-radius:12px; background:#141413; color:#f6f6f4; display:grid; place-items:center; }}
  .title {{ font-size:18px; font-weight:700; letter-spacing:-0.02em; }}
  .sub {{ font-size:13px; color:#5c5c55; display:flex; align-items:center; gap:8px; }}
  .spin {{ width:12px; height:12px; border-radius:50%; border:2px solid #d4d4cd; border-top-color:#141413; animation:r 0.8s linear infinite; }}
  @keyframes r {{ to {{ transform: rotate(360deg); }} }}
</style>
</head>
<body>
  <div class="wrap">
    <div class="mark">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>
      </svg>
    </div>
    <div class="title">WarpDrop</div>
    <div class="sub"><span class="spin"></span><span id="splashMsg">{escaped}</span></div>
  </div>
</body></html>"#
    );
    let encoded: String = html
        .bytes()
        .flat_map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                vec![b as char]
            }
            _ => format!("%{:02X}", b).chars().collect(),
        })
        .collect();
    format!("data:text/html;charset=utf-8,{encoded}")
}

fn update_splash_text(app: &AppHandle, text: &str) {
    if let Some(win) = app.get_webview_window("main") {
        if let Ok(json_text) = serde_json::to_string(text) {
            let js = format!(
                "(() => {{ const el = document.getElementById('splashMsg'); if (el) el.textContent = {json_text}; }})()"
            );
            let _ = win.eval(&js);
        }
    }
}

fn is_active_personal_gen(state: &AppState, gen: u64) -> bool {
    state
        .lock()
        .map(|g| g.mode == "personal" && g.generation == gen)
        .unwrap_or(false)
}

fn reemit_status_soon(app: AppHandle, state: AppState, gen: u64) {
    thread::spawn(move || {
        for delay_ms in [300u64, 600, 900] {
            thread::sleep(Duration::from_millis(delay_ms));
            let status_opt = state.lock().ok().and_then(|g| {
                if g.generation == gen {
                    Some(g.public_status.clone())
                } else {
                    None
                }
            });
            if let Some(status) = status_opt {
                let _ = app.emit("warpdrop:public-status", status);
            } else {
                break;
            }
        }
    });
}

fn emit_status(app: &AppHandle, state: &AppState, next: PublicStatus) {
    log_line(&format!(
        "status -> state={} url={} msg={}",
        next.state, next.url, next.message
    ));
    if let Ok(mut guard) = state.lock() {
        guard.public_status = next.clone();
    }
    update_splash_text(app, &next.message);
    let _ = app.emit("warpdrop:public-status", next);
}

fn kill_child(child: &mut Option<Child>) {
    if let Some(mut proc) = child.take() {
        #[cfg(target_os = "windows")]
        {
            let pid = proc.id().to_string();
            let mut tk = Command::new("taskkill");
            tk.args(["/PID", &pid, "/T", "/F"])
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            hide_console(&mut tk);
            let _ = tk.status();
        }
        let _ = proc.kill();
        let _ = proc.wait();
    }
}

fn cleanup_processes(state: &AppState) {
    if let Ok(mut guard) = state.lock() {
        kill_child(&mut guard.tunnel);
        kill_child(&mut guard.go_server);
        guard.local_port = 0;
        guard.open_saves.clear();
        guard.open_folders.clear();
    }
}

fn find_go_server_binary(app: &AppHandle) -> Option<PathBuf> {
    let exe_name = if cfg!(target_os = "windows") {
        "warpdrop-server.exe"
    } else {
        "warpdrop-server"
    };

    let mut candidates = vec![];
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(dir) = current_exe.parent() {
            candidates.push(dir.join(exe_name));
            candidates.push(dir.join("dist-go").join(exe_name));
        }
    }
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join(exe_name));
    }
    candidates.push(PathBuf::from("dist-go").join(exe_name));
    candidates.push(PathBuf::from("..").join("dist-go").join(exe_name));
    candidates.into_iter().find(|p| p.is_file())
}

fn find_public_dir(app: &AppHandle, server_bin: &PathBuf) -> Option<PathBuf> {
    let mut candidates = vec![];
    if let Some(bin_dir) = server_bin.parent() {
        candidates.push(bin_dir.join("public"));
    }
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("public"));
    }
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(dir) = current_exe.parent() {
            candidates.push(dir.join("public"));
        }
    }
    candidates.into_iter().find(|p| p.is_dir())
}

fn find_cloudflared_binary() -> Option<PathBuf> {
    let exe_name = if cfg!(target_os = "windows") {
        "cloudflared.exe"
    } else {
        "cloudflared"
    };

    let mut candidates = vec![];
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(dir) = current_exe.parent() {
            candidates.push(dir.join(exe_name));
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            candidates.push(dir.join(exe_name));
        }
    }
    #[cfg(target_os = "windows")]
    {
        candidates.push(PathBuf::from(r"C:\Program Files (x86)\cloudflared\cloudflared.exe"));
        candidates.push(PathBuf::from(r"C:\Program Files\cloudflared\cloudflared.exe"));
        if let Some(appdata) = std::env::var_os("APPDATA") {
            candidates.push(
                PathBuf::from(appdata)
                    .join("WarpDrop")
                    .join("bin")
                    .join("cloudflared.exe"),
            );
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn extract_trycloudflare_url(line: &str) -> Option<String> {
    let idx = line.find("https://")?;
    let rest = &line[idx..];
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '.' || c == ':' || c == '/'))
        .unwrap_or(rest.len());
    let candidate = &rest[..end];
    if candidate.contains(".trycloudflare.com") {
        Some(candidate.trim_end_matches('/').to_string())
    } else {
        None
    }
}

fn run_curl_health(health_url: &str, use_doh: bool) -> Result<bool, String> {
    let curl_bin = if cfg!(target_os = "windows") {
        "curl.exe"
    } else {
        "curl"
    };
    let mut cmd = Command::new(curl_bin);
    let mut args = vec!["-sS", "--max-time", "5"];
    if use_doh {
        args.push("--doh-url");
        args.push("https://1.1.1.1/dns-query");
    }
    args.push("-w");
    args.push("\n%{http_code}");
    args.push(health_url);

    cmd.args(&args).stdout(Stdio::piped()).stderr(Stdio::piped());
    hide_console(&mut cmd);

    match cmd.output() {
        Ok(out) => {
            let stdout_text = String::from_utf8_lossy(&out.stdout);
            let stderr_text = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let mut lines = stdout_text.trim().lines().rev();
            let status_code = lines.next().unwrap_or("").trim();
            if out.status.success() && status_code == "200" && stdout_text.contains("\"ok\"") {
                Ok(true)
            } else if !out.status.success() {
                Err(format!(
                    "exit={} stderr={}",
                    out.status,
                    if stderr_text.is_empty() {
                        "none"
                    } else {
                        &stderr_text
                    }
                ))
            } else {
                Err(format!("http={status_code} body_ok={}", stdout_text.contains("\"ok\"")))
            }
        }
        Err(e) => Err(format!("spawn_error={e}")),
    }
}

fn probe_ws_upgrade(base_url: &str) -> Result<bool, String> {
    let ws_http_url = format!("{}/ws?room=PROBE1", base_url.trim_end_matches('/'));
    let curl_bin = if cfg!(target_os = "windows") {
        "curl.exe"
    } else {
        "curl"
    };
    let dev_null = if cfg!(target_os = "windows") {
        "NUL"
    } else {
        "/dev/null"
    };
    let mut cmd = Command::new(curl_bin);
    cmd.args([
        "-sS",
        "--http1.1",
        "--max-time",
        "3",
        "-D",
        "-",
        "-o",
        dev_null,
        "-H",
        "Connection: Upgrade",
        "-H",
        "Upgrade: websocket",
        "-H",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "-H",
        "Sec-WebSocket-Version: 13",
        &ws_http_url,
    ])
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    hide_console(&mut cmd);

    match cmd.output() {
        Ok(out) => {
            let headers = String::from_utf8_lossy(&out.stdout);
            if headers.lines().any(|line| {
                let upper = line.to_ascii_uppercase();
                upper.starts_with("HTTP/") && upper.contains(" 101")
            }) {
                Ok(true)
            } else {
                let first_line = headers.lines().next().unwrap_or("").trim().to_string();
                let err_text = String::from_utf8_lossy(&out.stderr).trim().to_string();
                Err(format!(
                    "exit={} head='{}' stderr='{}'",
                    out.status, first_line, err_text
                ))
            }
        }
        Err(e) => Err(format!("spawn_error={e}")),
    }
}

fn is_doh_server_unreachable(err: &str) -> bool {
    err.contains("1.1.1.1")
        || err.contains("Could not resolve host: 1.1.1.1")
        || err.contains("Failed to connect to 1.1.1.1")
}

fn wait_for_tunnel_ready(
    app: &AppHandle,
    state: &AppState,
    gen: u64,
    base_url: &str,
    max_wait: Duration,
) -> bool {
    let total_deadline = Instant::now() + max_wait;
    let health_url = format!("{}/api/health", base_url.trim_end_matches('/'));

    // Stage 1: Poll Cloudflare 1.1.1.1 DoH ONLY (never touches system DNS)
    // so we do not poison the local Windows/router DNS negative cache with NXDOMAIN.
    let stage1_deadline = std::cmp::min(total_deadline, Instant::now() + Duration::from_secs(45));
    let mut doh_attempt = 0u32;
    let mut doh_unreachable_streak = 0u32;
    let mut doh_ready = false;

    while Instant::now() < stage1_deadline && is_active_personal_gen(state, gen) {
        doh_attempt += 1;
        emit_status(
            app,
            state,
            PublicStatus {
                state: "connecting".to_string(),
                url: String::new(),
                message: format!("Waiting for Cloudflare edge DNS (attempt {doh_attempt})..."),
            },
        );

        match run_curl_health(&health_url, true) {
            Ok(true) => {
                log_line(&format!(
                    "stage 1 DoH health OK on attempt {doh_attempt}: {health_url}"
                ));
                doh_ready = true;
                break;
            }
            Ok(false) => {
                doh_unreachable_streak = 0;
            }
            Err(err) => {
                if doh_attempt == 1 || doh_attempt == 5 || doh_attempt == 15 {
                    log_line(&format!(
                        "stage 1 DoH attempt {doh_attempt} failed: {err}"
                    ));
                }
                if is_doh_server_unreachable(&err) {
                    doh_unreachable_streak += 1;
                    if doh_unreachable_streak >= 3 {
                        log_line("stage 1 DoH server unreachable (1.1.1.1 blocked?); falling through to stage 2");
                        break;
                    }
                } else {
                    doh_unreachable_streak = 0;
                }
            }
        }

        if Instant::now() < stage1_deadline && is_active_personal_gen(state, gen) {
            thread::sleep(Duration::from_millis(1000));
        }
    }

    if !is_active_personal_gen(state, gen) {
        return false;
    }

    if doh_ready {
        thread::sleep(Duration::from_millis(1000));
    }

    // Stage 2: Verify System DNS HTTPS /api/health returns 200 OK + "ok",
    // then confirm WebSocket /ws HTTP 101 Switching Protocols upgrade.
    let stage2_deadline = std::cmp::min(total_deadline, Instant::now() + Duration::from_secs(30));
    let mut sys_attempt = 0u32;
    let mut sys_health_ok = false;

    while Instant::now() < stage2_deadline && is_active_personal_gen(state, gen) {
        sys_attempt += 1;
        emit_status(
            app,
            state,
            PublicStatus {
                state: "connecting".to_string(),
                url: String::new(),
                message: format!("Verifying public DNS & HTTPS (attempt {sys_attempt})..."),
            },
        );

        match run_curl_health(&health_url, false) {
            Ok(true) => {
                log_line(&format!(
                    "stage 2 system DNS health OK on attempt {sys_attempt}: {health_url}"
                ));
                sys_health_ok = true;
                break;
            }
            Ok(false) => {}
            Err(err) => {
                if sys_attempt == 1 || sys_attempt == 5 || sys_attempt == 15 {
                    log_line(&format!(
                        "stage 2 system DNS attempt {sys_attempt} failed: {err}"
                    ));
                }
            }
        }

        if Instant::now() < stage2_deadline && is_active_personal_gen(state, gen) {
            thread::sleep(Duration::from_millis(1000));
        }
    }

    if !sys_health_ok || !is_active_personal_gen(state, gen) {
        log_line(&format!(
            "tunnel health check timed out or cancelled (doh_ready={doh_ready}, sys_attempts={sys_attempt}): {base_url}"
        ));
        return false;
    }

    emit_status(
        app,
        state,
        PublicStatus {
            state: "connecting".to_string(),
            url: String::new(),
            message: "Testing live WebSocket through tunnel...".to_string(),
        },
    );

    for ws_attempt in 1..=3 {
        if !is_active_personal_gen(state, gen) {
            return false;
        }
        match probe_ws_upgrade(base_url) {
            Ok(true) => {
                log_line(&format!(
                    "stage 2 WebSocket 101 OK on attempt {ws_attempt}: {base_url}/ws"
                ));
                return true;
            }
            Ok(false) => {}
            Err(err) => {
                log_line(&format!(
                    "stage 2 WebSocket upgrade attempt {ws_attempt} failed: {err}"
                ));
            }
        }
        if ws_attempt < 3 {
            thread::sleep(Duration::from_millis(500));
        }
    }

    log_line(&format!(
        "tunnel WebSocket upgrade failed after 3 attempts: {base_url}/ws"
    ));
    false
}

fn navigate_to_local(app: &AppHandle, state: &AppState, port: u16, gen: u64) {
    let local_url = format!("http://127.0.0.1:{port}");
    log_line(&format!("navigating main window to {local_url} (gen={gen})"));
    if let (Some(win), Ok(parsed)) = (app.get_webview_window("main"), local_url.parse()) {
        let _ = win.navigate(parsed);
        reemit_status_soon(app.clone(), state.clone(), gen);
    }
}

fn spawn_cloudflared_tunnel(
    app: AppHandle,
    state: AppState,
    port: u16,
    gen: u64,
    navigate_when_ready: bool,
) {
    let Some(cloudflared_bin) = find_cloudflared_binary() else {
        log_line("cloudflared binary not found in PATH or standard install dirs");
        if is_active_personal_gen(&state, gen) {
            emit_status(
                &app,
                &state,
                PublicStatus {
                    state: "error".to_string(),
                    url: String::new(),
                    message: "cloudflared not found — LAN mode ready.".to_string(),
                },
            );
            if navigate_when_ready {
                navigate_to_local(&app, &state, port, gen);
            }
        }
        return;
    };

    log_line(&format!(
        "spawning cloudflared ({}) for http://127.0.0.1:{port} (gen={gen})",
        cloudflared_bin.display()
    ));

    let mut cmd = Command::new(&cloudflared_bin);
    cmd.args([
        "tunnel",
        "--url",
        &format!("http://127.0.0.1:{port}"),
        "--no-autoupdate",
    ])
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    hide_console(&mut cmd);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            log_line(&format!("failed to spawn cloudflared: {e}"));
            if is_active_personal_gen(&state, gen) {
                emit_status(
                    &app,
                    &state,
                    PublicStatus {
                        state: "error".to_string(),
                        url: String::new(),
                        message: "cloudflared failed to start — LAN mode ready.".to_string(),
                    },
                );
                if navigate_when_ready {
                    navigate_to_local(&app, &state, port, gen);
                }
            }
            return;
        }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    if let Ok(mut guard) = state.lock() {
        if guard.generation != gen || guard.mode != "personal" {
            let mut tmp = Some(child);
            kill_child(&mut tmp);
            return;
        }
        kill_child(&mut guard.tunnel);
        guard.tunnel = Some(child);
    }

    let (tx, rx) = mpsc::channel::<String>();

    if let Some(out_stream) = stdout {
        let tx_out = tx.clone();
        thread::spawn(move || {
            let reader = BufReader::new(out_stream);
            for line in reader.lines().map_while(Result::ok) {
                if tx_out.send(line).is_err() {
                    break;
                }
            }
        });
    }

    if let Some(err_stream) = stderr {
        let tx_err = tx.clone();
        thread::spawn(move || {
            let reader = BufReader::new(err_stream);
            for line in reader.lines().map_while(Result::ok) {
                if tx_err.send(line).is_err() {
                    break;
                }
            }
        });
    }
    drop(tx);

    // Keep draining both stdout and stderr for the entire lifetime of cloudflared so pipes never break
    thread::spawn(move || {
        let started = Instant::now();
        let mut found_url: Option<String> = None;
        let mut url_found_at: Option<Instant> = None;
        let mut edge_ready = false;
        let mut verification_started = false;

        let start_verification = |url: String| {
            let app_v = app.clone();
            let state_v = state.clone();
            thread::spawn(move || {
                let ok = wait_for_tunnel_ready(
                    &app_v,
                    &state_v,
                    gen,
                    &url,
                    Duration::from_secs(75),
                );
                if !is_active_personal_gen(&state_v, gen) {
                    return;
                }
                if ok {
                    emit_status(
                        &app_v,
                        &state_v,
                        PublicStatus {
                            state: "ready".to_string(),
                            url,
                            message: "Public HTTPS link ready".to_string(),
                        },
                    );
                } else {
                    emit_status(
                        &app_v,
                        &state_v,
                        PublicStatus {
                            state: "error".to_string(),
                            url: String::new(),
                            message: "Tunnel health check failed — LAN mode ready.".to_string(),
                        },
                    );
                }
                if navigate_when_ready {
                    navigate_to_local(&app_v, &state_v, port, gen);
                }
            });
        };

        loop {
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok(line) => {
                    if !is_active_personal_gen(&state, gen) {
                        continue;
                    }
                    if !verification_started {
                        if found_url.is_none() {
                            if let Some(url) = extract_trycloudflare_url(&line) {
                                log_line(&format!("cloudflared allocated URL: {url}"));
                                found_url = Some(url);
                                url_found_at = Some(Instant::now());
                                emit_status(
                                    &app,
                                    &state,
                                    PublicStatus {
                                        state: "connecting".to_string(),
                                        url: String::new(),
                                        message: "Tunnel URL allocated — waiting for Cloudflare edge..."
                                            .to_string(),
                                    },
                                );
                            }
                        }
                        if !edge_ready
                            && line.to_ascii_lowercase().contains("registered tunnel connection")
                        {
                            log_line("cloudflared edge registered");
                            edge_ready = true;
                        }
                        if edge_ready {
                            if let Some(url) = found_url.clone() {
                                verification_started = true;
                                start_verification(url);
                            }
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if !is_active_personal_gen(&state, gen) {
                        continue;
                    }
                    if !verification_started {
                        if let (Some(url), Some(t_found)) = (found_url.clone(), url_found_at) {
                            // Safety fallback if cloudflared log wording changes in future versions
                            if t_found.elapsed() > Duration::from_secs(8) {
                                log_line("edge registration fallback timer fired; starting health probe");
                                verification_started = true;
                                start_verification(url);
                            }
                        } else if started.elapsed() > Duration::from_secs(20) {
                            log_line("timed out waiting 20s for trycloudflare URL");
                            verification_started = true;
                            emit_status(
                                &app,
                                &state,
                                PublicStatus {
                                    state: "error".to_string(),
                                    url: String::new(),
                                    message: "Tunnel timed out — LAN mode ready.".to_string(),
                                },
                            );
                            if navigate_when_ready {
                                navigate_to_local(&app, &state, port, gen);
                            }
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    log_line(&format!("cloudflared stdout/stderr closed (gen={gen})"));
                    if !verification_started && is_active_personal_gen(&state, gen) {
                        emit_status(
                            &app,
                            &state,
                            PublicStatus {
                                state: "error".to_string(),
                                url: String::new(),
                                message: "Tunnel unavailable — LAN mode ready.".to_string(),
                            },
                        );
                        if navigate_when_ready {
                            navigate_to_local(&app, &state, port, gen);
                        }
                    }
                    break;
                }
            }
        }
    });
}

fn start_go_personal_server(app: &AppHandle, state: &AppState, gen: u64) -> Result<u16, String> {
    let bin = find_go_server_binary(app)
        .ok_or_else(|| "Go server binary not found (warpdrop-server.exe)".to_string())?;
    log_line(&format!("starting Go server: {}", bin.display()));

    let mut cmd = Command::new(&bin);
    if let Some(bin_dir) = bin.parent() {
        if bin_dir.is_dir() {
            cmd.current_dir(bin_dir);
        }
    }
    if let Some(public_dir) = find_public_dir(app, &bin) {
        log_line(&format!("using PUBLIC_DIR: {}", public_dir.display()));
        cmd.env("PUBLIC_DIR", &public_dir);
    }
    cmd.env("PORT", "0")
        .env("HOST", "0.0.0.0")
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    hide_console(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start Go server: {e}"))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to read Go server output".to_string())?;
    let mut reader = BufReader::new(stdout);
    let mut first_line = String::new();
    reader
        .read_line(&mut first_line)
        .map_err(|e| format!("Go server startup failed: {e}"))?;

    let port: u16 = first_line
        .trim()
        .rsplit(':')
        .next()
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("Unexpected Go server output: {}", first_line.trim()))?;

    // Keep draining Go server stdout so it never blocks on pipe write
    thread::spawn(move || {
        let mut sink = String::new();
        while reader.read_line(&mut sink).unwrap_or(0) > 0 {
            sink.clear();
        }
    });

    log_line(&format!("Go server listening on port {port} (gen={gen})"));

    if let Ok(mut guard) = state.lock() {
        if guard.generation != gen || guard.mode != "personal" {
            let mut tmp = Some(child);
            kill_child(&mut tmp);
            return Err("Mode switched before Go server finished starting".to_string());
        }
        kill_child(&mut guard.tunnel);
        kill_child(&mut guard.go_server);
        guard.go_server = Some(child);
        guard.local_port = port;
    }

    spawn_cloudflared_tunnel(app.clone(), state.clone(), port, gen, true);
    Ok(port)
}

#[tauri::command]
fn get_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
fn get_mode(state: State<'_, AppState>) -> String {
    state
        .lock()
        .map(|g| g.mode.clone())
        .unwrap_or_else(|_| "public".to_string())
}

#[tauri::command]
fn get_public_status(state: State<'_, AppState>) -> PublicStatus {
    state
        .lock()
        .map(|g| g.public_status.clone())
        .unwrap_or(PublicStatus {
            state: "error".to_string(),
            url: String::new(),
            message: "State unavailable".to_string(),
        })
}

#[tauri::command]
fn switch_mode(app: AppHandle, state: State<'_, AppState>, mode: String) -> Result<String, String> {
    let target = if mode == "personal" { "personal" } else { "public" };
    let gen = {
        let mut guard = state.lock().map_err(|_| "State lock poisoned".to_string())?;
        guard.generation = guard.generation.wrapping_add(1);
        guard.mode = target.to_string();
        guard.generation
    };
    log_line(&format!("switch_mode -> {target} (gen={gen})"));

    if target == "public" {
        cleanup_processes(&state);
        emit_status(
            &app,
            &state,
            PublicStatus {
                state: "ready".to_string(),
                url: PRODUCTION_URL.to_string(),
                message: "Connected to Public server".to_string(),
            },
        );
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.navigate(PRODUCTION_URL.parse().map_err(|e| format!("{e}"))?);
            reemit_status_soon(app.clone(), state.inner().clone(), gen);
        }
        return Ok(PRODUCTION_URL.to_string());
    }

    // Show instant splash while Go server + cloudflared tunnel start automatically
    if let Some(win) = app.get_webview_window("main") {
        if let Ok(url) = splash_html("Starting personal Go server & Cloudflare tunnel...").parse() {
            let _ = win.navigate(url);
        }
    }
    emit_status(
        &app,
        &state,
        PublicStatus {
            state: "starting".to_string(),
            url: String::new(),
            message: "Starting Go personal server...".to_string(),
        },
    );

    let app_clone = app.clone();
    let state_clone = state.inner().clone();
    thread::spawn(move || {
        if let Err(err) = start_go_personal_server(&app_clone, &state_clone, gen) {
            log_line(&format!("start_go_personal_server error: {err}"));
            if is_active_personal_gen(&state_clone, gen) {
                emit_status(
                    &app_clone,
                    &state_clone,
                    PublicStatus {
                        state: "error".to_string(),
                        url: String::new(),
                        message: err,
                    },
                );
            }
        }
    });
    Ok("starting".to_string())
}

#[tauri::command]
fn retry_tunnel(app: AppHandle, state: State<'_, AppState>) -> bool {
    let (port, gen) = {
        let Ok(mut guard) = state.lock() else {
            return false;
        };
        if guard.mode != "personal" || guard.local_port == 0 {
            return false;
        }
        guard.generation = guard.generation.wrapping_add(1);
        (guard.local_port, guard.generation)
    };
    log_line(&format!("retry_tunnel on port {port} (gen={gen})"));
    emit_status(
        &app,
        &state,
        PublicStatus {
            state: "connecting".to_string(),
            url: String::new(),
            message: "Retrying public HTTPS tunnel...".to_string(),
        },
    );
    spawn_cloudflared_tunnel(app, state.inner().clone(), port, gen, false);
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateInfo {
    has_update: bool,
    current_version: String,
    latest_version: String,
    download_url: String,
    asset_name: String,
    is_portable: bool,
    can_auto_install: bool,
    release_url: String,
}

#[derive(Debug, Clone, Serialize)]
struct DownloadResult {
    ok: bool,
    path: Option<String>,
    error: Option<String>,
}

fn compare_semver(a: &str, b: &str) -> i32 {
    let parse = |s: &str| -> Vec<i64> {
        s.trim()
            .trim_start_matches(['v', 'V'])
            .split('.')
            .map(|p| p.parse::<i64>().unwrap_or(0))
            .collect()
    };
    let pa = parse(a);
    let pb = parse(b);
    let n = pa.len().max(pb.len());
    for i in 0..n {
        let va = *pa.get(i).unwrap_or(&0);
        let vb = *pb.get(i).unwrap_or(&0);
        if va != vb {
            return if va > vb { 1 } else { -1 };
        }
    }
    0
}

fn fetch_latest_release_json() -> Option<serde_json::Value> {
    let curl_bin = if cfg!(target_os = "windows") {
        "curl.exe"
    } else {
        "curl"
    };
    let endpoints = [
        "https://warpdrop.minta1234.com/api/latest-release",
        "https://api.github.com/repos/Minta1234/WarpDrop/releases/latest",
    ];
    for url in endpoints {
        let mut cmd = Command::new(curl_bin);
        cmd.args([
            "-sS",
            "-L",
            "--max-time",
            "10",
            "-H",
            "User-Agent: WarpDrop-Updater",
            "-H",
            "Accept: application/vnd.github+json",
            url,
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
        hide_console(&mut cmd);
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                    if val.get("tag_name").and_then(|v| v.as_str()).is_some() {
                        return Some(val);
                    }
                }
            }
        }
    }
    None
}

fn resolve_update_download_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            let dl = PathBuf::from(profile).join("Downloads");
            if dl.is_dir() {
                return dl;
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let dl = PathBuf::from(home).join("Downloads");
            if dl.is_dir() {
                return dl;
            }
        }
    }
    std::env::temp_dir()
}

fn extract_filename_from_url(url: &str) -> String {
    let without_query = url.split('?').next().unwrap_or(url);
    let raw = without_query
        .rsplit('/')
        .next()
        .unwrap_or("WarpDrop-update.exe");
    let sanitized: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if sanitized.is_empty() {
        "WarpDrop-update.exe".to_string()
    } else {
        sanitized
    }
}

#[tauri::command]
async fn check_for_updates(app: AppHandle) -> Result<UpdateInfo, String> {
    let current_version = app.package_info().version.to_string();
    let fallback = UpdateInfo {
        has_update: false,
        current_version: current_version.clone(),
        latest_version: String::new(),
        download_url: String::new(),
        asset_name: String::new(),
        is_portable: false,
        can_auto_install: false,
        release_url: "https://github.com/Minta1234/WarpDrop/releases/latest".to_string(),
    };

    let release_opt = tauri::async_runtime::spawn_blocking(fetch_latest_release_json)
        .await
        .map_err(|e| e.to_string())?;
    let Some(release) = release_opt else {
        return Ok(fallback);
    };

    let latest_version = release
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim_start_matches(['v', 'V'])
        .to_string();
    let has_update = !latest_version.is_empty() && compare_semver(&latest_version, &current_version) > 0;
    let release_url = release
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or("https://github.com/Minta1234/WarpDrop/releases/latest")
        .to_string();

    let mut download_url = release_url.clone();
    let mut asset_name = String::new();
    let mut can_auto_install = false;

    if let Some(assets) = release.get("assets").and_then(|v| v.as_array()) {
        let find_asset = |pred: &dyn Fn(&str) -> bool| -> Option<(String, String)> {
            for a in assets {
                let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let url = a
                    .get("browser_download_url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !name.is_empty() && !url.is_empty() && pred(&name.to_ascii_lowercase()) {
                    return Some((name.to_string(), url.to_string()));
                }
            }
            None
        };

        #[cfg(target_os = "windows")]
        {
            if let Some((n, u)) = find_asset(&|n| n.ends_with("-lowram-setup.exe"))
                .or_else(|| find_asset(&|n| n.ends_with("-setup.exe")))
                .or_else(|| find_asset(&|n| n.ends_with(".exe")))
            {
                asset_name = n;
                download_url = u;
                can_auto_install = true;
            }
        }
        #[cfg(target_os = "linux")]
        {
            if let Some((n, u)) = find_asset(&|n| n.ends_with("-lowram.tar.gz"))
                .or_else(|| find_asset(&|n| n.ends_with(".appimage")))
            {
                asset_name = n;
                download_url = u;
                can_auto_install = false;
            }
        }
        #[cfg(target_os = "macos")]
        {
            if let Some((n, u)) = find_asset(&|n| n.ends_with(".dmg")) {
                asset_name = n;
                download_url = u;
                can_auto_install = false;
            }
        }
    }

    let info = UpdateInfo {
        has_update,
        current_version,
        latest_version,
        download_url,
        asset_name,
        is_portable: false,
        can_auto_install,
        release_url,
    };

    if info.has_update {
        let _ = app.emit("warpdrop:update-available", info.clone());
    }
    Ok(info)
}

#[tauri::command]
async fn download_and_install_update(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
) -> Result<DownloadResult, String> {
    if !url.starts_with("https://") {
        return Ok(DownloadResult {
            ok: false,
            path: None,
            error: Some("Invalid HTTPS download URL".to_string()),
        });
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = state;
        let _ = open_external(url);
        return Ok(DownloadResult {
            ok: true,
            path: None,
            error: None,
        });
    }

    #[cfg(target_os = "windows")]
    {
        let _ = app.emit(
            "warpdrop:update-progress",
            serde_json::json!({ "percent": 5, "state": "downloading" }),
        );

        let dest_path = resolve_update_download_dir().join(extract_filename_from_url(&url));
        let dest_str = dest_path.to_string_lossy().to_string();
        let url_clone = url.clone();
        let dest_clone = dest_path.clone();

        let dl_res = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let mut cmd = Command::new("curl.exe");
            cmd.args([
                "-sS",
                "-L",
                "--fail",
                "--max-time",
                "180",
                "-H",
                "User-Agent: WarpDrop-Updater",
                "-o",
                &dest_clone.to_string_lossy(),
                &url_clone,
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
            hide_console(&mut cmd);
            let out = cmd.output().map_err(|e| e.to_string())?;
            if !out.status.success() {
                let _ = std::fs::remove_file(&dest_clone);
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                return Err(if err.is_empty() {
                    format!("curl failed ({})", out.status)
                } else {
                    err
                });
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?;

        if let Err(err) = dl_res {
            let _ = app.emit(
                "warpdrop:update-progress",
                serde_json::json!({ "state": "error", "message": err }),
            );
            return Ok(DownloadResult {
                ok: false,
                path: None,
                error: Some(err),
            });
        }

        let _ = app.emit(
            "warpdrop:update-progress",
            serde_json::json!({ "percent": 100, "state": "installing", "path": dest_str }),
        );

        let mut launch = Command::new("cmd");
        launch
            .args(["/C", "start", "", &dest_str])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        hide_console(&mut launch);
        if let Err(e) = launch.spawn() {
            return Ok(DownloadResult {
                ok: false,
                path: Some(dest_str),
                error: Some(e.to_string()),
            });
        }

        let app_exit = app.clone();
        let state_exit = state.inner().clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(600));
            cleanup_processes(&state_exit);
            app_exit.exit(0);
        });

        Ok(DownloadResult {
            ok: true,
            path: Some(dest_str),
            error: None,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SavePickResult {
    canceled: bool,
    save_id: Option<String>,
    path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FolderPickResult {
    canceled: bool,
    folder_id: Option<String>,
    path: Option<String>,
}

fn sanitize_save_filename(name: &str) -> String {
    let trimmed = name.trim();
    let cleaned: String = trimmed
        .chars()
        .map(|c| {
            if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    if cleaned.is_empty() {
        "warpdrop-file".to_string()
    } else {
        cleaned
    }
}

fn next_handle_id(guard: &mut SharedState, prefix: &str) -> String {
    let id = guard.next_id;
    guard.next_id = guard.next_id.wrapping_add(1);
    format!("{prefix}-{id}")
}

#[tauri::command]
async fn pick_save_path(
    state: State<'_, AppState>,
    default_name: String,
) -> Result<SavePickResult, String> {
    let clean_name = sanitize_save_filename(&default_name);
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_file_name(&clean_name)
            .save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(path) = chosen else {
        return Ok(SavePickResult {
            canceled: true,
            save_id: None,
            path: None,
        });
    };

    let file = File::create(&path).map_err(|e| format!("Failed to create file: {e}"))?;
    let path_str = path.to_string_lossy().to_string();
    let save_id = {
        let mut guard = state.lock().map_err(|_| "State lock poisoned".to_string())?;
        let id = next_handle_id(&mut guard, "save");
        guard.open_saves.insert(id.clone(), (file, path));
        id
    };

    Ok(SavePickResult {
        canceled: false,
        save_id: Some(save_id),
        path: Some(path_str),
    })
}

#[tauri::command]
async fn pick_save_folder(state: State<'_, AppState>) -> Result<FolderPickResult, String> {
    let chosen = tauri::async_runtime::spawn_blocking(|| rfd::FileDialog::new().pick_folder())
        .await
        .map_err(|e| e.to_string())?;

    let Some(dir) = chosen else {
        return Ok(FolderPickResult {
            canceled: true,
            folder_id: None,
            path: None,
        });
    };

    let path_str = dir.to_string_lossy().to_string();
    let folder_id = {
        let mut guard = state.lock().map_err(|_| "State lock poisoned".to_string())?;
        let id = next_handle_id(&mut guard, "dir");
        guard.open_folders.insert(id.clone(), dir);
        id
    };

    Ok(FolderPickResult {
        canceled: false,
        folder_id: Some(folder_id),
        path: Some(path_str),
    })
}

#[tauri::command]
fn begin_folder_save(
    state: State<'_, AppState>,
    folder_id: String,
    file_name: String,
) -> Result<SavePickResult, String> {
    let dir = {
        let guard = state.lock().map_err(|_| "State lock poisoned".to_string())?;
        guard
            .open_folders
            .get(&folder_id)
            .cloned()
            .ok_or_else(|| "Folder selection expired".to_string())?
    };

    let clean_name = sanitize_save_filename(&file_name);
    let target = dir.join(&clean_name);
    let file = File::create(&target).map_err(|e| format!("Failed to create file: {e}"))?;
    let path_str = target.to_string_lossy().to_string();
    let save_id = {
        let mut guard = state.lock().map_err(|_| "State lock poisoned".to_string())?;
        let id = next_handle_id(&mut guard, "save");
        guard.open_saves.insert(id.clone(), (file, target));
        id
    };

    Ok(SavePickResult {
        canceled: false,
        save_id: Some(save_id),
        path: Some(path_str),
    })
}

#[tauri::command]
async fn write_save_chunk(
    state: State<'_, AppState>,
    save_id: String,
    chunk: String,
) -> Result<bool, String> {
    let state_clone = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        let bytes = BASE64
            .decode(chunk.as_bytes())
            .map_err(|e| format!("Invalid chunk encoding: {e}"))?;
        let mut guard = state_clone
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        let (file, _) = guard
            .open_saves
            .get_mut(&save_id)
            .ok_or_else(|| "Save handle not found".to_string())?;
        file.write_all(&bytes)
            .map_err(|e| format!("Write failed: {e}"))?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn finish_save_file(
    state: State<'_, AppState>,
    save_id: String,
    cancel: bool,
) -> Result<bool, String> {
    let removed = {
        let mut guard = state.lock().map_err(|_| "State lock poisoned".to_string())?;
        guard.open_saves.remove(&save_id)
    };
    if let Some((mut file, path)) = removed {
        let _ = file.flush();
        drop(file);
        if cancel {
            let _ = std::fs::remove_file(path);
        }
    }
    Ok(true)
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("Unsupported URL scheme".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start", "", &url])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        hide_console(&mut cmd);
        cmd.spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(&url).spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open").arg(&url).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn main() {
    init_log();
    let shared: AppState = Arc::new(Mutex::new(SharedState::default()));
    let exit_state = shared.clone();

    tauri::Builder::default()
        .manage(shared)
        .invoke_handler(tauri::generate_handler![
            get_version,
            get_mode,
            get_public_status,
            switch_mode,
            retry_tunnel,
            open_external,
            check_for_updates,
            download_and_install_update,
            pick_save_path,
            pick_save_folder,
            begin_folder_save,
            write_save_chunk,
            finish_save_file
        ])
        .setup(|app| {
            let url = PRODUCTION_URL.parse().expect("valid production URL");
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("WarpDrop")
                .inner_size(1120.0, 780.0)
                .min_inner_size(420.0, 560.0)
                .resizable(true)
                .initialization_script(PRELOAD_SHIM)
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building WarpDrop Tauri application")
        .run(move |_app_handle, event| {
            if matches!(event, RunEvent::Exit) {
                log_line("WarpDrop Tauri exiting — cleaning up child processes");
                cleanup_processes(&exit_state);
            }
        });
}

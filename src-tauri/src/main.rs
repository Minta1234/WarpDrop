#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder};

const PRODUCTION_URL: &str = "https://warpdrop.minta1234.com";

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

// Injected synchronously before page scripts so loadServerInfo() never sees undefined warpdropDesktop
const PRELOAD_SHIM: &str = r#"
(() => {
  if (window.warpdropDesktop) return;
  const waitForTauri = (timeoutMs = 5000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const check = () => {
      const t = window.__TAURI__;
      if (t && t.core && typeof t.core.invoke === 'function') return resolve(t);
      if (Date.now() - t0 > timeoutMs) return reject(new Error('Tauri bridge unavailable'));
      setTimeout(check, 10);
    };
    check();
  });
  const invoke = (cmd, args) => waitForTauri().then((t) => t.core.invoke(cmd, args));
  window.warpdropDesktop = {
    isDesktop: true,
    engine: 'tauri',
    getAppVersion: () => invoke('get_version'),
    getMode: () => invoke('get_mode'),
    switchMode: (mode) => invoke('switch_mode', { mode }),
    getPublicStatus: () => invoke('get_public_status'),
    retryTunnel: () => invoke('retry_tunnel'),
    openExternal: (url) => invoke('open_external', { url }),
    onPublicStatus: (callback) => {
      let unlisten = null;
      let cancelled = false;
      waitForTauri().then((t) => {
        if (cancelled || !t.event || typeof t.event.listen !== 'function') return;
        t.event.listen('warpdrop:public-status', (ev) => callback(ev.payload))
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
    onUpdateAvailable: () => () => {},
    onUpdateProgress: () => () => {}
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
    public_status: PublicStatus,
    go_server: Option<Child>,
    tunnel: Option<Child>,
    local_port: u16,
}

impl Default for SharedState {
    fn default() -> Self {
        Self {
            mode: "public".to_string(),
            public_status: PublicStatus {
                state: "ready".to_string(),
                url: PRODUCTION_URL.to_string(),
                message: "Connected to Public server".to_string(),
            },
            go_server: None,
            tunnel: None,
            local_port: 0,
        }
    }
}

type AppState = Arc<Mutex<SharedState>>;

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

fn reemit_status_soon(app: AppHandle, state: AppState) {
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(450));
        if let Ok(guard) = state.lock() {
            let status = guard.public_status.clone();
            drop(guard);
            let _ = app.emit("warpdrop:public-status", status);
        }
    });
}

fn emit_status(app: &AppHandle, state: &AppState, next: PublicStatus) {
    if let Ok(mut guard) = state.lock() {
        guard.public_status = next.clone();
    }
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
    }
}

fn find_go_server_binary() -> Option<PathBuf> {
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
    candidates.push(PathBuf::from("dist-go").join(exe_name));
    candidates.push(PathBuf::from("..").join("dist-go").join(exe_name));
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

fn spawn_cloudflared_tunnel(app: AppHandle, state: AppState, port: u16, navigate_when_ready: bool) {
    let mut cmd = Command::new("cloudflared");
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
        Err(_) => {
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
                let local_url = format!("http://127.0.0.1:{port}");
                if let (Some(win), Ok(parsed)) = (app.get_webview_window("main"), local_url.parse()) {
                    let _ = win.navigate(parsed);
                }
            }
            return;
        }
    };

    let stderr = child.stderr.take();
    if let Ok(mut guard) = state.lock() {
        kill_child(&mut guard.tunnel);
        guard.tunnel = Some(child);
    }

    if let Some(stream) = stderr {
        thread::spawn(move || {
            let reader = BufReader::new(stream);
            let started = Instant::now();
            let mut found_url: Option<String> = None;
            let mut edge_ready = false;
            let mut navigated = false;

            for line in reader.lines().map_while(Result::ok) {
                if state.lock().map(|g| g.mode != "personal").unwrap_or(true) {
                    break;
                }
                if found_url.is_none() {
                    if let Some(url) = extract_trycloudflare_url(&line) {
                        found_url = Some(url);
                        emit_status(
                            &app,
                            &state,
                            PublicStatus {
                                state: "connecting".to_string(),
                                url: String::new(),
                                message: "Tunnel URL allocated — waiting for Cloudflare edge...".to_string(),
                            },
                        );
                    }
                }
                if !edge_ready && line.to_ascii_lowercase().contains("registered tunnel connection") {
                    edge_ready = true;
                }
                if (edge_ready || started.elapsed() > Duration::from_secs(15)) && found_url.is_some() {
                    let url = found_url.clone().unwrap();
                    emit_status(
                        &app,
                        &state,
                        PublicStatus {
                            state: "ready".to_string(),
                            url,
                            message: "Public HTTPS link ready".to_string(),
                        },
                    );
                    if navigate_when_ready && !navigated {
                        navigated = true;
                        let local_url = format!("http://127.0.0.1:{port}");
                        if let (Some(win), Ok(parsed)) =
                            (app.get_webview_window("main"), local_url.parse())
                        {
                            let _ = win.navigate(parsed);
                            reemit_status_soon(app.clone(), state.clone());
                        }
                    }
                    break;
                }
            }

            // If tunnel exited before becoming ready, still open Personal LAN mode
            if navigate_when_ready
                && !navigated
                && state.lock().map(|g| g.mode == "personal").unwrap_or(false)
            {
                emit_status(
                    &app,
                    &state,
                    PublicStatus {
                        state: "error".to_string(),
                        url: String::new(),
                        message: "Tunnel unavailable — LAN mode ready.".to_string(),
                    },
                );
                let local_url = format!("http://127.0.0.1:{port}");
                if let (Some(win), Ok(parsed)) = (app.get_webview_window("main"), local_url.parse()) {
                    let _ = win.navigate(parsed);
                }
            }
        });
    }
}

fn start_go_personal_server(app: &AppHandle, state: &AppState) -> Result<u16, String> {
    let bin = find_go_server_binary()
        .ok_or_else(|| "Go server binary not found (warpdrop-server.exe)".to_string())?;

    let mut cmd = Command::new(bin);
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

    if let Ok(mut guard) = state.lock() {
        kill_child(&mut guard.tunnel);
        kill_child(&mut guard.go_server);
        guard.go_server = Some(child);
        guard.local_port = port;
    }

    spawn_cloudflared_tunnel(app.clone(), state.clone(), port, true);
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
    if let Ok(mut guard) = state.lock() {
        guard.mode = target.to_string();
    }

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
            reemit_status_soon(app.clone(), state.inner().clone());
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
        if let Err(err) = start_go_personal_server(&app_clone, &state_clone) {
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
    });
    Ok("starting".to_string())
}

#[tauri::command]
fn retry_tunnel(app: AppHandle, state: State<'_, AppState>) -> bool {
    let port = state.lock().map(|g| g.local_port).unwrap_or(0);
    if port == 0 {
        return false;
    }
    emit_status(
        &app,
        &state,
        PublicStatus {
            state: "connecting".to_string(),
            url: String::new(),
            message: "Retrying public HTTPS tunnel...".to_string(),
        },
    );
    spawn_cloudflared_tunnel(app, state.inner().clone(), port, false);
    true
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
            open_external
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
                cleanup_processes(&exit_state);
            }
        });
}

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

const PRODUCTION_URL: &str = "https://warpdrop.minta1234.com";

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
            let _ = Command::new("taskkill")
                .args(["/PID", &pid, "/T", "/F"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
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

    let mut candidates = vec![
        PathBuf::from("dist-go").join(exe_name),
        PathBuf::from("..").join("dist-go").join(exe_name),
    ];
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(dir) = current_exe.parent() {
            candidates.push(dir.join(exe_name));
            candidates.push(dir.join("dist-go").join(exe_name));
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

fn spawn_cloudflared_tunnel(app: AppHandle, state: AppState, port: u16) {
    let mut cmd = Command::new("cloudflared");
    cmd.args([
        "tunnel",
        "--url",
        &format!("http://127.0.0.1:{port}"),
        "--no-autoupdate",
    ])
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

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
            let mut found_url: Option<String> = None;
            let mut edge_ready = false;

            for line in reader.lines().map_while(Result::ok) {
                if found_url.is_none() {
                    if let Some(url) = extract_trycloudflare_url(&line) {
                        found_url = Some(url.clone());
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
                if edge_ready {
                    if let Some(url) = found_url.clone() {
                        emit_status(
                            &app,
                            &state,
                            PublicStatus {
                                state: "ready".to_string(),
                                url,
                                message: "Public HTTPS link ready".to_string(),
                            },
                        );
                        break;
                    }
                }
            }
        });
    }
}

fn start_go_personal_server(app: &AppHandle, state: &AppState) -> Result<u16, String> {
    let bin = find_go_server_binary()
        .ok_or_else(|| "Go server binary not found (run npm run build:go first)".to_string())?;

    let mut child = Command::new(bin)
        .env("PORT", "0")
        .env("HOST", "0.0.0.0")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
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

    spawn_cloudflared_tunnel(app.clone(), state.clone(), port);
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
        }
        return Ok(PRODUCTION_URL.to_string());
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
    let port = start_go_personal_server(&app, &state)?;
    let local_url = format!("http://127.0.0.1:{port}");
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.navigate(local_url.parse().map_err(|e| format!("{e}"))?);
    }
    Ok(local_url)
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
    spawn_cloudflared_tunnel(app, state.inner().clone(), port);
    true
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("Unsupported URL scheme".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("cmd")
            .args(["/C", "start", "", &url])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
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
            if let Some(win) = app.get_webview_window("main") {
                if let Ok(url) = PRODUCTION_URL.parse() {
                    let _ = win.navigate(url);
                }
            }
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

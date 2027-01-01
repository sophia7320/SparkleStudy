#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::{BufRead, BufReader},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex},
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Serialize;
use tauri::{Manager, State};

#[derive(Clone, Serialize)]
struct SidecarInfo {
    port: u16,
    token: String,
    pid: u32,
}

fn parse_sidecar_line(line: &str) -> Result<(u16, String), String> {
    let mut port = None;
    let mut token = None;
    for part in line.split_whitespace() {
        if let Some(raw) = part.strip_prefix("PORT=") {
            port = Some(
                raw.parse::<u16>()
                    .map_err(|e| format!("invalid PORT in '{line}': {e}"))?,
            );
        } else if let Some(raw) = part.strip_prefix("TOKEN=") {
            if raw.len() < 32
                || raw.len() % 2 != 0
                || !raw.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(format!("invalid TOKEN in '{line}'"));
            }
            token = Some(raw.to_string());
        }
    }
    match (port, token) {
        (Some(port), Some(token)) => Ok((port, token)),
        _ => Err(format!("sidecar line missing PORT or TOKEN: '{line}'")),
    }
}

struct SidecarState {
    info: Result<SidecarInfo, String>,
    child: Mutex<Option<Child>>,
}

fn project_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("src-tauri has a parent directory")
        .to_path_buf()
}

fn verification_dir() -> PathBuf {
    project_root().join("verification")
}

#[tauri::command]
fn sidecar_info(state: State<'_, SidecarState>) -> Result<SidecarInfo, String> {
    state.info.clone()
}

#[tauri::command]
fn write_results(json: String) -> Result<serde_json::Value, String> {
    let dir = verification_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("results.json");
    std::fs::write(&path, json.as_bytes()).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "path": path.display().to_string(),
        "bytes": json.len(),
    }))
}

#[tauri::command]
fn save_screenshot(data_url: String) -> Result<serde_json::Value, String> {
    let (meta, b64) = data_url.split_once(',').ok_or("invalid data URL")?;
    if meta != "data:image/png;base64" {
        return Err(format!("unexpected data URL meta: {meta}"));
    }
    let bytes = BASE64.decode(b64).map_err(|e| e.to_string())?;
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err("decoded screenshot is not a PNG".into());
    }
    let dir = verification_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("panel-screenshot.png");
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "path": path.display().to_string(),
        "bytes": bytes.len(),
    }))
}

#[tauri::command]
fn close_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg_attr(debug_assertions, allow(unused_variables))]
fn spawn_sidecar(app: &tauri::AppHandle) -> Result<(SidecarInfo, Child), String> {
    #[cfg(debug_assertions)]
    let (node, script, cwd) = {
        let root = project_root();
        (PathBuf::from("node"), root.join("sidecar").join("server.mjs"), root)
    };
    #[cfg(not(debug_assertions))]
    let (node, script, cwd) = {
        let resource_dir = app
            .path()
            .resource_dir()
            .map_err(|e| format!("resource dir unavailable: {e}"))?;
        let exe_dir = std::env::current_exe()
            .map_err(|e| format!("current exe unavailable: {e}"))?
            .parent()
            .ok_or("current exe has no parent directory")?
            .to_path_buf();
        let node = exe_dir.join("sparkelstudy-node");
        if !node.exists() {
            return Err(format!("sidecar runtime not found: {}", node.display()));
        }
        (
            node,
            resource_dir.join("sidecar").join("server.mjs"),
            resource_dir.join("sidecar"),
        )
    };

    if !script.exists() {
        return Err(format!("sidecar script not found: {}", script.display()));
    }
    eprintln!(
        "[sparkelstudy] sidecar runtime: {} {}",
        node.display(),
        script.display()
    );

    let mut command = Command::new(&node);
    command
        .arg(&script)
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    #[cfg(not(debug_assertions))]
    command.env("SPARKEL_RELEASE", "1");
    let mut child = command
        .spawn()
        .map_err(|e| format!("failed to spawn node sidecar ({}): {e}", node.display()))?;

    let stdout = child.stdout.take().ok_or("sidecar stdout unavailable")?;
    let (tx, rx) = mpsc::channel::<Result<(u16, String), String>>();
    std::thread::spawn(move || {
        let mut sent = false;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if !sent && line.split_whitespace().any(|p| p.starts_with("PORT=")) {
                let parsed = parse_sidecar_line(&line);
                let _ = tx.send(parsed);
                sent = true;
            }
        }
        if !sent {
            let _ = tx.send(Err("sidecar exited before announcing PORT/TOKEN".into()));
        }
    });

    match rx.recv_timeout(Duration::from_secs(10)) {
        Ok(Ok((port, token))) => Ok((
            SidecarInfo {
                port,
                token,
                pid: child.id(),
            },
            child,
        )),
        Ok(Err(e)) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(e)
        }
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(format!("timed out waiting for sidecar port: {e}"))
        }
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let (info, child) = match spawn_sidecar(app.handle()) {
                Ok((info, child)) => (Ok(info), Some(child)),
                Err(e) => {
                    eprintln!("[sparkelstudy] sidecar setup failed: {e}");
                    (Err(e), None)
                }
            };
            app.manage(SidecarState {
                info,
                child: Mutex::new(child),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            sidecar_info,
            write_results,
            save_screenshot,
            close_app
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<SidecarState>() {
                    if let Some(mut child) = state.child.lock().ok().and_then(|mut guard| guard.take()) {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                }
            }
        });
}

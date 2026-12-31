#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::{BufRead, BufReader},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Serialize;
use tauri::{webview::PageLoadEvent, Manager, State, WebviewUrl, WebviewWindowBuilder};
use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};

static CAPTURE_SEQ: AtomicU64 = AtomicU64::new(0);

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

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((width, height))
}

#[tauri::command(rename_all = "snake_case")]
async fn capture_panel(
    app: tauri::AppHandle,
    url: String,
    width: Option<f64>,
    height: Option<f64>,
    settle_ms: Option<u64>,
    timeout_ms: Option<u64>,
) -> Result<serde_json::Value, String> {
    let started = std::time::Instant::now();
    let w = width.unwrap_or(1280.0).clamp(100.0, 1280.0);
    let h = height.unwrap_or(800.0).clamp(100.0, 4000.0);
    let settle = Duration::from_millis(settle_ms.unwrap_or(350).min(2000));
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(3000).clamp(100, 5000));
    let parsed = tauri::Url::parse(&url).map_err(|e| format!("invalid capture url: {e}"))?;
    let label = format!("capture-{}", CAPTURE_SEQ.fetch_add(1, Ordering::Relaxed));

    let (load_tx, load_rx) = mpsc::channel::<()>();
    let load_tx = Arc::new(Mutex::new(Some(load_tx)));
    let load_cb = load_tx.clone();
    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(parsed))
        .title("SparkelStudy capture")
        .visible(false)
        .inner_size(w, h)
        .on_page_load(move |_w, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                if let Ok(mut guard) = load_cb.lock() {
                    if let Some(tx) = guard.take() {
                        let _ = tx.send(());
                    }
                }
            }
        })
        .build()
        .map_err(|e| format!("hidden webview create failed: {e}"))?;

    let loaded = tauri::async_runtime::spawn_blocking(move || {
        let remaining = timeout.saturating_sub(started.elapsed());
        load_rx
            .recv_timeout(remaining.max(Duration::from_millis(50)))
            .is_ok()
    })
    .await
    .unwrap_or(false);

    let sleep_for = settle.min(timeout.saturating_sub(started.elapsed()));
    if !sleep_for.is_zero() {
        std::thread::sleep(sleep_for);
    }

    let (snap_tx, snap_rx) = mpsc::channel::<Result<Vec<u8>, String>>();
    let win = window.clone();
    let snap_task = tauri::async_runtime::spawn_blocking(move || {
        let hooked = win.with_webview(move |pw| {
            let view = pw.inner();
            view.snapshot(
                SnapshotRegion::Visible,
                SnapshotOptions::NONE,
                None::<&webkit2gtk::gio::Cancellable>,
                move |res| match res {
                    Ok(surface) => {
                        let mut buf = Vec::new();
                        match surface.write_to_png(&mut buf) {
                            Ok(()) => {
                                let _ = snap_tx.send(Ok(buf));
                            }
                            Err(e) => {
                                let _ = snap_tx.send(Err(format!("png encode failed: {e}")));
                            }
                        }
                    }
                    Err(e) => {
                        let _ = snap_tx.send(Err(format!("webkit snapshot failed: {e}")));
                    }
                },
            );
        });
        if let Err(e) = hooked {
            return Err(format!("with_webview failed: {e}"));
        }
        let remaining = timeout.saturating_sub(started.elapsed());
        match snap_rx.recv_timeout(remaining.max(Duration::from_millis(100))) {
            Ok(result) => result,
            Err(_) => Err("snapshot timed out".into()),
        }
    });
    let snap = snap_task
        .await
        .unwrap_or_else(|e| Err(format!("capture task failed: {e}")));
    let scale_factor = window.scale_factor().unwrap_or(1.0);
    let _ = window.close();
    let bytes = snap?;
    let (out_width, out_height) = png_dimensions(&bytes).ok_or("snapshot is not a PNG")?;
    let image_base64 = BASE64.encode(&bytes);
    Ok(serde_json::json!({
        "image_base64": image_base64,
        "width": out_width,
        "height": out_height,
        "bytes": bytes.len(),
        "base64_bytes": image_base64.len(),
        "duration_ms": started.elapsed().as_millis() as u64,
        "loaded": loaded,
        "scale_factor": scale_factor,
        "method": "hidden_webkit_snapshot",
    }))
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

    let mut child = Command::new(&node)
        .arg(&script)
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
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
            close_app,
            capture_panel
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

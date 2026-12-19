use serde::Deserialize;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
#[cfg(target_os = "macos")]
use tauri::menu::Submenu;
#[cfg(not(target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Deserialize)]
struct ReadyPayload {
    url: String,
    #[serde(rename = "mcpHttpUrl")]
    mcp_http_url: Option<String>,
}

struct RuntimeHandle {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    control_url: Option<String>,
    control_origin: Option<String>,
}

struct AppState {
    runtime: Arc<Mutex<RuntimeHandle>>,
    quitting: Arc<AtomicBool>,
}

impl AppState {
    fn new() -> Self {
        Self {
            runtime: Arc::new(Mutex::new(RuntimeHandle {
                child: None,
                stdin: None,
                control_url: None,
                control_origin: None,
            })),
            quitting: Arc::new(AtomicBool::new(false)),
        }
    }

    fn stop_runtime(&self) {
        let (stdin, child) = {
            let mut guard = self.runtime.lock().unwrap();
            (guard.stdin.take(), guard.child.take())
        };
        // Dropping stdin signals desktop-runtime.js (SSH_MANAGER_PARENT_WATCH=1) to shut down cleanly.
        drop(stdin);
        if let Some(mut child) = child {
            for _ in 0..25 {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                thread::sleep(Duration::from_millis(80));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn show_main_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
        let _ = app.show();
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn strip_win_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(s) = path.to_str() {
            if let Some(stripped) = s.strip_prefix(r"\\?\") {
                return PathBuf::from(stripped);
            }
        }
    }
    path
}

fn resolve_runtime_paths(app: &AppHandle) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let node_name = if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    };

    if let Ok(res_dir) = app.path().resource_dir() {
        let runtime_dir = strip_win_verbatim(res_dir).join("runtime");
        let node_bin = runtime_dir.join("bin").join(node_name);
        let engine_dir = runtime_dir.join("engine");
        let entry = engine_dir.join("src").join("desktop-runtime.js");
        if node_bin.is_file() && entry.is_file() {
            return Ok((node_bin, entry, engine_dir));
        }
    }

    // Development fallback when running `tauri dev` from a source checkout
    let manifest_dir = strip_win_verbatim(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    let local_runtime = manifest_dir.join("runtime");
    let local_node = local_runtime.join("bin").join(node_name);
    let local_engine = local_runtime.join("engine");
    let local_entry = local_engine.join("src").join("desktop-runtime.js");
    if local_node.is_file() && local_entry.is_file() {
        return Ok((local_node, local_entry, local_engine));
    }

    let repo_root = manifest_dir
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .map(PathBuf::from)
        .ok_or_else(|| "Could not resolve repository root".to_string())?;
    let dev_entry = repo_root.join("src").join("desktop-runtime.js");
    if dev_entry.is_file() {
        return Ok((PathBuf::from(node_name), dev_entry, repo_root));
    }

    Err("Bundled Node runtime or desktop-runtime.js not found".to_string())
}

fn spawn_runtime(app: &AppHandle, smoke_test: bool) -> Result<(), String> {
    let (node_bin, entry, cwd) = resolve_runtime_paths(app)?;

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&entry)
        .current_dir(&cwd)
        .env("SSH_MANAGER_PARENT_WATCH", "1")
        .env("SSH_MANAGER_APP_PID", std::process::id().to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Ok(exe) = std::env::current_exe() {
        cmd.env("SSH_MANAGER_APP_EXE", strip_win_verbatim(exe));
    }

    if smoke_test {
        cmd.env("SSH_MANAGER_HTTP_PORT", "0");
    }

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start bundled Node runtime ({}): {}", node_bin.display(), e))?;

    let stdin = child.stdin.take();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture runtime stdout".to_string())?;
    let stderr = child.stderr.take();
    let stderr_tail = Arc::new(Mutex::new(String::new()));
    if let Some(stderr) = stderr {
        let tail = Arc::clone(&stderr_tail);
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                let mut buf = tail.lock().unwrap();
                buf.push_str(&line);
                buf.push('\n');
                if buf.len() > 4096 {
                    let cut = buf.len() - 4096;
                    buf.drain(..cut);
                }
            }
        });
    }

    let state = app.state::<AppState>();
    {
        let mut guard = state.runtime.lock().unwrap();
        guard.child = Some(child);
        guard.stdin = stdin;
    }

    let app_handle = app.clone();
    let runtime_arc = Arc::clone(&state.runtime);
    let quitting_arc = Arc::clone(&state.quitting);

    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        let mut ready_seen = false;
        for line in reader.lines().map_while(Result::ok) {
            if line.trim() == "SSH_MANAGER_DESKTOP_QUIT" {
                quitting_arc.store(true, Ordering::SeqCst);
                app_handle.state::<AppState>().stop_runtime();
                app_handle.exit(0);
                return;
            }
            if let Some(json_str) = line.strip_prefix("SSH_MANAGER_DESKTOP_READY ") {
                if let Ok(payload) = serde_json::from_str::<ReadyPayload>(json_str) {
                    ready_seen = true;
                    if let Ok(parsed) = Url::parse(&payload.url) {
                        let origin = parsed.origin().ascii_serialization();
                        {
                            let mut guard = runtime_arc.lock().unwrap();
                            guard.control_url = Some(payload.url.clone());
                            guard.control_origin = Some(origin);
                        }

                        if smoke_test {
                            if let Ok(result_path) = std::env::var("SSH_RELEASE_SMOKE_RESULT") {
                                let out = serde_json::json!({
                                    "ok": true,
                                    "url": payload.url,
                                    "mcpHttpUrl": payload.mcp_http_url,
                                    "version": app_handle.package_info().version.to_string(),
                                });
                                let _ = std::fs::write(result_path, out.to_string());
                            }
                            quitting_arc.store(true, Ordering::SeqCst);
                            app_handle.state::<AppState>().stop_runtime();
                            app_handle.exit(0);
                            return;
                        }

                        let sep = if payload.url.contains('?') { '&' } else { '?' };
                        let shell = if cfg!(target_os = "macos") { "macos" } else { "overlay" };
                        let target = format!("{}{}shell={}", payload.url, sep, shell);
                        if let Ok(nav_url) = Url::parse(&target) {
                            if let Some(window) = app_handle.get_webview_window("main") {
                                let _ = window.navigate(nav_url);
                            }
                            show_main_window(&app_handle);
                        }
                    }
                }
            }
        }
        if smoke_test && !ready_seen {
            if let Ok(result_path) = std::env::var("SSH_RELEASE_SMOKE_RESULT") {
                let tail = stderr_tail.lock().unwrap().trim().to_string();
                let msg = if tail.is_empty() {
                    "Desktop runtime exited before ready".to_string()
                } else {
                    format!("Desktop runtime exited before ready: {}", tail)
                };
                let _ = std::fs::write(
                    result_path,
                    serde_json::json!({ "ok": false, "error": msg }).to_string(),
                );
            }
            app_handle.exit(1);
        }
    });

    Ok(())
}

fn setup_tray(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let show_item = MenuItem::with_id(app, "show", "Show SSH Manager", true, None::<&str>)?;
    let browser_item = MenuItem::with_id(app, "browser", "Open in browser", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit SSH Manager", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &browser_item, &sep, &quit_item])?;

    #[cfg(target_os = "macos")]
    let icon = Image::from_bytes(include_bytes!("../icons/trayTemplate.png"))?;
    #[cfg(not(target_os = "macos"))]
    let icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .tooltip("SSH Manager")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "browser" => {
                let url = app.state::<AppState>().runtime.lock().unwrap().control_url.clone();
                if let Some(url) = url {
                    let _ = app.opener().open_url(url, None::<&str>);
                }
            }
            "quit" => {
                let state = app.state::<AppState>();
                state.quitting.store(true, Ordering::SeqCst);
                state.stop_runtime();
                app.exit(0);
            }
            _ => {}
        });

    #[cfg(target_os = "macos")]
    {
        builder = builder.icon_as_template(true).show_menu_on_left_click(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.show_menu_on_left_click(false).on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    }

    builder.build(app)?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn setup_macos_menu(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let app_menu = Submenu::with_items(
        app,
        "SSH Manager",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    let menu = Menu::with_items(app, &[&app_menu, &edit_menu, &window_menu])?;
    app.set_menu(menu)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let smoke_test = std::env::args().any(|arg| arg == "--release-smoke-test");

    let mut builder = tauri::Builder::default()
        .manage(AppState::new())
        .plugin(tauri_plugin_opener::init());

    if !smoke_test {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }));
    }

    let app = builder
        .setup(move |app| {
            let handle = app.handle();

            #[cfg(target_os = "macos")]
            {
                let _ = setup_macos_menu(handle);
            }

            if !smoke_test {
                let runtime_arc = Arc::clone(&handle.state::<AppState>().runtime);
                let opener_handle = handle.clone();

                let mut win_builder = WebviewWindowBuilder::new(
                    app,
                    "main",
                    WebviewUrl::App("index.html".into()),
                )
                .title("SSH Manager")
                .inner_size(960.0, 640.0)
                .min_inner_size(760.0, 500.0)
                .visible(false)
                .center()
                .on_navigation(move |url| {
                    let scheme = url.scheme();
                    if scheme == "tauri" || scheme == "about" {
                        return true;
                    }
                    if let Some(host) = url.host_str() {
                        if host == "tauri.localhost" {
                            return true;
                        }
                    }
                    let allowed_origin = runtime_arc.lock().unwrap().control_origin.clone();
                    if let Some(origin) = allowed_origin {
                        if url.origin().ascii_serialization() == origin {
                            return true;
                        }
                    }
                    let _ = opener_handle.opener().open_url(url.as_str(), None::<&str>);
                    false
                });

                #[cfg(target_os = "macos")]
                {
                    win_builder = win_builder
                        .title_bar_style(tauri::TitleBarStyle::Overlay)
                        .hidden_title(true);
                }
                #[cfg(target_os = "windows")]
                {
                    win_builder = win_builder.decorations(false).shadow(true);
                }

                let window = win_builder.build()?;

                let quitting_close = Arc::clone(&handle.state::<AppState>().quitting);
                let win_for_events = window.clone();
                #[cfg(target_os = "macos")]
                let app_for_close = handle.clone();
                window.on_window_event(move |event| match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        if !quitting_close.load(Ordering::SeqCst) {
                            api.prevent_close();
                            let _ = win_for_events.hide();
                            #[cfg(target_os = "macos")]
                            let _ = app_for_close
                                .set_activation_policy(tauri::ActivationPolicy::Accessory);
                        }
                    }
                    #[cfg(target_os = "windows")]
                    WindowEvent::Resized(_) => {
                        if !quitting_close.load(Ordering::SeqCst)
                            && win_for_events.is_minimized().unwrap_or(false)
                        {
                            let _ = win_for_events.hide();
                        }
                    }
                    _ => {}
                });

                setup_tray(handle)?;
            }

            spawn_runtime(handle, smoke_test).map_err(|e| std::io::Error::other(e))?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building SSH Manager desktop application");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } => {
            let state = app_handle.state::<AppState>();
            state.quitting.store(true, Ordering::SeqCst);
            state.stop_runtime();
        }
        RunEvent::Exit => {
            app_handle.state::<AppState>().stop_runtime();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            show_main_window(app_handle);
        }
        _ => {}
    });
}

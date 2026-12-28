//! 前端可调用的 Rust 命令：界面切换、后端状态、重启、日志。

use std::sync::atomic::Ordering;

use serde::Serialize;
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_notification::NotificationExt;

use crate::{
    apply_mode,
    backend::{self, BackendStatus},
    platform, AppState,
};

#[derive(Serialize)]
pub struct DesktopStatus {
    pub platform: &'static str,
    pub version: &'static str,
    pub ui_mode: String,
    pub port: u16,
    pub backend: BackendStatus,
    pub log_tail: String,
    pub crash_tail: String,
}

fn snapshot(app: &AppHandle) -> DesktopStatus {
    let state = app.state::<AppState>();
    let settings = state.settings();
    let backend = state.backend.status();
    DesktopStatus {
        platform: platform::PLATFORM_LABEL,
        version: env!("CARGO_PKG_VERSION"),
        ui_mode: settings.ui_mode,
        port: state.active_port(),
        log_tail: backend::tail_log(&backend::log_path(), 4000),
        crash_tail: backend::tail_log(&backend::crash_log_path(), 2000),
        backend,
    }
}

/// 打开设置（官方 settings-v2 的液态玻璃副本）。
/// 在玻璃界面内原地滑入抽屉，不跳转页面、不重载、不丢会话状态；
/// 若当前停在官方界面，则平滑切回玻璃设置抽屉。
#[tauri::command]
pub fn open_settings(app: AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let (port, theme) = {
        let s = state.settings();
        (state.active_port(), s.theme.clone())
    };
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    let current = window.url().map(|u| u.to_string()).unwrap_or_default();

    {
        let mut s = match state.settings.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if s.ui_mode != "glass" {
            s.ui_mode = "glass".to_string();
            s.save();
        }
    }
    crate::update_menu_checks(&app, "glass");

    if current.contains("glass.html") {
        window
            .eval("window.__devecoSettingsToggle && window.__devecoSettingsToggle()")
            .map_err(|e| e.to_string())?;
        return Ok(());
    }

    let origin = crate::app_origin_of(&state);
    let url = format!("{origin}/glass.html?port={port}&theme={theme}&openSettings=1");
    window
        .navigate(Url::parse(&url).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn switch_ui(mode: String, action: Option<String>, app: AppHandle) -> Result<(), String> {
    crate::apply_mode_with_action(&app, &mode, action.as_deref())
}

#[tauri::command]
pub fn get_status(app: AppHandle) -> DesktopStatus {
    snapshot(&app)
}

#[tauri::command]
pub async fn restart_backend(app: AppHandle) -> Result<DesktopStatus, String> {
    let state = app.state::<AppState>();
    let settings = state.settings();
    let backend = state.backend.clone();
    // 启动后端最长要等 45 秒，放到阻塞线程池里，别卡住窗口主线程；
    // restart 内部持有生命周期锁，避免与启动时的 ensure 竞态拉起双后端。
    let status = tauri::async_runtime::spawn_blocking(move || backend.restart(&settings))
        .await
        .map_err(|e| format!("重启 DevEco 服务失败：{e}"))?;
    // 无论成功失败都同步实际端口，保证 get_status / 诊断页 / 字体快捷键注入指向同一后端
    state.active_port.store(status.port, Ordering::Relaxed);
    let snap = snapshot(&app);

    if snap.backend.ok {
        crate::sync_ui_with_backend(&app, true, snap.backend.port);
        let on_diagnostics = app
            .get_webview_window("main")
            .and_then(|w| w.url().ok())
            .map(|u| u.path().contains("diagnostics.html"))
            .unwrap_or(false);
        if on_diagnostics {
            let _ = apply_mode(&app, &snap.ui_mode);
        }
    }
    Ok(snap)
}

#[tauri::command]
pub fn open_logs() -> Result<(), String> {
    let path = backend::log_path();
    if !path.exists() {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&path, "");
    }
    platform::reveal_path(&path)
}

#[tauri::command]
pub fn get_log_tail(max_bytes: Option<usize>) -> String {
    backend::tail_log(&backend::log_path(), max_bytes.unwrap_or(4000).min(65536))
}

/// 便于诊断页直接跳转后端
#[tauri::command]
pub fn open_official(app: AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let port = state.active_port();
    let url = Url::parse(&crate::official_url(&state, port)).map_err(|e| e.to_string())?;
    if let Some(window) = app.get_webview_window("main") {
        window.navigate(url).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 发送系统通知：前端在 Agent 完成 / 需要授权 / 出错时调用，开关由设置面板控制。
#[tauri::command]
pub fn notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}

/// 保存深浅色主题并在当前已停在官方页面时立即同步。
#[tauri::command]
pub fn set_theme_prefs(theme: String, app: AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    {
        let mut s = match state.settings.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        s.set_theme(theme);
    }
    let theme = state.settings().theme.clone();
    let on_backend = app
        .get_webview_window("main")
        .and_then(|w| w.url().ok())
        .zip(
            crate::backend_origin(state.active_port())
                .parse::<Url>()
                .ok(),
        )
        .map(|(cur, backend)| cur.origin() == backend.origin())
        .unwrap_or(false);
    if on_backend {
        if let Some(window) = app.get_webview_window("main") {
            let js = serde_json::to_string(&theme).unwrap_or_else(|_| "\"dark\"".into());
            let _ = window.eval(format!(
                "try{{localStorage.setItem('opencode-color-scheme',{js});document.documentElement.dataset.colorScheme={js};}}catch(e){{}}window.__devecoApplyTheme&&window.__devecoApplyTheme({js});"
            ));
        }
    }
    Ok(())
}

/// 保存字体偏好供官方界面同步，并在当前已停在官方页面时立即生效。
#[tauri::command]
pub fn set_font_prefs(
    ui_font: Option<String>,
    mono_font: Option<String>,
    app: AppHandle,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    {
        let mut s = match state.settings.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        s.set_fonts(ui_font, mono_font);
    }
    let s = state.settings();
    let on_backend = app
        .get_webview_window("main")
        .and_then(|w| w.url().ok())
        .zip(
            crate::backend_origin(state.active_port())
                .parse::<Url>()
                .ok(),
        )
        .map(|(cur, backend)| cur.origin() == backend.origin())
        .unwrap_or(false);
    if on_backend {
        if let Some(window) = app.get_webview_window("main") {
            let ui = serde_json::to_string(&s.ui_font.unwrap_or_default())
                .unwrap_or_else(|_| "\"\"".into());
            let mono = serde_json::to_string(&s.mono_font.unwrap_or_default())
                .unwrap_or_else(|_| "\"\"".into());
            let _ = window.eval(format!(
                "window.__devecoApplyFonts&&window.__devecoApplyFonts({ui},{mono})"
            ));
        }
    }
    Ok(())
}

/// 保存自定义快捷键供官方界面同步，并立即更新当前官方页的监听表。
#[tauri::command]
pub fn set_keybindings(keymap: serde_json::Value, app: AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    {
        let mut s = match state.settings.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        s.set_keymap(keymap);
    }
    let json = serde_json::to_string(
        state
            .settings()
            .keymap
            .as_ref()
            .unwrap_or(&serde_json::json!({})),
    )
    .unwrap_or_else(|_| "{}".into());
    if let Some(window) = app.get_webview_window("main") {
        let on_backend = window
            .url()
            .ok()
            .zip(
                crate::backend_origin(state.active_port())
                    .parse::<Url>()
                    .ok(),
            )
            .map(|(cur, backend)| cur.origin() == backend.origin())
            .unwrap_or(false);
        if on_backend {
            let _ = window.eval(format!(
                "window.__devecoKeymapUpdated&&window.__devecoKeymapUpdated({json})"
            ));
        }
    }
    Ok(())
}

/// 一键导出脱敏诊断包（zip）到配置目录并打开所在文件夹。
#[tauri::command]
pub fn export_diagnostics_bundle(
    frontend_errors: Option<Vec<String>>,
    app: AppHandle,
) -> Result<String, String> {
    let path = crate::diagnostics::collect_bundle(&app, frontend_errors.as_deref().unwrap_or(&[]))?;
    let parent = path.parent().unwrap_or(&path);
    let _ = platform::reveal_path(parent);
    Ok(path.to_string_lossy().into_owned())
}

/// 仅在 DEVECO_CLIENT_SELFTEST=1 时启用：把真实客户端运行态写入 selftest.json 后退出。
#[tauri::command]
pub fn selftest_report(report: serde_json::Value, app: AppHandle) -> Result<(), String> {
    if std::env::var_os("DEVECO_CLIENT_SELFTEST").is_none() {
        return Err("selftest is disabled".into());
    }
    let path = crate::platform::config_dir().join("selftest.json");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    // app.exit() 可能绕过 RunEvent::Exit，显式回收本进程启动的后端，避免自检泄漏 deveco serve。
    app.state::<AppState>().backend.shutdown();
    app.exit(0);
    Ok(())
}

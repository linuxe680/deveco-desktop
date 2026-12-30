//! DevEco Code Desktop — 跨平台 Rust 原生壳
//! macOS 11+ / Windows 10-11 / Linux，零协议翻译，直连官方 deveco serve HTTP/SSE。

mod backend;
mod commands;
mod diagnostics;
mod platform;
mod settings;

use std::sync::{
    atomic::{AtomicU16, Ordering},
    Arc, Mutex,
};

use tauri::{
    menu::{CheckMenuItem, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder},
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

use backend::BackendManager;
use settings::{Settings, WindowGeometry};

pub struct AppState {
    pub backend: Arc<BackendManager>,
    pub settings: Arc<Mutex<Settings>>,
    /// Tauri 内部页面 origin（macOS: tauri://localhost，Windows: http://tauri.localhost）
    pub app_origin: Arc<Mutex<Option<String>>>,
    /// 后端实际使用的端口（端口冲突时可能自动顺延，不等于配置端口）
    pub active_port: Arc<AtomicU16>,
}

impl AppState {
    fn new(settings: Settings) -> Self {
        let port = settings.port;
        Self {
            backend: Arc::new(BackendManager::new(port)),
            settings: Arc::new(Mutex::new(settings)),
            app_origin: Arc::new(Mutex::new(None)),
            active_port: Arc::new(AtomicU16::new(port)),
        }
    }

    fn active_port(&self) -> u16 {
        self.active_port.load(Ordering::Relaxed)
    }

    fn settings(&self) -> Settings {
        match self.settings.lock() {
            Ok(s) => s.clone(),
            // 锁毒化时也要读回真实配置，不能静默回退默认值把用户设置冲掉
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }
}

fn clean_font_name(s: &str) -> String {
    s.chars()
        .filter(|c| !matches!(c, '"' | '\'' | ';' | '{' | '}' | '\n' | '\r'))
        .collect()
}

fn font_override_css(ui_font: Option<&str>, mono_font: Option<&str>) -> String {
    let mut css = String::new();
    if let Some(f) = ui_font.map(clean_font_name).filter(|s| !s.is_empty()) {
        css.push_str(&format!(
            ":root{{--font-family-sans:\"{f}\", -apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei UI\", \"Noto Sans CJK SC\", sans-serif !important;}}\n"
        ));
    }
    if let Some(f) = mono_font.map(clean_font_name).filter(|s| !s.is_empty()) {
        css.push_str(&format!(
            ":root{{--font-family-mono:\"{f}\", ui-monospace, SFMono-Regular, \"JetBrains Mono Nerd Font Mono\", \"Cascadia Code\", Consolas, Menlo, Monaco, monospace !important;}}\n"
        ));
    }
    css
}

/// 官方界面地址，附带用户字体偏好参数，保证从玻璃页切换过去时也能立刻同步字体。
fn official_url(state: &AppState, port: u16) -> String {
    let s = state.settings();
    let mut url = Url::parse(&backend_origin(port)).unwrap_or_else(|_| {
        Url::parse("http://127.0.0.1:4096/").unwrap_or_else(|_| Url::parse("about:blank").unwrap())
    });
    {
        let mut q = url.query_pairs_mut();
        if let Some(f) = s.ui_font.as_deref().filter(|s| !s.is_empty()) {
            q.append_pair("deveco_ui_font", f);
        }
        if let Some(f) = s.mono_font.as_deref().filter(|s| !s.is_empty()) {
            q.append_pair("deveco_mono_font", f);
        }
    }
    url.to_string()
}

/// 仅注入官方后端页面：限定本机回环地址与候选端口白名单，端口自动顺延后仍生效。
fn init_script(
    allowed_ports: &[u16],
    ui_font: Option<&str>,
    mono_font: Option<&str>,
    keymap: &serde_json::Value,
    theme: &str,
) -> String {
    let css =
        serde_json::to_string(include_str!("../custom-ui.css")).unwrap_or_else(|_| "\"\"".into());
    let font_css = serde_json::to_string(&font_override_css(ui_font, mono_font))
        .unwrap_or_else(|_| "\"\"".into());
    let ports = serde_json::to_string(allowed_ports).unwrap_or_else(|_| "[]".into());
    let keymap_json = serde_json::to_string(keymap).unwrap_or_else(|_| "{}".into());
    let theme_json = serde_json::to_string(theme).unwrap_or_else(|_| "\"dark\"".into());
    let mod_key = if cfg!(target_os = "macos") {
        "metaKey:true"
    } else {
        "ctrlKey:true"
    };
    format!(
        r#"(function(){{
  var ALLOWED_PORTS={ports}, MOD_KEY={{{mod_key}}}, KEYMAP={keymap_json}, DESKTOP_THEME={theme_json};
  var css={css}, FONT_CSS={font_css};
  function isBackend(){{
    if(location.protocol!=="http:")return false;
    if(location.hostname!=="127.0.0.1"&&location.hostname!=="localhost")return false;
    return ALLOWED_PORTS.indexOf(Number(location.port||80))>=0;
  }}
  function settingsPanelOpen(){{
    return !!document.querySelector('[data-component="settings-v2"],[data-slot="settings-v2-row"],.settings-v2,[role="dialog"][aria-label*="Settings"],[role="dialog"][aria-label*="设置"]');
  }}
  function openOfficialSettings(){{
    if(!isBackend()||window.__devecoSettingsRequested)return;
    if(location.search.indexOf("openSettings=1")===-1)return;
    window.__devecoSettingsRequested=true;
    try{{ history.replaceState(null,"",location.pathname); }}catch(e){{}}
    var tries=0,ticks=0;
    var t=setInterval(function(){{
      if(++ticks>=10){{clearInterval(t);return;}}
      if(settingsPanelOpen()){{clearInterval(t);return;}}
      if(!document.body)return;
      var ev=new KeyboardEvent("keydown",{{key:",",code:"Comma",bubbles:true,cancelable:true}});
      Object.defineProperty(ev,"ctrlKey",{{value:!!MOD_KEY.ctrlKey}});
      Object.defineProperty(ev,"metaKey",{{value:!!MOD_KEY.metaKey}});
      document.dispatchEvent(ev);
      // 最多补发 2 次；若面板已打开则停止，避免连发快捷键把设置面板 toggle 关掉
      if(++tries>=2)clearInterval(t);
    }},600);
  }}
  function fontCss(ui,mono){{
    function clean(s){{return String(s||"").replace(/["';{{}}]/g,"");}}
    ui=clean(ui);mono=clean(mono);
    var c="";
    if(ui) c+=':root{{--font-family-sans:"'+ui+'", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Noto Sans CJK SC", sans-serif !important;}}\n';
    if(mono) c+=':root{{--font-family-mono:"'+mono+'", ui-monospace, SFMono-Regular, "JetBrains Mono Nerd Font Mono", "Cascadia Code", Consolas, Menlo, Monaco, monospace !important;}}\n';
    return c;
  }}
  function setFontCss(next){{
    if(!isBackend())return;
    var head=document.head;
    if(!head)return;
    var el=document.getElementById("deveco-fonts");
    if(!el){{el=document.createElement("style");el.id="deveco-fonts";el.type="text/css";head.appendChild(el);}}
    if(el.textContent!==next)el.textContent=next;
    FONT_CSS=next;
  }}
  function applyFonts(){{
    var q=new URLSearchParams(location.search);
    var ui=q.get("deveco_ui_font"),mono=q.get("deveco_mono_font");
    setFontCss((ui!==null||mono!==null)?fontCss(ui,mono):FONT_CSS);
  }}
  window.__devecoApplyFonts=function(ui,mono){{setFontCss(fontCss(ui,mono));}};
  function applyTheme(){{
    if(!isBackend())return;
    // 官方界面尚未选择配色时沿用桌面壳主题；用户自行切换后不强行覆盖
    try{{
      if(!localStorage.getItem("opencode-color-scheme"))
        localStorage.setItem("opencode-color-scheme",DESKTOP_THEME);
    }}catch(e){{}}
  }}
  window.__devecoApplyTheme=function(next){{
    DESKTOP_THEME=next==="light"?"light":"dark";
    if(!isBackend())return;
    try{{localStorage.setItem("opencode-color-scheme",DESKTOP_THEME);}}catch(e){{}}
    if(document.documentElement)document.documentElement.dataset.colorScheme=DESKTOP_THEME;
  }};
  function apply(){{
    if(!isBackend())return;
    var root=document.documentElement,head=document.head;
    if(!root||!head)return;
    var el=document.getElementById("deveco-custom-ui");
    if(!el){{el=document.createElement("style");el.id="deveco-custom-ui";el.type="text/css";}}
    if(el.parentNode!==head||el.nextSibling)head.appendChild(el);
    if(el.textContent!==css)el.textContent=css;
    applyFonts();
    applyTheme();
  }}
  function addSwitch(){{
    if(!isBackend()||!document.body||document.getElementById("deveco-glass-switch"))return;
    var b=document.createElement("button");
    b.id="deveco-glass-switch";b.textContent="◈ 液态玻璃";
    b.style.cssText="position:fixed;right:18px;bottom:18px;z-index:99999;padding:8px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.25);background:linear-gradient(135deg,rgba(118,184,255,.28),rgba(167,139,250,.24));-webkit-backdrop-filter:blur(20px);backdrop-filter:blur(20px);color:#eef4ff;font:600 12px/1 -apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.3),inset 0 1px 0 rgba(255,255,255,.3);cursor:pointer";
    b.onclick=function(){{window.__TAURI_INTERNALS__&&window.__TAURI_INTERNALS__.invoke("switch_ui",{{mode:"glass"}});}};
    document.body.appendChild(b);
  }}
  function matchSpec(e,spec){{
    if(typeof spec!=="string"||!spec)return false;
    var parts=spec.split("+"),key=parts.pop().toLowerCase();
    var wantMod=parts.indexOf("Mod")>=0,wantShift=parts.indexOf("Shift")>=0,wantAlt=parts.indexOf("Alt")>=0;
    var mod=MOD_KEY.ctrlKey?e.ctrlKey:e.metaKey;
    return (e.key||"").toLowerCase()===key&&wantMod===mod&&wantShift===e.shiftKey&&wantAlt===e.altKey;
  }}
  function bindKeys(){{
    if(!isBackend()||window.__devecoKeysBound)return;
    window.__devecoKeysBound=true;
    document.addEventListener("keydown",function(e){{
      if(!isBackend()||!KEYMAP||typeof KEYMAP!=="object")return;
      for(var action in KEYMAP){{
        if(matchSpec(e,KEYMAP[action])){{
          e.preventDefault();e.stopPropagation();
          window.__TAURI_INTERNALS__&&window.__TAURI_INTERNALS__.invoke("switch_ui",{{mode:"glass",action:action}});
          return;
        }}
      }}
    }},true);
  }}
  window.__devecoKeymapUpdated=function(next){{KEYMAP=next&&typeof next==="object"?next:{{}};}};
  bindKeys();
  document.addEventListener("DOMContentLoaded",function(){{apply();addSwitch();openOfficialSettings();bindKeys();}});
  window.addEventListener("load",function(){{apply();addSwitch();openOfficialSettings();}});
  var ticks=0,timer=setInterval(function(){{apply();addSwitch();openOfficialSettings();if(++ticks>40)clearInterval(timer);}},150);
  if(document.documentElement){{new MutationObserver(function(){{apply();addSwitch();openOfficialSettings();}}).observe(document.documentElement,{{childList:true,attributes:true,attributeFilter:["data-color-scheme","data-theme","style"]}});}}
}})();"#
    )
}

fn backend_origin(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

fn app_origin_of(state: &AppState) -> String {
    state
        .app_origin
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
        .unwrap_or_else(|| {
            if cfg!(target_os = "windows") {
                "http://tauri.localhost".into()
            } else {
                "tauri://localhost".into()
            }
        })
}

fn app_url(state: &AppState, mode: &str, backend_ok: bool) -> String {
    let s = state.settings();
    let p = state.active_port();
    let origin = app_origin_of(state);
    if mode == "glass" {
        format!("{origin}/glass.html?port={p}&theme={}", s.theme)
    } else if backend_ok {
        official_url(state, p)
    } else {
        format!("{origin}/diagnostics.html?port={p}&mode=official")
    }
}

fn update_menu_checks(app: &AppHandle, mode: &str) {
    if let Some(menu) = app.menu() {
        for (id, target) in [("ui-glass", "glass"), ("ui-official", "official")] {
            if let Some(item) = menu.get(id) {
                if let Some(check) = item.as_check_menuitem() {
                    let _ = check.set_checked(target == mode);
                }
            }
        }
    }
}

pub fn apply_mode(app: &AppHandle, mode: &str) -> Result<(), String> {
    apply_mode_with_action(app, mode, None)
}

/// 按目标界面导航主窗口；`backend_ok` 决定官方模式落到官方页还是诊断页。
fn navigate_to(
    app: &AppHandle,
    mode: &str,
    action: Option<&str>,
    backend_ok: bool,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut url = app_url(&state, mode, backend_ok);
    if mode == "glass" {
        if let Some(action) = action.filter(|a| !a.is_empty()) {
            let sep = if url.contains('?') { '&' } else { '?' };
            url = format!("{url}{sep}action={}", urlencode(action));
        }
    }
    if let Some(window) = app.get_webview_window("main") {
        window
            .navigate(Url::parse(&url).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 切换界面；action 非空时透传给玻璃页，用于官方界面自定义快捷键跳转后执行相同动作。
pub fn apply_mode_with_action(
    app: &AppHandle,
    mode: &str,
    action: Option<&str>,
) -> Result<(), String> {
    if mode != "glass" && mode != "official" {
        return Err(format!("unknown ui mode: {mode}"));
    }
    let state = app.state::<AppState>();
    {
        let mut s = match state.settings.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        // 只有真正改动才落盘
        if s.ui_mode != mode {
            s.ui_mode = mode.to_string();
            s.save();
        }
    }
    update_menu_checks(app, mode);
    if state.backend.status().ok {
        return navigate_to(app, mode, action, true);
    }
    // 冷启动瞬间 status 可能尚未回填，但后端已在 active_port 就绪：再探测一次，避免误跳诊断页。
    // 探测最长约 1 秒，放到后台线程执行，避免菜单点击时卡住主线程。
    let app = app.clone();
    let mode_owned = mode.to_string();
    let action_owned = action.map(str::to_string);
    std::thread::spawn(move || {
        let ok = backend::probe(app.state::<AppState>().active_port());
        let handle = app.clone();
        let _ = handle.run_on_main_thread(move || {
            let _ = navigate_to(&app, &mode_owned, action_owned.as_deref(), ok);
        });
    });
    Ok(())
}

fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn build_menu<R: tauri::Runtime, M: Manager<R>>(
    manager: &M,
    mode: &str,
) -> tauri::Result<tauri::menu::Menu<R>> {
    let glass_item = CheckMenuItem::with_id(
        manager,
        "ui-glass",
        "液态玻璃界面 · Codex 布局",
        true,
        mode == "glass",
        Some("CmdOrCtrl+1"),
    )?;
    let official_item = CheckMenuItem::with_id(
        manager,
        "ui-official",
        "官方 OpenCode 界面",
        true,
        mode == "official",
        Some("CmdOrCtrl+2"),
    )?;
    let settings = MenuItemBuilder::with_id("settings", "设置…").build(manager)?;
    let diagnostics = MenuItemBuilder::with_id("diagnostics", "后端诊断与日志")
        .accelerator("CmdOrCtrl+Shift+D")
        .build(manager)?;
    let open_logs = MenuItemBuilder::with_id("open-logs", "打开后端日志").build(manager)?;
    let restart = MenuItemBuilder::with_id("restart-backend", "重启 DevEco 服务").build(manager)?;

    let view_menu = SubmenuBuilder::new(manager, "界面")
        .item(&glass_item)
        .item(&official_item)
        .separator()
        .item(&settings)
        .item(&PredefinedMenuItem::fullscreen(manager, None)?)
        .build()?;

    let edit_menu = SubmenuBuilder::new(manager, "编辑")
        .item(&PredefinedMenuItem::undo(manager, None)?)
        .item(&PredefinedMenuItem::redo(manager, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(manager, None)?)
        .item(&PredefinedMenuItem::copy(manager, None)?)
        .item(&PredefinedMenuItem::paste(manager, None)?)
        .item(&PredefinedMenuItem::select_all(manager, None)?)
        .build()?;

    let window_menu = SubmenuBuilder::new(manager, "窗口")
        .item(&PredefinedMenuItem::minimize(manager, None)?)
        .item(&PredefinedMenuItem::fullscreen(manager, None)?)
        .item(&PredefinedMenuItem::close_window(manager, None)?)
        .build()?;

    let dev_menu = SubmenuBuilder::new(manager, "服务")
        .item(&restart)
        .item(&diagnostics)
        .item(&open_logs)
        .build()?;

    #[cfg(target_os = "macos")]
    {
        let app_menu = SubmenuBuilder::new(manager, "DevEco Code")
            .item(&PredefinedMenuItem::about(
                manager,
                Some("关于 DevEco Code"),
                None,
            )?)
            .separator()
            .item(&PredefinedMenuItem::services(manager, None)?)
            .separator()
            .item(&PredefinedMenuItem::hide(manager, None)?)
            .item(&PredefinedMenuItem::hide_others(manager, None)?)
            .item(&PredefinedMenuItem::quit(manager, None)?)
            .build()?;
        MenuBuilder::new(manager)
            .items(&[&app_menu, &view_menu, &edit_menu, &window_menu, &dev_menu])
            .build()
    }

    #[cfg(not(target_os = "macos"))]
    {
        let file_menu = SubmenuBuilder::new(manager, "文件")
            .item(&PredefinedMenuItem::quit(manager, None)?)
            .build()?;
        let help_menu = SubmenuBuilder::new(manager, "帮助")
            .item(&PredefinedMenuItem::about(
                manager,
                Some("关于 DevEco Code"),
                None,
            )?)
            .build()?;
        MenuBuilder::new(manager)
            .items(&[
                &file_menu,
                &view_menu,
                &edit_menu,
                &window_menu,
                &dev_menu,
                &help_menu,
            ])
            .build()
    }
}

fn window_geometry(window: &tauri::WebviewWindow) -> Option<WindowGeometry> {
    let scale = window.scale_factor().ok()?;
    let pos = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    Some(WindowGeometry {
        x: pos.x as f64 / scale,
        y: pos.y as f64 / scale,
        width: size.width as f64 / scale,
        height: size.height as f64 / scale,
        maximized: window.is_maximized().ok()?,
    })
}

fn persist_window_state(app: &AppHandle) {
    let state = app.state::<AppState>();
    if let Some(window) = app.get_webview_window("main") {
        if let Some(geom) = window_geometry(&window) {
            let mut s = state.settings.lock().unwrap_or_else(|p| p.into_inner());
            s.window = Some(geom);
            s.save();
        }
    }
}

/// 后端就绪（或失败）后同步界面：玻璃页只通知刷新，启动页/诊断页按结果导航。
fn sync_ui_with_backend(app: &AppHandle, ok: bool, port: u16) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    state.active_port.store(port, Ordering::Relaxed);
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let current = window.url().map(|u| u.to_string()).unwrap_or_default();
    if current.contains("glass.html") {
        let js = if ok {
            format!(
                "window.__devecoSettingsPortUpdated&&window.__devecoSettingsPortUpdated({port});window.__devecoBackendPortUpdated&&window.__devecoBackendPortUpdated({port});window.__devecoBackendReady&&window.__devecoBackendReady()"
            )
        } else {
            "window.__devecoBackendFailed&&window.__devecoBackendFailed()".into()
        };
        let _ = window.eval(js);
        return;
    }
    let origin = app_origin_of(&state);
    let mode = state.settings().ui_mode;
    let target = if mode == "official" {
        if ok {
            official_url(&state, port)
        } else {
            format!("{origin}/diagnostics.html?port={port}&mode=official")
        }
    } else {
        format!(
            "{origin}/glass.html?port={port}&theme={}",
            state.settings().theme
        )
    };
    if let Ok(url) = Url::parse(&target) {
        let _ = window.navigate(url);
    }
}

/// 把 Rust panic 写入 crash.log，便于用户反馈时定位原生层崩溃。
fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let msg = format!("{info}");
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_default();
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let path = platform::config_dir().join("crash.log");
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        // 崩溃日志超过 512KB 时轮转，避免反复崩溃把磁盘写满
        if let Ok(meta) = std::fs::metadata(&path) {
            if meta.len() > 512 * 1024 {
                let _ = std::fs::rename(&path, path.with_extension("log.1"));
            }
        }
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            use std::io::Write;
            let _ = writeln!(f, "[ts={ts}] {msg} @ {loc}");
        }
        default_hook(info);
    }));
}

/// 真实客户端自检脚本：仅在 DEVECO_CLIENT_SELFTEST=1 时注入，
/// 采集窗口 URL、DOM、IPC 状态与真实后端健康度；若提供 PROMPT，
/// 还会通过真实输入框发送对话并等待 SSE 渲染出回复，最后写 selftest.json 并退出。
fn selftest_js(prompt: Option<&str>) -> String {
    let prompt_json = serde_json::to_string(prompt.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    r#"(function(){
  var PROMPT=__PROMPT_JSON__;
  var errors=[];
  window.addEventListener("error",function(e){errors.push(String(e.message||"error"));});
  window.addEventListener("unhandledrejection",function(e){errors.push(String(e.reason&&e.reason.message||e.reason));});
  window.addEventListener("securitypolicyviolation",function(e){errors.push("CSP: "+e.violatedDirective+" "+e.blockedURI);});
  setTimeout(async function(){
    var report={
      url:location.href,
      title:document.title,
      errors:errors,
      hasPrompt:!!document.getElementById("prompt"),
      hasSessionList:!!document.getElementById("session-list"),
      hasSettings:!!document.getElementById("btn-settings")
    };
    try{
      var st=await window.__TAURI_INTERNALS__.invoke("get_status");
      report.status={ok:st.backend&&st.backend.ok,port:st.port,uiMode:st.ui_mode,version:st.version};
      try{
        var r=await fetch("http://127.0.0.1:"+st.port+"/global/health");
        report.health=await r.json();
      }catch(e){report.health={healthy:false,error:String(e)};}
    }catch(e){report.error=String(e);}
    if(PROMPT){
      var start=Date.now();
      // 冷启动时 /project 与 bootstrap 可能尚未完成，必须等工作目录就绪再发送
      var dirDeadline=Date.now()+15000;
      while(Date.now()<dirDeadline){
        var crumb=document.getElementById("crumb-dir"),health=document.getElementById("health");
        if(crumb&&crumb.textContent.trim()&&crumb.textContent.trim()!=="未选择工作目录"
          &&health&&health.classList.contains("ok"))break;
        await new Promise(function(r){setTimeout(r,200);});
      }
      report.directory=(document.getElementById("crumb-dir")||{}).textContent||"";
      var prevSid=JSON.parse(localStorage.getItem("deveco-glass-v1:state")||"{}").activeSession||"";
      var newBtn=document.getElementById("btn-new");
      if(newBtn)newBtn.click();
      await new Promise(function(r){setTimeout(r,500);});
      var input=document.getElementById("prompt");
      var send=document.getElementById("btn-send");
      report.dialog={sent:false,prompt:PROMPT,previousSessionID:prevSid};
      if(input&&send){
        input.value=PROMPT;
        input.dispatchEvent(new Event("input",{bubbles:true}));
        send.click();
        report.dialog.sent=true;
        var deadline=Date.now()+75000;
        while(Date.now()<deadline){
          await new Promise(function(r){setTimeout(r,400);});
          var users=document.querySelectorAll(".msg.user .bubble");
          var bots=document.querySelectorAll(".msg.assistant .bubble");
          var reply="";
          if(bots.length){
            var clone=bots[bots.length-1].cloneNode(true);
            clone.querySelectorAll("details").forEach(function(d){d.remove();});
            reply=clone.textContent.trim();
          }
          var userText=users.length?users[users.length-1].textContent.trim():"";
          var sid=JSON.parse(localStorage.getItem("deveco-glass-v1:state")||"{}").activeSession||"";
          if(users.length&&userText.indexOf(PROMPT)>=0&&reply&&reply!=="…"&&sid&&sid!==prevSid){
            report.dialog={
              sent:true,
              userMessages:users.length,
              assistantMessages:bots.length,
              replyText:reply.slice(0,400),
              elapsedMs:Date.now()-start,
              previousSessionID:prevSid,
              sessionID:sid
            };
            // 在客户端关闭自启后端之前删除测试会话，避免污染用户历史
            await fetch("http://127.0.0.1:"+st.port+"/session/"+encodeURIComponent(sid),{method:"DELETE"}).catch(function(){});
            report.dialog.cleaned=true;
            break;
          }
        }
        if(!report.dialog.replyText){
          report.dialog.timeout=true;
          report.dialog.toast=(document.getElementById("glass-toast")||{}).textContent||"";
          report.dialog.inputValue=(document.getElementById("prompt")||{}).value||"";
          report.dialog.domUsers=document.querySelectorAll(".msg.user .bubble").length;
          report.dialog.domBots=document.querySelectorAll(".msg.assistant .bubble").length;
          report.dialog.sseResources=performance.getEntriesByType("resource")
            .filter(function(r){return r.name.indexOf("/event")>=0;})
            .map(function(r){return {url:r.name,duration:Math.round(r.duration),bytes:r.transferSize};});
          var sid=JSON.parse(localStorage.getItem("deveco-glass-v1:state")||"{}").activeSession||"";
          report.dialog.sessionID=sid;
          try{
            var sr=await fetch("http://127.0.0.1:"+st.port+"/session/status");
            var smap=await sr.json();
            report.dialog.sessionStatus=smap&&smap[sid]?smap[sid]:null;
          }catch(e){}
          // 即使上游模型超时，也要在客户端关闭自启后端前删除独立测试会话
          if(sid&&sid!==prevSid){
            await fetch("http://127.0.0.1:"+st.port+"/session/"+encodeURIComponent(sid),{method:"DELETE"}).catch(function(){});
            report.dialog.cleaned=true;
          }
        }
      }else{report.dialog.error="missing prompt or send button";}
    }
    try{await window.__TAURI_INTERNALS__.invoke("selftest_report",{report:report});}catch(e){}
  },2500);
})();"#
        .replace("__PROMPT_JSON__", &prompt_json)
}

pub fn run() {
    install_panic_hook();
    let settings = Settings::load();
    let p = settings.port;
    let mode = settings.ui_mode.clone();
    // 候选端口与 backend::choose_port 保持一致，端口自动顺延后注入脚本仍然命中官方页
    let allowed_ports: Vec<u16> = (0..20)
        .map(|i| p.wrapping_add(i))
        .filter(|&x| x > 0)
        .collect();
    let empty_keymap = serde_json::json!({});
    let script = init_script(
        &allowed_ports,
        settings.ui_font.as_deref(),
        settings.mono_font.as_deref(),
        settings.keymap.as_ref().unwrap_or(&empty_keymap),
        &settings.theme,
    );
    // 自检脚本随 init_script 注入：即使后端不可用、页面导航到诊断页也能采集报告
    let script = if std::env::var_os("DEVECO_CLIENT_SELFTEST").is_some() {
        let prompt = std::env::var("DEVECO_CLIENT_SELFTEST_PROMPT").ok();
        format!("{script}\n{}", selftest_js(prompt.as_deref()))
    } else {
        script
    };

    tauri::Builder::default()
        // 单实例必须最先注册：重复启动时聚焦已有窗口，不再起第二个后端
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            commands::open_settings,
            commands::switch_ui,
            commands::get_status,
            commands::restart_backend,
            commands::open_logs,
            commands::get_log_tail,
            commands::open_official,
            commands::notify,
            commands::set_font_prefs,
            commands::set_theme_prefs,
            commands::set_keybindings,
            commands::export_diagnostics_bundle,
            commands::selftest_report,
        ])
        .setup(move |app| {
            platform::install_terminate_handler();
            platform::spawn_terminate_watchdog(app.handle().clone());
            let state = AppState::new(settings.clone());
            app.manage(state);

            // 先建窗再启动后端：窗口立刻可见，后端就绪后由后台线程通知/导航，
            // 避免冷启动时最长 45 秒没有任何界面反馈。
            let active_port = app.state::<AppState>().active_port();
            let initial_app_page = if mode == "glass" {
                format!("glass.html?port={active_port}&theme={}", settings.theme)
            } else {
                "index.html".to_string()
            };

            let mut builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App(initial_app_page.into()))
                    .title("DevEco Code")
                    .inner_size(1440.0, 900.0)
                    .min_inner_size(900.0, 600.0)
                    .maximized(true)
                    .initialization_script(script.clone())
                    // 站外链接（Markdown 与官方界面里的 target="_blank"）交给系统浏览器，
                    // 不在应用内新开窗口，否则点击后没有任何反应
                    .on_new_window(|url, _features| {
                        if matches!(url.scheme(), "http" | "https") {
                            let _ = platform::open_url(url.as_str());
                        }
                        tauri::webview::NewWindowResponse::Deny
                    })
                    .center();

            if let Some(g) = &settings.window {
                builder = builder
                    .position(g.x, g.y)
                    .inner_size(g.width.max(900.0), g.height.max(600.0))
                    .maximized(g.maximized);
            }

            let window = builder.build()?;

            // 捕获平台无关的 Tauri 内部页面 origin
            if let Ok(url) = window.url() {
                let origin = format!("{}://{}", url.scheme(), url.authority());
                if let Some(s) = app.try_state::<AppState>() {
                    if let Ok(mut guard) = s.app_origin.lock() {
                        *guard = Some(origin);
                    }
                }
            }

            let menu = build_menu(&*app, &mode)?;
            app.set_menu(menu)?;

            // 后台启动/复用后端，不阻塞窗口显示
            let backend = app.state::<AppState>().backend.clone();
            let app_handle = app.handle().clone();
            let settings_for_thread = settings.clone();
            std::thread::spawn(move || {
                let status = backend.ensure(&settings_for_thread);
                let (ok, port) = (status.ok, status.port);
                let handle_for_main = app_handle.clone();
                let _ = app_handle.run_on_main_thread(move || {
                    sync_ui_with_backend(&handle_for_main, ok, port);
                });
            });
            Ok(())
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "ui-glass" => {
                let _ = apply_mode(app, "glass");
            }
            "ui-official" => {
                let _ = apply_mode(app, "official");
            }
            "settings" => {
                let _ = commands::open_settings(app.clone());
            }
            "diagnostics" => {
                let state = app.state::<AppState>();
                let p = state.active_port();
                let origin = app_origin_of(&state);
                let url = format!("{origin}/diagnostics.html?port={p}");
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.navigate(Url::parse(&url).unwrap());
                }
            }
            "open-logs" => {
                let _ = commands::open_logs();
            }
            "restart-backend" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = commands::restart_backend(app).await;
                });
            }
            _ => {}
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Moved(_)
            | WindowEvent::Resized(_)
            | WindowEvent::ScaleFactorChanged { .. } => {
                // 仅在内存中更新，关闭时统一落盘，避免频繁写磁盘
                let app = window.app_handle();
                if let (Some(state), Some(wv)) =
                    (app.try_state::<AppState>(), app.get_webview_window("main"))
                {
                    if let Some(geom) = window_geometry(&wv) {
                        if let Ok(mut s) = state.settings.lock() {
                            s.window = Some(geom);
                        }
                    }
                }
            }
            WindowEvent::CloseRequested { .. } => {
                let app = window.app_handle();
                persist_window_state(app);
                if let Some(state) = app.try_state::<AppState>() {
                    state.backend.shutdown();
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("failed to build DevEco Code desktop")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app.try_state::<AppState>() {
                    state.backend.shutdown();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_script_is_valid_javascript() {
        let script = init_script(
            &[4096, 4097, 4098],
            Some("JetBrains Mono"),
            Some("Fira Code"),
            &serde_json::json!({"newSession": "Mod+Shift+K"}),
            "dark",
        );
        assert!(script.contains("__devecoApplyTheme"));
        assert!(script.contains("__devecoApplyFonts"));
        assert!(script.contains("JetBrains Mono"));
        assert!(script.contains("ALLOWED_PORTS"));
        assert!(script.contains("__devecoKeysBound"));
        let path = if std::env::var("DEVECO_DUMP_INIT_SCRIPT").is_ok() {
            std::path::PathBuf::from("/tmp/deveco-init-script.js")
        } else {
            std::env::temp_dir().join(format!("deveco-init-script-{}.js", std::process::id()))
        };
        if std::fs::write(&path, &script).is_ok() {
            if let Ok(out) = std::process::Command::new("node")
                .arg("--check")
                .arg(&path)
                .output()
            {
                assert!(
                    out.status.success(),
                    "init_script JS syntax error: {}",
                    String::from_utf8_lossy(&out.stderr)
                );
            }
            if std::env::var("DEVECO_DUMP_INIT_SCRIPT").is_err() {
                let _ = std::fs::remove_file(&path);
            }
        }
    }

    #[test]
    fn selftest_script_is_valid_javascript() {
        for prompt in [None, Some("请只回复两个字：通过")] {
            let script = selftest_js(prompt);
            let path =
                std::env::temp_dir().join(format!("deveco-selftest-{}.js", std::process::id()));
            std::fs::write(&path, &script).expect("write selftest script");
            if let Ok(out) = std::process::Command::new("node")
                .arg("--check")
                .arg(&path)
                .output()
            {
                assert!(
                    out.status.success(),
                    "selftest JS syntax error: {}",
                    String::from_utf8_lossy(&out.stderr)
                );
            }
            let _ = std::fs::remove_file(&path);
        }
    }

    #[test]
    fn selftest_captures_csp_and_isolates_health_errors() {
        let script = selftest_js(None);
        assert!(script.contains("securitypolicyviolation"));
        assert!(script.contains("report.health={healthy:false,error:String(e)}"));
        assert!(script.contains("report.dialog.cleaned=true"));
    }
}

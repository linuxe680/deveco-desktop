//! 跨平台环境探测：路径、PATH、Node / deveco 可执行文件、进程终止。
//! 目标平台：macOS 11+、Windows 10/11、Linux (x11/wayland)。

use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    process::Command,
    sync::OnceLock,
};

pub const IS_MACOS: bool = cfg!(target_os = "macos");
pub const IS_WINDOWS: bool = cfg!(target_os = "windows");
pub const IS_LINUX: bool = cfg!(target_os = "linux");

pub const PLATFORM_LABEL: &str = if IS_MACOS {
    "macOS"
} else if IS_WINDOWS {
    "Windows"
} else if IS_LINUX {
    "Linux"
} else {
    "Other"
};

/// 启动 deveco 的最可靠方式：直接让 node 运行包的 bin 脚本。
/// 这样绕开 Windows 的 .cmd shim、Unix 的 shebang / symlink 以及大小写差异。
#[derive(Debug, Clone)]
pub struct BackendCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// 用于展示与诊断的可读命令
    pub display: String,
}

// ---------------------------------------------------------------------------
// 基础目录
// ---------------------------------------------------------------------------

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// 应用配置目录（跨平台）；兼容 macOS/Linux 上旧版 ~/.config/deveco-code-desktop。
pub fn config_dir() -> PathBuf {
    if IS_WINDOWS {
        if let Ok(appdata) = std::env::var("APPDATA") {
            if !appdata.is_empty() {
                return PathBuf::from(appdata).join("DevEco Code");
            }
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        if !xdg.is_empty() {
            return PathBuf::from(xdg).join("deveco-code-desktop");
        }
    }
    if let Some(home) = home_dir() {
        return if IS_WINDOWS {
            home.join("AppData").join("Roaming").join("DevEco Code")
        } else {
            home.join(".config").join("deveco-code-desktop")
        };
    }
    std::env::temp_dir().join("deveco-code-desktop")
}

/// 旧版配置文件位置（仅用于无缝迁移）
pub fn legacy_config_dir() -> Option<PathBuf> {
    if IS_WINDOWS {
        return None;
    }
    home_dir().map(|h| h.join(".config").join("deveco-code-desktop"))
}

#[cfg(windows)]
fn is_executable(file: &Path) -> bool {
    matches!(
        file.extension().and_then(|e| e.to_str()),
        Some("exe" | "cmd" | "bat")
    )
}

#[cfg(not(windows))]
fn is_executable(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(file)
        .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

fn find_in_dir(dir: &Path, names: &[&str]) -> Option<PathBuf> {
    for name in names {
        let candidate = dir.join(name);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

/// 构造给子进程使用的增强 PATH：系统 PATH + 常见 Node / 包管理器 / Homebrew 目录。
pub fn enhanced_path() -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut push = |p: PathBuf| {
        if p.is_dir() && !dirs.contains(&p) {
            dirs.push(p);
        }
    };

    if let Some(home) = home_dir() {
        if IS_WINDOWS {
            push(home.join("AppData").join("Roaming").join("npm"));
            push(home.join("AppData").join("Local").join("npm"));
            push(
                home.join("AppData")
                    .join("Local")
                    .join("Programs")
                    .join("nodejs"),
            );
            push(home.join(".npm-global").join("bin"));
            push(home.join("scoop").join("shims"));
            push(home.join(".volta").join("bin"));
            push(home.join(".local").join("bin"));
        } else {
            push(home.join(".npm-global").join("bin"));
            push(home.join(".local").join("bin"));
            push(home.join(".bun").join("bin"));
            push(home.join(".volta").join("bin"));
            push(home.join(".nvm").join("current").join("bin"));
            push(home.join("opt").join("homebrew").join("bin"));
            push(home.join("Library").join("pnpm").join("bin"));
            push(PathBuf::from("/opt/homebrew/bin"));
            push(PathBuf::from("/usr/local/bin"));
            push(PathBuf::from("/usr/bin"));
            push(PathBuf::from("/bin"));
            push(PathBuf::from("/snap/bin"));
        }
    }

    if IS_WINDOWS {
        push(PathBuf::from(r"C:\Program Files\nodejs"));
        push(PathBuf::from(r"C:\Program Files (x86)\nodejs"));
    }

    // 通过 npm prefix -g 动态补充自定义全局安装前缀
    if let Some(prefix) = query_npm_prefix() {
        if IS_WINDOWS {
            push(prefix.clone());
            push(prefix.join("bin"));
        } else {
            push(prefix.join("bin"));
        }
    }

    if let Ok(system_path) = std::env::var("PATH") {
        for part in std::env::split_paths(&system_path) {
            push(part);
        }
    }

    std::env::join_paths(dirs)
        .unwrap_or_else(|_| OsString::from(std::env::var("PATH").unwrap_or_default()))
}

fn query_npm_prefix() -> Option<PathBuf> {
    static CACHE: OnceLock<Option<PathBuf>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            let mut cmd = Command::new(if IS_WINDOWS { "npm.cmd" } else { "npm" });
            cmd.arg("prefix").arg("-g");
            configure_silent(&mut cmd);
            let out = cmd.output().ok()?;
            if !out.status.success() {
                return None;
            }
            let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if text.is_empty() {
                None
            } else {
                Some(PathBuf::from(text))
            }
        })
        .clone()
}

fn configure_silent(cmd: &mut Command) {
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .env_remove("NODE_OPTIONS");
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
}

/// 探测 DevEco Studio 安装目录，供 DEVECO_HOME 使用（不强行覆盖已有值）。
pub fn detect_deveco_studio() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(home) = home_dir() {
        if IS_MACOS {
            candidates.push(PathBuf::from("/Applications/DevEco-Studio.app"));
            candidates.push(home.join("Applications").join("DevEco-Studio.app"));
        } else if IS_WINDOWS {
            for drive in ["C:", "D:", "E:"] {
                candidates.push(PathBuf::from(format!(
                    "{drive}\\Program Files\\Huawei\\DevEco Studio"
                )));
                candidates.push(PathBuf::from(format!("{drive}\\Huawei\\DevEco Studio")));
            }
            candidates.push(
                home.join("AppData")
                    .join("Local")
                    .join("Programs")
                    .join("Huawei")
                    .join("DevEco Studio"),
            );
        } else {
            candidates.push(PathBuf::from("/opt/huawei/DevEcoStudio"));
            candidates.push(PathBuf::from("/opt/deveco-studio"));
            candidates.push(PathBuf::from("/usr/local/deveco-studio"));
            candidates.push(home.join("DevEcoStudio"));
            candidates.push(home.join("deveco-studio"));
        }
    }
    candidates.into_iter().find(|p| p.is_dir())
}

/// 在增强 PATH 中查找 node 可执行文件
pub fn find_node() -> Option<PathBuf> {
    if let Ok(bin) = std::env::var("DEVECO_NODE_BIN") {
        let p = PathBuf::from(bin);
        if is_executable(&p) {
            return Some(p);
        }
    }
    let names: &[&str] = if IS_WINDOWS {
        &["node.exe", "node"]
    } else {
        &["node"]
    };
    let path = enhanced_path();
    for dir in std::env::split_paths(&path) {
        if let Some(p) = find_in_dir(&dir, names) {
            return Some(p);
        }
    }
    None
}

/// 从 npm 全局包目录里找到 @deveco/deveco-code 的 bin JS 入口
fn find_package_bin() -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(prefix) = query_npm_prefix() {
        roots.push(prefix.join("lib").join("node_modules"));
        roots.push(prefix.join("node_modules"));
        if IS_WINDOWS {
            roots.push(prefix.clone());
        }
    }
    if let Some(home) = home_dir() {
        roots.push(home.join(".npm-global").join("lib").join("node_modules"));
        roots.push(
            home.join(".bun")
                .join("install")
                .join("global")
                .join("node_modules"),
        );
        roots.push(
            home.join(".local")
                .join("share")
                .join("pnpm")
                .join("global")
                .join("node_modules"),
        );
        roots.push(
            home.join("Library")
                .join("pnpm")
                .join("global")
                .join("node_modules"),
        );
        if IS_WINDOWS {
            roots.push(
                home.join("AppData")
                    .join("Roaming")
                    .join("npm")
                    .join("node_modules"),
            );
        }
    }
    for root in roots {
        let pkg = root.join("@deveco").join("deveco-code");
        let manifest = pkg.join("package.json");
        let Ok(text) = std::fs::read_to_string(&manifest) else {
            continue;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        let entry = json
            .pointer("/bin/deveco")
            .and_then(|v| v.as_str())
            .unwrap_or("./bin/deveco");
        let bin = pkg.join(entry);
        if bin.is_file() {
            return Some(bin);
        }
    }
    None
}

/// 在增强 PATH 中查找 deveco shim / 可执行文件
pub fn find_deveco_shim() -> Option<PathBuf> {
    if let Ok(bin) = std::env::var("DEVECO_BIN") {
        let p = PathBuf::from(bin);
        if p.is_dir() {
            let names: &[&str] = if IS_WINDOWS {
                &["deveco.cmd", "deveco.exe", "deveco"]
            } else {
                &["deveco"]
            };
            if let Some(found) = find_in_dir(&p, names) {
                return Some(found);
            }
        } else if is_executable(&p) {
            return Some(p);
        }
    }
    let names: &[&str] = if IS_WINDOWS {
        &["deveco.cmd", "deveco.exe", "deveco"]
    } else {
        &["deveco"]
    };
    let path = enhanced_path();
    for dir in std::env::split_paths(&path) {
        if let Some(p) = find_in_dir(&dir, names) {
            return Some(p);
        }
    }
    None
}

/// 解析最终启动命令：优先 node + package bin（全平台一致），退回到 shim。
pub fn resolve_backend_command(
    port: u16,
    custom_bin: Option<&str>,
) -> Result<BackendCommand, String> {
    if let Some(custom) = custom_bin.filter(|s| !s.trim().is_empty()) {
        let p = PathBuf::from(custom);
        if p.is_file() {
            return Ok(command_for_path(&p, port));
        }
        return Err(format!("配置的 deveco 路径不存在：{}", custom));
    }

    // 优先使用 node 直接运行包入口，跨平台最稳
    if let (Some(node), Some(entry)) = (find_node(), find_package_bin()) {
        return Ok(BackendCommand {
            display: format!(
                "{} {} serve --port {}",
                node.display(),
                entry.display(),
                port
            ),
            program: node,
            args: vec![
                entry.to_string_lossy().into_owned(),
                "serve".to_string(),
                "--port".to_string(),
                port.to_string(),
            ],
        });
    }

    if let Some(shim) = find_deveco_shim() {
        return Ok(command_for_path(&shim, port));
    }

    Err("未找到 @deveco/deveco-code。请先执行 npm i -g @deveco/deveco-code，或在设置中指定 DEVECO_BIN。".to_string())
}

fn command_for_path(path: &Path, port: u16) -> BackendCommand {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    let args = vec!["serve".to_string(), "--port".to_string(), port.to_string()];
    if IS_WINDOWS && matches!(ext, "cmd" | "bat") {
        let quoted = format!("\"{}\"", path.to_string_lossy());
        let mut raw = quoted;
        for a in &args {
            raw.push(' ');
            raw.push_str(a);
        }
        return BackendCommand {
            display: format!("cmd /D /S /C {raw}"),
            program: PathBuf::from("cmd.exe"),
            args: vec!["/D".to_string(), "/S".to_string(), "/C".to_string(), raw],
        };
    }
    BackendCommand {
        display: format!("{} {}", path.display(), args.join(" ")),
        program: path.to_path_buf(),
        args,
    }
}

/// 打开日志所在目录
pub fn reveal_path(path: &Path) -> Result<(), String> {
    let program = if IS_MACOS {
        "open"
    } else if IS_WINDOWS {
        "explorer"
    } else {
        "xdg-open"
    };
    Command::new(program)
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法调用 {program}: {e}"))
}

/// 用系统默认浏览器打开链接；只接受 http/https，避免把页面里的其他 scheme 当命令执行。
pub fn open_url(url: &str) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!("仅支持 http/https 链接：{url}"));
    }
    let mut cmd = if IS_MACOS {
        Command::new("open")
    } else if IS_WINDOWS {
        // rundll32 直接接收 URL 参数，不经过 shell 解析，避免 & 等字符被截断
        let mut c = Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler");
        c
    } else {
        Command::new("xdg-open")
    };
    cmd.arg(url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法打开系统浏览器：{e}"))
}

// ---------------------------------------------------------------------------
// 进程树终止
// ---------------------------------------------------------------------------

/// 与 tauri-plugin-single-instance 在 macOS 上的 socket 路径保持一致：
/// `/tmp/{identifier.replace(['.', '-'], "_")}_si.sock`
#[cfg(target_os = "macos")]
const SINGLE_INSTANCE_SOCKET: &[u8] = b"/tmp/com_godlims_deveco_code_desktop_si.sock\0";

/// Unix 信号清理：收到 SIGTERM/SIGINT/SIGHUP 时先杀掉后端进程组再退出，
/// 防止应用被终端或系统终止后留下孤儿 deveco 服务。
#[cfg(unix)]
mod signal_guard {
    use std::sync::atomic::{AtomicI32, Ordering};

    static BACKEND_PGID: AtomicI32 = AtomicI32::new(0);
    static TERMINATE_REQUESTED: AtomicI32 = AtomicI32::new(0);

    extern "C" fn handle_terminate(_sig: libc::c_int) {
        // 只做 async-signal-safe 的最小动作：标记退出并向后端进程组发 SIGTERM。
        // 真正的进程树 / 脱离进程组子代理 / socket 清理交给主线程的 shutdown() 完成，
        // 避免旧实现直接 _exit 绕过端口兜底清理。
        TERMINATE_REQUESTED.store(1, Ordering::SeqCst);
        let pgid = BACKEND_PGID.load(Ordering::SeqCst);
        if pgid > 0 {
            unsafe {
                libc::killpg(pgid, libc::SIGTERM);
            }
        }
    }

    pub fn terminate_requested() -> bool {
        TERMINATE_REQUESTED.load(Ordering::SeqCst) != 0
    }

    pub fn set_pgid(pid: u32) {
        BACKEND_PGID.store(pid as i32, Ordering::SeqCst);
    }

    pub fn clear_pgid() {
        BACKEND_PGID.store(0, Ordering::SeqCst);
    }

    /// 兜底强杀已记录的后端进程组，即使 child handle 已丢失也不留孤儿服务。
    pub fn kill_pgid() {
        let pgid = BACKEND_PGID.swap(0, Ordering::SeqCst);
        if pgid > 0 {
            unsafe {
                libc::killpg(pgid, libc::SIGKILL);
            }
        }
    }

    pub fn take_pgid() -> i32 {
        BACKEND_PGID.swap(0, Ordering::SeqCst)
    }

    pub fn install() {
        let handler = handle_terminate as *const () as usize;
        unsafe {
            libc::signal(libc::SIGTERM, handler);
            libc::signal(libc::SIGINT, handler);
            libc::signal(libc::SIGHUP, handler);
        }
    }
}

#[cfg(unix)]
pub fn install_terminate_handler() {
    signal_guard::install();
}

/// 监听 SIGTERM/SIGINT/SIGHUP，触发 Tauri 优雅退出（走 RunEvent::Exit -> shutdown）。
/// 若主线程 3 秒内未能退出则强制收割后端进程组并清理单实例 socket。
#[cfg(unix)]
pub fn spawn_terminate_watchdog(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        while !signal_guard::terminate_requested() {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        app.exit(0);
        std::thread::sleep(std::time::Duration::from_secs(3));
        unsafe {
            let pgid = signal_guard::take_pgid();
            if pgid > 0 {
                libc::killpg(pgid, libc::SIGKILL);
            }
            #[cfg(target_os = "macos")]
            libc::unlink(SINGLE_INSTANCE_SOCKET.as_ptr() as *const libc::c_char);
            libc::_exit(0);
        }
    });
}

#[cfg(not(unix))]
pub fn spawn_terminate_watchdog(_app: tauri::AppHandle) {}

/// 清理 macOS 单实例 socket；正常退出时由 shutdown 与插件共同保证不留锁文件。
#[cfg(target_os = "macos")]
pub fn cleanup_single_instance_socket() {
    unsafe {
        libc::unlink(SINGLE_INSTANCE_SOCKET.as_ptr() as *const libc::c_char);
    }
}
#[cfg(not(target_os = "macos"))]
pub fn cleanup_single_instance_socket() {}

#[cfg(unix)]
pub fn set_backend_pgid(pid: u32) {
    signal_guard::set_pgid(pid);
}

#[cfg(unix)]
pub fn clear_backend_pgid() {
    signal_guard::clear_pgid();
}
#[cfg(unix)]
pub fn kill_backend_pgid() {
    signal_guard::kill_pgid();
}

/// 兜底清理仍监听指定端口的后端子进程：某些子代理会脱离原进程组，
/// 仅靠 killpg 可能留下孤儿服务。仅在本应用启动前该端口空闲时调用，
/// 因此端口上的监听进程必定来自本次启动，不会误杀用户自己运行的 deveco 服务。
#[cfg(unix)]
pub fn kill_port_listeners(port: u16) {
    let spec = format!("-iTCP:{port}");
    let Ok(out) = Command::new("lsof")
        .args(["-nP", "-t", &spec, "-sTCP:LISTEN"])
        .stdin(std::process::Stdio::null())
        .output()
    else {
        return;
    };
    if !out.status.success() {
        return;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for pid in text.split_whitespace() {
        let Ok(pid) = pid.parse::<libc::pid_t>() else {
            continue;
        };
        if pid <= 1 {
            continue;
        }
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
    }
    if !text.trim().is_empty() {
        std::thread::sleep(std::time::Duration::from_millis(150));
    }
    for pid in text.split_whitespace() {
        if let Ok(pid) = pid.parse::<libc::pid_t>() {
            if pid > 1 {
                unsafe {
                    libc::kill(pid, libc::SIGKILL);
                }
            }
        }
    }
}

#[cfg(not(unix))]
pub fn install_terminate_handler() {}
#[cfg(not(unix))]
pub fn set_backend_pgid(_pid: u32) {}
#[cfg(not(unix))]
pub fn clear_backend_pgid() {}
#[cfg(not(unix))]
pub fn kill_backend_pgid() {}
#[cfg(not(unix))]
pub fn kill_port_listeners(_port: u16) {}

/// 终止由本应用启动的后端及其整棵子进程树。
/// Unix 使用进程组 + SIGTERM/SIGKILL；Windows 使用 taskkill /T /F。
pub fn terminate_process_tree(child: &mut std::process::Child) {
    let pid = child.id();
    #[cfg(unix)]
    {
        // spawn 时设置了 process_group(0)，pgid == pid
        unsafe {
            libc::killpg(pid as libc::pid_t, libc::SIGTERM);
        }
        // 不能因 node 包装进程先退出就提前返回：它可能已 fork 出仍监听端口的子进程。
        // 给优雅退出短暂窗口后，无条件向整个进程组补发 SIGKILL。
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(600);
        while std::time::Instant::now() < deadline && child.try_wait().ok().flatten().is_none() {
            std::thread::sleep(std::time::Duration::from_millis(80));
        }
        unsafe {
            libc::killpg(pid as libc::pid_t, libc::SIGKILL);
        }
        let _ = child.wait();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        let _ = child.wait();
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_dir_is_absolute() {
        assert!(config_dir().is_absolute());
    }

    #[test]
    fn enhanced_path_is_non_empty() {
        let p = enhanced_path();
        assert!(!p.is_empty());
        assert!(std::env::split_paths(&p).count() > 0);
    }

    #[test]
    fn resolve_backend_uses_serve_port() {
        if let Ok(cmd) = resolve_backend_command(4096, None) {
            assert!(cmd.args.iter().any(|a| a == "serve"));
            assert!(cmd.args.iter().any(|a| a == "4096"));
            assert!(cmd.program.is_file() || cmd.program.exists());
        }
    }

    #[test]
    fn custom_bin_missing_reports_error() {
        let missing = if IS_WINDOWS {
            "C:\\__no_such_deveco__"
        } else {
            "/__no_such_deveco__"
        };
        assert!(resolve_backend_command(4096, Some(missing)).is_err());
    }

    #[test]
    fn open_url_rejects_non_http_schemes() {
        // 页面里可能出现 file:// 或 javascript: 链接，绝不能交给系统命令执行
        assert!(open_url("file:///etc/passwd").is_err());
        assert!(open_url("javascript:alert(1)").is_err());
        assert!(open_url("mailto:a@b.com").is_err());
        assert!(open_url("").is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn single_instance_socket_matches_identifier() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tauri.conf.json");
        let conf = std::fs::read_to_string(path).expect("read tauri.conf.json");
        let json: serde_json::Value = serde_json::from_str(&conf).expect("valid tauri.conf.json");
        let identifier = json["identifier"].as_str().expect("identifier");
        let expected = format!("/tmp/{}_si.sock\0", identifier.replace(['.', '-'], "_"));
        assert_eq!(SINGLE_INSTANCE_SOCKET, expected.as_bytes());
    }
}

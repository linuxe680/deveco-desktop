//! DevEco Code 后端生命周期：健康探测、跨平台启动、日志、优雅关闭。

use serde::Serialize;
use std::{
    fs::OpenOptions,
    io::{Read, Seek, Write},
    net::{SocketAddr, TcpListener, TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};

use crate::{platform, settings::Settings};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(45);
const LOG_ROTATE_BYTES: u64 = 2 * 1024 * 1024;
const PORT_CANDIDATES: u16 = 20;

#[derive(Debug, Clone, Serialize)]
pub struct BackendStatus {
    pub ok: bool,
    pub owned: bool,
    pub port: u16,
    pub command: String,
    pub log_path: String,
    pub error: Option<String>,
    pub hint: Option<String>,
}

impl Default for BackendStatus {
    fn default() -> Self {
        Self {
            ok: false,
            owned: false,
            port: 4096,
            command: String::new(),
            log_path: String::new(),
            error: None,
            hint: None,
        }
    }
}

struct Inner {
    child: Option<Child>,
    status: BackendStatus,
}

pub struct BackendManager {
    inner: Mutex<Inner>,
    /// 串行化 ensure / shutdown / restart，避免启动等待期间重启拉起第二个后端进程
    lifecycle: Mutex<()>,
}

impl BackendManager {
    pub fn new(port: u16) -> Self {
        Self {
            inner: Mutex::new(Inner {
                child: None,
                status: BackendStatus {
                    port,
                    ..Default::default()
                },
            }),
            lifecycle: Mutex::new(()),
        }
    }

    pub fn status(&self) -> BackendStatus {
        self.inner
            .lock()
            .map(|g| g.status.clone())
            .unwrap_or_default()
    }

    /// 若已有可用后端则复用，否则挑选空闲端口启动新后端并等待就绪。
    pub fn ensure(&self, settings: &Settings) -> BackendStatus {
        let _lifecycle = self.lifecycle.lock().unwrap_or_else(|p| p.into_inner());
        self.ensure_locked(settings)
    }

    fn ensure_locked(&self, settings: &Settings) -> BackendStatus {
        let port = choose_port(settings.port);
        if probe(port) {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.status = BackendStatus {
                ok: true,
                owned: false,
                port,
                command: "复用已运行的 DevEco 服务".into(),
                log_path: log_path().to_string_lossy().into_owned(),
                error: None,
                hint: None,
            };
            return guard.status.clone();
        }

        let command = match platform::resolve_backend_command(port, settings.deveco_bin.as_deref())
        {
            Ok(c) => c,
            Err(e) => {
                let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                guard.status = BackendStatus {
                    ok: false,
                    owned: false,
                    port,
                    command: String::new(),
                    log_path: log_path().to_string_lossy().into_owned(),
                    error: Some(e),
                    hint: Some(install_hint()),
                };
                return guard.status.clone();
            }
        };

        let log = log_path();
        if let Some(parent) = log.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        rotate_log(&log);
        let file = OpenOptions::new().create(true).append(true).open(&log).ok();
        let stderr_file = file.as_ref().and_then(|f| f.try_clone().ok());

        let mut cmd = Command::new(&command.program);
        cmd.args(&command.args)
            .env("PATH", platform::enhanced_path())
            .env_remove("NODE_OPTIONS");

        if std::env::var("DEVECO_HOME").is_err() {
            if let Some(studio) = platform::detect_deveco_studio() {
                cmd.env("DEVECO_HOME", studio);
            }
        }

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }

        if let Some(mut f) = file {
            let _ = writeln!(f, "\n===== {} | {} =====", chrono_stamp(), command.display);
            cmd.stdout(Stdio::from(f));
        } else {
            cmd.stdout(Stdio::null());
        }
        if let Some(f) = stderr_file {
            cmd.stderr(Stdio::from(f));
        } else {
            cmd.stderr(Stdio::null());
        }
        cmd.stdin(Stdio::null());

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                guard.status = BackendStatus {
                    ok: false,
                    owned: false,
                    port,
                    command: command.display,
                    log_path: log.to_string_lossy().into_owned(),
                    error: Some(format!("启动 deveco 失败：{e}")),
                    hint: Some(install_hint()),
                };
                return guard.status.clone();
            }
        };

        let started = Instant::now();
        let mut early_exit: Option<String> = None;
        while !probe(port) {
            if let Some(status) = child.try_wait().ok().flatten() {
                let code = status.code();
                early_exit = Some(format!(
                    "deveco 进程提前退出（exit code {}）",
                    code.map(|c| c.to_string()).unwrap_or_else(|| "未知".into())
                ));
                break;
            }
            if started.elapsed() > STARTUP_TIMEOUT {
                break;
            }
            std::thread::sleep(Duration::from_millis(150));
        }

        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if probe(port) {
            // 子进程若已提前退出，说明端口由外部服务提供：只复用，不把已退出的 PID 当成自己启动的后端
            if child.try_wait().ok().flatten().is_some() {
                guard.status = BackendStatus {
                    ok: true,
                    owned: false,
                    port,
                    command: "复用已运行的 DevEco 服务".into(),
                    log_path: log.to_string_lossy().into_owned(),
                    error: None,
                    hint: None,
                };
            } else {
                platform::set_backend_pgid(child.id());
                guard.child = Some(child);
                guard.status = BackendStatus {
                    ok: true,
                    owned: true,
                    port,
                    command: command.display,
                    log_path: log.to_string_lossy().into_owned(),
                    error: None,
                    hint: None,
                };
            }
        } else {
            // 启动失败但子进程仍在运行时必须回收，否则会泄漏 deveco 进程并占用端口
            if child.try_wait().ok().flatten().is_none() {
                platform::terminate_process_tree(&mut child);
            }
            let detail = early_exit.unwrap_or_else(|| "等待服务就绪超时（45 秒）".into());
            let tail = tail_log(&log, 2000);
            let error = if tail.is_empty() {
                detail
            } else {
                format!("{detail}\n\n日志尾部：\n{tail}")
            };
            guard.status = BackendStatus {
                ok: false,
                owned: false,
                port,
                command: command.display,
                log_path: log.to_string_lossy().into_owned(),
                error: Some(error),
                hint: Some(port_hint(port)),
            };
        }
        guard.status.clone()
    }

    /// 关闭本应用启动的后端；不会误杀用户自己运行的 deveco 服务。
    pub fn shutdown(&self) {
        let _lifecycle = self.lifecycle.lock().unwrap_or_else(|p| p.into_inner());
        self.shutdown_locked();
    }

    fn shutdown_locked(&self) {
        let port = self
            .inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .status
            .port;
        let mut started_here = false;
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut child) = guard.child.take() {
                started_here = true;
                platform::terminate_process_tree(&mut child);
            }
            guard.status.owned = false;
        }
        // 先终止进程树，再对记录的 pgid 补一次强杀兜底；
        // 若仍有脱离进程组的子代理占着本应用启动的端口，按端口反查清理。
        platform::kill_backend_pgid();
        if started_here && probe(port) {
            platform::kill_port_listeners(port);
        }
        platform::clear_backend_pgid();
        platform::cleanup_single_instance_socket();
    }

    /// 在同一把生命周期锁内完成「关闭 + 重启」，避免与后台首次 ensure 竞态产生双后端。
    pub fn restart(&self, settings: &Settings) -> BackendStatus {
        let _lifecycle = self.lifecycle.lock().unwrap_or_else(|p| p.into_inner());
        self.shutdown_locked();
        self.ensure_locked(settings)
    }
}

pub fn log_path() -> PathBuf {
    platform::config_dir().join("backend.log")
}

pub fn crash_log_path() -> PathBuf {
    platform::config_dir().join("crash.log")
}

/// 首选配置端口；若已被非 deveco 服务占用则顺延探测空闲端口，避免始终卡死在冲突端口。
pub fn choose_port(preferred: u16) -> u16 {
    if probe(preferred) {
        return preferred;
    }
    for offset in 0..PORT_CANDIDATES {
        let candidate = preferred.wrapping_add(offset);
        if candidate > 0 && port_free(candidate) {
            return candidate;
        }
    }
    preferred
}

fn port_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// 日志超过阈值时轮转为 .1，避免长期运行把磁盘写满。
fn rotate_log(path: &Path) {
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if meta.len() < LOG_ROTATE_BYTES {
        return;
    }
    let backup = path.with_extension("log.1");
    let _ = std::fs::remove_file(&backup);
    let _ = std::fs::rename(path, &backup);
}

pub fn tail_log(path: &Path, max_bytes: usize) -> String {
    let Ok(mut f) = std::fs::File::open(path) else {
        return String::new();
    };
    let Ok(len) = f.metadata().map(|m| m.len()) else {
        return String::new();
    };
    let mut start = len.saturating_sub(max_bytes as u64);
    // 若截断点落在多字节 UTF-8 字符中间，向后跳过续字节，避免首字符乱码
    if start > 0 && start < len && f.seek(std::io::SeekFrom::Start(start)).is_ok() {
        for _ in 0..4 {
            let mut byte = [0u8; 1];
            if f.read(&mut byte).is_ok() && (byte[0] & 0xC0) == 0x80 {
                start += 1;
            } else {
                break;
            }
        }
    }
    let _ = f.seek(std::io::SeekFrom::Start(start));
    let mut buf = Vec::new();
    let _ = f.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).trim().to_string()
}

fn chrono_stamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // 本地时间由前端展示，这里仅需可排序的单调标记
    format!("ts={secs}")
}

fn install_hint() -> String {
    if platform::IS_WINDOWS {
        "在 PowerShell 执行 npm i -g @deveco/deveco-code，安装完成后重新打开 DevEco Code；如仍未识别，请检查 %APPDATA%\\npm 是否在 PATH 中。".into()
    } else {
        "在终端执行 npm i -g @deveco/deveco-code，确认 deveco --version 可用后点击「重试启动」。"
            .into()
    }
}

fn port_hint(port: u16) -> String {
    format!(
        "端口 {port} 可能被其他程序占用，或 `deveco serve --port {port}` 参数不兼容。可先在终端手动执行 `deveco serve --port {port}` 查看报错；若确为占用，设置环境变量 `DEVECO_PORT` 换一个端口后重启应用。"
    )
}

/// 轻量 HTTP 探测：请求 `/global/health`，只有返回 `{"healthy":true,...}` 才认定是
/// deveco/opencode 服务，避免端口上任意 HTTP 服务被误判为可用后端。
pub fn probe(port: u16) -> bool {
    let Ok(addrs) = ("127.0.0.1", port).to_socket_addrs() else {
        return false;
    };
    for addr in addrs {
        let addr: SocketAddr = addr;
        let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
            continue;
        };
        let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
        let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
        let req = b"GET /global/health HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: application/json\r\nConnection: close\r\n\r\n";
        if stream.write_all(req).is_err() {
            continue;
        }
        let mut buf = [0u8; 512];
        let mut response = Vec::new();
        loop {
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    response.extend_from_slice(&buf[..n]);
                    if response.len() >= 4096 {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        if is_health_response(&String::from_utf8_lossy(&response)) {
            return true;
        }
    }
    false
}

fn is_health_response(text: &str) -> bool {
    let mut lines = text.split("\r\n");
    let status_ok = lines
        .next()
        .map(|l| l.starts_with("HTTP/1.") && l.split_whitespace().nth(1) == Some("200"))
        .unwrap_or(false);
    if !status_ok {
        return false;
    }
    let body = text.split("\r\n\r\n").nth(1).unwrap_or("");
    let compact: String = body.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains("\"healthy\":true")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_response_accepts_deveco_json() {
        let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"healthy\":true,\"version\":\"1.2.3\"}";
        assert!(is_health_response(resp));
    }

    #[test]
    fn health_response_rejects_unrelated_http() {
        assert!(!is_health_response(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<html>ok</html>"
        ));
        assert!(!is_health_response(
            "HTTP/1.1 200 OK\r\n\r\n{\"healthy\":false}"
        ));
        assert!(!is_health_response("HTTP/1.1 404 Not Found\r\n\r\n"));
    }

    #[test]
    fn tail_log_does_not_split_utf8_char() {
        let dir = std::env::temp_dir().join(format!("deveco-tail-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("log.txt");
        // "中文" 各占 3 字节，截在第二个字符中间
        std::fs::write(&path, "中文测试".as_bytes()).unwrap();
        let tail = tail_log(&path, 7);
        assert!(
            !tail.contains('\u{FFFD}'),
            "tail_log 截断了 UTF-8 字符: {tail}"
        );
        assert_eq!(tail, "测试");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn choose_port_skips_occupied_port() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let occupied = listener.local_addr().unwrap().port();
        let chosen = choose_port(occupied);
        assert_ne!(chosen, occupied);
        assert!(chosen > 0);
    }
}

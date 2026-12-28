//! 一键诊断包：把脱敏后的设置、后端日志、崩溃日志、前端错误与环境信息打包为 zip。
//!
//! 脱敏在打包前统一进行，不污染磁盘上的原文件；分享诊断包时不会泄露 API 密钥、
//! Bearer Token、Cookie、密码、邮箱或本机用户名路径。

use std::{
    fs::File,
    io::{Seek, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use tauri::Manager;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

use crate::{backend, platform, settings::Settings, AppState};

const MAX_BACKEND_LOG: usize = 2 * 1024 * 1024;
const MAX_CRASH_LOG: usize = 512 * 1024;
const MAX_SETTINGS: usize = 256 * 1024;
const MAX_FRONTEND_ERRORS: usize = 40;
const REDACTED: &str = "[REDACTED]";

const SENSITIVE_KEY_HINTS: &[&str] = &[
    "token",
    "api_key",
    "apikey",
    "secret",
    "password",
    "passwd",
    "authorization",
    "credential",
    "private_key",
    "access_key",
    "cookie",
    "session_key",
    "auth_code",
    "oauth",
];

const SECRET_PREFIXES: &[&str] = &[
    "sk-",
    "rk-",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
    "xoxb-",
    "xoxp-",
    "xoxa-",
    "xoxr-",
    "AIza",
    "AKIA",
];

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    SENSITIVE_KEY_HINTS.iter().any(|h| lower.contains(h))
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
}

fn scan_quoted(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => return Some(i + 1),
            _ => i += 1,
        }
    }
    None
}

fn bare_value_end(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len()
        && !matches!(
            bytes[i],
            b',' | b';' | b'}' | b']' | b'"' | b'\'' | b'\n' | b'\r' | b' ' | b'\t'
        )
    {
        i += 1;
    }
    i
}

fn skip_spaces(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
        i += 1;
    }
    i
}

/// 替换成对出现的敏感配置：`"api_key": "xxx"`、`api_key=xxx`、`Authorization: Bearer xxx`。
/// 按字节定位，只在 ASCII 边界切片，不会破坏 UTF-8 多字节字符。
fn sanitize_pairs(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            if let Some(end) = scan_quoted(bytes, i) {
                let key = &input[i + 1..end - 1];
                let colon = skip_spaces(bytes, end);
                if bytes.get(colon) == Some(&b':') && is_sensitive_key(key) {
                    out.push_str(&input[cursor..colon + 1]);
                    let val = skip_spaces(bytes, colon + 1);
                    let val_end = if bytes.get(val) == Some(&b'"') {
                        scan_quoted(bytes, val).unwrap_or(val)
                    } else {
                        bare_value_end(bytes, val)
                    };
                    out.push_str(" \"[REDACTED]\"");
                    cursor = val_end;
                    i = val_end;
                    continue;
                }
                i = end;
                continue;
            }
        }
        if is_ident_start(bytes[i]) {
            let mut end = i + 1;
            while end < bytes.len() && is_ident(bytes[end]) {
                end += 1;
            }
            let key = &input[i..end];
            if is_sensitive_key(key) {
                let sep = skip_spaces(bytes, end);
                if matches!(bytes.get(sep), Some(b'=') | Some(b':')) {
                    let mut val = skip_spaces(bytes, sep + 1);
                    // 保留 "Bearer " / "Basic " 这类认证方案名，只脱敏其后的凭据
                    if bytes.len() - val >= 7
                        && bytes[val..val + 7].eq_ignore_ascii_case(b"Bearer ")
                    {
                        val += 7;
                    } else if bytes.len() - val >= 6
                        && bytes[val..val + 6].eq_ignore_ascii_case(b"Basic ")
                    {
                        val += 6;
                    }
                    if val < bytes.len()
                        && !matches!(bytes[val], b'/' | b'\n' | b'\r' | b',' | b'}' | b']' | b'"')
                    {
                        let val_end = bare_value_end(bytes, val);
                        out.push_str(&input[cursor..val]);
                        out.push_str("\"[REDACTED]\"");
                        cursor = val_end;
                        i = val_end;
                        continue;
                    }
                }
            }
            i = end;
            continue;
        }
        i += 1;
    }
    out.push_str(&input[cursor..]);
    out
}

/// 兜底替换常见密钥前缀（sk-、ghp_、AKIA 等），覆盖未出现在键值对上下文里的泄漏。
fn replace_secret_prefixes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    loop {
        let mut best: Option<(usize, usize)> = None;
        for prefix in SECRET_PREFIXES {
            if let Some(pos) = rest.find(prefix) {
                let after = pos + prefix.len();
                let len = rest[after..]
                    .bytes()
                    .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
                    .count();
                let end = after + len;
                if len >= 6 && best.is_none_or(|(bp, _)| pos < bp) {
                    best = Some((pos, end));
                }
            }
        }
        let Some((pos, end)) = best else { break };
        out.push_str(&rest[..pos]);
        out.push_str(REDACTED);
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

/// 替换 JWT（`eyJ...` 三段式）。
fn replace_jwt(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    let mut i = 0;
    while i + 3 <= bytes.len() {
        if &bytes[i..i + 3] == b"eyJ" {
            let mut j = i + 3;
            let mut parts = 1;
            while j < bytes.len() && parts < 3 {
                let start = j;
                while j < bytes.len()
                    && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b'-' | b'_'))
                {
                    j += 1;
                }
                if j == start || j >= bytes.len() || bytes[j] != b'.' {
                    break;
                }
                parts += 1;
                j += 1;
            }
            if parts == 3 && j > i + 40 {
                // 继续消费第三段，确保整段 JWT 都被替换
                while j < bytes.len()
                    && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b'-' | b'_'))
                {
                    j += 1;
                }
                out.push_str(&input[cursor..i]);
                out.push_str(REDACTED);
                cursor = j;
                i = j;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&input[cursor..]);
    out
}

/// 替换邮箱地址，避免在日志/错误堆栈里泄露账号。
fn replace_emails(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    let mut i = 0;
    while i < bytes.len() {
        if is_email_local(bytes[i]) {
            let mut j = i + 1;
            while j < bytes.len() && is_email_local(bytes[j]) {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'@' {
                let mut k = j + 1;
                let domain_start = k;
                while k < bytes.len() && (bytes[k].is_ascii_alphanumeric() || bytes[k] == b'-') {
                    k += 1;
                }
                if k > domain_start {
                    let mut tld_start = None;
                    while k < bytes.len() && (bytes[k].is_ascii_alphanumeric() || bytes[k] == b'.')
                    {
                        if bytes[k] == b'.' {
                            tld_start = Some(k + 1);
                        }
                        k += 1;
                    }
                    if let Some(ts) = tld_start {
                        if k - ts >= 2 && bytes[ts..k].iter().all(|b| b.is_ascii_alphabetic()) {
                            out.push_str(&input[cursor..i]);
                            out.push_str("[REDACTED_EMAIL]");
                            cursor = k;
                            i = k;
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }
    out.push_str(&input[cursor..]);
    out
}

fn is_email_local(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-')
}

/// 替换本机用户目录：`/Users/<name>/`、`/home/<name>/`、`C:\Users\<name>\`。
fn replace_home_paths(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let prefixes: &[(&str, &str)] = &[
        ("/Users/", "/Users/[USER]/"),
        ("/home/", "/home/[USER]/"),
        ("C:\\Users\\", "C:\\Users\\[USER]\\"),
        ("C:/Users/", "C:/Users/[USER]/"),
    ];
    loop {
        let mut best: Option<(usize, usize, &str)> = None;
        for (prefix, replacement) in prefixes {
            if let Some(pos) = rest.find(prefix) {
                let start = pos + prefix.len();
                let name_len = rest[start..]
                    .bytes()
                    .take_while(|b| {
                        !matches!(b, b'/' | b'\\' | b' ' | b'"' | b'\'' | b'\n' | b'\r')
                    })
                    .count();
                let sep = rest.as_bytes().get(start + name_len).copied();
                if name_len > 0 && matches!(sep, Some(b'/') | Some(b'\\')) {
                    let end = start + name_len + 1;
                    if best.is_none_or(|(bp, _, _)| pos < bp) {
                        best = Some((pos, end, replacement));
                    }
                }
            }
        }
        let Some((pos, end, replacement)) = best else {
            break;
        };
        out.push_str(&rest[..pos]);
        out.push_str(replacement);
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

/// 对任意文本执行完整脱敏。
pub fn sanitize(input: &str) -> String {
    let s = sanitize_pairs(input);
    let s = replace_secret_prefixes(&s);
    let s = replace_jwt(&s);
    let s = replace_emails(&s);
    replace_home_paths(&s)
}

/// 无外部时间库依赖的 UTC 时间戳：`YYYYMMDD-HHMMSS`。
fn utc_stamp(secs: u64) -> String {
    let days = (secs / 86400) as i64;
    let sod = secs % 86400;
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        y,
        m,
        d,
        sod / 3600,
        (sod % 3600) / 60,
        sod % 60
    )
}

fn add_entry<W: Write + Seek>(
    zip: &mut ZipWriter<W>,
    name: &str,
    content: &str,
) -> Result<(), String> {
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    zip.start_file(name, options).map_err(|e| e.to_string())?;
    zip.write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 生成诊断包并返回 zip 路径；`output_dir` 仅用于测试。
pub fn build_bundle(
    settings: &Settings,
    status: &backend::BackendStatus,
    port: u16,
    frontend_errors: &[String],
    output_dir: Option<&Path>,
) -> Result<PathBuf, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let dir = output_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| platform::config_dir().join("diagnostics"));
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建诊断包目录失败：{e}"))?;
    let path = dir.join(format!("diagnostics-{}.zip", utc_stamp(now)));

    let settings_text =
        backend::tail_log(&platform::config_dir().join("settings.json"), MAX_SETTINGS);
    let settings_text = if settings_text.is_empty() {
        "{}".to_string()
    } else {
        sanitize(&settings_text)
    };
    let backend_log = sanitize(&backend::tail_log(&backend::log_path(), MAX_BACKEND_LOG));
    let crash_log = sanitize(&backend::tail_log(
        &backend::crash_log_path(),
        MAX_CRASH_LOG,
    ));
    let frontend_text = if frontend_errors.is_empty() {
        "（无前端错误记录）".to_string()
    } else {
        frontend_errors
            .iter()
            .take(MAX_FRONTEND_ERRORS)
            .map(|e| sanitize(e))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let manifest = serde_json::json!({
        "generated_at_unix": now,
        "platform": platform::PLATFORM_LABEL,
        "arch": std::env::consts::ARCH,
        "app_version": env!("CARGO_PKG_VERSION"),
        "ui_mode": settings.ui_mode,
        "port": port,
        "backend": {
            "ok": status.ok,
            "owned": status.owned,
            "command": sanitize(&status.command),
            "log_path": sanitize(&status.log_path),
            "error": status.error.as_deref().map(sanitize),
            "hint": status.hint.as_deref().map(sanitize),
        },
        "redaction": "token / api_key / secret / password / authorization / 邮箱 / 用户目录均已替换为 [REDACTED]",
        "files": ["manifest.json", "settings.json", "backend.log", "crash.log", "frontend-errors.txt", "README.txt"]
    });
    let readme = concat!(
        "DevEco Code Desktop 诊断包\n",
        "==========================\n",
        "本包由「一键导出诊断包」生成，已对常见敏感信息进行脱敏，但仍建议分享前自行确认。\n\n",
        "文件说明：\n",
        "- manifest.json：平台、版本、端口、后端状态与环境摘要\n",
        "- settings.json：桌面壳偏好设置（脱敏）\n",
        "- backend.log：后端日志尾部，最多 2MB（脱敏）\n",
        "- crash.log：原生崩溃日志尾部，最多 512KB（脱敏）\n",
        "- frontend-errors.txt：前端错误记录（脱敏）\n",
    );

    let file = File::create(&path).map_err(|e| format!("创建诊断包失败：{e}"))?;
    let mut zip = ZipWriter::new(file);
    add_entry(
        &mut zip,
        "manifest.json",
        &serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?,
    )?;
    add_entry(&mut zip, "settings.json", &settings_text)?;
    add_entry(&mut zip, "backend.log", &backend_log)?;
    add_entry(&mut zip, "crash.log", &crash_log)?;
    add_entry(&mut zip, "frontend-errors.txt", &frontend_text)?;
    add_entry(&mut zip, "README.txt", readme)?;
    zip.finish().map_err(|e| format!("写入诊断包失败：{e}"))?;
    Ok(path)
}

/// 收集运行态并生成诊断包。
pub fn collect_bundle(
    app: &tauri::AppHandle,
    frontend_errors: &[String],
) -> Result<PathBuf, String> {
    let state = app.state::<AppState>();
    let settings = state.settings();
    let status = state.backend.status();
    let port = state.active_port();
    build_bundle(&settings, &status, port, frontend_errors, None)
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use super::*;

    #[test]
    fn sanitize_redacts_common_secrets() {
        let raw = concat!(
            "{\"api_key\":\"sk-abcdefghij1234567890\",\"token\":\"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456\",\"user\":\"alice@example.com\"}\n",
            "Authorization: Bearer sk-live-secrettoken123456\n",
            "DEVECO_API_KEY=sk-proj-abcdefghijklmnop\n",
            "path=/Users/godlims/Documents/project, win=C:\\Users\\godlims\\AppData\\Roaming\n",
            "normal_field=keep-me, url=http://127.0.0.1:4096/global/health\n"
        );
        let out = sanitize(raw);
        assert!(!out.contains("sk-abcdefghij1234567890"), "{}", out);
        assert!(!out.contains("eyJhbGciOiJIUzI1NiJ9"), "{}", out);
        assert!(!out.contains("alice@example.com"), "{}", out);
        assert!(!out.contains("sk-live-secrettoken123456"), "{}", out);
        assert!(!out.contains("sk-proj-abcdefghijklmnop"), "{}", out);
        assert!(!out.contains("godlims"), "{}", out);
        assert!(out.contains("\"[REDACTED]\""), "{}", out);
        assert!(out.contains("[REDACTED_EMAIL]"), "{}", out);
        assert!(out.contains("/Users/[USER]/"), "{}", out);
        assert!(out.contains("Bearer "), "{}", out);
        assert!(out.contains("normal_field=keep-me"), "{}", out);
        assert!(
            out.contains("http://127.0.0.1:4096/global/health"),
            "{}",
            out
        );
    }

    #[test]
    fn sanitize_preserves_utf8() {
        let raw = "错误：token=\"中文密钥sk-1234567890\"，路径 /Users/张三/项目";
        let out = sanitize(raw);
        assert!(out.contains("错误"), "{}", out);
        assert!(out.contains("中文"), "{}", out);
        assert!(!out.contains("张三"), "{}", out);
    }

    #[test]
    fn utc_stamp_matches_epoch() {
        assert_eq!(utc_stamp(0), "19700101-000000");
        assert_eq!(utc_stamp(3661), "19700101-010101");
    }

    #[test]
    fn build_bundle_writes_zip_with_sanitized_entries() {
        let dir = std::env::temp_dir().join(format!(
            "deveco-diag-test-{}-{}",
            std::process::id(),
            utc_stamp(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0)
            )
        ));
        let settings = Settings::default();
        let status = backend::BackendStatus::default();
        let errors = vec!["TypeError: token=sk-abcdefghij123456".to_string()];
        let path =
            build_bundle(&settings, &status, 4096, &errors, Some(&dir)).expect("build bundle");
        assert!(path.is_file());
        assert!(path.extension().and_then(|e| e.to_str()) == Some("zip"));

        let file = File::open(&path).expect("open zip");
        let mut archive = zip::ZipArchive::new(file).expect("read zip");
        for name in [
            "manifest.json",
            "settings.json",
            "backend.log",
            "crash.log",
            "frontend-errors.txt",
            "README.txt",
        ] {
            assert!(archive.by_name(name).is_ok(), "missing {name}");
        }
        let mut err_text = String::new();
        archive
            .by_name("frontend-errors.txt")
            .expect("frontend errors")
            .read_to_string(&mut err_text)
            .expect("read entry");
        assert!(!err_text.contains("sk-abcdefghij123456"), "{}", err_text);
        assert!(err_text.contains("[REDACTED]"), "{}", err_text);

        let _ = std::fs::remove_dir_all(&dir);
    }
}

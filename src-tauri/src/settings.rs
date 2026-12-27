//! 跨平台设置与窗口几何持久化（单文件 JSON，读写失败不影响启动）。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::platform::{config_dir, legacy_config_dir};

pub const DEFAULT_PORT: u16 = 4096;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WindowGeometry {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default = "default_mode")]
    pub ui_mode: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default)]
    pub deveco_bin: Option<String>,
    #[serde(default)]
    pub window: Option<WindowGeometry>,
}

fn default_mode() -> String {
    "glass".into()
}
fn default_port() -> u16 {
    DEFAULT_PORT
}
fn default_theme() -> String {
    "dark".into()
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            ui_mode: default_mode(),
            port: default_port(),
            theme: default_theme(),
            deveco_bin: None,
            window: None,
        }
    }
}

impl Settings {
    pub fn file_path() -> PathBuf {
        config_dir().join("settings.json")
    }

    pub fn load() -> Self {
        let mut s = std::fs::read_to_string(Self::file_path())
            .ok()
            .and_then(|text| serde_json::from_str::<Self>(&text).ok())
            .unwrap_or_default();

        // 迁移旧版 ui-mode 纯文本文件
        if let Some(old) = legacy_config_dir() {
            let old_file = old.join("ui-mode");
            if let Ok(text) = std::fs::read_to_string(&old_file) {
                let mode = text.trim();
                if mode == "glass" || mode == "official" {
                    // 仅在新设置文件不存在时采用旧值
                    if !Self::file_path().exists() {
                        s.ui_mode = mode.to_string();
                    }
                    let _ = std::fs::remove_file(&old_file);
                }
            }
        }

        if let Ok(mode) = std::env::var("DEVECO_UI_MODE") {
            if mode == "glass" || mode == "official" {
                s.ui_mode = mode;
            }
        }
        if let Ok(port) = std::env::var("DEVECO_PORT") {
            if let Ok(p) = port.parse::<u16>() {
                if p > 0 {
                    s.port = p;
                }
            }
        }
        if let Ok(bin) = std::env::var("DEVECO_BIN") {
            if !bin.is_empty() {
                s.deveco_bin = Some(bin);
            }
        }
        if s.ui_mode != "glass" && s.ui_mode != "official" {
            s.ui_mode = default_mode();
        }
        if s.port == 0 {
            s.port = DEFAULT_PORT;
        }
        s
    }

    pub fn save(&self) {
        let _ = self.save_to(&Self::file_path());
    }

    /// 先写临时文件再原子替换，避免崩溃/断电时留下半截 JSON 把配置写坏。
    fn save_to(&self, path: &Path) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let text = serde_json::to_string_pretty(self)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, &text)?;
        if let Err(e) = std::fs::rename(&tmp, path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_settings_are_valid() {
        let s = Settings::default();
        assert_eq!(s.ui_mode, "glass");
        assert_eq!(s.port, DEFAULT_PORT);
    }

    #[test]
    fn json_roundtrip() {
        let s = Settings {
            ui_mode: "official".into(),
            port: 7777,
            ..Default::default()
        };
        let text = serde_json::to_string(&s).unwrap();
        let back: Settings = serde_json::from_str(&text).unwrap();
        assert_eq!(back.ui_mode, "official");
        assert_eq!(back.port, 7777);
    }

    #[test]
    fn save_is_atomic_and_leaves_no_tmp() {
        let dir = std::env::temp_dir().join(format!("deveco-settings-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("settings.json");
        let s = Settings {
            port: 5555,
            ..Default::default()
        };
        s.save_to(&path).unwrap();
        let back: Settings =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(back.port, 5555);
        assert!(!dir.join("settings.json.tmp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

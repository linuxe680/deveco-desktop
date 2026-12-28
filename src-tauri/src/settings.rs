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

#[derive(Debug, Clone, Default)]
/// 记录由环境变量临时覆盖的字段及磁盘原值，保证 save() 不会把环境变量写回配置文件。
struct EnvOverrides {
    fields: Vec<&'static str>,
    disk_json: serde_json::Value,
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
    pub ui_font: Option<String>,
    #[serde(default)]
    pub mono_font: Option<String>,
    #[serde(default)]
    pub keymap: Option<serde_json::Value>,
    #[serde(default)]
    pub window: Option<WindowGeometry>,
    #[serde(skip)]
    env_overrides: EnvOverrides,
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
fn normalize_theme(theme: &str) -> &'static str {
    if theme == "light" {
        "light"
    } else {
        "dark"
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            ui_mode: default_mode(),
            port: default_port(),
            theme: default_theme(),
            deveco_bin: None,
            ui_font: None,
            mono_font: None,
            keymap: None,
            window: None,
            env_overrides: EnvOverrides::default(),
        }
    }
}

impl Settings {
    /// 更新字体偏好并原子落盘；仅在实际变化时写盘。
    pub fn set_fonts(&mut self, ui_font: Option<String>, mono_font: Option<String>) {
        let clean = |v: Option<String>| {
            v.map(|s| s.trim().replace(['"', '\'', ';', '{', '}'], ""))
                .filter(|s| !s.is_empty())
        };
        let ui = clean(ui_font);
        let mono = clean(mono_font);
        if self.ui_font == ui && self.mono_font == mono {
            return;
        }
        self.ui_font = ui;
        self.mono_font = mono;
        self.save();
    }

    /// 同步深浅色主题到设置文件，供官方界面首次加载与模式切换时沿用。
    pub fn set_theme(&mut self, theme: String) {
        let next = normalize_theme(&theme).to_string();
        if self.theme == next {
            return;
        }
        self.theme = next;
        self.save();
    }

    /// 仅保留已知动作与字符串键位；空映射存为 None，避免官方界面拦截任何按键。
    pub fn set_keymap(&mut self, value: serde_json::Value) {
        const ACTIONS: [&str; 5] = ["newSession", "settings", "search", "files", "diff"];
        let clean: serde_json::Map<String, serde_json::Value> = value
            .as_object()
            .map(|obj| {
                obj.iter()
                    .filter(|(k, v)| ACTIONS.contains(&k.as_str()) && v.is_string())
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let next = if clean.is_empty() {
            None
        } else {
            Some(serde_json::Value::Object(clean))
        };
        if self.keymap == next {
            return;
        }
        self.keymap = next;
        self.save();
    }

    pub fn file_path() -> PathBuf {
        config_dir().join("settings.json")
    }

    pub fn load() -> Self {
        let raw = std::fs::read_to_string(Self::file_path()).ok();
        let disk_json: serde_json::Value = raw
            .as_deref()
            .and_then(|text| serde_json::from_str(text).ok())
            .unwrap_or(serde_json::Value::Null);
        let mut s = serde_json::from_value::<Self>(disk_json.clone()).unwrap_or_default();
        let mut env_fields: Vec<&'static str> = Vec::new();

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
                env_fields.push("ui_mode");
            }
        }
        if let Ok(port) = std::env::var("DEVECO_PORT") {
            if let Ok(p) = port.parse::<u16>() {
                if p > 0 {
                    s.port = p;
                    env_fields.push("port");
                }
            }
        }
        if let Ok(bin) = std::env::var("DEVECO_BIN") {
            if !bin.is_empty() {
                s.deveco_bin = Some(bin);
                env_fields.push("deveco_bin");
            }
        }
        if s.ui_mode != "glass" && s.ui_mode != "official" {
            s.ui_mode = default_mode();
        }
        if s.port == 0 {
            s.port = DEFAULT_PORT;
        }
        s.env_overrides = EnvOverrides {
            fields: env_fields,
            disk_json,
        };
        s
    }

    pub fn save(&self) {
        let _ = self.save_to(&Self::file_path());
    }

    /// 先写临时文件再原子替换，避免崩溃/断电时留下半截 JSON 把配置写坏。
    /// 被环境变量覆盖的字段会还原为磁盘原值，避免临时覆盖污染持久化配置。
    fn save_to(&self, path: &Path) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let mut value = serde_json::to_value(self)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        if let (Some(obj), Some(disk)) = (
            value.as_object_mut(),
            self.env_overrides.disk_json.as_object(),
        ) {
            for field in &self.env_overrides.fields {
                if let Some(original) = disk.get(*field) {
                    obj.insert((*field).to_string(), original.clone());
                } else {
                    obj.remove(*field);
                }
            }
        }
        let text = serde_json::to_string_pretty(&value)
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

    #[test]
    fn env_overrides_do_not_persist_to_disk() {
        let dir =
            std::env::temp_dir().join(format!("deveco-settings-env-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("settings.json");
        let mut s = Settings {
            ui_mode: "official".into(),
            port: 7777,
            ..Default::default()
        };
        // 模拟 DEVECO_UI_MODE=glass / DEVECO_PORT=5000 的临时覆盖
        s.ui_mode = "glass".into();
        s.port = 5000;
        s.env_overrides = EnvOverrides {
            fields: vec!["ui_mode", "port"],
            disk_json: serde_json::json!({ "ui_mode": "official", "port": 7777 }),
        };
        s.save_to(&path).unwrap();
        let disk: Settings =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(disk.ui_mode, "official");
        assert_eq!(disk.port, 7777);
        assert_eq!(s.ui_mode, "glass");
        assert_eq!(s.port, 5000);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn font_prefs_are_sanitized_and_persisted() {
        let dir =
            std::env::temp_dir().join(format!("deveco-settings-font-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("settings.json");
        let mut s = Settings {
            port: 5555,
            ..Default::default()
        };
        s.set_fonts(
            Some("  \"JetBrains Mono\"  ".into()),
            Some("Fira Code;".into()),
        );
        s.save_to(&path).unwrap();
        let back: Settings =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(back.ui_font.as_deref(), Some("JetBrains Mono"));
        assert_eq!(back.mono_font.as_deref(), Some("Fira Code"));
        s.set_fonts(None, None);
        assert_eq!(s.ui_font, None);
        assert_eq!(s.mono_font, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn theme_normalizes_unknown_values_and_roundtrips() {
        assert_eq!(normalize_theme("light"), "light");
        assert_eq!(normalize_theme("LIGHT"), "dark");
        assert_eq!(normalize_theme(""), "dark");
        assert_eq!(normalize_theme("system"), "dark");
        let mut s = Settings {
            theme: "light".into(),
            ..Default::default()
        };
        let text = serde_json::to_string(&s).unwrap();
        let back: Settings = serde_json::from_str(&text).unwrap();
        assert_eq!(back.theme, "light");
        s.theme = normalize_theme("invalid").into();
        assert_eq!(s.theme, "dark");
    }

    #[test]
    fn keymap_filters_unknown_actions() {
        let mut s = Settings::default();
        s.set_keymap(serde_json::json!({
            "newSession": "Mod+Shift+K",
            "unknown": "Mod+X",
            "settings": 123
        }));
        let map = s.keymap.as_ref().unwrap().as_object().unwrap();
        assert_eq!(map.len(), 1);
        assert_eq!(map["newSession"], "Mod+Shift+K");
        s.set_keymap(serde_json::json!({}));
        assert!(s.keymap.is_none());
    }
}

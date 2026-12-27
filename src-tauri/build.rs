fn main() {
    // 以 Cargo.toml 的 version 为单一来源，编译期校验 tauri.conf.json 未与之漂移
    println!("cargo:rerun-if-changed=tauri.conf.json");
    let conf = std::fs::read_to_string("tauri.conf.json").expect("failed to read tauri.conf.json");
    let json: serde_json::Value =
        serde_json::from_str(&conf).expect("invalid JSON in tauri.conf.json");
    let conf_version = json.get("version").and_then(|v| v.as_str()).unwrap_or("");
    let cargo_version = env!("CARGO_PKG_VERSION");
    assert_eq!(
        conf_version, cargo_version,
        "tauri.conf.json version ({conf_version}) does not match Cargo.toml version ({cargo_version})"
    );
    tauri_build::build()
}

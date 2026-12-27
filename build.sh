#!/usr/bin/env bash
# DevEco Code Desktop · 跨平台构建脚本（macOS 11+ / Linux）
# 用法：./build.sh [--target=<triple>] [--no-install] [--bundles=all|app|deb|appimage]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET=""
BUNDLES="all"
NO_INSTALL=0

for arg in "$@"; do
  case "$arg" in
    --target=*) TARGET="${arg#*=}" ;;
    --bundles=*) BUNDLES="${arg#*=}" ;;
    --no-install) NO_INSTALL=1 ;;
    -h|--help)
      echo "用法: ./build.sh [--target=<rust-triple>] [--bundles=all|app|dmg|deb|appimage] [--no-install]"
      exit 0
      ;;
    *) echo "未知参数: $arg" >&2; exit 1 ;;
  esac
done

export PATH="$HOME/.cargo/bin:$PATH"
cd "$ROOT/src-tauri"

if [[ -n "$TARGET" ]]; then
  echo "==> 构建目标: $TARGET"
  cargo tauri build --target "$TARGET" --bundles "$BUNDLES"
  OUT="$ROOT/src-tauri/target/$TARGET/release/bundle"
else
  echo "==> 构建本机目标"
  cargo tauri build --bundles "$BUNDLES"
  OUT="$ROOT/src-tauri/target/release/bundle"
fi

if [[ "$(uname -s)" == "Darwin" && "$NO_INSTALL" -eq 0 && -z "$TARGET" ]]; then
  APP_SRC="$OUT/macos/DevEco Code.app"
  APP_DST="/Applications/DevEco Code.app"
  if [[ -d "$APP_SRC" ]]; then
    pkill -f "/Applications/DevEco Code.app/Contents/MacOS/deveco-code-desktop" 2>/dev/null || true
    /usr/bin/trash "$APP_DST" 2>/dev/null || true
    cp -R "$APP_SRC" "$APP_DST"
    # 固定自签证书，保持 TCC 授权 cdhash 稳定，避免每次重编译重弹权限框
    if security find-identity -v -p codesigning 2>/dev/null | grep -q '"DevEco Desktop Local"'; then
      codesign --force --deep --sign "DevEco Desktop Local" "$APP_DST"
    fi
    echo "==> 已安装: $APP_DST"
  fi
fi

echo "==> 产物目录: $OUT"
find "$OUT" -maxdepth 2 \( -name '*.dmg' -o -name '*.app' -o -name '*.deb' -o -name '*.AppImage' -o -name '*.rpm' \) -print 2>/dev/null || true

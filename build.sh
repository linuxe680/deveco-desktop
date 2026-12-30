#!/usr/bin/env bash
# DevEco Code Desktop · 跨平台构建脚本（macOS 11+ / Linux）
# 用法：./build.sh [--target=<triple>] [--no-install] [--bundles=all|app|deb|appimage]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET=""
BUNDLES=""
NO_INSTALL=0

for arg in "$@"; do
  case "$arg" in
    --target=*) TARGET="${arg#*=}" ;;
    # Tauri CLI 2.13 起不再接受 --bundles all；省略该参数即构建当前平台全部格式
    --bundles=all) BUNDLES="" ;;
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

# 本机固定自签证书签名：保持 TCC 授权 cdhash 稳定，避免每次重编译都重新弹权限框。
# 未显式配置 APPLE_SIGNING_IDENTITY 且本机存在该证书时自动启用，这样 tauri 打包出的
# .app / .dmg 也是签名状态，而不是只有 linker 的 ad-hoc 签名。
if [[ "$(uname -s)" == "Darwin" && -z "${APPLE_SIGNING_IDENTITY:-}" ]] \
  && security find-identity -v -p codesigning 2>/dev/null | grep -q '"DevEco Desktop Local"'; then
  export APPLE_SIGNING_IDENTITY="DevEco Desktop Local"
fi

BUILD_OK=1
# macOS 自带 bash 3.2 在 set -u 下展开空数组会报 unbound variable，
# 用 ${arr[@]+"${arr[@]}"} 按需展开，保证不带 --bundles 时 ./build.sh 也能直接跑。
BUNDLE_ARGS=()
if [[ -n "$BUNDLES" ]]; then BUNDLE_ARGS=(--bundles "$BUNDLES"); fi
if [[ -n "$TARGET" ]]; then
  echo "==> 构建目标: $TARGET"
  cargo tauri build --target "$TARGET" ${BUNDLE_ARGS[@]+"${BUNDLE_ARGS[@]}"} || BUILD_OK=0
  OUT="$ROOT/src-tauri/target/$TARGET/release/bundle"
else
  echo "==> 构建本机目标"
  cargo tauri build ${BUNDLE_ARGS[@]+"${BUNDLE_ARGS[@]}"} || BUILD_OK=0
  OUT="$ROOT/src-tauri/target/release/bundle"
fi

# Tauri 2.13 的 bundle_dmg.sh 在 macOS 27+ 上会因 hdiutil 输出变化失败；
# .app 已构建成功时用 hdiutil 兜底生成标准 UDZO 镜像
if [[ "$BUILD_OK" -eq 0 && "$(uname -s)" == "Darwin" && ( -z "$BUNDLES" || "$BUNDLES" == "dmg" ) ]]; then
  APP_SRC="$OUT/macos/DevEco Code.app"
  if [[ -d "$APP_SRC" ]]; then
    mkdir -p "$OUT/dmg"
    rm -f "$OUT/dmg"/rw.*.dmg "$OUT/macos"/rw.*.dmg
    if ! compgen -G "$OUT/dmg"/*.dmg >/dev/null; then
      echo "==> Tauri dmg 打包失败，使用 hdiutil 兜底" >&2
      if security find-identity -v -p codesigning 2>/dev/null | grep -q '"DevEco Desktop Local"'; then
        codesign --force --deep --sign "DevEco Desktop Local" "$APP_SRC"
      fi
      VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' "$ROOT/src-tauri/Cargo.toml" | head -1)"
      if [[ -n "$TARGET" ]]; then ARCH_TAG="${TARGET%%-*}"; else ARCH_TAG="$(uname -m)"; fi
      DMG="$OUT/dmg/DevEco Code_${VERSION}_${ARCH_TAG}.dmg"
      hdiutil create -srcfolder "$APP_SRC" -volname "DevEco Code" -format UDZO -ov "$DMG"
      hdiutil verify "$DMG"
    fi
    BUILD_OK=1
  fi
fi
if [[ "$BUILD_OK" -eq 0 ]]; then
  exit 1
fi

if [[ "$(uname -s)" == "Darwin" && "$NO_INSTALL" -eq 0 && -z "$TARGET" ]]; then
  APP_SRC="$OUT/macos/DevEco Code.app"
  APP_DST="/Applications/DevEco Code.app"
  if [[ -d "$APP_SRC" ]]; then
    pkill -f "/Applications/DevEco Code.app/Contents/MacOS/deveco-code-desktop" 2>/dev/null || true
    if [ -d "$APP_DST" ]; then
      # trash 不可用或失败时直接 cp -R 会把新包嵌套进旧包目录；先备份再原子替换
      BACKUP="${APP_DST}.bak.$$"
      mv "$APP_DST" "$BACKUP"
      if cp -R "$APP_SRC" "$APP_DST"; then
        if [ -x /usr/bin/trash ]; then /usr/bin/trash "$BACKUP" 2>/dev/null || true; fi
      else
        echo "==> 安装失败，正在还原旧版本: $APP_DST" >&2
        if [ -d "$APP_DST" ]; then mv "$APP_DST" "${APP_DST}.failed.$$"; fi
        mv "$BACKUP" "$APP_DST"
        exit 1
      fi
    else
      cp -R "$APP_SRC" "$APP_DST"
    fi
    # 固定自签证书，保持 TCC 授权 cdhash 稳定，避免每次重编译重弹权限框
    if security find-identity -v -p codesigning 2>/dev/null | grep -q '"DevEco Desktop Local"'; then
      codesign --force --deep --sign "DevEco Desktop Local" "$APP_DST"
    fi
    echo "==> 已安装: $APP_DST"
  fi
fi

echo "==> 产物目录: $OUT"
find "$OUT" -maxdepth 2 \( -name '*.dmg' -o -name '*.app' -o -name '*.deb' -o -name '*.AppImage' -o -name '*.rpm' \) -print 2>/dev/null || true

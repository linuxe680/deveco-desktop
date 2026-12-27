#!/usr/bin/env python3
"""单实例唯一性压力测试（macOS）。

连续启动打包后的客户端 3 次，断言始终只有 1 个进程；
SIGTERM 退出后断言单实例 socket 文件也被清理。
"""

import os
import subprocess
import sys
import time
from pathlib import Path

if sys.platform != "darwin":
    raise SystemExit("该用例仅适用于 macOS")

ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "src-tauri/target/release/bundle/macos/DevEco Code.app/Contents/MacOS/deveco-code-desktop"
SOCK = Path("/tmp/com_godlims_deveco_code_desktop_si.sock")


def new_app_pids() -> list[str]:
    try:
        out = subprocess.check_output(["pgrep", "-x", "deveco-code-desktop"], text=True).split()
    except subprocess.CalledProcessError as e:
        if e.returncode == 1:  # pgrep 无匹配进程时返回 1，等价于空列表
            return []
        raise
    result = []
    for pid in out:
        try:
            files = subprocess.check_output(["lsof", "-p", pid], text=True, stderr=subprocess.DEVNULL)
        except (OSError, subprocess.CalledProcessError):
            continue
        if "target/release/bundle/macos/DevEco Code.app" in files:
            result.append(pid)
    return result


def serve_pids() -> set[str]:
    try:
        out = subprocess.check_output(["pgrep", "-f", "bin/deveco serve --port"], text=True)
    except subprocess.CalledProcessError:
        return set()
    return set(out.split())


def main() -> None:
    if not EXE.is_file():
        raise SystemExit("未找到打包后的客户端，请先运行 cargo tauri build --bundles app")

    if SOCK.exists() and not new_app_pids():
        SOCK.unlink()  # 清理旧版崩溃遗留的 socket
    before_serve = serve_pids()

    p = subprocess.Popen([str(EXE)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    t0 = time.time()
    while not SOCK.exists() and time.time() - t0 < 8:
        time.sleep(0.1)
    assert SOCK.exists(), "单实例 socket 未建立"
    assert new_app_pids() == [str(p.pid)], f"首个实例异常: {new_app_pids()}"

    for i in (2, 3):
        t = time.time()
        r = subprocess.run([str(EXE)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
        assert r.returncode == 0 and time.time() - t < 1, f"第 {i} 次启动未快速去重退出"
        assert new_app_pids() == [str(p.pid)], f"第 {i} 次启动出现多实例: {new_app_pids()}"

    p.terminate()
    p.wait(timeout=10)
    time.sleep(0.3)
    assert new_app_pids() == [], "进程残留"
    assert not SOCK.exists(), "socket 残留"
    leaked = serve_pids() - before_serve
    assert not leaked, f"SIGTERM 后泄漏后端进程: {leaked}"
    print("单实例压力测试通过：3 次启动仅 1 个进程，SIGTERM 后 socket 与后端均无残留")


if __name__ == "__main__":
    main()

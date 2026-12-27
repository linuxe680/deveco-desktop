#!/usr/bin/env python3
"""真实 Tauri 客户端端到端自检（需本机已安装 deveco 或有可用后端）。

启动打包后的客户端（或 debug 二进制），注入 DEVECO_CLIENT_SELFTEST=1，
等待应用把窗口 URL、DOM、IPC 状态与真实后端健康度写入 selftest.json 后退出。
"""

import argparse
import json
import os
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONFIG_DIR = Path.home() / ".config" / "deveco-code-desktop"
REPORT = CONFIG_DIR / "selftest.json"
SOCKET = Path("/tmp/com_godlims_deveco_code_desktop_si.sock")

CANDIDATES = [
    ROOT / "src-tauri/target/release/bundle/macos/DevEco Code.app/Contents/MacOS/deveco-code-desktop",
    ROOT / "src-tauri/target/release/deveco-code-desktop",
    ROOT / "src-tauri/target/debug/deveco-code-desktop",
]


def find_client() -> Path:
    for c in CANDIDATES:
        if c.is_file():
            return c
    raise SystemExit("未找到已构建的客户端，请先运行 cargo tauri build --bundles app")


def release_single_instance_lock() -> None:
    """结束持有单实例 socket 的旧客户端进程，避免自检进程直接被去重退出。"""
    if not SOCKET.exists():
        return
    try:
        out = subprocess.check_output(["lsof", "-t", str(SOCKET)], text=True)
    except (OSError, subprocess.CalledProcessError):
        out = ""
    for pid in out.split():
        try:
            os.kill(int(pid), signal.SIGTERM)
        except (ProcessLookupError, ValueError, PermissionError):
            pass
    for _ in range(20):
        if not SOCKET.exists():
            return
        time.sleep(0.1)
    # 强杀或崩溃可能留下无主 socket；单实例插件会据此误判已有实例而让自检进程秒退
    if SOCKET.exists() and not out.strip():
        SOCKET.unlink()
        return
    if SOCKET.exists():
        try:
            still = subprocess.check_output(["lsof", "-t", str(SOCKET)], text=True).strip()
        except (OSError, subprocess.CalledProcessError):
            still = ""
        if not still:
            SOCKET.unlink()


def cleanup_session(port: int, sid: str) -> None:
    """删除自检对话产生的测试会话，避免污染用户历史。"""
    if not sid:
        return
    try:
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/session/{sid}", method="DELETE"
        )
        with urllib.request.urlopen(req, timeout=5):
            pass
        print(f"已清理测试会话: {sid}")
    except Exception as e:
        print(f"清理测试会话失败（{sid}）: {e}")


def main() -> None:
    parser = argparse.ArgumentParser(description="真实 Tauri 客户端端到端自检")
    parser.add_argument("--prompt", help="通过真实对话框发送这条消息并等待回复")
    args = parser.parse_args()

    client = find_client()
    release_single_instance_lock()
    if REPORT.exists():
        REPORT.unlink()

    env = os.environ.copy()
    env["DEVECO_CLIENT_SELFTEST"] = "1"
    if args.prompt:
        env["DEVECO_CLIENT_SELFTEST_PROMPT"] = args.prompt
    timeout = 35 + (50 if args.prompt else 0)
    print(f"启动真实客户端: {client}")
    started = time.time()
    try:
        proc = subprocess.run(
            [str(client)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        raise SystemExit(f"客户端自检超时（{timeout} 秒）")

    elapsed = time.time() - started
    if not REPORT.is_file():
        print(proc.stdout[-2000:])
        raise SystemExit(f"客户端未写出 selftest.json（exit={proc.returncode}, {elapsed:.1f}s）")

    report = json.loads(REPORT.read_text(encoding="utf-8"))
    print("自检报告:", json.dumps(report, ensure_ascii=False, indent=2))

    checks = [
        ("窗口加载玻璃界面", "glass.html" in report.get("url", "")),
        ("输入框已渲染", bool(report.get("hasPrompt"))),
        ("会话列表已渲染", bool(report.get("hasSessionList"))),
        ("设置入口已渲染", bool(report.get("hasSettings"))),
        ("无前端运行时错误", not report.get("errors") and not report.get("error")),
        ("get_status IPC 成功", bool(report.get("status", {}).get("ok"))),
        ("真实后端健康", bool(report.get("health", {}).get("healthy"))),
    ]
    dialog = report.get("dialog")
    if args.prompt:
        checks += [
            ("对话框点击发送", bool(dialog and dialog.get("sent"))),
            ("用户消息已渲染", bool(dialog and dialog.get("userMessages", 0) >= 1)),
            ("收到 assistant 回复", bool(dialog and dialog.get("replyText") and not dialog.get("timeout"))),
        ]
    failed = [name for name, ok in checks if not ok]
    for name, ok in checks:
        print(f"  [{'OK' if ok else 'FAIL'}] {name}")
    if dialog and dialog.get("sessionID"):
        if dialog["sessionID"] == dialog.get("previousSessionID"):
            print("跳过清理：未创建独立测试会话，避免误删用户数据")
        elif not dialog.get("cleaned"):
            cleanup_session(report.get("status", {}).get("port", 4096), dialog["sessionID"])
        else:
            print(f"测试会话已在客户端内清理: {dialog['sessionID']}")
    if failed:
        raise SystemExit(f"客户端自检失败: {', '.join(failed)}")
    print(f"\n真实客户端自检全部通过（{elapsed:.1f}s）")


if __name__ == "__main__":
    main()

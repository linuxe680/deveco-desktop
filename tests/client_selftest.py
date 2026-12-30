#!/usr/bin/env python3
"""真实 Tauri 客户端端到端自检（需本机已安装 deveco 或有可用后端）。

启动打包后的客户端（或 debug 二进制），注入 DEVECO_CLIENT_SELFTEST=1，
等待应用把窗口 URL、DOM、IPC 状态与真实后端健康度写入 selftest.json 后退出。

--no-backend   不要求真实后端健康，用于无 deveco 命令的 CI 环境验证桌面壳、
               权限、CSP 与 IPC；后端不可用时诊断页也会正常采集报告。
--prompt       通过真实对话框发送这条消息并等待回复。
--retries      对话受上游模型波动影响时的最大尝试次数（默认 2）。
--allow-slow   上游模型超时时仅告警不判失败（基础检查仍必须全部通过）。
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
    ROOT / "src-tauri/target/universal-apple-darwin/release/bundle/macos/DevEco Code.app/Contents/MacOS/deveco-code-desktop",
    # CI 用 cargo tauri build --target <triple> 构建，产物落在 target/<triple>/release/bundle
    *sorted((ROOT / "src-tauri/target").glob(
        "*/release/bundle/macos/DevEco Code.app/Contents/MacOS/deveco-code-desktop"
    )),
    ROOT / "src-tauri/target/release/bundle/macos/DevEco Code.app/Contents/MacOS/deveco-code-desktop",
    ROOT / "src-tauri/target/release/deveco-code-desktop",
    ROOT / "src-tauri/target/debug/deveco-code-desktop",
]

DIALOG_CHECKS = {"对话框点击发送", "用户消息已渲染", "收到 assistant 回复"}


def find_client(explicit: str | None = None) -> Path:
    if explicit:
        p = Path(explicit).expanduser().resolve()
        if not p.is_file():
            raise SystemExit(f"未找到指定客户端: {p}")
        return p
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


def run_once(client: Path, args, attempt: int) -> tuple[dict, list[str], bool, float]:
    release_single_instance_lock()
    if REPORT.exists():
        REPORT.unlink()

    env = os.environ.copy()
    env["DEVECO_CLIENT_SELFTEST"] = "1"
    if args.prompt:
        env["DEVECO_CLIENT_SELFTEST_PROMPT"] = args.prompt
    timeout = 35 + (90 if args.prompt else 0)
    print(f"启动真实客户端（第 {attempt} 次）: {client}")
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
        return {}, ["客户端自检超时"], False, timeout

    elapsed = time.time() - started
    if not REPORT.is_file():
        print(proc.stdout[-2000:])
        return {}, [f"客户端未写出 selftest.json（exit={proc.returncode}, {elapsed:.1f}s）"], False, elapsed

    report = json.loads(REPORT.read_text(encoding="utf-8"))
    print("自检报告:", json.dumps(report, ensure_ascii=False, indent=2))
    errors = report.get("errors") or []
    csp_errors = [e for e in errors if isinstance(e, str) and e.startswith("CSP:")]
    status = report.get("status") or {}
    dialog = report.get("dialog") or {}

    if args.no_backend:
        checks = [
            ("客户端窗口已加载", bool(report.get("url"))),
            ("get_status IPC 成功", "port" in status),
            ("无前端运行时错误", not errors and not report.get("error")),
            ("无 CSP 违规", not csp_errors),
        ]
    else:
        checks = [
            ("窗口加载玻璃界面", "glass.html" in report.get("url", "")),
            ("输入框已渲染", bool(report.get("hasPrompt"))),
            ("会话列表已渲染", bool(report.get("hasSessionList"))),
            ("设置入口已渲染", bool(report.get("hasSettings"))),
            ("无前端运行时错误", not errors and not report.get("error")),
            ("无 CSP 违规", not csp_errors),
            ("get_status IPC 成功", bool(status.get("ok"))),
            ("真实后端健康", bool((report.get("health") or {}).get("healthy"))),
        ]
        if args.prompt:
            checks += [
                ("对话框点击发送", bool(dialog.get("sent"))),
                ("用户消息已渲染", bool(dialog.get("userMessages", 0) >= 1)),
                ("收到 assistant 回复", bool(dialog.get("replyText") and not dialog.get("timeout"))),
            ]

    failed = [name for name, ok in checks if not ok]
    for name, ok in checks:
        print(f"  [{'OK' if ok else 'FAIL'}] {name}")
    if dialog.get("sessionID"):
        if dialog["sessionID"] == dialog.get("previousSessionID"):
            print("跳过清理：未创建独立测试会话，避免误删用户数据")
        elif not dialog.get("cleaned"):
            cleanup_session(status.get("port", 4096), dialog["sessionID"])
        else:
            print(f"测试会话已在客户端内清理: {dialog['sessionID']}")
    return report, failed, bool(errors), elapsed


def main() -> None:
    parser = argparse.ArgumentParser(description="真实 Tauri 客户端端到端自检")
    parser.add_argument("--prompt", help="通过真实对话框发送这条消息并等待回复")
    parser.add_argument("--no-backend", action="store_true", help="不要求真实后端健康（仅放宽断言，用于 CI 桌面壳自检）")
    parser.add_argument("--retries", type=int, default=2, help="对话失败时的最大尝试次数（默认 2）")
    parser.add_argument("--allow-slow", action="store_true", help="上游模型超时仅告警不判失败")
    parser.add_argument("--app", help="指定要自检的客户端二进制路径（如 universal .app 内的可执行文件）")
    args = parser.parse_args()
    if args.prompt and args.no_backend:
        parser.error("--prompt 与 --no-backend 不能同时使用")
    if args.retries < 1:
        parser.error("--retries 必须 >= 1")

    client = find_client(args.app)
    attempts = args.retries if args.prompt else 1
    last_failed = []
    for attempt in range(1, attempts + 1):
        _, last_failed, has_errors, elapsed = run_once(client, args, attempt)
        if not last_failed:
            print(f"\n真实客户端自检全部通过（{elapsed:.1f}s）")
            return
        if args.allow_slow and all(name in DIALOG_CHECKS for name in last_failed) and not has_errors:
            print(f"\n真实客户端基础检查通过；上游模型响应超时（已按 --allow-slow 放行，{elapsed:.1f}s）")
            return
        retryable = (
            attempt < attempts
            and args.prompt
            and all(name in DIALOG_CHECKS for name in last_failed)
            and not has_errors
        )
        if retryable:
            print(f"上游模型波动导致对话超时，准备重试（{attempt}/{attempts}）…\n")
    raise SystemExit(f"客户端自检失败: {', '.join(last_failed)}")


if __name__ == "__main__":
    main()

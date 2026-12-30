#!/usr/bin/env python3
"""前端无头冒烟测试：全 mock 后端，不依赖真实 deveco 服务。

运行：python3 tests/smoke.py
前置：pip install playwright && playwright install chromium
"""

import json
import re
import sys
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
FRONTEND = ROOT / "frontend"

PATCH = """@@ -1,3 +1,4 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 const d = 5;
"""
DIFFS = [{"file": "src/main.ts", "additions": 2, "deletions": 1, "patch": PATCH}]
TREE = [{"name": "config.json", "path": "config.json", "absolute": "/tmp/config.json",
         "type": "file", "ignored": False}]
SESSION = {"id": "ses-active", "title": "Demo", "time": {"updated": 9999999999999}}
MEMORY_SUBAGENT_SESSION = {
    "id": "ses-memory", "title": "🧠 记忆整合 — Demo (@dream subagent)",
    "time": {"updated": 99999999999999},
}
STATUS = {
    "platform": "macOS", "version": "0.2.1", "ui_mode": "glass", "port": 4096,
    "backend": {
        "ok": False, "owned": False, "port": 4096,
        "command": "node deveco serve --port 4096", "log_path": "/tmp/backend.log",
        "error": "后端启动超时（45 秒）",
        "hint": "端口 `4096` 可能被其他程序占用，运行 `deveco serve --port 4096` 查看报错。",
    },
    "log_tail": "[warn] no healthy response",
    "crash_tail": "[ts=1] panel test @ src/lib.rs:10:5",
}

INIT_JS = """
window.__invokes = [];
window.__sse = null;
window.__requests = [];
class FakeSSE {
  constructor(url){ this.url = url; window.__sse = this; setTimeout(()=>this.onopen && this.onopen(), 10); }
  close(){}
}
window.EventSource = FakeSSE;
window.__TAURI_INTERNALS__ = {
  invoke: async (cmd, args) => {
    window.__invokes.push({cmd, args});
    if (cmd === "get_status") return %s;
    if (cmd === "get_log_tail") return 'timestamp=... level=ERROR message="Failed to fetch models.dev"';
    if (cmd === "export_diagnostics_bundle") return "/tmp/diagnostics-test.zip";
    return null;
  }
};
window.__DEVECO_SLOW_AFTER_MS = 50;
localStorage.setItem("deveco-glass-v1:state", JSON.stringify({
  directory: "/tmp/demo", activeSession: "ses-active", workspaces: ["/tmp/demo"]
}));
""" % json.dumps(STATUS)


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)
    print(f"  ✓ {msg}")


def install_routes(page):
    def handler(route):
        url = route.request.url
        page.evaluate("(u) => window.__requests.push(u)", url)
        if "/global/health" in url:
            body = {"healthy": True, "version": "0.3.1"}
        elif "/config/providers" in url or "/config" in url:
            body = {"model": "demo/m", "providers": []}
        elif "/session?limit" in url:
            body = [SESSION, MEMORY_SUBAGENT_SESSION]
        elif "/diff" in url:
            body = DIFFS
        elif "/file/content" in url:
            body = {"type": "text", "content": '{"hello": "world"}\n'}
        elif "/file?path" in url:
            from urllib.parse import unquote
            p = unquote(url.split("/file?path=", 1)[1].split("&")[0])
            if p == ".":
                body = [
                    {"name": "config.json", "path": "config.json", "absolute": "/tmp/demo/config.json", "type": "file"},
                    {"name": "src", "path": "src", "absolute": "/tmp/demo/src", "type": "directory"},
                    {"name": "node_modules", "path": "node_modules", "absolute": "/tmp/demo/node_modules", "type": "directory"},
                ]
            elif p == "src":
                body = [{"name": "app", "path": "src/app", "absolute": "/tmp/demo/src/app", "type": "directory"}]
            elif p == "src/app":
                body = [{"name": "service.ts", "path": "src/app/service.ts", "absolute": "/tmp/demo/src/app/service.ts", "type": "file"}]
            else:
                body = [{"name": "dep.js", "path": "node_modules/dep.js", "absolute": "/tmp/demo/node_modules/dep.js", "type": "file"}]
        elif route.request.method == "PATCH" and "/session/" in url:
            data = json.loads(route.request.post_data or "{}")
            body = {"id": url.rsplit("/", 1)[-1].split("?")[0], "title": data.get("title", "")}
        elif "/session/" in url and "/prompt_async" in url:
            body = {}
        elif any(k in url for k in ("/agent", "/project", "/permission", "/question", "/session/status", "/message")):
            body = []
        else:
            route.abort()
            return
        route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
    page.route(re.compile(r"http://127\.0\.0\.1:\d+/.*"), handler)


def test_glass(page):
    print("[glass.html]")
    page.add_init_script(INIT_JS)
    install_routes(page)
    page.route(re.compile(r"http://127\.0\.0\.1:\d+/auth$"),
               lambda r: r.fulfill(status=200, content_type="application/json",
                                   body='[{"providerID":"deveco","type":"oauth"}]'))
    page.goto((FRONTEND / "glass.html").as_uri() + "?port=4096")
    page.wait_for_timeout(400)

    check(page.text_content("#app-version") == "v0.2.1", "版本号从 get_status 同步")
    check(page.locator("#session-list .session-item").count() == 1, "会话列表加载")
    check("记忆整合" not in page.inner_text("#session-list"), "隐藏记忆插件自动派生子会话")
    check(page.locator("#btn-account.authed").count() == 1, "顶栏显示 HUAWEI ID 已登录状态")

    # 会话隔离
    page.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"permission.asked", properties:{id:"p-other", sessionID:"ses-other", permission:"Bash"}})})')
    page.wait_for_timeout(80)
    check(page.locator('[data-perm="p-other"]').count() == 0, "跨会话授权卡片不串台")
    page.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"permission.asked", properties:{id:"p-active", sessionID:"ses-active", permission:"Bash"}})})')
    page.locator('[data-perm="p-active"]').wait_for(state="visible", timeout=3000)
    check(page.locator('[data-perm="p-active"]').count() == 1, "当前会话授权卡片显示")
    check(page.locator('[data-perm="p-other"]').count() == 0, "跨会话授权卡片仍然隔离")
    page.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"permission.replied", properties:{requestID:"p-active"}})})')
    page.locator('[data-perm="p-active"]').wait_for(state="detached", timeout=3000)
    check(page.locator('[data-perm="p-active"]').count() == 0, "授权回复后卡片清除")

    # diff 统一 / 并排
    page.click("#btn-diff")
    page.wait_for_timeout(150)
    check(page.locator(".diff-unified .diff-line.add").count() == 2, "统一 diff 行数正确")
    page.click("#btn-diff-mode")
    page.wait_for_timeout(80)
    check(page.locator(".diff-split .diff-cell.del").count() == 1
          and page.locator(".diff-split .diff-cell.add").count() == 2, "并排 diff 行列匹配")
    check("split-mode" in page.get_attribute("#inspector", "class"), "并排模式自动加宽抽屉")

    # 文件预览与插入 @路径
    page.click("#tab-files")
    page.wait_for_timeout(150)
    page.click(".tree-preview")
    page.wait_for_timeout(150)
    check('{"hello": "world"}' in page.inner_text("#file-preview-content"), "文件内容预览")
    page.click("#btn-preview-insert")
    check("@config.json" in page.input_value("#prompt"), "一键插入 @路径")

    # 主题切换同步到官方界面
    page.click("#btn-theme")
    page.wait_for_timeout(100)
    check(any(i["cmd"] == "set_theme_prefs" for i in page.evaluate("window.__invokes")),
          "主题切换同步到桌面壳设置")
    page.click("#btn-theme")

    # 字体偏好同步
    page.evaluate("window.__devecoSettingsToggle()")
    page.wait_for_timeout(100)
    page.click('[data-tab="general"]')
    page.wait_for_timeout(100)
    ui = page.locator('[data-font="uiFont"]')
    ui.fill("JetBrains Mono")
    ui.dispatch_event("change")
    page.wait_for_timeout(100)
    calls = page.evaluate("window.__invokes.filter(x => x.cmd === 'set_font_prefs')")
    check(bool(calls) and calls[-1]["args"]["uiFont"] == "JetBrains Mono", "字体偏好调用 set_font_prefs")
    page.click("#btn-version-info")
    check("DevEco Code v0.2.1" in page.inner_text("#sv2-toast"), "版本信息按钮展示真实版本")

    # 自定义快捷键同步到 Rust
    page.click('[data-tab="shortcuts"]')
    page.wait_for_timeout(100)
    page.click('[data-kbd="newSession"]')
    page.keyboard.press("Control+Shift+K")
    page.wait_for_timeout(120)
    kb_calls = page.evaluate("window.__invokes.filter(x => x.cmd === 'set_keybindings')")
    check(bool(kb_calls) and kb_calls[-1]["args"]["keymap"].get("newSession") == "Mod+Shift+K",
          "自定义快捷键调用 set_keybindings")

    # 附件选择与发送 payload
    page.evaluate("window.__devecoSettingsToggle()")
    page.wait_for_timeout(100)
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as tf:
        tf.write("hello attachment")
        attach_path = tf.name
    page.set_input_files("#file-input", attach_path)
    page.wait_for_timeout(150)
    check(page.locator(".attachment-chip").count() == 1, "附件 chip 显示")
    page.fill("#prompt", "请分析附件")
    page.evaluate("window.__requests = []")
    page.click("#btn-send")
    page.wait_for_timeout(200)
    payloads = [r for r in page.evaluate("window.__requests") if "/prompt_async" in r]
    check(len(payloads) == 1, "发送 prompt_async 请求")
    check(page.locator(".attachment-chip").count() == 0, "发送成功后清空附件")
    Path(attach_path).unlink(missing_ok=True)

    # 端口自动顺延
    page.evaluate("window.__requests = []")
    page.evaluate("window.__devecoBackendPortUpdated(4097)")
    page.wait_for_timeout(250)
    requests = page.evaluate("window.__requests")
    check(any("127.0.0.1:4097" in u for u in requests), "端口顺延后 API/SSE 跟随新端口")


def test_diagnostics(page):
    print("[diagnostics.html]")
    page2 = page.context.new_page()
    page2.add_init_script(INIT_JS)
    page2.add_init_script('localStorage.setItem("deveco-glass-v1:errors", JSON.stringify([{t:Date.now(),kind:"error",message:"模拟前端异常"}]))')
    page2.goto((FRONTEND / "diagnostics.html").as_uri() + "?port=4096")
    page2.wait_for_timeout(250)
    check("后端启动超时" in page2.inner_text("#err-text"), "诊断页展示启动错误")
    check("deveco serve --port 4096" in page2.inner_text("#hint-text"), "诊断页展示针对性提示")
    check("panel test" in page2.inner_text("#crash-tail"), "诊断页展示原生崩溃日志")
    check("模拟前端异常" in page2.inner_text("#frontend-errors"), "诊断页展示前端错误")
    page2.click("#btn-clear-errors")
    check("无前端错误记录" in page2.inner_text("#frontend-errors"), "清除前端错误生效")
    page2.close()


def test_pagination(page):
    print("[pagination & url action]")
    p3 = page.context.new_page()
    p3.add_init_script(INIT_JS)
    def handler(route):
        url = route.request.url
        if "/session?limit" in url:
            n = int(re.search(r"limit=(\d+)", url).group(1))
            body = [{"id": f"ses-{i}", "title": f"Session {i}", "time": {"updated": 9999999999999 - i}}
                    for i in range(min(n, 120))]
        elif "/global/health" in url:
            body = {"healthy": True, "version": "0.3.1"}
        elif "/config/providers" in url or "/config" in url:
            body = {"model": "demo/m", "providers": []}
        elif "/file?path" in url:
            body = TREE
        else:
            body = []
        route.fulfill(status=200, content_type="application/json", body=json.dumps(body))

    p3.route(re.compile(r"http://127\.0\.0\.1:\d+/.*"), handler)
    p3.goto((FRONTEND / "glass.html").as_uri() + "?port=4096&action=files")
    p3.wait_for_timeout(350)
    check(p3.locator("#session-list .session-item").count() == 100, "首屏加载 100 条会话")
    check(p3.locator("#btn-load-more").count() == 1, "存在更多会话时显示加载更多")
    check(not p3.locator("#inspector").is_hidden(), "URL action=files 自动打开文件抽屉")
    p3.click("#btn-load-more")
    p3.wait_for_timeout(250)
    check(p3.locator("#session-list .session-item").count() == 120, "点击加载更多获取全部 120 条")
    check(p3.locator("#btn-load-more").count() == 0, "加载完毕后隐藏加载更多按钮")
    p3.close()


def test_memory_pagination(page):
    print("[memory pagination]")
    p = page.context.new_page()
    p.add_init_script(INIT_JS)

    def handler(route):
        url = route.request.url
        if "/session?limit" in url:
            n = int(re.search(r"limit=(\d+)", url).group(1))
            body = [{"id": f"ses-mem-{i}", "title": f"🧠 记忆整合 {i} (@dream subagent)",
                     "time": {"updated": 9999999999999 - i}} for i in range(min(n, 150))]
            if n >= 200:
                body.append({"id": "ses-real", "title": "真实会话", "time": {"updated": 9999999999998}})
        elif "/global/health" in url:
            body = {"healthy": True, "version": "0.3.1"}
        elif "/config/providers" in url or "/config" in url:
            body = {"model": "demo/m", "providers": []}
        else:
            body = []
        route.fulfill(status=200, content_type="application/json", body=json.dumps(body))

    p.route(re.compile(r"http://127\.0\.0\.1:\d+/.*"), handler)
    p.goto((FRONTEND / "glass.html").as_uri() + "?port=4096")
    p.wait_for_timeout(350)
    check(p.locator("#btn-load-more").count() == 1, "记忆子会话占满首屏仍显示加载更多")
    check("记忆整合" not in p.inner_text("#crumb-title"), "自动恢复会话跳过隐藏的记忆子会话")
    p.click("#btn-load-more")
    p.wait_for_timeout(250)
    check("真实会话" in p.inner_text("#session-list"), "加载更多后可见真实会话")
    p.close()


def test_regressions(page):
    print("[regressions]")
    # 1. 未选工作目录时发送不丢失输入
    p = page.context.new_page()
    init_no_dir = INIT_JS.replace(
        'directory: "/tmp/demo", activeSession: "ses-active", workspaces: ["/tmp/demo"]',
        'directory: "", activeSession: "", workspaces: []'
    )
    p.add_init_script(init_no_dir)
    install_routes(p)
    p.goto((FRONTEND / "glass.html").as_uri() + "?port=4096")
    p.wait_for_timeout(300)
    p.fill("#prompt", "不要丢失的内容")
    p.click("#btn-send")
    p.wait_for_timeout(100)
    check(p.input_value("#prompt") == "不要丢失的内容", "未选工作目录时发送不丢输入")

    # 2. 一次选择超过 5 个附件仍遵守上限
    paths = []
    for i in range(7):
        tf = tempfile.NamedTemporaryFile("w", suffix=f"-{i}.txt", delete=False)
        tf.write("x")
        tf.close()
        paths.append(tf.name)
    p.set_input_files("#file-input", paths)
    p.wait_for_timeout(250)
    check(p.locator(".attachment-chip").count() == 5, "并发读取附件时不超过 5 个上限")
    for path in paths:
        Path(path).unlink(missing_ok=True)

    # 3. SSE session.diff 同步更新角标
    p.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"session.diff", properties:{diff:%s}})})'
               % json.dumps(DIFFS))
    p.wait_for_timeout(100)
    check(not p.locator("#diff-count").is_hidden() and p.inner_text("#diff-count") == "1",
          "SSE session.diff 同步更新变更角标")
    p.close()

    # 4. 设置面板读取真实 ui_mode 与后端 log_path
    status_official = json.loads(json.dumps(STATUS))
    status_official["ui_mode"] = "official"
    status_official["backend"]["log_path"] = r"C:\Users\godlims\AppData\Roaming\DevEco Code\backend.log"
    init_official = INIT_JS.replace(json.dumps(STATUS), json.dumps(status_official))
    p2 = page.context.new_page()
    p2.add_init_script(init_official)
    install_routes(p2)
    p2.goto((FRONTEND / "glass.html").as_uri() + "?port=4096&openSettings=1")
    p2.wait_for_timeout(300)
    check("active" in (p2.get_attribute('[data-ui-seg] [data-value="official"]', "class") or ""),
          "设置面板从 get_status 读取真实界面模式")
    p2.click('[data-tab="servers"]')
    p2.wait_for_timeout(150)
    check(r"AppData\Roaming\DevEco Code\backend.log" in p2.inner_text("#settings-content"),
          "服务器页显示后端真实日志路径")
    p2.close()


def test_huawei_auth(page):
    print("[HUAWEI ID auth]")
    p = page.context.new_page()
    p.add_init_script(INIT_JS)
    install_routes(p)
    state = {"authed": True}
    calls = []
    p.on("request", lambda r: calls.append((r.method, r.url, r.post_data))
         if ("/auth" in r.url or "/oauth/" in r.url) else None)

    def auth_handler(route):
        url = route.request.url
        if "/provider/deveco/oauth/authorize" in url:
            body = {"url": "", "method": "auto", "instructions": "Opening browser for login..."}
        elif "/provider/deveco/oauth/cancel" in url:
            body = True
        elif url.endswith("/auth/deveco"):
            state["authed"] = False
            body = True
        elif url.endswith("/auth"):
            body = [{"providerID": "deveco", "type": "oauth"}] if state["authed"] else []
        else:
            route.abort()
            return
        route.fulfill(status=200, content_type="application/json", body=json.dumps(body))

    p.route(re.compile(r"http://127\.0\.0\.1:\d+/(auth|provider/deveco/oauth)"), auth_handler)
    p.on("dialog", lambda d: d.accept())
    p.goto((FRONTEND / "glass.html").as_uri() + "?port=4096&openSettings=1")
    p.wait_for_timeout(300)
    p.click('[data-tab="providers"]')
    p.wait_for_timeout(200)
    check("已登录" in p.inner_text("#settings-content"), "显示华为账号已登录状态")
    check(p.locator('[data-huawei="logout"]').count() == 1, "显示退出华为账号按钮")
    p.click('[data-huawei="logout"]')
    p.wait_for_timeout(200)
    check(any(m == "DELETE" and "/auth/deveco" in u for m, u, _ in calls),
          "退出华为账号调用 DELETE /auth/deveco")
    check(p.locator('[data-huawei="login"]').count() == 1, "退出后显示登录按钮")
    p.click('[data-huawei="login"]')
    p.wait_for_timeout(250)
    check(any(m == "POST" and "/provider/deveco/oauth/authorize" in u and '"method":0' in (d or "")
              for m, u, d in calls), "华为账号登录调用 OAuth authorize 接口")
    check(p.locator('[data-huawei="cancel"]').count() == 1, "授权等待中显示取消按钮")
    p.click('[data-huawei="cancel"]')
    p.wait_for_timeout(150)
    check(any(m == "POST" and "/provider/deveco/oauth/cancel" in u for m, u, _ in calls),
          "取消授权调用 oauth/cancel 接口")
    p.close()


def test_slow_hint_and_log_tail(context):
    print("[slow hint & server log tail]")
    p = context.new_page()
    p.add_init_script(INIT_JS)
    install_routes(p)
    p.goto((FRONTEND / "glass.html").as_uri() + "?port=4096")
    p.wait_for_timeout(300)

    p.fill("#prompt", "请只回复两个字：通过")
    p.click("#btn-send")
    p.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"session.status", properties:{sessionID:"ses-active", status:{type:"busy"}}})})')
    p.wait_for_timeout(650)
    check(p.locator("#slow-hint").is_visible(), "慢响应时显示等待上游提示")
    check("已等待" in p.inner_text("#slow-hint-text"), "提示包含已等待秒数")
    check(p.locator("#btn-slow-logs").is_visible(), "提示提供查看日志入口")

    p.click("#btn-slow-logs")
    p.wait_for_timeout(250)
    check(p.inner_text("#settings-tab-title") == "服务器", "点击日志入口跳转服务器设置页")
    check("Failed to fetch models.dev" in p.inner_text("#sv2-log-tail"), "服务器页展示后端日志尾部")
    before = p.evaluate('window.__invokes.filter(x => x.cmd === "get_log_tail").length')
    p.click('[data-act="refresh-logs"]')
    p.wait_for_timeout(200)
    after = p.evaluate('window.__invokes.filter(x => x.cmd === "get_log_tail").length')
    check(after > before, "刷新日志按钮重新调用 get_log_tail")

    p.evaluate('window.__devecoCloseSettings && window.__devecoCloseSettings()')
    p.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"session.status", properties:{sessionID:"ses-active", status:{type:"idle"}}})})')
    p.wait_for_timeout(150)
    check(not p.locator("#slow-hint").is_visible(), "会话恢复 idle 后隐藏慢响应提示")
    p.close()


def test_session_management(context):
    print("[session management]")
    p = context.new_page()
    p.add_init_script(INIT_JS)
    install_routes(p)
    other = {"id": "ses-other-dir", "title": "另一个目录会话", "directory": "/tmp/other",
             "time": {"updated": 9999999999998}}
    sessions = [{**SESSION, "directory": "/tmp/demo"}, other, MEMORY_SUBAGENT_SESSION]
    p.route(re.compile(r"http://127\.0\.0\.1:\d+/session\?limit"),
            lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps(sessions)))
    patches = []
    p.on("request", lambda r: patches.append(json.loads(r.post_data or "{}"))
         if r.method == "PATCH" and "/session/" in r.url else None)
    p.on("dialog", lambda d: d.accept("重命名后的会话"))
    p.goto((FRONTEND / "glass.html").as_uri() + "?port=4096")
    p.wait_for_timeout(300)

    check("#session-dir-filter" in p.inner_text("#dir-filter-wrap") or p.locator("#session-dir-filter").count() == 1,
          "工作目录筛选器已渲染")
    p.click('[data-sact="pin"][data-sid="ses-other-dir"]')
    p.wait_for_timeout(100)
    check("置顶" in p.inner_text(".group-label"), "置顶会话独立分组")
    check(p.locator("#session-list .session-item").first.get_attribute("data-sid") == "ses-other-dir",
          "置顶会话排在最前")

    p.click('[data-sact="rename"][data-sid="ses-active"]')
    p.wait_for_timeout(200)
    check(any(d.get("title") == "重命名后的会话" for d in patches), "重命名调用 PATCH /session/{id}")
    check("重命名后的会话" in p.inner_text('[data-sid="ses-active"] .s-title'), "列表标题即时更新")

    def export_messages(route):
        if "/session/ses-active/message" in route.request.url:
            # 后端返回完整历史（含本地缓存已被裁剪的早期消息）
            body = [
                {"info": {"id": "msg-old", "sessionID": "ses-active", "role": "user", "time": {"created": 0}},
                 "parts": [{"id": "p-old", "type": "text", "text": "早期历史正文"}]},
                {"info": {"id": "msg-md", "sessionID": "ses-active", "role": "assistant", "time": {"created": 2}},
                 "parts": [{"id": "p-db", "type": "text", "text": "后端正文"}]},
            ]
        else:
            body = [
                {"info": {"id": "msg-other", "sessionID": "ses-other-dir", "role": "user", "time": {"created": 1}},
                 "parts": [{"id": "p-other", "type": "text", "text": "其他会话正文"}]},
            ]
        route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
    p.route(re.compile(r"http://127\.0\.0\.1:\d+/session/[^/]+/message\?directory="), export_messages)

    p.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"message.updated", properties:{info:{id:"msg-md", sessionID:"ses-active", role:"user", time:{created:1}}}})})')
    p.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"message.part.updated", properties:{part:{id:"p-md", messageID:"msg-md", type:"text", text:"导出正文测试"}}})})')
    p.wait_for_timeout(100)
    with p.expect_download() as dl_info:
        p.click('[data-sact="export"][data-sid="ses-active"]')
    dl = dl_info.value
    content = open(dl.path(), encoding="utf-8").read()
    check("# 重命名后的会话" in content and "导出正文测试" in content, "导出 Markdown 包含标题与正文")
    check("早期历史正文" in content, "导出 Markdown 包含后端完整历史（不受本地缓存裁剪影响）")

    with p.expect_download() as dl_info2:
        p.click('[data-sact="export"][data-sid="ses-other-dir"]')
    content2 = open(dl_info2.value.path(), encoding="utf-8").read()
    check("其他会话正文" in content2, "非当前会话导出 Markdown 正确拆包后端 {info, parts}")

    p.select_option("#session-dir-filter", "/tmp/other")
    p.wait_for_timeout(100)
    check(p.locator("#session-list .session-item").count() == 1, "按目录筛选只显示匹配会话")

    p.select_option("#session-dir-filter", "")
    p.click("#btn-settings")
    p.wait_for_timeout(150)
    p.click('[data-pref="hideMemorySessions"]')
    p.evaluate("window.__devecoCloseSettings && window.__devecoCloseSettings()")
    p.wait_for_timeout(150)
    check("记忆整合" in p.inner_text("#session-list"), "关闭隐藏记忆子会话开关后显示子会话")
    p.close()


def test_file_tree_search(context):
    print("[file tree search & ignore]")
    p = context.new_page()
    p.add_init_script(INIT_JS)
    install_routes(p)
    p.goto((FRONTEND / "glass.html").as_uri() + "?port=4096")
    p.wait_for_timeout(250)
    p.click("#btn-files")
    p.wait_for_timeout(200)
    check(p.locator("#file-tree-tools").is_visible(), "文件抽屉显示搜索与忽略工具条")
    p.fill("#file-tree-ignore", "node_modules")
    p.dispatch_event("#file-tree-ignore", "change")
    p.wait_for_timeout(100)
    check("node_modules" not in p.inner_text("#file-tree-body"), "忽略规则隐藏匹配目录")
    p.fill("#file-tree-search", "sas")
    p.wait_for_timeout(450)
    check("src/app/service.ts" in p.inner_text("#file-tree-body"), "模糊搜索命中深层文件")
    p.click('[data-path="src/app/service.ts"]')
    p.wait_for_timeout(100)
    check("@src/app/service.ts" in p.input_value("#prompt"), "搜索结果点击插入 @路径")
    p.close()


def test_edge_cases(context):
    print("[edge cases]")
    p = context.new_page()
    p.add_init_script(INIT_JS)
    install_routes(p)
    p.goto((FRONTEND / "glass.html").as_uri() + "?port=4096")
    p.wait_for_timeout(300)

    # SSE 乱序：part 先于 message.updated 到达，仍应保留并渲染
    p.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"message.part.updated", properties:{part:{id:"p-late", messageID:"msg-late", type:"text", text:"先到的分片"}}})})')
    p.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"message.updated", properties:{info:{id:"msg-late", sessionID:"ses-active", role:"assistant", time:{created:2000}}}})})')
    p.wait_for_timeout(120)
    check("先到的分片" in p.inner_text("#thread"), "SSE 乱序到达的 part 不丢失")

    # 审批并发：不同会话的授权卡片按当前会话隔离
    p.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"permission.asked", properties:{id:"perm-a", sessionID:"ses-active", permission:"Bash"}})})')
    p.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"permission.asked", properties:{id:"perm-b", sessionID:"ses-other", permission:"Edit"}})})')
    p.wait_for_timeout(120)
    check(p.locator('[data-perm="perm-a"]').count() == 1 and p.locator('[data-perm="perm-b"]').count() == 0,
          "并发授权卡片仅显示当前会话")

    # XSS 转义：标题与消息内容中的 HTML 不执行
    payload = '<img src=x onerror="window.__xss=1">'
    p.evaluate('(t) => window.__sse.onmessage({data: JSON.stringify({type:"session.updated", properties:{info:{id:"ses-active", title:t, time:{updated:9999999999999}}}})})', payload)
    p.evaluate('(t) => { window.__sse.onmessage({data: JSON.stringify({type:"message.part.updated", properties:{part:{id:"p-xss", messageID:"msg-xss", type:"text", text:t}}})}); window.__sse.onmessage({data: JSON.stringify({type:"message.updated", properties:{info:{id:"msg-xss", sessionID:"ses-active", role:"assistant", time:{created:3000}}}})}); }', payload)
    p.wait_for_timeout(150)
    check(p.evaluate("!window.__xss"), "恶意 HTML 未在页面执行")
    check(payload in p.inner_text("#session-list"), "会话标题按纯文本转义显示")
    p.close()


def test_diagnostics_bundle(context):
    print("[one-click diagnostics bundle]")
    p = context.new_page()
    p_errors = []
    p.on("pageerror", lambda e: p_errors.append(str(e)))
    p.add_init_script(INIT_JS)
    p.add_init_script('localStorage.setItem("deveco-glass-v1:errors", JSON.stringify([{t:Date.now(),kind:"error",message:"模拟前端异常 sk-abcdefghij123456"}]))')
    p.goto((FRONTEND / "diagnostics.html").as_uri() + "?port=4096")
    p.wait_for_timeout(200)
    p.click("#btn-export-bundle")
    p.wait_for_timeout(150)
    calls = p.evaluate('window.__invokes.filter(x => x.cmd === "export_diagnostics_bundle")')
    check(len(calls) == 1, "诊断页一键导出调用 export_diagnostics_bundle")
    check("模拟前端异常" in calls[0]["args"]["frontendErrors"][0], "诊断包携带前端错误记录")
    check("diagnostics-test.zip" in p.inner_text("#export-path"), "诊断页展示导出路径")

    install_routes(p)
    p.goto((FRONTEND / "glass.html").as_uri() + "?port=4096")
    p.wait_for_timeout(250)
    p.evaluate('window.__devecoOpenSettings && window.__devecoOpenSettings("servers")')
    p.wait_for_timeout(150)
    p.click('[data-act="export-bundle"]')
    p.wait_for_timeout(150)
    calls = p.evaluate('window.__invokes.filter(x => x.cmd === "export_diagnostics_bundle")')
    check(len(calls) == 1, f"设置面板服务器页也可一键导出诊断包（实际: {len(calls)}, invokes: {[c['cmd'] for c in p.evaluate('window.__invokes')]}）")
    check("模拟前端异常" in calls[0]["args"]["frontendErrors"][0], "设置面板诊断包同样携带前端错误记录")
    check(not p_errors, f"诊断包流程无 JS 运行时异常（实际: {p_errors}）")
    p.close()


def test_raf_throttled_render(context):
    print("[rAF 节流下的审批渲染]")
    page = context.new_page()
    page.add_init_script(INIT_JS)
    # 模拟后台/最小化窗口或无头浏览器对 requestAnimationFrame 的节流
    page.add_init_script(
        "window.requestAnimationFrame = function(cb){ return setTimeout(function(){ cb(performance.now()); }, 2000); };"
    )
    install_routes(page)
    page.goto((FRONTEND / "glass.html").as_uri() + "?port=4096")
    page.wait_for_timeout(300)
    page.evaluate('window.__sse.onmessage({data: JSON.stringify({type:"permission.asked", properties:{id:"p-active", sessionID:"ses-active", permission:"Bash"}})})')
    page.locator('[data-perm="p-active"]').wait_for(state="visible", timeout=1500)
    check(True, "rAF 被节流时授权卡片仍通过定时器兜底显示")
    page.close()


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        try:
            test_glass(page)
            test_diagnostics(page)
            test_pagination(page)
            test_memory_pagination(page)
            test_regressions(page)
            test_huawei_auth(page)
            test_slow_hint_and_log_tail(context)
            test_session_management(context)
            test_file_tree_search(context)
            test_edge_cases(context)
            test_diagnostics_bundle(context)
            test_raf_throttled_render(context)
            check(not errors, f"无 JS 运行时异常（实际: {errors}）")
        finally:
            browser.close()
    print("\n全部前端冒烟测试通过")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"\n测试失败: {exc}", file=sys.stderr)
        sys.exit(1)

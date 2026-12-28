#!/usr/bin/env python3
"""长会话渲染压测：1000 条消息 + 200 次高频 SSE 增量。

运行：python3 tests/stress_long_session.py
前置：pip install playwright && playwright install chromium
"""

import json
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import smoke  # noqa: E402

from playwright.sync_api import sync_playwright  # noqa: E402

MESSAGES = []
for i in range(1000):
    mid = f"msg-{i:04d}"
    role = "user" if i % 2 == 0 else "assistant"
    MESSAGES.append({
        "info": {"id": mid, "sessionID": "ses-active", "role": role,
                 "time": {"created": 1000 + i}},
        "parts": [{"id": f"part-{i:04d}", "messageID": mid, "type": "text",
                   "text": f"第 {i} 条{'提问' if role == 'user' else '回复'}内容"}],
    })


def main() -> None:
    with sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.add_init_script(smoke.INIT_JS)
        smoke.install_routes(page)
        page.route(re.compile(r"http://127\.0\.0\.1:\d+/session/ses-active/message"),
                   lambda r: r.fulfill(status=200, content_type="application/json",
                                       body=json.dumps(MESSAGES)))
        started = time.time()
        page.goto((smoke.FRONTEND / "glass.html").as_uri() + "?port=4096")
        page.wait_for_function("document.querySelectorAll('#thread .msg').length > 0")
        first_render = time.time() - started
        count = page.locator("#thread .msg").count()
        note = page.inner_text(".thread-window-note") if page.locator(".thread-window-note").count() else ""
        print(f"首屏渲染: {first_render:.2f}s, DOM 消息节点: {count}, 提示: {note}")
        assert count <= 200, f"窗口化未生效，DOM 节点 {count}"
        assert "共 1000 条" in note, "缺少长会话窗口提示"

        # 高频 SSE 流式增量（同一 part 连续 200 次更新）
        t0 = time.time()
        for i in range(200):
            page.evaluate(
                """(n) => window.__sse.onmessage({data: JSON.stringify({
                  type: "message.part.updated",
                  properties: {part: {id: "part-live", messageID: "msg-0999",
                                      type: "text", text: "流式输出 " + n}}
                })})""",
                i,
            )
        page.wait_for_timeout(300)
        stream_cost = time.time() - t0
        final_count = page.locator("#thread .msg").count()
        print(f"200 次 SSE 增量: {stream_cost:.2f}s, DOM 消息节点: {final_count}, JS 异常: {errors}")
        assert final_count <= 200, f"流式更新后 DOM 节点失控: {final_count}"
        assert not errors, f"压测出现 JS 异常: {errors}"
        assert stream_cost < 15, f"高频增量过慢: {stream_cost:.2f}s"
        browser.close()
    print("长会话性能压测通过")


if __name__ == "__main__":
    main()

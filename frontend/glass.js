/* DevEco Code · Liquid Glass UI — 直连官方 HTTP/SSE API，无协议翻译 */
(() => {
  "use strict";

  const IS_MAC = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
  const qs = new URLSearchParams(location.search);
  let PORT = Number(qs.get("port") || window.__DEVECO_PORT__ || 4096);
  let BASE = `http://127.0.0.1:${PORT}`;
  const LS = "deveco-glass-v1";
  function recordError(kind, message, source) {
    try {
      const key = LS + ":errors";
      let list = JSON.parse(localStorage.getItem(key) || "[]");
      if (!Array.isArray(list)) list = [];
      list.push({
        t: Date.now(),
        kind,
        message: String(message || "").slice(0, 1000),
        source: String(source || "").slice(0, 300),
      });
      if (list.length > 20) list = list.slice(-20);
      localStorage.setItem(key, JSON.stringify(list));
    } catch (_) {}
  }
  window.addEventListener("error", (e) =>
    recordError("error", e.message, (e.filename || "") + ":" + (e.lineno || 0)));
  window.addEventListener("unhandledrejection", (e) =>
    recordError("unhandledrejection", e.reason?.message || String(e.reason), location.pathname));

  const PREFS_KEY = LS + ":prefs";
  const KBD_KEY = LS + ":kbd";
  const KBD_DEFAULTS = {
    newSession: "Mod+N",
    settings: "Mod+,",
    search: "Mod+F",
    files: "Mod+E",
    diff: "Mod+D",
  };
  function readKeymap() {
    try { return { ...KBD_DEFAULTS, ...JSON.parse(localStorage.getItem(KBD_KEY) || "{}") }; }
    catch (_) { return { ...KBD_DEFAULTS }; }
  }
  function matchKbd(e, spec) {
    if (!spec) return false;
    const parts = spec.split("+");
    const key = parts.pop().toLowerCase();
    const mod = parts.includes("Mod"), shift = parts.includes("Shift"), alt = parts.includes("Alt");
    if (e.key.toLowerCase() !== key) return false;
    return mod === (e.metaKey || e.ctrlKey) && shift === e.shiftKey && alt === e.altKey;
  }
  const initialDir = qs.get("directory") || "";

  // 与 settings-panel.js 共享的偏好（localStorage 同一份 key）
  const PREF_DEFAULTS = {
    showReasoningSummaries: true,
    showFileTree: true,
    showSearch: true,
    showStatus: true,
    showCustomAgents: true,
    showSessionProgressBar: true,
    hideMemorySessions: true,
    shellToolPartsExpanded: false,
    editToolPartsExpanded: false,
    notifyAgent: true,
    notifyPermissions: true,
    notifyErrors: true,
    uiFont: "",
    monoFont: "",
  };
  function readPrefs() {
    try {
      return { ...PREF_DEFAULTS, ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") };
    } catch (_) {
      return { ...PREF_DEFAULTS };
    }
  }
  let prefs = readPrefs();

  const $ = (id) => document.getElementById(id);
  const el = {
    app: $("app"), sidebar: $("sidebar"), rail: $("rail"),
    workspace: $("workspace-select"), search: $("session-search"), searchWrap: $("search-wrap"), sessionList: $("session-list"),
    crumbDir: $("crumb-dir"), crumbTitle: $("crumb-title"), statusPill: $("status-pill"),
    btnAccount: $("btn-account"), accountDot: $("account-dot"), accountLabel: $("account-label"),
    threadScroll: $("thread-scroll"), thread: $("thread"),
    slowHint: $("slow-hint"), slowHintText: $("slow-hint-text"), btnSlowLogs: $("btn-slow-logs"),
    prompt: $("prompt"), send: $("btn-send"), sendIcon: $("send-icon"),
    agent: $("agent-select"), model: $("model-select"),
    health: $("health"), inspector: $("inspector"), inspectorBody: $("inspector-body"),
    diffBtn: $("btn-diff"), diffCount: $("diff-count"),
    filesBtn: $("btn-files"),
    modalMask: $("modal-mask"), dirInput: $("dir-input"),
  };

  const state = {
    directory: "",
    sessions: [],
    sessionLimit: 100,
    hasMoreSessions: false,
    activeSession: "",
    messages: new Map(),   // messageID -> info
    parts: new Map(),      // messageID -> Map(partID -> part)
    status: new Map(),     // sessionID -> status.type
    permissions: [],
    questions: [],
    attachments: [],
    diffs: [],
    inspectorView: "diff",
    diffMode: localStorage.getItem(LS + ":diffMode") === "split" ? "split" : "unified",
    fileTree: [],
    fileSearch: "",
    dirCache: new Map(),
    expandedDirs: new Set(),
    agents: [],
    agentsRaw: [],
    providers: [],
    models: [],
    configModel: "",
    workspaces: [],
    sse: null,
    renderQueued: false,
    autoScroll: true,
    slowBySession: new Map(),  // sessionID -> 发送时刻，用于慢响应提示
    messagesLoadSeq: 0,
    diffLoadSeq: 0,
    theme: localStorage.getItem(LS + ":theme") || "dark",
  };

  function persist(obj) {
    try { localStorage.setItem(LS + ":state", JSON.stringify({ ...obj, workspaces: state.workspaces })); } catch (_) {}
  }
  function restore() {
    try { return JSON.parse(localStorage.getItem(LS + ":state") || "{}"); } catch (_) { return {}; }
  }

  // ---------- API ----------
  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (state.directory) headers["x-deveco-directory"] = state.directory;
    if (options.body && !headers["content-type"]) headers["content-type"] = "application/json";
    let url = BASE + path;
    if (state.directory && !path.includes("directory=")) {
      url += (path.includes("?") ? "&" : "?") + "directory=" + encodeURIComponent(state.directory);
    }
    const res = await fetch(url, { ...options, headers });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`${res.status} ${txt.slice(0, 180)}`);
    }
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("application/json")) return null;
    return res.json();
  }
  const get = (p) => api(p);
  const post = (p, body = {}) => api(p, { method: "POST", body: JSON.stringify(body) });
  const patch = (p, body = {}) => api(p, { method: "PATCH", body: JSON.stringify(body) });

  function setHealth(ok, label) {
    el.health.classList.toggle("ok", !!ok);
    el.health.classList.toggle("err", ok === false);
    el.health.querySelector("span:last-child").textContent = label;
  }

  // ---------- 工具 ----------
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const short = (s, n = 42) => { s = String(s || ""); return s.length > n ? s.slice(0, n) + "…" : s; };
  const relTime = (ts) => {
    if (!ts) return "";
    const d = Date.now() - ts;
    if (d < 60000) return "刚刚";
    if (d < 3600000) return Math.floor(d / 60000) + "分前";
    if (d < 86400000) return Math.floor(d / 3600000) + "时前";
    return Math.floor(d / 86400000) + "天前";
  };
  const groupOf = (ts) => {
    if (!ts) return "更早";
    const today = new Date(); today.setHours(0, 0, 0, 0);
    if (ts >= today.getTime()) return "今天";
    if (ts >= today.getTime() - 86400000) return "昨天";
    return "更早";
  };
  const titleOf = (s) => s.title || s.summary?.title || short(s.slug || s.id, 34) || "新会话";
  const baseName = (p) => String(p || "").split("/").filter(Boolean).pop() || p;

  // 优先用本地打包的 markdown-it（支持表格 / 嵌套列表 / 任务列表等）；
  // 未加载时退回下面的轻量实现，保证纯静态打开也能用。
  const mdRenderer = window.markdownit ? (() => {
    const md = window.markdownit({
      html: false, linkify: true, breaks: true,
      highlight: (str, lang) => {
        const safeLang = String(lang || "").trim().split(/\s+/)[0];
        if (safeLang && window.hljs && window.hljs.getLanguage(safeLang)) {
          try {
            const code = window.hljs.highlight(str, { language: safeLang, ignoreIllegals: true }).value;
            return `<pre class="hljs"><code class="language-${esc(safeLang)}">${code}</code></pre>`;
          } catch (_) {}
        }
        return `<pre class="hljs"><code>${esc(str)}</code></pre>`;
      },
    });
    const defaultLinkOpen = md.renderer.rules.link_open ||
      ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
    md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
      tokens[idx].attrSet("target", "_blank");
      tokens[idx].attrSet("rel", "noreferrer");
      return defaultLinkOpen(tokens, idx, options, env, self);
    };
    return md;
  })() : null;

  function markdown(src) {
    if (mdRenderer) {
      return mdRenderer.render(String(src || "")).replace(
        /<li>\[([ xX])\]\s/g,
        (_, mark) => `<li class="task-list-item"><input type="checkbox" disabled${mark.trim() ? " checked" : ""}> `
      );
    }
    const codeBlocks = [];
    let text = esc(src || "").replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const i = codeBlocks.length;
      codeBlocks.push(`<pre><code class="lang-${esc(lang.trim())}">${code.replace(/\n$/, "")}</code></pre>`);
      return `\u0000CODE${i}\u0000`;
    });
    text = text
      .replace(/^### (.+)$/gm, "<h3>$1</h3>")
      .replace(/^## (.+)$/gm, "<h2>$1</h2>")
      .replace(/^# (.+)$/gm, "<h1>$1</h1>")
      .replace(/^---$/gm, "<hr>")
      .replace(/^&gt; (.+)$/gm, "<blockquote>$1</blockquote>")
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
    // 列表
    text = text.replace(/(^[*\-+] .+(?:\n(?![*\-+> #]|$).*)*)+/gm, (block) => {
      const items = block.split("\n").filter(Boolean).map((l) => `<li>${l.replace(/^[*\-+] /, "")}</li>`).join("");
      return `<ul>${items}</ul>`;
    });
    // 段落
    text = text.split(/\n{2,}/).map((chunk) => {
      if (/^\s*<(h[1-3]|ul|ol|pre|hr|blockquote)/.test(chunk)) return chunk;
      return `<p>${chunk.replace(/\n/g, "<br>")}</p>`;
    }).join("");
    return text.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeBlocks[Number(i)] || "");
  }

  // ---------- 渲染 ----------
  const SLOW_AFTER_MS = Number(window.__DEVECO_SLOW_AFTER_MS) > 0 ? Number(window.__DEVECO_SLOW_AFTER_MS) : 8000;
  function updateSlowHint() {
    if (!el.slowHint) return;
    const sid = state.activeSession;
    const status = sid ? state.status.get(sid)?.type : "";
    const busy = status === "busy" || status === "retry";
    const started = sid ? state.slowBySession.get(sid) : 0;
    const elapsed = started ? Date.now() - started : 0;
    let hasProgress = false;
    if (sid) {
      for (const info of state.messages.values()) {
        if (info.sessionID !== sid || info.role !== "assistant") continue;
        const parts = state.parts.get(info.id);
        if (parts && parts.size) { hasProgress = true; break; }
      }
    }
    const show = !!sid && busy && !hasProgress && elapsed >= SLOW_AFTER_MS;
    el.slowHint.hidden = !show;
    if (show) {
      el.slowHintText.textContent =
        `模型服务响应较慢 · 已等待 ${Math.floor(elapsed / 1000)} 秒，正在等待上游返回…`;
    }
  }

  function queueRender() {
    if (state.renderQueued) return;
    state.renderQueued = true;
    // 后台/最小化窗口或无头环境下 rAF 可能被节流，用短定时器兜底，保证审批卡片及时呈现
    const flush = () => {
      if (!state.renderQueued) return;
      state.renderQueued = false;
      renderThread();
      updateSlowHint();
    };
    requestAnimationFrame(flush);
    setTimeout(flush, 32);
  }

  function renderWorkspaces() {
    const opts = state.workspaces.length
      ? state.workspaces
      : (state.directory ? [state.directory] : []);
    el.workspace.innerHTML = `<option value="">选择工作目录…</option>` +
      opts.map((d) => `<option value="${esc(d)}" title="${esc(d)}" ${d === state.directory ? "selected" : ""}>${esc(baseName(d))}</option>`).join("");
    el.workspace.title = state.directory || "选择工作目录";
    el.crumbDir.textContent = state.directory ? baseName(state.directory) : "未选择工作目录";
  }

  // 后端记忆插件（Auto Dream / Auto Extraction）会自动派生后台子会话，
  // 这类会话不是用户主动发起的对话，不应混在主会话列表里。
  function isMemorySubagentSession(s) {
    if (prefs.hideMemorySessions === false) return false;
    const title = String(titleOf(s) || "");
    return /^🧠\s*记忆(提取|整合|整理|维护)/.test(title) || /\(@[^)]*subagent\)/.test(title);
  }

  const PINNED_KEY = LS + ":pinned";
  function readPinned() {
    try {
      const v = JSON.parse(localStorage.getItem(PINNED_KEY) || "[]");
      return new Set(Array.isArray(v) ? v : []);
    } catch (_) { return new Set(); }
  }
  function savePinned(set) {
    try { localStorage.setItem(PINNED_KEY, JSON.stringify([...set])); } catch (_) {}
  }
  let dirFilter = "";
  function renderDirFilter() {
    const box = $("dir-filter-wrap"), sel = $("session-dir-filter");
    if (!box || !sel) return;
    const dirs = [...new Set(state.sessions.map((s) => s.directory).filter(Boolean))].sort();
    if (dirFilter && !dirs.includes(dirFilter)) dirFilter = "";
    box.hidden = !prefs.showSearch || dirs.length < 2;
    sel.innerHTML = `<option value="">全部目录（${dirs.length}）</option>` +
      dirs.map((d) => `<option value="${esc(d)}" ${d === dirFilter ? "selected" : ""}>${esc(baseName(d))}</option>`).join("");
    sel.value = dirFilter;
  }
  async function handleSessionAction(act, sid) {
    const s = state.sessions.find((x) => x.id === sid);
    if (!s) return;
    if (act === "pin") {
      const pinned = readPinned();
      if (pinned.has(sid)) pinned.delete(sid); else pinned.add(sid);
      savePinned(pinned);
      renderSessions();
    } else if (act === "rename") {
      const next = prompt("重命名会话：", titleOf(s));
      if (!next || !next.trim() || next.trim() === titleOf(s)) return;
      try {
        const updated = await patch(`/session/${encodeURIComponent(sid)}`, { title: next.trim() });
        s.title = updated?.title || next.trim();
        renderSessions();
        if (sid === state.activeSession) el.crumbTitle.textContent = titleOf(s);
      } catch (e) { toast("重命名失败：" + e.message); }
    } else if (act === "export") {
      await exportSessionMd(sid);
    }
  }
  async function exportSessionMd(sid) {
    const s = state.sessions.find((x) => x.id === sid);
    if (!s) return;
    // 优先从后端拉取完整消息与 parts：本地 state.messages 在长会话 SSE 增量下会被
    // trimMessageCaches() 裁剪，直接拿缓存导出会丢早期记录；后端返回的 {info, parts}
    // 也必须拆包，否则非当前会话只会导出空正文。
    let infos = [];
    try {
      const list = await get(`/session/${encodeURIComponent(sid)}/message?directory=${encodeURIComponent(state.directory || "")}`);
      infos = (Array.isArray(list) ? list : [])
        .map((m) => (m && m.info ? { ...m.info, parts: m.parts || m.info.parts || [] } : m))
        .filter((m) => m && m.id);
    } catch (_) {}
    if (!infos.length) {
      infos = [...state.messages.values()].filter((m) => m.sessionID === sid);
    }
    infos.sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0));
    const lines = [`# ${titleOf(s)}`, "", `> 导出时间：${new Date().toLocaleString("zh-CN")}`, ""];
    for (const info of infos) {
      const role = info.role === "user" ? "你" : (info.modelID || "DevEco Code");
      const parts = state.parts.get(info.id);
      const liveText = parts && parts.size
        ? [...parts.values()].filter((p) => p.type === "text").map((p) => p.text || "").join("\n\n")
        : "";
      const savedText = (info.parts || []).filter((p) => p && p.type === "text").map((p) => p.text || "").join("\n\n");
      const text = liveText || savedText;
      if (!text.trim()) continue;
      lines.push(`## ${role}`, "", text.trim(), "");
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${titleOf(s).replace(/[\\/:*?"<>|]/g, "_").slice(0, 60)}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast("已导出会话 Markdown");
  }

  function renderSessions() {
    renderDirFilter();
    const q = el.search.value.trim().toLowerCase();
    const pinned = readPinned();
    const list = state.sessions
      .filter((s) => !isMemorySubagentSession(s))
      .filter((s) => !dirFilter || (s.directory || "") === dirFilter)
      .filter((s) => !q || titleOf(s).toLowerCase().includes(q) || (s.directory || "").toLowerCase().includes(q))
      .sort((a, b) => (pinned.has(b.id) ? 1 : 0) - (pinned.has(a.id) ? 1 : 0)
        || (b.time?.updated || 0) - (a.time?.updated || 0));
    // 计数不受搜索词影响，但应排除隐藏的记忆子会话
    const loaded = state.sessions.filter((s) => !isMemorySubagentSession(s)).length;
    const moreHtml = state.hasMoreSessions
      ? `<button class="load-more" id="btn-load-more">加载更多会话（已显示 ${loaded} 条）…</button>`
      : "";
    if (!list.length) {
      // 过滤后当前页为空但后端仍有下一页时，必须保留「加载更多」，否则真实会话被永久挡住
      el.sessionList.innerHTML = `<div class="empty-side">${q || dirFilter ? "没有匹配的会话" : "暂无会话，点上方新建"}</div>` + moreHtml;
      const more = $("btn-load-more");
      if (more) more.onclick = () => loadSessions(true);
      return;
    }
    let html = "", lastGroup = "";
    for (const s of list) {
      const isPinned = pinned.has(s.id);
      const g = isPinned ? "置顶" : groupOf(s.time?.updated);
      if (g !== lastGroup) { html += `<div class="group-label">${g}</div>`; lastGroup = g; }
      const statusType = state.status.get(s.id)?.type;
      const busy = statusType === "busy" || statusType === "retry";
      html += `<div class="session-row">
        <button class="session-item ${s.id === state.activeSession ? "active" : ""}" data-sid="${esc(s.id)}">
          <span class="s-dot ${busy ? "busy" : ""}"></span>
          <span class="s-title">${esc(titleOf(s))}</span>
          <span class="s-time">${relTime(s.time?.updated)}</span>
        </button>
        <span class="s-actions">
          <button type="button" data-sact="pin" data-sid="${esc(s.id)}" title="${isPinned ? "取消置顶" : "置顶"}">${isPinned ? "★" : "☆"}</button>
          <button type="button" data-sact="rename" data-sid="${esc(s.id)}" title="重命名">✎</button>
          <button type="button" data-sact="export" data-sid="${esc(s.id)}" title="导出 Markdown">⇩</button>
        </span>
      </div>`;
    }
    el.sessionList.innerHTML = html + moreHtml;
    el.sessionList.querySelectorAll(".session-item").forEach((b) => {
      b.onclick = () => openSession(b.dataset.sid);
    });
    el.sessionList.querySelectorAll("[data-sact]").forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); handleSessionAction(b.dataset.sact, b.dataset.sid); };
    });
    const moreBtn = $("btn-load-more");
    if (moreBtn) moreBtn.onclick = () => loadSessions(true);
  }

  // part 渲染缓存：SSE 推送时同一 part 对象引用不变就复用 HTML，
  // 避免流式输出时每次都重新解析整段 markdown。
  const partHtmlCache = new Map();
  const PART_CACHE_MAX = 400;
  const MAX_RENDER_MESSAGES = 200;
  const MAX_CACHED_MESSAGES = 600;
  function trimMessageCaches() {
    if (state.messages.size <= MAX_CACHED_MESSAGES) return;
    let drop = state.messages.size - MAX_CACHED_MESSAGES + 100;
    for (const id of state.messages.keys()) {
      state.messages.delete(id);
      state.parts.delete(id);
      if (--drop <= 0) break;
    }
  }
  function cachedPartHtml(part) {
    if (!part || !part.id) return partHtml(part);
    // part.id 只在同一消息内唯一，缓存键必须带上 messageID，避免跨消息误命中与互相淘汰
    const key = (part.messageID || "") + "\u0000" + part.id;
    const hit = partHtmlCache.get(key);
    if (hit && hit.part === part) return hit.html;
    const html = partHtml(part);
    // 长会话流式更新时 part 对象会不断被新对象替换，限制缓存上限避免内存持续增长
    if (partHtmlCache.size >= PART_CACHE_MAX) {
      for (const k of partHtmlCache.keys()) {
        partHtmlCache.delete(k);
        if (partHtmlCache.size <= PART_CACHE_MAX * 0.75) break;
      }
    }
    partHtmlCache.set(key, { part, html });
    return html;
  }

  function partHtml(part) {
    if (!part || part.ignored) return "";
    if (part.type === "text") return `<div class="md">${markdown(part.text)}</div>`;
    if (part.type === "reasoning") {
      if (!prefs.showReasoningSummaries) return "";
      return `<details class="part-reason"><summary>思考过程</summary><div class="r-detail">${markdown(part.text)}</div></details>`;
    }
    if (part.type === "tool") {
      const st = part.state || {};
      const title = st.title || part.tool || "工具";
      const input = st.input ? JSON.stringify(st.input, null, 2) : "";
      const output = st.output || st.error || st.metadata?.output || "";
      const status = st.status || "pending";
      const toolName = (part.tool || "").toLowerCase();
      const isEdit = ["edit", "write", "patch", "multiedit"].some((k) => toolName.includes(k));
      const isShell = ["shell", "bash", "exec", "terminal"].some((k) => toolName.includes(k));
      const open = (isShell && prefs.shellToolPartsExpanded) || (isEdit && prefs.editToolPartsExpanded);
      return `<details class="part-tool"${open ? " open" : ""}><summary>
        <span class="t-icon">${esc((part.tool || "tool").slice(0, 12))}</span>
        <span class="t-title">${esc(short(title, 90))}</span>
        <span class="t-state ${esc(status)}">${status === "completed" ? "✓" : status === "error" ? "✕" : status === "running" ? "◌" : "…"}</span>
      </summary><div class="t-detail">${input ? "INPUT\n" + esc(short(input, 3000)) : ""}${output ? "\n\nOUTPUT\n" + esc(short(output, 6000)) : ""}</div></details>`;
    }
    if (part.type === "file") {
      const name = part.filename || part.mime || "附件";
      const url = part.url || "";
      const img = url.startsWith("data:image/")
        ? `<img class="part-image" src="${esc(url)}" alt="${esc(name)}" />`
        : `<button class="part-file-preview" data-file-path="${esc(part.filename || "")}">预览文件内容</button>`;
      return `<details class="part-tool" open><summary><span class="t-icon">FILE</span><span class="t-title">${esc(name)}</span></summary>
        <div class="t-detail">${img}</div></details>`;
    }
    if (part.type === "step-finish") {
      const tok = part.tokens?.total;
      return tok ? `<div class="msg-meta" style="margin-top:6px">${tok} tokens · $${Number(part.cost || 0).toFixed(4)}</div>` : "";
    }
    return "";
  }

  // 审批/提问属于具体会话：只展示当前会话的待处理项，避免跨会话串台与误回复
  const forActiveSession = (item) => state.activeSession
    ? (!item?.sessionID || item.sessionID === state.activeSession)
    : !item?.sessionID;

  function renderApprovals() {
    let html = "";
    for (const p of state.permissions.filter(forActiveSession)) {
      const pattern = (p.patterns || []).join(", ") || p.permission || "工具调用";
      html += `<div class="approval" data-perm="${esc(p.id)}">
        <div class="approval-head">需要授权：${esc(p.permission || "执行操作")}</div>
        <div class="approval-sub">${esc(short(pattern, 220))}</div>
        <div class="approval-actions">
          <button class="allow" data-reply="once">允许一次</button>
          <button class="allow" data-reply="always">始终允许</button>
          <button class="reject" data-reply="reject">拒绝</button>
        </div>
      </div>`;
    }
    for (const q of state.questions.filter(forActiveSession)) {
      const first = (q.questions || [])[0] || {};
      const opts = first.options || [];
      html += `<div class="approval" data-question="${esc(q.id)}">
        <div class="approval-head">${esc(first.header || "请选择")}</div>
        <div class="approval-sub">${esc(first.question || "")}</div>
        <div class="approval-actions">${opts.map((o, i) =>
          `<button class="allow" data-opt="${esc(o.label)}" data-idx="${i}">${esc(o.label)}</button>`).join("")}</div>
      </div>`;
    }
    return html;
  }

  function emptyHero() {
    const cards = [
      ["梳理当前工程", "列出目录结构与技术栈，给出概览"],
      ["检查 ArkTS 编译", "用 DevEco CLI 检查语法与构建问题"],
      ["检索鸿蒙文档", "查询 @Entry / 组件生命周期等本地文档"],
      ["解释一段代码", "选中或粘贴代码，逐行分析逻辑"],
    ];
    return `<div class="empty-hero">
      <div class="empty-logo" aria-hidden="true">◈</div>
      <h1>今天想构建什么？</h1>
      <p>${state.directory ? esc(state.directory) : "先选择一个工作目录"} · 由 DevEco Code 驱动</p>
      <div class="starter-grid">${cards.map(([t, d]) =>
        `<button class="starter" data-starter="${esc(t)}"><strong>${esc(t)}</strong><span>${esc(d)}</span></button>`).join("")}</div>
    </div>`;
  }

  function messageText(mid) {
    return [...(state.parts.get(mid)?.values() || [])]
      .filter((p) => p.type === "text" && !p.ignored)
      .map((p) => p.text || "")
      .join("\n\n");
  }

  async function copyToClipboard(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (_) { return false; }
  }

  async function handleMsgAction(e) {
    const btn = e.target.closest(".msg-act");
    if (!btn) return;
    const mid = btn.dataset.mid;
    const act = btn.dataset.act;
    if (!state.messages.has(mid)) return;
    if (act === "copy") {
      toast(await copyToClipboard(messageText(mid)) ? "已复制消息" : "复制失败");
    } else if (act === "reuse") {
      const text = messageText(mid);
      if (!text) return;
      el.prompt.value = text;
      autoGrow();
      el.prompt.focus();
      toast("已填入输入框，可直接编辑后发送");
    } else if (act === "revert") {
      if (!state.activeSession) return;
      if (!confirm("回滚到这条消息？该消息及之后的消息将被删除，并尽量恢复文件状态。")) return;
      try {
        await post(`/session/${encodeURIComponent(state.activeSession)}/revert`, { messageID: mid });
        toast("已回滚");
        await loadMessages(state.activeSession);
        await loadDiff();
      } catch (err) {
        toast("回滚失败：" + err.message);
      }
    }
  }

  function renderThread() {
    const sid = state.activeSession;
    const nearBottom = el.threadScroll.scrollHeight - el.threadScroll.scrollTop - el.threadScroll.clientHeight < 140;
    if (state.autoScroll && !nearBottom) state.autoScroll = false;
    const active = state.sessions.find((s) => s.id === sid);
    el.crumbTitle.textContent = active ? titleOf(active) : "新会话";

    const allInfos = [...state.messages.values()].filter((m) => !sid || m.sessionID === sid)
      .sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0));
    const infos = allInfos.length > MAX_RENDER_MESSAGES
      ? allInfos.slice(-MAX_RENDER_MESSAGES) : allInfos;

    const pendingPerms = state.permissions.filter(forActiveSession);
    const pendingQuestions = state.questions.filter(forActiveSession);
    if (!infos.length && !pendingPerms.length && !pendingQuestions.length) {
      if (el.thread.dataset.mode !== "hero") {
        el.thread.dataset.mode = "hero";
        el.thread.innerHTML = emptyHero();
        el.thread.querySelectorAll(".starter").forEach((b) => {
          b.onclick = () => { el.prompt.value = b.dataset.starter + "："; el.prompt.focus(); };
        });
      }
      el.crumbTitle.textContent = sid ? titleOf(state.sessions.find((s) => s.id === sid) || {}) : "新会话";
      updateSendButton();
      return;
    }

    // 固定骨架：消息列表 / 审批区 / 思考区，后续只更新变化的消息节点
    let list = el.thread.querySelector(".msg-list");
    if (!list) {
      el.thread.dataset.mode = "thread";
      el.thread.innerHTML = `<div class="msg-list"></div><div class="thread-approvals"></div><div class="thread-thinking"></div>`;
      list = el.thread.querySelector(".msg-list");
      if (!list._actionsBound) {
        list._actionsBound = true;
        list.addEventListener("click", handleMsgAction);
      }
    }
    let note = el.thread.querySelector(".thread-window-note");
    if (allInfos.length > MAX_RENDER_MESSAGES) {
      if (!note) {
        note = document.createElement("div");
        note.className = "thread-window-note";
        el.thread.insertBefore(note, list);
      }
      note.textContent = `仅显示最近 ${MAX_RENDER_MESSAGES} 条消息（共 ${allInfos.length} 条），导出 Markdown 可查看完整记录`;
    } else if (note) note.remove();
    const approvals = el.thread.querySelector(".thread-approvals");
    const thinking = el.thread.querySelector(".thread-thinking");

    const existing = new Map();
    for (const node of list.children) {
      if (node.dataset && node.dataset.mid) existing.set(node.dataset.mid, node);
    }

    const ordered = [];
    for (const info of infos) {
      const parts = [...(state.parts.get(info.id)?.values() || [])];
      const body = parts.map(cachedPartHtml).join("");
      const isUser = info.role === "user";
      const mid = esc(info.id);
      const actions = `<span class="msg-actions">
        <button class="msg-act" data-act="copy" data-mid="${mid}" title="复制消息">复制</button>
        ${isUser ? `<button class="msg-act" data-act="reuse" data-mid="${mid}" title="把内容填回输入框">重发</button>` : ""}
        <button class="msg-act" data-act="revert" data-mid="${mid}" title="回滚到此消息（含之后的消息）">回滚</button>
      </span>`;
      const time = new Date(info.time?.created || Date.now()).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
      const html = `<div class="msg ${isUser ? "user" : "assistant"}" data-mid="${mid}">
        <div class="msg-body">
          <div class="msg-meta"><span>${isUser ? "你" : esc(info.modelID || info.agent || "DevEco Code")} · ${time}</span>${actions}</div>
          <div class="bubble">${body || (isUser ? "" : "…")}</div>
        </div>
      </div>`;
      let node = existing.get(info.id);
      if (node) {
        if (node._html !== html) {
          const tmp = document.createElement("div");
          tmp.innerHTML = html;
          node.innerHTML = tmp.firstElementChild.innerHTML;
          node._html = html;
        }
      } else {
        const tmp = document.createElement("div");
        tmp.innerHTML = html;
        node = tmp.firstElementChild;
        node._html = html;
      }
      ordered.push(node);
    }

    // 清理已删除的消息节点
    const alive = new Set(infos.map((m) => m.id));
    for (const [id, node] of existing) {
      if (!alive.has(id)) node.remove();
    }
    // 只有顺序不一致时才移动节点
    ordered.forEach((node, i) => {
      if (list.children[i] !== node) list.insertBefore(node, list.children[i] || null);
    });

    approvals.innerHTML = renderApprovals();
    bindApprovals(approvals);

    const st = state.status.get(sid);
    thinking.innerHTML = (st && (st.type === "busy" || st.type === "retry"))
      ? `<div class="thinking"><span class="dots"><i></i><i></i><i></i></span>${st.type === "retry" ? "重试中…" : "DevEco Code 正在工作…"}</div>`
      : "";

    if (state.autoScroll) el.threadScroll.scrollTop = el.threadScroll.scrollHeight;
    updateSendButton();
  }

  function bindApprovals(root = el.thread) {
    root.querySelectorAll("[data-perm]").forEach((card) => {
      const id = card.dataset.perm;
      card.querySelectorAll("[data-reply]").forEach((b) => {
        b.onclick = async () => {
          try { await post(`/permission/${encodeURIComponent(id)}/reply`, { reply: b.dataset.reply });
            state.permissions = state.permissions.filter((p) => p.id !== id); queueRender();
          } catch (e) { toast(e.message); }
        };
      });
    });
    root.querySelectorAll("[data-question]").forEach((card) => {
      const id = card.dataset.question;
      card.querySelectorAll("[data-opt]").forEach((b) => {
        b.onclick = async () => {
          try {
            await post(`/question/${encodeURIComponent(id)}/reply`, { answers: [[b.dataset.opt]] });
            state.questions = state.questions.filter((q) => q.id !== id); queueRender();
          } catch (e) { toast(e.message); }
        };
      });
    });
  }

  function toast(msg) {
    let node = document.getElementById("glass-toast");
    if (!node) {
      node = document.createElement("div");
      node.id = "glass-toast";
      node.style.cssText = "position:fixed;left:50%;bottom:110px;transform:translateX(-50%);z-index:99;padding:9px 16px;border-radius:12px;background:rgba(20,26,40,.9);color:#fff;font:12px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei UI',sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px)";
      document.body.appendChild(node);
    }
    node.textContent = msg;
    node.style.display = "block";
    clearTimeout(node._timer);
    node._timer = setTimeout(() => { node.style.display = "none"; }, 3600);
  }

  const isBusy = (sid) => ["busy", "retry"].includes(state.status.get(sid)?.type);

  function renderAgents() {
    const current = el.agent.value;
    const list = (state.agentsRaw || []).filter((a) =>
      prefs.showCustomAgents || (a && a.native !== false));
    el.agent.innerHTML = `<option value="">默认 Agent</option>` +
      list.map((a) => `<option value="${esc(a.name)}">${esc(a.name)}</option>`).join("");
    if ([...el.agent.options].some((o) => o.value === current)) el.agent.value = current;
  }

  function applyPrefs() {
    prefs = readPrefs();
    const searchBtn = $("btn-search");
    if (searchBtn) searchBtn.hidden = !prefs.showSearch;
    if (!prefs.showSearch) {
      el.searchWrap.hidden = true;
      if (el.search && el.search.value) {
        el.search.value = "";
        renderSessions();
      }
    }
    if (el.health) el.health.hidden = !prefs.showStatus;
    if (el.filesBtn) el.filesBtn.hidden = !prefs.showFileTree;
    const kbdNew = $("kbd-new");
    if (kbdNew) {
      kbdNew.textContent = (readKeymap().newSession || "")
        .replace("Mod+", IS_MAC ? "⌘" : "Ctrl+")
        .replace("Shift+", IS_MAC ? "⇧" : "Shift+");
    }
    if (!prefs.showFileTree && state.inspectorView === "files") {
      state.inspectorView = "diff";
      $("file-tree-body").hidden = true;
      $("inspector-body").hidden = false;
      el.diffBtn.classList.add("on");
      el.filesBtn.classList.remove("on");
      document.querySelectorAll(".inspector-tab").forEach((b) => b.classList.toggle("active", b.dataset.view === "diff"));
    }
    renderAgents();
    renderSessions();
    updateSendButton();
  }

  function updateSendButton() {
    const busy = isBusy(state.activeSession);
    el.send.classList.toggle("stop", busy);
    el.sendIcon.textContent = busy ? "■" : "↑";
    el.send.title = busy ? "中止" : "发送";
    el.statusPill.hidden = !busy;
    const prog = $("session-progress");
    if (prog) prog.hidden = !prefs.showSessionProgressBar || !busy;
  }

  // ---------- 数据加载 ----------
  // 配置变更只刷新模型/Agent 下拉，不重建 SSE 与当前会话时间线
  async function refreshConfig() {
    try {
      const [config, providers, agents] = await Promise.all([
        get("/config"), get("/config/providers"), get("/agent")
      ]);
      state.configModel = config?.model || "";
      state.providers = providers?.providers || [];
      state.models = [];
      for (const p of state.providers) {
        for (const modelID of Object.keys(p.models || {})) {
          state.models.push({ providerID: p.id, providerName: p.name || p.id, modelID });
        }
      }
      state.agentsRaw = agents || [];
      renderAgents();
      renderModelOptions();
    } catch (e) { console.warn("refreshConfig", e); }
  }

  function setAccountUI(authed) {
    if (!el.btnAccount) return;
    el.btnAccount.classList.toggle("authed", !!authed);
    el.btnAccount.title = authed ? "已登录 HUAWEI ID，点击管理账号" : "未登录 HUAWEI ID，点击登录";
    if (el.accountLabel) el.accountLabel.textContent = authed ? "HUAWEI ID" : "未登录";
  }
  async function refreshAuthState() {
    try {
      const auths = await get("/auth");
      setAccountUI((auths || []).some((a) => a?.providerID === "deveco" && a?.type === "oauth"));
    } catch (_) {}
  }

  // 端口顺延、后端就绪、手动重启可能同时触发 bootstrap；串行执行避免并发建两个 SSE
  let bootstrapQueue = Promise.resolve();
  function loadBootstrap() {
    bootstrapQueue = bootstrapQueue.catch(() => {}).then(doLoadBootstrap);
    return bootstrapQueue;
  }

  async function doLoadBootstrap() {
    const saved = restore();
    try {
      const health = await get("/global/health");
      setHealth(!!health?.healthy, health ? `DevEco ${health.version}` : "服务异常");
    } catch (e) { setHealth(false, "后端未连接"); }

    try {
      const [config, providers, agents, projects, auths] = await Promise.all([
        get("/config"), get("/config/providers"), get("/agent"), get("/project"),
        get("/auth").catch(() => [])
      ]);
      setAccountUI((auths || []).some((a) => a?.providerID === "deveco" && a?.type === "oauth"));
      state.configModel = config?.model || "";
      const ranked = [...(projects || [])]
        .filter((p) => p.worktree)
        .sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0));
      state.workspaces = [...new Set([
        ...ranked.map((p) => p.worktree),
        ...(Array.isArray(saved.workspaces) ? saved.workspaces : []),
      ])];
      state.rankedWorkspaces = state.workspaces;
      state.agentsRaw = agents || [];
      // 只列 /config/providers 中已配置 provider 的真实模型；未配置密钥的 provider 一律不出现
      state.providers = providers?.providers || [];
      state.models = [];
      for (const p of state.providers) {
        for (const modelID of Object.keys(p.models || {})) {
          state.models.push({ providerID: p.id, providerName: p.name || p.id, modelID });
        }
      }
      renderAgents();
      renderModelOptions();
    } catch (e) { console.warn("bootstrap", e); }

    if (initialDir) {
      state.directory = initialDir;
      if (!state.workspaces.includes(initialDir)) state.workspaces.unshift(initialDir);
    } else if (!state.directory) {
      let chosen = (saved.directory && (state.workspaces.includes(saved.directory) || !state.workspaces.length))
        ? saved.directory : "";
      if (!chosen) {
        // 首次启动：优先落在已有会话的最近工作目录
        chosen = state.workspaces[0] || "";
        for (const dir of state.workspaces.slice(0, 6)) {
          try {
            state.directory = dir;
            const list = await get("/session?limit=1");
            if (list && list.length) { chosen = dir; break; }
          } catch (_) {}
        }
        state.directory = chosen;
      } else {
        state.directory = chosen;
      }
    }
    renderWorkspaces();
    // 尽早建立 SSE：目录就绪后用户可能立刻发消息，不能等会话/配置全部加载完才连事件流
    connectSSE();
    await loadSessions();
    const visible = state.sessions.filter((s) => !isMemorySubagentSession(s));
    if (saved.activeSession && visible.some((s) => s.id === saved.activeSession)) {
      await openSession(saved.activeSession);
    } else if (visible.length) {
      await openSession(visible.sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0))[0].id);
    } else {
      renderThread();
    }
  }

  async function loadSessions(more = false) {
    if (!state.directory) {
      state.sessions = []; state.sessionLimit = 100; state.hasMoreSessions = false;
      renderSessions(); return;
    }
    state.sessionLimit = more ? state.sessionLimit + 100 : 100;
    try {
      const raw = (await get(`/session?limit=${state.sessionLimit}`)) || [];
      // 先按后端原始条数判断是否还有下一页：若隐藏的记忆子会话占满 limit，
      // 过滤后再判断会导致「加载更多」过早消失。
      state.hasMoreSessions = raw.length >= state.sessionLimit;
      // 保留原始列表，由 renderSessions 按开关统一过滤；关闭隐藏开关时无需重新请求后端
      state.sessions = raw;
    } catch (e) {
      if (!more) { state.sessions = []; state.hasMoreSessions = false; }
    }
    renderSessions();
  }

  async function loadMessages(sid) {
    if (!sid) return;
    const seq = ++state.messagesLoadSeq;
    try {
      const list = (await get(`/session/${encodeURIComponent(sid)}/message`)) || [];
      // 切换会话或后台会话 idle 回调延迟返回时，不能让旧响应覆盖当前时间线
      if (seq !== state.messagesLoadSeq || sid !== state.activeSession) return;
      state.messages.clear();
      state.parts.clear();
      partHtmlCache.clear();
      for (const m of list) {
        if (!m?.info) continue;
        state.messages.set(m.info.id, m.info);
        const map = new Map();
        for (const p of m.parts || []) map.set(p.id, p);
        state.parts.set(m.info.id, map);
      }
      state.autoScroll = true;
      queueRender();
    } catch (e) { toast("加载消息失败：" + e.message); }
  }

  async function openSession(sid) {
    state.activeSession = sid;
    state.autoScroll = true;
    state.messagesLoadSeq++; // 作废所有在途的旧会话消息加载
    state.permissions = [];
    state.questions = [];
    persist({ directory: state.directory, activeSession: sid });
    renderSessions();
    await loadMessages(sid);
    await loadPending();
    await loadDiff();
  }

  // 从后端恢复当前会话待处理的授权 / 提问（页面刷新、切换会话、SSE 重连后都不会丢）
  async function loadPending() {
    const sid = state.activeSession;
    try {
      const [perms, qs] = await Promise.all([
        get("/permission").catch(() => []),
        get("/question").catch(() => []),
      ]);
      if (sid !== state.activeSession) return;
      const merge = (existing, incoming) => {
        const map = new Map();
        for (const item of existing) if (item?.id && forActiveSession(item)) map.set(item.id, item);
        for (const item of incoming || []) {
          if (!item || !item.id) continue;
          if (sid && item.sessionID && item.sessionID !== sid) continue;
          map.set(item.id, item);
        }
        return [...map.values()];
      };
      state.permissions = merge(state.permissions, perms);
      state.questions = merge(state.questions, qs);
      queueRender();
    } catch (_) {}
  }

  function newSession() {
    state.activeSession = "";
    state.messagesLoadSeq++;
    state.diffLoadSeq++;
    state.messages.clear();
    state.parts.clear();
    partHtmlCache.clear();
    state.permissions = [];
    state.questions = [];
    state.attachments = [];
    renderAttachments();
    state.diffs = [];
    persist({ directory: state.directory, activeSession: "" });
    renderSessions();
    renderThread();
    renderInspector();
    el.prompt.focus();
  }

  async function loadDiff() {
    const sid = state.activeSession;
    if (!sid) { state.diffs = []; renderInspector(); return; }
    const seq = ++state.diffLoadSeq;
    try {
      const diffs = (await get(`/session/${encodeURIComponent(sid)}/diff`)) || [];
      if (seq !== state.diffLoadSeq || sid !== state.activeSession) return;
      state.diffs = diffs;
    } catch (_) { state.diffs = []; }
    el.diffCount.hidden = !state.diffs.length;
    el.diffCount.textContent = String(state.diffs.length);
    renderInspector();
  }

  function parsePatch(patch) {
    const rows = [];
    let oldNo = 0, newNo = 0;
    for (const line of String(patch || "").split("\n")) {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        oldNo = Number(hunk[1]); newNo = Number(hunk[3]);
        rows.push({ kind: "hunk", text: line });
        continue;
      }
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) continue;
      if (line.startsWith("\\")) continue; // "\ No newline at end of file"
      if (line.startsWith("+")) rows.push({ kind: "add", old: "", new: newNo++, text: line.slice(1) });
      else if (line.startsWith("-")) rows.push({ kind: "del", old: oldNo++, new: "", text: line.slice(1) });
      else rows.push({ kind: "ctx", old: oldNo++, new: newNo++, text: line.startsWith(" ") ? line.slice(1) : line });
    }
    return rows;
  }

  function splitPatchRows(rows) {
    const pairs = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.kind === "del") {
        const next = rows[i + 1];
        if (next && next.kind === "add") { pairs.push({ left: r, right: next }); i++; }
        else pairs.push({ left: r, right: null });
      } else if (r.kind === "add") {
        pairs.push({ left: null, right: r });
      } else {
        pairs.push({ left: r, right: r.kind === "hunk" ? null : r });
      }
    }
    return pairs;
  }

  const diffSign = (kind) => kind === "add" ? "+" : kind === "del" ? "−" : " ";

  function diffHtml(patch) {
    const rows = parsePatch(patch);
    if (!rows.length) return `<div class="empty-side">（无补丁内容）</div>`;
    if (state.diffMode === "split") {
      const cell = (r, side) => r
        ? `<div class="diff-cell ${r.kind}"><span class="diff-no">${r[side]}</span><span class="diff-sign">${diffSign(r.kind)}</span><span class="diff-code">${esc(r.text) || " "}</span></div>`
        : `<div class="diff-cell empty"></div>`;
      return `<div class="diff-split">` + splitPatchRows(rows).map((p) =>
        p.left?.kind === "hunk"
          ? `<div class="diff-hunk">${esc(p.left.text)}</div>`
          : `<div class="diff-row">${cell(p.left, "old")}${cell(p.right, "new")}</div>`
      ).join("") + `</div>`;
    }
    return `<div class="diff-unified">` + rows.map((r) =>
      r.kind === "hunk"
        ? `<div class="diff-hunk">${esc(r.text)}</div>`
        : `<div class="diff-line ${r.kind}"><span class="diff-no">${r.old}</span><span class="diff-no">${r.new}</span><span class="diff-sign">${diffSign(r.kind)}</span><span class="diff-code">${esc(r.text) || " "}</span></div>`
    ).join("") + `</div>`;
  }

  function renderInspector() {
    const modeBtn = $("btn-diff-mode");
    if (modeBtn) {
      modeBtn.hidden = el.inspector.hidden || state.inspectorView !== "diff";
      modeBtn.textContent = state.diffMode === "split" ? "统一" : "并排";
      modeBtn.title = state.diffMode === "split" ? "切换为统一视图" : "切换为并排对比";
    }
    $("inspector").classList.toggle("split-mode", !el.inspector.hidden && state.inspectorView === "diff" && state.diffMode === "split");
    if (el.inspector.hidden || state.inspectorView !== "diff") return;
    if (!state.diffs.length) {
      el.inspectorBody.innerHTML = `<div class="empty-side">当前会话暂无文件变更</div>`;
      return;
    }
    el.inspectorBody.innerHTML = state.diffs.map((d, i) => `<details class="diff-file" ${i === 0 ? "open" : ""}>
      <summary><span class="d-name">${esc(d.file || "未命名文件")}</span>
        <span class="diff-add">+${d.additions || 0}</span><span class="diff-del">−${d.deletions || 0}</span></summary>
      <div class="diff-patch">${diffHtml(d.patch)}</div>
    </details>`).join("");
  }

  // ---------- 文件树（基于官方 /file?path= 懒加载） ----------
  async function loadFileTree() {
    const body = $("file-tree-body");
    if (!body) return;
    if (!state.directory) {
      state.fileTree = [];
      state.dirCache.clear();
      body.innerHTML = `<div class="empty-side">请先选择工作目录</div>`;
      return;
    }
    state.dirCache.clear();
    state.expandedDirs = new Set(["."]);
    try {
      state.dirCache.set(".", (await get("/file?path=.")) || []);
    } catch (_) {
      state.dirCache.set(".", []);
    }
    renderFileTree();
  }

  async function toggleDir(path) {
    if (state.expandedDirs.has(path)) {
      state.expandedDirs.delete(path);
      renderFileTree();
      return;
    }
    state.expandedDirs.add(path);
    if (!state.dirCache.has(path)) {
      try {
        state.dirCache.set(path, (await get("/file?path=" + encodeURIComponent(path))) || []);
      } catch (_) {
        state.dirCache.set(path, []);
      }
    }
    renderFileTree();
  }

  const FILE_IGNORE_KEY = LS + ":fileIgnore";
  let fileSearchTimer = null;
  function readFileIgnore() {
    try {
      const v = JSON.parse(localStorage.getItem(FILE_IGNORE_KEY) || "[]");
      return (Array.isArray(v) ? v : []).map((s) => String(s || "").trim().toLowerCase()).filter(Boolean);
    } catch (_) { return []; }
  }
  function isIgnoredPath(path) {
    const rules = readFileIgnore();
    if (!rules.length) return false;
    const parts = String(path || "").toLowerCase().split("/");
    return rules.some((r) => parts.some((p) => p === r || p.includes(r)));
  }
  function fuzzyMatch(text, q) {
    const s = String(text || "").toLowerCase(), t = String(q || "").toLowerCase().trim();
    if (!t) return true;
    if (s.includes(t)) return true;
    let i = 0;
    for (const ch of s) { if (ch === t[i]) i++; if (i >= t.length) return true; }
    return false;
  }
  function bindTreeRows(body) {
    body.querySelectorAll(".tree-row").forEach((row) => {
      row.onclick = () => {
        if (row.dataset.type === "dir") toggleDir(row.dataset.path);
        else {
          el.prompt.value = (el.prompt.value ? el.prompt.value + " " : "") + "@" + row.dataset.path;
          autoGrow(); el.prompt.focus();
        }
      };
    });
    body.querySelectorAll(".tree-preview").forEach((btn) => {
      btn.onclick = (e) => { e.stopPropagation(); showFilePreview(btn.dataset.preview); };
    });
  }
  async function runFileSearch(q) {
    const body = $("file-tree-body");
    if (!body) return;
    const needle = String(q || "").trim();
    state.fileSearch = needle;
    if (!needle) { renderFileTree(); return; }
    const hits = [];
    const queue = [{ path: ".", depth: 0 }];
    let fetched = 0;
    while (queue.length && fetched < 24 && hits.length < 80) {
      const { path, depth } = queue.shift();
      let entries = state.dirCache.get(path);
      if (!entries) {
        try { entries = (await get("/file?path=" + encodeURIComponent(path))) || []; }
        catch (_) { entries = []; }
        state.dirCache.set(path, entries);
        fetched++;
      }
      if (state.fileSearch !== needle) return;
      for (const it of entries) {
        if (it.ignored || isIgnoredPath(it.path)) continue;
        if (it.type === "directory") {
          if (depth < 4) queue.push({ path: it.path, depth: depth + 1 });
        } else if (fuzzyMatch(it.path, needle)) {
          hits.push(it);
          if (hits.length >= 80) break;
        }
      }
    }
    if (state.fileSearch !== needle) return;
    if (!hits.length) {
      body.innerHTML = `<div class="empty-side">没有匹配 “${esc(needle)}” 的文件</div>`;
      return;
    }
    body.innerHTML = hits.map((h) => `<div class="tree-row" style="padding-left:10px" data-path="${esc(h.path)}" data-type="file"><span class="tree-icon">·</span><span class="tree-name" title="${esc(h.absolute || h.path)}">${esc(h.path)}</span><button class="tree-preview" data-preview="${esc(h.path)}" title="预览文件内容">👁</button></div>`).join("");
    bindTreeRows(body);
  }

  function renderFileTree() {
    const body = $("file-tree-body");
    if (!body || body.hidden) return;
    if (state.fileSearch) { runFileSearch(state.fileSearch); return; }
    const root = (state.dirCache.get(".") || []).filter((it) => !it.ignored && !isIgnoredPath(it.path));
    if (!root.length) {
      body.innerHTML = `<div class="empty-side">目录为空或无法读取</div>`;
      return;
    }
    const nodeHtml = (item, depth) => {
      // 防止符号链接成环导致无限递归
      if (depth > 12) return "";
      const isDir = item.type === "directory";
      const expanded = isDir && state.expandedDirs.has(item.path);
      const pad = 8 + depth * 14;
      const row = `<div class="tree-row${item.ignored ? " ignored" : ""}" style="padding-left:${pad}px" data-path="${esc(item.path)}" data-type="${isDir ? "dir" : "file"}"><span class="tree-icon">${isDir ? (expanded ? "▾" : "▸") : "·"}</span><span class="tree-name" title="${esc(item.absolute || item.path)}">${esc(item.name)}</span>${isDir ? "" : `<button class="tree-preview" data-preview="${esc(item.path)}" title="预览文件内容">👁</button>`}</div>`;
      if (!isDir || !expanded) return row;
      return row + (state.dirCache.get(item.path) || [])
        .filter((c) => !c.ignored && !isIgnoredPath(c.path))
        .map((c) => nodeHtml(c, depth + 1)).join("");
    };
    body.innerHTML = root.map((it) => nodeHtml(it, 0)).join("");
    bindTreeRows(body);
  }

  async function showFilePreview(path) {
    if (!path) return;
    const mask = $("file-preview-mask");
    const title = $("file-preview-title");
    const content = $("file-preview-content");
    mask.hidden = false;
    title.textContent = path;
    content.textContent = "加载中…";
    try {
      const res = await get("/file/content?path=" + encodeURIComponent(path));
      if (res?.type === "text") content.textContent = res.content || "（空文件）";
      else content.textContent = "该文件不是文本格式，无法预览内容";
    } catch (e) {
      content.textContent = "读取失败：" + e.message;
    }
  }
  function closeFilePreview() { $("file-preview-mask").hidden = true; }

  function openInspector(view) {
    state.inspectorView = view;
    el.inspector.hidden = false;
    el.diffBtn.classList.toggle("on", view === "diff");
    el.filesBtn.classList.toggle("on", view === "files");
    document.querySelectorAll(".inspector-tab").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    $("inspector-body").hidden = view !== "diff";
    $("file-tree-body").hidden = view !== "files";
    const tools = $("file-tree-tools");
    if (tools) tools.hidden = view !== "files";
    if (view === "diff") loadDiff(); else loadFileTree();
  }

  function closeInspector() {
    el.inspector.hidden = true;
    $("inspector").classList.remove("split-mode");
    el.diffBtn.classList.remove("on");
    el.filesBtn.classList.remove("on");
    const tools = $("file-tree-tools");
    if (tools) tools.hidden = true;
  }

  // ---------- SSE ----------
  function connectSSE() {
    if (state.sse) { state.sse.close(); state.sse = null; }
    const url = BASE + "/event?directory=" + encodeURIComponent(state.directory || "");
    const es = new EventSource(url);
    state.sse = es;
    let connectedOnce = false;
    es.onopen = () => {
      setHealth(true, `DevEco ${state.configModel ? "已连接" : "在线"}`);
      if (connectedOnce) {
        // 断线重连：补齐断线期间可能错过的消息、变更、待处理审批与会话状态
        if (state.activeSession) {
          loadMessages(state.activeSession);
          loadDiff();
        }
        loadPending();
        get("/session/status").then((map) => {
          if (!map || typeof map !== "object") return;
          state.status.clear();
          for (const [id, st] of Object.entries(map)) {
            state.status.set(id, st || { type: "idle" });
          }
          renderSessions(); updateSendButton(); queueRender();
        }).catch(() => {});
      }
      connectedOnce = true;
    };
    es.onerror = () => setHealth(false, "事件流重连中");

    es.onmessage = (ev) => {
      let e; try { e = JSON.parse(ev.data); } catch (_) { return; }
      const p = e.properties || {};
      const sid = p.sessionID;
      switch (e.type) {
        case "server.connected":
          setHealth(true, "DevEco 在线"); break;
        case "session.created":
        case "session.updated":
          if (p.info && !isMemorySubagentSession(p.info)) {
            const idx = state.sessions.findIndex((s) => s.id === p.info.id);
            if (idx >= 0) state.sessions[idx] = p.info; else state.sessions.unshift(p.info);
            renderSessions();
            if (p.info.id === state.activeSession) el.crumbTitle.textContent = titleOf(p.info);
          }
          break;
        case "session.deleted":
          state.sessions = state.sessions.filter((s) => s.id !== sid);
          renderSessions();
          if (sid === state.activeSession) newSession();
          break;
        case "message.updated":
          if (p.info) {
            state.messages.set(p.info.id, p.info);
            if (!state.parts.has(p.info.id)) state.parts.set(p.info.id, new Map());
            trimMessageCaches();
            queueRender();
          }
          break;
        case "message.removed":
          state.messages.delete(p.messageID); state.parts.delete(p.messageID); queueRender(); break;
        case "message.part.updated":
          if (p.part) {
            const mid = p.part.messageID;
            if (!state.parts.has(mid)) state.parts.set(mid, new Map());
            state.parts.get(mid).set(p.part.id, p.part);
            trimMessageCaches();
            queueRender();
          }
          break;
        case "message.part.removed":
          state.parts.get(p.messageID)?.delete(p.partID); queueRender(); break;
        case "session.status":
          if (!sid) break;
          state.status.set(sid, p.status || { type: "idle" });
          renderSessions(); updateSendButton(); updateSlowHint(); queueRender(); break;
        case "session.idle": {
          const wasBusy = isBusy(sid);
          state.status.set(sid, { type: "idle" });
          renderSessions(); updateSendButton();
          if (wasBusy && prefs.notifyAgent) notifyDesktop("DevEco Code", "任务已完成");
          if (sid === state.activeSession) { loadMessages(sid); loadDiff(); }
          updateSlowHint();
          break;
        }
        case "session.error": {
          const msg = p.error?.message || "未知错误";
          toast("会话出错：" + msg);
          if (prefs.notifyErrors) notifyDesktop("DevEco Code · 会话出错", msg);
          state.status.set(sid, { type: "idle" }); updateSendButton(); updateSlowHint(); break;
        }
        case "permission.asked":
        case "permission.v2.asked":
          if (p.id) {
            const idx = state.permissions.findIndex((x) => x.id === p.id);
            if (idx >= 0) state.permissions[idx] = p; else state.permissions.push(p);
            if (prefs.notifyPermissions) notifyDesktop("DevEco Code · 需要授权", p.permission || "工具调用");
            queueRender();
          }
          break;
        case "permission.replied":
        case "permission.v2.replied":
          state.permissions = state.permissions.filter((x) => x.id !== p.requestID); queueRender(); break;
        case "question.asked":
        case "question.v2.asked":
          if (p.id) {
            const idx = state.questions.findIndex((x) => x.id === p.id);
            if (idx >= 0) state.questions[idx] = p; else state.questions.push(p);
            if (prefs.notifyPermissions) notifyDesktop("DevEco Code · 需要你的回答", p.questions?.[0]?.header || "请选择");
            queueRender();
          }
          break;
        case "question.replied":
        case "question.rejected":
        case "question.v2.replied":
        case "question.v2.rejected":
          state.questions = state.questions.filter((x) => x.id !== p.requestID); queueRender(); break;
        case "session.diff":
          if ((!sid || sid === state.activeSession) && p.diff) {
            state.diffs = p.diff;
            el.diffCount.hidden = !state.diffs.length;
            el.diffCount.textContent = String(state.diffs.length);
            renderInspector();
          }
          break;
      }
    };
  }

  // ---------- 交互 ----------
  function autoGrow() {
    el.prompt.style.height = "auto";
    el.prompt.style.height = Math.min(el.prompt.scrollHeight, 220) + "px";
  }

  const MAX_ATTACH_BYTES = 10 * 1024 * 1024;
  const MAX_ATTACH_COUNT = 5;
  let pendingAttachments = 0;

  function renderAttachments() {
    const box = $("attachment-chips");
    box.hidden = !state.attachments.length;
    box.innerHTML = state.attachments.map((a, i) =>
      `<span class="attachment-chip" title="${esc(a.name)}"><span>📎 ${esc(a.name)}</span><button data-rm="${i}" title="移除">×</button></span>`
    ).join("");
    box.querySelectorAll("[data-rm]").forEach((b) => {
      b.onclick = () => { state.attachments.splice(Number(b.dataset.rm), 1); renderAttachments(); };
    });
  }

  function addAttachments(files) {
    const list = [...(files || [])];
    if (!list.length) return;
    let rejected = 0;
    for (const f of list) {
      // FileReader 是异步的：必须把在途读取也计入名额，否则一次拖入 >5 个文件会全部通过检查
      if (state.attachments.length + pendingAttachments >= MAX_ATTACH_COUNT) { rejected++; continue; }
      if (f.size > MAX_ATTACH_BYTES) { rejected++; continue; }
      pendingAttachments++;
      const reader = new FileReader();
      reader.onload = () => {
        pendingAttachments--;
        if (state.attachments.length < MAX_ATTACH_COUNT) {
          state.attachments.push({
            name: f.name || "attachment",
            mime: f.type || "application/octet-stream",
            url: String(reader.result || ""),
          });
          renderAttachments();
        }
      };
      reader.onerror = () => {
        pendingAttachments--;
        toast("读取附件失败：" + (f.name || "未知文件"));
      };
      reader.readAsDataURL(f);
    }
    if (rejected) toast(`已跳过 ${rejected} 个文件（单文件上限 10MB，最多 5 个附件）`);
  }

  async function send() {
    const text = el.prompt.value.trim();
    const parts = [];
    if (text) parts.push({ type: "text", text });
    for (const a of state.attachments) {
      parts.push({ type: "file", url: a.url, mediaType: a.mime, mime: a.mime, filename: a.name });
    }
    if (!parts.length) return;
    if (["busy", "retry"].includes(state.status.get(state.activeSession)?.type)) {
      try { await post(`/session/${encodeURIComponent(state.activeSession)}/abort`); } catch (e) { toast(e.message); }
      return;
    }
    // 目录检查必须在清空输入框之前，否则用户内容会白白丢失
    if (!state.directory) { toast("请先选择工作目录"); return; }
    // SSE 未就绪时先补连，避免消息已发出但前端收不到流式回复
    if (!state.sse || state.sse.readyState !== 1) connectSSE();
    el.prompt.value = ""; autoGrow();
    let createdSid = "";
    try {
      let sid = state.activeSession;
      if (!sid) {
        const s = await post("/session", { title: short(text, 48) });
        sid = s.id;
        createdSid = sid;
        state.activeSession = sid;
        state.sessions.unshift(s);
        state.autoScroll = true;
        persist({ directory: state.directory, activeSession: sid });
        renderSessions();
      }
      const body = { parts };
      const agent = el.agent.value;
      if (agent) body.agent = agent;
      const model = el.model.value;
      if (model && model.includes("\u0000")) {
        const [providerID, modelID] = model.split("\u0000");
        body.model = { providerID, modelID };
      }
      await post(`/session/${encodeURIComponent(sid)}/prompt_async`, body);
      state.attachments = [];
      renderAttachments();
      state.status.set(sid, { type: "busy" });
      state.slowBySession.set(sid, Date.now());
      updateSendButton(); queueRender();
    } catch (e) {
      el.prompt.value = text; autoGrow();
      if (createdSid) {
        // prompt_async 失败时回滚刚创建的空会话，避免列表里留下无法发送的幽灵会话
        state.sessions = state.sessions.filter((s) => s.id !== createdSid);
        state.activeSession = "";
        persist({ directory: state.directory, activeSession: "" });
        renderSessions(); renderThread();
      }
      toast("发送失败：" + e.message);
    }
  }

  function setTheme(t) {
    state.theme = t;
    document.documentElement.dataset.theme = t;
    localStorage.setItem(LS + ":theme", t);
    invokeTauri("set_theme_prefs", { theme: t }).catch(() => {});
  }
  window.__devecoSetTheme = setTheme;

  async function invokeTauri(cmd, args = {}) {
    if (window.__TAURI_INTERNALS__?.invoke) return window.__TAURI_INTERNALS__.invoke(cmd, args);
    return null;
  }
  async function pickDirectory() {
    if (!window.__TAURI_INTERNALS__?.invoke) return undefined; // 非 Tauri 环境：回退手动输入
    try {
      return await invokeTauri("plugin:dialog|open", {
        options: { directory: true, multiple: false, title: "选择工作目录" },
      });
    } catch (_) {
      return undefined;
    }
  }
  async function addWorkspace(dir) {
    dir = String(dir || "").trim();
    if (!dir) return;
    if (!state.workspaces.includes(dir)) state.workspaces.push(dir);
    el.modalMask.hidden = true;
    state.directory = dir;
    state.activeSession = "";
    state.dirCache.clear();
    if (!el.inspector.hidden && state.inspectorView === "files") loadFileTree();
    persist({ directory: dir, activeSession: "" });
    renderWorkspaces();
    connectSSE();
    await loadSessions();
    newSession();
  }
  async function notifyDesktop(title, body) {
    // 窗口在前台时用户已经能看到，不重复弹系统通知
    if (!document.hidden && document.hasFocus()) return;
    try { await invokeTauri("notify", { title, body }); } catch (_) {}
  }
  // 设置面板已内嵌在当前页面：原地滑入，不跳转、不重载、保留会话状态
  async function openSettings(tab) {
    if (tab && typeof window.__devecoOpenSettings === "function") {
      window.__devecoOpenSettings(tab);
      return;
    }
    if (typeof window.__devecoSettingsToggle === "function") {
      window.__devecoSettingsToggle();
      return;
    }
    try {
      const r = await invokeTauri("open_settings");
      if (r !== null) return;
    } catch (_) {}
    location.href = `${BASE}/?openSettings=1`;
  }
  async function switchToOfficial() {
    try {
      const r = await invokeTauri("switch_ui", { mode: "official" });
      if (r !== null) return;
    } catch (_) {}
    location.href = BASE + "/";
  }
  async function restartBackend() {
    try {
      toast("正在重启 DevEco 服务…");
      const status = await invokeTauri("restart_backend");
      if (status?.backend?.ok) {
        setHealth(true, "已重连");
        toast("DevEco 服务已就绪");
        await loadBootstrap();
      } else {
        toast("启动失败，已打开诊断页");
        location.href = "diagnostics.html?port=" + (status?.backend?.port || PORT);
      }
    } catch (e) { toast(String(e)); }
  }

  function renderModelOptions() {
    let hidden = new Set();
    try { hidden = new Set(JSON.parse(localStorage.getItem(LS + ":hiddenModels") || "[]")); } catch (_) {}
    const opt = (m) => `<option value="${esc(m.providerID)}\u0000${esc(m.modelID)}">${esc(m.modelID)}</option>`;
    const head = `<option value="">默认模型${state.configModel ? "（" + esc(short(state.configModel, 30)) + "）" : ""}</option>`;
    const groups = state.providers.map((p) => {
      const list = state.models.filter((m) => m.providerID === p.id && !hidden.has(m.providerID + "\u0000" + m.modelID));
      if (!list.length) return "";
      return `<optgroup label="${esc(p.name || p.id)}">${list.map(opt).join("")}</optgroup>`;
    }).join("");
    el.model.innerHTML = head + groups;
    el.model.title = "仅显示已在设置中配置密钥且未隐藏的模型";
  }

  function bind() {
    el.health.style.cursor = "pointer";
    el.health.title = "点击检查 / 重启 DevEco 服务";
    el.health.onclick = () => { if (!el.health.classList.contains("ok")) restartBackend(); else loadBootstrap(); };

    el.send.onclick = send;
    if (el.btnAccount) el.btnAccount.onclick = () => openSettings("providers");
    window.addEventListener("deveco-auth-changed", refreshAuthState);
    setInterval(refreshAuthState, 60000);
    if (el.btnSlowLogs) el.btnSlowLogs.onclick = () => window.__devecoOpenSettings?.("servers");
    setInterval(updateSlowHint, 500);
    $("btn-attach").onclick = () => $("file-input").click();
    $("file-input").onchange = (e) => { addAttachments(e.target.files); e.target.value = ""; };
    const composer = $("composer");
    composer.addEventListener("dragover", (e) => { e.preventDefault(); composer.classList.add("drag-over"); });
    composer.addEventListener("dragleave", (e) => {
      if (!composer.contains(e.relatedTarget)) composer.classList.remove("drag-over");
    });
    composer.addEventListener("drop", (e) => {
      e.preventDefault(); composer.classList.remove("drag-over");
      if (e.dataTransfer?.files?.length) addAttachments(e.dataTransfer.files);
    });
    el.prompt.addEventListener("paste", (e) => {
      if (e.clipboardData?.files?.length) { e.preventDefault(); addAttachments(e.clipboardData.files); }
    });
    el.prompt.addEventListener("input", autoGrow);
    el.prompt.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("file-preview-mask").hidden) { closeFilePreview(); return; }
      if (document.body.classList.contains("settings-open")) return;
      const map = readKeymap();
      if (matchKbd(e, map.newSession)) { e.preventDefault(); newSession(); }
      else if (matchKbd(e, map.settings)) { e.preventDefault(); openSettings(); }
      else if (matchKbd(e, map.search)) { e.preventDefault(); $("btn-search").click(); }
      else if (matchKbd(e, map.files)) { e.preventDefault(); if (!$("btn-files").hidden) $("btn-files").click(); }
      else if (matchKbd(e, map.diff)) { e.preventDefault(); $("btn-diff").click(); }
    });
    $("btn-new").onclick = newSession;
    $("btn-rail-new").onclick = newSession;
    $("btn-collapse").onclick = () => { el.sidebar.hidden = true; el.rail.hidden = false; };
    $("btn-expand").onclick = () => { el.sidebar.hidden = false; el.rail.hidden = true; };
    $("btn-theme").onclick = () => setTheme(state.theme === "dark" ? "light" : "dark");
    $("btn-rail-theme").onclick = $("btn-theme").onclick;
    $("btn-settings").onclick = openSettings;
    $("btn-official").onclick = switchToOfficial;
    $("btn-rail-official").onclick = switchToOfficial;
    $("btn-diff").onclick = () => {
      if (!el.inspector.hidden && state.inspectorView === "diff") closeInspector();
      else openInspector("diff");
    };
    $("btn-files").onclick = () => {
      if (!el.inspector.hidden && state.inspectorView === "files") closeInspector();
      else openInspector("files");
    };
    document.querySelectorAll(".inspector-tab").forEach((b) => {
      b.onclick = () => openInspector(b.dataset.view);
    });
    $("btn-close-inspector").onclick = closeInspector;
    const fileSearch = $("file-tree-search"), fileIgnore = $("file-tree-ignore");
    if (fileIgnore) {
      fileIgnore.value = readFileIgnore().join(",");
      fileIgnore.onchange = () => {
        const rules = fileIgnore.value.split(",").map((s) => s.trim()).filter(Boolean);
        try { localStorage.setItem(FILE_IGNORE_KEY, JSON.stringify(rules)); } catch (_) {}
        if (state.fileSearch) runFileSearch(state.fileSearch); else renderFileTree();
      };
    }
    if (fileSearch) {
      fileSearch.oninput = () => {
        clearTimeout(fileSearchTimer);
        const q = fileSearch.value;
        fileSearchTimer = setTimeout(() => runFileSearch(q), 180);
      };
    }
    $("btn-diff-mode").onclick = () => {
      state.diffMode = state.diffMode === "split" ? "unified" : "split";
      try { localStorage.setItem(LS + ":diffMode", state.diffMode); } catch (_) {}
      renderInspector();
    };
    $("btn-search").onclick = () => {
      el.searchWrap.hidden = !el.searchWrap.hidden;
      if (!el.searchWrap.hidden) el.search.focus();
      else { el.search.value = ""; renderSessions(); }
    };
    const dirSel = $("session-dir-filter");
    if (dirSel) dirSel.onchange = () => { dirFilter = dirSel.value; renderSessions(); };
    el.search.addEventListener("blur", () => {
      if (!el.search.value.trim()) el.searchWrap.hidden = true;
    });
    el.search.addEventListener("input", renderSessions);
    el.workspace.addEventListener("change", async () => {
      state.directory = el.workspace.value;
      state.dirCache.clear();
      if (!el.inspector.hidden && state.inspectorView === "files") loadFileTree();
      persist({ directory: state.directory, activeSession: "" });
      state.activeSession = "";
      renderWorkspaces();
      connectSSE();
      await loadSessions();
      newSession();
    });
    $("btn-add-workspace").onclick = async () => {
      const picked = await pickDirectory();
      if (picked === undefined) {
        // 系统选择器不可用（或纯浏览器调试）：回退手动输入
        el.modalMask.hidden = false; el.dirInput.value = state.directory; el.dirInput.focus();
        return;
      }
      if (picked) await addWorkspace(picked);
    };
    $("btn-modal-cancel").onclick = () => { el.modalMask.hidden = true; };
    $("btn-modal-ok").onclick = async () => {
      await addWorkspace(el.dirInput.value);
    };
    el.dirInput.addEventListener("keydown", (e) => { if (e.key === "Enter") $("btn-modal-ok").click(); });
    $("btn-preview-close").onclick = closeFilePreview;
    $("file-preview-mask").onclick = (e) => { if (e.target.id === "file-preview-mask") closeFilePreview(); };
    $("btn-preview-insert").onclick = () => {
      const p = $("file-preview-title").textContent;
      if (p) el.prompt.value = (el.prompt.value ? el.prompt.value + " " : "") + "@" + p;
      autoGrow(); closeFilePreview(); el.prompt.focus();
    };
    el.thread.addEventListener("click", (e) => {
      const btn = e.target.closest(".part-file-preview");
      if (btn) showFilePreview(btn.dataset.filePath);
    });
    el.threadScroll.addEventListener("scroll", () => {
      state.autoScroll = el.threadScroll.scrollHeight - el.threadScroll.scrollTop - el.threadScroll.clientHeight < 140;
    });
    window.addEventListener("deveco-mode", (e) => { if (e.detail === "official") switchToOfficial(); });
    window.addEventListener("deveco-config-changed", refreshConfig);
    window.addEventListener("deveco-diagnostics", () => {
      const q = new URLSearchParams({ port: String(PORT), theme: state.theme });
      location.href = `diagnostics.html?${q}`;
    });
    window.addEventListener("deveco-prefs-changed", applyPrefs);
    window.addEventListener("deveco-kbd-changed", applyPrefs);
    applyPrefs();
  }

  // 由 Rust 后台线程在后端就绪 / 失败后调用（eval 注入），避免冷启动空等
  let backendReadyHandled = false;
  window.__devecoBackendReady = () => {
    if (backendReadyHandled) return;
    backendReadyHandled = true;
    setHealth(true, "DevEco 在线");
    loadBootstrap();
  };
  window.__devecoBackendFailed = () => {
    setHealth(false, "后端未连接");
    toast("DevEco 服务未就绪，点击左下角状态可重试");
  };
  // 配置端口被占用而自动顺延时，前端 API / SSE / 设置面板统一跟随实际端口
  window.__devecoBackendPortUpdated = (p) => {
    if (!p || p === PORT) return;
    PORT = Number(p);
    BASE = `http://127.0.0.1:${PORT}`;
    const next = new URLSearchParams(location.search);
    next.set("port", String(PORT));
    try { history.replaceState(null, "", location.pathname + "?" + next.toString()); } catch (_) {}
    loadBootstrap();
  };

  function runUrlAction() {
    const action = qs.get("action");
    if (!action) return;
    try {
      const next = new URLSearchParams(location.search);
      next.delete("action");
      history.replaceState(null, "", location.pathname + (next.toString() ? "?" + next.toString() : ""));
    } catch (_) {}
    if (action === "newSession") newSession();
    else if (action === "settings") openSettings();
    else if (action === "search") { el.searchWrap.hidden = false; el.search.focus(); }
    else if (action === "files") openInspector("files");
    else if (action === "diff") openInspector("diff");
  }

  setTheme(state.theme);
  bind();
  loadBootstrap().then(runUrlAction);
  invokeTauri("get_status").then((st) => {
    if (st?.version) {
      const v = $("app-version");
      if (v) v.textContent = "v" + st.version;
    }
  }).catch(() => {});
})();

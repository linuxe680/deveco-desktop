/* DevEco Code · Liquid Glass UI — 直连官方 HTTP/SSE API，无协议翻译 */
(() => {
  "use strict";

  const IS_MAC = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
  const qs = new URLSearchParams(location.search);
  const PORT = Number(qs.get("port") || window.__DEVECO_PORT__ || 4096);
  const BASE = `http://127.0.0.1:${PORT}`;
  const LS = "deveco-glass-v1";
  const PREFS_KEY = LS + ":prefs";
  const initialDir = qs.get("directory") || "";

  // 与 settings-panel.js 共享的偏好（localStorage 同一份 key）
  const PREF_DEFAULTS = {
    showReasoningSummaries: true,
    showFileTree: true,
    showSearch: true,
    showStatus: true,
    showCustomAgents: true,
    showSessionProgressBar: true,
    shellToolPartsExpanded: false,
    editToolPartsExpanded: false,
    releaseNotes: true,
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
    threadScroll: $("thread-scroll"), thread: $("thread"),
    prompt: $("prompt"), send: $("btn-send"), sendIcon: $("send-icon"),
    agent: $("agent-select"), model: $("model-select"),
    health: $("health"), inspector: $("inspector"), inspectorBody: $("inspector-body"),
    diffBtn: $("btn-diff"), diffCount: $("diff-count"),
    modalMask: $("modal-mask"), dirInput: $("dir-input"),
  };

  const state = {
    directory: "",
    sessions: [],
    activeSession: "",
    messages: new Map(),   // messageID -> info
    parts: new Map(),      // messageID -> Map(partID -> part)
    status: new Map(),     // sessionID -> status.type
    permissions: [],
    questions: [],
    diffs: [],
    agents: [],
    agentsRaw: [],
    providers: [],
    models: [],
    configModel: "",
    workspaces: [],
    sse: null,
    renderQueued: false,
    autoScroll: true,
    theme: localStorage.getItem(LS + ":theme") || "dark",
  };

  function persist(obj) {
    try { localStorage.setItem(LS + ":state", JSON.stringify(obj)); } catch (_) {}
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

  function markdown(src) {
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
  function queueRender() {
    if (state.renderQueued) return;
    state.renderQueued = true;
    requestAnimationFrame(() => { state.renderQueued = false; renderThread(); });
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

  function renderSessions() {
    const q = el.search.value.trim().toLowerCase();
    const list = state.sessions
      .filter((s) => !q || titleOf(s).toLowerCase().includes(q) || (s.directory || "").toLowerCase().includes(q))
      .sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0));
    if (!list.length) {
      el.sessionList.innerHTML = `<div class="empty-side">${q ? "没有匹配的会话" : "暂无会话，点上方新建"}</div>`;
      return;
    }
    let html = "", lastGroup = "";
    for (const s of list) {
      const g = groupOf(s.time?.updated);
      if (g !== lastGroup) { html += `<div class="group-label">${g}</div>`; lastGroup = g; }
      const busy = (state.status.get(s.id) || "").type === "busy";
      html += `<button class="session-item ${s.id === state.activeSession ? "active" : ""}" data-sid="${esc(s.id)}">
        <span class="s-dot ${busy ? "busy" : ""}"></span>
        <span class="s-title">${esc(titleOf(s))}</span>
        <span class="s-time">${relTime(s.time?.updated)}</span>
      </button>`;
    }
    el.sessionList.innerHTML = html;
    el.sessionList.querySelectorAll(".session-item").forEach((b) => {
      b.onclick = () => openSession(b.dataset.sid);
    });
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
    if (part.type === "file") return `<div class="part-tool"><summary><span class="t-icon">FILE</span><span class="t-title">${esc(part.filename || part.mime || "附件")}</span></summary></div>`;
    if (part.type === "step-finish") {
      const tok = part.tokens?.total;
      return tok ? `<div class="msg-meta" style="margin-top:6px">${tok} tokens · $${Number(part.cost || 0).toFixed(4)}</div>` : "";
    }
    return "";
  }

  function renderApprovals() {
    let html = "";
    for (const p of state.permissions) {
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
    for (const q of state.questions) {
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

  function renderThread() {
    const sid = state.activeSession;
    const nearBottom = el.threadScroll.scrollHeight - el.threadScroll.scrollTop - el.threadScroll.clientHeight < 140;
    if (state.autoScroll && !nearBottom) state.autoScroll = false;
    const active = state.sessions.find((s) => s.id === sid);
    el.crumbTitle.textContent = active ? titleOf(active) : "新会话";

    const infos = [...state.messages.values()].filter((m) => !sid || m.sessionID === sid)
      .sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0));

    if (!infos.length && !state.permissions.length && !state.questions.length) {
      el.thread.innerHTML = emptyHero();
      el.thread.querySelectorAll(".starter").forEach((b) => {
        b.onclick = () => { el.prompt.value = b.dataset.starter + "："; el.prompt.focus(); };
      });
      el.crumbTitle.textContent = sid ? titleOf(state.sessions.find((s) => s.id === sid) || {}) : "新会话";
      return;
    }

    let html = "";
    for (const info of infos) {
      const parts = [...(state.parts.get(info.id)?.values() || [])];
      const body = parts.map(partHtml).join("");
      const isUser = info.role === "user";
      html += `<div class="msg ${isUser ? "user" : "assistant"}">
        <div class="msg-body">
          <div class="msg-meta">${isUser ? "你" : esc(info.modelID || info.agent || "DevEco Code")} · ${new Date(info.time?.created || Date.now()).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</div>
          <div class="bubble">${body || (isUser ? "" : "…")}</div>
        </div>
      </div>`;
    }
    html += renderApprovals();
    const st = state.status.get(sid);
    if (st && (st.type === "busy" || st.type === "retry")) {
      html += `<div class="thinking"><span class="dots"><i></i><i></i><i></i></span>${st.type === "retry" ? "重试中…" : "DevEco Code 正在工作…"}</div>`;
    }
    el.thread.innerHTML = html;
    bindApprovals();
    if (state.autoScroll) el.threadScroll.scrollTop = el.threadScroll.scrollHeight;
    updateSendButton();
  }

  function bindApprovals() {
    el.thread.querySelectorAll("[data-perm]").forEach((card) => {
      const id = card.dataset.perm;
      card.querySelectorAll("[data-reply]").forEach((b) => {
        b.onclick = async () => {
          try { await post(`/permission/${encodeURIComponent(id)}/reply`, { reply: b.dataset.reply });
            state.permissions = state.permissions.filter((p) => p.id !== id); queueRender();
          } catch (e) { toast(e.message); }
        };
      });
    });
    el.thread.querySelectorAll("[data-question]").forEach((card) => {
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
      prefs.showCustomAgents || (a && a.builtIn !== false && a.source !== "custom"));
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
    renderAgents();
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
  async function loadBootstrap() {
    try {
      const health = await get("/global/health");
      setHealth(!!health?.healthy, health ? `DevEco ${health.version}` : "服务异常");
    } catch (e) { setHealth(false, "后端未连接"); }

    try {
      const [config, providers, agents, projects] = await Promise.all([
        get("/config"), get("/config/providers"), get("/agent"), get("/project")
      ]);
      state.configModel = config?.model || "";
      const ranked = [...(projects || [])]
        .filter((p) => p.worktree)
        .sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0));
      state.workspaces = [...new Set(ranked.map((p) => p.worktree))];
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

    const saved = restore();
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
    await loadSessions();
    if (saved.activeSession && state.sessions.some((s) => s.id === saved.activeSession)) {
      await openSession(saved.activeSession);
    } else if (state.sessions.length) {
      await openSession(state.sessions.sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0))[0].id);
    } else {
      renderThread();
    }
    connectSSE();
  }

  async function loadSessions() {
    if (!state.directory) { state.sessions = []; renderSessions(); return; }
    try {
      state.sessions = (await get("/session?limit=100")) || [];
    } catch (e) { state.sessions = []; }
    renderSessions();
  }

  async function loadMessages(sid) {
    if (!sid) return;
    try {
      const list = (await get(`/session/${encodeURIComponent(sid)}/message`)) || [];
      state.messages.clear();
      state.parts.clear();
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
    state.permissions = [];
    state.questions = [];
    persist({ directory: state.directory, activeSession: sid });
    renderSessions();
    await loadMessages(sid);
    await loadDiff();
  }

  function newSession() {
    state.activeSession = "";
    state.messages.clear();
    state.parts.clear();
    state.permissions = [];
    state.questions = [];
    state.diffs = [];
    persist({ directory: state.directory, activeSession: "" });
    renderSessions();
    renderThread();
    renderInspector();
    el.prompt.focus();
  }

  async function loadDiff() {
    if (!state.activeSession) { state.diffs = []; renderInspector(); return; }
    try { state.diffs = (await get(`/session/${encodeURIComponent(state.activeSession)}/diff`)) || []; }
    catch (_) { state.diffs = []; }
    el.diffCount.hidden = !state.diffs.length;
    el.diffCount.textContent = String(state.diffs.length);
    renderInspector();
  }

  function renderInspector() {
    if (el.inspector.hidden) return;
    if (!state.diffs.length) {
      el.inspectorBody.innerHTML = `<div class="empty-side">当前会话暂无文件变更</div>`;
      return;
    }
    el.inspectorBody.innerHTML = state.diffs.map((d, i) => `<details class="diff-file" ${i === 0 ? "open" : ""}>
      <summary><span class="d-name">${esc(d.file || "未命名文件")}</span>
        <span class="diff-add">+${d.additions || 0}</span><span class="diff-del">−${d.deletions || 0}</span></summary>
      <div class="diff-patch">${esc(d.patch || "（无补丁内容）")}</div>
    </details>`).join("");
  }

  // ---------- SSE ----------
  function connectSSE() {
    if (state.sse) { state.sse.close(); state.sse = null; }
    const url = BASE + "/event?directory=" + encodeURIComponent(state.directory || "");
    const es = new EventSource(url);
    state.sse = es;
    es.onopen = () => setHealth(true, `DevEco ${state.configModel ? "已连接" : "在线"}`);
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
          if (p.info) {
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
            queueRender();
          }
          break;
        case "message.part.removed":
          state.parts.get(p.messageID)?.delete(p.partID); queueRender(); break;
        case "session.status":
          state.status.set(sid, p.status || { type: "idle" });
          renderSessions(); updateSendButton(); queueRender(); break;
        case "session.idle": {
          const wasBusy = isBusy(sid);
          state.status.set(sid, { type: "idle" });
          renderSessions(); updateSendButton();
          if (wasBusy && prefs.notifyAgent) notifyDesktop("DevEco Code", "任务已完成");
          if (sid === state.activeSession) { loadMessages(sid); loadDiff(); }
          break;
        }
        case "session.error": {
          const msg = p.error?.message || "未知错误";
          toast("会话出错：" + msg);
          if (prefs.notifyErrors) notifyDesktop("DevEco Code · 会话出错", msg);
          state.status.set(sid, { type: "idle" }); updateSendButton(); break;
        }
        case "permission.asked":
        case "permission.v2.asked":
          if (p.id) {
            state.permissions.push(p);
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
            state.questions.push(p);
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
          if (sid === state.activeSession && p.diff) { state.diffs = p.diff; renderInspector(); }
          break;
      }
    };
  }

  // ---------- 交互 ----------
  function autoGrow() {
    el.prompt.style.height = "auto";
    el.prompt.style.height = Math.min(el.prompt.scrollHeight, 220) + "px";
  }

  async function send() {
    const text = el.prompt.value.trim();
    if (!text) return;
    if (["busy", "retry"].includes(state.status.get(state.activeSession)?.type)) {
      try { await post(`/session/${encodeURIComponent(state.activeSession)}/abort`); } catch (e) { toast(e.message); }
      return;
    }    if (!state.directory) { toast("请先选择工作目录"); return; }
    el.prompt.value = ""; autoGrow();
    try {
      let sid = state.activeSession;
      if (!sid) {
        const s = await post("/session", { title: short(text, 48) });
        sid = s.id;
        state.activeSession = sid;
        state.sessions.unshift(s);
        state.autoScroll = true;
        persist({ directory: state.directory, activeSession: sid });
        renderSessions();
      }
      const body = { parts: [{ type: "text", text }] };
      const agent = el.agent.value;
      if (agent) body.agent = agent;
      const model = el.model.value;
      if (model && model.includes("\u0000")) {
        const [providerID, modelID] = model.split("\u0000");
        body.model = { providerID, modelID };
      }
      await post(`/session/${encodeURIComponent(sid)}/prompt_async`, body);
      state.status.set(sid, { type: "busy" });
      updateSendButton(); queueRender();
    } catch (e) {
      el.prompt.value = text; autoGrow();
      toast("发送失败：" + e.message);
    }
  }

  function setTheme(t) {
    state.theme = t;
    document.documentElement.dataset.theme = t;
    localStorage.setItem(LS + ":theme", t);
  }
  window.__devecoSetTheme = setTheme;

  async function invokeTauri(cmd, args = {}) {
    if (window.__TAURI_INTERNALS__?.invoke) return window.__TAURI_INTERNALS__.invoke(cmd, args);
    return null;
  }
  async function notifyDesktop(title, body) {
    // 窗口在前台时用户已经能看到，不重复弹系统通知
    if (!document.hidden && document.hasFocus()) return;
    try { await invokeTauri("notify", { title, body }); } catch (_) {}
  }
  // 设置面板已内嵌在当前页面：原地滑入，不跳转、不重载、保留会话状态
  async function openSettings() {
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
        location.href = "diagnostics.html?port=" + PORT;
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
    const kbdNew = $("kbd-new");
    if (kbdNew) kbdNew.textContent = IS_MAC ? "⌘N" : "Ctrl+N";
    el.health.style.cursor = "pointer";
    el.health.title = "点击检查 / 重启 DevEco 服务";
    el.health.onclick = () => { if (!el.health.classList.contains("ok")) restartBackend(); else loadBootstrap(); };

    el.send.onclick = send;
    el.prompt.addEventListener("input", autoGrow);
    el.prompt.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
    });
    document.addEventListener("keydown", (e) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "n") { e.preventDefault(); newSession(); }
      if (mod && e.key === ",") { e.preventDefault(); openSettings(); }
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
      el.inspector.hidden = !el.inspector.hidden;
      el.diffBtn.classList.toggle("on", !el.inspector.hidden);
      if (!el.inspector.hidden) loadDiff();
    };
    $("btn-close-inspector").onclick = () => {
      el.inspector.hidden = true; el.diffBtn.classList.remove("on");
    };
    $("btn-search").onclick = () => {
      el.searchWrap.hidden = !el.searchWrap.hidden;
      if (!el.searchWrap.hidden) el.search.focus();
      else { el.search.value = ""; renderSessions(); }
    };
    el.search.addEventListener("blur", () => {
      if (!el.search.value.trim()) el.searchWrap.hidden = true;
    });
    el.search.addEventListener("input", renderSessions);
    el.workspace.addEventListener("change", async () => {
      state.directory = el.workspace.value;
      persist({ directory: state.directory, activeSession: "" });
      state.activeSession = "";
      renderWorkspaces();
      connectSSE();
      await loadSessions();
      newSession();
    });
    $("btn-add-workspace").onclick = () => {
      el.modalMask.hidden = false; el.dirInput.value = state.directory; el.dirInput.focus();
    };
    $("btn-modal-cancel").onclick = () => { el.modalMask.hidden = true; };
    $("btn-modal-ok").onclick = async () => {
      const dir = el.dirInput.value.trim();
      if (!dir) return;
      if (!state.workspaces.includes(dir)) state.workspaces.push(dir);
      el.modalMask.hidden = true;
      state.directory = dir;
      persist({ directory: dir, activeSession: "" });
      state.activeSession = "";
      renderWorkspaces(); connectSSE(); await loadSessions(); newSession();
    };
    el.dirInput.addEventListener("keydown", (e) => { if (e.key === "Enter") $("btn-modal-ok").click(); });
    el.threadScroll.addEventListener("scroll", () => {
      state.autoScroll = el.threadScroll.scrollHeight - el.threadScroll.scrollTop - el.threadScroll.clientHeight < 140;
    });
    window.addEventListener("deveco-mode", (e) => { if (e.detail === "official") switchToOfficial(); });
    window.addEventListener("deveco-config-changed", () => { loadBootstrap(); });
    window.addEventListener("deveco-diagnostics", () => {
      const q = new URLSearchParams({ port: String(PORT), theme: state.theme });
      location.href = `diagnostics.html?${q}`;
    });
    window.addEventListener("deveco-prefs-changed", applyPrefs);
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

  setTheme(state.theme);
  bind();
  loadBootstrap();
})();

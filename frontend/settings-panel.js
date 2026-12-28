/* DevEco Desktop · 官方 settings-v2 的液态玻璃副本
 * 复制官方「通用 / 快捷键 / 服务器 / 提供商 / 模型」结构与字段，
 * 数据直连官方 /config /config/providers /auth /provider/auth /instance/refresh-config。
 */
(() => {
  "use strict";

  const qs = new URLSearchParams(location.search);
  let PORT = Number(qs.get("port") || 4096);
  let BASE = `http://127.0.0.1:${PORT}`;
  window.__devecoSettingsPortUpdated = (p) => {
    if (!p || p === PORT) return;
    PORT = Number(p);
    BASE = `http://127.0.0.1:${PORT}`;
  };
  const LS = "deveco-glass-v1";
  const PREFS = LS + ":prefs";
  const HIDDEN = LS + ":hiddenModels";
  const KBD_KEY = LS + ":kbd";
  const KBD_DEFAULTS = {
    newSession: "Mod+N",
    settings: "Mod+,",
    search: "Mod+F",
    files: "Mod+E",
    diff: "Mod+D",
  };
  const KBD_LABELS = {
    newSession: "新建会话",
    settings: "打开设置",
    search: "搜索会话",
    files: "显示 / 隐藏文件树",
    diff: "显示 / 隐藏文件变更",
  };
  function readKeymap() {
    try { return { ...KBD_DEFAULTS, ...JSON.parse(localStorage.getItem(KBD_KEY) || "{}") }; }
    catch (_) { return { ...KBD_DEFAULTS }; }
  }
  let keymap = readKeymap();
  let kbdCapture = null;
  let kbdCaptureHandler = null;
  function saveKeymap() {
    localStorage.setItem(KBD_KEY, JSON.stringify(keymap));
    window.dispatchEvent(new CustomEvent("deveco-kbd-changed"));
    invokeTauri("set_keybindings", { keymap }).catch(() => {});
  }
  function formatKbd(spec) {
    return String(spec || "—").split("+").map((p) => {
      if (p === "Mod") return MOD;
      if (p === "Shift") return IS_MAC ? "⇧" : "Shift";
      if (p === "Alt") return IS_MAC ? "⌥" : "Alt";
      return p;
    }).join(IS_MAC ? "" : "+");
  }
  function captureSpec(e) {
    const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
    const parts = [];
    if (e.metaKey || e.ctrlKey) parts.push("Mod");
    if (e.shiftKey) parts.push("Shift");
    if (e.altKey) parts.push("Alt");
    parts.push(key);
    return parts.join("+");
  }
  const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  const MOD = IS_MAC ? "⌘" : "Ctrl";
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const short = (s, n) => (String(s ?? "").length > n ? String(s).slice(0, n - 1) + "…" : String(s ?? ""));

  const TAB_TITLES = {
    general: ["通用", "外观、显示与偏好"],
    shortcuts: ["快捷键", "桌面壳与官方命令"],
    servers: ["服务器", "本地 DevEco 服务与连接"],
    providers: ["提供商", "连接模型服务与 API 密钥"],
    models: ["模型", "已配置 provider 的模型"],
  };

  const defaults = {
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
  let prefs = { ...defaults, ...readJSON(PREFS, {}) };
  let hiddenModels = new Set(readJSON(HIDDEN, []));
  let currentTab = "general";
  let backend = { providers: [], auths: [], authMethods: {}, config: {}, health: null, desktop: null };
  let toastTimer;

  function readJSON(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch (_) { return fallback; }
  }
  function savePrefs() {
    localStorage.setItem(PREFS, JSON.stringify(prefs));
    // 让同页的玻璃界面立即响应偏好变化
    window.dispatchEvent(new CustomEvent("deveco-prefs-changed"));
  }
  function saveHidden() { localStorage.setItem(HIDDEN, JSON.stringify([...hiddenModels])); }
  function notifyConfigChanged() {
    window.dispatchEvent(new CustomEvent("deveco-config-changed"));
    window.dispatchEvent(new CustomEvent("deveco-auth-changed"));
  }

  // 华为账号（HUAWEI ID）OAuth 登录状态：后端通过 /provider/deveco/oauth/authorize 拉起浏览器
  const huaweiAuthState = { busy: false, timer: null, deadline: 0, message: "" };
  const huaweiLoggedIn = () => (backend.auths || []).some((a) => a?.providerID === "deveco" && a?.type === "oauth");
  function stopHuaweiPolling() {
    if (huaweiAuthState.timer) { clearInterval(huaweiAuthState.timer); huaweiAuthState.timer = null; }
    huaweiAuthState.busy = false;
  }
  function renderIfProviders() { if (isOpen() && currentTab === "providers") render(); }
  async function startHuaweiLogin() {
    if (huaweiAuthState.busy) return;
    stopHuaweiPolling();
    huaweiAuthState.busy = true;
    huaweiAuthState.message = "正在拉起浏览器，请在华为账号页面完成授权…";
    renderIfProviders();
    try {
      const res = await api("/provider/deveco/oauth/authorize", "POST", { method: 0, inputs: {} });
      if (res?.method === "code" && res?.url) {
        // 兼容需要手动输入授权码的服务端实现
        const code = prompt("请打开以下链接完成华为账号授权，并粘贴授权码：\n" + res.url);
        if (!code) {
          await api("/provider/deveco/oauth/cancel", "POST", {});
          stopHuaweiPolling();
          huaweiAuthState.message = "已取消授权";
          renderIfProviders();
          return;
        }
        await api("/provider/deveco/oauth/callback", "POST", { method: 0, code });
      } else {
        huaweiAuthState.message = res?.instructions || "正在等待浏览器完成华为账号授权…";
      }
      huaweiAuthState.deadline = Date.now() + 120000;
      huaweiAuthState.timer = setInterval(async () => {
        try {
          const auths = await api("/auth");
          if ((auths || []).some((a) => a?.providerID === "deveco" && a?.type === "oauth")) {
            stopHuaweiPolling();
            huaweiAuthState.message = "华为账号已登录";
            toast("已登录华为账号");
            await refreshBackend();
            notifyConfigChanged();
            renderIfProviders();
            return;
          }
        } catch (_) {}
        if (Date.now() > huaweiAuthState.deadline) {
          stopHuaweiPolling();
          huaweiAuthState.message = "授权超时，可重新点击「使用 HUAWEI ID 登录」";
          renderIfProviders();
        }
      }, 1500);
      renderIfProviders();
    } catch (e) {
      stopHuaweiPolling();
      huaweiAuthState.message = "发起登录失败：" + e.message;
      renderIfProviders();
    }
  }
  async function cancelHuaweiLogin() {
    try { await api("/provider/deveco/oauth/cancel", "POST", {}); } catch (_) {}
    stopHuaweiPolling();
    huaweiAuthState.message = "已取消授权";
    renderIfProviders();
  }
  async function logoutHuawei() {
    if (!confirm("退出华为账号？将移除本地 HUAWEI ID 登录凭据。")) return;
    try {
      await api("/auth/deveco", "DELETE");
      huaweiAuthState.message = "已退出华为账号";
      toast("已退出华为账号");
      notifyConfigChanged();
      await refreshBackend();
      renderIfProviders();
    } catch (e) { toast("退出失败：" + e.message); }
  }

  async function api(path, method = "GET", body) {
    const r = await fetch(BASE + path, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) {
      let msg = `${r.status} ${r.statusText}`;
      try { const j = await r.json(); msg = j?.error?.message || j?.message || msg; } catch (_) {}
      throw new Error(msg);
    }
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  }
  async function invokeTauri(cmd, args = {}) {
    if (window.__TAURI_INTERNALS__?.invoke) return window.__TAURI_INTERNALS__.invoke(cmd, args);
    return null;
  }
  function toast(msg) {
    let el = $("sv2-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "sv2-toast";
      el.className = "sv2-toast glass";
      el.style.cssText = "position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:999;pointer-events:none;padding:9px 18px;border-radius:999px;font-size:12.5px;background:var(--glass-bg-strong);border:1px solid var(--glass-border);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);box-shadow:var(--glass-shadow);color:var(--text);transition:opacity .25s,transform .25s";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.opacity = "1";
    el.style.transform = "translateX(-50%) translateY(0)";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.opacity = "0"; el.style.transform = "translateX(-50%) translateY(8px)"; }, 2800);
  }

  /* ---------- 打开 / 关闭：无页面跳转，纯 CSS 过渡 ---------- */
  function open(tab) {
    const root = $("settings-drawer-root");
    if (!root) return;
    if (tab && TAB_TITLES[tab]) currentTab = tab;
    root.classList.add("open");
    root.setAttribute("aria-hidden", "false");
    document.body.classList.add("settings-open");
    render();
    refreshBackend()
      .then(() => { if (isOpen() && !kbdCapture) render(); })
      .catch(() => {});
  }
  function close() {
    const root = $("settings-drawer-root");
    if (!root) return;
    root.classList.remove("open");
    root.setAttribute("aria-hidden", "true");
    document.body.classList.remove("settings-open");
    window.dispatchEvent(new CustomEvent("deveco-settings-closed"));
  }
  function isOpen() { return $("settings-drawer-root")?.classList.contains("open") || false; }
  function toggle() { isOpen() ? close() : open(); }
  window.__devecoOpenSettings = (tab) => open(tab);
  window.__devecoCloseSettings = close;
  window.__devecoSettingsToggle = toggle;

  /* ---------- 官方 settings-v2 骨架渲染 ---------- */
  function row(title, desc, control) {
    return `<div data-component="settings-v2-row">
      <div data-slot="settings-v2-row-copy">
        <span data-slot="settings-v2-row-title">${title}</span>
        <span data-slot="settings-v2-row-description">${desc}</span>
      </div>
      <div data-slot="settings-v2-row-control">${control}</div>
    </div>`;
  }
  function section(title, body) {
    return `<div class="settings-v2-section"><h3 class="settings-v2-section-title">${title}</h3>
      <div data-component="settings-v2-list">${body}</div></div>`;
  }
  function sw(key) {
    return `<button type="button" class="sv2-switch ${prefs[key] ? "on" : ""}" data-pref="${key}" role="switch" aria-checked="${!!prefs[key]}"></button>`;
  }
  function seg(key, options) {
    return `<div class="sv2-seg" data-seg="${key}">${options.map((o) =>
      `<button type="button" data-value="${esc(o.value)}" class="${prefs[key] === o.value ? "active" : ""}">${esc(o.label)}</button>`
    ).join("")}</div>`;
  }

  function render() {
    if (kbdCaptureHandler) {
      document.removeEventListener("keydown", kbdCaptureHandler, true);
      kbdCaptureHandler = null;
      kbdCapture = null;
    }
    const [title, sub] = TAB_TITLES[currentTab] || ["设置", ""];
    $("settings-tab-title").textContent = title;
    $("settings-tab-sub").textContent = sub;
    document.querySelectorAll(".settings-tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === currentTab));
    $("settings-scroll").scrollTop = 0;
    const content = $("settings-content");
    if (currentTab === "general") content.innerHTML = renderGeneral();
    else if (currentTab === "shortcuts") content.innerHTML = renderShortcuts();
    else if (currentTab === "servers") content.innerHTML = renderServers();
    else if (currentTab === "providers") content.innerHTML = renderProviders();
    else if (currentTab === "models") content.innerHTML = renderModels();
    bindTab();
  }

  /* ---------- 通用 ---------- */
  function renderGeneral() {
    const theme = document.documentElement.dataset.theme || "dark";
    // 界面模式由 get_status 的 ui_mode 决定；localStorage 中不存在 :uiMode 键，
    // 之前读该键导致设置面板永远高亮「液态玻璃」，即使当前停在官方界面。
    const uiMode = backend.desktop?.ui_mode || "glass";
    return `
      <div class="settings-v2-tab-header"><h2 class="settings-v2-tab-title">通用</h2></div>
      <div class="settings-v2-tab-body">
        ${section("外观", `
          ${row("配色方案", "选择液态玻璃跟随深色或浅色主题",
            `<div class="sv2-seg" data-theme-seg><button type="button" data-value="dark" class="${theme === "dark" ? "active" : ""}">深色</button><button type="button" data-value="light" class="${theme === "light" ? "active" : ""}">浅色</button></div>`)}
          ${row("界面模式", "液态玻璃为自研 Codex 布局；官方界面为 DevEco Code 原生 UI",
            `<div class="sv2-seg" data-ui-seg><button type="button" data-value="glass" class="${uiMode === "glass" ? "active" : ""}">液态玻璃</button><button type="button" data-value="official" class="${uiMode === "official" ? "active" : ""}">官方界面</button></div>`)}
          ${row("界面字体", "留空使用系统默认字体栈", `<input class="sv2-input" data-font="uiFont" value="${esc(prefs.uiFont)}" placeholder="System Sans" />`)}
          ${row("代码字体", "留空使用系统等宽字体栈", `<input class="sv2-input" data-font="monoFont" value="${esc(prefs.monoFont)}" placeholder="System Mono" />`)}
        `)}
        ${section("会话与显示", `
          ${row("显示推理摘要", "在时间线中显示模型推理摘要", sw("showReasoningSummaries"))}
          ${row("显示文件树", "在右侧抽屉显示工作区文件树，点击文件可插入 @ 路径引用", sw("showFileTree"))}
          ${row("显示搜索", "在侧栏显示会话搜索", sw("showSearch"))}
          ${row("显示状态栏", "显示底部状态与连接信息", sw("showStatus"))}
          ${row("显示自定义 Agent", "在 Agent 列表中包含自定义 Agent", sw("showCustomAgents"))}
          ${row("显示会话进度条", "智能体工作时在会话顶部显示进度条", sw("showSessionProgressBar"))}
          ${row("隐藏记忆子会话", "隐藏记忆插件自动派生的后台子会话", sw("hideMemorySessions"))}
          ${row("展开 shell 工具部分", "默认展开时间线中的 shell 工具输出", sw("shellToolPartsExpanded"))}
          ${row("展开编辑工具部分", "默认展开 edit、write、patch 工具输出", sw("editToolPartsExpanded"))}
        `)}
        ${section("系统通知", `
          ${row("Agent 完成", "任务完成时发送系统通知", sw("notifyAgent"))}
          ${row("需要权限", "等待授权时发送系统通知", sw("notifyPermissions"))}
          ${row("发生错误", "执行出错时发送系统通知", sw("notifyErrors"))}
        `)}
        ${section("版本", `
          ${row("当前版本", "自动更新通道未接入，升级请重新运行 build.sh 或下载 Release 安装包", `<button class="sv2-btn sm" id="btn-version-info">查看版本</button>`)}
        `)}
      </div>`;
  }

  /* ---------- 快捷键 ---------- */
  function renderShortcuts() {
    const fixed = [
      ["切换液态玻璃界面", `${MOD}+1`],
      ["切换官方界面", `${MOD}+2`],
      ["后端诊断与日志", `${MOD}+Shift+D`],
      ["发送消息", "Enter"],
      ["换行", "Shift+Enter"],
      ["命令面板（官方界面）", `${MOD}+K`],
      ["打开终端（官方界面）", `${MOD}+Shift+T`],
      ["切换侧栏（官方界面）", `${MOD}+B`],
      ["复制会话（官方界面）", `${MOD}+Shift+C`],
    ];
    const custom = Object.keys(KBD_LABELS).map((key) =>
      `<div class="sv2-kbd"><span>${KBD_LABELS[key]}</span><kbd class="sv2-kbd-edit" data-kbd="${key}" title="点击后按下新组合键；Esc 取消，Backspace 清除">${formatKbd(keymap[key])}</kbd></div>`
    ).join("");
    return `
      <div class="settings-v2-tab-header"><h2 class="settings-v2-tab-title">快捷键</h2></div>
      <div class="settings-v2-tab-body">
        <div class="sv2-search"><span>⌕</span><input id="sv2-kbd-filter" type="search" placeholder="搜索快捷键…" autocomplete="off" /></div>
        ${section("自定义（点击按键重新绑定）", `<div class="sv2-kbd-list" id="sv2-kbd-list">${custom}${fixed.map(([k, v]) =>
          `<div class="sv2-kbd"><span>${k}</span><kbd>${v}</kbd></div>`).join("")}</div>`)}
        <p class="sv2-hint">点击上方高亮按键即可录制新组合；Esc 取消，Backspace 清除。官方界面的命令快捷键可在「官方设置 → 快捷键」中自定义。</p>
      </div>`;
  }

  /* ---------- 服务器 ---------- */
  let logTailText = "";
  let logTailLoaded = false;
  let logTailLoading = false;
  async function refreshLogTail() {
    if (logTailLoading) return;
    logTailLoading = true;
    try {
      const t = await invokeTauri("get_log_tail", { maxBytes: 8000 });
      if (typeof t === "string") logTailText = t;
      else if (backend.desktop?.log_tail) logTailText = backend.desktop.log_tail;
    } catch (_) {}
    logTailLoading = false;
    logTailLoaded = true;
    if (isOpen() && currentTab === "servers") {
      const pre = $("sv2-log-tail");
      if (pre) {
        pre.textContent = logTailText || "暂无日志输出";
        pre.scrollTop = pre.scrollHeight;
      }
    }
  }
  function renderServers() {
    const h = backend.health || {};
    const ok = h.healthy !== false;
    const win = /Win/i.test(navigator.platform || navigator.userAgent || "");
    const cfg = win ? "%USERPROFILE%\\.config\\opencode\\opencode.json" : "~/.config/opencode/opencode.json";
    // 与 Rust platform::config_dir() 保持一致：Windows 使用 %APPDATA%\DevEco Code
    const log = backend.desktop?.backend?.log_path
      || (win ? "%APPDATA%\\DevEco Code\\backend.log" : "~/.config/deveco-code-desktop/backend.log");
    return `
      <div class="settings-v2-tab-header"><h2 class="settings-v2-tab-title">服务器</h2></div>
      <div class="settings-v2-tab-body">
        ${section("本地 DevEco 服务", `
          ${row("服务地址", `<code>${esc(BASE)}</code> · ${esc(h.version || "DevEco Code")}`,
            `<span class="sv2-tag ${ok ? "ok" : "err"}">${ok ? "运行中" : "未连接"}</span>`)}
          ${row("配置文件", `<code>${esc(cfg)}</code> 与 <code>${esc(win ? "%USERPROFILE%\\.config\\deveco\\deveco.json" : "~/.config/deveco/deveco.json")}</code>`, "")}
          ${row("后端日志", `<code>${esc(log)}</code>`, "")}
          <div class="sv2-form-actions" style="padding:6px 0 4px">
            <button class="sv2-btn" data-act="diagnostics">后端诊断</button>
            <button class="sv2-btn" data-act="logs">打开日志</button>
            <button class="sv2-btn primary" data-act="restart">重启服务</button>
          </div>
        `)}
        ${section("当前工作区", `
          ${row("项目目录", `<code>${esc(stateDirectory())}</code>`, `<span class="sv2-tag">${esc(h.version ? "v" + h.version : "已连接")}</span>`)}
        `)}
        ${section("后端日志尾部", `
          <pre class="sv2-log-tail" id="sv2-log-tail">${esc(logTailText || "加载中…")}</pre>
          <div class="sv2-form-actions" style="padding:6px 0 4px">
            <button class="sv2-btn sm" data-act="refresh-logs">刷新日志</button>
            <button class="sv2-btn sm" data-act="logs">打开日志文件</button>
            <button class="sv2-btn sm" data-act="export-bundle">一键导出诊断包</button>
          </div>
          <p class="sv2-hint">上游模型服务出错（如 <code>Failed to fetch models.dev</code>）会在此显示，便于判断等待原因。诊断包会自动脱敏密钥与本机用户路径。</p>
        `)}
        <p class="sv2-hint">启动桌面客户端时自动复用或拉起 <code>deveco serve --port ${PORT}</code>，退出时按进程树清理。</p>
      </div>`;
  }
  function stateDirectory() {
    try {
      const st = JSON.parse(localStorage.getItem(LS + ":state") || "{}");
      return st.directory || "—";
    } catch (_) { return "—"; }
  }

  /* ---------- 提供商 ---------- */
  function popularIDs() {
    return ["openai", "anthropic", "deepseek", "google", "openrouter", "moonshotai", "zhipuai",
      "volcengine", "siliconflow", "github-copilot", "amazon-bedrock", "deveco", "magpie"];
  }
  function sourceTag(p, authMap) {
    const a = authMap.get(p.id);
    if (p.source === "env") return "环境";
    if (p.source === "api" || a?.type === "api") return "API Key";
    if (a?.type === "oauth") return "OAuth";
    if (p.source === "config") return "配置";
    if (p.source === "custom") return "自定义";
    return "其他";
  }
  function renderHuaweiAuth() {
    const authed = huaweiLoggedIn();
    const busy = huaweiAuthState.busy;
    return section("华为账号", `
      ${row("HUAWEI ID", "使用华为账号登录 DevEco Code，同步官方服务与模型额度",
        `<span class="sv2-tag ${authed ? "ok" : ""}">${busy ? "等待授权…" : authed ? "已登录" : "未登录"}</span>`)}
      <div class="sv2-form-actions" style="padding:6px 0 4px">
        ${authed
          ? `<button type="button" class="sv2-btn sm danger" data-huawei="logout" ${busy ? "disabled" : ""}>退出华为账号</button>`
          : `<button type="button" class="sv2-btn sm primary" data-huawei="login" ${busy ? "disabled" : ""}>使用 HUAWEI ID 登录</button>`}
        ${busy ? `<button type="button" class="sv2-btn sm" data-huawei="cancel">取消</button>` : ""}
      </div>
      ${huaweiAuthState.message ? `<p class="sv2-hint">${esc(huaweiAuthState.message)}</p>` : ""}
    `);
  }
  function renderProviders() {
    const authMap = new Map((backend.auths || []).map((a) => [a.providerID, a]));
    const connected = backend.providers || [];
    const connectedIDs = new Set(connected.map((p) => p.id));
    const popular = popularIDs().filter((id) => !connectedIDs.has(id) && (backend.authMethods[id] || []).some((m) => m.type === "api"));
    const selOptions = popularIDs().filter((id) => (backend.authMethods[id] || []).some((m) => m.type === "api"))
      .concat(Object.keys(backend.authMethods).filter((id) => !popularIDs().includes(id) && backend.authMethods[id].some((m) => m.type === "api")).sort());
    return `
      <div class="settings-v2-tab-header"><h2 class="settings-v2-tab-title">提供商</h2></div>
      <div class="settings-v2-tab-body">
        ${renderHuaweiAuth()}
        ${section("已连接的提供商", connected.length ? connected.map((p) => {
          const a = authMap.get(p.id);
          const n = Object.keys(p.models || {}).length;
          const removable = a?.removable || p.source === "config" || p.source === "custom";
          return `<div class="settings-v2-provider-row">
            <div>
              <div class="sv2-row-head"><span class="sv2-row-title">${esc(p.name || p.id)}</span><span class="sv2-tag">${esc(sourceTag(p, authMap))}</span></div>
              <div class="sv2-row-sub"><code>${esc(p.id)}</code> · ${n} 个模型${p.options?.apiKey ? ` · Key <code>${esc(short(p.options.apiKey, 14))}</code>` : ""}</div>
            </div>
            <div class="sv2-row-actions">${removable ? `<button class="sv2-btn sm danger" data-disconnect="${esc(p.id)}" data-name="${esc(p.name || p.id)}">断开</button>` : `<span class="sv2-tag">环境变量</span>`}</div>
          </div>`;
        }).join("") : `<div class="sv2-empty">没有已连接的提供商。请在下方添加 API Key。</div>`)}
        ${section("连接提供商", `
          <div class="sv2-form">
            <div class="sv2-form-row"><label for="sv2-auth-id">Provider</label>
              <select class="sv2-select" id="sv2-auth-id">
                ${selOptions.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join("")}
                <option value="__custom__">自定义 providerID…</option>
              </select>
            </div>
            <div class="sv2-form-row" id="sv2-custom-id-row" hidden><label for="sv2-custom-id">Provider ID</label>
              <input class="sv2-input" id="sv2-custom-id" placeholder="例如 openai / deepseek" /></div>
            <div class="sv2-form-row" id="sv2-baseurl-row" hidden><label for="sv2-baseurl">Base URL</label>
              <input class="sv2-input" id="sv2-baseurl" placeholder="https://api.example.com/v1" /></div>
            <div class="sv2-form-row"><label for="sv2-auth-key">API Key</label>
              <input class="sv2-input" id="sv2-auth-key" type="password" placeholder="输入 API Key" autocomplete="off" /></div>
            <div class="sv2-form-actions">
              <button class="sv2-btn" id="sv2-toggle-key">显示</button>
              <button class="sv2-btn primary" id="sv2-save-key">保存并连接</button>
            </div>
          </div>
          <p class="sv2-hint">密钥写入 DevEco Code 本地凭证（<code>/auth</code>），与官方设置共享；自定义 baseURL 与模型清单也可编辑 <code>~/.config/opencode/opencode.json</code>。</p>
        `)}
        ${popular.length ? section("热门提供商", popular.map((id) =>
          `<div class="settings-v2-provider-row"><div><span class="sv2-row-title">${esc(id)}</span></div>
           <div class="sv2-row-actions"><button class="sv2-btn sm" data-pick-provider="${esc(id)}">连接</button></div></div>`
        ).join("")) : ""}
      </div>`;
  }

  /* ---------- 模型 ---------- */
  function allModels() {
    const out = [];
    for (const p of backend.providers) {
      for (const [id, m] of Object.entries(p.models || {})) {
        out.push({ providerID: p.id, providerName: p.name || p.id, id, name: m.name || id, info: m });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  function modelKey(m) { return `${m.providerID}\u0000${m.id}`; }
  function renderModels() {
    const models = allModels();
    const current = backend.config?.model || "";
    const groups = new Map();
    for (const m of models) {
      if (!groups.has(m.providerID)) groups.set(m.providerID, { name: m.providerName, items: [] });
      groups.get(m.providerID).items.push(m);
    }
    return `
      <div class="settings-v2-tab-header"><h2 class="settings-v2-tab-title">模型</h2></div>
      <div class="settings-v2-tab-body">
        <div class="sv2-search"><span>⌕</span><input id="sv2-model-filter" type="search" placeholder="搜索已配置的模型…" autocomplete="off" /></div>
        ${section("默认模型", `
          ${row("会话默认模型", "仅列出已配置 provider 的真实模型；修改立即写入官方配置。官方 API 不支持删除 model 字段，如需恢复默认请手动删除配置文件中的 model 项",
            `<select class="sv2-select" id="sv2-default-model" style="max-width:290px">
              ${models.map((m) => `<option value="${esc(m.providerID + "/" + m.id)}" ${current === m.providerID + "/" + m.id ? "selected" : ""}>${esc(m.providerName)} · ${esc(m.name)}</option>`).join("")}
            </select>`)}
        `)}
        <div id="sv2-model-groups">
          ${groups.size ? [...groups.entries()].map(([pid, g]) =>
            `<div class="settings-v2-section"><h3 class="settings-v2-section-title">${esc(g.name)} <span class="sv2-tag" style="margin-left:6px">${esc(pid)}</span></h3>
              <div data-component="settings-v2-list">${g.items.map((m) =>
                row(esc(m.name), `<code>${esc(m.id)}</code>${m.info?.reasoning ? " · 推理" : ""}${m.info?.limit?.context ? ` · ${Math.round(m.info.limit.context / 1000)}K` : ""}`,
                  `<button type="button" class="sv2-switch ${hiddenModels.has(modelKey(m)) ? "" : "on"}" data-model-toggle="${esc(modelKey(m))}" role="switch"></button>`
                )).join("")}</div></div>`
          ).join("") : `<div class="sv2-empty">尚未配置模型服务。请先在「提供商」中连接 API Key。</div>`}
        </div>
      </div>`;
  }

  /* ---------- 事件绑定 ---------- */
  function bindTab() {
    const content = $("settings-content");
    content.querySelectorAll("[data-pref]").forEach((b) => {
      b.onclick = () => {
        const k = b.dataset.pref;
        prefs[k] = !prefs[k];
        b.classList.toggle("on", prefs[k]);
        b.setAttribute("aria-checked", String(!!prefs[k]));
        savePrefs();
      };
    });
    content.querySelectorAll("[data-theme-seg] button").forEach((b) => {
      b.onclick = () => {
        window.__devecoSetTheme?.(b.dataset.value);
        content.querySelectorAll("[data-theme-seg] button").forEach((x) => x.classList.toggle("active", x === b));
      };
    });
    content.querySelectorAll("[data-ui-seg] button").forEach(async (b) => {
      b.onclick = async () => {
        if (b.dataset.value === "official") {
          close();
          await invokeTauri("switch_ui", { mode: "official" });
          if (!window.__TAURI_INTERNALS__?.invoke) location.href = BASE + "/";
        } else {
          window.__devecoSetTheme?.(document.documentElement.dataset.theme || "dark");
          if (backend.desktop) backend.desktop.ui_mode = "glass";
          content.querySelectorAll("[data-ui-seg] button").forEach((x) => x.classList.toggle("active", x === b));
        }
      };
    });
    content.querySelectorAll("[data-font]").forEach((input) => {
      input.onchange = () => {
        prefs[input.dataset.font] = input.value.trim();
        savePrefs();
        applyFonts();
        invokeTauri("set_font_prefs", { uiFont: prefs.uiFont || null, monoFont: prefs.monoFont || null }).catch(() => {});
      };
    });
    applyFonts();
    const verBtn = $("btn-version-info");
    if (verBtn) verBtn.onclick = async () => {
      const st = await invokeTauri("get_status");
      toast(`DevEco Code v${st?.version || "—"} · 后端 v${backend.health?.version || "—"}`);
    };

    if (currentTab === "shortcuts") {
      const filter = $("sv2-kbd-filter");
      filter.oninput = () => {
        const q = filter.value.trim().toLowerCase();
        $("sv2-kbd-list").querySelectorAll(".sv2-kbd").forEach((el) => {
          el.hidden = !!q && !el.textContent.toLowerCase().includes(q);
        });
      };
      keymap = readKeymap();
      $("settings-content").querySelectorAll("[data-kbd]").forEach((kbd) => {
        kbd.onclick = () => {
          if (kbdCapture) kbdCapture.classList.remove("recording");
          kbdCapture = kbd;
          kbd.classList.add("recording");
          kbd.textContent = "请按键…";
        };
      });
      kbdCaptureHandler = (e) => {
        if (!kbdCapture) return;
        e.preventDefault(); e.stopPropagation();
        if (["Meta", "Control", "Shift", "Alt"].includes(e.key)) return;
        const key = kbdCapture.dataset.kbd;
        if (e.key === "Escape") {
          kbdCapture.textContent = formatKbd(keymap[key]);
        } else if (e.key === "Backspace") {
          delete keymap[key]; saveKeymap();
        } else {
          keymap[key] = captureSpec(e); saveKeymap();
        }
        kbdCapture.classList.remove("recording");
        kbdCapture = null;
        render();
      };
      document.addEventListener("keydown", kbdCaptureHandler, true);
    }
    if (currentTab === "servers") {
      content.querySelectorAll("[data-act]").forEach((b) => {
        b.onclick = async () => {
          const act = b.dataset.act;
          if (act === "restart") {
            toast("正在重启 DevEco 服务…");
            await invokeTauri("restart_backend");
            setTimeout(() => refreshBackend().then(() => { if (isOpen() && !kbdCapture) render(); }).catch(() => {}), 2500);
          } else if (act === "logs") await invokeTauri("open_logs");
          else if (act === "refresh-logs") { logTailLoaded = false; await refreshLogTail(); }
          else if (act === "export-bundle") {
            try {
              let errs = [];
              try { errs = JSON.parse(localStorage.getItem("deveco-glass-v1:errors") || "[]"); } catch (_) {}
              const messages = Array.isArray(errs)
                ? errs.map((e) => `[${new Date(e.t || Date.now()).toLocaleString("zh-CN")}] ${e.kind || "error"}: ${e.message || ""}`)
                : [];
              const path = await invokeTauri("export_diagnostics_bundle", { frontendErrors: messages });
              if (typeof path === "string" && path) toast("诊断包已导出：" + path);
            } catch (e) {
              toast("导出诊断包失败：" + String(e));
            }
          }
          else if (act === "diagnostics") {
            close();
            const q = new URLSearchParams({ port: String(PORT), theme: document.documentElement.dataset.theme || "dark" });
            if (window.__TAURI_INTERNALS__?.invoke) window.dispatchEvent(new CustomEvent("deveco-diagnostics"));
            else location.href = `diagnostics.html?${q}`;
          }
        };
      });
    }
    if (currentTab === "providers") bindProviders();
    if (currentTab === "models") bindModels();
    if (currentTab === "servers" && !logTailLoaded) refreshLogTail();
  }

  function applyFonts() {
    const root = document.documentElement;
    if (prefs.uiFont) root.style.setProperty("--font-sans", `"${prefs.uiFont.replace(/"/g, "")}", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Noto Sans CJK SC", sans-serif`);
    else root.style.removeProperty("--font-sans");
    if (prefs.monoFont) root.style.setProperty("--font-mono", `"${prefs.monoFont.replace(/"/g, "")}", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`);
    else root.style.removeProperty("--font-mono");
  }

  function bindProviders() {
    contentQuery("[data-huawei]").forEach((b) => {
      b.onclick = () => {
        if (b.dataset.huawei === "login") startHuaweiLogin();
        else if (b.dataset.huawei === "logout") logoutHuawei();
        else if (b.dataset.huawei === "cancel") cancelHuaweiLogin();
      };
    });
    const idSel = $("sv2-auth-id");
    const customRow = $("sv2-custom-id-row");
    const baseRow = $("sv2-baseurl-row");
    const updateRows = () => {
      const v = idSel.value;
      customRow.hidden = v !== "__custom__";
      baseRow.hidden = v !== "__custom__";
    };
    idSel.onchange = updateRows;
    updateRows();
    $("sv2-toggle-key").onclick = () => {
      const i = $("sv2-auth-key");
      const show = i.type === "password";
      i.type = show ? "text" : "password";
      $("sv2-toggle-key").textContent = show ? "隐藏" : "显示";
    };
    $("sv2-save-key").onclick = async () => {
      const key = $("sv2-auth-key").value.trim();
      const id = idSel.value === "__custom__" ? $("sv2-custom-id").value.trim() : idSel.value;
      const baseURL = idSel.value === "__custom__" ? $("sv2-baseurl").value.trim() : "";
      if (!id || !key) { toast("请填写 Provider 与 API Key"); return; }
      try {
        if (baseURL) {
          // 服务端 updateGlobal 对 patch 做 mergeDeep，只需提交增量
          await api("/config", "PATCH", {
            provider: { [id]: { npm: "@ai-sdk/openai-compatible", options: { baseURL, apiKey: key }, models: {} } },
          });
        } else {
          await api(`/auth/${encodeURIComponent(id)}`, "PUT", { type: "api", key });
        }
        await api("/instance/refresh-config", "POST");
        $("sv2-auth-key").value = "";
        $("sv2-auth-key").type = "password";
        $("sv2-toggle-key").textContent = "显示";
        toast(`已连接 ${id}`);
        notifyConfigChanged();
        await refreshBackend();
        render();
      } catch (e) { toast("保存失败：" + e.message); }
    };
    contentQuery("[data-pick-provider]").forEach((b) => {
      b.onclick = () => { idSel.value = b.dataset.pickProvider; updateRows(); $("sv2-auth-key").focus(); };
    });
    contentQuery("[data-disconnect]").forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.disconnect;
        if (!confirm(`断开 ${b.dataset.name || id}？将移除本地凭证或禁用该配置 provider。`)) return;
        try {
          const isCustomConfig = (backend.config?.provider?.[id]?.npm) === "@ai-sdk/openai-compatible";
          if (isCustomConfig) {
            const disabled = new Set(backend.config?.disabled_providers || []);
            disabled.add(id);
            await api("/config", "PATCH", { disabled_providers: [...disabled] });
          } else {
            await api(`/auth/${encodeURIComponent(id)}`, "DELETE");
          }
          await api("/instance/refresh-config", "POST");
          toast(`已断开 ${id}`);
          notifyConfigChanged();
          await refreshBackend();
          render();
        } catch (e) { toast("断开失败：" + e.message); }
      };
    });
  }
  function contentQuery(sel) { return $("settings-content").querySelectorAll(sel); }

  function bindModels() {
    const def = $("sv2-default-model");
    if (def) def.onchange = async () => {
      try {
        if (!def.value) return;
        await api("/config", "PATCH", { model: def.value });
        toast(`默认模型已设为 ${def.value}`);
        notifyConfigChanged();
        await refreshBackend();
      } catch (e) { toast("保存失败：" + e.message); }
    };
    $("settings-content").querySelectorAll("[data-model-toggle]").forEach((b) => {
      b.onclick = () => {
        const k = b.dataset.modelToggle;
        if (hiddenModels.has(k)) hiddenModels.delete(k); else hiddenModels.add(k);
        b.classList.toggle("on", !hiddenModels.has(k));
        saveHidden();
        notifyConfigChanged();
      };
    });
    const filter = $("sv2-model-filter");
    filter.oninput = () => {
      const q = filter.value.trim().toLowerCase();
      $("settings-content").querySelectorAll("#sv2-model-groups [data-slot=\"settings-v2-row-copy\"]").forEach((copy) => {
        const r = copy.closest('[data-component="settings-v2-row"]');
        if (r) r.hidden = !!q && !r.textContent.toLowerCase().includes(q);
      });
    };
  }

  async function refreshBackend() {
    const [providers, auths, authMethods, config, health, desktop] = await Promise.all([
      api("/config/providers").catch(() => ({ providers: [] })),
      api("/auth").catch(() => []),
      api("/provider/auth").catch(() => ({})),
      api("/config").catch(() => ({})),
      api("/global/health").catch(() => ({})),
      invokeTauri("get_status").catch(() => null),
    ]);
    backend = {
      providers: providers?.providers || [],
      auths: auths || [],
      authMethods: authMethods || {},
      config: config || {},
      health: health || {},
      desktop: desktop || backend.desktop,
    };
  }

  function bindRoot() {
    document.querySelectorAll(".settings-tab-btn").forEach((b) => { b.onclick = () => { currentTab = b.dataset.tab; render(); }; });
    $("settings-mask").onclick = close;
    $("btn-settings-close").onclick = close;
    $("btn-settings-close-nav").onclick = close;
    $("btn-settings-official").onclick = async () => {
      close();
      await invokeTauri("switch_ui", { mode: "official" });
      if (!window.__TAURI_INTERNALS__?.invoke) location.href = BASE + "/";
    };
    document.addEventListener("keydown", (e) => {
      if (!isOpen() || kbdCapture) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
      if ((e.metaKey || e.ctrlKey) && e.key === ",") { e.preventDefault(); e.stopPropagation(); close(); }
    }, true);
  }

  applyFonts();
  bindRoot();
  if (qs.get("openSettings") === "1") {
    try { history.replaceState(null, "", location.pathname + location.search.replace(/([?&])openSettings=1&?/, "$1").replace(/\?$/, "")); } catch (_) {}
    setTimeout(() => open(qs.get("tab") || "general"), 60);
  }
})();

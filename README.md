# DevEco Code Desktop

DevEco Code 的跨平台原生桌面壳：Tauri 2（Rust）+ 零依赖静态前端，直连官方 `deveco serve` 的 HTTP/SSE 接口，不做任何协议翻译。

支持 macOS 11+、Windows 10/11、Linux（x11 / wayland）。

## 两种界面

| 模式 | 说明 |
| --- | --- |
| 液态玻璃（默认） | 自研 Codex 风格布局，会话列表 / 时间线 / 审批卡片 / 文件变更与文件树抽屉 / 内嵌设置面板，数据全部直连官方 API |
| 官方界面 | 直接加载 `http://127.0.0.1:<port>/` 官方 Web UI，仅注入一层外观样式 |

菜单「界面」或 `Cmd/Ctrl+1` / `Cmd/Ctrl+2` 可随时切换。

## 主要能力

- **后端生命周期**：自动探测已有服务并复用；配置端口被占用时自动顺延到空闲端口并同步给前端，退出时按进程组 / 进程树清理，不会误杀用户自己启动的服务；启动失败会清理残留子进程，日志超过 2MB 自动轮转
- **冷启动不阻塞**：窗口先显示，后端在后台线程就绪后再通知界面刷新或导航
- **单实例**：重复启动会聚焦已有窗口，不会起第二个后端
- **设置面板**：通用 / 快捷键 / 服务器 / 提供商 / 模型五个标签页，直连 `/config`、`/auth`、`/config/providers` 等接口；显示、工具展开、搜索、状态、Agent、进度条、文件树等开关即时生效
- **系统通知**：Agent 完成、需要授权、会话出错时在窗口后台时发送通知（可在设置中开关）
- **工作区文件树**：基于 `/file?path=` 懒加载，点击文件可把 `@路径` 插入输入框；添加工作目录调用系统原生目录选择器
- **可靠的会话视图**：刷新、切换会话、SSE 断线重连后自动恢复待处理审批与提问；消息渲染按消息节点增量更新，流式输出不卡顿；本地打包 `markdown-it` 与 `highlight.js` 支持表格、任务列表、代码块高亮与 diff 逐行着色
- **消息级操作**：悬停消息可一键复制、把提问内容填回输入框重发，或带确认地回滚到该消息
- **快捷键自定义**：设置 → 快捷键可点击录制新建会话、设置、搜索、文件树、变更等组合键；自定义键位持久化到 `settings.json` 并同步到官方界面，按下后立即切回玻璃界面执行对应动作（未自定义时不拦截官方 UI 按键）
- **会话分页**：会话列表支持「加载更多」，按 100 条递增加载，不再被单次上限截断
- **变更对比**：文件变更支持「统一 / 并排」视图切换，带行号与增删着色，并排模式自动加宽抽屉
- **文件内容预览**：文件树与消息附件可预览文本内容（`/file/content`），支持一键把 `@路径` 插入输入框
- **附件发送**：支持拖拽、粘贴截图或选择文件作为附件发送（单文件上限 10MB、最多 5 个），图片附件内联预览
- **字体同步**：设置中的界面字体 / 代码字体持久化到 `settings.json`，并同步覆盖官方界面的字体变量
- **诊断页**：后端启动失败时展示具体错误、针对性提示、平台安装建议、启动命令、日志尾部、原生崩溃日志与前端错误记录，支持一键重试与清除错误
- **HUAWEI ID 登录**：设置 → 提供商 → 华为账号，支持拉起浏览器 OAuth 授权、登录状态显示、取消与退出
- **慢响应可观测**：上游模型超过 8 秒未返回首字时显示等待时长与日志入口；设置 → 服务器可直接查看后端日志尾部、刷新并定位上游错误
- **账号态闭环**：顶栏显示 HUAWEI ID 登录徽章，点击直达登录/账号管理，登录态变更同步刷新并定期与后端校准
- **会话管理**：会话列表支持按目录筛选、本地置顶、重命名（`PATCH /session/{id}`）、导出 Markdown；可通过设置开关决定是否隐藏记忆子会话
- **文件树增强**：支持模糊搜索与自定义忽略规则（如 `node_modules`），快速定位并插入 `@路径`
- **双 UI 外观一致**：深浅色主题、字体与自定义快捷键同步到官方界面，滚动条与视觉风格统一
- **长会话性能**：时间线仅渲染最近 200 条并提示导出完整记录，缓存设上限与 LRU，1000 条消息 + 200 次高频 SSE 增量压测保持平滑
- **一键诊断包**：诊断页与设置 → 服务器均可导出脱敏 zip，含 `manifest.json`、`settings.json`、`backend.log`、`crash.log`、`frontend-errors.txt` 与 `README.txt`；自动脱敏密钥 / Token / 密码 / Cookie / 邮箱 / 本机用户目录
- **安全策略**：显式 CSP 白名单，仅放行本地静态资源、loopback 后端、IPC 与上游模型 HTTPS 连接

## 目录结构

```
deveco-desktop/
├── LICENSE                     # Apache-2.0 许可证
├── THIRD_PARTY_NOTICES.md      # 随包前端库的第三方许可声明
├── CHANGELOG.md                # 更新日志
├── build.sh / build.ps1        # macOS/Linux 与 Windows 构建脚本
├── frontend/                   # 静态前端（无构建步骤）
│   ├── glass.html / glass.css / glass.js        # 液态玻璃界面
│   ├── settings-panel.js / settings-panel.css   # 内嵌设置抽屉
│   ├── diagnostics.html                         # 后端诊断页
│   ├── index.html                               # 官方模式启动页
│   └── vendor/                                 # 本地前端库：markdown-it、highlight.js（MIT / BSD-3）
├── src-tauri/
│   ├── src/
│   │   ├── lib.rs        # 应用入口、窗口、菜单、模式切换、初始化脚本
│   │   ├── backend.rs    # 后端健康探测、启动、日志、优雅关闭
│   │   ├── platform.rs   # 跨平台路径 / PATH / 进程树终止 / 信号清理
│   │   ├── settings.rs   # 设置与窗口几何持久化（原子写）
│   │   ├── diagnostics.rs # 一键诊断包生成与敏感信息脱敏
│   │   └── commands.rs   # 前端可调用的 Tauri 命令
│   ├── capabilities/     # Tauri 权限配置
│   ├── custom-ui.css     # 注入到官方界面的外观层
│   └── tauri.conf.json
├── tests/smoke.py              # 前端 Playwright 冒烟测试（全 mock，无需真实后端）
├── tests/client_selftest.py    # 真实 Tauri 客户端端到端自检
├── tests/single_instance.py    # macOS 单实例唯一性压力测试
├── tests/stress_long_session.py # 1000 条消息 + 200 次 SSE 增量性能压测
└── .github/workflows/build.yml  # CI：质量门禁 + 前端测试 + 四平台构建 + tag 触发 Release 草稿
```

## 快速开始

前置：Node.js 20+、Rust stable、Tauri CLI 2、官方 `deveco` 命令。

```bash
# 1. 安装官方后端（若尚未安装）
npm i -g @deveco/deveco-code
deveco --version

# 2. 安装 Tauri CLI
cargo install tauri-cli --version "^2" --locked

# 3. 本地运行
cd src-tauri && cargo tauri dev

# 4. 构建安装包
./build.sh            # macOS / Linux；加 --no-install 跳过复制到 /Applications
./build.ps1           # Windows

# macOS 11~15 通用安装包（同时含 x86_64 与 arm64，输出 universal .dmg）
./build.sh --target=universal-apple-darwin --bundles=dmg --no-install
```

macOS 11~15 兼容：`tauri.conf.json` 的 `minimumSystemVersion` 与 `MACOSX_DEPLOYMENT_TARGET` 均为 `11.0`，生成的 `.app` 与 `.dmg` 为 universal 二进制（`x86_64` + `arm64`），Intel 与 Apple Silicon 均可直接安装。本地构建的 dmg 使用自签证书签名但未经 Apple 公证；若经浏览器下载带 quarantine 属性，首次打开需右键 →「打开」，正式分发需配置下方 Apple Developer 签名与公证 Secrets。

Linux 需要系统依赖：

```bash
sudo apt-get install -y libwebkit2gtk-4.1-dev build-essential curl wget file \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf
```

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `DEVECO_PORT` | 指定后端端口（默认 `4096`） |
| `DEVECO_BIN` | 指定 `deveco` 可执行文件或所在目录 |
| `DEVECO_UI_MODE` | 启动界面：`glass` / `official` |
| `DEVECO_NODE_BIN` | 指定 Node 可执行文件 |
| `DEVECO_HOME` | 指定 DevEco Studio 目录（未设置时自动探测） |

## 配置与日志位置

| 平台 | 目录 |
| --- | --- |
| macOS / Linux | `~/.config/deveco-code-desktop/` |
| Windows | `%APPDATA%\DevEco Code\` |

其中 `settings.json` 保存界面模式、端口、窗口几何与字体偏好；`backend.log` 是后端输出日志，`crash.log` 记录 Rust 原生层 panic；`diagnostics/` 保存一键导出的脱敏诊断包。

## 开发与检查

```bash
cd src-tauri
cargo fmt --all -- --check
cargo clippy --all-targets -- -D warnings
cargo test --all

# 打包真实客户端
cargo tauri build --bundles app

cd ..
# 前端冒烟测试（需 pip install playwright && playwright install chromium）
python3 tests/smoke.py
# 真实客户端端到端自检（含真实对话框对话，需本机 deveco 后端可用）
python3 tests/client_selftest.py --prompt "请只回复两个字：通过"
# CI 桌面壳自检：不要求真实后端，验证窗口 / IPC / CSP / 权限
python3 tests/client_selftest.py --no-backend
# 自检指定客户端（如 universal .app 内的可执行文件）
python3 tests/client_selftest.py --no-backend --app "src-tauri/target/universal-apple-darwin/release/bundle/macos/DevEco Code.app/Contents/MacOS/deveco-code-desktop"
# macOS 单实例唯一性压力测试
python3 tests/single_instance.py
# 长会话性能压测（1000 条消息 + 200 次 SSE 增量）
python3 tests/stress_long_session.py
```

`client_selftest.py` 会启动打包后的 `.app`，通过 `DEVECO_CLIENT_SELFTEST=1` 采集真实窗口 URL、DOM、IPC 状态、CSP 违规与后端健康度；传入 `--prompt` 时还会先点「新建会话」，在真实输入框发送并等待 SSE 渲染出回复，上游模型波动时自动重试（默认 `--retries 2`，CI 可用 `--allow-slow` 放行超时）。它只清理自己新建的测试会话，并回收本进程启动的后端，退出后写 `selftest.json`；能捕获 mock 测试覆盖不到的 Tauri 权限、CSP 与运行时问题。

CI（`.github/workflows/build.yml`）会在四平台构建前先跑上述 Rust 质量门禁与前端冒烟测试。

## 发布

```bash
git tag v0.2.1
git push origin v0.2.1
```

打 `v*` 标签后，CI 会构建四个平台的安装包，汇总为带 target 前缀的文件并生成 `SHA256SUMS`，再创建一个 GitHub Release **草稿**（不会自动公开发布），确认无误后在 GitHub 页面发布。

### 签名与自动更新（可选）

CI 通过 GitHub Actions Secrets 透传 Tauri 原生签名环境变量，**未配置时自动跳过签名与公证**，不影响未签名构建与 Release 草稿：

| Secret | 用途 |
| --- | --- |
| `APPLE_CERTIFICATE` / `APPLE_CERTIFICATE_PASSWORD` / `APPLE_SIGNING_IDENTITY` | macOS Developer ID 代码签名（base64 `.p12`） |
| `APPLE_API_KEY` / `APPLE_API_ISSUER` / `APPLE_API_KEY_P8` | App Store Connect API 公证（`APPLE_API_KEY_P8` 为 base64 `.p8` 私钥） |
| `APPLE_ID` / `APPLE_PASSWORD` / `APPLE_TEAM_ID` | 公证的另一种认证方式（与 API Key 二选一） |
| `WINDOWS_SIGNING_CERTIFICATE` / `WINDOWS_SIGNING_PASSWORD` | Windows `.pfx` 代码签名（base64） |
| `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Tauri 更新包签名，配置后产物附带 `.sig` 并进入 Release 草稿 |

启用自动更新还需在 `Cargo.toml` 引入 `tauri-plugin-updater`、在 `tauri.conf.json` 配置 `plugins.updater.endpoints` 并部署更新清单；当前仅完成签名与 `.sig` 产物预留。

## 许可证

本项目采用 [Apache-2.0](LICENSE) 许可证。随包分发的前端库许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

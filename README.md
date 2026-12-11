# Basalt Studio

> 本地 **Basalt** 推理引擎的 Windows 桌面管理端:Tauri 2 + Rust 内核 + React 前端。
> 监控、聊天、服务启停、模型管理、引擎升级/首装、桌面速率悬浮窗,一个窗口全管。

> Desktop manager for a local **Basalt** inference engine on Windows: Tauri 2 + Rust core + React frontend.
> Monitoring, chat, service start/stop, model management, engine upgrade / first install, and a desktop rate overlay — all in one window.

![平台](https://img.shields.io/badge/platform-Windows%20x64-0078d6) ![栈](https://img.shields.io/badge/stack-Tauri%202%20%C2%B7%20Rust%20%C2%B7%20React%2018-24c48d)

---

## 它是什么

Basalt 是跑在本地显卡上的 C++ 推理引擎(C++ engine + Python serve 层,OpenAI 兼容 HTTP 接口,默认 `127.0.0.1:8080`)。引擎本身只有命令行和日志——**Basalt Studio 是给这套引擎配的"驾驶舱"**:

- 把 serve 链路当服务管:**一键启动 / 一键停止**(整棵进程树);
- 把引擎内部状态(slots、prefill/生成速率、显存、对话历史)实时画成**卡片与曲线**;
- 直接在桌面上和模型**聊天**(SSE 流式、思考链单独着色);
- 管模型:HF checkpoint **校验 → 转 NVFP4 → 写进配置 → 重启生效**;
- 管引擎:查 GitHub release **一键升级**(带备份与回滚),机器上没装过就**一键首装**;
- 一个置顶的**速率悬浮窗** pill,挂在屏幕角落看 tok/s;
- 路径丢了、换机器了,**设置自愈**自己找回来。

前端不直接碰引擎 HTTP:Rust 内核是唯一的 API 消费者,前端经 IPC 拿快照、收 `studio://` 事件——绕开 WebView 的 CORS 与连接数限制。

## 功能总览

| 模块 | 作用(一句话) | 详见 |
|---|---|---|
| **总览页** | 连接/槽位/prefill/生成速率/显存等状态卡 + 速率曲线 + 日志尾部,开盖即读 | [功能详解 §1](<docs/功能详解.md>) |
| **聊天页** | 多会话聊天:SSE 流式出字、思考链(reasoning)独立通道、中途叫停、按需加载模型 | [功能详解 §2](<docs/功能详解.md>) |
| **服务管理** | `basalt.exe serve --config` 拉起整条引擎链;停止用 `taskkill /T /F` 收整棵树;没装过 Basalt 的机器首装 | [功能详解 §3/§5](<docs/功能详解.md>) |
| **模型管理** | 配置即清单的本地模型列表;推荐目录(HF 外链+实测体积);文件夹校验;NVFP4 转换;写配置重启生效 | [功能详解 §4](<docs/功能详解.md>) |
| **引擎升级** | releases/latest 比对版本;下载→解压→杀根→备份→替换→pip 同步→启动→验证;失败自动回滚 | [功能详解 §5](<docs/功能详解.md>) |
| **速率悬浮窗** | 置顶无边框小 pill:生成 tok/s + prefill 填充条;可拖、记位置、× 隐藏再开不重建 | [功能详解 §6](<docs/功能详解.md>) |
| **设置页** | 地址/端口/config 路径/exe 路径/api-key/悬浮窗开关;路径不存在时自动重找(自愈) | [功能详解 §7](<docs/功能详解.md>) |
| **单实例** | 第二次启动自退,把老窗口捞回前台;全局只开一个 | [功能详解 §8](<docs/功能详解.md>) |
| **托盘 / 关窗** | 主窗 × = 关掉窗口(隐藏,任务栏按钮消失,进程活着);托盘左键/双击捞回;右键菜单或设置页退出 = 杀进程入口 | [功能详解 §10](<docs/功能详解.md>) |
| **安装器** | NSIS 安装包,内嵌 WebView2 bootstrapper;支持静默安装 | [功能详解 §9](<docs/功能详解.md>) |

## 运行架构

```
┌────────────────────────── Basalt Studio.exe ──────────────────────────┐
│  React 前端(总览/聊天/服务/设置 + 悬浮窗 ?win=overlay)                  │
│        ▲ invoke 命令(26 条)          │ studio:// 事件(7 条)           │
│        ▼                            ▼                                │
│  Rust 内核:api / sse 中继 / chat / service / overlay / settings /      │
│            models / modelsrc / update   ← 唯一 HTTP 消费者             │
└───────────────────────────────────┬───────────────────────────────────┘
                                    │ HTTP 127.0.0.1:8080(OpenAI 兼容)
                    ┌───────────────▼───────────────┐
                    │  serve 层(Python, serve.server)│ ← basalt.exe serve --config
                    │  venv python → 系统 python      │    拉起的链路
                    └───────────────┬───────────────┘
                    ┌───────────────▼───────────────┐
                    │  C++ 引擎 basalt.exe --serve    │  NVFP4 权重,显存内推理
                    └───────────────────────────────┘
```

- **启动链**:`basalt.exe serve --config <cfg>` → venv python `-m serve.server` → 监听 8080 → 再拉 C++ 引擎子进程(`basalt.exe --serve --model <abs>`)。
- **数据流**:Rust 内核挂 `/v1/state` 的 SSE 流,逐帧合并成快照推 `studio://state`;聊天流按 ~100ms 批量推 `studio://chat`;悬浮窗不走事件总线,由中继每帧直接 `eval` 推给那个窗口。

## 快速上手

1. **安装**:运行 `Basalt Studio_0.1.0_x64-setup.exe`(NSIS);静默装:`setup.exe /S /D=D:\app\Basalt Studio`。
2. **首次启动**:
   - 机器上**没有 Basalt** → 服务页 ⓪ 卡片一键安装(从 GitHub release 拉,默认装到程序目录 `\basalt`,写探针失败退 `%LOCALAPPDATA%`,中断可续装);
   - 已有 Basalt → 设置页确认 config / exe 路径(填错或换机器会**自愈**重找)。
3. **服务页 → 启动服务**:健康检查翻绿即就绪;总览、聊天、悬浮窗全部活起来。
4. 想挂机看速率:设置页开**速率悬浮窗**,拖到顺眼位置(位置自动记住)。

## 目录结构

```
basaltStudio/
├─ src/                     # React 前端
│  ├─ main.tsx              # 入口:?win=overlay → 悬浮窗分支
│  ├─ App.tsx               # 主窗壳 + 四页导航
│  ├─ pages/                # Overview / Chat / ServicePage / SettingsPage
│  ├─ components/           # StatCard / StatusBar / Sparkline / RateChart /
│  │                        # LogTail / ChatProvider / OverlayWidget
│  └─ lib/                  # api.ts(invoke 封装) / useBasalt.ts / types.ts / format.ts
├─ src-tauri/               # Rust 内核 + 打包
│  ├─ src/lib.rs            # 组装:AppState、25 条 IPC 命令、插件注册
│  ├─ src/{api,sse,chat,service,overlay,settings,models,modelsrc,tray,update}.rs
│  └─ tauri.conf.json       # identifier / 窗口 / NSIS bundle
├─ docs/                    # 本文档簇 + 内部技术文档
├─ scripts/make_icons.py    # 图标生成
└─ index.html / vite.config.ts / tsconfig.json / package.json
```

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/功能详解.md](<docs/功能详解.md>) | 每个功能"是什么 / 解决什么 / 怎么用 / 关键实现",最细的一册 |
| [docs/架构与模块.md](<docs/架构与模块.md>) | 分层、Rust 模块逐个、IPC 命令表、事件表、数据流、持久化位置 |
| [docs/开发指南.md](<docs/开发指南.md>) | 环境、dev/build/打包、静默安装、调试手段、重建纪律、已知小毛病、排查手册 |
| [docs/技术文档.md](<docs/技术文档.md>) | 内部技术文档(立项时的设计稿,§ 编号被代码注释引用) |

## 从源码构建

```powershell
pnpm install                                          # 前端依赖
node node_modules\@tauri-apps\cli\tauri.js dev        # 开发(另开 pnpm dev 跑 vite 1420)

# 发布构建(前端 + Rust + NSIS)
node node_modules\vite\bin\vite.js build
node node_modules\@tauri-apps\cli\tauri.js build --features custom-protocol
# 产物:src-tauri\target\release\bundle\nsis\Basalt Studio_0.1.0_x64-setup.exe
```

`--features custom-protocol` 让 release 版内嵌 `../dist` 资产(不走 devUrl),必加。

## 许可证

[MIT](<LICENSE>)

---

## English

### What it is

**Basalt** is a local-GPU inference engine on Windows: a C++ engine plus a Python serve layer exposing an OpenAI-compatible HTTP API (default `127.0.0.1:8080`). The engine itself is CLI-and-logs only — **Basalt Studio is its cockpit**: manage the serve chain as a service (start / stop the whole process tree), watch engine internals (slots, prefill & generation rates, VRAM, conversation history) as live cards and charts, chat with the model on the desktop (SSE streaming with a separate reasoning channel), manage models (HF checkpoint → validate → convert to NVFP4 → write config → restart), upgrade the engine from GitHub releases (backup + auto-rollback) or first-install it on a bare machine, keep a pinned rate pill on screen, and self-heal lost paths.

The frontend never talks HTTP to the engine directly: the Rust core is the sole API consumer; the UI gets snapshots over IPC and `studio://` events, sidestepping WebView CORS and connection limits.

### Features

| Module | Purpose |
|---|---|
| **Overview** | status cards (connection / slots / prefill / generation / VRAM …), rate charts, log tail |
| **Chat** | multi-session chat: SSE streaming, separate reasoning channel, mid-stream stop, on-demand model load |
| **Service** | one-click start of `basalt.exe serve --config`; stop via `taskkill /T /F` on the whole tree; first-install of Basalt on bare machines |
| **Models** | config-as-manifest local list; recommended catalog (HF links + measured sizes); folder validation; NVFP4 conversion; write-config-and-restart |
| **Engine update** | compare against `releases/latest`; download → unpack → kill root → backup → replace → pip sync → start → verify; rollback on failure |
| **Rate overlay** | pinned borderless pill: generation tok/s + prefill bar; draggable, position remembered, × hides and re-shows without rebuild |
| **Settings** | host / port / config path / exe path / api-key / overlay toggle; path self-heal when targets go missing |
| **Single instance** | a second launch exits itself and brings the old window to front |
| **Tray / close** | × on the main window hides it (window gone, taskbar button gone, process lives); tray click restores; right-click menu / settings Exit kills the process |
| **Installer** | NSIS package with embedded WebView2 bootstrapper; silent install supported |

### Architecture in one paragraph

React frontend ⇄ 26 IPC commands / 7 `studio://` events ⇄ Rust core (api client, SSE relay, chat, service, overlay, settings, models, model sources, updater) ⇄ Basalt serve HTTP. The serve chain is `basalt.exe serve --config` → venv python `-m serve.server` (port 8080) → C++ engine child (`basalt.exe --serve --model`).

### Quick start

1. Run the NSIS setup (silent: `/S /D=<dir>`).
2. First launch: bare machine → the ⓪ card on the Service page installs Basalt from the GitHub release; existing install → confirm paths on Settings (self-heals when wrong).
3. Service page → Start; wait for health to go green.
4. Optional: enable the rate overlay in Settings and drag it wherever you like.

### Build from source

```powershell
pnpm install
node node_modules\@tauri-apps\cli\tauri.js dev        # dev (plus `pnpm dev` for vite on 1420)
node node_modules\vite\bin\vite.js build              # frontend dist
node node_modules\@tauri-apps\cli\tauri.js build --features custom-protocol   # release + NSIS
```

### Docs (Chinese)

[功能详解](<docs/功能详解.md>) · [架构与模块](<docs/架构与模块.md>) · [开发指南](<docs/开发指南.md>) · [技术文档(内部设计稿)](<docs/技术文档.md>)

### License

[MIT](<LICENSE>)
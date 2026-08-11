# SiYuan Desktop — 项目记忆

局域网内自托管 SiYuan Note 的多节点桌面客户端。**已迁移到 Electron（Chromium）**，仅支持 macOS / Windows。
（原 Tauri 2 + Rust 方案 `src-tauri/` 已于 2026-08-11 **彻底删除**，不再保留任何 Tauri 残留。）

## 为什么是 Electron 而非 Tauri
- Tauri 在 macOS 上用 WKWebView（WebKit），运行 SiYuan 兼容性差；用户要求换 Chromium。
- Tauri 在 macOS **无法**切换到 Chromium（不捆绑浏览器引擎）；Windows 上本来就是 WebView2/Chromium。
- 故 macOS 要真用 Chromium，只能迁移 Electron。决策：**纯 Node 后端，不保留 Rust sidecar**。

## 核心架构
- 渲染端用 Electron 自带的 **Chromium**（macOS/Windows 一致）。
- 主进程（Node）起本地反向代理，WebView 永远加载 `http://127.0.0.1:<port>`。
- 后端文件：`electron/main.cjs`(窗口/IPC/托盘/自启)、`electron/proxy.cjs`(http-proxy 转发 HTTP+WS 并注入认证、剥离 CSP/XFO)、`electron/store.cjs`(nodes.json+keytar 钥匙串)、`electron/preload.cjs`(contextBridge 暴露 `window.electronAPI`)。
- 切换节点 = 改 proxy 的 upstream + 主进程 `webContents.send('switch-node')` + 前端重载 iframe（带 `?_=时间戳`）。

## 认证（"打开即解锁"，已对照 siyuan 源码核实，逻辑不变）
- Docker 版 `--accessAuthCode` / `SIYUAN_ACCESS_AUTH_CODE` 作锁屏密码。
- token 模式：注入 `Authorization: Token <token>` → kernel `CheckAuth` 直接授予管理员，**跳过锁屏**。
- authCode 模式：懒 POST `/api/system/loginAuth` 取 `siyuan` cookie 并缓存注入（store.resolveCookie）。
- 凭证存系统钥匙串（keytar，service=`com.siyuan.desktop`，account=node id）；元数据存 `nodes.json`。

## 关键 API / 坑（不变）
- `/api/system/version` → `{code,msg,data:"3.x.x"}`，**data 是字符串**。
- `/api/storage/getRecentDocs`（POST `{}`）→ 字段 `rootID/icon/title`（无 boxID，无法深链，面板仅展示+复制 ID）。
- 后端用 `node-fetch` 并注入 `agent`（`rejectUnauthorized:false`），兼容自签名 https 节点；且 **不依赖全局 fetch**，跨 Electron/Node 版本可用（沙箱里 Electron 二进制曾回落到 Node16 无 fetch）。

## 前端 ↔ 主进程契约
命令名与旧 Tauri 一致（list_nodes / get_active_node_id / upsert_node / delete_node / reorder_nodes /
set_active_node / get_proxy_base / test_node_connection / health_node / recent_docs /
refresh_tray / set_autostart / get_autostart）。
前端通过 `src/electron-api.ts`（原 `src/tauri.ts`，2026-08-11 更名）调 `window.electronAPI.invoke(cmd, args)`，并 `onSwitchNode` / `copyText` / `windowAction`。

## iframe 必须跑桌面模式（带 Node，重要坑，2026-08-11 更正）
- 思源内核 UI 是思源官方的 **Electron 桌面构建**（不是浏览器构建）：其打包文件在启动阶段**无条件**
  `require('electron')`，所以承载它的 iframe/子帧**必须**拥有 Node 能力（桌面模式），否则直接抛
  `Uncaught ReferenceError: require is not defined` 且永不启动。第一版判断「应跑浏览器模式、关掉 Node」是完全
  错误的——那正是 `require is not defined` 回归的根因。
- 因此主窗口固定：`contextIsolation:false, nodeIntegration:true, nodeIntegrationInSubFrames:true,
  webSecurity:true, allowRunningInsecureContent:false, sandbox:false`。注意：`webSecurity:true` 即可消除
  三条 Security Warning，「浏览器模式」并不是消警告的前提，消警告靠的是 `webSecurity:true` + wrapper 自带 CSP meta。
- 桌面模式下思源 UI 会在启动期调用 `siyuan-init`（`POST /api/system/uiproc?pid=...`）与 `siyuan-get`
  （按 `cmd` 返回 `getContentsId`/窗口状态/语言列表等）。这两个启动通道**必须在主进程实现**（见 `main.cjs`
  `registerIpc` 末尾），否则报 `No handler registered`。其余 `siyuan-*` 是用户操作触发的单向 `send`，未注册不报错。
- preload 在 `contextIsolation:false` 下**必须直接 `window.electronAPI = {...}` 赋值**，不能用
  `contextBridge.exposeInMainWorld`（关掉隔离后它不绑定到页面 world，会导致 `window.electronAPI` 为
  `undefined` → 前端抛 "Electron API 不可用"）。这是第三轮修复点。
- 思源的响应 CSP/XFO 由 proxy 剥离（`proxy.cjs` STRIP_RES_HEADERS），wrapper 主窗口 `index.html` 自带 CSP meta。

## 构建 / 运行
- `npm install`（含 electron 二进制下载）。
- `npm run dev`：vite dev server + electron 联调（ELECTRON_DEV=1 + wait-on）。
- `npm run build`：tsc + vite 打包到 `dist/`。
- `npm run dist`：electron-builder 出 `release/`（macOS .dmg / Windows .nsis）。
- 图标：`tools/make_icons.py` 生成到 `electron/assets/`（原输出 `src-tauri/icons/`，随 src-tauri 删除而重定位）；运行期用 `electron/assets/{tray.png,icon.png,icon.icns,icon.ico}`。
- 沙箱无显示器，无法实跑 GUI；验证靠 `npm run build` + `node --check electron/*.cjs`。

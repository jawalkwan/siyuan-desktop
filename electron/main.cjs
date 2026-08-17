// Electron main process: window, local proxy, IPC bridge, tray, and autostart.
// Runs the same feature set as the previous Rust backend, now in Node.
const path = require("path");
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  clipboard,
  nativeImage,
  screen,
} = require("electron");
const AutoLaunch = require("auto-launch");
const { startProxy, toWs } = require("./proxy.cjs");

// Force Electron's UI locale to Simplified Chinese so the system menu bar
// (and any built-in dialogs) render in Chinese regardless of the OS language.
app.commandLine.appendSwitch("lang", "zh-CN");
const { Store, normalizeUrl } = require("./store.cjs");

// node-fetch-backed global fetch (see store.cjs for rationale). Keeps the
// recent_docs call working regardless of the bundled Node version.
const nodeFetch = require("node-fetch");
const https = require("https");
const http = require("http");
const _httpAgent = new http.Agent();
const _httpsAgent = new https.Agent({ rejectUnauthorized: false });
const _fetchAgent = (u) => (u.protocol === "https:" ? _httpsAgent : _httpAgent);
try {
  global.fetch = (url, opts = {}) =>
    nodeFetch(url, Object.assign({}, opts, { agent: _fetchAgent }));
} catch (_) {}

const isDev = !!process.env.ELECTRON_DEV;
const DEV_URL = "http://127.0.0.1:1420";

let mainWindow = null;
let tray = null;
let proxy = null; // { port, setActiveUpstream, getActiveUpstream }
let store = null;
let autoLauncher = null;
let _autostartEnabled = false;

function log(...a) {
  console.log("[siyuan-desktop]", ...a);
}

function createWindow() {
  const isMac = process.platform === "darwin";
  log("[platform] Electron host process.platform =", process.platform, "| isMac =", isMac);
  // Follow SiYuan's own desktop scheme: the wrapper never draws its own
  // titlebar. We always keep the native frame and hide the system title bar
  // (titleBarStyle:"hidden") so the OS-supplied window controls show:
  //   - macOS  : native traffic lights (top-left), visible because frame:true.
  //   - Windows: native min/max/close (top-right) stay under "hidden".
  // SiYuan's own in-app UI (loaded in the iframe) draws/positions its controls
  // on top and drives them via the `siyuan-cmd` bridge below.
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: "SiYuan Desktop",
    frame: true,
    titleBarStyle: "hidden",
    trafficLightPosition: isMac ? { x: 14, y: 14 } : undefined,
    icon: path.join(__dirname, "assets", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      // The SiYuan kernel UI is SiYuan's *desktop* Electron build: its bundle
      // calls `require("electron")` unconditionally at startup, so the iframe
      // MUST run with Node access (desktop mode) or it throws
      // `require is not defined` and never boots. We mirror SiYuan's own
      // desktop config (nodeIntegration + nodeIntegrationInSubFrames +
      // contextIsolation:false) for the subframe. The only channels the UI
      // actually invokes at boot are `siyuan-init` / `siyuan-get`, which we
      // implement in registerIpc(); other desktop-only channels (dialogs,
      // export, new-window, ...) are intentionally not wired for a remote
      // multi-node client. Web security stays ENABLED — only `webSecurity:false`
      // would trigger the Electron Security Warning.
      contextIsolation: false,
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      sandbox: false,
    },
  });

  if (isDev) {
    mainWindow.loadURL(DEV_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  }

  // Close hides to tray instead of quitting (keeps the app running in the tray).
  mainWindow.on("close", (e) => {
    if (!app.isQuiting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

async function setActiveNode(id) {
  const node = store.getNode(id);
  if (!node) throw new Error("节点不存在");
  const base = normalizeUrl(node.url);
  const secret = await store.secretGet(node.id);
  let authHeader = null;
  let cookie = null;
  if (node.auth_mode === "token" && secret) {
    authHeader = ["Authorization", "Token " + secret];
  } else if (node.auth_mode === "authCode" && secret) {
    cookie = await store.resolveCookie(base, secret);
  }
  // id/name ride along so the proxy's connection-failure page can name the node
  // that went offline (and deep-link into its settings).
  proxy.setActiveUpstream({
    id: node.id,
    name: node.name,
    base,
    wsBase: toWs(base),
    authHeader,
    cookie,
  });
  store.setActiveId(id);
  buildTray();
  if (mainWindow) mainWindow.webContents.send("switch-node", id);
}

function buildTray() {
  if (!tray) {
    // Pick the icon resolution to match the current display's scale factor, so
    // the menu-bar tray icon is crisp on Retina (2x) and correct on standard
    // displays (1x). Files: tray.png (22x22 @1x), tray@2x.png (44x44 @2x).
    const scale = (screen.getPrimaryDisplay().scaleFactor || 1) >= 2 ? 2 : 1;
    const trayFile = scale === 2 ? "tray@2x.png" : "tray.png";
    const img = nativeImage.createFromPath(
      path.join(__dirname, "assets", trayFile)
    );
    img.setTemplateImage(true);
    tray = new Tray(img);
    tray.on("click", () => {
      if (!mainWindow) return;
      if (mainWindow.isVisible()) mainWindow.focus();
      else mainWindow.show();
    });
  }
  const nodes = store.listNodes();
  const activeId = store.getActiveId();
  // Push a command to the renderer; the renderer owns node state and opens
  // the matching overlay (NodeManagerModal / RecentDocsPanel).
  const send = (channel, arg) => {
    if (mainWindow && mainWindow.webContents) {
      mainWindow.webContents.send(channel, arg);
    }
  };
  const items = [
    { label: "SiYuan Desktop", enabled: false },
    { type: "separator" },
    {
      label: "添加节点",
      click: () => send("open-node-manager", null),
    },
    ...nodes.map((n) => ({
      label: (n.id === activeId ? "● " : "   ") + n.name,
      click: () =>
        setActiveNode(n.id).catch((e) => log("switch failed:", e.message)),
      submenu: [
        { label: "编辑", click: () => send("open-node-manager", n.id) },
        { label: "删除", click: () => send("delete-node", n.id) },
      ],
    })),
  ];
  if (nodes.length) items.push({ type: "separator" });
  items.push(
    {
      label: "最近文档",
      click: () => send("open-recent"),
    },
    {
      label: "开机自启",
      type: "checkbox",
      checked: _autostartEnabled,
      click: () => {
        _autostartEnabled = !_autostartEnabled;
        if (_autostartEnabled) autoLauncher.enable().catch(() => {});
        else autoLauncher.disable().catch(() => {});
        buildTray();
      },
    },
    {
      label: "显示 / 隐藏窗口",
      click: () => {
        if (!mainWindow) return;
        if (mainWindow.isVisible()) mainWindow.hide();
        else mainWindow.show();
      },
    },
    {
      label: "退出",
      click: () => {
        app.isQuiting = true;
        app.quit();
      },
    }
  );
  tray.setToolTip("SiYuan Desktop");
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function registerIpc() {
  ipcMain.handle("list_nodes", () => store.listNodes());
  ipcMain.handle("get_active_node_id", () => store.getActiveId());
  ipcMain.handle("upsert_node", async (_e, input) => store.upsertNode(input));
  ipcMain.handle("delete_node", async (_e, id) => store.deleteNode(id));
  ipcMain.handle("reorder_nodes", async (_e, ids) => store.reorder(ids));
  ipcMain.handle("set_active_node", async (_e, id) => setActiveNode(id));
  ipcMain.handle("get_proxy_base", () => `http://127.0.0.1:${proxy.port}`);

  // Returns the RAW access-auth-code for the active node, but ONLY when it is in
  // authCode mode. Consumed by the iframe auto-unlock (see proxy.cjs) to fill
  // the lock screen on demand. The secret is read from the system keychain at
  // call time and is NEVER logged or embedded in any page source. For token
  // mode (no lock screen) or when no node is active, we return "" so the iframe
  // simply leaves the lock screen for manual entry.
  ipcMain.handle("get_active_node_secret", async () => {
    const id = store.getActiveId();
    if (!id) {
      log("[auth][ipc] get_active_node_secret: no active node -> empty");
      return "";
    }
    const node = store.getNode(id);
    if (!node || node.auth_mode !== "authCode") {
      log(
        "[auth][ipc] get_active_node_secret: node=" +
          id +
          " mode=" +
          (node && node.auth_mode) +
          " (not authCode -> empty)"
      );
      return "";
    }
    try {
      const s = (await store.secretGet(id)) || "";
      log(
        "[auth][ipc] get_active_node_secret: node=" +
          id +
          " mode=authCode hasSecret=" +
          !!s
      );
      if (!s) {
        // Diagnostic: enumerate the keychain so we can see where (if anywhere)
        // the credential actually lives on this machine. Account names only;
        // never log the secret values.
        try {
          const inv = await store.debugListKeyring();
          log(
            "[auth][ipc] EMPTY secret for activeId=" +
              id +
              " | currentSvcAccounts=" +
              JSON.stringify(inv.current.map((c) => c.account)) +
              " | legacySvcAccounts=" +
              JSON.stringify(inv.legacy.map((c) => c.account)) +
              (inv.error ? " | keytarError=" + inv.error : "")
          );
        } catch (e) {
          log("[auth][ipc] debugListKeyring failed: " + (e && e.message));
        }
      }
      return s;
    } catch (_) {
      return "";
    }
  });

  ipcMain.handle("test_node_connection", async (_e, input) => {
    const base = normalizeUrl(input.url);
    return store.probe(base, input.auth_mode, input.secret || "");
  });

  ipcMain.handle("health_node", async (_e, id) => {
    const n = store.getNode(id);
    if (!n)
      return { ok: false, latency_ms: null, version: null, error: "节点不存在" };
    const secret = await store.secretGet(id);
    return store.probe(normalizeUrl(n.url), n.auth_mode, secret);
  });

  ipcMain.handle("recent_docs", async () => {
    const base = `http://127.0.0.1:${proxy.port}`;
    try {
      const res = await fetch(base + "/api/storage/getRecentDocs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const json = await res.json();
      const docs = Array.isArray(json.data) ? json.data : [];
      return docs.map((d) => ({
        id: d.rootID,
        title: d.title || "(无标题)",
        icon: d.icon || "📄",
      }));
    } catch (e) {
      throw new Error(String(e && e.message ? e.message : e));
    }
  });

  ipcMain.handle("refresh_tray", () => buildTray());

  ipcMain.handle("set_autostart", async (_e, enabled) => {
    try {
      if (enabled) await autoLauncher.enable();
      else await autoLauncher.disable();
    } catch (e) {
      throw new Error("设置开机自启失败: " + e.message);
    }
  });

  ipcMain.handle("get_autostart", async () => {
    try {
      return await autoLauncher.isEnabled();
    } catch (_) {
      return false;
    }
  });

  ipcMain.handle("copy_text", (_e, text) => {
    clipboard.writeText(text || "");
  });

  // --- SiYuan desktop-mode IPC -------------------------------------------
  // The kernel UI bundle is SiYuan's own Electron *desktop* build and invokes
  // these two channels unconditionally at boot (it is not a browser build).
  // We implement the boot-time ones so the UI initialises cleanly. Other
  // desktop-only channels (dialogs, export, new-window, ...) are intentionally
  // left unimplemented for a remote multi-node client.
  ipcMain.handle("siyuan-init", async () => {
    // Mirror SiYuan desktop: notify the kernel that a UI process connected.
    if (proxy && proxy.port) {
      try {
        await fetch(`http://127.0.0.1:${proxy.port}/api/system/uiproc?pid=${process.pid}`, {
          method: "POST",
        });
      } catch (_) {
        /* kernel may ignore; not fatal */
      }
    }
    return undefined;
  });

  ipcMain.handle("siyuan-get", (event, data) => {
    if (!data || typeof data.cmd !== "string") return undefined;
    switch (data.cmd) {
      case "getContentsId":
        return event.sender.id;
      case "isAlwaysOnTop":
        return false;
      case "isFullScreen":
        return mainWindow ? mainWindow.isFullScreen() : false;
      case "isMaximized":
        return mainWindow ? mainWindow.isMaximized() : false;
      case "availableSpellCheckerLanguages":
        return [];
      case "getMicrophone":
        return "not-determined";
      case "clipboardRead":
        return "";
      default:
        return undefined;
    }
  });

  // --- SiYuan's own window controls (iframe UI) ---------------------------
  // SiYuan's desktop UI (loaded in the iframe) sends these via
  // ipcRenderer.send(Constants.SIYUAN_CMD, cmd) — mirroring its own desktop
  // build. We map them onto our single window. `close` hides to tray to match
  // the existing close behaviour; `siyuan-first-quit` is its desktop close path.
  ipcMain.on("siyuan-cmd", (event, data) => {
    if (!mainWindow) return;
    // SiYuan sends either a bare string ("minimize") or an object
    // { cmd, ... } (e.g. { cmd:"setTrafficLightPosition", zoom, position }).
    // Normalize so both forms work.
    const cmd = typeof data === "string" ? data : data && data.cmd;
    if (cmd === "setTrafficLightPosition") {
      // Move the native macOS traffic lights so they track SiYuan's UI zoom /
      // toolbar state. See SiYuan app/src/layout/topBar.ts sendTrafficLightPosition:
      // it posts a SIZE_ZOOM-mapped position whenever zoom or the toolbar toggle
      // changes. The window.html sub-window special-case (+5*zoom) from SiYuan
      // does not apply here because the wrapper loads SiYuan's main app, not
      // window.html.
      const pos = data && data.position;
      if (pos && typeof mainWindow.setWindowButtonPosition === "function") {
        mainWindow.setWindowButtonPosition(pos);
      }
      return;
    }
    if (cmd === "minimize") {
      mainWindow.minimize();
    } else if (cmd === "maximize") {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    } else if (cmd === "restore") {
      mainWindow.unmaximize();
    } else if (cmd === "close") {
      mainWindow.hide();
    } else {
      log("unhandled siyuan-cmd:", cmd);
    }
  });

  ipcMain.on("siyuan-first-quit", () => {
    if (mainWindow) mainWindow.hide();
  });

  // --- Requests coming FROM inside the SiYuan iframe -------------------------
  // Two senders live in that frame: the injected dock item (see proxy.cjs) and
  // the connection-failure interstitial (see status-page.cjs). Both can only
  // reach the main process, so we forward to the renderer, which owns the
  // overlays and the iframe element.
  const toRenderer = (channel, arg) => {
    if (mainWindow && mainWindow.webContents) {
      mainWindow.webContents.send(channel, arg);
    }
  };

  ipcMain.on("open_node_manager", (_e, nodeId) =>
    toRenderer("open-node-manager", nodeId == null ? null : nodeId)
  );
  ipcMain.on("open_switch_palette", () => toRenderer("open-switch-palette"));
  ipcMain.on("reload_frame", () => toRenderer("reload-frame"));
}

// Build a fully-Chinese application menu so the macOS system menu bar reads in
// Chinese. Edit actions are wired via webContents.* (not macOS roles) so their
// labels are never overridden by the OS locale.
function buildAppMenu() {
  const wc = () =>
    mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
  const edit = (fn) => () => {
    const w = wc();
    if (w) fn(w);
  };
  const template = [
    {
      label: "SiYuan Desktop",
      submenu: [
        { label: "关于 SiYuan Desktop", role: "about" },
        { type: "separator" },
        { label: "隐藏 SiYuan Desktop", role: "hide" },
        { label: "隐藏其他", role: "hideOthers" },
        { label: "全部显示", role: "unhide" },
        { type: "separator" },
        { label: "退出 SiYuan Desktop", accelerator: "CmdOrCtrl+Q", click: () => { app.isQuiting = true; app.quit(); } },
      ],
    },
    {
      label: "文件",
      submenu: [{ label: "关闭窗口", role: "close" }],
    },
    {
      label: "编辑",
      submenu: [
        { label: "撤销", click: edit((w) => w.undo()), accelerator: "CmdOrCtrl+Z" },
        { label: "重做", click: edit((w) => w.redo()), accelerator: "Shift+CmdOrCtrl+Z" },
        { type: "separator" },
        { label: "剪切", click: edit((w) => w.cut()), accelerator: "CmdOrCtrl+X" },
        { label: "复制", click: edit((w) => w.copy()), accelerator: "CmdOrCtrl+C" },
        { label: "粘贴", click: edit((w) => w.paste()), accelerator: "CmdOrCtrl+V" },
        { type: "separator" },
        { label: "全选", click: edit((w) => w.selectAll()), accelerator: "CmdOrCtrl+A" },
      ],
    },
    {
      label: "视图",
      submenu: [
        { label: "重新加载", role: "reload" },
        { label: "强制重新加载", role: "forceReload" },
        { label: "开发者工具", role: "toggleDevTools", accelerator: "F12" },
        { type: "separator" },
        { label: "实际大小", role: "resetZoom" },
        { label: "放大", role: "zoomIn" },
        { label: "缩小", role: "zoomOut" },
        { type: "separator" },
        { label: "切换全屏", role: "togglefullscreen" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { label: "最小化", role: "minimize" },
        { label: "关闭", role: "close" },
        { type: "separator" },
        { label: "全部置于顶层", role: "front" },
      ],
    },
    {
      label: "帮助",
      submenu: [{ label: "关于 SiYuan Desktop", role: "about" }],
    },
  ];
  return Menu.buildFromTemplate(template);
}

app.whenReady().then(async () => {
  // Lock the menu-bar app name to "SiYuan Desktop" in every launch mode.
  app.setName("SiYuan Desktop");
  Menu.setApplicationMenu(buildAppMenu());
  store = new Store(app.getPath("userData"));
  await store.migrateKeyring();
  autoLauncher = new AutoLaunch({
    name: "SiYuan Desktop",
    path: process.execPath,
  });
  autoLauncher
    .isEnabled()
    .then((v) => {
      _autostartEnabled = !!v;
    })
    .catch(() => {});
  // Proactively refresh the SiYuan session cookie when the kernel rejects our
  // injected credential with 401 (e.g. the session cookie rotated after a
  // kernel restart). Only meaningful for authCode mode — token mode cannot be
  // refreshed (the UI would skip the lock screen anyway). Returns the new
  // cookie, or null when there is nothing to refresh. The proxy debounces the
  // calls so a wrong/rotated secret can never cause a tight retry loop.
  const onUnauthorized = async (base) => {
    const id = store.getActiveId();
    if (!id) {
      log("[auth][401] onUnauthorized: no active node -> skip");
      return null;
    }
    const node = store.getNode(id);
    if (!node || node.auth_mode !== "authCode") {
      log(
        "[auth][401] onUnauthorized: node=" +
          id +
          " mode=" +
          (node && node.auth_mode) +
          " -> skip"
      );
      return null;
    }
    try {
      const secret = await store.secretGet(id);
      if (!secret) {
        log("[auth][401] onUnauthorized: no secret stored -> skip");
        return null;
      }
      const cookie = await store.resolveCookie(base, secret);
      log("[auth][401] onUnauthorized: refreshed=" + !!cookie + " base=" + base);
      return cookie || null;
    } catch (e) {
      log(
        "[auth][401] onUnauthorized: error " + (e && e.message ? e.message : e)
      );
      return null;
    }
  };
  proxy = await startProxy(log, { onUnauthorized });
  registerIpc();
  createWindow();
  buildTray();

  const activeId = store.getActiveId();
  if (activeId) {
    setActiveNode(activeId).catch((e) =>
      log("restore active node failed:", e.message)
    );
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else if (mainWindow) mainWindow.show();
  });
});

// Make every OS-initiated quit (dock icon right-click "退出", Cmd+Q, system
// shutdown, ...) actually terminate the app. Electron does NOT set
// app.isQuiting for the dock "退出" path, so without this the close-to-tray
// handler below just hides the window and aborts the quit, leaving the app
// running. `before-quit` fires for all real quit paths but never for a plain
// window close, so the close-hides-to-tray behaviour is preserved.
app.on("before-quit", () => {
  app.isQuiting = true;
});

// Stay alive in the tray when all windows are closed.
app.on("window-all-closed", () => {
  /* no-op: keep running in tray */
});

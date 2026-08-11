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
} = require("electron");
const AutoLaunch = require("auto-launch");
const { startProxy, toWs } = require("./proxy.cjs");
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

function log(...a) {
  console.log("[siyuan-desktop]", ...a);
}

function createWindow() {
  const isMac = process.platform === "darwin";
  // Opt into SiYuan's own in-app titlebar (Goal 3). Gated behind SIYUAN_USE_TITLEBAR=1
  // so the default UX is unchanged.
  // Platform nuance (verified in siyuan source): SiYuan only DRAWS its own
  // min/max/close controls when system.os !== "darwin" — on macOS it relies on the
  // native traffic lights. So the frameless "SiYuan-draws-controls" mode is only
  // valid on Windows. On macOS we ALWAYS keep frame:false + titleBarStyle:"hidden"
  // (native traffic lights), and the renderer simply drops our wrapper chrome when
  // the flag is on. Going frameless on macOS would otherwise leave NO window controls.
  const useSiyuanTitlebar = process.env.SIYUAN_USE_TITLEBAR === "1";
  const siyuanDrawsControls = useSiyuanTitlebar && !isMac;
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: "SiYuan Desktop",
    // Frameless only where SiYuan supplies its own controls (Windows). On macOS we
    // keep frame:false + titleBarStyle:"hidden" so the native traffic lights show.
    frame: siyuanDrawsControls ? false : !isMac,
    titleBarStyle: isMac && !siyuanDrawsControls ? "hidden" : undefined,
    trafficLightPosition: isMac && !siyuanDrawsControls ? { x: 14, y: 14 } : undefined,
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
  proxy.setActiveUpstream({ base, wsBase: toWs(base), authHeader, cookie });
  store.setActiveId(id);
  buildTray();
  if (mainWindow) mainWindow.webContents.send("switch-node", id);
}

function buildTray() {
  if (!tray) {
    const img = nativeImage.createFromPath(
      path.join(__dirname, "assets", "tray.png")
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
  const items = [
    { label: "SiYuan Desktop", enabled: false },
    { type: "separator" },
    ...nodes.map((n) => ({
      label: (n.id === activeId ? "● " : "   ") + n.name,
      click: () =>
        setActiveNode(n.id).catch((e) => log("switch failed:", e.message)),
    })),
  ];
  if (nodes.length) items.push({ type: "separator" });
  items.push(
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

  ipcMain.handle("window_action", (_e, action) => {
    if (!mainWindow) return;
    if (action === "minimize") mainWindow.minimize();
    else if (action === "close") mainWindow.hide();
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

  // --- SiYuan's own titlebar window controls (Goal 3) ---------------------
  // SiYuan's desktop UI sends these via ipcRenderer.send(Constants.SIYUAN_CMD,
  // cmd). We map them onto our single window. `close` hides to tray to match
  // the existing close behaviour; `siyuan-first-quit` is its desktop close path.
  ipcMain.on("siyuan-cmd", (_e, cmd) => {
    if (!mainWindow) return;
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
}

app.whenReady().then(async () => {
  store = new Store(app.getPath("userData"));
  autoLauncher = new AutoLaunch({
    name: "SiYuan Desktop",
    path: process.execPath,
  });
  proxy = await startProxy(log);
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

// Stay alive in the tray when all windows are closed.
app.on("window-all-closed", () => {
  /* no-op: keep running in tray */
});

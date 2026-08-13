// Local reverse proxy that the Electron renderer (and its SiYuan iframe) talks
// to. It forwards to the currently selected SiYuan node, injects auth, and
// strips the headers that would otherwise block embedding SiYuan in an iframe.
//
// New: it also injects a small bootstrap into SiYuan's HTML so the iframe can
//   (1) learn the CLIENT platform (Goal 1) and
//   (2) inject a node-management entry into SiYuan's left dock (Goal 2).
// To keep response rewriting safe we force upstream responses to be sent
// uncompressed (Accept-Encoding: identity) so the HTML/JSON bodies are plain
// text we can tail-modify.
const http = require("http");
const httpProxy = require("http-proxy");
const os = require("os");
const {
  renderOfflinePage,
  renderNoNodePage,
  renderOfflineJson,
  diagnose,
} = require("./status-page.cjs");

const STRIP_RES_HEADERS = [
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
];

// Platform of the CLIENT (this Electron app), not the remote kernel.
//
// IMPORTANT: SiYuan's kernel reports system.os via runtime.GOOS, i.e. the
// strings "windows" | "darwin" | "linux" (confirmed in kernel/conf/system.go).
// SiYuan's UI branches on exactly those values, e.g.
//   `"windows" === window.siyuan.config.system.os`   (app/src/boot/onGetConfig.ts)
// But Node's process.platform returns "win32" on Windows, NOT "windows".
// We therefore map win32 -> windows so the override actually matches the
// strings SiYuan tests against (otherwise the window controls render wrong on
// Windows). darwin/linux already equal runtime.GOOS, so they pass through.
function clientToSiYuanOS(p) {
  if (p === "win32" || p === "win64") return "windows";
  return p;
}

const CLIENT_INFO = {
  os: clientToSiYuanOS(process.platform),
  arch: process.arch,
  platform: clientToSiYuanOS(process.platform),
  release: os.release(),
};

// Inject the in-SiYuan node switcher? Disable with SIYUAN_INJECT_NODE_SWITCH=0.
const ENABLE_NODE_SWITCH = process.env.SIYUAN_INJECT_NODE_SWITCH !== "0";

// Runs INSIDE SiYuan's iframe. The iframe has Node access (nodeIntegrationIn-
// SubFrames + contextIsolation:false), so require('electron') works and we can
// talk to our main process over ipcRenderer directly.
function injectedBootstrap(CLIENT, ENABLE_NODE_SWITCH, AUTH_RESOLVED) {
  "use strict";
  try { window.__SIYUAN_CLIENT__ = CLIENT; } catch (e) {}

  // --- Goal 1: make SiYuan believe it runs on the CLIENT os, not the kernel's
  // server os. SiYuan reads window.siyuan.config.system.os to decide which
  // window controls / platform css to render, and that value comes from the
  // remote kernel's getConf. We rewrite it at the fetch layer. ---
  try {
    var origFetch = window.fetch ? window.fetch.bind(window) : null;
    if (origFetch) {
      window.fetch = function (input, init) {
        return origFetch(input, init).then(function (resp) {
          var url = typeof input === "string" ? input : (input && input.url) || "";
          if (url.indexOf("getConf") !== -1 && resp && typeof resp.json === "function") {
            return resp.clone().json().then(function (data) {
              try {
                // getConf returns { data: { conf: { system } } }; SiYuan sets
                // window.siyuan.config = response.data.conf, so the OS is at
                // data.data.conf.system.os.
                if (data && data.data && data.data.conf && data.data.conf.system) {
                  var origOs = data.data.conf.system.os;
                  console.log("[siyuan-desktop][iframe] getConf system.os:",
                    origOs, "-> override to client OS:", CLIENT.os);
                  data.data.conf.system.os = CLIENT.os;
                  if (CLIENT.platform) data.data.conf.system.platform = CLIENT.platform;
                  // Force getBackend() to take the `os` branch (desktop client),
                  // otherwise a kernel in docker/ios/etc. reports its container
                  // type and the macOS traffic lights never appear.
                  data.data.conf.system.container = "";
                  // Hide the access-auth-code lock screen: the wrapper already
                  // holds a valid credential (siyuan cookie / API token), so the
                  // kernel's CheckAuth passes on every request — the UI must not
                  // render the lock screen. Without a credential we leave it so
                  // the user can unlock manually.
                  if (AUTH_RESOLVED && data.data.conf.system.accessAuthCode !== undefined) {
                    console.log("[siyuan-desktop][iframe] getConf accessAuthCode cleared (credential held)");
                    data.data.conf.system.accessAuthCode = "";
                  }
                }
              } catch (e) {}
              try {
                var blob = new Blob([JSON.stringify(data)], { type: "application/json" });
                return new Response(blob, { status: resp.status, headers: resp.headers });
              } catch (e) {
                return resp;
              }
            }).catch(function () { return resp; });
          }
          return resp;
        });
      };
    }
  } catch (e) {}

  // --- Goal 2: a node-management entry injected into SiYuan's LEFT DOCK. ---
  // We add a `dock__item` (styled like SiYuan's own dock icons) to `#dockLeft`
  // so the user can open the node manager from inside SiYuan. Clicking it asks
  // our main process to open the node-management popup in the wrapper layer.
  // This replaces the old bottom-right floating switcher.
  if (!ENABLE_NODE_SWITCH) return;
  try {
    var electron = require("electron");
    var ipc = electron && electron.ipcRenderer;
    if (!ipc) return;

    // Inject (or re-inject) our dock icon among SiYuan's own dock items.
    function ensureDockItem() {
      var dock = document.getElementById("dockLeft");
      if (!dock) return false; // dock not built yet
      if (document.getElementById("siyuan-desktop-dock")) return true; // already there

      // SiYuan's left dock has two `.dock__items` groups: a top group and a
      // bottom group. We target the bottom group (the second one).
      var groups = dock.querySelectorAll(".dock__items");
      var items = groups.length > 1 ? groups[groups.length - 1] : groups[0] || dock;
      var item = document.createElement("div");
      item.id = "siyuan-desktop-dock";
      // Mirror SiYuan's dock item markup so it inherits the same styling.
      item.className = "dock__item b3-tooltips b3-tooltips__e";
      item.setAttribute("data-type", "siyuanDesktopNodes");
      item.setAttribute("aria-label", "节点管理");
      item.innerHTML =
        '<svg class="svg" viewBox="0 0 24 24" width="16" height="16" fill="currentColor">' +
        '<rect x="3" y="4" width="18" height="6.5" rx="2"></rect>' +
        '<rect x="3" y="13.5" width="18" height="6.5" rx="2"></rect>' +
        '<circle cx="7" cy="7.25" r="1.1" fill="var(--b3-theme-background, #fff)"></circle>' +
        '<circle cx="7" cy="16.75" r="1.1" fill="var(--b3-theme-background, #fff)"></circle>' +
        "</svg>";

      // Place it as the first item of the bottom group.
      items.insertBefore(item, items.firstChild);
      return true;
    }

    // Intercept clicks on our dock icon as early as possible (document capture)
    // so SiYuan's own dock handlers never treat our unknown data-type as a
    // panel toggle.
    document.addEventListener(
      "click",
      function (e) {
        var t = e.target;
        var hit = t && t.closest ? t.closest("#siyuan-desktop-dock") : null;
        if (!hit) return;
        e.stopPropagation();
        e.preventDefault();
        e.stopImmediatePropagation();
        try {
          ipc.send("open_node_manager");
        } catch (err) {
          console.error("[siyuan-desktop] open_node_manager failed", err);
        }
      },
      true
    );

    // (Re)inject if SiYuan builds the dock late or rebuilds it on layout change.
    function tick() {
      ensureDockItem();
    }
    tick();
    setInterval(tick, 1000);
  } catch (e) {}
}

function toWs(base) {
  return base.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
}

function startProxy(logger) {
  let upstream = null;

  const proxy = httpProxy.createProxyServer({
    ws: true,
    changeOrigin: true,
    secure: false,
    // We handle responses ourselves so we can inject into HTML / rewrite JSON.
    selfHandleResponse: true,
  });

  const injectAuth = (outReq) => {
    if (!upstream) return;
    // Ask the upstream for uncompressed bodies so we can rewrite them safely.
    outReq.setHeader("Accept-Encoding", "identity");
    if (upstream.authHeader) {
      outReq.setHeader(upstream.authHeader[0], upstream.authHeader[1]);
    }
    if (upstream.cookie) {
      outReq.setHeader("Cookie", upstream.cookie);
    }
  };

  proxy.on("proxyReq", (pReq) => injectAuth(pReq));
  proxy.on("proxyReqWs", (pReq) => injectAuth(pReq));

  proxy.on("proxyRes", (pRes, req, res) => {
    const ct = (pRes.headers && pRes.headers["content-type"]) || "";
    const url = req.url || "";
    const isHtml = ct.indexOf("text/html") !== -1;
    const isGetConf =
      ct.indexOf("application/json") !== -1 && url.indexOf("getConf") !== -1;

    if (!isHtml && !isGetConf) {
      // Pass through untouched, but we MUST still copy the upstream headers
      // (Content-Type etc.) — with selfHandleResponse:true http-proxy does not
      // write them for us, and pRes.pipe(res) alone yields an empty Content-Type,
      // which makes browsers reject ES module scripts ("Strict MIME type checking").
      const headers = Object.assign({}, pRes.headers);
      for (const h of STRIP_RES_HEADERS) delete headers[h];
      delete headers["content-length"];
      res.writeHead(pRes.statusCode || 200, headers);
      pRes.pipe(res);
      return;
    }

    const chunks = [];
    pRes.on("data", (c) => chunks.push(c));
    pRes.on("end", () => {
      try {
        let buf = Buffer.concat(chunks);
        if (isHtml) {
          buf = Buffer.from(injectHtml(buf.toString("utf8")));
        } else if (isGetConf) {
          buf = Buffer.from(rewriteGetConf(buf.toString("utf8")));
        }
        const headers = Object.assign({}, pRes.headers);
        for (const h of STRIP_RES_HEADERS) delete headers[h];
        delete headers["content-length"];
        delete headers["transfer-encoding"];
        res.writeHead(pRes.statusCode || 200, headers);
        res.end(buf);
      } catch (err) {
        logger && logger("proxy inject error: " + err.message);
        try {
          res.writeHead(pRes.statusCode || 200, pRes.headers);
          res.end(Buffer.concat(chunks));
        } catch (_) {}
      }
    });
  });

  // A failed request is either the iframe's top-level navigation (serve the
  // interstitial page) or one of SiYuan's own API calls (serve SiYuan's
  // {code,msg,data} envelope, so its UI shows a normal error instead of trying
  // to parse an HTML document).
  const wantsHtml = (req) => {
    const url = (req && req.url) || "";
    if (url.indexOf("/api/") === 0) return false;
    const accept =
      ((req && req.headers && req.headers.accept) || "").toLowerCase();
    return accept.indexOf("text/html") !== -1;
  };

  // The interstitial must never be cached, or a recovered node would keep
  // showing the failure page.
  const noStore = (contentType) => ({
    "Content-Type": contentType,
    "Cache-Control": "no-store, must-revalidate",
    Pragma: "no-cache",
  });

  proxy.on("error", (err, req, res) => {
    const d = diagnose(err);
    logger &&
      logger(
        "proxy error: " +
          d.reason +
          (d.code ? " [" + d.code + "]" : "") +
          " — " +
          ((req && req.method) || "?") +
          " " +
          ((req && req.url) || "?")
      );

    // WebSocket upgrades hand us a raw socket, not a ServerResponse.
    if (!res || typeof res.writeHead !== "function") {
      if (res && res.socket) {
        try {
          res.socket.destroy();
        } catch (_) {}
      }
      return;
    }
    if (res.headersSent) {
      try {
        res.end();
      } catch (_) {}
      return;
    }

    if (wantsHtml(req)) {
      res.writeHead(502, noStore("text/html; charset=utf-8"));
      res.end(
        renderOfflinePage({
          error: err,
          nodeName: upstream && upstream.name,
          nodeUrl: upstream && upstream.base,
          nodeId: upstream && upstream.id,
        })
      );
    } else {
      res.writeHead(502, noStore("application/json; charset=utf-8"));
      res.end(renderOfflineJson(err));
    }
  });

  const server = http.createServer((req, res) => {
    if (!upstream) {
      if (wantsHtml(req)) {
        res.writeHead(503, noStore("text/html; charset=utf-8"));
        res.end(renderNoNodePage());
      } else {
        res.writeHead(503, noStore("application/json; charset=utf-8"));
        res.end(
          JSON.stringify({ code: -1, msg: "尚未选择思源节点", data: null })
        );
      }
      return;
    }
    proxy.web(req, res, { target: upstream.base });
  });

  server.on("upgrade", (req, socket, head) => {
    if (!upstream) {
      socket.destroy();
      return;
    }
    proxy.ws(req, socket, head, { target: upstream.wsBase });
  });

  // True when we hold a working credential for the active node: a resolved
  // siyuan session cookie (authCode mode) OR an API token (token mode). In that
  // case SiYuan's lock screen (access auth code) should never appear — we
  // already satisfy the kernel's CheckAuth on every request, so we hide the
  // config flag that makes the UI render the lock screen. With no credential we
  // leave the flag intact so the UI still prompts the user to unlock manually.
  const authResolved = () =>
    !!(upstream && (upstream.cookie || upstream.authHeader));

  // Inject the bootstrap into SiYuan's HTML document.
  function injectHtml(html) {
    const cfg = JSON.stringify(CLIENT_INFO);
    const src =
      "(" +
      injectedBootstrap.toString() +
      ")(" +
      cfg +
      "," +
      ENABLE_NODE_SWITCH +
      "," +
      authResolved() +
      ");";
    const tag = "<script>" + src + "</script>";
    if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => m + tag);
    if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, tag + "</head>");
    return html + tag;
  }

  // Server-side safety net for getConf (covers XHR-based callers too).
  // NOTE: the correct path is data.conf.system — SiYuan assigns
  // window.siyuan.config = response.data.conf, so data.system is always
  // undefined here and the old rewrite never fired.
  // Server-side safety net for getConf (covers XHR-based callers too).
  // getConf returns { code, msg, data: { conf: {...}, isPublish, start } } and
  // SiYuan assigns window.siyuan.config = response.data.conf — so the OS lives
  // at data.data.conf.system.os. (The previous writes used data.system / then
  // data.conf.system and never matched, leaving SiYuan on the kernel's OS.)
  function rewriteGetConf(json) {
    try {
      const data = JSON.parse(json);
      if (data && data.data && data.data.conf && data.data.conf.system) {
        const origOs = data.data.conf.system.os;
        data.data.conf.system.os = CLIENT_INFO.os;
        if (CLIENT_INFO.platform) data.data.conf.system.platform = CLIENT_INFO.platform;
        // Force getBackend() to the `os` branch so a kernel in docker/ios/...
        // does not report its container type instead of the client os.
        data.data.conf.system.container = "";
        // Hide the access-auth-code lock screen when we hold a working
        // credential: the kernel's CheckAuth already passes on every request,
        // so the UI must not render the lock screen. See injectedBootstrap().
        if (authResolved() && data.data.conf.system.accessAuthCode !== undefined) {
          data.data.conf.system.accessAuthCode = "";
          logger && logger("[auth][getConf] accessAuthCode cleared (credential held)");
        }
        logger && logger("[platform][getConf] kernel system.os=" + origOs +
          " -> client os=" + CLIENT_INFO.os + " (container cleared)");
      }
      return JSON.stringify(data);
    } catch (e) {
      return json;
    }
  }

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      logger && logger("[platform] Electron host process.platform=" + process.platform +
        " | SiYuan client OS=" + CLIENT_INFO.os);
      logger && logger("proxy listening on 127.0.0.1:" + port);
      resolve({
        port,
        setActiveUpstream: (u) => {
          upstream = u;
        },
        getActiveUpstream: () => upstream,
      });
    });
  });
}

module.exports = { startProxy, toWs };

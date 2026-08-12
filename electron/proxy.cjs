// Local reverse proxy that the Electron renderer (and its SiYuan iframe) talks
// to. It forwards to the currently selected SiYuan node, injects auth, and
// strips the headers that would otherwise block embedding SiYuan in an iframe.
//
// New: it also injects a small bootstrap into SiYuan's HTML so the iframe can
//   (1) learn the CLIENT platform (Goal 1) and
//   (2) host an in-SiYuan node switcher wired to our main process (Goal 2).
// To keep response rewriting safe we force upstream responses to be sent
// uncompressed (Accept-Encoding: identity) so the HTML/JSON bodies are plain
// text we can tail-modify.
const http = require("http");
const httpProxy = require("http-proxy");
const os = require("os");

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
function injectedBootstrap(CLIENT, ENABLE_NODE_SWITCH) {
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

  // --- Goal 2: a floating node switcher living inside SiYuan. ---
  if (!ENABLE_NODE_SWITCH) return;
  try {
    var electron = require("electron");
    var ipc = electron && electron.ipcRenderer;
    if (!ipc) return;

    function byId(id) { return document.getElementById(id); }

    function ensureUI() {
      if (byId("siyuan-desktop-switch")) return;
      var style = document.createElement("style");
      style.textContent = [
        "#siyuan-desktop-switch{position:fixed;right:16px;bottom:16px;z-index:2147483647;font:13px/1.4 -apple-system,'Segoe UI',Roboto,sans-serif;}",
        "#sds-fab{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:999px;background:#fff;color:#333;box-shadow:0 2px 10px rgba(0,0,0,.18);cursor:pointer;user-select:none;border:1px solid rgba(0,0,0,.08);}",
        "#sds-fab:hover{background:#f5f5f5;}",
        "#sds-menu{position:absolute;right:0;bottom:42px;min-width:230px;max-height:320px;overflow:auto;background:#fff;border:1px solid rgba(0,0,0,.1);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.18);padding:6px;display:none;}",
        "#sds-menu.open{display:block;}",
        "#sds-menu .sds-item{padding:8px 10px;border-radius:7px;cursor:pointer;display:flex;justify-content:space-between;gap:10px;align-items:center;}",
        "#sds-menu .sds-item:hover{background:#f0f0f0;}",
        "#sds-menu .sds-active{background:#eaf2ff;}",
        "#sds-menu .sds-left{overflow:hidden;}",
        "#sds-menu .sds-name{font-weight:500;color:#222;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
        "#sds-menu .sds-url{font-size:11px;color:#999;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:170px;}",
        "#sds-dot{width:8px;height:8px;border-radius:50%;background:#cfcfcf;flex:0 0 auto;}",
        "#sds-dot.on{background:#3a7afe;}",
      ].join("");
      document.head.appendChild(style);

      var wrap = document.createElement("div");
      wrap.id = "siyuan-desktop-switch";
      wrap.innerHTML =
        '<div id="sds-menu"></div>' +
        '<div id="sds-fab"><span id="sds-dot"></span><span>节点</span></div>';
      document.body.appendChild(wrap);

      var fab = byId("sds-fab");
      var menu = byId("sds-menu");
      fab.addEventListener("click", function (e) {
        e.stopPropagation();
        if (menu.classList.contains("open")) { menu.classList.remove("open"); return; }
        renderMenu();
        menu.classList.add("open");
      });
      document.addEventListener("click", function () { menu.classList.remove("open"); });

      function renderMenu() {
        ipc.invoke("get_active_node_id").then(function (activeId) {
          ipc.invoke("list_nodes").then(function (nodes) {
            nodes = nodes || [];
            menu.innerHTML = "";
            if (!nodes.length) {
              var empty = document.createElement("div");
              empty.className = "sds-item";
              empty.textContent = "尚未配置节点";
              menu.appendChild(empty);
              return;
            }
            nodes.forEach(function (n) {
              var item = document.createElement("div");
              item.className = "sds-item" + (n.id === activeId ? " sds-active" : "");
              var left = document.createElement("div");
              left.className = "sds-left";
              var name = document.createElement("div");
              name.className = "sds-name";
              name.textContent = n.name || n.url;
              var url = document.createElement("div");
              url.className = "sds-url";
              url.textContent = n.url;
              left.appendChild(name); left.appendChild(url);
              var dot = document.createElement("span");
              dot.className = "sds-dot" + (n.id === activeId ? " on" : "");
              item.appendChild(left); item.appendChild(dot);
              item.addEventListener("click", function (ev) {
                ev.stopPropagation();
                menu.classList.remove("open");
                if (n.id === activeId) return;
                ipc.invoke("set_active_node", n.id).then(function () {
                  window.location.reload();
                }).catch(function (err) {
                  console.error("[siyuan-desktop] switch failed", err);
                });
              });
              menu.appendChild(item);
            });
          }).catch(function () {});
        }).catch(function () {});
      }
    }

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", ensureUI);
    } else {
      ensureUI();
    }
    // Guard against SiYuan's SPA re-renders wiping the widget.
    try {
      var mo = new MutationObserver(function () {
        if (!byId("siyuan-desktop-switch")) ensureUI();
      });
      mo.observe(document.body, { childList: true });
    } catch (e) {}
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

  proxy.on("error", (err, req, res) => {
    logger && logger("proxy error: " + err.message);
    if (res && typeof res.writeHead === "function" && !res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("SiYuan 节点连接失败，请检查节点是否在线。");
    } else if (res && res.socket) {
      try {
        res.socket.destroy();
      } catch (_) {}
    }
  });

  const server = http.createServer((req, res) => {
    if (!upstream) {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("尚未选择 SiYuan 节点");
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

  // Inject the bootstrap into SiYuan's HTML document.
  function injectHtml(html) {
    const cfg = JSON.stringify(CLIENT_INFO);
    const src = "(" + injectedBootstrap.toString() + ")(" + cfg + "," + ENABLE_NODE_SWITCH + ");";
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

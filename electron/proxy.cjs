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

// Auto-fill the access-auth-code lock screen using the credential the wrapper
// already holds for this node. Disable with SIYUAN_AUTO_UNLOCK=0 (e.g. if you
// prefer to always unlock manually).
const AUTO_UNLOCK = process.env.SIYUAN_AUTO_UNLOCK !== "0";

// Runs INSIDE SiYuan's iframe. The iframe has Node access (nodeIntegrationIn-
// SubFrames + contextIsolation:false), so require('electron') works and we can
// talk to our main process over ipcRenderer directly.
function injectedBootstrap(CLIENT, ENABLE_NODE_SWITCH, AUTH_RESOLVED, AUTO_UNLOCK) {
  "use strict";
  // Debug logger — all auto-unlock diagnostics go through here with a common
  // prefix so they are easy to spot in the SiYuan iframe's DevTools console.
  function dbg() {
    try {
      var args = ["[siyuan-desktop][auth]"].concat(
        Array.prototype.slice.call(arguments)
      );
      console.log.apply(console, args);
    } catch (e) {}
  }
  try { window.__SIYUAN_CLIENT__ = CLIENT; } catch (e) {}
  dbg(
    "bootstrap init | CLIENT.os=" + (CLIENT && CLIENT.os) +
      " | AUTH_RESOLVED=" + AUTH_RESOLVED +
      " | AUTO_UNLOCK=" + AUTO_UNLOCK +
      " | frame=" + (typeof location !== "undefined" ? location.href : "?")
  );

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

  // --- Goal 3 (fallback auto-unlock): when the access-auth-code lock screen
  // appears despite us holding a credential (e.g. our injected session cookie
  // was rejected/rotated by the kernel), fill the code and submit it for the
  // user. The raw code is fetched on demand via IPC (never embedded in page
  // source, never logged). If SiYuan demands a captcha we bail out immediately
  // and leave the screen for manual entry, so we never hammer the server with
  // wrong attempts. Disabled entirely when AUTO_UNLOCK is false. ---
  if (AUTO_UNLOCK) {
    try {
      var electronAuth = require("electron");
      var ipcAuth = electronAuth && electronAuth.ipcRenderer;
      if (ipcAuth) {
        dbg("auto-unlock ENABLED; ipcRenderer obtained");
        var _authAttempts = 0;
        var _authMaxAttempts = 3;
        var _authStopped = false;

        // Dump every input/textarea with its identity — pure debug aid so we can
        // see SiYuan's REAL lock-screen DOM straight from the DevTools console.
        function dumpInputs() {
          try {
            var ins = document.querySelectorAll("input,textarea");
            var parts = [];
            for (var i = 0; i < ins.length; i++) {
              var el = ins[i];
              parts.push(
                "#" + (el.id || "?") +
                  "|type=" + (el.type || "?") +
                  "|name=" + (el.name || "") +
                  "|ph=" + (el.placeholder || "") +
                  "|cls=" + (el.className || "").toString().slice(0, 48)
              );
            }
            return "[" + parts.join("  ") + "]";
          } catch (e) {
            return "(dumpInputs failed: " + e + ")";
          }
        }

        // Heuristic: is a lock screen currently shown?
        function isLikelyLockScreen() {
          var txt = (document.body && document.body.innerText) || "";
          var kw = /授权码|访问口令|访问密码|access\s*auth|锁屏|lock/i.test(txt);
          var pw = !!document.querySelector('input[type="password"]');
          return kw || pw;
        }

        // Locate the lock-screen code input. Primary: SiYuan's known ids.
        // Fallback: any password/text input inside a panel whose text mentions
        // the auth code. We log what we find so a selector mismatch is visible.
        function findAuthInput() {
          var byId =
            document.getElementById("authcode") ||
            document.getElementById("authCode");
          if (byId) {
            dbg("findAuthInput: matched by id #" + byId.id);
            return byId;
          }
          var all = document.querySelectorAll(
            'input[type="password"], input[type="text"]'
          );
          for (var i = 0; i < all.length; i++) {
            var el = all[i];
            var root =
              el.closest(".b3-dialog, .b3-menu, .lock, #lock, .b3-form") ||
              document.body;
            if (/授权码|访问口令|访问密码|access\s*auth/i.test(root.innerText || "")) {
              dbg("findAuthInput: matched input inside auth panel #" + (el.id || "?"));
              return el;
            }
          }
          dbg("findAuthInput: NO input matched. " + dumpInputs());
          return null;
        }

        // SiYuan keeps the #captcha input in the DOM at all times, but it is
        // hidden (display:none via its parent) until the SERVER demands a
        // captcha after repeated failed attempts. So mere presence is NOT a
        // reason to stop — we must check whether it is actually visible/required.
        // offsetParent === null is the reliable signal for "not rendered" (covers
        // self or any ancestor display:none); we also guard against visibility:hidden.
        function captchaVisible() {
          var cap = document.getElementById("captcha");
          if (!cap) return false;
          try {
            if (cap.offsetParent === null) return false;
            if (getComputedStyle(cap).visibility === "hidden") return false;
            return true;
          } catch (e) {
            // If we can't determine, be conservative: don't block on mere
            // presence — let the submit happen; the server will demand a
            // captcha if truly required and we'll catch it on the next tick.
            return false;
          }
        }

        function findAuthConfirm() {
          var byId =
            document.getElementById("authconfirm") ||
            document.getElementById("authConfirm") ||
            document.querySelector("button#authconfirm") ||
            document.querySelector(".b3-dialog__confirm, button.confirm, button.primary");
          if (byId) {
            dbg("findAuthConfirm: matched #" + byId.id + "/" + byId.className);
            return byId;
          }
          var btns = document.querySelectorAll("button");
          for (var i = 0; i < btns.length; i++) {
            var t = (btns[i].textContent || "").trim();
            if (/^(确定|登录|解锁|提交|OK|Confirm|Unlock|Login|Submit)$/i.test(t)) {
              dbg("findAuthConfirm: matched button by text '" + t + "'");
              return btns[i];
            }
          }
          return null;
        }

        // Set the value the way SiYuan's (React-style) handlers expect, then
        // dispatch input/change so the UI registers it.
        function setNativeValue(el, value) {
          try {
            var proto = Object.getPrototypeOf(el);
            var setter = Object.getOwnPropertyDescriptor(proto, "value");
            if (setter && setter.set) setter.set.call(el, value);
            else el.value = value;
          } catch (e) {
            el.value = value;
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }

        // Submit via the most reliable path SiYuan offers.
        function submitForm(input) {
          var confirm = findAuthConfirm();
          if (confirm) {
            dbg("submit: click confirm button");
            confirm.click();
            return;
          }
          var form = input.form || (input.closest ? input.closest("form") : null);
          if (form && form.requestSubmit) {
            dbg("submit: form.requestSubmit()");
            form.requestSubmit();
            return;
          }
          dbg("submit: dispatch Enter keydown on input");
          ["keydown", "keypress", "keyup"].forEach(function (type) {
            input.dispatchEvent(
              new KeyboardEvent(type, {
                key: "Enter",
                code: "Enter",
                keyCode: 13,
                which: 13,
                bubbles: true,
              })
            );
          });
          if (form) {
            var sb = form.querySelector('button[type="submit"]');
            if (sb) {
              dbg("submit: click form submit button");
              sb.click();
            }
          }
        }

        async function tryAutofill() {
          if (_authStopped) return;
          var input = findAuthInput();
          if (!input) return; // no lock screen present

          if (captchaVisible()) {
            _authStopped = true;
            dbg("captcha VISIBLE/required — auto-unlock DISABLED, manual input needed");
            return;
          }

          if (_authAttempts >= _authMaxAttempts) {
            _authStopped = true;
            dbg(
              "reached max auto-unlock attempts (" +
                _authMaxAttempts +
                ") — stop, manual input needed"
            );
            return;
          }

          dbg("fetching secret via IPC get_active_node_secret...");
          var secret = "";
          try {
            secret = (await ipcAuth.invoke("get_active_node_secret")) || "";
          } catch (e) {
            dbg(
              "IPC get_active_node_secret threw: " +
                (e && e.message ? e.message : e)
            );
            secret = "";
          }
          if (!secret) {
            _authStopped = true;
            dbg(
              "IPC returned empty secret (node not authCode mode or no credential stored) — cannot auto-login; manual input required"
            );
            return;
          }
          dbg("secret obtained from IPC (value hidden); filling input #" + (input.id || "?"));

          setNativeValue(input, secret);
          _authAttempts++;

          dbg("submitting (attempt " + _authAttempts + "/" + _authMaxAttempts + ")");
          submitForm(input);
          dbg("submit dispatched; attempt " + _authAttempts + " done");
        }

        var _lastDetect = null;
        function tickAuth() {
          if (_authStopped) return;
          try {
            var detected = isLikelyLockScreen();
            if (detected !== _lastDetect) {
              _lastDetect = detected;
              if (detected) dbg("LOCK SCREEN DETECTED -> inputs " + dumpInputs() + " | captchaVisible=" + captchaVisible());
              else dbg("lock screen not detected (polling)");
            }
            if (detected) tryAutofill();
          } catch (e) {
            dbg("tick error: " + (e && e.stack ? e.stack : e));
          }
        }
        dbg("auto-unlock poller started (1s)");
        tickAuth();
        setInterval(tickAuth, 1000);
      } else {
        dbg("auto-unlock DISABLED: ipcRenderer unavailable in this frame");
      }
    } catch (e) {
      dbg("auto-unlock bootstrap threw: " + (e && e.stack ? e.stack : e));
    }
  } else {
    dbg("auto-unlock DISABLED by AUTO_UNLOCK=false");
  }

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

function startProxy(logger, opts) {
  const onUnauthorized = (opts && opts.onUnauthorized) || null;
  let upstream = null;
  // Debounce window for 401-driven credential refreshes (see proxyRes). Guards
  // against a tight retry loop if the stored secret is wrong/rotated.
  let lastRefresh = 0;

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
    const status = pRes.statusCode || 0;

    // Keep our injected credential in sync with the live SiYuan session: when
    // the kernel issues a fresh `siyuan` session cookie (after a successful
    // unlock — manual OR the iframe auto-unlock), adopt it so later proxied
    // requests stay authorized instead of being clobbered by a stale cookie.
    // Only for authCode mode (upstream.cookie !== null); token mode never gets
    // a session cookie from loginAuth.
    if (status !== 401 && upstream && upstream.cookie !== null) {
      const sc = pRes.headers && pRes.headers["set-cookie"];
      if (sc) {
        const arr = Array.isArray(sc) ? sc : [sc];
        for (const c of arr) {
          if (/^siyuan=/i.test((c || "").trim())) {
            upstream.cookie = c.split(";")[0];
            logger && logger("[auth] synced siyuan session cookie from response");
            break;
          }
        }
      }
    }

    // Proactively refresh a stale credential on 401 (authCode mode only). This
    // is best-effort: it reduces how often the lock screen ever appears. The
    // debounce + the "only when we already hold a cookie" guard make it safe
    // against retry storms (a wrong secret yields no cookie and is skipped).
    if (status === 401 && upstream && upstream.cookie && onUnauthorized) {
      logger &&
        logger(
          "[auth] 401 from " +
            (req.url || "?") +
            " | mode=" +
            (upstream.cookie ? "authCode" : "token") +
            " | upstream=" +
            (upstream.name || upstream.id || "?")
        );
      const now = Date.now();
      if (now - lastRefresh > 3000) {
        lastRefresh = now;
        const base = upstream.base;
        onUnauthorized(base)
          .then((cookie) => {
            if (cookie) {
              upstream.cookie = cookie;
              logger && logger("[auth] refreshed session cookie after 401");
            }
          })
          .catch(() => {});
      }
    }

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
      "," +
      AUTO_UNLOCK +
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

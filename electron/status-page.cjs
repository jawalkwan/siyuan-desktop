// Human-friendly interstitial pages served by the local proxy in place of the
// old one-line plain-text errors ("SiYuan 节点连接失败，请检查节点是否在线。").
//
// The page renders INSIDE SiYuan's iframe. That frame runs with Node access
// (nodeIntegrationInSubFrames + contextIsolation:false, see main.cjs), so the
// inline script can `require("electron")` and talk to the main process — the
// same mechanism the injected dock item uses. Channels used:
//   reload_frame        -> wrapper remounts the iframe with a fresh URL
//   open_switch_palette -> wrapper opens the node switcher (Cmd/Ctrl+K palette)
//   open_node_manager   -> wrapper opens node management / the edit form
// Every channel degrades gracefully: if `require` is unavailable we postMessage
// to the wrapper, and reloading always falls back to a plain location.replace.

// Map low-level socket/TLS error codes onto a cause the user can act on.
const DIAGNOSIS = {
  ECONNREFUSED: {
    reason: "目标主机拒绝了连接",
    hints: ["思源内核可能没有启动", "端口号或 Docker 端口映射不正确"],
  },
  ENOTFOUND: {
    reason: "无法解析该地址",
    hints: ["主机名拼写有误", "DNS 或 mDNS（.local 域名）不可用，可改用 IP"],
  },
  EAI_AGAIN: {
    reason: "域名解析暂时失败",
    hints: ["本机 DNS 异常或网络刚切换", "可改用 IP 地址访问"],
  },
  ETIMEDOUT: {
    reason: "连接超时",
    hints: ["设备不在同一局域网内", "服务器或路由器防火墙拦截了该端口"],
  },
  EHOSTUNREACH: {
    reason: "主机不可达",
    hints: ["目标设备已关机或休眠", "本机与节点不在同一网段"],
  },
  ENETUNREACH: {
    reason: "网络不可达",
    hints: ["本机网络已断开", "VPN / 代理改变了路由"],
  },
  ECONNRESET: {
    reason: "连接被对方重置",
    hints: ["内核正在重启", "反向代理（Nginx 等）配置异常"],
  },
  EPIPE: {
    reason: "连接被中断",
    hints: ["内核在响应过程中退出", "中间网络设备断开了长连接"],
  },
  EPROTO: {
    reason: "协议不匹配",
    hints: ["节点是 https 却填了 http（或反之）"],
  },
};

const TLS_DIAGNOSIS = {
  reason: "TLS 证书校验失败",
  hints: ["自签名证书可改用 http 访问", "证书已过期或域名不匹配"],
};

function diagnose(err) {
  const code = (err && (err.code || err.errno)) || "";
  const message = (err && err.message) || "";
  let d = DIAGNOSIS[code];
  if (!d && (/^(CERT_|ERR_TLS|UNABLE_TO_VERIFY|DEPTH_ZERO|SELF_SIGNED)/.test(code) ||
    /certificate|ssl|tls/i.test(message))) {
    d = TLS_DIAGNOSIS;
  }
  if (!d) {
    d = {
      reason: message || "未知网络错误",
      hints: ["确认节点地址、端口与认证方式填写正确"],
    };
  }
  return { code: code || "", reason: d.reason, hints: d.hints };
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

const ICON_OFFLINE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
  'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M1.5 1.5l21 21"/>' +
  '<path d="M16.7 11.1A11 11 0 0 1 19 12.6"/>' +
  '<path d="M5 12.6a11 11 0 0 1 5.2-2.4"/>' +
  '<path d="M10.7 5.1A16 16 0 0 1 22.6 9"/>' +
  '<path d="M1.4 9a15.9 15.9 0 0 1 4.7-2.9"/>' +
  '<path d="M8.5 16.1a6 6 0 0 1 7 0"/>' +
  '<path d="M12 20h.01"/>' +
  "</svg>";

const ICON_NO_NODE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
  'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="3" y="4" width="18" height="6.5" rx="2"/>' +
  '<rect x="3" y="13.5" width="18" height="6.5" rx="2"/>' +
  '<path d="M7 7.25h.01"/><path d="M7 16.75h.01"/>' +
  "</svg>";

const STYLE = `
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{
  display:flex;align-items:center;justify-content:center;padding:28px;
  background:var(--bg);color:var(--text);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",Roboto,Helvetica,Arial,sans-serif;
  -webkit-font-smoothing:antialiased;
  -webkit-user-select:none;user-select:none;
}
:root{
  --bg:#f5f6f8;--card:#fff;--sunken:#f7f8fa;--border:#e3e6ea;
  --text:#1f2329;--muted:#8a9099;--accent:#2f9e8f;--accent-d:#1f6f6a;
  --ring:rgba(47,158,143,.22);--shadow:0 10px 40px rgba(20,30,40,.10);
}
@media (prefers-color-scheme:dark){
  :root{
    --bg:#1b1d21;--card:#24272c;--sunken:#1f2226;--border:#33373d;
    --text:#e6e8ea;--muted:#9aa0a8;--accent:#3bb6a3;--accent-d:#2f9e8f;
    --ring:rgba(59,182,163,.24);--shadow:0 10px 40px rgba(0,0,0,.35);
  }
}
.card{
  width:100%;max-width:440px;background:var(--card);
  border:1px solid var(--border);border-radius:16px;
  padding:34px 30px 26px;text-align:center;box-shadow:var(--shadow);
  animation:rise .28s ease-out both;
}
@keyframes rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
.icon{
  width:62px;height:62px;margin:0 auto 18px;border-radius:50%;
  background:var(--ring);color:var(--accent);
  display:flex;align-items:center;justify-content:center;
}
.icon svg{width:30px;height:30px}
.icon.pulse{animation:pulse 2.4s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.55}}
h1{margin:0 0 8px;font-size:18px;font-weight:600;letter-spacing:.2px}
.desc{margin:0 0 18px;font-size:13.5px;line-height:1.65;color:var(--muted)}
.desc b{color:var(--text);font-weight:600}
.meta{
  background:var(--sunken);border:1px solid var(--border);border-radius:10px;
  padding:10px 12px;margin:0 0 20px;text-align:left;
}
.row{display:flex;gap:10px;font-size:12px;line-height:1.9}
.row+.row{border-top:1px dashed var(--border)}
.row dt{flex:0 0 46px;color:var(--muted);margin:0}
.row dd{
  flex:1 1 auto;min-width:0;margin:0;color:var(--text);word-break:break-all;
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
}
.row dd.plain{font-family:inherit}
.actions{display:flex;gap:10px;justify-content:center;flex-wrap:wrap}
.btn{
  border:1px solid var(--border);background:var(--card);color:var(--text);
  border-radius:10px;padding:9px 18px;font-size:13px;cursor:pointer;
  transition:background .15s,border-color .15s,opacity .15s;
  display:inline-flex;align-items:center;gap:7px;
}
.btn:hover{background:var(--sunken)}
.btn:focus-visible{outline:none;box-shadow:0 0 0 3px var(--ring)}
.btn:disabled{opacity:.6;cursor:default}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.btn.primary:hover:not(:disabled){background:var(--accent-d)}
.dot{
  width:12px;height:12px;border-radius:50%;flex:0 0 auto;
  border:2px solid rgba(255,255,255,.4);border-top-color:#fff;
  animation:spin .7s linear infinite;display:none;
}
.btn.busy .dot{display:inline-block}
@keyframes spin{to{transform:rotate(360deg)}}
.status{margin:16px 0 0;font-size:12px;color:var(--muted);min-height:18px}
.status.err{color:#d9534f}
.status.ok{color:var(--accent)}
.link{
  background:none;border:none;padding:0;font:inherit;font-size:12px;
  color:var(--accent);cursor:pointer;text-decoration:none;
}
.link:hover{text-decoration:underline}
details.tips{margin:14px 0 0;text-align:left}
details.tips summary{
  font-size:12px;color:var(--muted);cursor:pointer;list-style:none;
  text-align:center;
}
details.tips summary::-webkit-details-marker{display:none}
details.tips summary:hover{color:var(--text)}
details.tips ul{margin:10px 0 0;padding-left:20px}
details.tips li{font-size:12px;line-height:1.85;color:var(--muted)}
.foot{margin:18px 0 0;padding-top:14px;border-top:1px solid var(--border);font-size:12px;color:var(--muted)}
kbd{
  font-family:inherit;font-size:11px;border:1px solid var(--border);
  border-bottom-width:2px;border-radius:5px;padding:1px 5px;color:var(--text);
}
`;

// Runs inside the served page. CFG is injected as a literal.
function pageScript(CFG) {
  "use strict";
  var ipc = null;
  try {
    var electron = require("electron");
    ipc = electron && electron.ipcRenderer;
  } catch (e) {
    /* no Node access in this frame — fall back to postMessage */
  }

  // Ask the wrapper (React layer) to do something. Returns true if the request
  // left this frame by any route.
  function send(channel, arg) {
    if (ipc) {
      try {
        ipc.send(channel, arg);
        return true;
      } catch (e) {
        /* fall through to postMessage */
      }
    }
    try {
      window.parent.postMessage({ __siyuanDesktop: channel, arg: arg }, "*");
      return true;
    } catch (e) {
      return false;
    }
  }

  var $ = function (id) {
    return document.getElementById(id);
  };
  var elRetry = $("sd-retry");
  var elSwitch = $("sd-switch");
  var elSettings = $("sd-settings");
  var elStatus = $("sd-status");
  var elAuto = $("sd-auto");
  var elToggle = $("sd-toggle");

  function setStatus(text, cls) {
    if (!elStatus) return;
    elStatus.textContent = text || "";
    elStatus.className = "status" + (cls ? " " + cls : "");
  }

  function reloadFrame() {
    // Preferred: the wrapper remounts the iframe with a fresh cache-busting URL,
    // which gives SiYuan a clean boot. If that request never lands, reload here.
    var handed = send("reload_frame");
    var fallback = function () {
      location.replace("/?_=" + Date.now());
    };
    if (!handed) fallback();
    // The remount destroys this document (and this timer) when it happens.
    else window.setTimeout(fallback, 1200);
  }

  // A 502/503/504 still comes from our own proxy, i.e. the node is still down.
  // Anything else (including 401) means the node answered — let SiYuan boot.
  function probe() {
    return fetch("/api/system/version", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      cache: "no-store",
    })
      .then(function (r) {
        return !(r.status === 502 || r.status === 503 || r.status === 504);
      })
      .catch(function () {
        return false;
      });
  }

  var busy = false;
  var paused = false;
  var left = CFG.autoRetrySec;

  function retry(manual) {
    if (busy) return;
    busy = true;
    left = CFG.autoRetrySec;
    if (elRetry) {
      elRetry.classList.add("busy");
      elRetry.disabled = true;
    }
    setStatus("正在重新连接…");
    probe().then(function (ok) {
      busy = false;
      if (elRetry) {
        elRetry.classList.remove("busy");
        elRetry.disabled = false;
      }
      if (ok) {
        setStatus("节点已恢复，正在载入…", "ok");
        reloadFrame();
        return;
      }
      var at = new Date().toLocaleTimeString("zh-CN", { hour12: false });
      setStatus(
        (manual ? "仍然无法连接" : "重试失败") + " · " + at,
        "err"
      );
      renderAuto();
    });
  }

  function renderAuto() {
    if (!elAuto || !CFG.autoRetrySec) return;
    if (paused) {
      elAuto.textContent = "自动重试已暂停";
    } else if (busy) {
      elAuto.textContent = "正在重试…";
    } else {
      elAuto.textContent = left + " 秒后自动重试";
    }
    if (elToggle) elToggle.textContent = paused ? "恢复" : "暂停";
  }

  if (CFG.autoRetrySec) {
    window.setInterval(function () {
      if (paused || busy) return;
      left -= 1;
      if (left <= 0) {
        retry(false);
      }
      renderAuto();
    }, 1000);
    renderAuto();
  }

  if (elRetry) {
    elRetry.addEventListener("click", function () {
      paused = false;
      retry(true);
    });
  }
  if (elSwitch) {
    elSwitch.addEventListener("click", function () {
      if (!send(CFG.switchChannel, CFG.switchArg)) {
        setStatus("无法打开节点面板，请使用系统托盘菜单切换", "err");
      }
    });
  }
  if (elSettings) {
    elSettings.addEventListener("click", function () {
      send("open_node_manager", CFG.nodeId || null);
    });
  }
  if (elToggle) {
    elToggle.addEventListener("click", function () {
      paused = !paused;
      if (!paused) left = CFG.autoRetrySec;
      renderAuto();
    });
  }

  // The wrapper's global shortcuts live in a different window, so keys pressed
  // while this page has focus would otherwise be swallowed. Mirror the useful ones.
  document.addEventListener("keydown", function (e) {
    var k = (e.key || "").toLowerCase();
    if ((e.metaKey || e.ctrlKey) && k === "k") {
      e.preventDefault();
      send("open_switch_palette");
    } else if (!CFG.autoRetrySec) {
      // Nothing to retry on the "no node selected" page.
    } else if (((e.metaKey || e.ctrlKey) && k === "r") || k === "enter") {
      e.preventDefault();
      retry(true);
    }
  });
}

function shell(opts) {
  const title = esc(opts.title);
  const cfg = JSON.stringify(opts.cfg);
  const script = "(" + pageScript.toString() + ")(" + cfg + ");";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · SiYuan Desktop</title>
<style>${STYLE}</style>
</head>
<body>
<main class="card">
${opts.body}
</main>
<script>${script}</script>
</body>
</html>`;
}

// 502 — an active node is selected but the upstream refused / timed out.
function renderOfflinePage(opts) {
  const o = opts || {};
  const d = diagnose(o.error);
  const name = o.nodeName || "";
  const url = o.nodeUrl || "";
  const at = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const who = name
    ? `节点 <b>${esc(name)}</b> 没有响应`
    : "当前节点没有响应";
  const hints = d.hints
    .concat(["确认已在同一局域网，或节点已通过公网/内网穿透暴露"])
    .map((h) => `<li>${esc(h)}</li>`)
    .join("");

  const body = `
<div class="icon pulse">${ICON_OFFLINE}</div>
<h1>无法连接到思源节点</h1>
<p class="desc">${who}。请确认内核已启动，且本机可以访问它的地址。</p>
<dl class="meta">
  <div class="row"><dt>地址</dt><dd>${esc(url || "—")}</dd></div>
  <div class="row"><dt>原因</dt><dd class="plain">${esc(d.reason)}${
    d.code ? " · " + esc(d.code) : ""
  }</dd></div>
  <div class="row"><dt>时间</dt><dd class="plain">${esc(at)}</dd></div>
</dl>
<div class="actions">
  <button id="sd-retry" class="btn primary" type="button"><span class="dot"></span>重新连接</button>
  <button id="sd-switch" class="btn" type="button">切换节点</button>
</div>
<p id="sd-status" class="status"></p>
<p class="desc" style="margin:2px 0 0;font-size:12px">
  <span id="sd-auto"></span>
  <button id="sd-toggle" class="link" type="button">暂停</button>
</p>
<details class="tips"><summary>排查建议</summary><ul>${hints}</ul></details>
<div class="foot">
  <button id="sd-settings" class="link" type="button">检查节点设置</button>
  · <kbd>⌘/Ctrl</kbd>+<kbd>K</kbd> 切换节点 · <kbd>⌘/Ctrl</kbd>+<kbd>R</kbd> 重试
</div>`;

  return shell({
    title: "连接失败",
    body,
    cfg: {
      autoRetrySec: 10,
      switchChannel: "open_switch_palette",
      switchArg: null,
      nodeId: o.nodeId || null,
    },
  });
}

// 503 — no node has been selected yet (nothing to proxy to).
function renderNoNodePage() {
  const body = `
<div class="icon">${ICON_NO_NODE}</div>
<h1>尚未选择思源节点</h1>
<p class="desc">先添加一个自托管的思源节点，或从已保存的节点中选择一个。</p>
<div class="actions">
  <button id="sd-switch" class="btn primary" type="button">选择节点</button>
  <button id="sd-settings" class="btn" type="button">管理节点</button>
</div>
<p id="sd-status" class="status"></p>
<div class="foot">也可以从系统托盘菜单添加或切换节点</div>`;

  return shell({
    title: "尚未选择节点",
    body,
    cfg: {
      autoRetrySec: 0,
      switchChannel: "open_switch_palette",
      switchArg: null,
      nodeId: null,
    },
  });
}

// Non-navigation requests (SiYuan's own XHR/fetch to /api/*) must not receive
// an HTML document — SiYuan expects its {code,msg,data} envelope.
function renderOfflineJson(err) {
  const d = diagnose(err);
  return JSON.stringify({
    code: -1,
    msg: "思源节点连接失败：" + d.reason + (d.code ? " (" + d.code + ")" : ""),
    data: null,
  });
}

module.exports = {
  renderOfflinePage,
  renderNoNodePage,
  renderOfflineJson,
  diagnose,
};

// Node-side persistence for SiYuan nodes: a local JSON store for metadata plus
// the system keychain (via keytar) for secrets. Mirrors the previous Rust
// `nodes.rs` behaviour so the rest of the app is unchanged.
const fs = require("fs");
const path = require("path");
const keytar = require("keytar");

// Use node-fetch so the backend works on every Electron/Node version (older
// Electron bundles Node without a global fetch) and tolerates self-signed
// certs on https LAN nodes.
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

// Current keychain service name. Kept in sync with build.appId
// (org.fackyou.sydesktop). KEYRING_SVC_LEGACY is only used by migrateKeyring()
// to move previously-saved secrets off the old service name.
const KEYRING_SVC = "org.fackyou.sydesktop";
const KEYRING_SVC_LEGACY = "com.siyuan.desktop";

// Per-node cooldown (ms) for the keychain reconciliation probe, so the 1s
// lock-screen poll doesn't hammer /api/system/loginAuth with every candidate.
const _reconcileCooldown = {};

function normalizeUrl(raw) {
  let u = (raw || "").trim();
  if (!u) return "";
  if (!/^https?:\/\//i.test(u)) u = "http://" + u;
  return u.replace(/\/+$/, "");
}

function toWs(base) {
  return base.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
}

class Store {
  constructor(userData) {
    this.dir = userData;
    this.file = path.join(userData, "nodes.json");
  }

  _read() {
    try {
      const txt = fs.readFileSync(this.file, "utf8");
      const data = JSON.parse(txt);
      if (!data || !Array.isArray(data.nodes)) return { nodes: [], active_id: null };
      return { nodes: data.nodes, active_id: data.active_id || null };
    } catch (_) {
      return { nodes: [], active_id: null };
    }
  }

  _write(data) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(data, null, 2), "utf8");
  }

  listNodes() {
    const { nodes } = this._read();
    return nodes
      .slice()
      .sort((a, b) => (a.order || 0) - (b.order || 0))
      .map((n) => ({
        id: n.id,
        name: n.name,
        url: n.url,
        auth_mode: n.auth_mode || "",
        has_secret: !!n.has_secret,
        remark: n.remark || "",
        order: n.order || 0,
      }));
  }

  getActiveId() {
    return this._read().active_id || null;
  }

  getNode(id) {
    return this._read().nodes.find((n) => n.id === id) || null;
  }

  async secretGet(id) {
    // Current service first.
    try {
      const s = (await keytar.getPassword(KEYRING_SVC, id)) || "";
      if (s) return s;
    } catch (_) {}
    // Fall back to the legacy service name (com.siyuan.desktop). Secrets stored
    // before the keychain service was renamed may still live there, and the
    // id-based migrateKeyring() can miss them when a node was re-added under a
    // fresh id. Opportunistically migrate to the current service for consistency.
    try {
      const legacy = (await keytar.getPassword(KEYRING_SVC_LEGACY, id)) || "";
      if (legacy) {
        try {
          await keytar.setPassword(KEYRING_SVC, id, legacy);
          await keytar.deletePassword(KEYRING_SVC_LEGACY, id);
        } catch (_) {}
        return legacy;
      }
    } catch (_) {}

    // Reconcile mis-keyed / stale entries for an authCode node. The credential
    // often lingers under an OLD node id (node re-added -> fresh id). There may
    // be several distinct candidate secrets in the keychain (old nodes, different
    // passwords), so we cannot guess by value alone. Instead we PROVE which one
    // belongs to THIS node: replay each candidate against the node's own kernel
    // via /api/system/loginAuth; the value that returns a "siyuan" session
    // cookie is the real one and gets re-keyed to the current id. This never
    // misattributes one node's secret to another, and only ever submits the
    // user's own stored secrets to their own node.
    try {
      const node = this.getNode(id);
      if (node && node.auth_mode === "authCode" && node.url) {
        const now = Date.now();
        if (!_reconcileCooldown[id] || now - _reconcileCooldown[id] > 15000) {
          _reconcileCooldown[id] = now;
          const a = (await keytar.findCredentials(KEYRING_SVC)) || [];
          const b = (await keytar.findCredentials(KEYRING_SVC_LEGACY)) || [];
          const cands = Array.from(
            new Set(
              a
                .concat(b)
                .filter((c) => c.account !== id && c.password)
                .map((c) => c.password)
            )
          );
          const base = normalizeUrl(node.url);
          for (const cand of cands) {
            const cookie = await this._tryLogin(base, cand);
            if (cookie) {
              try {
                await keytar.setPassword(KEYRING_SVC, id, cand);
              } catch (_) {}
              return cand;
            }
          }
        }
      }
    } catch (_) {}
    return "";
  }

  // Attempt /api/system/loginAuth with a candidate auth code; return the "siyuan"
  // session cookie on success, else "". Used by the keychain reconciliation to
  // prove which stored secret actually unlocks a given node.
  async _tryLogin(base, secret) {
    try {
      const res = await fetch(base + "/api/system/loginAuth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ authCode: secret, rememberMe: true }),
      });
      const raw =
        (typeof res.headers.raw === "function" &&
          res.headers.raw()["set-cookie"]) ||
        (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []);
      for (const c of raw) {
        if (c.split("=")[0].trim() === "siyuan") return c.split(";")[0];
      }
    } catch (_) {}
    return "";
  }

  async secretSet(id, secret) {
    if (!secret) return;
    try {
      await keytar.setPassword(KEYRING_SVC, id, secret);
    } catch (e) {
      throw new Error("保存凭证到钥匙串失败: " + e.message);
    }
  }

  async secretDelete(id) {
    try {
      await keytar.deletePassword(KEYRING_SVC, id);
    } catch (_) {}
  }

  // Debug-only: list every keychain account (NOT values) under both the
  // current and legacy service names. Used to diagnose "secretGet returns
  // empty yet has_secret is true" — typically the credential is keyed under a
  // stale node id, or keytar itself is throwing on this machine.
  async debugListKeyring() {
    const out = { current: [], legacy: [], error: null };
    try {
      out.current = (await keytar.findCredentials(KEYRING_SVC)) || [];
    } catch (e) {
      out.error = (out.error ? out.error + " " : "") + "current:" + e.message;
    }
    try {
      out.legacy = (await keytar.findCredentials(KEYRING_SVC_LEGACY)) || [];
    } catch (e) {
      out.error = (out.error ? out.error + " " : "") + "legacy:" + e.message;
    }
    return out;
  }

  // One-time move of secrets stored under the legacy service name
  // (com.siyuan.desktop) into the current one. Idempotent: re-running just
  // finds nothing left to do. Wrapped so a missing keychain never blocks boot.
  async migrateKeyring() {
    let ids = [];
    try {
      ids = this._read().nodes.map((n) => n.id);
    } catch (_) {
      return;
    }
    for (const id of ids) {
      try {
        const secret = await keytar.getPassword(KEYRING_SVC_LEGACY, id);
        if (secret) {
          await keytar.setPassword(KEYRING_SVC, id, secret);
          await keytar.deletePassword(KEYRING_SVC_LEGACY, id);
        }
      } catch (_) {}
    }
  }

  async upsertNode(input) {
    const data = this._read();
    const id =
      input.id ||
      "n_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const nodes = data.nodes.slice();
    const idx = nodes.findIndex((n) => n.id === id);
    const existing = idx >= 0 ? nodes[idx] : null;
    const record = {
      id,
      name: input.name,
      url: normalizeUrl(input.url),
      auth_mode: input.auth_mode || "",
      has_secret:
        !!(input.secret && input.secret.length) ||
        (existing ? existing.has_secret : false),
      remark: input.remark || "",
      order: existing ? existing.order : nodes.length,
    };
    if (idx >= 0) nodes[idx] = record;
    else nodes.push(record);
    data.nodes = nodes;
    this._write(data);

    if (input.secret !== undefined) {
      if (input.secret) await this.secretSet(id, input.secret);
      else await this.secretDelete(id);
    }
    return this.listNodes().find((n) => n.id === id);
  }

  async deleteNode(id) {
    const data = this._read();
    data.nodes = data.nodes.filter((n) => n.id !== id);
    if (data.active_id === id) data.active_id = null;
    this._write(data);
    await this.secretDelete(id);
  }

  reorder(ids) {
    const data = this._read();
    const map = new Map(data.nodes.map((n) => [n.id, n]));
    const reordered = [];
    let order = 0;
    for (const id of ids) {
      const n = map.get(id);
      if (n) {
        n.order = order++;
        reordered.push(n);
        map.delete(id);
      }
    }
    for (const n of map.values()) {
      n.order = order++;
      reordered.push(n);
    }
    data.nodes = reordered;
    this._write(data);
  }

  setActiveId(id) {
    const data = this._read();
    data.active_id = id;
    this._write(data);
  }

  // Probe a node without persisting anything. Returns the same shape the
  // renderer expects from health_node / test_node_connection.
  async probe(url, authMode, secret) {
    const base = normalizeUrl(url);
    const start = Date.now();
    try {
      const headers = { "Content-Type": "application/json" };
      if (authMode === "token" && secret) headers["Authorization"] = "Token " + secret;
      if (authMode === "authCode" && secret) {
        const loginRes = await fetch(base + "/api/system/loginAuth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ authCode: secret, rememberMe: true }),
        });
        const sc = loginRes.headers.get("set-cookie");
        if (sc) headers["Cookie"] = sc.split(";")[0];
      }
      const res = await fetch(base + "/api/system/version", {
        method: "POST",
        headers,
        body: "{}",
      });
      const latency = Date.now() - start;
      if (res.status === 401) {
        return {
          ok: false,
          latency_ms: latency,
          version: null,
          error: "需要认证（Token 或访问授权码错误）",
        };
      }
      const json = await res.json();
      const version = typeof json.data === "string" ? json.data : null;
      return { ok: true, latency_ms: latency, version, error: null };
    } catch (e) {
      return {
        ok: false,
        latency_ms: null,
        version: null,
        error: String(e && e.message ? e.message : e),
      };
    }
  }

  // Resolve the SiYuan session cookie for authCode mode.
  async resolveCookie(base, secret) {
    try {
      const res = await fetch(base + "/api/system/loginAuth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ authCode: secret, rememberMe: true }),
      });
      // node-fetch exposes multi-value Set-Cookie via raw()["set-cookie"]; fall
      // back to get() for single-value responses. We specifically want the
      // session cookie named "siyuan".
      const raw =
        (typeof res.headers.raw === "function" && res.headers.raw()["set-cookie"]) ||
        (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []);
      for (const c of raw) {
        const name = c.split("=")[0].trim();
        if (name === "siyuan") return c.split(";")[0];
      }
      return "";
    } catch (_) {
      return "";
    }
  }
}

module.exports = { Store, normalizeUrl, toWs, KEYRING_SVC };

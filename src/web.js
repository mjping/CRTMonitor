import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "./utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(__dirname, "web-ui.html");
const COOKIE_NAME = "crtm_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_LOGIN_FAILURES = 10;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;

function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest();
}

function safeEqual(a, b) {
  const bufA = sha256(a);
  const bufB = sha256(b);
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch {
        reject(new Error("无效的 JSON 请求体"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

export class WebPanelServer {
  constructor(monitor, options = {}) {
    this.monitor = monitor;
    this.server = null;
    this.sessionSecret = crypto.randomBytes(32).toString("hex");
    this.loginFailures = new Map();
    this.host = options.host || "127.0.0.1";
    this.port = options.port ?? 18306;
  }

  getPassword() {
    return this.monitor.config?.web?.password || "";
  }

  isAuthRequired() {
    return Boolean(this.getPassword());
  }

  signSessionToken(expiresAt) {
    const payload = String(expiresAt);
    const key = `${this.sessionSecret}:${this.getPassword()}`;
    const sig = crypto.createHmac("sha256", key).update(payload).digest("hex");
    return `${payload}.${sig}`;
  }

  verifySessionToken(token) {
    if (!token || typeof token !== "string") return false;
    const parts = token.split(".");
    if (parts.length !== 2) return false;
    const [expStr, sig] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = this.signSessionToken(exp).split(".")[1];
    return safeEqual(sig, expected);
  }

  isAuthenticated(req) {
    if (!this.isAuthRequired()) return true;
    const cookies = parseCookies(req.headers.cookie);
    return this.verifySessionToken(cookies[COOKIE_NAME]);
  }

  checkLoginRateLimit(ip) {
    const now = Date.now();
    const record = this.loginFailures.get(ip);
    if (!record || now > record.resetAt) {
      return { blocked: false };
    }
    if (record.count >= MAX_LOGIN_FAILURES) {
      return {
        blocked: true,
        retryAfterSec: Math.ceil((record.resetAt - now) / 1000),
      };
    }
    return { blocked: false };
  }

  recordLoginFailure(ip) {
    const now = Date.now();
    const record = this.loginFailures.get(ip);
    if (!record || now > record.resetAt) {
      this.loginFailures.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    } else {
      record.count += 1;
    }
  }

  clearLoginFailure(ip) {
    this.loginFailures.delete(ip);
  }

  buildSafeConfigForClient() {
    const cfg = this.monitor.config;
    if (!cfg) return null;
    const { web, ...rest } = cfg;
    return {
      ...rest,
      web: {
        enabled: web.enabled,
        host: web.host,
        port: web.port,
        password: "",
        hasPassword: Boolean(web.password),
      },
    };
  }

  async handleRequest(req, res) {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = reqUrl.pathname;
    const method = req.method || "GET";

    try {
      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = fs.readFileSync(UI_HTML_PATH, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/api/auth/status") {
        sendJson(res, 200, {
          ok: true,
          authRequired: this.isAuthRequired(),
          authenticated: this.isAuthenticated(req),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/login") {
        const clientIp = req.socket.remoteAddress || "unknown";
        const limit = this.checkLoginRateLimit(clientIp);
        if (limit.blocked) {
          sendJson(res, 429, {
            ok: false,
            error: `登录失败次数过多，请 ${limit.retryAfterSec} 秒后再试`,
          });
          return;
        }

        const body = await readJsonBody(req);
        const expected = this.getPassword();
        if (!expected) {
          sendJson(res, 200, { ok: true });
          return;
        }
        if (!body.password || !safeEqual(String(body.password), expected)) {
          this.recordLoginFailure(clientIp);
          sendJson(res, 401, { ok: false, error: "密码错误" });
          return;
        }

        this.clearLoginFailure(clientIp);
        const exp = Date.now() + SESSION_TTL_MS;
        const token = this.signSessionToken(exp);
        const maxAge = Math.floor(SESSION_TTL_MS / 1000);
        sendJson(
          res,
          200,
          { ok: true },
          {
            "Set-Cookie": `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`,
          }
        );
        return;
      }

      if (method === "POST" && pathname === "/api/logout") {
        sendJson(
          res,
          200,
          { ok: true },
          {
            "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
          }
        );
        return;
      }

      if (pathname.startsWith("/api/")) {
        if (!this.isAuthenticated(req)) {
          sendJson(res, 401, { ok: false, error: "请先登录管理面板" });
          return;
        }
      }

      if (method === "GET" && pathname === "/api/status") {
        sendJson(res, 200, {
          ok: true,
          data: this.monitor.getStatus(),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/config") {
        sendJson(res, 200, {
          ok: true,
          data: this.buildSafeConfigForClient(),
        });
        return;
      }

      if (method === "PUT" && pathname === "/api/config") {
        const body = await readJsonBody(req);
        const incoming = body && typeof body === "object" ? body : {};
        const currentWeb = this.monitor.config?.web || {
          enabled: true,
          host: this.host,
          port: this.port,
          password: "",
        };

        const mergedWeb = {
          enabled:
            incoming.web?.enabled === undefined
              ? currentWeb.enabled
              : Boolean(incoming.web.enabled),
          host: incoming.web?.host || currentWeb.host,
          port: incoming.web?.port || currentWeb.port,
          password:
            incoming.web?.password && String(incoming.web.password).trim() !== ""
              ? String(incoming.web.password).trim()
              : currentWeb.password,
        };

        const nextConfig = {
          ...incoming,
          web: mergedWeb,
        };

        const saved = this.monitor.saveConfig(nextConfig, { notify: false });
        const passwordChanged =
          Boolean(incoming.web?.password) &&
          String(incoming.web.password).trim() !== currentWeb.password;
        const headers = {};
        if (passwordChanged && saved.web.password) {
          const exp = Date.now() + SESSION_TTL_MS;
          const token = this.signSessionToken(exp);
          const maxAge = Math.floor(SESSION_TTL_MS / 1000);
          headers["Set-Cookie"] = `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
        }

        sendJson(
          res,
          200,
          {
            ok: true,
            message: "配置已保存并热重载生效",
            data: this.buildSafeConfigForClient(),
          },
          headers
        );
        return;
      }

      if (method === "POST" && pathname === "/api/check-now") {
        await this.monitor.update({ force: true });
        sendJson(res, 200, {
          ok: true,
          data: this.monitor.getStatus(),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/pause") {
        this.monitor.setPaused(true);
        sendJson(res, 200, { ok: true, data: this.monitor.getStatus() });
        return;
      }

      if (method === "POST" && pathname === "/api/resume") {
        this.monitor.setPaused(false);
        sendJson(res, 200, { ok: true, data: this.monitor.getStatus() });
        return;
      }

      if (method === "POST" && pathname === "/api/reset-state") {
        const cleared = this.monitor.resetDedupState();
        sendJson(res, 200, {
          ok: true,
          cleared,
          data: this.monitor.getStatus(),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/test-notify") {
        const body = await readJsonBody(req);
        const customNotifications = Array.isArray(body?.notifications)
          ? body.notifications
          : null;
        const results = await this.monitor.testNotifications(customNotifications);
        const allOk = results.every((r) => r.ok);
        sendJson(res, allOk ? 200 : 400, {
          ok: allOk,
          results,
          error: allOk
            ? undefined
            : results
                .filter((r) => !r.ok)
                .map((r) => `${r.name}: ${r.error}`)
                .join("; "),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/trains") {
        const date = (reqUrl.searchParams.get("date") || "").replace(/-/g, "").trim();
        const from = (reqUrl.searchParams.get("from") || "").trim();
        const to = (reqUrl.searchParams.get("to") || "").trim();
        if (!/^\d{8}$/.test(date) || !from || !to) {
          sendJson(res, 400, {
            ok: false,
            error: "参数错误：需提供有效的 from、to 和 date (YYYYMMDD)",
          });
          return;
        }
        const trains = await this.monitor.cr.queryTrains(date, from, to, {
          bypassCache: true,
        });
        sendJson(res, 200, { ok: true, data: trains });
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not Found" });
    } catch (err) {
      log.error("Web API 处理异常：", err.message || err);
      sendJson(res, 400, {
        ok: false,
        error: err.message || String(err),
      });
    }
  }

  start() {
    if (this.server) return Promise.resolve(this.address());
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handleRequest(req, res);
      });
      server.on("error", reject);
      server.listen(this.port, this.host, () => {
        this.server = server;
        const addr = server.address();
        const listenHost = typeof addr === "object" && addr ? addr.address : this.host;
        const listenPort = typeof addr === "object" && addr ? addr.port : this.port;
        if (
          !this.isAuthRequired() &&
          listenHost !== "127.0.0.1" &&
          listenHost !== "::1"
        ) {
          log.warn("Web 管理面板绑定在非本机地址但未设置密码，建议在 config.yml 中配置 web.password");
        }
        log.success(`Web 管理面板已启动：http://${listenHost}:${listenPort}`);
        resolve(addr);
      });
    });
  }

  address() {
    return this.server ? this.server.address() : null;
  }

  stop() {
    if (!this.server) return Promise.resolve();
    return new Promise((resolve) => {
      const s = this.server;
      this.server = null;
      s.close(() => resolve());
    });
  }
}

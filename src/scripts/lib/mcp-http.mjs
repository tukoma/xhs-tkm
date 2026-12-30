/**
 * Zero-dependency Streamable HTTP transport for the xhs-tkm MCP server.
 *
 * Built strictly on node:http and node:crypto. Security defaults surpass
 * xiaohongshu-mcp:
 *   - loopback bind by default; non-loopback binds fail closed unless a token is set
 *   - constant-time Bearer auth on /mcp whenever a token is configured
 *   - Origin allowlist (loopback only) blocks DNS-rebinding / cross-origin browser calls
 *   - no wildcard CORS headers
 *   - 1 MiB body cap, JSON-RPC 2.0 error mapping, process-safe shutdown
 */
import http from "node:http";
import crypto from "node:crypto";

export const MCP_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

/** True for loopback bind targets: localhost, ::1, and 127.0.0.0/8 literals. */
export function isLoopbackHost(host) {
  const raw = String(host ?? "").trim().toLowerCase();
  if (!raw) return false;
  const unbracketed = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const bare = unbracketed.replace(/\.+$/, "");
  if (bare === "localhost" || bare === "::1") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (!m) return false;
  return [m[1], m[2], m[3]].every((oct) => Number(oct) >= 0 && Number(oct) <= 255);
}

/**
 * Only loopback browser origins are allowed when an Origin header is present on /mcp:
 * http(s)://localhost(:port)?, http(s)://127.0.0.1(:port)?, http(s)://[::1](:port)?.
 */
export function isAllowedMcpOrigin(origin) {
  if (typeof origin !== "string" || !origin.trim()) return false;
  let url;
  try {
    url = new URL(origin.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.pathname !== "/" || url.search || url.hash) return false;
  const hostname = url.hostname.toLowerCase();
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function constantTimeEqual(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) {
    // Compare equal-length buffers so timing does not reveal the expected token length.
    crypto.timingSafeEqual(bufA, Buffer.alloc(bufA.length));
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/** Validate `Authorization: Bearer <token>` with crypto.timingSafeEqual. */
export function verifyBearerAuthorization(header, token) {
  if (typeof token !== "string" || token.length === 0) return { ok: true };
  if (typeof header !== "string" || !header.trim()) {
    return { ok: false, code: "MCP_AUTH_REQUIRED", reason: "缺少 Authorization: Bearer <token> 请求头。" };
  }
  const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
  if (!match) {
    return { ok: false, code: "MCP_AUTH_REQUIRED", reason: "Authorization 头必须使用 Bearer <token> 形式。" };
  }
  if (!constantTimeEqual(match[1].trim(), token)) {
    return { ok: false, code: "MCP_AUTH_INVALID", reason: "Bearer token 无效。" };
  }
  return { ok: true };
}

function sendJson(res, status, body, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      finish({ ok: false, status: 413, code: "MCP_BODY_TOO_LARGE" });
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        req.resume();
        finish({ ok: false, status: 413, code: "MCP_BODY_TOO_LARGE" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ ok: false, status: 400, code: "MCP_BODY_READ_ERROR" }));
    req.on("aborted", () => finish({ ok: false, status: 400, code: "MCP_BODY_ABORTED" }));
  });
}

function extractId(message) {
  if (message && typeof message === "object" && !Array.isArray(message) && Object.hasOwn(message, "id")) {
    return message.id;
  }
  return null;
}

function normalizePath(urlString) {
  try {
    return new URL(String(urlString || "/"), "http://localhost").pathname;
  } catch {
    return "/";
  }
}

/**
 * Start the Streamable HTTP transport.
 *
 * Returns { ok: true, server, host, port, url, close(), done } once listening, or
 * { ok: false, blocked: true, code, reason } without binding anything on failure.
 * `done` resolves after the server closes (signal, close() call, or test teardown).
 */
export async function startHttpTransport({
  core,
  host = "127.0.0.1",
  port = 18060,
  token = "",
  signalTarget = process,
  log = (chunk) => process.stderr.write(chunk),
  maxBodyBytes = MCP_MAX_BODY_BYTES,
} = {}) {
  if (!core || typeof core.handleMessage !== "function" || typeof core.health !== "function") {
    return {
      ok: false,
      blocked: true,
      code: "INVALID_ARGUMENT",
      reason: "startHttpTransport 需要提供含 handleMessage/health 的 MCP core。",
    };
  }
  // Fail closed: non-loopback bind without a non-empty token never reaches listen().
  if (!isLoopbackHost(host) && !(typeof token === "string" && token.length > 0)) {
    return {
      ok: false,
      blocked: true,
      code: "MCP_AUTH_REQUIRED_FOR_NON_LOOPBACK",
      reason: `拒绝在非回环地址 "${host}" 上无令牌启动 MCP HTTP 服务：请传入 --token 或设置 XHS_TKM_MCP_TOKEN。`,
    };
  }

  const handleRequest = async (req, res) => {
    try {
      const pathname = normalizePath(req.url);
      if (pathname === "/health") {
        if (req.method !== "GET") {
          sendJson(
            res,
            405,
            { ok: false, code: "MCP_METHOD_NOT_ALLOWED", reason: "请使用 GET /health。" },
            { Allow: "GET" }
          );
          return;
        }
        sendJson(res, 200, core.health("http"));
        return;
      }
      if (pathname === "/mcp") {
        const origin = req.headers.origin;
        if (origin !== undefined && !isAllowedMcpOrigin(origin)) {
          sendJson(res, 403, {
            ok: false,
            code: "MCP_ORIGIN_FORBIDDEN",
            reason: "Origin 不在允许的回环白名单内（仅允许 localhost / 127.0.0.1 / [::1]）。",
          });
          return;
        }
        if (req.method !== "POST") {
          sendJson(
            res,
            405,
            { ok: false, code: "MCP_METHOD_NOT_ALLOWED", reason: "请使用 POST /mcp 发送 JSON-RPC 2.0 请求。" },
            { Allow: "POST" }
          );
          return;
        }
        if (typeof token === "string" && token.length > 0) {
          const auth = verifyBearerAuthorization(req.headers.authorization, token);
          if (!auth.ok) {
            sendJson(
              res,
              401,
              { ok: false, code: auth.code, reason: auth.reason },
              { "WWW-Authenticate": "Bearer" }
            );
            return;
          }
        }
        const body = await readRequestBody(req, maxBodyBytes);
        if (!body.ok) {
          const payload =
            body.code === "MCP_BODY_TOO_LARGE"
              ? { ok: false, code: "MCP_BODY_TOO_LARGE", reason: `请求体超过上限 ${maxBodyBytes} 字节。` }
              : { ok: false, code: body.code, reason: "读取请求体失败。" };
          sendJson(res, body.status, payload, body.status === 413 ? { Connection: "close" } : {});
          return;
        }
        let message;
        try {
          message = JSON.parse(body.text);
        } catch {
          sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
          return;
        }
        let response;
        try {
          response = await core.handleMessage(message);
        } catch {
          // The core maps handler failures itself; this is a last-resort process guard.
          response = { jsonrpc: "2.0", id: extractId(message), error: { code: -32603, message: "Internal error" } };
        }
        if (response === null || response === undefined) {
          res.writeHead(202, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        sendJson(res, 200, response);
        return;
      }
      sendJson(res, 404, {
        ok: false,
        code: "MCP_NOT_FOUND",
        reason: "未知端点：请使用 GET /health 或 POST /mcp。",
      });
    } catch {
      if (!res.headersSent && !res.destroyed) {
        try {
          sendJson(res, 500, { ok: false, code: "MCP_INTERNAL_ERROR", reason: "Internal server error." });
        } catch {
          // response socket already gone
        }
      } else if (!res.destroyed) {
        try {
          res.end();
        } catch {
          // response socket already gone
        }
      }
    }
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });
  server.on("clientError", (_err, socket) => {
    try {
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    } catch {
      // socket already destroyed
    }
  });

  const listenResult = await new Promise((resolve) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      resolve({ ok: false, error: err });
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve({ ok: true });
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen(port, host);
    } catch (err) {
      server.removeListener("error", onError);
      server.removeListener("listening", onListening);
      resolve({ ok: false, error: err });
    }
  });
  if (!listenResult.ok) {
    return {
      ok: false,
      blocked: true,
      code: "MCP_LISTEN_FAILED",
      reason: `无法监听 ${host}:${port}: ${listenResult.error?.message || String(listenResult.error)}`,
    };
  }

  const address = server.address();
  const boundPort = address && typeof address === "object" ? address.port : port;
  let closed = false;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const onSignal = () => {
    void close();
  };
  const detachSignals = () => {
    if (signalTarget && typeof signalTarget.off === "function") {
      signalTarget.off("SIGINT", onSignal);
      signalTarget.off("SIGTERM", onSignal);
    }
  };
  const close = () =>
    new Promise((resolve) => {
      if (closed) {
        resolve();
        return;
      }
      closed = true;
      detachSignals();
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolveDone();
        resolve();
      };
      try {
        server.close(() => finish());
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
        else if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
      } catch {
        finish();
      }
    });
  if (signalTarget && typeof signalTarget.once === "function") {
    signalTarget.once("SIGINT", onSignal);
    signalTarget.once("SIGTERM", onSignal);
  }

  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const info = {
    ok: true,
    event: "listening",
    ...core.health("http"),
    host,
    port: boundPort,
  };
  try {
    log(`${JSON.stringify(info)}\n`);
  } catch {
    // logging must never prevent serving
  }

  return {
    ok: true,
    server,
    host,
    port: boundPort,
    url: `http://${urlHost}:${boundPort}`,
    close,
    done,
  };
}

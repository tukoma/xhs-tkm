/**
 * Zero-dependency MCP core for xhs-tkm.
 *
 * Implements MCP JSON-RPC 2.0 (initialize / notifications/initialized / ping /
 * tools/list / tools/call) with protocol negotiation (2025-03-26, 2024-11-05).
 *
 * Safety model:
 *   - Without allowWrites, tools/list exposes only read-only tools and tools/call
 *     rejects every write/destructive tool with MCP_WRITE_DISABLED.
 *   - Server-locked args (space/account/jsonFile) are rejected on tools/call, so
 *     callers cannot escape the sandbox configured on the `xhs mcp` command line.
 *   - Offline read-only commands run in-process (no child Node spawn); browser
 *     commands and write commands run through a serial queue (one in-flight job),
 *     spawning the canonical CLI so every safety rail (quotas, quiet hours, circuit
 *     breaker, confirm guards, write-outcome verification) stays in one place.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  APP_VERSION,
  TASK_SPACE_NAME,
  COMMAND_ALLOWED_ARGS,
  BOOLEAN_ARG_KEYS,
  NUMERIC_ARG_KEYS,
  STRING_LIST_ARG_KEYS,
} from "./config.mjs";
import {
  COMMANDS,
  COMMAND_BY_MCP_NAME,
  MCP_LOCKED_ARG_KEYS,
  listMcpTools,
} from "./command-registry.mjs";
import { isLoopbackHost } from "./mcp-http.mjs";

export const MCP_SERVER_NAME = "xhs-tkm-mcp";
export const MCP_PROTOCOL_VERSIONS = Object.freeze(["2025-03-26", "2024-11-05"]);
export const DEFAULT_MCP_TRANSPORT = "stdio";
export const DEFAULT_MCP_HOST = "127.0.0.1";
export const DEFAULT_MCP_PORT = 18060;
export const MCP_WRITE_DISABLED_CODE = "MCP_WRITE_DISABLED";

const MAX_CHILD_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_CHILD_STDERR_CHARS = 64 * 1024;

const BOOLEAN_SET = new Set(BOOLEAN_ARG_KEYS);
const NUMERIC_SET = new Set(NUMERIC_ARG_KEYS);
const STRING_LIST_SET = new Set(STRING_LIST_ARG_KEYS);

const TOOL_META_BY_COMMAND = COMMANDS;

function failArgument(reason) {
  return { ok: false, blocked: true, code: "INVALID_ARGUMENT", reason };
}

function parseJsonPayload(text) {
  const trimmed = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Validate `xhs mcp` CLI options before any transport starts.
 * Non-loopback HTTP binds without a non-empty token fail closed here and again
 * inside startHttpTransport (defense in depth).
 */
export function resolveMcpOptions(args = {}, { env = process.env, account = null } = {}) {
  const rawTransport = args.transport === undefined ? DEFAULT_MCP_TRANSPORT : args.transport;
  if (typeof rawTransport !== "string" || !["stdio", "http"].includes(rawTransport.trim())) {
    return failArgument(`无效的 --transport "${String(args.transport)}"：仅支持 stdio 或 http。`);
  }
  const transport = rawTransport.trim();

  let host = DEFAULT_MCP_HOST;
  if (args.host !== undefined) {
    if (typeof args.host !== "string" || !args.host.trim()) {
      return failArgument("参数 --host 需要非空字符串（如 127.0.0.1）。");
    }
    host = args.host.trim();
  }

  let port = DEFAULT_MCP_PORT;
  if (args.port !== undefined) {
    const raw = args.port;
    let n = NaN;
    if (typeof raw === "number") n = raw;
    else if (typeof raw === "string" && raw.trim() !== "") n = Number(raw.trim());
    if (typeof raw === "boolean" || !Number.isInteger(n) || n < 0 || n > 65535) {
      return failArgument(`无效的 --port "${String(args.port)}"：必须是 0-65535 的整数（0 表示随机端口）。`);
    }
    port = n;
  }

  let token = "";
  if (args.token !== undefined) {
    if (typeof args.token !== "string") return failArgument("参数 --token 需要非空令牌字符串。");
    token = args.token.trim();
  }
  if (!token && typeof env?.XHS_TKM_MCP_TOKEN === "string") {
    token = env.XHS_TKM_MCP_TOKEN.trim();
  }

  let space = TASK_SPACE_NAME;
  if (args.space !== undefined) {
    if (typeof args.space !== "string" || !args.space.trim()) {
      return failArgument("参数 --space 需要非空字符串隔离空间名。");
    }
    space = args.space.trim();
  }

  const allowWrites = args.allowWrites === true;
  if (transport === "http" && !isLoopbackHost(host) && !token) {
    return {
      ok: false,
      blocked: true,
      code: "MCP_AUTH_REQUIRED_FOR_NON_LOOPBACK",
      reason: `拒绝在非回环地址 "${host}" 上无令牌启动 MCP HTTP 服务：请传入 --token 或设置 XHS_TKM_MCP_TOKEN。`,
    };
  }
  return {
    ok: true,
    options: {
      transport,
      host,
      port,
      token,
      allowWrites,
      account: typeof account === "string" && account ? account : null,
      space,
    },
  };
}

function normalizeToolArgKey(key) {
  const s = String(key || "").trim();
  if (/[-_]/.test(s)) {
    return s.toLowerCase().replace(/[-_]+([a-z0-9])/g, (_, c) => c.toUpperCase());
  }
  return s;
}

function describeValue(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Prepare and validate MCP tools/call arguments against the same whitelist and typed
 * registries the CLI uses. Locked sandbox keys are rejected outright.
 */
export function validateMcpToolArguments(command, rawArguments) {
  const meta = TOOL_META_BY_COMMAND[command];
  if (!meta) return { ok: false, code: "MCP_UNKNOWN_TOOL", reason: `未知命令: ${command}` };
  const allowed = new Set(COMMAND_ALLOWED_ARGS[command] || []);
  let input = rawArguments;
  if (input === undefined || input === null) input = {};
  if (typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "tools/call 的 arguments 必须是 JSON 对象。" };
  }
  const args = {};
  for (const [rawKey, value] of Object.entries(input)) {
    if (
      typeof rawKey !== "string" ||
      rawKey.startsWith("_") ||
      rawKey === "__proto__" ||
      rawKey === "constructor" ||
      rawKey === "prototype"
    ) {
      return { ok: false, code: "INVALID_ARGUMENT", reason: `不允许的参数键 "${String(rawKey).slice(0, 60)}"。` };
    }
    const key = normalizeToolArgKey(rawKey);
    if (!/^[a-z][A-Za-z0-9]*$/.test(key)) {
      return { ok: false, code: "INVALID_ARGUMENT", reason: `无法识别的参数名 "${String(rawKey).slice(0, 60)}"。` };
    }
    if (MCP_LOCKED_ARG_KEYS.includes(key)) {
      return {
        ok: false,
        code: "MCP_LOCKED_ARGUMENT",
        reason: `参数 "${key}" 由 MCP 服务端锁定（通过启动参数 --space / --account 强制指定），调用方不可覆盖。`,
      };
    }
    if (!allowed.has(key)) {
      return {
        ok: false,
        code: "INVALID_ARGUMENT",
        reason: `工具 [${meta.mcpName}] 不支持参数 "${key}"（允许参数: ${[...allowed].filter((k) => !MCP_LOCKED_ARG_KEYS.includes(k)).join(", ")}）。`,
      };
    }
    if (Object.hasOwn(args, key)) {
      return { ok: false, code: "INVALID_ARGUMENT", reason: `参数 "${key}" 重复提供。` };
    }
    args[key] = value;
  }
  for (const [key, value] of Object.entries(args)) {
    if (BOOLEAN_SET.has(key)) {
      if (typeof value !== "boolean") {
        return {
          ok: false,
          code: "INVALID_ARGUMENT",
          reason: `参数 "${key}" 需要 boolean（收到 ${describeValue(value)}）。`,
        };
      }
    } else if (STRING_LIST_SET.has(key)) {
      const isList = typeof value === "string" || (Array.isArray(value) && value.every((x) => typeof x === "string"));
      if (!isList) {
        return {
          ok: false,
          code: "INVALID_ARGUMENT",
          reason: `参数 "${key}" 需要 string 或 string[]（收到 ${describeValue(value)}）。`,
        };
      }
    } else if (NUMERIC_SET.has(key)) {
      const isNumeric = (typeof value === "number" && Number.isFinite(value)) || typeof value === "string";
      if (!isNumeric) {
        return {
          ok: false,
          code: "INVALID_ARGUMENT",
          reason: `参数 "${key}" 需要 number（收到 ${describeValue(value)}）。`,
        };
      }
    } else if (typeof value !== "string") {
      return {
        ok: false,
        code: "INVALID_ARGUMENT",
        reason: `参数 "${key}" 需要 string（收到 ${describeValue(value)}）。`,
      };
    }
  }
  return { ok: true, args };
}

/** Serialize jobs so at most one browser/write command is in flight at a time. */
export function createSerialQueue() {
  let tail = Promise.resolve();
  let active = 0;
  let queued = 0;
  return {
    get active() {
      return active;
    },
    get queued() {
      return queued;
    },
    run(task) {
      queued++;
      const runNext = tail.then(async () => {
        queued--;
        active++;
        try {
          return await task();
        } finally {
          active--;
        }
      });
      tail = runNext.then(
        () => undefined,
        () => undefined
      );
      return runNext;
    },
  };
}

function camelToKebab(key) {
  return String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

/**
 * Convert validated MCP tool arguments into CLI argv. `space` and `account` are
 * always appended by the server so the sandbox cannot be overridden by callers.
 */
export function buildChildCliArgs(command, args = {}, { space = TASK_SPACE_NAME, account = null } = {}) {
  const argv = [command];
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const flag = `--${camelToKebab(key)}`;
    if (typeof value === "boolean") argv.push(`${flag}=${value ? "true" : "false"}`);
    else if (Array.isArray(value)) argv.push(`${flag}=${value.join(",")}`);
    else argv.push(`${flag}=${String(value)}`);
  }
  if (space && (COMMAND_ALLOWED_ARGS[command] || []).includes("space")) {
    argv.push(`--space=${space}`);
  }
  if (account) argv.push(`--account=${account}`);
  return argv;
}

function runCliChild({ command, args, cliPath, cwd, env, space, account }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [cliPath, ...buildChildCliArgs(command, args, { space, account })], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, code: "MCP_CHILD_SPAWN_FAILED", reason: `无法启动 xhs-tkm 子进程: ${err?.message || err}` });
      return;
    }
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let killedForSize = false;
    let settled = false;
    const settle = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBytes += Buffer.byteLength(chunk, "utf8");
      if (stdoutBytes > MAX_CHILD_STDOUT_BYTES) {
        killedForSize = true;
        try {
          child.kill();
        } catch {
          // already exited
        }
        return;
      }
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_CHILD_STDERR_CHARS) stderr += chunk.slice(0, MAX_CHILD_STDERR_CHARS - stderr.length);
    });
    child.on("error", (err) => {
      settle({ ok: false, code: "MCP_CHILD_SPAWN_FAILED", reason: `无法启动 xhs-tkm 子进程: ${err?.message || err}` });
    });
    child.on("close", (code) => {
      if (killedForSize) {
        settle({ ok: false, code: "MCP_CHILD_OUTPUT_TOO_LARGE", reason: "子进程输出超过上限，已终止。" });
        return;
      }
      const fromStdout = parseJsonPayload(stdout);
      if (fromStdout) {
        settle(fromStdout);
        return;
      }
      const fromStderr = parseJsonPayload(stderr);
      if (fromStderr) {
        settle(fromStderr.ok === false ? fromStderr : { ...fromStderr, ok: false });
        return;
      }
      settle({
        ok: false,
        code: stderr.trim() ? "MCP_CHILD_INVALID_OUTPUT" : "MCP_CHILD_NO_OUTPUT",
        reason: "xhs-tkm 命令未返回可解析的 JSON 结果。",
        exitCode: typeof code === "number" ? code : null,
        stderr: stderr.trim().slice(-1200),
      });
    });
  });
}

function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error };
}

/**
 * Create the MCP core. `runOffline(command, args)` must return a payload object
 * (the same JSON the CLI prints) and is used for offline commands in-process.
 * `runBrowser` is an optional test seam replacing the default CLI child spawner.
 */
export function createMcpCore({
  allowWrites = false,
  account = null,
  space = TASK_SPACE_NAME,
  transport = DEFAULT_MCP_TRANSPORT,
  runOffline,
  runBrowser = null,
  cliPath = null,
  cwd = undefined,
  env = process.env,
  logError = () => {},
} = {}) {
  if (typeof runOffline !== "function") {
    throw new TypeError("createMcpCore requires an offline executor: runOffline(command, args)");
  }
  const resolvedCliPath = cliPath || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "xhs.mjs");
  const queue = createSerialQueue();
  const serverInfo = { name: MCP_SERVER_NAME, version: APP_VERSION };

  function health(transportName = transport) {
    return {
      ok: true,
      service: MCP_SERVER_NAME,
      version: APP_VERSION,
      transport: transportName,
      allowWrites: Boolean(allowWrites),
      account: account || null,
      space,
      toolCount: listMcpTools({ allowWrites }).length,
    };
  }

  async function runTool(meta, args) {
    const execute = async () => {
      if (meta.execution === "offline") {
        return await runOffline(meta.command, args);
      }
      if (typeof runBrowser === "function") {
        return await runBrowser(meta.command, args);
      }
      return await runCliChild({
        command: meta.command,
        args,
        cliPath: resolvedCliPath,
        cwd,
        env,
        space,
        account,
      });
    };
    // Offline read-only tools answer immediately (no browser, no spawn, no queue wait).
    if (meta.execution === "offline" && meta.sideEffect === "read") return await execute();
    // Browser commands and every write command serialize through one in-flight queue.
    return await queue.run(execute);
  }

  async function dispatchRequest(id, method, params) {
    if (method === "initialize") {
      if (params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) {
        return rpcError(id, -32602, "Invalid params: initialize params must be an object");
      }
      const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : null;
      const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          instructions: allowWrites
            ? "xhs-tkm MCP server (writes enabled). Sandbox args space/account are locked by the server."
            : "xhs-tkm MCP server (read-only). Sandbox args space/account are locked by the server.",
        },
      };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "notifications/initialized") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: listMcpTools({ allowWrites }) } };
    }
    if (method === "tools/call") {
      if (!params || typeof params !== "object" || Array.isArray(params)) {
        return rpcError(id, -32602, "Invalid params: tools/call requires an object");
      }
      const name = params.name;
      if (typeof name !== "string" || !name.trim()) {
        return rpcError(id, -32602, "Invalid params: tools/call requires a tool name", { code: "INVALID_ARGUMENT" });
      }
      const meta = COMMAND_BY_MCP_NAME[name];
      if (!meta || !meta.exposeInMcp) {
        return rpcError(id, -32602, `Unknown tool: ${name}`, { ok: false, code: "MCP_UNKNOWN_TOOL", tool: name });
      }
      if (meta.sideEffect !== "read" && !allowWrites) {
        return rpcError(
          id,
          -32003,
          `${MCP_WRITE_DISABLED_CODE}: tool "${name}" (sideEffect=${meta.sideEffect}) is disabled without --allow-writes.`,
          { ok: false, code: MCP_WRITE_DISABLED_CODE, tool: name, sideEffect: meta.sideEffect }
        );
      }
      const validated = validateMcpToolArguments(meta.command, params.arguments);
      if (!validated.ok) {
        return rpcError(id, -32602, validated.reason, { ok: false, code: validated.code, tool: name });
      }
      let payload;
      try {
        payload = await runTool(meta, validated.args);
      } catch (err) {
        logError(err);
        return rpcError(id, -32603, "Internal error");
      }
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        payload = { ok: false, code: "MCP_INVALID_EXECUTOR_RESULT", reason: "命令执行器返回了非对象结果。" };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          isError: payload.ok !== true,
        },
      };
    }
    return rpcError(id, -32601, `Method not found: ${method}`);
  }

  async function handleMessage(message) {
    if (message === null || typeof message !== "object" || Array.isArray(message)) {
      return rpcError(null, -32600, "Invalid Request");
    }
    const hasId = Object.hasOwn(message, "id");
    const id = hasId ? message.id : null;
    if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || !message.method) {
      return rpcError(hasId ? id : null, -32600, "Invalid Request");
    }
    if (!hasId) {
      // JSON-RPC notification (including notifications/initialized): no response, no side effects.
      return null;
    }
    try {
      return await dispatchRequest(id, message.method, message.params);
    } catch (err) {
      try {
        logError(err);
      } catch {
        // logging must never escape
      }
      return rpcError(id, -32603, "Internal error");
    }
  }

  return {
    info: { serverInfo, allowWrites: Boolean(allowWrites), account: account || null, space, transport },
    health,
    listTools: () => listMcpTools({ allowWrites }),
    handleMessage,
  };
}

/**
 * Run the newline-delimited JSON-RPC 2.0 stdio transport. Stdout carries only
 * JSON-RPC frames; all diagnostics and the startup line go to stderr.
 */
export function runStdioTransport(
  core,
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    signalTarget = process,
    log = (chunk) => stderr.write(chunk),
  } = {}
) {
  return new Promise((resolve) => {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let pending = 0;
    let inputClosed = false;
    let signalled = false;
    let finished = false;

    const writeFrame = (obj) => {
      if (finished) return;
      try {
        stdout.write(`${JSON.stringify(obj)}\n`);
      } catch {
        // stdout closed; the client is gone
      }
    };

    const maybeFinish = () => {
      if (finished) return;
      if (!signalled && (!inputClosed || pending > 0)) return;
      finished = true;
      cleanup();
      try {
        stdin.pause?.();
        if (signalled) stdin.destroy?.();
      } catch {
        // stream already closed
      }
      resolve();
    };

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        writeFrame({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      pending++;
      Promise.resolve()
        .then(() => core.handleMessage(message))
        .then((response) => {
          if (response !== null && response !== undefined) writeFrame(response);
        })
        .catch(() => {
          writeFrame({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
        })
        .finally(() => {
          pending--;
          maybeFinish();
        });
    };

    const onData = (chunk) => {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
      }
    };
    const onEnd = () => {
      if (!inputClosed) {
        inputClosed = true;
        buffer += decoder.end();
        if (buffer.trim()) handleLine(buffer);
        buffer = "";
      }
      maybeFinish();
    };
    const onSignal = () => {
      signalled = true;
      maybeFinish();
    };
    const onStdoutError = () => {
      signalled = true;
      maybeFinish();
    };
    const cleanup = () => {
      stdin.off?.("data", onData);
      stdin.off?.("end", onEnd);
      stdin.off?.("close", onEnd);
      stdin.off?.("error", onEnd);
      stdout.off?.("error", onStdoutError);
      if (signalTarget?.off) {
        signalTarget.off("SIGINT", onSignal);
        signalTarget.off("SIGTERM", onSignal);
      }
    };

    stdin.on?.("data", onData);
    stdin.on?.("end", onEnd);
    stdin.on?.("close", onEnd);
    stdin.on?.("error", onEnd);
    stdout.on?.("error", onStdoutError);
    if (signalTarget?.once) {
      signalTarget.once("SIGINT", onSignal);
      signalTarget.once("SIGTERM", onSignal);
    }
    try {
      log(`${JSON.stringify({ ok: true, event: "ready", ...core.health("stdio") })}\n`);
    } catch {
      // diagnostics logging must never prevent serving
    }
  });
}

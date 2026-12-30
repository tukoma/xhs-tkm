#!/usr/bin/env node
/**
 * xhs-tkm CLI v4.1.0
 * Zero-dependency universal entrypoint for AI Agents via ego-browser.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  APP_NAME,
  APP_VERSION,
  RUNNER_DIR,
  ACCOUNT_PRESETS,
  COMMAND_ALLOWED_ARGS,
  BOOLEAN_ARG_KEYS,
  NUMERIC_ARG_KEYS,
  STRING_LIST_ARG_KEYS,
  SITE_HOSTS,
  ACTIVE_ACCOUNT,
  humanConfirmRequired,
  applyAccountContext,
  normalizeSiteHost,
} from "./lib/config.mjs";
import {
  getQuotaReport,
  resetCircuitBreaker,
  preflightStatic,
  preflightCheck,
  updateUserConfig,
  loadPolicy,
  appendAudit,
  readAuditEntries,
  parseAuditSince,
} from "./lib/risk-guard.mjs";
import { listArchives, loadNoteArchive, loadDmArchive } from "./lib/archive.mjs";
import { acquireRunLock } from "./lib/run-lock.mjs";
import {
  validateCreatorPayload,
  validateCreatorDeleteArgs,
  validateCreatorListTab,
  validateCreatorAnalyticsRange,
  validateCreatorNoteId,
  validateCreatorTarget,
  normalizeVisibility,
  formatAtUserTarget,
  DRY_RUN_PUBLIC_CONFIRMATION_MESSAGE,
  LIVE_PUBLIC_CONFIRMATION_MESSAGE,
} from "./lib/creator-validator.mjs";
import { evaluateCreatorDryRun, editPrecheckErrors } from "./lib/creator-dry-run.mjs";
import {
  validateNotificationTab,
  validateNotificationIndex,
  validateLikeNotificationArgs,
} from "./lib/cmd-interact.mjs";
import { validateScrollSpeed } from "./lib/cmd-explore.mjs";
import { parseJsonText } from "./lib/json-io.mjs";
import { resolveMcpOptions, createMcpCore, runStdioTransport } from "./lib/mcp-server.mjs";
import { startHttpTransport } from "./lib/mcp-http.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_URL = pathToFileURL(path.join(__dirname, "lib", "config.mjs")).href;
const DISPATCHER_URL = pathToFileURL(path.join(__dirname, "lib", "dispatcher.mjs")).href;

const BOOLEAN_ARG_SET = new Set(BOOLEAN_ARG_KEYS);
const NUMERIC_ARG_SET = new Set(NUMERIC_ARG_KEYS);
const STRING_LIST_ARG_SET = new Set(STRING_LIST_ARG_KEYS);

/**
 * Boolean keys accept the literal strings "true"/"false" (CLI and JSON); every other
 * key keeps its value verbatim, so --title=true is the valid literal string "true".
 */
export function coerceArgValue(key, value) {
  if (BOOLEAN_ARG_SET.has(key)) {
    if (value === "true") return true;
    if (value === "false") return false;
  }
  return value;
}

export function normalizeArgKey(key) {
  const s = String(key || "").trim();
  if (/[-_]/.test(s)) {
    return s.toLowerCase().replace(/[-_]+([a-z0-9])/g, (_, c) => c.toUpperCase());
  }
  return s.charAt(0).toLowerCase() + s.slice(1);
}

/**
 * Robust CLI parser supporting `--flag value`, `--flag=value`, and bare boolean `--flag`.
 * Single-dash tokens and positional junk are no longer skipped: they are returned in
 * `parseErrors` so main() can reject the invocation before any command action runs.
 * A value that starts with "-" must be written as `--flag=value`.
 */
export function parseCliArgs(argv) {
  const cmd = argv[0];
  const args = {};
  const parseErrors = [];
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      parseErrors.push(
        token.startsWith("-")
          ? `不支持单横线参数 "${token}"（请改用 --flag；值以 - 开头请写成 --flag=value）`
          : `未识别的位置参数 "${token}"（参数必须写成 --flag value 或 --flag=value）`
      );
      continue;
    }
    if (token === "--") {
      parseErrors.push('不支持 "--" 分隔符（仅接受 --flag 或 --flag=value）');
      continue;
    }
    const body = token.slice(2);
    const eqIdx = body.indexOf("=");
    if (eqIdx > 0) {
      const key = normalizeArgKey(body.slice(0, eqIdx));
      args[key] = coerceArgValue(key, body.slice(eqIdx + 1));
      continue;
    }
    const key = normalizeArgKey(body);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("-")) {
      args[key] = true;
    } else {
      args[key] = coerceArgValue(key, next);
      i++;
    }
  }
  return { cmd, args, parseErrors };
}

/**
 * Action name used for the CLI-level preflightStatic gate (breaker + quiet hours).
 * Creator commands map to their concrete write action names so the quiet-hours
 * write block triggers before acquiring the run lock or launching the browser.
 */
const TEXT_WRITE_ACTIONS = {
  comment: "comment",
  "reply-comment": "reply_comment",
  "reply-notification": "reply_notification",
  "dm-send": "dm_send",
};

export function resolveCliPreflightAction(cmd, args = {}) {
  if (TEXT_WRITE_ACTIONS[cmd]) return TEXT_WRITE_ACTIONS[cmd];
  if (cmd === "creator-publish") {
    if (args.draft) return "creator_draft";
    const vis = normalizeVisibility(args.visibility);
    return vis.ok && vis.key === "public" ? "creator_publish_public" : "creator_publish_private";
  }
  if (cmd === "creator-edit") return "creator_edit";
  if (cmd === "creator-visibility") return "creator_visibility";
  if (cmd === "creator-delete") return args.draft ? "creator_draft_delete" : "creator_delete";
  return cmd.replace(/-/g, "_");
}

/**
 * Effective whitelist for a command. creator-edit accepts --schedule only in its
 * offline diagnostic mode (--dry-run --all-errors); every other invocation sees the
 * base list without it.
 */
export function effectiveAllowedArgs(cmd, args = {}) {
  const base = COMMAND_ALLOWED_ARGS[cmd];
  if (!base) return null;
  if (cmd === "creator-edit" && !(args.dryRun === true && args.allErrors === true)) {
    return base.filter((k) => k !== "schedule");
  }
  return base;
}

function describeArgType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

export function validateCommandArgs(cmd, args) {
  const allowed = effectiveAllowedArgs(cmd, args);
  if (!allowed) return { ok: false, code: "UNKNOWN_COMMAND", reason: `未知命令: ${cmd}（运行 --help 查看全部命令）` };
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(args).filter((k) => !k.startsWith("_") && !allowedSet.has(k));
  if (unknown.length > 0) {
    const scheduleHint =
      cmd === "creator-edit" && unknown.includes("schedule")
        ? "（--schedule 仅支持 creator-edit --dry-run --all-errors 离线诊断）"
        : "";
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      unknownArgs: unknown,
      allowedArgs: allowed,
      reason: `命令 [${cmd}] 存在未识别参数 [${unknown.join(", ")}]（防止拼写错误如 dryrun 导致误发，已拒绝执行）。${scheduleHint}允许参数: ${allowed.join(", ")}`,
    };
  }
  // Typed value guard: boolean switches accept only real booleans; string fields reject
  // null/number/object; numeric fields accept finite numbers or numeric strings; list
  // fields accept a string or a string array.
  const invalidArgs = [];
  for (const [key, value] of Object.entries(args)) {
    if (key.startsWith("_") || !allowedSet.has(key)) continue;
    let expected = null;
    if (BOOLEAN_ARG_SET.has(key)) {
      expected = "boolean";
      if (typeof value === "boolean") continue;
    } else if (STRING_LIST_ARG_SET.has(key)) {
      expected = "string | string[]";
      if (typeof value === "string" || (Array.isArray(value) && value.every((x) => typeof x === "string"))) continue;
    } else if (NUMERIC_ARG_SET.has(key)) {
      expected = "number";
      if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "string") continue;
    } else {
      expected = "string";
      if (typeof value === "string") continue;
    }
    invalidArgs.push({ key, expected, actual: describeArgType(value), value: String(value).slice(0, 80) });
  }
  if (invalidArgs.length > 0) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      invalidArgs,
      allowedArgs: allowed,
      reason: `命令 [${cmd}] 参数类型无效：${invalidArgs
        .map((e) => `--${e.key} 需要 ${e.expected}（收到 ${e.actual}）`)
        .join("；")}。布尔开关只接受 true/false；字符串字段不接受 null/数字/对象。`,
    };
  }
  return { ok: true };
}

function printHelp() {
  console.log(`${APP_NAME} v${APP_VERSION} — 拟人化小红书全场景操作组件（普通用户全链路 + 创作者中心，ego-browser）

用法:
  node scripts/xhs.mjs <command> [--option value | --option=value] [--json-file payload.json] [--space 隔离空间名] [--account 账号标识]
  node scripts/xhs.mjs --help | --version
  (注: 值以 - 开头须写成 --option=value；单横线参数与多余位置参数会被拒绝；PowerShell 含 & 的 URL 用英文单引号 '...'；长文案/多图/含引号文案建议用 --json-file；--account <slug> 或 XHS_TKM_ACCOUNT 隔离账号目录；XHS_TKM_SITE_HOST 或 config.json siteHost 可切换 xiaohongshu.com / rednote.com)

【体检、配置与会话】
  doctor                              一键体检 Node / ego-browser / 登录态 / 归档 / 配额
  config [--show] [--profile new|normal|mature] [--auto-save-images true|false] [--require-human-confirm true|false] [--confirm] [--reason "原因"]
  status [--full]                     检查登录态、昵称/小红书号、未读数、归档与配额
  quota                               离线查看本地配额、冷却剩余秒数与私信追踪（不启动浏览器）
  reset-breaker --confirm [--reason "原因"]
  warmup [--seconds 20] [--no-wait]   拟人化浏览养号预热
  hand-off                            交还 ego-browser 控制权给人工（扫码登录 / 人工验证）
  finish [--keep <保留策略>]          安全关闭 Agent 的 TaskSpace（保留用户原标签页）

【浏览、搜索、读帖与归档】
  feed [--channel 推荐|穿搭|美食|彩妆|影视|职场|情感|家居|游戏|旅行|健身|视频] [--limit 15] [--no-wait]
  search --keyword "关键词" [--type 全部|图文|视频|用户] [--sort 综合|最新|最多点赞|最多评论|最多收藏] [--time 不限|一天内|一周内|半年内] [--scope 不限|已看过|未看过|已关注] [--distance 不限|同城|附近] [--limit 10] [--no-wait]
  read-note --url '<含xsec_token的URL>' [--max-comments 20] [--max-images 18] [--load-more] [--expand-replies] [--load-all-comments] [--comment-limit 20] [--click-more-replies] [--reply-limit 10] [--scroll-speed slow|normal|fast] [--save-images] [--no-archive] [--allow-bare-url] [--no-wait]
  read-profile --url '<用户主页URL>' [--limit 12] [--no-wait]
  my-activity [--tab 收藏|点赞|笔记] [--limit 15] [--no-wait]
  archive-list [--type all|notes|dms] [--query "关键词"] [--limit 20]    离线检索本地防删帖归档
  archive-get (--note-id <24位ID> | --user "精确昵称")                    离线读取已删帖/历史私信完整归档
  audit [--limit 20] [--action 操作类型] [--since ISO时间|30m|2h|1d]      离线只读检索本地审计日志

【评论、回复、互动与通知】
  comment --url '<笔记URL>' --content "评论内容" [--dry-run] [--allow-sensitive] [--allow-long] [--allow-bare-url]
  reply-comment --url '<笔记URL>' (--comment-id ID | --author 昵称 | --match-text 片段) --content "回复" [--dry-run] [--allow-sensitive] [--allow-long] [--allow-bare-url]
  react (--url '<笔记URL>' [--like|--unlike] [--collect|--uncollect] [--follow|--unfollow] | --profile-url '<主页URL>' [--follow|--unfollow]) [--dry-run] [--allow-bare-url]
  notifications [--tab mentions|likes|follows] [--limit 15] [--no-wait]
  reply-notification (--index 0 | --author 昵称 | --match-text 片段) --content "回复" [--dry-run] [--allow-sensitive] [--allow-long]
  like-notification (--comment-id ID | --index 0 | --author 昵称 | --match-text 片段) [--unlike] [--dry-run]

【私信全链路与陌生人状态机】
  dm-list [--limit 25] [--unread-only] [--stranger-box] [--query "关键词"] [--no-wait]
  dm-read --user "精确昵称" [--stranger-box] [--limit 40] [--max-images 15] [--load-more] [--save-images] [--save-voices] [--no-archive] [--no-wait]
  dm-send (--user "精确昵称" | --profile-url '<主页URL>') [--stranger-box] --content "私信" [--from-note '<笔记ID或URL>'] [--dry-run] [--allow-group] [--allow-sensitive] [--allow-long] [--force-recheck]
  dm-poll-replies [--no-wait]

【创作者中心全链路】
  creator-publish (--images "a.png,https://example.com/b.png" | --video "v.mp4") --title "标题" --content "正文" [--type image|video] [--tags "话题1,话题2"] [--at-users "昵称|userId,昵称2"] [--visibility private|public|friends] [--draft] [--schedule "YYYY-MM-DD HH:mm"] [--original] [--content-declare ai|fictional|ad|source] [--confirmed-public] [--dry-run [--all-errors] [--confirmed-public]] [--allow-sensitive] [--allow-ad-words]
  creator-list [--tab 全部|已发布|审核中|未通过|草稿箱] [--limit 20] [--no-wait]
  creator-edit (--note-id <24位ID> | --title-match "关键词") [--title "新标题"] [--content "新正文"] [--tags "话题"] [--visibility private|public|friends] [--original] [--content-declare ai] [--dry-run [--all-errors] [--schedule "YYYY-MM-DD HH:mm"] [--confirmed-public]] [--allow-sensitive] [--allow-ad-words]
  creator-visibility (--note-id <24位ID> | --title-match "关键词") --visibility private|public|friends [--confirmed-public] [--dry-run]
  creator-delete (--note-id <24位ID> | --draft [--draft-type image|video] (--draft-id <ID> | --title-match "标题") [--index N]) --confirm [--dry-run]
  creator-analytics [--range 7d|30d] [--no-wait]
  creator-note-stats --note-id <24位ID> [--no-wait]
  (creator-edit 的 --schedule 仅用于 --dry-run --all-errors 离线诊断；确认与安静时段等限制以运行时 code/reason 为准)

【本地 MCP 服务（零依赖 · stdio / Streamable HTTP）】
  mcp [--transport stdio|http] [--host 127.0.0.1] [--port 18060] [--token <secret>] [--allow-writes] [--space 隔离空间名]
                                      启动 MCP 服务（默认 stdio）；space/account 由服务端锁定
`);
}

function printCreatorDryRunSuccess({ isEdit, args, payload, warnings, check, actionType, allErrors = false }) {
  const errorFields = allErrors ? { errors: [] } : {};
  if (isEdit) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: true,
          offlineValidated: true,
          target: { noteId: args.noteId || null, titleMatch: args.titleMatch || null },
          patch: {
            title: payload.title,
            content: payload.content ? `${payload.content.slice(0, 120)}${payload.content.length > 120 ? "..." : ""}` : undefined,
            tags: payload.tags.length ? payload.tags : undefined,
            visibility: payload.visibility,
            original: payload.original,
            contentDeclare: payload.contentDeclare,
          },
          warnings: [...warnings, ...(check.warnings || [])],
          quota: check.quotaSnapshot,
          ...errorFields,
          message: "Dry-run 编辑离线校验通过（未启动浏览器、未修改实际笔记）。",
        },
        null,
        2
      )
    );
    return;
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        dryRun: true,
        offlineValidated: true,
        actionType,
        preview: {
          mode: payload.draft ? "save_draft" : "publish",
          mediaType: payload.mediaType,
          files: payload.files,
          fileCount: payload.files.length,
          remoteImages: payload.remoteImages,
          remoteImageCount: payload.remoteImages.length,
          title: payload.title || "",
          titleWeight: `${payload.titleWeight}/40`,
          contentLength: (payload.content || "").length,
          contentPreview: (payload.content || "").slice(0, 200),
          tags: payload.tags,
          atUsers: payload.atUsers.map(formatAtUserTarget),
          visibility: payload.visibility,
          schedule: payload.schedule,
          original: Boolean(payload.original),
          contentDeclare: payload.contentDeclare,
        },
        warnings: [...warnings, ...(check.warnings || [])],
        quota: check.quotaSnapshot,
        ...errorFields,
        message: "Dry-run 离线全量校验通过（未启动浏览器、未上传素材或提交发布）。",
      },
      null,
      2
    )
  );
}

const RUNNER_SWEEP_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Startup hygiene: remove orphaned runner/result files in `runners/` older than 1 hour.
 * A live command's runner file is freshly created, so it is never touched.
 */
export async function sweepOrphanedRunners(runnerDir, { maxAgeMs = RUNNER_SWEEP_MAX_AGE_MS, now = Date.now() } = {}) {
  let names;
  try {
    names = await fs.readdir(runnerDir);
  } catch {
    return { removed: [] };
  }
  const removed = [];
  for (const name of names) {
    if (!/^(?:run-.*\.mjs|out-.*\.json)$/.test(name)) continue;
    const full = path.join(runnerDir, name);
    try {
      const st = await fs.stat(full);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs > maxAgeMs) {
        await fs.unlink(full);
        removed.push(name);
      }
    } catch {
      // Best-effort cleanup; ignore races with another process.
    }
  }
  return { removed };
}

export const BROWSER_RUNNER_ENV_KEYS = Object.freeze([
  "XHS_TKM_ACCOUNT",
  "XHS_TKM_SITE_HOST",
  "XHS_TKM_AUDIT_MAX_BYTES",
]);

/**
 * Caller-resolved runtime context embedded into the generated browser runner.
 * `ego-browser nodejs -e` executes inside the ego app's own environment and does not
 * inherit caller `process.env`, so these values must travel inside the runner script.
 */
export function resolveBrowserRuntimeEnv({ env = process.env, account = ACTIVE_ACCOUNT } = {}) {
  return {
    account: account || null,
    siteHost: env?.XHS_TKM_SITE_HOST || null,
    auditMaxBytes: env?.XHS_TKM_AUDIT_MAX_BYTES || null,
  };
}

/**
 * Build the runner module executed via `ego-browser nodejs -e`.
 * It saves prior env vars, sets (or deletes, for null) the embedded runtime env BEFORE
 * dynamically importing config/dispatcher (never hoisted static imports), explicitly
 * re-applies the account context so cached ESM modules in a long-lived ego runtime never
 * leak state across invocations, and restores both env and account context in finally.
 */
export function buildBrowserRunnerSource({
  cmd,
  args = {},
  resultPath,
  runtimeEnv,
  configUrl = CONFIG_URL,
  dispatcherUrl = DISPATCHER_URL,
}) {
  const embeddedRuntimeEnv = {
    account: runtimeEnv?.account ?? null,
    siteHost: runtimeEnv?.siteHost ?? null,
    auditMaxBytes: runtimeEnv?.auditMaxBytes ?? null,
  };
  return `
import fs from "node:fs/promises";

const __runtimeEnv = ${JSON.stringify(embeddedRuntimeEnv)};
const __envBindings = [
  ["XHS_TKM_ACCOUNT", __runtimeEnv.account],
  ["XHS_TKM_SITE_HOST", __runtimeEnv.siteHost],
  ["XHS_TKM_AUDIT_MAX_BYTES", __runtimeEnv.auditMaxBytes],
];
const __priorEnv = {};
for (const [key] of __envBindings) __priorEnv[key] = process.env[key];
for (const [key, value] of __envBindings) {
  if (value === null || value === undefined) delete process.env[key];
  else process.env[key] = value;
}

let __config = null;
let payload;
try {
  __config = await import(${JSON.stringify(configUrl)});
  const __applied = __config.applyAccountContext(__runtimeEnv.account);
  if (!__applied.ok) {
    const err = new Error(__applied.reason || "账号上下文应用失败");
    err.code = __applied.code || "ACCOUNT_CONTEXT_FAILED";
    throw err;
  }
  const { dispatchBrowserCommand } = await import(${JSON.stringify(dispatcherUrl)});
  const ego = {
    listTaskSpaces,
    createTaskSpace,
    useTaskSpace,
    claimTaskSpace,
    takeOverTaskSpace,
  };
  payload = await dispatchBrowserCommand(ego, ${JSON.stringify(cmd)}, ${JSON.stringify(args)});
} catch (err) {
  payload = {
    ok: false,
    error: err?.message || String(err),
    reason: err?.message || String(err),
    code: err?.code || "ACTION_ERROR",
    details: err?.details || null,
  };
  process.exitCode = 1;
} finally {
  for (const [key] of __envBindings) {
    if (__priorEnv[key] === undefined) delete process.env[key];
    else process.env[key] = __priorEnv[key];
  }
  if (__config) {
    const restored = __config.applyAccountContext(__priorEnv.XHS_TKM_ACCOUNT || null);
    if (!restored.ok) __config.applyAccountContext(null);
  }
}
await fs.writeFile(${JSON.stringify(resultPath)}, JSON.stringify(payload, null, 2), "utf8");
`;
}

export function runEgoScript(runnerFilePath) {
  return new Promise((resolve, reject) => {
    const fileUrl = pathToFileURL(runnerFilePath).href;
    const child = spawn("ego-browser", ["nodejs", "-e", `await import('${fileUrl}')`], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));

    child.on("error", (err) => {
      reject(new Error(`无法启动 ego-browser (${err.message})。请确认已安装并启动 ego-browser，且已将其加入系统 PATH。`));
    });

    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export const OFFLINE_COMMANDS = Object.freeze([
  "quota",
  "audit",
  "reset-breaker",
  "config",
  "archive-list",
  "archive-get",
]);

/**
 * Shared in-process executor for every offline CLI command. main() prints `payload`
 * to stdout and sets exitCode; the MCP server calls the same function directly so
 * offline commands behave identically over CLI and MCP without spawning a child.
 */
export async function runOfflineCommand(cmd, args = {}) {
  if (cmd === "quota") {
    return { payload: { ok: true, ...(await getQuotaReport()) }, exitCode: 0 };
  }

  if (cmd === "audit") {
    let limit = 20;
    if (args.limit !== undefined) {
      const rawLimit = args.limit;
      const n = typeof rawLimit === "number" ? rawLimit : Number(String(rawLimit).trim());
      if (typeof rawLimit === "boolean" || !Number.isInteger(n) || n <= 0) {
        return {
          payload: {
            ok: false,
            code: "INVALID_ARGUMENT",
            reason: `无效的 --limit "${args.limit}"：必须为正整数（超过 200 按 200 处理）。`,
          },
          exitCode: 1,
        };
      }
      limit = Math.min(200, n);
    }
    let action = null;
    if (args.action !== undefined) {
      if (typeof args.action !== "string" || !args.action.trim()) {
        return {
          payload: {
            ok: false,
            code: "INVALID_ARGUMENT",
            reason: "参数 --action 需要非空操作类型字符串（如 comment / config_update）。",
          },
          exitCode: 1,
        };
      }
      action = args.action.trim();
    }
    let sinceMs = null;
    if (args.since !== undefined) {
      if (typeof args.since !== "string") {
        return {
          payload: { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --since 需要时间字符串。" },
          exitCode: 1,
        };
      }
      const parsedSince = parseAuditSince(args.since);
      if (!parsedSince.ok) return { payload: parsedSince, exitCode: 1 };
      sinceMs = parsedSince.sinceMs;
    }
    const auditRes = await readAuditEntries({ action, sinceMs, limit });
    return {
      payload: {
        ok: true,
        account: ACTIVE_ACCOUNT || null,
        auditFile: auditRes.auditFile,
        filesRead: auditRes.filesRead.map((f) => path.basename(f)),
        limit,
        ...(action ? { action } : {}),
        ...(sinceMs !== null ? { since: new Date(sinceMs).toISOString() } : {}),
        totalMatched: auditRes.totalMatched,
        count: auditRes.entries.length,
        entries: auditRes.entries,
      },
      exitCode: 0,
    };
  }

  if (cmd === "reset-breaker") {
    const releaseBreakerLock = await acquireRunLock(cmd);
    try {
      if (!args.confirm) {
        return {
          payload: {
            ok: false,
            blocked: true,
            code: "CONFIRM_REQUIRED",
            reason:
              "解除风控熔断器需要显式 --confirm：请先人工确认账号状态正常、风险已排除后再运行 reset-breaker --confirm（可附 --reason 记录原因）。",
          },
          exitCode: 1,
        };
      }
      const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : null;
      const reset = await resetCircuitBreaker({ reason });
      if (!reset.ok) {
        return {
          payload: {
            ok: false,
            blocked: true,
            code: reset.code,
            reason: reset.reason,
            waitSec: reset.waitSec,
          },
          exitCode: 1,
        };
      }
      return {
        payload: {
          ok: true,
          message: "已重置本地风控熔断器。",
          wasActive: reset.wasActive,
          reason: reset.reason,
        },
        exitCode: 0,
      };
    } finally {
      await releaseBreakerLock();
    }
  }

  if (cmd === "config") {
    const hasConfigUpdate =
      args.profile !== undefined || args.autoSaveImages !== undefined || args.requireHumanConfirm !== undefined;
    if (args.show && hasConfigUpdate) {
      return {
        payload: {
          ok: false,
          code: "INVALID_ARGUMENT",
          reason:
            "config --show 不能与 --profile / --auto-save-images / --require-human-confirm 同时使用：--show 只读，不会应用更新。请先 --show 查看，再单独执行更新。",
        },
        exitCode: 1,
      };
    }
    if (args.show || !hasConfigUpdate) {
      const policy = await loadPolicy();
      return {
        payload: {
          ok: true,
          availableProfiles: Object.keys(ACCOUNT_PRESETS),
          currentPolicy: {
            profile: policy.profile,
            autoSaveImages: policy.autoSaveImages,
            requireHumanConfirm: policy.requireHumanConfirm,
            dailyLimit: policy.dailyLimit,
            cooldownSec: policy.cooldownSec,
          },
        },
        exitCode: 0,
      };
    }
    if (!args.confirm) {
      return {
        payload: {
          ok: false,
          blocked: true,
          code: "CONFIRM_REQUIRED",
          reason:
            "修改本地配置（档位/自动存图/人工确认开关）需要显式 --confirm，避免自动提档或悄然关闭安全开关。请先确认变更内容，再加 --confirm 执行（可附 --reason 记录原因）。",
        },
        exitCode: 1,
      };
    }
    const patch = {};
    if (args.profile !== undefined) {
      if (typeof args.profile !== "string" || args.profile.trim() === "") {
        return {
          payload: { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --profile 不能为空，可选: new / normal / mature" },
          exitCode: 1,
        };
      }
      const profileName = args.profile.trim();
      if (!ACCOUNT_PRESETS[profileName]) {
        return {
          payload: {
            ok: false,
            code: "INVALID_ARGUMENT",
            reason: `无效档位 "${args.profile}"，可选: new / normal / mature`,
          },
          exitCode: 1,
        };
      }
      patch.profile = profileName;
    }
    if (args.autoSaveImages !== undefined) patch.autoSaveImages = Boolean(args.autoSaveImages);
    if (args.requireHumanConfirm !== undefined) patch.requireHumanConfirm = Boolean(args.requireHumanConfirm);
    if (Object.keys(patch).length === 0) {
      return {
        payload: { ok: false, code: "INVALID_ARGUMENT", reason: "未提供有效的配置变更项，配置未修改。" },
        exitCode: 1,
      };
    }
    const releaseConfigLock = await acquireRunLock(cmd);
    try {
      const previous = await loadPolicy();
      const updated = await updateUserConfig(patch);
      const changedKeys = Object.keys(patch).filter((k) => previous[k] !== updated[k]);
      const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : null;
      await appendAudit({
        actionType: "config_update",
        status: "ok",
        meta: {
          profile: updated.profile,
          changedKeys,
          ...(reason ? { reason } : {}),
        },
      });
      return {
        payload: {
          ok: true,
          message: "配置已保存并立即生效。",
          profile: updated.profile,
          autoSaveImages: updated.autoSaveImages,
          requireHumanConfirm: updated.requireHumanConfirm,
          dmColdDailyLimit: updated.dailyLimit.dm_cold,
          commentDailyLimit: updated.dailyLimit.comment,
        },
        exitCode: 0,
      };
    } finally {
      await releaseConfigLock();
    }
  }

  if (cmd === "archive-list") {
    const listType = args.type === undefined ? "all" : String(args.type).trim();
    if (!["all", "notes", "dms"].includes(listType)) {
      return {
        payload: { ok: false, code: "INVALID_ARGUMENT", reason: `无效的 --type "${args.type}"，可选: all / notes / dms` },
        exitCode: 1,
      };
    }
    const rawLimit = args.limit === undefined ? "20" : args.limit;
    const parsedLimit = typeof rawLimit === "number" ? rawLimit : Number(String(rawLimit).trim());
    if (typeof rawLimit === "boolean" || !Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      return {
        payload: {
          ok: false,
          code: "INVALID_ARGUMENT",
          reason: `无效的 --limit "${args.limit}"：必须为正整数（超过 100 按 100 处理）。`,
        },
        exitCode: 1,
      };
    }
    const res = await listArchives({ type: listType, query: args.query || "", limit: Math.min(100, parsedLimit) });
    return { payload: { ok: true, ...res }, exitCode: 0 };
  }

  if (cmd === "archive-get") {
    const noteIdArg = typeof args.noteId === "string" ? args.noteId.trim() : "";
    const userArg = typeof args.user === "string" ? args.user.trim() : "";
    if (!noteIdArg && !userArg) {
      return {
        payload: { ok: false, code: "INVALID_ARGUMENT", reason: "请提供 --note-id 或 --user（不能为空白）" },
        exitCode: 1,
      };
    }
    if (noteIdArg) {
      const rec = await loadNoteArchive(noteIdArg);
      if (!rec) {
        return {
          payload: { ok: false, code: "ARCHIVE_NOT_FOUND", reason: `未在本地归档中找到笔记 ${noteIdArg}` },
          exitCode: 1,
        };
      }
      return { payload: { ok: true, type: "note", record: rec }, exitCode: 0 };
    }
    const dmRec = await loadDmArchive(userArg);
    if (!dmRec) {
      return {
        payload: { ok: false, code: "ARCHIVE_NOT_FOUND", reason: `未在本地归档中找到用户 "${userArg}" 的私信记录` },
        exitCode: 1,
      };
    }
    // Also hydrate any linked notes so Agent immediately sees archived posts even if deleted!
    const linkedNotes = [];
    for (const nid of dmRec.linkedNoteIds || []) {
      const n = await loadNoteArchive(nid);
      if (n) {
        linkedNotes.push({
          noteId: nid,
          title: n.note?.title,
          desc: n.note?.desc?.slice(0, 300),
          localImages: n.localImages || [],
          mdPath: n.mdPath,
        });
      }
    }
    return { payload: { ok: true, type: "dm", record: dmRec, linkedNotes }, exitCode: 0 };
  }

  return {
    payload: { ok: false, code: "UNKNOWN_COMMAND", reason: `未知离线命令: ${cmd}` },
    exitCode: 1,
  };
}

async function main() {
  const { cmd, args, parseErrors = [] } = parseCliArgs(process.argv.slice(2));

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }
  if (["--version", "-v", "version"].includes(cmd)) {
    console.log(`${APP_NAME} v${APP_VERSION}`);
    return;
  }
  if (parseErrors.length > 0) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          code: "INVALID_ARGUMENT",
          parseErrors,
          allowedArgs: COMMAND_ALLOWED_ARGS[cmd] || null,
          reason: `命令行包含无法识别的参数：${parseErrors.join("；")}。已拒绝执行（单横线写法如 -dry-run 与多余位置参数不再被静默忽略）。`,
        },
        null,
        2
      )
    );
    process.exitCode = 1;
    return;
  }

  // Merge --json-file with full key normalization. Only registered boolean keys coerce
  // the literal strings "true"/"false"; string fields such as title stay verbatim.
  if (args.jsonFile) {
    const raw = await fs.readFile(path.resolve(String(args.jsonFile)), "utf8");
    // Windows PowerShell 5.1's `Set-Content -Encoding UTF8` writes a BOM; accept it.
    const parsedJson = parseJsonText(raw);
    if (parsedJson === null || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      const kind = parsedJson === null ? "null" : Array.isArray(parsedJson) ? "array" : typeof parsedJson;
      console.log(
        JSON.stringify(
          { ok: false, code: "INVALID_ARGUMENT", reason: `--json-file 的 JSON 根必须是对象（当前为 ${kind}）。` },
          null,
          2
        )
      );
      process.exitCode = 1;
      return;
    }
    for (const [k, v] of Object.entries(parsedJson)) {
      const normalized = normalizeArgKey(k);
      if (args[normalized] === undefined) {
        args[normalized] = coerceArgValue(normalized, v);
      }
    }
    delete args.jsonFile;
  }

  // Global env validation for site host (fail closed on unsupported values).
  const envSiteHostRaw = process.env.XHS_TKM_SITE_HOST;
  if (typeof envSiteHostRaw === "string" && envSiteHostRaw.trim() !== "" && normalizeSiteHost(envSiteHostRaw) === null) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          code: "INVALID_ARGUMENT",
          reason: `无效的 XHS_TKM_SITE_HOST "${envSiteHostRaw}"：仅支持 ${SITE_HOSTS.join(" / ")}。`,
        },
        null,
        2
      )
    );
    process.exitCode = 1;
    return;
  }

  // Global --account context (explicit flag wins over XHS_TKM_ACCOUNT env).
  // Validated BEFORE any data-dir I/O so path traversal slugs can never touch disk.
  if (args.account !== undefined) {
    if (typeof args.account !== "string" || !args.account.trim()) {
      console.log(
        JSON.stringify(
          { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --account 需要非空字符串账号标识（slug，如 brand-a）。" },
          null,
          2
        )
      );
      process.exitCode = 1;
      return;
    }
    const applied = applyAccountContext(args.account);
    if (!applied.ok) {
      console.log(JSON.stringify(applied, null, 2));
      process.exitCode = 1;
      return;
    }
    if (applied.slug) process.env.XHS_TKM_ACCOUNT = applied.slug;
  } else if (typeof process.env.XHS_TKM_ACCOUNT === "string" && process.env.XHS_TKM_ACCOUNT.trim() !== "") {
    const applied = applyAccountContext(process.env.XHS_TKM_ACCOUNT);
    if (!applied.ok) {
      console.log(JSON.stringify(applied, null, 2));
      process.exitCode = 1;
      return;
    }
    if (applied.slug) process.env.XHS_TKM_ACCOUNT = applied.slug;
  }
  delete args.account;

  // Strict command & argument whitelist validation (prevents silent typo disasters!)
  const valid = validateCommandArgs(cmd, args);
  if (!valid.ok) {
    console.log(JSON.stringify(valid, null, 2));
    process.exitCode = 1;
    return;
  }

  // Startup hygiene for this resolved data root/account (no directory created if absent).
  await sweepOrphanedRunners(RUNNER_DIR).catch(() => {});

  // =========================================================================
  // Pure Local / Offline Commands (0ms browser cost, 0 risk!)
  // =========================================================================
  // =========================================================================
  // Local MCP Server (stdio / Streamable HTTP) & Offline Commands
  // =========================================================================
  if (cmd === "mcp") {
    const resolved = resolveMcpOptions(args, { env: process.env, account: ACTIVE_ACCOUNT });
    if (!resolved.ok) {
      console.log(JSON.stringify(resolved, null, 2));
      process.exitCode = 1;
      return;
    }
    const { options } = resolved;
    const core = createMcpCore({
      allowWrites: options.allowWrites,
      account: options.account,
      space: options.space,
      transport: options.transport,
      runOffline: async (command, toolArgs) => (await runOfflineCommand(command, toolArgs)).payload,
    });
    if (options.transport === "stdio") {
      await runStdioTransport(core, { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
      return;
    }
    const started = await startHttpTransport({
      core,
      host: options.host,
      port: options.port,
      token: options.token,
    });
    if (!started.ok) {
      console.log(JSON.stringify(started, null, 2));
      process.exitCode = 1;
      return;
    }
    await started.done;
    return;
  }

  if (OFFLINE_COMMANDS.includes(cmd)) {
    const { payload, exitCode } = await runOfflineCommand(cmd, args);
    console.log(JSON.stringify(payload, null, 2));
    if (exitCode) process.exitCode = exitCode;
    return;
  }

  // =========================================================================
  // Fast Local Pre-Checks BEFORE Launching Browser (Zero-Latency Guard)
  // =========================================================================
  // 0. Creator commands: strict offline payload + compliance + zero-browser dry-run (P1-6)
  if (cmd === "creator-publish" || cmd === "creator-edit") {
    const isEdit = cmd === "creator-edit";
    const collectAllErrors = Boolean(args.dryRun) && Boolean(args.allErrors);
    const policy = await loadPolicy();
    const requirePublicConfirmation = humanConfirmRequired(policy);

    if (collectAllErrors) {
      // --dry-run --all-errors: one shared evaluator merges edit pre-check, payload rules,
      // the public confirmation guard and the dry-run preflight block.
      const result = await evaluateCreatorDryRun(args, { isEdit, requirePublicConfirmation });
      if (!result.ok) {
        console.log(JSON.stringify(result, null, 2));
        process.exitCode = 1;
        return;
      }
      printCreatorDryRunSuccess({
        isEdit,
        args,
        payload: result.validated.payload,
        warnings: result.validated.warnings,
        check: result.check,
        actionType: result.actionType,
        allErrors: true,
      });
      return;
    }

    if (isEdit) {
      const precheck = editPrecheckErrors(args);
      if (precheck.length > 0) {
        console.log(JSON.stringify({ ok: false, blocked: true, code: precheck[0].code, reason: precheck[0].reason }, null, 2));
        process.exitCode = 1;
        return;
      }
    }

    const validated = await validateCreatorPayload(args, {
      isEdit,
      allErrors: false,
      requirePublicConfirmation,
      confirmedPublic: Boolean(args.confirmedPublic),
      live: !args.dryRun,
    });
    if (!validated.ok) {
      console.log(JSON.stringify({ ok: false, blocked: true, dryRun: Boolean(args.dryRun), code: validated.code, reason: validated.reason }, null, 2));
      process.exitCode = 1;
      return;
    }

    if (args.dryRun) {
      const { payload, warnings } = validated;
      const actionType = isEdit
        ? "creator_edit"
        : payload.draft
          ? "creator_draft"
          : payload.visibilityKey === "public"
            ? "creator_publish_public"
            : "creator_publish_private";
      const combinedText = `${payload.title || ""}\n${payload.content || ""}\n${(payload.tags || []).join(" ")}`.trim();
      const check = await preflightCheck(actionType, {
        text: combinedText || null,
        dryRun: true,
        forceContent: Boolean(args.allowSensitive),
        allowLong: true,
        skipDuplicate: isEdit || payload.draft,
      });
      if (!check.allowed) {
        console.log(JSON.stringify({ ok: false, blocked: true, dryRun: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec }, null, 2));
        process.exitCode = 1;
        return;
      }
      printCreatorDryRunSuccess({ isEdit, args, payload, warnings, check, actionType });
      return;
    }
  }

  if (cmd === "creator-visibility") {
    const target = validateCreatorTarget(args, {
      missingMessage: "请提供 --note-id 或 --title-match 定位要调整权限的笔记。",
    });
    if (!target.ok) {
      console.log(JSON.stringify({ ok: false, blocked: true, code: target.code, reason: target.reason }, null, 2));
      process.exitCode = 1;
      return;
    }
    if (typeof args.visibility === "boolean") {
      console.log(JSON.stringify({ ok: false, blocked: true, code: "INVALID_ARGUMENT", reason: "参数 --visibility 缺少值（可选 public / private / friends）。" }, null, 2));
      process.exitCode = 1;
      return;
    }
    const vis = normalizeVisibility(args.visibility);
    if (!vis.ok || vis.defaulted) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            blocked: true,
            code: "INVALID_ARGUMENT",
            reason: vis.ok ? "请显式传入目标 --visibility (public / private / friends)。" : vis.reason,
          },
          null,
          2
        )
      );
      process.exitCode = 1;
      return;
    }
    const policy = await loadPolicy();
    if (vis.key === "public" && humanConfirmRequired(policy) && !args.confirmedPublic) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            blocked: true,
            dryRun: Boolean(args.dryRun),
            code: "PUBLIC_CONFIRMATION_REQUIRED",
            reason: args.dryRun ? DRY_RUN_PUBLIC_CONFIRMATION_MESSAGE : LIVE_PUBLIC_CONFIRMATION_MESSAGE,
          },
          null,
          2
        )
      );
      process.exitCode = 1;
      return;
    }
  }

  if (cmd === "creator-list") {
    const validTab = validateCreatorListTab(args.tab);
    if (!validTab.ok) {
      console.log(JSON.stringify({ ok: false, blocked: true, code: validTab.code, reason: validTab.reason }, null, 2));
      process.exitCode = 1;
      return;
    }
  }

  if (cmd === "creator-analytics") {
    const validRange = validateCreatorAnalyticsRange(args.range);
    if (!validRange.ok) {
      console.log(JSON.stringify({ ok: false, blocked: true, code: validRange.code, reason: validRange.reason }, null, 2));
      process.exitCode = 1;
      return;
    }
  }

  if (cmd === "creator-note-stats") {
    const validNote = validateCreatorNoteId(args.noteId);
    if (!validNote.ok) {
      console.log(JSON.stringify({ ok: false, blocked: true, code: validNote.code, reason: validNote.reason }, null, 2));
      process.exitCode = 1;
      return;
    }
  }

  if (cmd === "read-note" && args.scrollSpeed !== undefined) {
    const speed = validateScrollSpeed(args.scrollSpeed);
    if (!speed.ok) {
      console.log(JSON.stringify({ ok: false, blocked: true, code: speed.code, reason: speed.reason }, null, 2));
      process.exitCode = 1;
      return;
    }
  }

  if (cmd === "like-notification") {
    const validLike = validateLikeNotificationArgs(args);
    if (!validLike.ok) {
      console.log(JSON.stringify({ ok: false, blocked: true, code: validLike.code, reason: validLike.reason }, null, 2));
      process.exitCode = 1;
      return;
    }
  }

  if (cmd === "creator-delete") {
    const validDel = validateCreatorDeleteArgs(args);
    if (!validDel.ok) {
      console.log(JSON.stringify({ ok: false, blocked: true, dryRun: Boolean(args.dryRun), code: validDel.code, reason: validDel.reason }, null, 2));
      process.exitCode = 1;
      return;
    }
  }

  if (cmd === "notifications") {
    const validTab = validateNotificationTab(args.tab);
    if (!validTab.ok) {
      console.log(JSON.stringify({ ok: false, blocked: true, code: validTab.code, reason: validTab.reason }, null, 2));
      process.exitCode = 1;
      return;
    }
  }

  if (cmd === "reply-notification") {
    const validIndex = validateNotificationIndex(args.index);
    if (!validIndex.ok) {
      console.log(JSON.stringify({ ok: false, blocked: true, code: validIndex.code, reason: validIndex.reason }, null, 2));
      process.exitCode = 1;
      return;
    }
  }

  // 1. Unified Circuit Breaker + quiet-hours check for ALL active browser commands
  // (except status/doctor/finish/hand-off), before acquiring the run lock / browser.
  const breakerExempt = new Set(["status", "doctor", "finish", "hand-off"]);
  if (!breakerExempt.has(cmd)) {
    const actionName = resolveCliPreflightAction(cmd, args);
    const pre = await preflightStatic(actionName, {
      text: TEXT_WRITE_ACTIONS[cmd] && args.content ? String(args.content) : null,
      forceContent: Boolean(args.allowSensitive),
      allowLong: Boolean(args.allowLong),
      dryRun: Boolean(args.dryRun),
    });
    if (!pre.allowed) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            blocked: true,
            dryRun: Boolean(args.dryRun),
            code: pre.blockCode,
            reason: pre.blockReason,
            waitSec: pre.waitSec,
          },
          null,
          2
        )
      );
      process.exitCode = 1;
      return;
    }
    if (TEXT_WRITE_ACTIONS[cmd]) args._staticChecked = true;
  }

  // 2. Local xsec_token guard (single source of truth; avoids 404 roundtrip!)
  const noteUrlCommands = new Set(["read-note", "comment", "reply-comment"]);
  if (noteUrlCommands.has(cmd) || (cmd === "react" && args.url)) {
    const u = String(args.url || "").trim();
    if (u && !args.allowBareUrl && !/[?&]xsec_token=[^&]+/.test(u)) {
      // Bonus: on read-note with bare URL, if we ALREADY have a local archive, tell the user!
      const archived = cmd === "read-note" ? await loadNoteArchive(u) : null;
      console.log(
        JSON.stringify(
          {
            ok: false,
            blocked: true,
            code: "MISSING_XSEC_TOKEN",
            ...(archived ? { archiveAvailable: true, archivedNoteId: archived.noteId, hint: `检测到本地已有该帖归档！可运行 node scripts/xhs.mjs archive-get --note-id ${archived.noteId} 离线查看。` } : {}),
            reason:
              "该笔记 URL 缺少有效的 xsec_token 参数！直接访问裸 note_id 会跳 404 且增加风控风险。请先通过 feed / search / read-profile / my-activity 获取带 xsec_token 的完整 URL（如确需强制访问请加 --allow-bare-url）。",
          },
          null,
          2
        )
      );
      process.exitCode = 1;
      return;
    }
  }

  // =========================================================================
  // Serialized Browser Dispatch via Cross-Process Lock
  // =========================================================================
  const releaseLock = await acquireRunLock(cmd);

  await fs.mkdir(RUNNER_DIR, { recursive: true });
  const runId = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const runnerPath = path.join(RUNNER_DIR, `run-${runId}.mjs`);
  const resultPath = path.join(RUNNER_DIR, `out-${runId}.json`);

  const runnerCode = buildBrowserRunnerSource({
    cmd,
    args,
    resultPath,
    runtimeEnv: resolveBrowserRuntimeEnv(),
  });

  await fs.writeFile(runnerPath, runnerCode, "utf8");

  try {
    const { code, stdout, stderr } = await runEgoScript(runnerPath);
    let jsonStr = null;
    try {
      jsonStr = await fs.readFile(resultPath, "utf8");
    } catch {
      jsonStr = null;
    }

    if (jsonStr) {
      console.log(jsonStr);
      const parsed = JSON.parse(jsonStr);
      if (parsed.ok === false) process.exitCode = 1;
    } else {
      console.error(
        JSON.stringify(
          {
            ok: false,
            code: "EGO_BROWSER_NO_OUTPUT",
            error: "ego-browser 未返回结构化结果，请运行 `node scripts/xhs.mjs doctor` 检查 ego-browser 是否正在运行。",
            exitCode: code,
            stdout: stdout.trim().slice(-1200),
            stderr: stderr.trim().slice(-1200),
          },
          null,
          2
        )
      );
      process.exitCode = 1;
    }
  } finally {
    await fs.unlink(runnerPath).catch(() => {});
    await fs.unlink(resultPath).catch(() => {});
    await releaseLock();
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isEntrypoint) {
  main().catch((err) => {
    const message = err?.message || String(err);
    console.error(JSON.stringify({ ok: false, code: err?.code || "CLI_ERROR", error: message, reason: message }, null, 2));
    process.exitCode = 1;
  });
}

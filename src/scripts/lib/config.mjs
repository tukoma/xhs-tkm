import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJsonText } from "./json-io.mjs";

export const APP_NAME = "xhs-tkm";
export const APP_VERSION = "4.1.0";
export const TASK_SPACE_NAME = "xhs-tkm-agent";

export const DEFAULT_DATA_DIR = path.join(os.homedir(), ".xhs-tkm");
export const DEFAULT_AUDIT_MAX_BYTES = 5 * 1024 * 1024;
export const AUDIT_MAX_ROTATED_FILES = 3;

/**
 * Strict account slug validation: 1-32 chars of [a-z0-9_-] starting with alphanumeric.
 * Rejects path separators, dots, traversal, whitespace and Windows device names so an
 * account identifier can never escape `~/.xhs-tkm/accounts/`.
 */
const ACCOUNT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const WINDOWS_RESERVED_SLUG_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

export function resolveAccountSlug(raw) {
  if (typeof raw !== "string") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --account 需要字符串账号标识（slug）。" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --account 不能为空。" };
  }
  if (/[\\/]/.test(trimmed) || trimmed.includes(".") || /[\s]/.test(trimmed)) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      reason: `非法账号标识 "${raw}"：不允许路径分隔符、点号、空白或路径穿越字符。`,
    };
  }
  const slug = trimmed.toLowerCase();
  if (!ACCOUNT_SLUG_RE.test(slug) || WINDOWS_RESERVED_SLUG_RE.test(slug)) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      reason: `非法账号标识 "${raw}"：仅允许 1-32 位字母、数字、下划线或连字符（首字符须为字母或数字）。`,
    };
  }
  return { ok: true, slug };
}

export function buildDataPaths(dataDir, accountSlug = null) {
  const archiveDir = path.join(dataDir, "archive");
  return {
    accountSlug: accountSlug || null,
    dataDir,
    configFile: path.join(dataDir, "config.json"),
    stateFile: path.join(dataDir, "state.json"),
    auditLogFile: path.join(dataDir, "audit.jsonl"),
    runnerDir: path.join(dataDir, "runners"),
    lockFile: path.join(dataDir, "run.lock"),
    archiveDir,
    archiveNotesDir: path.join(archiveDir, "notes"),
    archiveDmsDir: path.join(archiveDir, "dms"),
    archiveImagesDir: path.join(archiveDir, "images"),
    archiveAudioDir: path.join(archiveDir, "audio"),
  };
}

/**
 * Fail closed when the accounts root or the per-account data directory is a
 * symbolic link / NTFS junction: otherwise config, state, lock and audit writes
 * could escape `~/.xhs-tkm/accounts/` even though slug validation is strict.
 * Non-existent paths are allowed; they are created later under the real root.
 */
function checkAccountDirsSafe(slug) {
  const accountsDir = path.join(DEFAULT_DATA_DIR, "accounts");
  const accountDir = path.join(accountsDir, slug);
  for (const [target, label] of [
    [accountsDir, "~/.xhs-tkm/accounts"],
    [accountDir, `~/.xhs-tkm/accounts/${slug}`],
  ]) {
    let st;
    try {
      st = fs.lstatSync(target);
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) continue;
      return {
        ok: false,
        code: "ACCOUNT_DIR_CHECK_FAILED",
        reason: `无法检查账号数据目录 ${label}（${err?.code || err?.message || err}），已拒绝使用该账号。`,
      };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        code: "ACCOUNT_DIR_SYMLINK_REJECTED",
        reason: `账号数据目录 ${label} 是符号链接或目录联接（symlink/junction），已拒绝使用以防止数据写入越界。`,
      };
    }
  }
  return { ok: true };
}

export function resolveAccountDataPaths(raw) {
  if (raw === null || raw === undefined || raw === "") {
    return { ok: true, slug: null, ...buildDataPaths(DEFAULT_DATA_DIR, null) };
  }
  const res = resolveAccountSlug(raw);
  if (!res.ok) return res;
  const dirCheck = checkAccountDirsSafe(res.slug);
  if (!dirCheck.ok) return dirCheck;
  const dataDir = path.join(DEFAULT_DATA_DIR, "accounts", res.slug);
  return { ok: true, slug: res.slug, ...buildDataPaths(dataDir, res.slug) };
}

const DEFAULT_PATHS = buildDataPaths(DEFAULT_DATA_DIR, null);
/**
 * Active data paths are live ESM bindings: callers that switch account via
 * applyAccountContext() (the CLI) are immediately observed by risk-guard, archive,
 * run-lock and cmd-creator without re-importing. With no account selected these are
 * byte-for-byte identical to the legacy `~/.xhs-tkm` layout.
 */
export let ACTIVE_ACCOUNT = null;
export let DATA_DIR = DEFAULT_PATHS.dataDir;
export let CONFIG_FILE = DEFAULT_PATHS.configFile;
export let STATE_FILE = DEFAULT_PATHS.stateFile;
export let AUDIT_LOG_FILE = DEFAULT_PATHS.auditLogFile;
export let RUNNER_DIR = DEFAULT_PATHS.runnerDir;
export let ARCHIVE_DIR = DEFAULT_PATHS.archiveDir;
export let ARCHIVE_NOTES_DIR = DEFAULT_PATHS.archiveNotesDir;
export let ARCHIVE_DMS_DIR = DEFAULT_PATHS.archiveDmsDir;
export let ARCHIVE_IMAGES_DIR = DEFAULT_PATHS.archiveImagesDir;
export let ARCHIVE_AUDIO_DIR = DEFAULT_PATHS.archiveAudioDir;

function assignActivePaths(paths, slug) {
  ACTIVE_ACCOUNT = slug || null;
  DATA_DIR = paths.dataDir;
  CONFIG_FILE = paths.configFile;
  STATE_FILE = paths.stateFile;
  AUDIT_LOG_FILE = paths.auditLogFile;
  RUNNER_DIR = paths.runnerDir;
  ARCHIVE_DIR = paths.archiveDir;
  ARCHIVE_NOTES_DIR = paths.archiveNotesDir;
  ARCHIVE_DMS_DIR = paths.archiveDmsDir;
  ARCHIVE_IMAGES_DIR = paths.archiveImagesDir;
  ARCHIVE_AUDIO_DIR = paths.archiveAudioDir;
}

export function applyAccountContext(raw) {
  if (raw === null || raw === undefined || raw === "") {
    const paths = buildDataPaths(DEFAULT_DATA_DIR, null);
    assignActivePaths(paths, null);
    return { ok: true, slug: null, dataDir: paths.dataDir };
  }
  const res = resolveAccountSlug(raw);
  if (!res.ok) return res;
  const dirCheck = checkAccountDirsSafe(res.slug);
  if (!dirCheck.ok) return dirCheck;
  const dataDir = path.join(DEFAULT_DATA_DIR, "accounts", res.slug);
  const paths = buildDataPaths(dataDir, res.slug);
  assignActivePaths(paths, res.slug);
  return { ok: true, slug: res.slug, dataDir: paths.dataDir };
}

// Environment-selected account (used by the CLI and by the spawned ego-browser runner).
// Invalid env values are ignored at module init (fail-safe to the default root); the CLI
// rejects them explicitly with INVALID_ARGUMENT before doing any work.
{
  const envAccount = process.env.XHS_TKM_ACCOUNT;
  if (typeof envAccount === "string" && envAccount.trim() !== "") {
    const applied = applyAccountContext(envAccount);
    if (!applied.ok) applyAccountContext(null);
  }
}

// ---------------------------------------------------------------------------
// Configurable site host (mainland xiaohongshu.com default, overseas rednote.com)
// ---------------------------------------------------------------------------
export const SITE_HOSTS = ["xiaohongshu.com", "rednote.com"];
export const DEFAULT_SITE_HOST = "xiaohongshu.com";

/** Normalize a host, URL or env value to a supported base domain, or null when unsupported. */
export function normalizeSiteHost(raw) {
  let s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split(/[/?#]/)[0];
  s = s.replace(/:\d+$/, "").replace(/\.+$/, "");
  if (!s) return null;
  for (const base of SITE_HOSTS) {
    if (s === base || s.endsWith(`.${base}`)) return base;
  }
  return null;
}

export function isKnownSiteHostname(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!h) return false;
  return SITE_HOSTS.some((base) => h === base || h.endsWith(`.${base}`));
}

function readActiveConfigSync() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, "utf8");
    const parsed = parseJsonText(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Resolve the active site base host: XHS_TKM_SITE_HOST env wins, then config.json
 * `siteHost`, then the xiaohongshu.com default. Invalid env/config values fall back
 * safely here; the CLI rejects an invalid env value explicitly with INVALID_ARGUMENT.
 */
export function getSiteHost({ env = process.env.XHS_TKM_SITE_HOST, config = null } = {}) {
  const envHost = normalizeSiteHost(env);
  if (envHost) return envHost;
  const cfg = config && typeof config === "object" ? config : readActiveConfigSync();
  return normalizeSiteHost(cfg.siteHost) || DEFAULT_SITE_HOST;
}

export function hostMatchesSite(hostname, siteHost = getSiteHost()) {
  const h = String(hostname || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!h) return false;
  const base = normalizeSiteHost(siteHost) || DEFAULT_SITE_HOST;
  return h === base || h.endsWith(`.${base}`);
}

export function siteOrigin(siteHost = getSiteHost()) {
  return `https://www.${normalizeSiteHost(siteHost) || DEFAULT_SITE_HOST}`;
}

export function creatorOrigin(siteHost = getSiteHost()) {
  return `https://creator.${normalizeSiteHost(siteHost) || DEFAULT_SITE_HOST}`;
}

export function siteUrl(pathname, siteHost = getSiteHost()) {
  const p = String(pathname || "");
  return `${siteOrigin(siteHost)}${p.startsWith("/") ? p : `/${p}`}`;
}

export function creatorUrl(pathname, siteHost = getSiteHost()) {
  const p = String(pathname || "");
  return `${creatorOrigin(siteHost)}${p.startsWith("/") ? p : `/${p}`}`;
}

export function isAllowedSiteUrl(url, siteHost = getSiteHost()) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    return hostMatchesSite(u.hostname, siteHost);
  } catch {
    return false;
  }
}

/**
 * Account maturity safety presets configurable via `node scripts/xhs.mjs config --profile <name>`.
 */
export const ACCOUNT_PRESETS = {
  // 新号 / 养号期（极度保守）
  new: {
    profile: "new",
    autoSaveImages: true,
    requireHumanConfirm: true,
    cooldownSec: {
      comment: 300,
      reply_comment: 240,
      reply_notification: 240,
      like_notification: 40,
      react: 40,
      dm_cold: 600,
      dm_reply: 30,
      creator_publish_public: 21600,
      creator_publish_private: 120,
      creator_draft: 45,
      creator_edit: 180,
      creator_visibility: 60,
      creator_delete: 180,
    },
    hourlyLimit: {
      comment: 2,
      reply_comment: 3,
      reply_notification: 3,
      like_notification: 8,
      react: 8,
      dm_cold: 1,
      dm_reply: 10,
      creator_publish_public: 1,
      creator_publish_private: 2,
      creator_draft: 3,
      creator_edit: 2,
      creator_visibility: 3,
      creator_delete: 1,
    },
    dailyLimit: {
      comment: 4,
      reply_comment: 6,
      reply_notification: 6,
      like_notification: 20,
      react: 20,
      dm_cold: 1,
      dm_reply: 25,
      creator_publish_public: 1,
      creator_publish_private: 3,
      creator_draft: 5,
      creator_edit: 3,
      creator_visibility: 5,
      creator_delete: 2,
    },
  },
  // 普通活跃老号（默认平衡）
  normal: {
    profile: "normal",
    autoSaveImages: true,
    requireHumanConfirm: true,
    cooldownSec: {
      comment: 180,
      reply_comment: 150,
      reply_notification: 120,
      like_notification: 20,
      react: 20,
      dm_cold: 300,
      dm_reply: 20,
      creator_publish_public: 7200,
      creator_publish_private: 60,
      creator_draft: 30,
      creator_edit: 120,
      creator_visibility: 45,
      creator_delete: 120,
    },
    hourlyLimit: {
      comment: 4,
      reply_comment: 6,
      reply_notification: 6,
      like_notification: 15,
      react: 15,
      dm_cold: 2,
      dm_reply: 20,
      creator_publish_public: 1,
      creator_publish_private: 3,
      creator_draft: 5,
      creator_edit: 3,
      creator_visibility: 5,
      creator_delete: 2,
    },
    dailyLimit: {
      comment: 12,
      reply_comment: 20,
      reply_notification: 20,
      like_notification: 50,
      react: 50,
      dm_cold: 3,
      dm_reply: 60,
      creator_publish_public: 2,
      creator_publish_private: 5,
      creator_draft: 10,
      creator_edit: 5,
      creator_visibility: 10,
      creator_delete: 3,
    },
  },
  // 成熟高权重号 / 认证专业号（仍保持安全冗余）
  mature: {
    profile: "mature",
    autoSaveImages: true,
    requireHumanConfirm: true,
    cooldownSec: {
      comment: 120,
      reply_comment: 90,
      reply_notification: 90,
      like_notification: 15,
      react: 15,
      dm_cold: 240,
      dm_reply: 15,
      creator_publish_public: 3600,
      creator_publish_private: 45,
      creator_draft: 20,
      creator_edit: 90,
      creator_visibility: 30,
      creator_delete: 90,
    },
    hourlyLimit: {
      comment: 6,
      reply_comment: 10,
      reply_notification: 10,
      like_notification: 25,
      react: 25,
      dm_cold: 4,
      dm_reply: 30,
      creator_publish_public: 1,
      creator_publish_private: 4,
      creator_draft: 8,
      creator_edit: 4,
      creator_visibility: 8,
      creator_delete: 3,
    },
    dailyLimit: {
      comment: 20,
      reply_comment: 35,
      reply_notification: 35,
      like_notification: 80,
      react: 80,
      dm_cold: 5,
      dm_reply: 100,
      creator_publish_public: 3,
      creator_publish_private: 8,
      creator_draft: 15,
      creator_edit: 8,
      creator_visibility: 15,
      creator_delete: 5,
    },
  },
};

export const DEFAULT_POLICY = {
  profile: "normal",
  autoSaveImages: true,
  requireHumanConfirm: true,
  globalMinIntervalSec: 3,

  cooldownSec: {
    warmup: 15,
    feed: 5,
    search: 7,
    read_note: 4,
    read_profile: 5,
    my_activity: 5,
    notifications: 6,
    dm_list: 4,
    dm_read: 3,
    dm_poll: 5,
    comment: 180,
    reply_comment: 150,
    reply_notification: 120,
    like_notification: 20,
    react: 20,
    dm_cold: 300,
    dm_reply: 20,
    creator_read: 5,
    creator_publish_public: 7200,
    creator_publish_private: 60,
    creator_draft: 30,
    creator_draft_delete: 5,
    creator_edit: 120,
    creator_visibility: 45,
    creator_delete: 120,
  },

  hourlyLimit: {
    warmup: 10,
    feed: 25,
    search: 20,
    read_note: 35,
    read_profile: 25,
    my_activity: 15,
    notifications: 25,
    dm_list: 30,
    dm_read: 40,
    dm_poll: 30,
    comment: 4,
    reply_comment: 6,
    reply_notification: 6,
    like_notification: 15,
    react: 15,
    dm_cold: 2,
    dm_reply: 20,
    creator_read: 25,
    creator_publish_public: 1,
    creator_publish_private: 3,
    creator_draft: 5,
    creator_draft_delete: 15,
    creator_edit: 3,
    creator_visibility: 5,
    creator_delete: 2,
  },

  dailyLimit: {
    warmup: 30,
    feed: 100,
    search: 80,
    read_note: 140,
    read_profile: 70,
    my_activity: 50,
    notifications: 80,
    dm_list: 120,
    dm_read: 160,
    dm_poll: 120,
    comment: 12,
    reply_comment: 20,
    reply_notification: 20,
    like_notification: 50,
    react: 50,
    dm_cold: 3,
    dm_reply: 60,
    creator_read: 100,
    creator_publish_public: 2,
    creator_publish_private: 5,
    creator_draft: 10,
    creator_draft_delete: 30,
    creator_edit: 5,
    creator_visibility: 10,
    creator_delete: 3,
  },

  circuitBreakerSec: 1800,
  duplicateSimilarityThreshold: 0.8,
  // Exempt short natural polite replies in active DM chats (e.g. "好的谢谢", "收到") from dedup false positives
  dmReplyShortExemptChars: 8,
  // Anti-robotic human chat style length ceilings (characters; pass --allow-long to override)
  maxStyleChars: {
    dm_reply: 80,
    dm_send: 100,
    dm_cold: 100,
    comment: 220,
    reply_comment: 180,
    reply_notification: 160,
  },
  quietHours: { start: 1, end: 6.5 },
  siteHost: DEFAULT_SITE_HOST,
  auditMaxBytes: DEFAULT_AUDIT_MAX_BYTES,
};

/**
 * Action types that change visible/platform state. During quietHours (01:00-06:30
 * local time) these are blocked in preflight; read-only actions only get a warning.
 */
export const WRITE_ACTION_TYPES = [
  "comment",
  "reply_comment",
  "reply_notification",
  "like_notification",
  "react",
  "dm_send",
  "dm_cold",
  "dm_reply",
  "creator_publish_public",
  "creator_publish_private",
  "creator_draft",
  "creator_edit",
  "creator_visibility",
  "creator_delete",
  "creator_draft_delete",
];

export const WRITE_ACTION_SET = new Set(WRITE_ACTION_TYPES);

export function isWriteAction(actionType) {
  return WRITE_ACTION_SET.has(String(actionType || ""));
}

/** Single source of truth for whether public-visibility changes require --confirmed-public. */
export function humanConfirmRequired(policy = DEFAULT_POLICY) {
  return policy?.requireHumanConfirm !== false;
}

/**
 * Quiet-hours window is defined at minute resolution:
 * `start` inclusive from its first minute, `end` inclusive through its whole minute
 * (e.g. end 6.5 blocks 06:30:00-06:30:59 and releases at 06:31:00).
 */
function quietMinuteBounds(policy = DEFAULT_POLICY) {
  const q = policy?.quietHours || DEFAULT_POLICY.quietHours;
  return {
    startMin: Math.ceil(Number(q.start) * 60),
    endMin: Math.floor(Number(q.end) * 60),
  };
}

function localMinuteOfDay(nowMs) {
  const d = new Date(nowMs);
  return d.getHours() * 60 + d.getMinutes();
}

/** True when `nowMs` falls inside policy.quietHours (local time, inclusive minute bounds). */
export function isQuietHours(nowMs = Date.now(), policy = DEFAULT_POLICY) {
  const { startMin, endMin } = quietMinuteBounds(policy);
  const minute = localMinuteOfDay(nowMs);
  return minute >= startMin && minute <= endMin;
}

/** Seconds remaining until the quiet window releases (0 when not quiet). */
export function quietHoursRemainingSec(nowMs = Date.now(), policy = DEFAULT_POLICY) {
  if (!isQuietHours(nowMs, policy)) return 0;
  const { endMin } = quietMinuteBounds(policy);
  const d = new Date(nowMs);
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, endMin + 1, 0, 0);
  return Math.max(1, Math.ceil((end.getTime() - nowMs) / 1000));
}

/**
 * Universal "AI / customer-service bot" phrasing patterns that immediately break human trust
 * on Xiaohongshu across ALL topics and user-requested scenarios.
 */
export const ROBOTIC_STYLE_PATTERNS = [
  {
    id: "numbered_list",
    regex: /(?:^|\n)\s*(?:[1-9][\.、\)]|[①②③④⑤])\s*\S+[\s\S]*(?:\n\s*(?:[2-9][\.、\)]|[②③④⑤]))/,
    label: "问卷式编号列表（如 1. 2. 3.）",
  },
  {
    id: "bot_boilerplate",
    regex: /(非常感谢您的(?:耐心)?(?:回复|解答|帮助)|期待您的(?:回复|好消息)|请问以下几个问题方便告知|祝您生活愉快|很高兴为您服务|如有任何问题欢迎随时)/,
    label: "AI/客服套话",
  },
  {
    id: "formal_essay",
    regex: /首先[，,][\s\S]{4,60}其次[，,]/,
    label: "书面八股结构（首先…其次…）",
  },
];

export const CREATOR_LIMITS = {
  titleMaxWeighted: 40, // 20 Chinese/full-width chars or 40 ASCII chars
  bodyMaxChars: 1000,
  maxImages: 18,
  maxImageBytes: 32 * 1024 * 1024, // 32MB
  maxVideoBytes: 20 * 1024 * 1024 * 1024, // 20GB
  maxTags: 10,
  recommendedMaxTags: 6,
  maxAtUsers: 10,
  scheduleMinMinutes: 60,
  scheduleMaxDays: 14,
  imageExts: [".jpg", ".jpeg", ".png", ".webp"],
  videoExts: [".mp4", ".mov", ".flv", ".f4v", ".mkv", ".rm", ".rmvb", ".m4v", ".mpg", ".mpeg", ".ts"],
};

/**
 * China Advertising Law & Xiaohongshu 2025-2026 creator risk-control extreme claim patterns.
 * Triggers shadow-ban (0-impression) or compliance deduction if used in note titles/bodies.
 */
export const CREATOR_AD_EXTREME_PATTERNS = [
  {
    id: "absolute_superlative",
    regex: /(全网最低|全网第一|销量第一|第一品牌|史上最强|国家级|世界级|顶级品质|绝无仅有|独一无二)/,
    label: "广告法绝对化极限词",
  },
  {
    id: "medical_guaranteed_claim",
    regex: /(根治|包治百病|药到病除|绝对有效|100%\s*有效|百分百有效|一抹见效|三天见效|无效退款)/i,
    label: "医疗/功效夸大承诺词",
  },
  {
    id: "financial_guaranteed_claim",
    regex: /(稳赚不赔|保证赚钱|零风险|暴富秘籍|躺赚|日入过万|包过)/,
    label: "金融/收益绝对承诺词",
  },
];

export const SENSITIVE_PATTERNS = [
  {
    id: "wechat",
    regex: /(微信|微信号|绿泡泡|地球号|卫星号|加\s*[vV微威薇]|[vV][xX]\s*[:：]?\s*[a-zA-Z0-9_-]{4,}|🛰|💚)/i,
    label: "疑似微信/谐音导流词",
  },
  {
    id: "qq",
    regex: /(扣扣|[qQ]{2}\s*[:：]?\s*\d{5,}|加\s*[qQ])/i,
    label: "疑似QQ导流词",
  },
  {
    id: "phone",
    regex: /(?<!\d)1[3-9]\d{9}(?!\d)/,
    label: "疑似手机号",
  },
  {
    id: "external_url",
    regex: /(https?:\/\/|www\.|taobao\.com|tb\.cn|jd\.com|pinduoduo|xianyu|闲鱼|t\.me\/|pan\.baidu|夸克网盘)/i,
    label: "外部链接/外站或网盘引流",
  },
  {
    id: "diversion_hint",
    regex: /(看我主页|主页有联系方式|主页维|加我小号|私我发你微信|搜我同名)/i,
    label: "疑似隐蔽引流话术",
  },
  {
    id: "payment",
    regex: /(支付宝|直接转账|先付定金|扫码付款|先打款)/i,
    label: "站外交易/转账词",
  },
];

export const RISK_PAGE_PATTERNS = [
  "安全验证",
  "滑动验证",
  "滑块验证",
  "向右滑动",
  "拖动滑块",
  "操作过于频繁",
  "访问过于频繁",
  "您的账号存在异常",
  "暂时无法使用",
  "账号已被禁言",
  "禁言",
  "请先登录",
  "登录后查看更多",
  "评论功能已受限",
  "私信功能已受限",
];

/**
 * Single Source of Truth for ALL verified live Xiaohongshu DOM selectors (2026-12-15).
 * Zero scattered raw selectors inside command handlers.
 */
export const SELECTORS = {
  // Global & Sidebar
  sidebarProfileLink: 'a[href^="/user/profile/"]',
  sidebarChatLink: 'a[href^="/chat"]',
  sidebarNotifLink: 'a[href="/notification"]',
  loginModal: '.login-container, .login-modal, [class*="login-box"]',
  captchaElement: '[class*="captcha"], [id*="captcha"], [class*="verify-slider"], iframe[src*="captcha"], iframe[src*="verify"]',
  toastElement: '.reds-toast, .toast, [class*="toast"], .d-message, [role="alert"], .reds-alert',
  dialogElement: '[role="dialog"], .reds-modal, .reds-alert, [class*="verify-modal"]',

  // Explore & Cards
  exploreChannel: ".channel-container .channel, #channel-container .channel",
  searchInput: "#search-input",
  searchSugItem: ".sug-item",
  noteCard: "section.note-item",
  noteCardCover: "a.cover",
  noteCardTitle: "a.title",
  noteCardAuthor: "a.author",
  noteCardLikes: ".like-wrapper .count, .count",
  noteCardVideoIcon: ".play-icon, svg use[href*='play'], [class*='video-icon']",
  tabContentPane: ".tab-content-item",

  // Search Filters & Users
  searchChannelTab: ".channel",
  searchFilterTrigger: "div.filter",
  searchFilterPanel: ".filter-panel",
  searchFilterGroup: ".filters, .filters-wrapper > div",
  searchFilterTag: ".tags",
  userSearchCard: ".user-list-item",

  // Note Detail & Comments
  noteContainer: "#noteContainer, .note-container",
  noteScroller: ".note-scroller",
  noteCommentsFallbackScroller: ".comments-container",
  noteTitle: "#detail-title, .title",
  noteDesc: "#detail-desc, .desc",
  noteHashTags: '#detail-desc a.tag, a[id="hash-tag"], .desc a',
  noteAuthorName: ".author-container .username, .author .name",
  noteAuthorLink: '.author-container a[href*="/user/profile/"]',
  noteDate: ".bottom-container .date, .date",
  noteVideoPlayer: "video, .player-container, xg-video-container",
  noteMediaSlides: ".swiper-slide:not(.swiper-slide-duplicate) img[src], .media-container img[src]",
  likeBtn: ".engage-bar-container .like-wrapper, .interact-container .like-wrapper",
  likeUse: ".engage-bar-container .like-wrapper use, .interact-container .like-wrapper use",
  collectBtn: ".engage-bar-container .collect-wrapper, .interact-container .collect-wrapper",
  collectUse: ".engage-bar-container .collect-wrapper use, .interact-container .collect-wrapper use",
  chatCount: ".chat-wrapper .count",
  followBtn: ".author-container .follow-button, button.follow-button",
  commentInputInactive: ".inner-when-not-active, .comment-wrapper .input-box",
  commentInput: "#content-textarea",
  commentSubmitBtn: "button.btn.submit, button.submit",
  commentItem: ".comment-item",
  commentAuthorName: ".author-wrapper .name, .name",
  commentAuthorLink: '.author-wrapper a[href*="/user/profile/"], a[href*="/user/profile/"]',
  commentAuthorTag: ".author-wrapper .tag, .tag",
  commentBody: ".content, .note-text",
  commentDate: ".date, .info .date",
  commentLikes: ".like .count, .like-wrapper .count",
  commentImages: ".comment-picture img[src], .pictures img[src]",
  commentReplyBtn: ".reply.icon-container, .reply",
  commentShowMore: ".show-more",

  // User Profile & Own Profile
  profileName: ".user-name",
  profileRedId: ".user-redId",
  profileIp: ".user-IP",
  profileDesc: ".user-desc",
  profileStatsItem: ".user-interactions .clickable",
  profileImBtn: "button.xhs-user-im-btn",
  profileFollowBtn: "button.follow-button",
  ownProfileTab: ".reds-tab-item.sub-tab-list",

  // Notification (/notification)
  notifTab: ".reds-tab-item.tab-item",
  notifContainer: ".tabs-content-container .container",
  notifUserLink: '.user-info a, a[href*="/user/profile/"]',
  notifHint: ".interaction-hint",
  notifTime: ".interaction-time",
  notifContent: ".interaction-content",
  notifQuote: ".quote-info",
  notifNoteLink: 'a[href*="/explore/"], a[href*="/discovery/"]',
  notifExtraImg: ".extra img, .extra-image, img:not(.avatar-item):not(.note-content-emoji)",
  notifReplyBtn: ".action-reply",
  notifReplyTextarea: "textarea.comment-input",
  notifReplySubmit: "button.submit",
  notifLikeBtn: ".action-like .like-wrapper",
  notifLikeAction: ".action-like",

  // Web IM (/chat)
  imPage: ".xhs-im-page",
  imConvList: ".xhs-im-conv-list__scroll",
  imConvItem: ".xhs-im-conv-item",
  imConvName: ".xhs-im-conv-item__name",
  imConvTime: ".xhs-im-conv-item__time",
  imConvTop: ".xhs-im-conv-item__top",
  imConvBottom: ".xhs-im-conv-item__bottom",
  imConvBadge: ".xhs-im-conv-item__bottom-right",
  imMainPanel: ".xhs-im-view__main",
  imChatHeaderInfo: ".xhs-im-chat-window__header-info",
  imChatHeaderAvatar: ".xhs-im-chat-window__header-avatar",
  imChatHeaderName: ".xhs-im-chat-window__header-name",
  imMsgList: ".xhs-im-msg-list",
  imMsgItem: ".chat-item",
  imNickname: ".chat-item__nickname",
  imBubble: ".chat-item__bubble",
  imBubbleMe: ".chat-item__bubble--me",
  imBubbleOther: ".chat-item__bubble--other",
  imBubbleText: ".xhs-im-bubble__text",
  imBubbleImage: "img.xhs-im-bubble__image, [class*='bubble__image'] img",
  imBubbleNoteCard: ".xhs-im-bubble-card-note, .chat-item__bubble--card",
  imBubbleNoteCover: "img.xhs-im-bubble-card-note-cover, img",
  imBubbleNoteVideoIcon: ".xhs-im-bubble-card-note-video-icon",
  imBubbleVoice: "[class*='voice'], [class*='audio']",
  imHintText: ".xhs-im-hint__text",
  imEditor: '.xhs-im-input-bar-editor[contenteditable="true"]',
  imStrangerHeader: ".xhs-im-conv-list__stranger-header",
  imStrangerBackBtn: "button.xhs-im-conv-list__back-btn",

  // Creator Center (creator.xiaohongshu.com — live-verified 2026-12-16)
  creatorUploadInput: "input.upload-input",
  creatorTitleInput: 'input.d-text[placeholder*="填写标题"], input[placeholder*="标题"]',
  creatorBodyEditor: '.tiptap.ProseMirror[contenteditable="true"]',
  creatorTopicContainer: "#creator-editor-topic-container",
  creatorTopicItem: "#creator-editor-topic-container .item",
  creatorMentionItem:
    "#creator-editor-at-container .item, #creator-editor-mention-container .item, #creator-editor-topic-container .item, div.at-container .item, div.mention-container .item",
  creatorMentionNode: "a.tiptap-at, a[data-user], a[data-at], a[data-user-id], a.tiptap-mention, span[data-at]",
  creatorFeatureGuideBtn: ".feature-guide__btn",
  creatorOriginalSwitch: ".original-wrapper .d-switch-simulator",
  creatorPermissionSelect: ".permission-card-select .d-select",
  creatorPermissionOption: ".d-options .custom-option",
  creatorDeclareDropdown: ".declaration-drop-down",
  creatorDeclareOption: ".declaration-drop-down .d-option",
  creatorScheduleWrapper: ".post-time-wrapper",
  creatorScheduleSwitch: ".post-time-wrapper .d-switch-simulator",
  creatorScheduleInput: ".post-time-wrapper .date-picker-container input.d-text",
  creatorPublishBtnHost: "xhs-publish-btn",
  creatorDraftBox: ".draft-title-box",
  creatorDraftDrawer: ".draft-drawer",
  creatorNoteManagerTab: ".tab-bar .tab-item",
  creatorNoteCard: ".note-card",
  creatorNoteCardTitle: ".note-card__title",
  // Dedicated visibility label/attribute on a note card (never scan title/body text).
  // Exact live DOM class/attribute is pending live verification; absence defaults to public.
  creatorNoteCardVisibility:
    ".note-card__visibility, .note-card__permission, .note-card [data-visibility], .note-card [data-note-visibility], .note-card [class*='visibility-tag'], .note-card [class*='permission-tag']",
  creatorNoteCardTime: ".note-card__time",
  creatorNoteCardStat: ".note-card__stat",
  creatorNoteCardActionBtn: ".note-card__action-btn",
  creatorNoteCardDelBtn: ".note-card__action-btn--del",
  // Creator Center — shared dialog/dropdown/draft primitives (centralized v4.0)
  creatorShadowButton: "button, [role='button']",
  creatorModal: ".d-modal, [role='dialog']",
  creatorOriginalCheckbox: "input[type='checkbox'], .d-checkbox-simulator",
  creatorSelect: ".d-select",
  creatorNoteCardCoverImg: ".note-card__cover img",
  creatorDraftTabs: ".draft-tabs > div, .draft-tabs [class*='tab'], .draft-tabs span",
  creatorDraftTabsSimple: ".draft-tabs > div, .draft-tabs span",
  creatorDraftTabAny: ".draft-tabs *",
  creatorDraftItem: ".draft-item",
  creatorDraftDrawerItem: ".draft-drawer .draft-item",
  creatorDraftItemTitle: ".draft-title-text",
  creatorDraftItemTime: ".draft-time",
  creatorDraftDeleteBtn: ".draft-actions .btn, button, span",
  creatorDraftDeleteDialog: ".draft-delete-popconfirm, .d-popconfirm, .d-modal, [role='dialog']",
  creatorNoteDeleteDialog: ".d-modal, [role='dialog'], .d-popover",
  creatorPermissionModal: ".permission-modal",
  creatorPermissionModalSelect: ".perm-select-wrapper .d-select, .permission-row .d-select, .d-select",
  creatorPermissionModalOption: ".d-options .custom-option, .d-options .d-option, .d-options .d-grid-item",

  // Explore / Profile / Read-note extras (centralized v4.0)
  exploreEmptyContainer: ".empty-container",
  exploreEmptyState: ".empty-container, [class*='empty-page'], [class*='no-result'], .feeds-empty",
  exploreCommentsEnd: ".end-container",
  likeCount: ".engage-bar-container .like-wrapper .count, .interact-container .like-wrapper .count",
  collectCount: ".engage-bar-container .collect-wrapper .count, .interact-container .collect-wrapper .count",
  profileStatCount: ".count",
  profileStatLabel: ".shows",

  // Web IM extras (centralized v4.0)
  imConvBadgeInner: '[class*="badge"], [class*="dot"], [class*="unread"]',
  imBubbleRight: ".chat-item__content--right",
  imBubbleLeft: ".chat-item__content--left",
  imBubbleImg: ".chat-item__bubble img",
  imMsgListVoice: ".xhs-im-msg-list [class*='voice'], .xhs-im-msg-list [class*='audio']",
  imMsgListItems: ".xhs-im-msg-list .chat-item",

  // Internal temporary DOM markers (removed after each action; never sent to XHS)
  markerConv: "[data-xhs-tkm-conv]",
  markerConvSelected: '[data-xhs-tkm-conv="1"]',
  markerChannel: "[data-xhs-tkm-ch]",
  markerChannelSelected: '[data-xhs-tkm-ch="1"]',
  markerReplySkip: "[data-xhs-tkm-rskip]",
  markerProfileTab: "[data-xhs-tkm-ptab]",
  markerProfileTabSelected: '[data-xhs-tkm-ptab="1"]',
  markerTarget: "[data-xhs-tkm-target]",
  markerTargetReplyBtn: '[data-xhs-tkm-target="reply-btn"]',
  markerNotifTab: "[data-xhs-tkm-ntab]",
  markerNotifTabSelected: '[data-xhs-tkm-ntab="1"]',
  markerNotifAny: "[data-xhs-tkm-notif],[data-xhs-tkm-notif-reply]",
  markerNotifTarget: '[data-xhs-tkm-notif="target"]',
  markerNotifReply: '[data-xhs-tkm-notif-reply="1"]',
  markerLikeBtn: "[data-xhs-tkm-like-btn]",
  markerLikeBtnSelected: '[data-xhs-tkm-like-btn="1"]',
  markerLikeRow: "[data-xhs-tkm-like-row]",
  markerLikeAny: "[data-xhs-tkm-like-btn],[data-xhs-tkm-like-row]",
  notifReplyTextareaTarget: '[data-xhs-tkm-notif="target"] textarea.comment-input',
  notifReplySubmitTarget: '[data-xhs-tkm-notif="target"] button.submit',
};

/**
 * Build the per-message chat item selector from SELECTORS.imMsgItem so command
 * handlers never assemble raw CSS selector fragments inline.
 */
export function chatItemByMessageId(mid) {
  const safe = String(mid ?? "").replace(/["\\]/g, "\\$&");
  return `${SELECTORS.imMsgItem}[data-message-id="${safe}"]`;
}

/**
 * Strict per-command allowed argument whitelist (camelCase).
 * Prevents silent typo bugs like `{"dryrun": true}` accidentally executing a live send!
 * `--account` is a global option appended to every command by COMMAND_ALLOWED_ARGS below.
 */
export const GLOBAL_ARG_KEYS = ["account"];

const COMMAND_SPECIFIC_ALLOWED_ARGS = {
  doctor: ["space", "jsonFile"],
  config: ["profile", "autoSaveImages", "requireHumanConfirm", "show", "confirm", "reason", "jsonFile"],
  status: ["full", "space", "jsonFile"],
  quota: ["jsonFile"],
  "reset-breaker": ["confirm", "reason", "jsonFile"],
  warmup: ["seconds", "space", "noWait", "jsonFile"],
  "hand-off": ["space", "jsonFile"],
  finish: ["space", "keep", "jsonFile"],
  feed: ["channel", "limit", "noWait", "space", "jsonFile"],
  search: ["keyword", "type", "sort", "time", "scope", "distance", "limit", "noWait", "space", "jsonFile"],
  "read-note": [
    "url",
    "maxComments",
    "maxImages",
    "loadMore",
    "expandReplies",
    "loadAllComments",
    "commentLimit",
    "clickMoreReplies",
    "replyLimit",
    "scrollSpeed",
    "saveImages",
    "noArchive",
    "allowBareUrl",
    "noWait",
    "space",
    "jsonFile",
  ],
  "read-profile": ["url", "limit", "noWait", "space", "jsonFile"],
  "my-activity": ["tab", "limit", "noWait", "space", "jsonFile"],
  comment: ["url", "content", "dryRun", "allowSensitive", "allowLong", "allowBareUrl", "space", "jsonFile"],
  "reply-comment": ["url", "content", "commentId", "author", "matchText", "dryRun", "allowSensitive", "allowLong", "allowBareUrl", "space", "jsonFile"],
  react: ["url", "profileUrl", "like", "unlike", "collect", "uncollect", "follow", "unfollow", "dryRun", "allowBareUrl", "space", "jsonFile"],
  notifications: ["tab", "limit", "noWait", "space", "jsonFile"],
  "reply-notification": ["index", "author", "matchText", "content", "dryRun", "allowSensitive", "allowLong", "space", "jsonFile"],
  "like-notification": ["commentId", "index", "author", "matchText", "unlike", "dryRun", "space", "jsonFile"],
  "dm-list": ["limit", "unreadOnly", "strangerBox", "query", "noWait", "space", "jsonFile"],
  "dm-read": ["user", "strangerBox", "limit", "maxImages", "loadMore", "saveImages", "saveVoices", "noArchive", "noWait", "space", "jsonFile"],
  "dm-send": ["user", "profileUrl", "strangerBox", "content", "fromNote", "dryRun", "allowGroup", "allowSensitive", "allowLong", "forceRecheck", "space", "jsonFile"],
  "dm-poll-replies": ["noWait", "space", "jsonFile"],
  "archive-list": ["type", "query", "limit", "jsonFile"],
  "archive-get": ["noteId", "user", "jsonFile"],
  "creator-publish": [
    "type",
    "title",
    "content",
    "images",
    "video",
    "tags",
    "atUsers",
    "visibility",
    "draft",
    "schedule",
    "original",
    "contentDeclare",
    "dryRun",
    "allErrors",
    "confirmedPublic",
    "allowSensitive",
    "allowAdWords",
    "space",
    "jsonFile",
  ],
  "creator-list": ["tab", "limit", "noWait", "space", "jsonFile"],
  "creator-edit": [
    "noteId",
    "titleMatch",
    "title",
    "content",
    "tags",
    "visibility",
    "original",
    "contentDeclare",
    "dryRun",
    "allErrors",
    "confirmedPublic",
    "schedule",
    "allowSensitive",
    "allowAdWords",
    "space",
    "jsonFile",
  ],
  "creator-visibility": ["noteId", "titleMatch", "visibility", "confirmedPublic", "dryRun", "space", "jsonFile"],
  "creator-delete": ["noteId", "draft", "draftType", "draftId", "titleMatch", "index", "confirm", "dryRun", "space", "jsonFile"],
  "creator-analytics": ["range", "noWait", "space", "jsonFile"],
  "creator-note-stats": ["noteId", "noWait", "space", "jsonFile"],
  audit: ["limit", "action", "since"],
  mcp: ["transport", "host", "port", "token", "allowWrites", "space", "jsonFile"],
};

export const COMMAND_ALLOWED_ARGS = Object.fromEntries(
  Object.entries(COMMAND_SPECIFIC_ALLOWED_ARGS).map(([cmd, keys]) => [cmd, [...keys, ...GLOBAL_ARG_KEYS]])
);

/**
 * Boolean option registry (single source of truth for CLI parsing, typed argument
 * validation, and tools/lint.mjs). Boolean flags accept a bare `--flag`,
 * `--flag true|false`, or a JSON boolean. Any other value (0, maybe, null, ...) is
 * an INVALID_ARGUMENT instead of being silently coerced with Boolean(...).
 */
export const BOOLEAN_ARG_KEYS = [
  "autoSaveImages",
  "requireHumanConfirm",
  "show",
  "full",
  "noWait",
  "loadMore",
  "expandReplies",
  "loadAllComments",
  "clickMoreReplies",
  "saveImages",
  "noArchive",
  "allowBareUrl",
  "dryRun",
  "allowSensitive",
  "allowLong",
  "like",
  "unlike",
  "collect",
  "uncollect",
  "follow",
  "unfollow",
  "unreadOnly",
  "strangerBox",
  "saveVoices",
  "allowGroup",
  "forceRecheck",
  "draft",
  "original",
  "allErrors",
  "confirmedPublic",
  "allowAdWords",
  "confirm",
  "allowWrites",
];

/** Numeric option keys (CLI values are strings; JSON may use finite numbers). */
export const NUMERIC_ARG_KEYS = ["limit", "index", "seconds", "maxComments", "maxImages", "commentLimit", "replyLimit", "port"];

/** Keys that accept either a comma separated string or a JSON string array. */
export const STRING_LIST_ARG_KEYS = ["images", "tags", "atUsers", "keep"];

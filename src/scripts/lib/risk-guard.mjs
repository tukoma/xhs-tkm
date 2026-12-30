import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import {
  DATA_DIR,
  CONFIG_FILE,
  STATE_FILE,
  AUDIT_LOG_FILE,
  DEFAULT_POLICY,
  DEFAULT_AUDIT_MAX_BYTES,
  AUDIT_MAX_ROTATED_FILES,
  ACCOUNT_PRESETS,
  ACTIVE_ACCOUNT,
  SENSITIVE_PATTERNS,
  ROBOTIC_STYLE_PATTERNS,
  isQuietHours,
  isWriteAction,
  quietHoursRemainingSec,
  getSiteHost,
  siteUrl,
} from "./config.mjs";
import { parseJsonText } from "./json-io.mjs";

const ONE_HOUR_MS = 3600 * 1000;
const ONE_DAY_MS = 24 * 3600 * 1000;

async function ensureDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

/**
 * Atomic UTF-8 JSON file write (write temp file -> rename) to prevent corruption on crash/kill.
 */
async function atomicWriteJson(filePath, data) {
  await ensureDir();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(tmpPath, filePath);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Move a corrupt/unreadable config.json aside so the next write never destroys the
 * user's prior settings. Renaming makes this happen once: after the file is moved the
 * original path is empty and later reads simply use defaults.
 */
async function quarantineCorruptConfig(error) {
  const backupPath = `${CONFIG_FILE}.corrupt.${Date.now()}`;
  let backedUp = false;
  try {
    await fs.rename(CONFIG_FILE, backupPath);
    backedUp = true;
  } catch {
    try {
      await fs.copyFile(CONFIG_FILE, backupPath);
      backedUp = true;
    } catch {
      backedUp = false;
    }
  }
  await appendAudit({
    actionType: "config_corrupt_backup",
    status: "warn",
    backupPath: backedUp ? backupPath : null,
    error: error?.message || String(error),
  }).catch(() => {});
  return backedUp ? backupPath : null;
}

/**
 * Read config.json as a plain object. Missing file -> {}. BOM is valid encoding.
 * Invalid JSON / non-object root is backed up + audited, then treated as empty so
 * `config --show` still shows defaults instead of crashing.
 */
async function readConfigObject() {
  let raw;
  try {
    raw = await fs.readFile(CONFIG_FILE, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    await quarantineCorruptConfig(err);
    return {};
  }
  try {
    const parsed = parseJsonText(raw);
    if (!isPlainObject(parsed)) throw new Error("config.json 根必须是 JSON 对象");
    return parsed;
  } catch (err) {
    await quarantineCorruptConfig(err);
    return {};
  }
}

export async function loadPolicy() {
  await ensureDir();
  const custom = await readConfigObject();
  const preset = custom.profile && ACCOUNT_PRESETS[custom.profile] ? ACCOUNT_PRESETS[custom.profile] : {};
  return {
    ...DEFAULT_POLICY,
    ...preset,
    ...custom,
    cooldownSec: { ...DEFAULT_POLICY.cooldownSec, ...(preset.cooldownSec || {}), ...(custom.cooldownSec || {}) },
    hourlyLimit: { ...DEFAULT_POLICY.hourlyLimit, ...(preset.hourlyLimit || {}), ...(custom.hourlyLimit || {}) },
    dailyLimit: { ...DEFAULT_POLICY.dailyLimit, ...(preset.dailyLimit || {}), ...(custom.dailyLimit || {}) },
  };
}

export async function updateUserConfig(patch = {}) {
  await ensureDir();
  const existing = await readConfigObject();
  const merged = { ...existing, ...patch, updatedAt: new Date().toISOString() };
  await atomicWriteJson(CONFIG_FILE, merged);
  return await loadPolicy();
}

function emptyState() {
  return {
    version: 3,
    lastAnyActionAt: 0,
    circuitBreakerUntil: 0,
    circuitBreakerReason: null,
    // Cached logged-in account profile (TTL 24h) — eliminates redundant /explore -> /user/profile jumps!
    accountCache: null,
    // Last observed sidebar unread counts for zero-cost real-time new-message detection
    lastInboxSnapshot: null,
    // Zero-cost local user cache (userId / nickname -> redId, profileUrl) populated by read-profile & user search
    userCache: {},
    actionHistory: {},
    recentTexts: [],
    dmState: {},
  };
}

export async function loadState() {
  await ensureDir();
  try {
    const raw = await fs.readFile(STATE_FILE, "utf8");
    const parsed = parseJsonText(raw);
    if (!isPlainObject(parsed)) throw new Error("state.json 根必须是 JSON 对象");
    return { ...emptyState(), ...parsed };
  } catch (err) {
    if (err?.code !== "ENOENT") {
      // Corrupt state file: back up instead of silently wiping evidence!
      const backupPath = `${STATE_FILE}.corrupt.${Date.now()}`;
      await fs.copyFile(STATE_FILE, backupPath).catch(() => {});
      await appendAudit({ actionType: "state_corrupt_backup", status: "warn", backupPath, error: err?.message });
    }
    return emptyState();
  }
}

export async function saveState(state) {
  const cutoff = Date.now() - 48 * 3600 * 1000;
  for (const [k, arr] of Object.entries(state.actionHistory || {})) {
    state.actionHistory[k] = (arr || []).filter((ts) => ts >= cutoff);
  }
  state.recentTexts = (state.recentTexts || []).filter((r) => r.ts >= cutoff).slice(-120);
  await atomicWriteJson(STATE_FILE, state);
}

/**
 * Resolve the size-based audit rotation threshold (bytes): XHS_TKM_AUDIT_MAX_BYTES env
 * wins, then config.json `auditMaxBytes`, then the 5MB default.
 */
export function resolveAuditMaxBytes({ env = process.env.XHS_TKM_AUDIT_MAX_BYTES, config = null } = {}) {
  if (env !== undefined && env !== null && String(env).trim() !== "") {
    const n = Number(String(env).trim());
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  let cfg = config;
  if (!cfg) {
    try {
      const raw = fsSync.readFileSync(CONFIG_FILE, "utf8");
      const parsed = parseJsonText(raw);
      cfg = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      cfg = {};
    }
  }
  const configured = Number(cfg?.auditMaxBytes);
  if (Number.isFinite(configured) && configured > 0) return Math.floor(configured);
  return DEFAULT_AUDIT_MAX_BYTES;
}

async function rotateAuditIfNeeded(incomingBytes, maxBytes) {
  let st;
  try {
    st = await fs.stat(AUDIT_LOG_FILE);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
  if (!st.isFile() || st.size === 0) return false;
  if (st.size + incomingBytes <= maxBytes) return false;

  // Bounded rotation: audit.jsonl -> .1 -> .2 -> .3 (oldest dropped).
  for (let i = AUDIT_MAX_ROTATED_FILES; i >= 1; i--) {
    const dst = `${AUDIT_LOG_FILE}.${i}`;
    if (i === AUDIT_MAX_ROTATED_FILES) await fs.rm(dst, { force: true }).catch(() => {});
    const src = i === 1 ? AUDIT_LOG_FILE : `${AUDIT_LOG_FILE}.${i - 1}`;
    try {
      await fs.rename(src, dst);
    } catch (err) {
      if (err?.code !== "ENOENT") return false;
    }
  }
  return true;
}

export async function appendAudit(entry) {
  await ensureDir();
  const record = {
    ts: new Date().toISOString(),
    ...(ACTIVE_ACCOUNT ? { account: ACTIVE_ACCOUNT } : {}),
    ...entry,
  };
  const line = JSON.stringify(record) + "\n";
  const lineBytes = Buffer.byteLength(line, "utf8");
  try {
    await rotateAuditIfNeeded(lineBytes, resolveAuditMaxBytes());
  } catch {
    // Rotation is best-effort; never lose the audit line because a rename raced.
  }
  await fs.appendFile(AUDIT_LOG_FILE, line, "utf8");
}

/**
 * Parse `audit --since`: ISO 8601 time, relative duration (30m/2h/1d/45s),
 * 10-digit epoch seconds, or 13-digit epoch milliseconds.
 */
export function parseAuditSince(raw, now = Date.now()) {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --since 需要 ISO 时间、相对时长（如 30m/2h/1d）或 10/13 位时间戳。" };
  }
  const s = raw.trim();
  const rel = s.match(/^(\d+)([smhd])$/i);
  if (rel) {
    const mult = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2].toLowerCase()];
    return { ok: true, sinceMs: now - Number(rel[1]) * mult };
  }
  if (/^\d{10}$/.test(s)) return { ok: true, sinceMs: Number(s) * 1000 };
  if (/^\d{13}$/.test(s)) return { ok: true, sinceMs: Number(s) };
  const ms = Date.parse(s);
  if (Number.isFinite(ms)) return { ok: true, sinceMs: ms };
  return { ok: false, code: "INVALID_ARGUMENT", reason: `无法解析 --since "${raw}"：支持 ISO 8601 时间、相对时长（如 30m/2h/1d）或 10/13 位时间戳。` };
}

/**
 * Offline read-only audit query across the current audit.jsonl and its bounded rotated
 * archives (oldest -> newest), returning the most recent `limit` matching entries in
 * chronological order. Never creates files or directories.
 */
export async function readAuditEntries({ action = null, sinceMs = null, limit = 20, maxRotated = AUDIT_MAX_ROTATED_FILES } = {}) {
  const files = [];
  for (let i = maxRotated; i >= 1; i--) files.push(`${AUDIT_LOG_FILE}.${i}`);
  files.push(AUDIT_LOG_FILE);

  const filesRead = [];
  const entries = [];
  for (const file of files) {
    let raw;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch {
      continue;
    }
    filesRead.push(file);
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      let parsed;
      try {
        parsed = parseJsonText(s);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      if (action && parsed.actionType !== action) continue;
      if (sinceMs !== null && sinceMs !== undefined) {
        const ts = Date.parse(parsed.ts);
        if (!Number.isFinite(ts) || ts < sinceMs) continue;
      }
      entries.push(parsed);
    }
  }
  entries.sort((a, b) => {
    const ta = Date.parse(a?.ts);
    const tb = Date.parse(b?.ts);
    return (Number.isFinite(ta) ? ta : 0) - (Number.isFinite(tb) ? tb : 0);
  });
  const n = Number(limit);
  const lim = Number.isInteger(n) && n > 0 ? Math.min(500, n) : 20;
  return {
    entries: entries.slice(-lim),
    totalMatched: entries.length,
    filesRead,
    auditFile: AUDIT_LOG_FILE,
  };
}

export async function getCachedAccount(maxAgeMs = ONE_DAY_MS) {
  const state = await loadState();
  const c = state.accountCache;
  if (c && c.cachedAt && Date.now() - c.cachedAt < maxAgeMs && c.profileUrl) {
    return c;
  }
  return null;
}

export async function setCachedAccount(info) {
  if (!info?.profileUrl) return;
  const state = await loadState();
  state.accountCache = {
    ...(state.accountCache || {}),
    ...info,
    cachedAt: Date.now(),
  };
  await saveState(state);
}

export async function updateInboxSnapshot({ unreadDmCount, unreadNotifCount, directUnreadCount, groupUnreadCount }) {
  if (typeof unreadDmCount !== "number" && typeof unreadNotifCount !== "number" && typeof directUnreadCount !== "number") return null;
  const state = await loadState();
  const prev = state.lastInboxSnapshot;
  const dmCount = typeof unreadDmCount === "number" ? unreadDmCount : (prev?.unreadDmCount ?? 0);
  const notifCount = typeof unreadNotifCount === "number" ? unreadNotifCount : (prev?.unreadNotifCount ?? 0);

  const unreadDmDelta = prev ? dmCount - (prev.unreadDmCount ?? 0) : 0;
  const unreadNotifDelta = prev ? notifCount - (prev.unreadNotifCount ?? 0) : 0;

  state.lastInboxSnapshot = {
    unreadDmCount: dmCount,
    unreadNotifCount: notifCount,
    ...(typeof directUnreadCount === "number" ? { directUnreadCount } : prev?.directUnreadCount !== undefined ? { directUnreadCount: prev.directUnreadCount } : {}),
    ...(typeof groupUnreadCount === "number" ? { groupUnreadCount } : prev?.groupUnreadCount !== undefined ? { groupUnreadCount: prev.groupUnreadCount } : {}),
    observedAt: new Date().toISOString(),
  };
  await saveState(state);

  return {
    unreadDmCount: dmCount,
    unreadDmDelta,
    newDmArrived: unreadDmDelta > 0,
    unreadNotifCount: notifCount,
    unreadNotifDelta,
    newNotifArrived: unreadNotifDelta > 0,
    ...(state.lastInboxSnapshot.directUnreadCount !== undefined ? { lastKnownDirectUnread: state.lastInboxSnapshot.directUnreadCount } : {}),
    ...(state.lastInboxSnapshot.groupUnreadCount !== undefined ? { lastKnownGroupUnread: state.lastInboxSnapshot.groupUnreadCount } : {}),
  };
}

/**
 * Zero-cost local user profile cache (userId / nickname -> redId, profileUrl).
 * Populated automatically whenever read-profile or search --type 用户 runs,
 * and auto-hydrated in read-note / dm-read without extra read-profile quota cost.
 */
export async function upsertUserCache({ userId = "", nickname = "", redId = "", profileUrl = "" } = {}) {
  const uid = String(userId || "").trim();
  const name = String(nickname || "").trim();
  const rid = String(redId || "").trim();
  if (!uid && !name) return;
  const state = await loadState();
  if (!state.userCache || typeof state.userCache !== "object") state.userCache = {};
  const key = uid || `name:${name}`;
  const prev = state.userCache[key] || {};
  state.userCache[key] = {
    userId: uid || prev.userId || "",
    nickname: name || prev.nickname || "",
    redId: rid || prev.redId || "",
    profileUrl: profileUrl || prev.profileUrl || (uid ? siteUrl(`/user/profile/${uid}`) : ""),
    updatedAt: Date.now(),
  };
  // Cap cache size to 500 most recently updated users
  const entries = Object.entries(state.userCache);
  if (entries.length > 500) {
    entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    state.userCache = Object.fromEntries(entries.slice(0, 500));
  }
  await saveState(state);
}

export async function deleteUserCacheKey(key) {
  if (!key) return;
  const state = await loadState();
  if (state.userCache && Object.prototype.hasOwnProperty.call(state.userCache, key)) {
    delete state.userCache[key];
    await saveState(state);
  }
}

export async function lookupCachedUser({ userId = "", nickname = "" } = {}) {
  const uid = String(userId || "").trim();
  const name = String(nickname || "").trim();
  if (!uid && !name) return null;
  const state = await loadState();
  const cache = state.userCache || {};
  if (uid && cache[uid]) return cache[uid];
  if (name) {
    if (cache[`name:${name}`]) return cache[`name:${name}`];
    const hit = Object.values(cache).find((u) => u && u.nickname === name);
    if (hit) return hit;
  }
  return null;
}

/**
 * Calculate exact rolling-window slot unlock time across cooldown, 1h limit, and 24h limit.
 */
export function computeNextSlotInfo({ hist = [], limit1h = 50, limit24h = 150, cooldownSec = 5, now = Date.now() } = {}) {
  const sorted = [...(hist || [])].filter((t) => typeof t === "number").sort((a, b) => a - b);
  const in1h = sorted.filter((ts) => now - ts < ONE_HOUR_MS);
  const in24h = sorted.filter((ts) => now - ts < ONE_DAY_MS);
  const lastTs = sorted.length ? sorted[sorted.length - 1] : 0;

  let unlockAt = 0;
  let blockedBy = null;

  if (lastTs && cooldownSec > 0) {
    const cdAt = lastTs + cooldownSec * 1000;
    if (cdAt > now && cdAt > unlockAt) {
      unlockAt = cdAt;
      blockedBy = "cooldown";
    }
  }
  if (in1h.length >= limit1h && in1h.length > 0) {
    const hAt = in1h[0] + ONE_HOUR_MS;
    if (hAt > now && hAt > unlockAt) {
      unlockAt = hAt;
      blockedBy = "hourly_limit";
    }
  }
  if (in24h.length >= limit24h && in24h.length > 0) {
    const dAt = in24h[0] + ONE_DAY_MS;
    if (dAt > now && dAt > unlockAt) {
      unlockAt = dAt;
      blockedBy = "daily_limit";
    }
  }

  const nextSlotRemainSec = unlockAt > now ? Math.ceil((unlockAt - now) / 1000) : 0;
  return {
    used1h: in1h.length,
    used24h: in24h.length,
    nextSlotRemainSec,
    nextSlotAvailableAt: nextSlotRemainSec > 0 ? new Date(unlockAt).toISOString() : null,
    blockedBy: nextSlotRemainSec > 0 ? blockedBy : null,
  };
}

export function scanRoboticStyle(text, actionType = "dm_reply", policy = DEFAULT_POLICY) {
  const s = String(text || "").trim();
  const issues = [];
  for (const p of ROBOTIC_STYLE_PATTERNS) {
    if (p.regex.test(s)) {
      issues.push({ id: p.id, label: p.label });
    }
  }
  const maxLen = policy?.maxStyleChars?.[actionType];
  if (maxLen && s.length > maxLen) {
    issues.push({
      id: "too_long",
      label: `字数过长（当前 ${s.length} 字，建议 ≤${maxLen} 字以符合真人手机聊天习惯）`,
    });
  }
  return issues;
}

export function normalizeTextForDedup(s) {
  return (s || "").toLowerCase().replace(/[\s\p{P}]+/gu, "");
}

export function textSimilarity(a, b) {
  const na = normalizeTextForDedup(a);
  const nb = normalizeTextForDedup(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const bigrams = (s) => {
    const set = new Set();
    if (s.length < 2) {
      set.add(s);
      return set;
    }
    for (let i = 0; i < s.length - 1; i++) {
      set.add(s.slice(i, i + 2));
    }
    return set;
  };
  const sa = bigrams(na);
  const sb = bigrams(nb);
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter++;
  }
  return inter / (sa.size + sb.size - inter);
}

export function scanSensitiveContent(text) {
  const hits = [];
  for (const p of SENSITIVE_PATTERNS) {
    const m = (text || "").match(p.regex);
    if (m) {
      hits.push({ id: p.id, label: p.label, match: m[0] });
    }
  }
  return hits;
}

/**
 * Time-sensitive gates (circuit breaker + quiet hours). These are state/time dependent,
 * so they are re-evaluated in preflightCheck even when skipStatic skips text/dedup scans
 * (e.g. CLI preflight passed at 00:59:59, then a lock wait pushes the handler past 01:00).
 */
async function checkTimeSensitiveBlock(actionType, { policy, state, now, dryRun, warnings }) {
  if (state.circuitBreakerUntil > now) {
    const remainSec = Math.ceil((state.circuitBreakerUntil - now) / 1000);
    await appendAudit({ actionType, status: "blocked_circuit_breaker", dryRun, remainSec });
    return {
      allowed: false,
      blockCode: "CIRCUIT_BREAKER_ACTIVE",
      blockReason: `风控熔断器已触发（原因: ${state.circuitBreakerReason || "检测到验证/限制"}），剩余冷却 ${remainSec} 秒。请人工确认账号状态正常后再操作（确认安全后可运行 reset-breaker）。`,
      waitSec: remainSec,
      warnings,
    };
  }

  if (isQuietHours(now, policy)) {
    const q = policy.quietHours || DEFAULT_POLICY.quietHours;
    const windowText = `${String(q.start).padStart(2, "0")}:${String(Math.round((q.start % 1) * 60)).padStart(2, "0")}-${String(Math.floor(q.end)).padStart(2, "0")}:${String(Math.round((q.end % 1) * 60)).padStart(2, "0")}`;
    if (isWriteAction(actionType)) {
      const waitSec = quietHoursRemainingSec(now, policy);
      await appendAudit({ actionType, status: "blocked_quiet_hours", dryRun, waitSec });
      return {
        allowed: false,
        blockCode: "QUIET_HOURS_ACTIVE",
        blockReason: `当前处于安静时段（${windowText}）：写操作 [${actionType}] 已被阻塞，请等待 ${waitSec} 秒（${windowText.split("-")[1]} 后）再试；读操作与 warmup 仍可用。`,
        waitSec,
        warnings,
      };
    }
    warnings.push(`当前处于深夜低活跃时段（${windowText}），建议放缓频率避免异常作息风控`);
  }
  return null;
}

/**
 * Fast local static safety check (circuit breaker + sensitive words + 24h anti-duplication).
 * Runs BEFORE launching ego-browser — identically enforced for live AND --dry-run!
 */
export async function preflightStatic(actionType, { text = null, forceContent = false, allowLong = false, skipDuplicate = false, dryRun = false, now = Date.now() } = {}) {
  const policy = await loadPolicy();
  const state = await loadState();
  const warnings = [];

  const timeBlocked = await checkTimeSensitiveBlock(actionType, { policy, state, now, dryRun, warnings });
  if (timeBlocked) return timeBlocked;

  if (text) {
    const hits = scanSensitiveContent(text);
    if (hits.length > 0) {
      const desc = hits.map((h) => `${h.label}("${h.match}")`).join(", ");
      if (!forceContent) {
        await appendAudit({ actionType, status: "blocked_sensitive", dryRun, desc });
        return {
          allowed: false,
          blockCode: "SENSITIVE_CONTENT_BLOCKED",
          blockReason: `内容风控拦截：检测到高风险导流/敏感词 [${desc}]。小红书评论和私信发送联系方式/外链/隐蔽引流极易吞消息或封号。请改写文案（如确需豁免可传 --allow-sensitive）。`,
          warnings,
        };
      }
      warnings.push(`敏感词已豁免提示: ${desc}`);
    }

    // Universal anti-robotic style guard (prevents AI essays, numbered questionnaires, and bot boilerplate)
    if (!allowLong) {
      const styleIssues = scanRoboticStyle(text, actionType, policy);
      if (styleIssues.length > 0) {
        const desc = styleIssues.map((i) => i.label).join("；");
        await appendAudit({ actionType, status: "blocked_robotic_style", dryRun, desc });
        return {
          allowed: false,
          blockCode: "STYLE_TOO_ROBOTIC",
          blockReason: `拟人风格拦截：[${desc}]。小红书真人聊天讲究简短口语、一次只聊1~2个点，请改写得更像真人后再发（如确需长文可传 --allow-long）。`,
          warnings,
        };
      }
    }

    // Exempt short natural polite replies in active DM chats ("好的谢谢", "收到") from false dedup blocks
    const normLen = normalizeTextForDedup(text).length;
    const exemptShortDm =
      (actionType === "dm_reply" || actionType === "dm_send") &&
      normLen <= (policy.dmReplyShortExemptChars ?? 8);

    if (!skipDuplicate && !exemptShortDm) {
      const recent24h = (state.recentTexts || []).filter((r) => now - r.ts < ONE_DAY_MS);
      for (const prev of recent24h) {
        const sim = textSimilarity(text, prev.text);
        if (sim >= policy.duplicateSimilarityThreshold) {
          await appendAudit({ actionType, status: "blocked_duplicate", dryRun, sim: Number(sim.toFixed(2)) });
          return {
            allowed: false,
            blockCode: "DUPLICATE_CONTENT_BLOCKED",
            blockReason: `反同质化拦截：24小时内已发送过高度相似的内容（相似度 ${(sim * 100).toFixed(0)}%）。重复模板话术是小红书封号与吞评主因，请结合上下文个性化改写。`,
            warnings,
          };
        }
      }
    }
  }

  return { allowed: true, warnings };
}

/**
 * Full preflight check (static checks + global pacing + cooldown + hourly/daily quotas).
 * Loads policy & state once for optimal disk I/O efficiency.
 */
export async function preflightCheck(actionType, { text = null, dryRun = false, forceContent = false, allowLong = false, skipStatic = false, skipDuplicate = false, now = Date.now() } = {}) {
  let warnings = [];
  if (!skipStatic) {
    const staticRes = await preflightStatic(actionType, { text, forceContent, allowLong, skipDuplicate, dryRun, now });
    if (!staticRes.allowed) return staticRes;
    warnings = [...staticRes.warnings];
  } else {
    // skipStatic only skips text/dedup scans; breaker and quiet-hours are re-checked
    // against the current state/time so a boundary crossed while waiting for a lock or
    // browser startup is still blocked in the handler.
    const policy = await loadPolicy();
    const state = await loadState();
    const timeBlocked = await checkTimeSensitiveBlock(actionType, { policy, state, now, dryRun, warnings });
    if (timeBlocked) return timeBlocked;
    if (text && !allowLong) {
      // Re-check style ceiling for exact resolved actionType (e.g. dm_reply 80-char limit vs dm_send 100-char limit)
      const styleIssues = scanRoboticStyle(text, actionType, policy);
      if (styleIssues.length > 0) {
        const desc = styleIssues.map((i) => i.label).join("；");
        return {
          allowed: false,
          blockCode: "STYLE_TOO_ROBOTIC",
          blockReason: `拟人风格拦截：[${desc}]。活跃私信请精简为 10~40 字自然口语短句（如确需长文可传 --allow-long）。`,
          warnings,
        };
      }
    }
  }

  const policy = await loadPolicy();
  const state = await loadState();

  const globalGap = policy.globalMinIntervalSec ?? 3;
  const globalElapsed = state.lastAnyActionAt ? (now - state.lastAnyActionAt) / 1000 : Infinity;
  const suggestedGlobalWaitMs = !dryRun && globalElapsed < globalGap ? Math.ceil((globalGap - globalElapsed) * 1000) : 0;

  const history = state.actionHistory[actionType] || [];
  const lastTs = history.length ? history[history.length - 1] : 0;
  const cooldown = policy.cooldownSec[actionType] ?? 5;
  const hourlyMax = policy.hourlyLimit[actionType] ?? 50;
  const dailyMax = policy.dailyLimit[actionType] ?? 150;

  const count1h = history.filter((ts) => now - ts < ONE_HOUR_MS).length;
  const count24h = history.filter((ts) => now - ts < ONE_DAY_MS).length;
  const elapsedSec = lastTs ? (now - lastTs) / 1000 : Infinity;
  const cooldownRemainSec = lastTs && elapsedSec < cooldown ? Math.ceil(cooldown - elapsedSec) : 0;

  const quotaSnapshot = {
    actionType,
    count1h,
    hourlyMax,
    count24h,
    dailyMax,
    cooldownSec: cooldown,
    cooldownRemainSec,
  };

  if (cooldownRemainSec > 0) {
    if (!dryRun) {
      await appendAudit({ actionType, status: "blocked_cooldown", waitSec: cooldownRemainSec });
      return {
        allowed: false,
        blockCode: "COOLDOWN_ACTIVE",
        blockReason: `频率保护：操作 [${actionType}] 距上次仅 ${Math.floor(elapsedSec)} 秒，低于安全间隔 ${cooldown} 秒，请至少等待 ${cooldownRemainSec} 秒后再试。`,
        waitSec: cooldownRemainSec,
        warnings,
        quotaSnapshot,
      };
    }
    warnings.push(`真实执行需再冷却 ${cooldownRemainSec} 秒`);
  }

  const slotInfo = computeNextSlotInfo({ hist: history, limit1h: hourlyMax, limit24h: dailyMax, cooldownSec: cooldown, now });

  if (count1h >= hourlyMax) {
    if (!dryRun) {
      await appendAudit({ actionType, status: "blocked_hourly_limit", count1h, hourlyMax, waitSec: slotInfo.nextSlotRemainSec });
      return {
        allowed: false,
        blockCode: "HOURLY_LIMIT_REACHED",
        blockReason: `小时配额已满：操作 [${actionType}] 近1小时已执行 ${count1h}/${hourlyMax} 次，最快将在 ${slotInfo.nextSlotRemainSec} 秒后（${slotInfo.nextSlotAvailableAt}）释放 1 个滚动名额。`,
        waitSec: slotInfo.nextSlotRemainSec,
        nextSlotAvailableAt: slotInfo.nextSlotAvailableAt,
        warnings,
        quotaSnapshot,
      };
    }
    warnings.push(`小时配额已满 (${count1h}/${hourlyMax})，真实执行会被拦截（最快 ${slotInfo.nextSlotRemainSec}s 后释放）`);
  }

  if (count24h >= dailyMax) {
    if (!dryRun) {
      await appendAudit({ actionType, status: "blocked_daily_limit", count24h, dailyMax, waitSec: slotInfo.nextSlotRemainSec });
      return {
        allowed: false,
        blockCode: "DAILY_LIMIT_REACHED",
        blockReason: `每日配额已满：操作 [${actionType}] 近24小时已执行 ${count24h}/${dailyMax} 次，最快将在 ${slotInfo.nextSlotRemainSec} 秒后（${slotInfo.nextSlotAvailableAt}）释放 1 个滚动名额。`,
        waitSec: slotInfo.nextSlotRemainSec,
        nextSlotAvailableAt: slotInfo.nextSlotAvailableAt,
        warnings,
        quotaSnapshot,
      };
    }
    warnings.push(`每日配额已满 (${count24h}/${dailyMax})，真实执行会被拦截（最快 ${slotInfo.nextSlotRemainSec}s 后释放）`);
  }

  return { allowed: true, warnings, quotaSnapshot, suggestedGlobalWaitMs };
}

export async function recordAction(actionType, { text = null, meta = {} } = {}) {
  const state = await loadState();
  const now = Date.now();
  state.lastAnyActionAt = now;
  if (!state.actionHistory[actionType]) state.actionHistory[actionType] = [];
  state.actionHistory[actionType].push(now);
  if (text) {
    state.recentTexts.push({ ts: now, action: actionType, text: text.slice(0, 300) });
  }
  await saveState(state);
  await appendAudit({ actionType, status: "ok", meta });
}

export async function tripCircuitBreaker(reason) {
  const policy = await loadPolicy();
  const state = await loadState();
  state.circuitBreakerUntil = Date.now() + policy.circuitBreakerSec * 1000;
  state.circuitBreakerReason = reason;
  await saveState(state);
  await appendAudit({ actionType: "circuit_breaker", status: "tripped", reason });
}

export const RESET_BREAKER_MIN_HOLD_MS = 5 * 60 * 1000;

/**
 * Pure timing gate for reset-breaker: a trip must be at least 5 minutes old before it
 * may be cleared by hand. Trigger time is derived from `circuitBreakerUntil - circuitBreakerSec`.
 */
export function checkResetBreakerAllowed({ state = {}, policy = DEFAULT_POLICY, now = Date.now(), minHoldMs = RESET_BREAKER_MIN_HOLD_MS } = {}) {
  const until = Number(state?.circuitBreakerUntil || 0);
  if (!until || until <= now) return { ok: true };
  const breakerMs = Math.max(0, Number(policy?.circuitBreakerSec ?? DEFAULT_POLICY.circuitBreakerSec) * 1000);
  const triggeredAt = until - breakerMs;
  const elapsedMs = now - triggeredAt;
  if (elapsedMs < minHoldMs) {
    const waitSec = Math.max(1, Math.ceil((minHoldMs - elapsedMs) / 1000));
    return {
      ok: false,
      code: "RESET_TOO_SOON",
      waitSec,
      reason: `熔断器触发仅 ${Math.max(0, Math.floor(elapsedMs / 1000))} 秒，未满 5 分钟观察期，请等待 ${waitSec} 秒后再解除。`,
    };
  }
  return { ok: true };
}

export async function resetCircuitBreaker({ reason = null, now = Date.now() } = {}) {
  const policy = await loadPolicy();
  const state = await loadState();
  const gate = checkResetBreakerAllowed({ state, policy, now });
  if (!gate.ok) return gate;
  const wasActive = state.circuitBreakerUntil > now;
  const previousReason = state.circuitBreakerReason || null;
  state.circuitBreakerUntil = 0;
  state.circuitBreakerReason = null;
  await saveState(state);
  await appendAudit({
    actionType: "circuit_breaker",
    status: "reset",
    reason: reason || null,
    wasActive,
    previousReason,
  });
  return { ok: true, wasActive, reason: reason || null };
}

export async function updateDmPeerState(peerKey, patch) {
  if (!peerKey) return;
  const state = await loadState();
  state.dmState[peerKey] = {
    ...(state.dmState[peerKey] || {}),
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  await saveState(state);
}

export async function getQuotaReport() {
  const policy = await loadPolicy();
  const state = await loadState();
  const now = Date.now();
  const globalElapsed = state.lastAnyActionAt ? (now - state.lastAnyActionAt) / 1000 : Infinity;
  const globalCooldownRemainSec = state.lastAnyActionAt
    ? Math.max(0, Math.ceil((policy.globalMinIntervalSec ?? 3) - globalElapsed))
    : 0;

  const report = {};
  for (const actionType of Object.keys(policy.dailyLimit)) {
    const hist = state.actionHistory[actionType] || [];
    const lastTs = hist.length ? hist[hist.length - 1] : 0;
    const cooldownSec = policy.cooldownSec[actionType];
    const cooldownRemainSec = lastTs ? Math.max(0, Math.ceil(cooldownSec - (now - lastTs) / 1000)) : 0;
    const slot = computeNextSlotInfo({
      hist,
      limit1h: policy.hourlyLimit[actionType],
      limit24h: policy.dailyLimit[actionType],
      cooldownSec,
      now,
    });
    report[actionType] = {
      used1h: slot.used1h,
      limit1h: policy.hourlyLimit[actionType],
      used24h: slot.used24h,
      limit24h: policy.dailyLimit[actionType],
      cooldownSec,
      cooldownRemainSec,
      nextSlotRemainSec: slot.nextSlotRemainSec,
      nextSlotAvailableAt: slot.nextSlotAvailableAt,
      blockedBy: slot.blockedBy,
    };
  }
  return {
    profile: policy.profile,
    account: ACTIVE_ACCOUNT || null,
    siteHost: getSiteHost(),
    configFile: CONFIG_FILE,
    autoSaveImages: Boolean(policy.autoSaveImages),
    requireHumanConfirm: policy.requireHumanConfirm !== false,
    quietHoursActive: isQuietHours(now, policy),
    globalCooldownRemainSec,
    circuitBreakerActive: state.circuitBreakerUntil > now,
    circuitBreakerRemainSec: Math.max(0, Math.ceil((state.circuitBreakerUntil - now) / 1000)),
    circuitBreakerReason: state.circuitBreakerReason,
    cachedAccount: state.accountCache || null,
    trackedDmPeers: state.dmState,
    quotas: report,
  };
}

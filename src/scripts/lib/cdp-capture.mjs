/**
 * Passive CDP network response capture + creator analytics normalizers.
 *
 * Zero request signing: the module never constructs or sends analytics API
 * requests. It listens to the responses the creator page already fetched via
 * `page.cdp("Network.enable")` + `page.events()` (buffered CDP events) and
 * `page.cdp("Network.getResponseBody")`, matches responses by exact API path,
 * decodes base64 bodies, parses JSON, and bounds every wait with a timeout.
 *
 * Risk-control abort: main-frame navigations / document requests / API URLs
 * are classified by path only (reusing classifyRiskControl) and abort capture
 * with RISK_CONTROL_HANDOFF (captcha/verification) or AUTH_REQUIRED_HANDOFF
 * (login page).
 *
 * Pure normalizers (`normalizeCreatorAnalyticsData`,
 * `normalizeCreatorNoteStatsData`, permission classifiers) are exported so
 * tests can drive them with simulated CDP payloads and no browser.
 */
import { getSiteHost } from "./config.mjs";
import { classifyRiskControl } from "./human-sim.mjs";

export const CREATOR_API_TARGETS = Object.freeze([
  { key: "accountBase", suffixes: ["/creator/datacenter/account/base"] },
  {
    key: "audienceSourceAccount",
    suffixes: ["/creator/datacenter/audience/source/account", "/creator/datacenter/account/audience/source/account"],
  },
  { key: "noteAnalyzeList", suffixes: ["/creator/datacenter/note/analyze/list"] },
  { key: "fansOverallNew", suffixes: ["/creator/data/fans/overall_new"] },
  { key: "fansActiveNew", suffixes: ["/creator/data/fans/active_fans_new", "/active_fans_new"] },
  { key: "permissionQuery", suffixes: ["/creator/datacenter/permission/query"] },
  { key: "noteBase", suffixes: ["/creator/datacenter/note/base"] },
  { key: "noteAudienceSource", suffixes: ["/creator/datacenter/note/audience/source"] },
  { key: "noteAudienceSourceDetail", suffixes: ["/creator/datacenter/note/audience/source/detail"] },
]);

export const CREATOR_ANALYTICS_TARGET_KEYS = Object.freeze([
  "accountBase",
  "audienceSourceAccount",
  "noteAnalyzeList",
  "fansOverallNew",
  "fansActiveNew",
  "permissionQuery",
]);

export const CREATOR_NOTE_STATS_TARGET_KEYS = Object.freeze([
  "noteBase",
  "noteAudienceSource",
  "noteAudienceSourceDetail",
  "permissionQuery",
]);

export const CREATOR_ANALYTICS_REQUIRED_KEYS = Object.freeze([
  "accountBase",
  "audienceSourceAccount",
  "noteAnalyzeList",
  "fansOverallNew",
  "fansActiveNew",
]);

export const CREATOR_NOTE_STATS_REQUIRED_KEYS = Object.freeze([
  "noteBase",
  "noteAudienceSource",
  "noteAudienceSourceDetail",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Match a response URL against capture targets by exact API path suffix
 * (query string ignored; host-agnostic so rednote.com works too).
 */
export function matchCaptureTarget(rawUrl, targets = CREATOR_API_TARGETS) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ""));
  } catch {
    return null;
  }
  const pathname = parsed.pathname || "";
  for (const target of targets || []) {
    for (const suffix of target.suffixes || []) {
      if (pathname === suffix || pathname.endsWith(suffix)) return target.key;
    }
  }
  return null;
}

/** Decode a CDP Network.getResponseBody result ({ body, base64Encoded }). */
export function decodeResponseBody({ body, base64Encoded } = {}) {
  if (typeof body !== "string") return { ok: false, code: "INVALID_BODY", text: null };
  if (!base64Encoded) return { ok: true, text: body };
  if (!/^[A-Za-z0-9+/=\s]*$/.test(body)) return { ok: false, code: "BASE64_DECODE_FAILED", text: null };
  try {
    return { ok: true, text: Buffer.from(body, "base64").toString("utf8") };
  } catch {
    return { ok: false, code: "BASE64_DECODE_FAILED", text: null };
  }
}

/** Parse a captured response body as a JSON object/array payload. */
export function parseApiPayload(text) {
  try {
    const parsed = JSON.parse(String(text));
    if (parsed === null || typeof parsed !== "object") return { ok: false, code: "INVALID_JSON", payload: null };
    return { ok: true, payload: parsed };
  } catch {
    return { ok: false, code: "INVALID_JSON", payload: null };
  }
}

/**
 * Unwrap the creator API envelope `{ success, msg, data }`. Missing envelope
 * keys fall back to treating the payload itself as data.
 */
export function unwrapApiEnvelope(payload) {
  if (!isPlainObject(payload)) {
    return { ok: false, code: "API_ERROR", message: "响应体不是 JSON 对象。", data: null };
  }
  if (payload.success === false) {
    return {
      ok: false,
      code: "API_ERROR",
      message: String(payload.msg ?? payload.message ?? "接口返回 success=false"),
      data: null,
    };
  }
  if (Object.hasOwn(payload, "data")) {
    return { ok: true, code: "OK", message: payload.msg ?? null, data: payload.data };
  }
  return { ok: true, code: "OK", message: payload.msg ?? null, data: payload };
}

// ---------------------------------------------------------------------------
// Passive capture session (pure event reducer, browser-free)
// ---------------------------------------------------------------------------
export function createCaptureSession({ targetKeys = null, targets = null, siteHost = null, now = Date.now } = {}) {
  const activeTargets =
    Array.isArray(targets) && targets.length > 0
      ? targets
      : CREATOR_API_TARGETS.filter((t) => !Array.isArray(targetKeys) || targetKeys.includes(t.key));
  const pending = new Map();
  const results = {};
  const errors = [];
  const eventCounts = {};
  let blocked = null;
  let eventsSeen = 0;

  const observeUrl = (rawUrl) => {
    if (blocked) return blocked;
    let parsed;
    try {
      parsed = new URL(String(rawUrl || ""));
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const risk = classifyRiskControl({ url: parsed.href, siteHost: siteHost || getSiteHost() });
    if (risk.riskDetected) {
      blocked = {
        code: "RISK_CONTROL_HANDOFF",
        reason: `检测到风控/验证页面跳转（${risk.pathname}）：${risk.matchedTexts.join("、") || "验证码/滑块"}。`,
        url: parsed.href,
        pathname: risk.pathname,
        matchedTexts: risk.matchedTexts,
      };
    } else if (risk.loginModal) {
      blocked = {
        code: "AUTH_REQUIRED_HANDOFF",
        reason: `登录态失效，页面已跳转到登录页（${risk.pathname}）。`,
        url: parsed.href,
        pathname: risk.pathname,
      };
    }
    return blocked;
  };

  const observeEvent = async (event, { getResponseBody } = {}) => {
    if (!isPlainObject(event)) return { captured: null };
    const method = String(event.method || "");
    const params = isPlainObject(event.params) ? event.params : {};
    eventsSeen++;
    eventCounts[method] = (eventCounts[method] || 0) + 1;

    if (method === "Network.requestWillBeSent") {
      const url = params?.request?.url;
      if (url) observeUrl(url);
      return { captured: null, blocked };
    }
    if (method === "Page.frameNavigated") {
      const frame = params?.frame;
      if (frame && !frame.parentId && frame.url) observeUrl(frame.url);
      return { captured: null, blocked };
    }
    if (method === "Network.responseReceived") {
      const response = isPlainObject(params.response) ? params.response : {};
      const url = response.url || "";
      if (url) observeUrl(url);
      if (blocked) return { captured: null, blocked };
      const key = matchCaptureTarget(url, activeTargets);
      if (!key) return { captured: null };
      const status = Number(response.status || 0);
      if (status < 200 || status >= 300) {
        errors.push({ key, url, status, code: "HTTP_ERROR" });
        return { captured: null };
      }
      const requestId = params?.requestId;
      if (requestId === undefined || requestId === null) return { captured: null };
      pending.set(String(requestId), { key, url, status, mimeType: response.mimeType || "" });
      return { captured: null };
    }
    if (method === "Network.loadingFinished") {
      const requestId = params?.requestId;
      if (requestId === undefined || requestId === null) return { captured: null };
      const id = String(requestId);
      const req = pending.get(id);
      if (!req) return { captured: null };
      pending.delete(id);
      if (blocked) return { captured: null, blocked };
      if (typeof getResponseBody !== "function") {
        errors.push({ key: req.key, url: req.url, code: "BODY_READ_UNAVAILABLE" });
        return { captured: null };
      }
      try {
        const raw = await getResponseBody(requestId);
        const decoded = decodeResponseBody(raw);
        if (!decoded.ok) {
          errors.push({ key: req.key, url: req.url, code: decoded.code });
          return { captured: null };
        }
        const parsed = parseApiPayload(decoded.text);
        if (!parsed.ok) {
          errors.push({ key: req.key, url: req.url, code: parsed.code });
          return { captured: null };
        }
        results[req.key] = {
          key: req.key,
          url: req.url,
          status: req.status,
          payload: parsed.payload,
          capturedAt: now(),
        };
        return { captured: req.key };
      } catch (err) {
        errors.push({ key: req.key, url: req.url, code: "BODY_READ_FAILED", message: err?.message || String(err) });
        return { captured: null };
      }
    }
    if (method === "Network.loadingFailed") {
      const requestId = params?.requestId;
      if (requestId === undefined || requestId === null) return { captured: null };
      const id = String(requestId);
      const req = pending.get(id);
      if (req) {
        pending.delete(id);
        errors.push({ key: req.key, url: req.url, code: "REQUEST_FAILED", message: params.errorText || "loadingFailed" });
      }
      return { captured: null };
    }
    return { captured: null };
  };

  const hasKey = (key) => Object.hasOwn(results, key);

  return {
    targetKeys: activeTargets.map((t) => t.key),
    observeUrl,
    observeEvent,
    getResult: (key) => (hasKey(key) ? results[key] : null),
    getPayload: (key) => (hasKey(key) ? results[key].payload : null),
    hasKey,
    allPresent: (keys) => Array.isArray(keys) && keys.every((k) => hasKey(k)),
    hasAny: (keys) => Array.isArray(keys) && keys.some((k) => hasKey(k)),
    blocked: () => blocked,
    snapshot: () => ({
      results: { ...results },
      keys: Object.keys(results),
      errors: errors.map((e) => ({ ...e })),
      blocked: blocked ? { ...blocked } : null,
      pendingCount: pending.size,
      eventsSeen,
      eventCounts: { ...eventCounts },
    }),
  };
}

/**
 * Attach a passive capture to a live ego-browser page. Enables Network/Page
 * domains, discards stale buffered events, then polls `page.events()` on demand.
 * Never throws for CDP unavailability; callers check `unavailable` and fall back.
 */
export async function startPassiveCapture(
  page,
  {
    targetKeys = null,
    targets = null,
    siteHost = null,
    defaultTimeoutMs = 20000,
    pollIntervalMs = 250,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
  } = {}
) {
  const session = createCaptureSession({ targetKeys, targets, siteHost, now });
  let unavailable = null;
  const cdp = async (method, params) => {
    if (typeof page?.cdp !== "function") throw new Error("page.cdp is unavailable");
    return await page.cdp(method, params);
  };
  if (typeof page?.events !== "function") {
    unavailable = { code: "CDP_UNAVAILABLE", reason: "page.events() is unavailable" };
  } else {
    try {
      await cdp("Network.enable");
      await cdp("Page.enable");
      // Discard events buffered before this capture started (previous page).
      await page.events();
    } catch (err) {
      unavailable = { code: "CDP_UNAVAILABLE", reason: err?.message || String(err) };
    }
  }

  const drain = async () => {
    if (!unavailable) {
      let events = [];
      try {
        events = await page.events();
      } catch (err) {
        unavailable = { code: "CDP_UNAVAILABLE", reason: err?.message || String(err) };
      }
      if (Array.isArray(events)) {
        for (const event of events) {
          await session.observeEvent(event, {
            getResponseBody: async (requestId) => await cdp("Network.getResponseBody", { requestId }),
          });
          if (session.blocked()) break;
        }
      }
    }
    return { ...session.snapshot(), unavailable };
  };

  const waitFor = async ({ timeoutMs = defaultTimeoutMs, isDone = null, requireKeys = null, pollMs = pollIntervalMs } = {}) => {
    const deadline = now() + Math.max(0, Number(timeoutMs) || 0);
    const done = (sess) => {
      if (unavailable) return true;
      if (sess.blocked()) return true;
      if (typeof isDone === "function") return Boolean(isDone(sess));
      if (Array.isArray(requireKeys)) return sess.allPresent(requireKeys);
      return false;
    };
    let snap = await drain();
    for (;;) {
      if (snap.blocked) {
        return {
          ok: false,
          blocked: true,
          code: snap.blocked.code,
          reason: snap.blocked.reason,
          blockedInfo: snap.blocked,
          results: snap.results,
          keys: snap.keys,
          errors: snap.errors,
          unavailable: snap.unavailable,
        };
      }
      if (done(session)) {
        return {
          ok: true,
          timedOut: false,
          results: snap.results,
          keys: snap.keys,
          errors: snap.errors,
          blocked: null,
          unavailable: snap.unavailable,
        };
      }
      if (now() >= deadline) {
        return {
          ok: true,
          timedOut: true,
          results: snap.results,
          keys: snap.keys,
          errors: snap.errors,
          blocked: null,
          unavailable: snap.unavailable,
        };
      }
      await sleep(pollMs);
      snap = await drain();
    }
  };

  return {
    session,
    drain,
    waitFor,
    stop: () => {},
    blocked: () => session.blocked(),
    results: () => session.snapshot().results,
    unavailable: () => unavailable,
  };
}

// ---------------------------------------------------------------------------
// Permission classification
// ---------------------------------------------------------------------------
export function classifyCreatorPermissionText(text) {
  const s = String(text ?? "");
  if (s.includes("数据权限申请中") || s.includes("已为您申请数据权限")) return "pending";
  if (s.includes("未开通数据权限") || s.includes("暂无访问权限")) return "required";
  return null;
}

export function classifyCreatorPermissionPayload(payload) {
  const env = unwrapApiEnvelope(payload);
  if (!env.ok) return { state: "unknown", status: null, tip: env.message };
  const data = isPlainObject(env.data) ? env.data : {};
  const statusRaw = data.status ?? data.permission_status ?? data.permissionStatus ?? null;
  const status = statusRaw === null || statusRaw === "" || statusRaw === undefined ? null : Number(statusRaw);
  const tip = String(data.tip_msg ?? data.tipMsg ?? data.tip ?? data.message ?? env.message ?? "").trim();
  if (status === 2) return { state: "granted", status, tip };
  if (status === 1) return { state: "pending", status, tip };
  const tipState = classifyCreatorPermissionText(tip);
  if (tipState === "pending") return { state: "pending", status, tip };
  if (status === null && tipState === null) return { state: "unknown", status: null, tip };
  return { state: "required", status, tip };
}

export function permissionBlockedResult(state, tip = "") {
  if (state === "pending") {
    return {
      ok: false,
      blocked: true,
      code: "CREATOR_STATS_PERMISSION_PENDING",
      reason: `创作者数据权限正在申请中，请等待平台开通后再试${tip ? `（平台提示：${tip}）` : ""}。`,
      permission: { state, tip },
    };
  }
  if (state === "required") {
    return {
      ok: false,
      blocked: true,
      code: "CREATOR_STATS_PERMISSION_REQUIRED",
      reason: `尚未开通创作者数据看板权限，请先在创作者中心申请数据权限${tip ? `（平台提示：${tip}）` : ""}。`,
      permission: { state, tip },
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Shared series / time helpers
// ---------------------------------------------------------------------------
const CST_OFFSET_MS = 8 * 3600 * 1000;

export function formatCstTime(rawMs, withTime = false) {
  const n = Number(rawMs);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n < 1e11 ? n * 1000 : n; // tolerate seconds-precision timestamps
  const d = new Date(ms + CST_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  if (!withTime) return `${y}-${m}-${day}`;
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

function numberOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function pickPresent(src, defs) {
  const out = {};
  if (!isPlainObject(src)) return out;
  for (const def of defs) {
    if (Object.hasOwn(src, def.key) && src[def.key] !== undefined) out[def.label] = src[def.key];
  }
  return out;
}

function buildSeries(src, defs, withTime) {
  if (!isPlainObject(src)) return [];
  const rows = new Map();
  for (const def of defs) {
    const points = Array.isArray(src[def.key]) ? src[def.key] : null;
    if (!points) continue;
    for (const pt of points) {
      if (!isPlainObject(pt)) continue;
      const rawDate = Number(pt.date);
      if (!Number.isFinite(rawDate) || rawDate <= 0) continue;
      const time = formatCstTime(rawDate, withTime);
      if (!time) continue;
      let row = rows.get(time);
      if (!row) {
        row = { time };
        rows.set(time, row);
      }
      const count = numberOrZero(pt.count);
      const countFloat = numberOrZero(pt.count_with_double);
      row[def.label] = countFloat !== 0 ? countFloat : count;
    }
  }
  return [...rows.values()].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Creator analytics normalizers
// ---------------------------------------------------------------------------
const ACCOUNT_METRIC_DEFS = [
  { key: "impl_count", changeKey: "impl_count_rate", label: "曝光" },
  { key: "view_count", changeKey: "view_count_rate", label: "观看" },
  { key: "cover_click_rate", changeKey: "cover_click_cycle_rate", label: "封面点击率(%)" },
  { key: "avg_view_time", changeKey: "avg_view_time_rate", label: "平均观看时长(秒)" },
  { key: "video_full_view_rate", changeKey: "video_full_view_cycle_rate", label: "视频完播率(%)" },
  { key: "like_count", changeKey: "like_count_rate", label: "点赞" },
  { key: "collect_count", changeKey: "collect_count_rate", label: "收藏" },
  { key: "comment_count", changeKey: "comment_count_rate", label: "评论" },
  { key: "share_count", changeKey: "share_count_rate", label: "分享" },
  { key: "danmaku_count", changeKey: "danmaku_count_rate", label: "弹幕" },
  { key: "home_view_count", changeKey: "home_view_count_rate", label: "主页访客" },
  { key: "net_rise_fans_count", changeKey: "net_rise_fans_count_rate", label: "净涨粉" },
  { key: "rise_fans_count", changeKey: "rise_fans_count_rate", label: "新增关注" },
  { key: "loss_fans_count", changeKey: "loss_fans_count_rate", label: "取消关注" },
  { key: "publish_note_num", changeKey: "publish_note_num_rate", label: "发布笔记" },
];

const ACCOUNT_DAILY_DEFS = [
  { key: "impl_count_list", label: "曝光" },
  { key: "view_list", label: "观看" },
  { key: "cover_click_rate_list", label: "封面点击率(%)" },
  { key: "like_list", label: "点赞" },
  { key: "collect_list", label: "收藏" },
  { key: "comment_list", label: "评论" },
  { key: "share_list", label: "分享" },
  { key: "home_view_list", label: "主页访客" },
  { key: "net_rise_fans_count_list", label: "净涨粉" },
];

const FANS_METRIC_DEFS = [
  { key: "fans_count", label: "总粉丝数" },
  { key: "rise_fans_count", label: "新增粉丝数" },
  { key: "leave_fans_count", label: "流失粉丝数" },
];

const FANS_DAILY_DEFS = [
  { key: "fans_list", label: "总粉丝数" },
  { key: "rise_fans_list", label: "新增粉丝数" },
  { key: "leave_fans_list", label: "流失粉丝数" },
];

const NOTE_CORE_DEFS = [
  { key: "impl_count", label: "曝光" },
  { key: "view_count", label: "观看" },
  { key: "cover_click_rate", label: "封面点击率(%)" },
  { key: "view_time_avg", label: "平均观看时长(秒)" },
  { key: "full_view_rate", label: "完播率(%)" },
  { key: "finish5s_rate", label: "5秒完播率(%)" },
  { key: "exit_view2s_rate", label: "2秒退出率(%)" },
  { key: "interaction_rate", label: "互动率(%)" },
  { key: "rise_fans_count", label: "涨粉" },
  { key: "like_count", label: "点赞" },
  { key: "comment_count", label: "评论" },
  { key: "collect_count", label: "收藏" },
  { key: "share_count", label: "分享" },
  { key: "danmaku_count", label: "弹幕" },
];

const NOTE_FANS_SHARE_DEFS = [
  { key: "impl_count_rate_with_fans", label: "曝光" },
  { key: "view_rate_with_fans", label: "观看" },
  { key: "like_rate_with_fans", label: "点赞" },
  { key: "comment_rate_with_fans", label: "评论" },
  { key: "collect_rate_with_fans", label: "收藏" },
  { key: "share_rate_with_fans", label: "分享" },
];

const NOTE_FANS_ONLY_DEFS = [
  { key: "cover_click_rate_with_fans", label: "封面点击率(%)" },
  { key: "view_time_avg_with_fans", label: "平均观看时长(秒)" },
];

const NOTE_SERIES_DEFS = [
  { key: "imp_list", label: "曝光" },
  { key: "view_list", label: "观看" },
  { key: "like_list", label: "点赞" },
  { key: "comment_list", label: "评论" },
  { key: "collect_list", label: "收藏" },
  { key: "share_list", label: "分享" },
  { key: "rise_fans_list", label: "涨粉" },
];

const NOTE_COMPARE_LABELS = {
  clickRate: "封面点击率",
  fullViewRate: "完播率",
  fullView5sRate: "5秒完播率",
  viewTimeAvg: "平均观看时长(秒)",
  interactRate: "互动率",
  noteEngage: "互动数",
};

/**
 * Normalize captured creator analytics payloads for `range` ("7d" | "30d").
 * `results` is the capture snapshot's key -> { payload } map.
 */
export function normalizeCreatorAnalyticsData(results, { range = "7d" } = {}) {
  const resultsMap = isPlainObject(results) ? results : {};
  const periodKey = range === "30d" || range === "thirty" || range === "30" ? "thirty" : "seven";
  const apiErrors = [];
  const missing = [];

  const readEntry = (key) => {
    const entry = resultsMap[key];
    if (!entry || !isPlainObject(entry.payload)) {
      missing.push(key);
      return null;
    }
    const env = unwrapApiEnvelope(entry.payload);
    if (!env.ok) {
      apiErrors.push({ key, code: env.code, message: env.message });
      return null;
    }
    return env.data;
  };
  const pickPeriod = (data) => {
    if (!isPlainObject(data)) return null;
    if (Object.hasOwn(data, periodKey)) return data[periodKey];
    if (Object.hasOwn(data, "begin_time") || Object.hasOwn(data, "impl_count")) return data;
    return null;
  };

  const accountData = readEntry("accountBase");
  const accountPeriod = pickPeriod(accountData);
  let period = null;
  let overview = {};
  let changePercent = {};
  let daily = [];
  if (isPlainObject(accountPeriod)) {
    const begin = formatCstTime(accountPeriod.begin_time, false);
    const end = formatCstTime(accountPeriod.end_time, false);
    period = begin && end ? `${begin} 至 ${end}` : null;
    overview = pickPresent(accountPeriod, ACCOUNT_METRIC_DEFS);
    for (const def of ACCOUNT_METRIC_DEFS) {
      const displayKey = `${def.changeKey}_display`;
      const shown = accountPeriod[displayKey] === true || accountPeriod[displayKey] === "true";
      if (shown && Object.hasOwn(accountPeriod, def.changeKey) && accountPeriod[def.changeKey] !== undefined) {
        changePercent[def.label] = accountPeriod[def.changeKey];
      }
    }
    daily = buildSeries(accountPeriod, ACCOUNT_DAILY_DEFS, false);
  } else if (accountData !== null) {
    apiErrors.push({ key: "accountBase", code: "PERIOD_MISSING", message: `account/base 缺少 ${periodKey} 周期数据` });
  }

  const sourceData = readEntry("audienceSourceAccount");
  let sourceList = null;
  if (Array.isArray(sourceData)) sourceList = sourceData;
  else if (isPlainObject(sourceData)) {
    const p = pickPeriod(sourceData);
    if (Array.isArray(p)) sourceList = p;
  }
  const sourcesPercent = {};
  if (Array.isArray(sourceList)) {
    for (const item of sourceList) {
      if (!isPlainObject(item) || typeof item.title !== "string") continue;
      const num = Number(item.value);
      sourcesPercent[item.title] = Number.isFinite(num) ? num : item.value;
    }
  }

  const noteListData = readEntry("noteAnalyzeList");
  let notesTotal = 0;
  const notes = [];
  if (isPlainObject(noteListData)) {
    notesTotal = numberOrZero(noteListData.total);
    const rows = Array.isArray(noteListData.note_infos)
      ? noteListData.note_infos
      : Array.isArray(noteListData.notes)
        ? noteListData.notes
        : [];
    for (const n of rows) {
      if (!isPlainObject(n)) continue;
      const rate = Number(n.coverClickRate);
      notes.push({
        noteId: n.id ?? null,
        title: n.title ?? "",
        postTime: formatCstTime(n.post_time, true),
        impressions: numberOrZero(n.imp_count),
        views: numberOrZero(n.read_count),
        coverClickRate: Number.isFinite(rate) ? Math.round(rate * 1000) / 10 : 0,
        likes: numberOrZero(n.like_count),
        comments: numberOrZero(n.comment_count),
        collects: numberOrZero(n.fav_count),
        newFans: numberOrZero(n.increase_fans_count),
        shares: numberOrZero(n.share_count),
        viewTimeAvg: numberOrZero(n.view_time_avg),
        danmaku: numberOrZero(n.danmaku_count),
      });
    }
  }

  const fansData = readEntry("fansOverallNew");
  const fansPeriod = pickPeriod(fansData);
  const fans = pickPresent(fansPeriod, FANS_METRIC_DEFS);
  const fansDaily = buildSeries(fansPeriod, FANS_DAILY_DEFS, false);

  const activeData = readEntry("fansActiveNew");
  let activeList = null;
  if (Array.isArray(activeData)) activeList = activeData;
  else if (isPlainObject(activeData)) {
    const p = pickPeriod(activeData);
    if (Array.isArray(p)) activeList = p;
  }
  const activeFans = Array.isArray(activeList)
    ? activeList.filter(isPlainObject).map((f) => ({
        userId: f.user_id ?? f.userId ?? null,
        nickname: f.name ?? f.nickname ?? "",
        interactions: numberOrZero(f.count ?? f.interactions),
      }))
    : [];

  let permission = null;
  const permEntry = resultsMap.permissionQuery;
  if (permEntry && isPlainObject(permEntry.payload)) {
    permission = classifyCreatorPermissionPayload(permEntry.payload);
  }

  return {
    ok: true,
    range: periodKey === "thirty" ? "30d" : "7d",
    periodKey,
    period,
    overview,
    changePercent,
    daily,
    sourcesPercent,
    notesTotal,
    notes,
    fans,
    fansDaily,
    activeFans,
    permission,
    missing,
    apiErrors,
  };
}

function normalizeNoteAudience(data) {
  if (isPlainObject(data)) {
    return {
      noData: Boolean(data.no_data ?? data.noData ?? false),
      tip: data.no_data_tip_msg ?? data.noDataTipMsg ?? null,
      source: data.source ?? null,
      gender: data.gender ?? null,
      age: data.age ?? null,
      city: data.city ?? null,
      interest: data.interest ?? null,
    };
  }
  return { noData: true, tip: null, source: null, gender: null, age: null, city: null, interest: null };
}

/**
 * Normalize captured single-note analytics payloads. Returns
 * `{ ok: false, code, reason }` when note/base is missing or failed, otherwise
 * the normalized note stats object.
 */
export function normalizeCreatorNoteStatsData(results) {
  const resultsMap = isPlainObject(results) ? results : {};
  const apiErrors = [];
  const missing = [];

  const readEntry = (key, { optional = false } = {}) => {
    const entry = resultsMap[key];
    if (!entry || !isPlainObject(entry.payload)) {
      if (!optional) missing.push(key);
      return null;
    }
    const env = unwrapApiEnvelope(entry.payload);
    if (!env.ok) {
      apiErrors.push({ key, code: env.code, message: env.message });
      return null;
    }
    return env.data;
  };

  const baseData = readEntry("noteBase");
  if (baseData === null) {
    const err = apiErrors.find((e) => e.key === "noteBase");
    if (err) {
      return {
        ok: false,
        code: "CREATOR_STATS_API_ERROR",
        reason: `note/base 接口返回错误：${err.message}`,
        apiErrors,
      };
    }
    return {
      ok: false,
      code: "CREATOR_STATS_PAYLOAD_MISSING",
      reason: "未捕获到 /note/base 接口响应，无法生成笔记数据。",
      missing,
    };
  }
  const base = isPlainObject(baseData) ? baseData : {};
  const info = isPlainObject(base.note_info) ? base.note_info : null;
  if (!info || typeof info.id !== "string" || !info.id) {
    return {
      ok: false,
      code: "CREATOR_STATS_API_ERROR",
      reason: "note/base 响应缺少 note_info.id。",
      apiErrors,
    };
  }

  const topics = Array.isArray(info.tags)
    ? info.tags
        .map((t) => (isPlainObject(t) ? String(t.name ?? "").trim() : String(t ?? "").trim()))
        .filter(Boolean)
    : [];
  const compareRaw = Array.isArray(base.analyse_infos) ? base.analyse_infos : [];
  const compareWithSimilar = compareRaw.filter(isPlainObject).map((c) => {
    const quota = String(c.quota ?? "");
    return {
      metric: NOTE_COMPARE_LABELS[quota] || quota,
      value: numberOrZero(c.count),
      median: numberOrZero(c.median),
      summary: c.summary ?? "",
      level: c.special_display_v2 ?? null,
    };
  });

  const sourceData = readEntry("noteAudienceSource", { optional: true });
  const audienceData = readEntry("noteAudienceSourceDetail", { optional: true });
  let permission = null;
  const permEntry = resultsMap.permissionQuery;
  if (permEntry && isPlainObject(permEntry.payload)) {
    permission = classifyCreatorPermissionPayload(permEntry.payload);
  }

  return {
    ok: true,
    noteId: info.id,
    title: info.desc ?? "",
    type: info.type ?? null,
    postTime: formatCstTime(info.post_time, true),
    topics,
    dataUpdatedAt: formatCstTime(base.data_last_update_time, true),
    core: pickPresent(base, NOTE_CORE_DEFS),
    fansSharePercent: pickPresent(base, NOTE_FANS_SHARE_DEFS),
    fansOnly: pickPresent(base, NOTE_FANS_ONLY_DEFS),
    compareWithSimilar,
    daily: buildSeries(base.day, NOTE_SERIES_DEFS, false),
    hourly: buildSeries(base.hour, NOTE_SERIES_DEFS, true),
    sources: normalizeNoteAudience(sourceData),
    audience: normalizeNoteAudience(audienceData),
    permission,
    missing,
    apiErrors,
  };
}

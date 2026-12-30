import fs from "node:fs/promises";
import path from "node:path";
import { CREATOR_LIMITS, CREATOR_AD_EXTREME_PATTERNS } from "./config.mjs";
import { scanSensitiveContent } from "./risk-guard.mjs";
import { classifyImageSource, validateRemoteImageUrl } from "./media-ingest.mjs";

const VISIBILITY_MAP = {
  public: { value: "公开可见", key: "public" },
  公开可见: { value: "公开可见", key: "public" },
  公开: { value: "公开可见", key: "public" },
  private: { value: "仅自己可见", key: "private" },
  仅自己可见: { value: "仅自己可见", key: "private" },
  私密: { value: "仅自己可见", key: "private" },
  friends: { value: "仅互关好友可见", key: "friends" },
  mutual: { value: "仅互关好友可见", key: "friends" },
  仅互关好友可见: { value: "仅互关好友可见", key: "friends" },
};

const CONTENT_DECLARE_MAP = {
  ai: "笔记含AI合成内容",
  aigc: "笔记含AI合成内容",
  "笔记含AI合成内容": "笔记含AI合成内容",
  fictional: "虚构演绎，仅供娱乐",
  fiction: "虚构演绎，仅供娱乐",
  "虚构演绎，仅供娱乐": "虚构演绎，仅供娱乐",
  ad: "内容包含营销广告",
  marketing: "内容包含营销广告",
  "内容包含营销广告": "内容包含营销广告",
  source: "内容来源声明",
  "内容来源声明": "内容来源声明",
};

/**
 * Xiaohongshu title length rule:
 * CJK / full-width / emoji = 2 weight units; ASCII = 1 weight unit.
 * Max allowed = 40 weight units (= 20 Chinese characters).
 */
export function weightedTitleLength(title) {
  const s = String(title || "");
  let total = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) {
      total += 1;
    } else {
      total += 2;
    }
  }
  return total;
}

export function normalizeStringList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || "").trim()).filter(Boolean);
  }
  return String(raw)
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function normalizeVisibility(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ok: true, value: "仅自己可见", key: "private", defaulted: true };
  }
  const norm = String(raw).trim().toLowerCase();
  const hit = VISIBILITY_MAP[norm] || VISIBILITY_MAP[String(raw).trim()];
  if (!hit) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      reason: `无效的可见范围 "${raw}"，可选: public(公开可见) / private(仅自己可见) / friends(仅互关好友可见)`,
    };
  }
  return { ok: true, value: hit.value, key: hit.key, defaulted: false };
}

export function normalizeContentDeclare(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ok: true, value: null };
  }
  const s = String(raw).trim();
  const hit = CONTENT_DECLARE_MAP[s.toLowerCase()] || CONTENT_DECLARE_MAP[s];
  if (!hit) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      reason: `无效的内容声明 "${raw}"，可选: ai(笔记含AI合成内容) / fictional(虚构演绎，仅供娱乐) / ad(内容包含营销广告) / source(内容来源声明)`,
    };
  }
  return { ok: true, value: hit };
}

const USER_ID_HEX_RE = /^[a-f0-9]{24}$/i;

/**
 * Parse one --at-users entry. Accepted forms:
 *   - "昵称"            (nickname search, no id verification)
 *   - "昵称|24hex"      (nickname search + verified against userId, also accepts full-width ｜)
 *   - "24hex"           (user_id search, verified strictly against userId)
 * A separator whose right side is not a 24-hex id is treated as part of the nickname.
 */
export function parseAtUserTarget(raw) {
  if (typeof raw !== "string") return null;
  const original = raw.trim();
  let s = original.replace(/^@+/, "").trim();
  if (!s) return null;
  for (const sep of ["|", "｜"]) {
    if (!s.includes(sep)) continue;
    const idx = s.indexOf(sep);
    const left = s.slice(0, idx).trim();
    const right = s.slice(idx + sep.length).trim();
    if (USER_ID_HEX_RE.test(right)) {
      return { nickname: left || null, userId: right.toLowerCase(), raw: original };
    }
    return { nickname: s, userId: null, raw: original };
  }
  if (USER_ID_HEX_RE.test(s)) return { nickname: null, userId: s.toLowerCase(), raw: original };
  return { nickname: s, userId: null, raw: original };
}

export function formatAtUserTarget(target) {
  if (!target) return "";
  if (target.nickname && target.userId) return `${target.nickname}|${target.userId}`;
  return target.nickname || target.userId || "";
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function formatLocalDateTime(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function normalizeScheduleTime(raw, nowMs = Date.now()) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ok: true, formatted: null, timestamp: null };
  }
  const s = String(raw).trim();
  let dt;
  const plainMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (plainMatch) {
    const [, y, m, d, hh, mm, ss] = plainMatch;
    const ny = Number(y), nm = Number(m), nd = Number(d), nh = Number(hh), nmin = Number(mm), ns = Number(ss || 0);
    dt = new Date(ny, nm - 1, nd, nh, nmin, ns);
    // Reject silent JS Date calendar overflow (e.g. "2026-11-48 12:00" -> 2026-12-18)
    if (
      dt.getFullYear() !== ny ||
      dt.getMonth() + 1 !== nm ||
      dt.getDate() !== nd ||
      dt.getHours() !== nh ||
      dt.getMinutes() !== nmin
    ) {
      return {
        ok: false,
        code: "INVALID_SCHEDULE_TIME",
        reason: `定时发布日期不存在或溢出 "${s}"，请检查月/日/时/分是否有效。`,
      };
    }
  } else {
    dt = new Date(s);
  }
  if (Number.isNaN(dt.getTime())) {
    return {
      ok: false,
      code: "INVALID_SCHEDULE_TIME",
      reason: `无法解析定时发布时间 "${s}"，请使用 "YYYY-MM-DD HH:mm" 或标准 ISO8601 格式。`,
    };
  }
  const minMs = nowMs + CREATOR_LIMITS.scheduleMinMinutes * 60 * 1000;
  const maxMs = nowMs + CREATOR_LIMITS.scheduleMaxDays * 24 * 3600 * 1000;
  if (dt.getTime() < minMs) {
    return {
      ok: false,
      code: "INVALID_SCHEDULE_TIME",
      reason: `定时发布时间 "${formatLocalDateTime(dt)}" 过早：小红书要求定时发布至少在当前时间 ${CREATOR_LIMITS.scheduleMinMinutes} 分钟之后。`,
    };
  }
  if (dt.getTime() > maxMs) {
    return {
      ok: false,
      code: "INVALID_SCHEDULE_TIME",
      reason: `定时发布时间 "${formatLocalDateTime(dt)}" 过远：小红书要求定时发布不超过 ${CREATOR_LIMITS.scheduleMaxDays} 天。`,
    };
  }
  return { ok: true, formatted: formatLocalDateTime(dt), timestamp: dt.getTime() };
}

export const PUBLIC_CONFIRMATION_REQUIRED_MESSAGE =
  "可见范围为公开可见：请先向用户展示标题、正文、配图与声明并取得明确确认，再在运行校验器时加 --allow-public 重新校验；未确认前请改用 private 或草稿。";

export const DRY_RUN_PUBLIC_CONFIRMATION_MESSAGE =
  "可见范围为公开可见：请先向用户展示标题、正文、配图与声明并取得明确确认，再在离线 dry-run 时加 --confirmed-public 重新校验；未确认前请改用 private 或草稿。";

export const LIVE_PUBLIC_CONFIRMATION_MESSAGE =
  "可见范围为公开可见：请先向用户展示标题、正文、配图与声明并取得明确确认，再在命令中加 --confirmed-public 执行；未确认前请改用 private 或草稿。";

export const EDIT_KEEP_PUBLIC_MESSAGE =
  "目标笔记当前为公开可见：编辑后将仍为公开可见，请先取得用户明确确认，再传 --confirmed-public；未确认前请显式传 --visibility private 或 friends 下架为不可见。";

export const EDIT_PUBLIC_SCOPE_UNKNOWN_MESSAGE =
  "creator-edit 未显式指定 --visibility，且无法确认目标笔记当前可见性：为避免未确认就维持或转为公开可见，请加 --confirmed-public 确认，或显式传 --visibility private / friends。";

export const PUBLIC_CONFIRMED_WARNING =
  "公开可见已获用户明确确认（--confirmed-public）：本次 dry-run 不提交发布，正式发布前请再次核对标题、正文、配图与声明。";

export const PUBLIC_CONFIRMED_LIVE_WARNING =
  "公开可见已获用户明确确认（--confirmed-public）：请确保已获得用户对公开范围的明确同意。";

/**
 * Pure visibility-change decision shared by the validator and write handlers.
 * For creator-edit without --visibility, target visibility is used when known;
 * unknown visibility conservatively counts as public.
 */
export function resolvePublicChange({ isEdit = false, visibilityKey = null, currentVisibilityKey = null } = {}) {
  if (!isEdit) {
    return { isPublic: visibilityKey === "public", source: visibilityKey === "public" ? "explicit" : "non_public", known: true };
  }
  if (visibilityKey) {
    return { isPublic: visibilityKey === "public", source: "explicit", known: true };
  }
  if (currentVisibilityKey === "public") {
    return { isPublic: true, source: "current_public", known: true };
  }
  if (currentVisibilityKey === "private" || currentVisibilityKey === "friends") {
    return { isPublic: false, source: "current_non_public", known: true };
  }
  return { isPublic: true, source: "unknown_conservative", known: false };
}

function describePayloadValue(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Shared public-visibility confirmation failure. Used by the runtime dry-run validator
 * (--confirmed-public) and tools/validate-artifact.mjs (--allow-public) so both guards
 * return the same code and base failure fields.
 */
export function publicConfirmationFailure({ reason = PUBLIC_CONFIRMATION_REQUIRED_MESSAGE, ...extra } = {}) {
  return {
    ok: false,
    blocked: true,
    code: "PUBLIC_CONFIRMATION_REQUIRED",
    reason,
    ...extra,
  };
}

/**
 * Single source of truth for creator compliance rules.
 * Returns every violation (sensitive diversion first, then Advertising Law extreme words)
 * so fail-fast callers can take the first item while --all-errors collects both.
 */
function collectCreatorCompliance({ title = "", content = "", tags = [], allowSensitive = false, allowAdWords = false } = {}) {
  const tagText = Array.isArray(tags) ? tags.join(" ") : String(tags || "");
  const combined = `${title || ""}\n${content || ""}\n${tagText}`.trim();
  const warnings = [];
  const errors = [];

  // 1. Hard block: private diversion / external links / contact info
  const sensHits = scanSensitiveContent(combined);
  if (sensHits.length > 0) {
    const desc = sensHits.map((h) => `${h.label}("${h.match}")`).join(", ");
    if (!allowSensitive) {
      errors.push({
        ok: false,
        code: "SENSITIVE_CONTENT_BLOCKED",
        reason: `创作内容风控拦截：检测到高风险导流/敏感词 [${desc}]。小红书发帖夹带微信号/谐音/外链/联系方式极易限流15天甚至封号，请改写文案（如确需豁免请传 --allow-sensitive）。`,
        hits: sensHits,
      });
    } else {
      warnings.push(`敏感词已豁免: ${desc}`);
    }
  }

  // 2. Advertising Law extreme/absolute words
  const adHits = [];
  for (const p of CREATOR_AD_EXTREME_PATTERNS) {
    const m = combined.match(p.regex);
    if (m) adHits.push({ id: p.id, label: p.label, match: m[0] });
  }
  if (adHits.length > 0) {
    const desc = adHits.map((h) => `${h.label}("${h.match}")`).join(", ");
    if (!allowAdWords) {
      errors.push({
        ok: false,
        code: "AD_EXTREME_WORD_BLOCKED",
        reason: `创作合规拦截：检测到广告法绝对化/夸大极限词 [${desc}]，极易触发小红书限流或违规扣分。请改写为客观真实体验表述（如确为引用/评测可传 --allow-ad-words 豁免）。`,
        hits: adHits,
      });
    } else {
      warnings.push(`极限词已豁免: ${desc}`);
    }
  }

  return { errors, warnings };
}

export function scanCreatorCompliance(opts = {}) {
  const { errors, warnings } = collectCreatorCompliance(opts);
  if (errors.length > 0) return errors[0];
  return { ok: true, warnings };
}

/**
 * Validate a creator-publish / creator-edit payload.
 * Default mode keeps the original fail-fast result shape (never an errors field).
 * Pass allErrors:true (or args.allErrors for direct pure callers) to collect every
 * independent violation in original rule order; success then includes errors: [].
 */
export async function validateCreatorPayload(
  args = {},
  {
    isEdit = false,
    nowMs = Date.now(),
    allErrors,
    requirePublicConfirmation = false,
    confirmedPublic = false,
    currentVisibilityKey = null,
    live = false,
  } = {}
) {
  const isDraft = Boolean(args.draft);
  const collect = allErrors === undefined ? Boolean(args.allErrors) : Boolean(allErrors);
  const warnings = [];
  const failures = [];

  // Record a failure. Returns true when the caller must stop (fail-fast mode).
  const fail = (err) => {
    failures.push(err);
    return !collect;
  };
  const finishFailure = () => {
    const first = failures[0];
    if (!collect) return first;
    const seen = new Set();
    const errors = [];
    for (const e of failures) {
      const key = `${e.code}\u0000${e.reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      errors.push({ code: e.code, reason: e.reason });
    }
    return { ...first, errors };
  };

  // P1-4: Reject missing CLI flag values that parseCliArgs turned into boolean true.
  // P3 (v3.3): typed payload fields reject null/number/object/array too (never
  // String(null) -> "null"). A malformed field also disables the stages reading it,
  // so collect mode never emits cascading nonsense such as "media file missing: true".
  const STRING_PAYLOAD_FIELDS = new Set(["title", "content", "visibility", "schedule", "contentDeclare", "video", "type"]);
  const LIST_PAYLOAD_FIELDS = new Set(["images", "tags", "atUsers"]);
  const malformed = new Set();
  for (const field of ["title", "content", "visibility", "schedule", "contentDeclare", "video", "images", "tags", "atUsers", "type"]) {
    const value = args[field];
    if (value === undefined) continue;
    if (typeof value === "boolean") {
      malformed.add(field);
      if (fail({ ok: false, code: "INVALID_ARGUMENT", reason: `参数 --${field} 缺少值（不能单独作为布尔开关传入）。` })) {
        return finishFailure();
      }
      continue;
    }
    if (STRING_PAYLOAD_FIELDS.has(field) && typeof value !== "string") {
      malformed.add(field);
      if (
        fail({
          ok: false,
          code: "INVALID_ARGUMENT",
          reason: `参数 --${field} 必须是字符串（收到 ${describePayloadValue(value)}；不接受 null/数字/对象/数组）。`,
        })
      ) {
        return finishFailure();
      }
      continue;
    }
    if (LIST_PAYLOAD_FIELDS.has(field)) {
      const okList = typeof value === "string" || (Array.isArray(value) && value.every((x) => typeof x === "string"));
      if (!okList) {
        malformed.add(field);
        if (
          fail({
            ok: false,
            code: "INVALID_ARGUMENT",
            reason: `参数 --${field} 必须是字符串或字符串数组（收到 ${describePayloadValue(value)}${Array.isArray(value) ? "，数组元素必须都是字符串" : ""}）。`,
          })
        ) {
          return finishFailure();
        }
      }
    }
  }

  const rawImages = malformed.has("images") ? [] : normalizeStringList(args.images);
  const rawVideo = malformed.has("video") ? "" : args.video ? String(args.video).trim() : "";

  let mediaConflict = false;
  if (!malformed.has("images") && !malformed.has("video") && rawImages.length > 0 && rawVideo) {
    mediaConflict = true;
    if (
      fail({
        ok: false,
        code: "INVALID_ARGUMENT",
        reason: "不能同时传入 --images 和 --video，请选择图文笔记或视频笔记其中一种。",
      })
    ) {
      return finishFailure();
    }
  }

  let mediaType = malformed.has("type") ? null : args.type ? String(args.type).trim().toLowerCase() : null;
  if (!mediaType && !malformed.has("type")) {
    if (rawVideo) mediaType = "video";
    else if (rawImages.length > 0) mediaType = "image";
  }

  if (!isEdit && !malformed.has("type") && !malformed.has("images") && !malformed.has("video")) {
    if (!mediaType || !["image", "video"].includes(mediaType)) {
      if (fail({ ok: false, code: "INVALID_ARGUMENT", reason: "请提供至少 1 张本地图片 (--images) 或 1 个本地视频 (--video)。" })) {
        return finishFailure();
      }
    } else if (mediaType === "image" && rawImages.length === 0) {
      if (fail({ ok: false, code: "INVALID_ARGUMENT", reason: "图文笔记必须提供至少 1 张本地图片 (--images)。" })) return finishFailure();
    } else if (mediaType === "video" && !rawVideo) {
      if (fail({ ok: false, code: "INVALID_ARGUMENT", reason: "视频笔记必须提供 1 个本地视频文件 (--video)。" })) return finishFailure();
    }
  }

  // Validate media files on disk or remote image URLs. A conflicting/malformed
  // media choice is ambiguous, so skip here.
  const resolvedFiles = [];
  const remoteImages = [];
  const canCheckMediaFiles = !malformed.has("images") && !malformed.has("video") && !malformed.has("type") && !mediaConflict;
  if (canCheckMediaFiles && mediaType === "image" && rawImages.length > 0) {
    if (rawImages.length > CREATOR_LIMITS.maxImages) {
      if (
        fail({
          ok: false,
          code: "TOO_MANY_IMAGES",
          reason: `最多支持上传 ${CREATOR_LIMITS.maxImages} 张图片，当前传入 ${rawImages.length} 张。`,
        })
      ) {
        return finishFailure();
      }
    }
    for (const p of rawImages) {
      const source = classifyImageSource(p);
      if (source.kind === "invalid-url" || source.kind === "invalid") {
        if (fail({ ok: false, code: source.code, reason: source.reason })) return finishFailure();
        continue;
      }
      if (source.kind === "url") {
        // Offline-only URL guard (scheme, credentials, literal private hosts). DNS and
        // network I/O happen only on live publish, never during validation/dry-run.
        const checked = validateRemoteImageUrl(source.url);
        if (!checked.ok) {
          if (
            fail({
              ok: false,
              code: checked.code,
              reason: `远程图片 URL 校验失败: ${checked.reason}`,
              ...(checked.blockedHost ? { blockedHost: checked.blockedHost } : {}),
            })
          ) {
            return finishFailure();
          }
          continue;
        }
        remoteImages.push(checked.url);
        continue;
      }
      const abs = path.resolve(source.path);
      const ext = path.extname(abs).toLowerCase();
      if (!CREATOR_LIMITS.imageExts.includes(ext)) {
        if (
          fail({
            ok: false,
            code: "INVALID_MEDIA_FILE",
            reason: `不支持的图片格式 "${ext || "(无扩展名)"}" (${path.basename(abs)})。小红书仅支持 ${CREATOR_LIMITS.imageExts.join("/")}，不支持 gif/live 图。`,
          })
        ) {
          return finishFailure();
        }
        continue;
      }
      let st;
      try {
        st = await fs.stat(abs);
      } catch {
        if (fail({ ok: false, code: "MEDIA_FILE_NOT_FOUND", reason: `图片文件不存在: ${abs}` })) return finishFailure();
        continue;
      }
      if (!st.isFile() || st.size <= 0) {
        if (fail({ ok: false, code: "INVALID_MEDIA_FILE", reason: `图片文件无效或为空: ${abs}` })) return finishFailure();
        continue;
      }
      if (st.size > CREATOR_LIMITS.maxImageBytes) {
        if (
          fail({
            ok: false,
            code: "MEDIA_FILE_TOO_LARGE",
            reason: `图片 "${path.basename(abs)}" 超过小红书 32MB 上限 (${(st.size / 1024 / 1024).toFixed(1)}MB)。`,
          })
        ) {
          return finishFailure();
        }
        continue;
      }
      resolvedFiles.push(abs);
    }
  } else if (canCheckMediaFiles && mediaType === "video" && rawVideo) {
    if (classifyImageSource(rawVideo).kind !== "local") {
      if (
        fail({
          ok: false,
          code: "INVALID_MEDIA_FILE",
          reason: "视频仅支持本地文件路径 (--video)，不支持网络 URL 或其它协议。",
        })
      ) {
        return finishFailure();
      }
    } else {
      const abs = path.resolve(rawVideo);
      const ext = path.extname(abs).toLowerCase();
    if (!CREATOR_LIMITS.videoExts.includes(ext)) {
      if (
        fail({
          ok: false,
          code: "INVALID_MEDIA_FILE",
          reason: `不支持的视频格式 "${ext || "(无扩展名)"}" (${path.basename(abs)})。推荐使用 .mp4 或 .mov。`,
        })
      ) {
        return finishFailure();
      }
    } else {
      let st = null;
      try {
        st = await fs.stat(abs);
      } catch {
        if (fail({ ok: false, code: "MEDIA_FILE_NOT_FOUND", reason: `视频文件不存在: ${abs}` })) return finishFailure();
      }
      if (st && (!st.isFile() || st.size <= 0)) {
        if (fail({ ok: false, code: "INVALID_MEDIA_FILE", reason: `视频文件无效或为空: ${abs}` })) return finishFailure();
      } else if (st && st.size > CREATOR_LIMITS.maxVideoBytes) {
        if (fail({ ok: false, code: "MEDIA_FILE_TOO_LARGE", reason: `视频 "${path.basename(abs)}" 超过 20GB 上限。` })) return finishFailure();
      } else if (st) {
        resolvedFiles.push(abs);
      }
    }
    }
  }

  // Title validation
  let title;
  let titleWeight = 0;
  if (!malformed.has("title")) {
    title = args.title !== undefined ? String(args.title).trim() : undefined;
    if (isEdit && args.title !== undefined && title.length === 0) {
      if (fail({ ok: false, code: "INVALID_ARGUMENT", reason: "编辑笔记时 --title 不能为空字符串。" })) return finishFailure();
    }
    if (!isEdit && !isDraft && (!title || title.length === 0)) {
      if (fail({ ok: false, code: "INVALID_ARGUMENT", reason: "正式发布必须填写标题 (--title)。" })) return finishFailure();
    }
    titleWeight = title !== undefined ? weightedTitleLength(title) : 0;
    if (titleWeight > CREATOR_LIMITS.titleMaxWeighted) {
      if (
        fail({
          ok: false,
          code: "TITLE_TOO_LONG",
          reason: `标题过长：当前加权长度 ${titleWeight}/${CREATOR_LIMITS.titleMaxWeighted}（约 ${Math.ceil(titleWeight / 2)} 个汉字，小红书上限 20 个汉字或 40 个英文字符）。请精简标题后再发。`,
          titleWeight,
          maxWeight: CREATOR_LIMITS.titleMaxWeighted,
        })
      ) {
        return finishFailure();
      }
    }
  }

  // Body validation
  let content;
  if (!malformed.has("content")) {
    content = args.content !== undefined ? String(args.content).trim() : undefined;
    if (isEdit && args.content !== undefined && content.length === 0) {
      if (fail({ ok: false, code: "INVALID_ARGUMENT", reason: "编辑笔记时 --content 不能为空字符串。" })) return finishFailure();
    }
    if (!isEdit && !isDraft && (!content || content.length === 0)) {
      if (fail({ ok: false, code: "INVALID_ARGUMENT", reason: "正式发布必须填写正文 (--content)。" })) return finishFailure();
    }
    if (content !== undefined && content.length > CREATOR_LIMITS.bodyMaxChars) {
      if (
        fail({
          ok: false,
          code: "CONTENT_TOO_LONG",
          reason: `正文过长：当前 ${content.length}/${CREATOR_LIMITS.bodyMaxChars} 字，超出小红书图文/视频正文 1000 字上限。`,
        })
      ) {
        return finishFailure();
      }
    }
  }

  // Tags validation
  let tags = [];
  if (!malformed.has("tags")) {
    const rawTags = normalizeStringList(args.tags);
    tags = [...new Set(rawTags.map((t) => t.replace(/^#+/, "").trim()).filter(Boolean))];
    if (tags.length > CREATOR_LIMITS.maxTags) {
      if (
        fail({
          ok: false,
          code: "TOO_MANY_TAGS",
          reason: `话题标签过多：当前 ${tags.length} 个，超过安全上限 ${CREATOR_LIMITS.maxTags} 个（堆砌标签易被判定营销限流，建议 3~6 个精准话题）。`,
        })
      ) {
        return finishFailure();
      }
    } else if (tags.length > CREATOR_LIMITS.recommendedMaxTags) {
      warnings.push(`当前包含 ${tags.length} 个话题，建议精简至 3~6 个高相关话题以降低营销感`);
    }
  }

  // @ users validation: explicit error on overflow (never silent truncation).
  let atUsers = [];
  if (!malformed.has("atUsers")) {
    const rawAtUsers = normalizeStringList(args.atUsers);
    const parsedAtUsers = rawAtUsers.map(parseAtUserTarget).filter(Boolean);
    if (parsedAtUsers.length > CREATOR_LIMITS.maxAtUsers) {
      if (
        fail({
          ok: false,
          code: "AT_USERS_LIMIT_EXCEEDED",
          reason: `@ 用户数量过多：当前 ${parsedAtUsers.length} 个，超过上限 ${CREATOR_LIMITS.maxAtUsers} 个。请精简名单后重试（不会自动截断）。`,
          count: parsedAtUsers.length,
          max: CREATOR_LIMITS.maxAtUsers,
        })
      ) {
        return finishFailure();
      }
    } else {
      atUsers = parsedAtUsers;
    }
  }

  // Visibility (P1-5: reject explicit empty string during edit so we NEVER silently lock a public post to private!)
  let vis = { ok: false, value: null, key: null, defaulted: false };
  if (!malformed.has("visibility")) {
    if (isEdit && args.visibility !== undefined && String(args.visibility).trim() === "") {
      if (
        fail({
          ok: false,
          code: "INVALID_ARGUMENT",
          reason: "编辑笔记时 --visibility 不能为空字符串（可选 public / private / friends）。",
        })
      ) {
        return finishFailure();
      }
    } else {
      vis = isEdit && args.visibility === undefined
        ? { ok: true, value: null, key: null, defaulted: false }
        : normalizeVisibility(args.visibility);
      if (!vis.ok) {
        if (fail(vis)) return finishFailure();
      } else {
        if (vis.defaulted && !isDraft) {
          warnings.push("未显式指定 --visibility，已自动采用安全默认「仅自己可见」(private)；确认效果后可用 creator-visibility 改为公开可见。");
        }
        const publicChange = resolvePublicChange({ isEdit, visibilityKey: vis.key, currentVisibilityKey });
        if (requirePublicConfirmation && publicChange.isPublic) {
          if (!confirmedPublic) {
            let reason = live ? LIVE_PUBLIC_CONFIRMATION_MESSAGE : DRY_RUN_PUBLIC_CONFIRMATION_MESSAGE;
            if (isEdit && publicChange.source === "current_public") reason = EDIT_KEEP_PUBLIC_MESSAGE;
            else if (isEdit && publicChange.source === "unknown_conservative") reason = EDIT_PUBLIC_SCOPE_UNKNOWN_MESSAGE;
            if (fail(publicConfirmationFailure({ reason }))) return finishFailure();
          } else {
            warnings.push(live ? PUBLIC_CONFIRMED_LIVE_WARNING : PUBLIC_CONFIRMED_WARNING);
          }
        }
      }
    }
  }

  // Content declaration (2025-2026 mandatory AIGC compliance)
  let decl = { ok: false, value: null };
  if (!malformed.has("contentDeclare")) {
    decl = normalizeContentDeclare(args.contentDeclare);
    if (!decl.ok) {
      if (fail(decl)) return finishFailure();
    } else if (!decl.value && !isEdit) {
      warnings.push("合规提醒：如笔记文案或图片包含 AI 生成/辅助内容，请加 --content-declare ai（自动勾选「笔记含AI合成内容」），避免触发小红书未申报 AIGC 限流 7 天规则。");
    }
  }

  // Schedule time
  let sched = { ok: false, formatted: null, timestamp: null };
  if (!malformed.has("schedule")) {
    sched = normalizeScheduleTime(args.schedule, nowMs);
    if (!sched.ok) {
      if (fail(sched)) return finishFailure();
    } else if (sched.formatted && isDraft) {
      warnings.push("草稿模式下将忽略定时发布时间，暂存至草稿箱。");
    }
  }

  // Compliance scan (sensitive diversion + Advertising Law extreme words — across title, content, AND tags!)
  const compliance = collectCreatorCompliance({
    title: title || "",
    content: content || "",
    tags,
    allowSensitive: Boolean(args.allowSensitive),
    allowAdWords: Boolean(args.allowAdWords),
  });
  for (const err of compliance.errors) {
    if (fail(err)) return finishFailure();
  }
  warnings.push(...compliance.warnings);

  if (failures.length > 0) return finishFailure();

  return {
    ok: true,
    warnings,
    ...(collect ? { errors: [] } : {}),
    payload: {
      mediaType,
      files: resolvedFiles,
      remoteImages,
      title,
      titleWeight,
      content,
      tags,
      atUsers,
      visibility: vis.value,
      visibilityKey: vis.key,
      draft: isDraft,
      schedule: isDraft ? null : sched.formatted,
      original: args.original !== undefined ? Boolean(args.original) : undefined,
      contentDeclare: decl.value,
    },
  };
}

export function validateCreatorDeleteArgs(args = {}) {
  const isDraft = Boolean(args.draft);
  const dryRun = Boolean(args.dryRun);

  if (!dryRun && !args.confirm) {
    return {
      ok: false,
      code: "CONFIRM_REQUIRED",
      reason: "删除操作不可逆！为防止误删，请先运行 --dry-run 核对目标笔记，确认无误后显式加上 --confirm 执行删除。",
    };
  }

  if (isDraft) {
    const draftType = args.draftType ? String(args.draftType).trim().toLowerCase() : "image";
    if (!["image", "video", "图文", "视频"].includes(draftType)) {
      return { ok: false, code: "INVALID_ARGUMENT", reason: "草稿类型 --draft-type 可选 image(图文) 或 video(视频)。" };
    }
    let draftId = null;
    if (args.draftId !== undefined && args.draftId !== null) {
      if (typeof args.draftId !== "string" || args.draftId.trim() === "") {
        return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --draft-id 必须是非空字符串（请先用 --dry-run 查看草稿的 draftId）。" };
      }
      draftId = args.draftId.trim();
    }
    let titleMatch = null;
    if (args.titleMatch !== undefined && args.titleMatch !== null) {
      if (typeof args.titleMatch !== "string" || args.titleMatch.trim() === "") {
        return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --title-match 必须是非空标题关键词字符串。" };
      }
      titleMatch = args.titleMatch.trim();
    }
    let index = null;
    if (args.index !== undefined) {
      if (typeof args.index === "boolean") {
        return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --index 缺少值（必须为非负整数，且仅作草稿精确目标的附加校验）。" };
      }
      const n = Number(args.index);
      if (!Number.isInteger(n) || n < 0) {
        return { ok: false, code: "INVALID_ARGUMENT", reason: "草稿附加校验 --index 必须为非负整数（不能单独作为删除依据）。" };
      }
      index = n;
    }
    if (!draftId && !titleMatch) {
      return {
        ok: false,
        code: "PRECISE_TARGET_REQUIRED",
        reason:
          "草稿删除不再默认按位置索引（--index 0）猜删：请先运行 --dry-run 查看草稿列表的 draftId 与标题，再用 --draft-id 或 --title-match 指定精确目标（两者同传须同时匹配，--index 仅作附加校验）。",
      };
    }
    return {
      ok: true,
      mode: "draft",
      draftType: draftType === "video" || draftType === "视频" ? "video" : "image",
      draftId,
      titleMatch,
      index,
    };
  }

  const noteId = String(args.noteId || "").trim();
  if (!/^[a-f0-9]{24}$/i.test(noteId)) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      reason: "删除已发布笔记必须提供精确的 24 位十六进制 --note-id（先通过 creator-list 获取），禁止模糊删除。",
    };
  }
  return { ok: true, mode: "note", noteId };
}

/**
 * Pure precise draft selector: --draft-id (exact) and/or --title-match (substring,
 * same semantics as note title-match) must resolve to exactly one draft. --index is
 * only an optional extra constraint once a precise target is supplied.
 */
export function selectDraftTarget(items = [], { draftId = null, titleMatch = null, index = null } = {}) {
  if (!draftId && !titleMatch) {
    return {
      ok: false,
      code: "PRECISE_TARGET_REQUIRED",
      matchCount: 0,
      reason: "草稿删除需要 --draft-id 或 --title-match 精确指定目标，--index 只能作附加校验。",
    };
  }
  const list = Array.isArray(items) ? items : [];
  const matches = list.filter((item, pos) => {
    const itemIndex = Number.isInteger(item?.index) ? item.index : pos;
    if (draftId && String(item?.draftId ?? "") !== draftId) return false;
    if (titleMatch && !String(item?.title ?? "").includes(titleMatch)) return false;
    if (index !== null && index !== undefined && itemIndex !== index) return false;
    return true;
  });
  if (matches.length === 1) return { ok: true, item: matches[0], matchCount: 1 };
  if (matches.length === 0) {
    const constraints = [];
    if (draftId) constraints.push(`draftId=${draftId}`);
    if (titleMatch) constraints.push(`标题包含「${titleMatch}」`);
    if (index !== null && index !== undefined) constraints.push(`index=${index}`);
    return {
      ok: false,
      code: "DRAFT_NOT_FOUND",
      matchCount: 0,
      total: list.length,
      reason: `未在草稿箱中找到匹配 ${constraints.join(" 且 ")} 的草稿（当前共 ${list.length} 篇）。`,
    };
  }
  return {
    ok: false,
    code: "AMBIGUOUS_TARGET",
    matchCount: matches.length,
    candidates: matches.map((m) => ({ index: m?.index ?? null, draftId: m?.draftId ?? null, title: m?.title || "" })),
    reason: `匹配到 ${matches.length} 篇草稿，无法确定要删除哪一篇；请用 --draft-id 指定唯一目标，或提供更精确的 --title-match。`,
  };
}

export function isSameDraftItem(a, b) {
  if (!a || !b) return false;
  if (a.draftId && b.draftId) return String(a.draftId) === String(b.draftId);
  return String(a.title || "") === String(b.title || "") && String(a.savedTime || "") === String(b.savedTime || "");
}

export function draftStillPresent(beforeItem, afterItems = []) {
  return (afterItems || []).some((it) => isSameDraftItem(beforeItem, it));
}

export const CREATOR_TARGET_MESSAGES = {
  missing: "请提供 --note-id 或 --title-match 定位目标笔记。",
  invalidNoteId: "参数 --note-id 必须是 24 位十六进制笔记 ID（仅字母 a-f 与数字 0-9），请先用 creator-list 获取精确 ID。",
  blankTitleMatch: "参数 --title-match 不能为空白；请提供标题关键词，或改用 --note-id（24 位十六进制）。",
};

/**
 * Shared creator target locator validation for creator-edit / creator-visibility.
 * - requires noteId or titleMatch (callers may supply their existing missing-target message)
 * - a non-empty noteId must be exactly 24 hex characters
 * - a supplied titleMatch must not be whitespace only
 */
export function validateCreatorTarget(args = {}, { missingMessage = CREATOR_TARGET_MESSAGES.missing } = {}) {
  const rawNoteId = args.noteId;
  const rawTitleMatch = args.titleMatch;
  const noteIdSupplied = rawNoteId !== undefined && rawNoteId !== null;
  const titleSupplied = rawTitleMatch !== undefined && rawTitleMatch !== null;
  const noteId = noteIdSupplied ? String(rawNoteId).trim() : "";
  const titleMatch = titleSupplied ? String(rawTitleMatch).trim() : "";

  if (noteIdSupplied && typeof rawNoteId !== "string") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: CREATOR_TARGET_MESSAGES.invalidNoteId };
  }
  if (titleSupplied && typeof rawTitleMatch !== "string") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --title-match 必须是标题关键词字符串。" };
  }
  if (noteId && !/^[a-f0-9]{24}$/i.test(noteId)) {
    return { ok: false, code: "INVALID_ARGUMENT", reason: CREATOR_TARGET_MESSAGES.invalidNoteId };
  }
  if (titleSupplied && titleMatch === "") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: CREATOR_TARGET_MESSAGES.blankTitleMatch };
  }
  if (!noteId && !titleMatch) {
    return { ok: false, code: "INVALID_ARGUMENT", reason: missingMessage };
  }
  return { ok: true, noteId: noteId || null, titleMatch: titleMatch || null };
}

const VALID_CREATOR_TABS = new Set(["全部", "已发布", "审核中", "未通过", "草稿箱", "drafts", "draft"]);

export function validateCreatorListTab(raw) {
  if (typeof raw === "boolean") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --tab 缺少值（可选：全部 / 已发布 / 审核中 / 未通过 / 草稿箱）。" };
  }
  const tab = String(raw || "全部").trim();
  if (!VALID_CREATOR_TABS.has(tab) && !VALID_CREATOR_TABS.has(tab.toLowerCase())) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      reason: `无效的 --tab "${tab}"，可选：全部 / 已发布 / 审核中 / 未通过 / 草稿箱。`,
    };
  }
  return { ok: true, tab };
}

export function validateCreatorNoteId(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "缺少必需参数 --note-id（24 位十六进制笔记 ID）。" };
  }
  if (typeof raw !== "string") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --note-id 必须是 24 位十六进制字符串。" };
  }
  const noteId = raw.trim();
  if (!USER_ID_HEX_RE.test(noteId)) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      reason: `无效的 --note-id "${noteId}"：必须是 24 位十六进制笔记 ID（仅字母 a-f 与数字 0-9）。`,
    };
  }
  return { ok: true, noteId: noteId.toLowerCase() };
}

export function validateCreatorAnalyticsRange(raw) {
  if (typeof raw === "boolean") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --range 缺少值（可选：7d / 30d）。" };
  }
  const r = String(raw || "7d").trim().toLowerCase();
  if (r === "7d" || r === "7" || r === "近7日") return { ok: true, range: "7d", label: "近7日" };
  if (r === "30d" || r === "30" || r === "近30日") return { ok: true, range: "30d", label: "近30日" };
  return {
    ok: false,
    code: "INVALID_ARGUMENT",
    reason: `无效的统计周期 --range "${raw}"，仅支持 7d（近7日）或 30d（近30日）。`,
  };
}

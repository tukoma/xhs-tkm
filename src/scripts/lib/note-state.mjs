/**
 * Pure note-detail state enrichment (window.__INITIAL_STATE__.note.noteDetailMap).
 * Adds fields without removing/renaming/overwriting DOM-extracted values and reports
 * a structural contract so platform drift is visible instead of silently missing data.
 * No network access, no browser coupling.
 */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function typeMatches(value, expected) {
  if (expected === "array") return Array.isArray(value);
  if (expected === "object") return isPlainObject(value);
  return typeof value === expected;
}

const NOTE_FIELD_CHECKS = [
  ["noteId", "string"],
  ["title", "string"],
  ["desc", "string"],
  ["user", "object"],
  ["interactInfo", "object"],
  ["tagList", "array"],
  ["imageList", "array"],
  ["atUserList", "array"],
  ["lastUpdateTime", "number"],
  ["time", "number"],
];

const INTERACT_FIELD_CHECKS = [
  ["likedCount", "string"],
  ["collectedCount", "string"],
  ["commentCount", "string"],
  ["niceCount", "string"],
  ["shareCount", "string"],
  ["relation", "string"],
];

const COMMENTS_FIELD_CHECKS = [
  ["list", "array"],
  ["cursor", "string"],
  ["hasMore", "boolean"],
];

const COMMENT_FIELD_CHECKS = [
  ["id", "string"],
  ["content", "string"],
  ["userInfo", "object"],
  ["subComments", "array"],
  ["subCommentCount", "string"],
  ["subCommentHasMore", "boolean"],
  ["subCommentCursor", "string"],
  ["status", "number"],
  ["invalid", "boolean"],
  ["pictures", "array"],
  ["atUsers", "array"],
];

const SUBCOMMENT_FIELD_CHECKS = [
  ["id", "string"],
  ["content", "string"],
  ["userInfo", "object"],
  ["createTime", "number"],
  ["status", "number"],
  ["invalid", "boolean"],
  ["likeCount", "string"],
  ["pictures", "array"],
  ["atUsers", "array"],
];

/**
 * Pick the noteDetailMap entry for the current note: exact noteId first, then the
 * only entry when the map has exactly one (SPA may rewrite the URL id).
 */
export function resolveNoteDetailEntry(noteDetailMap, { noteId = "" } = {}) {
  if (!isPlainObject(noteDetailMap)) {
    return { ok: false, reason: "noteDetailMap_missing", entryId: null, entry: null };
  }
  const id = String(noteId || "").trim();
  if (id && Object.prototype.hasOwnProperty.call(noteDetailMap, id)) {
    return { ok: true, entryId: id, entry: noteDetailMap[id] };
  }
  const keys = Object.keys(noteDetailMap);
  const objectKeys = keys.filter((k) => isPlainObject(noteDetailMap[k]));
  if (objectKeys.length === 1) {
    return { ok: true, entryId: objectKeys[0], entry: noteDetailMap[objectKeys[0]] };
  }
  return { ok: false, reason: objectKeys.length ? "ambiguous" : "empty", entryId: null, entry: null };
}

/**
 * Structural contract for a noteDetailMap entry observed from XHS web state.
 * Returns the exact missing/mistyped key paths; empty missingKeys means ok.
 */
export function validateNoteStateContract(entry) {
  if (!isPlainObject(entry)) return { ok: false, missingKeys: ["noteDetailMap entry"] };
  const missingKeys = [];

  const note = entry.note;
  if (!isPlainObject(note)) {
    missingKeys.push("note");
  } else {
    for (const [key, expected] of NOTE_FIELD_CHECKS) {
      if (!typeMatches(note[key], expected)) missingKeys.push(`note.${key}`);
    }
    if (isPlainObject(note.interactInfo)) {
      for (const [key, expected] of INTERACT_FIELD_CHECKS) {
        if (!typeMatches(note.interactInfo[key], expected)) missingKeys.push(`note.interactInfo.${key}`);
      }
    }
  }

  const comments = entry.comments;
  if (!isPlainObject(comments)) {
    missingKeys.push("comments");
  } else {
    for (const [key, expected] of COMMENTS_FIELD_CHECKS) {
      if (!typeMatches(comments[key], expected)) missingKeys.push(`comments.${key}`);
    }
    if (Array.isArray(comments.list) && comments.list.length > 0) {
      const first = comments.list[0];
      if (!isPlainObject(first)) {
        missingKeys.push("comments.list[0]");
      } else {
        for (const [key, expected] of COMMENT_FIELD_CHECKS) {
          if (!typeMatches(first[key], expected)) missingKeys.push(`comments.list[0].${key}`);
        }
        if (Array.isArray(first.subComments) && first.subComments.length > 0) {
          const sub = first.subComments[0];
          if (!isPlainObject(sub)) {
            missingKeys.push("comments.list[0].subComments[0]");
          } else {
            for (const [key, expected] of SUBCOMMENT_FIELD_CHECKS) {
              if (!typeMatches(sub[key], expected)) missingKeys.push(`comments.list[0].subComments[0].${key}`);
            }
          }
        }
      }
    }
  }

  return { ok: missingKeys.length === 0, missingKeys };
}

export function extractAtUserNames(atUsers = []) {
  return (Array.isArray(atUsers) ? atUsers : [])
    .map((u) => {
      if (typeof u === "string") return u;
      if (u && typeof u === "object") return u.nickname || u.name || u.userName || u.nickName || "";
      return "";
    })
    .map((s) => String(s).trim())
    .filter(Boolean);
}

function mapImageMeta(imageList = []) {
  return imageList.map((img) => ({
    width: img?.width ?? null,
    height: img?.height ?? null,
    livePhoto: img?.livePhoto ?? null,
    stream: cloneJson(img?.stream ?? null),
    urlDefault: img?.urlDefault ?? null,
    traceId: img?.traceId ?? null,
    url: img?.urlDefault || img?.url || img?.urlPre || null,
  }));
}

// ---------------------------------------------------------------------------
// Video notes: streams grouped by codec + SRT subtitles parsed from mediaV2
// ---------------------------------------------------------------------------
const VIDEO_CODECS = ["h264", "h265", "av1", "h266"];

function parseMaybeJsonString(value) {
  if (typeof value !== "string") return value;
  const s = value.trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function finiteNumberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonEmptyStringOrNull(value) {
  return typeof value === "string" && value ? value : null;
}

function normalizeVideoStream(stream) {
  if (!isPlainObject(stream)) return null;
  return {
    masterUrl: nonEmptyStringOrNull(stream.masterUrl),
    backupUrls: Array.isArray(stream.backupUrls) ? stream.backupUrls.filter((u) => typeof u === "string" && u) : [],
    format: nonEmptyStringOrNull(stream.format),
    width: finiteNumberOrNull(stream.width),
    height: finiteNumberOrNull(stream.height),
    duration: finiteNumberOrNull(stream.duration),
    size: finiteNumberOrNull(stream.size),
    fps: finiteNumberOrNull(stream.fps),
    rotate: finiteNumberOrNull(stream.rotate),
    qualityType: nonEmptyStringOrNull(stream.qualityType),
    streamType: finiteNumberOrNull(stream.streamType),
    streamDesc: nonEmptyStringOrNull(stream.streamDesc),
    videoCodec: nonEmptyStringOrNull(stream.videoCodec),
    audioCodec: nonEmptyStringOrNull(stream.audioCodec),
    videoBitrate: finiteNumberOrNull(stream.videoBitrate),
    avgBitrate: finiteNumberOrNull(stream.avgBitrate),
    audioBitrate: finiteNumberOrNull(stream.audioBitrate),
  };
}

/**
 * Parse mediaV2.video.subtitles (mediaV2 is a stringified copy of media whose
 * subtitles map is keyed by language, or occasionally a plain array). Returns
 * flattened [{ url, language, format, type }]; unparseable input yields [].
 */
export function extractVideoSubtitles(mediaV2) {
  const v2 = parseMaybeJsonString(mediaV2);
  if (!isPlainObject(v2) || !isPlainObject(v2.video)) return [];
  const rawSubtitles = parseMaybeJsonString(v2.video.subtitles);
  const out = [];
  const remember = (entry, languageFromKey = null) => {
    if (!isPlainObject(entry)) return;
    const url = [entry.url, entry.srt, entry.srtUrl, entry.fileUrl].find((u) => typeof u === "string" && u) || null;
    if (!url) return;
    out.push({
      url,
      language: entry.language ?? entry.lang ?? languageFromKey ?? null,
      format: entry.format ?? null,
      type: entry.type ?? null,
    });
  };
  if (Array.isArray(rawSubtitles)) {
    for (const entry of rawSubtitles) remember(entry);
  } else if (isPlainObject(rawSubtitles)) {
    for (const [language, value] of Object.entries(rawSubtitles)) {
      if (Array.isArray(value)) {
        for (const entry of value) remember(entry, language);
      } else {
        remember(value, language);
      }
    }
  }
  return out;
}

/**
 * Normalize note.video from __INITIAL_STATE__: videoId, duration, first-frame /
 * thumbnail file ids, streams grouped by codec (h264/h265/av1/h266 plus any extra
 * codec key the platform adds), and parsed SRT subtitles. Returns null when the
 * state slice carries no recognizable video data.
 */
export function extractVideoDetails(videoRaw) {
  if (!isPlainObject(videoRaw)) return null;
  const image = isPlainObject(videoRaw.image) ? videoRaw.image : {};
  const capa = isPlainObject(videoRaw.capa) ? videoRaw.capa : {};
  const media = isPlainObject(videoRaw.media) ? videoRaw.media : {};
  const mediaVideo = isPlainObject(media.video) ? media.video : {};
  const streamMap = isPlainObject(media.stream)
    ? media.stream
    : isPlainObject(videoRaw.stream)
      ? videoRaw.stream
      : {};

  const streams = {};
  const codecKeys = [...new Set([...VIDEO_CODECS, ...Object.keys(streamMap)])];
  for (const codec of codecKeys) {
    const list = Array.isArray(streamMap[codec]) ? streamMap[codec] : [];
    streams[codec] = list.map(normalizeVideoStream).filter(Boolean);
  }

  const subtitles = extractVideoSubtitles(videoRaw.mediaV2);
  const videoId = media.videoId ?? videoRaw.videoId ?? null;
  const duration = capa.duration ?? mediaVideo.duration ?? videoRaw.duration ?? null;
  const firstFrameFileid = image.firstFrameFileid ?? image.first_frame_fileid ?? null;
  const thumbnailFileid = image.thumbnailFileid ?? image.thumbnail_fileid ?? null;
  const hasStreams = Object.values(streams).some((arr) => arr.length > 0);
  const hasIdentity =
    videoId !== null || duration !== null || firstFrameFileid !== null || thumbnailFileid !== null;
  if (!hasStreams && subtitles.length === 0 && !hasIdentity) return null;

  return { videoId, duration, firstFrameFileid, thumbnailFileid, streams, subtitles };
}

/**
 * Merge state fields into DOM-extracted note/comments. Existing fields are never
 * removed, renamed or overwritten. Missing/unreadable state keeps DOM output and
 * appends a warning; contract failures are reported in stateContract.missingKeys.
 */
export function buildStateEnrichment({ note = {}, comments = [], stateProbe = null, noteId = "" } = {}) {
  const enrichedNote = { ...note };
  const enrichedComments = (comments || []).map((c) => ({ ...c }));

  if (!stateProbe || stateProbe.available !== true) {
    return {
      note: enrichedNote,
      comments: enrichedComments,
      commentsPagination: null,
      stateEnriched: false,
      stateContract: { ok: false, missingKeys: ["__INITIAL_STATE__"] },
      warnings: ["未检测到可读取的 window.__INITIAL_STATE__，本次仅返回 DOM 抽取字段（stateEnriched:false）；未发起任何额外请求。"],
    };
  }

  const resolved = resolveNoteDetailEntry(stateProbe.noteDetailMap, { noteId });
  if (!resolved.ok) {
    return {
      note: enrichedNote,
      comments: enrichedComments,
      commentsPagination: null,
      stateEnriched: false,
      stateContract: { ok: false, missingKeys: ["noteDetailMap"] },
      warnings: [
        resolved.reason === "ambiguous"
          ? "window.__INITIAL_STATE__.note.noteDetailMap 含多个条目且无法匹配当前 noteId，已保留 DOM 字段（stateEnriched:false）。"
          : "window.__INITIAL_STATE__.note.noteDetailMap 中未找到当前笔记条目，已保留 DOM 字段（stateEnriched:false）。",
      ],
    };
  }

  const entry = resolved.entry;
  const stateContract = validateNoteStateContract(entry);
  const warnings = [];
  if (!stateContract.ok) {
    warnings.push(
      `页面 state 结构合约未满足，缺少或类型异常字段：${stateContract.missingKeys.join(", ")}（已保留 DOM 字段并尽可能补充，stateEnriched:false）。`
    );
  }

  const stateNote = isPlainObject(entry) && isPlainObject(entry.note) ? entry.note : {};
  const stateComments = isPlainObject(entry) && isPlainObject(entry.comments) ? entry.comments : {};
  const interact = isPlainObject(stateNote.interactInfo) ? stateNote.interactInfo : {};

  const addIfAbsent = (obj, key, value) => {
    if (value !== undefined && obj[key] === undefined) obj[key] = value;
  };

  addIfAbsent(enrichedNote, "shareCount", interact.shareCount);
  addIfAbsent(enrichedNote, "niceCount", interact.niceCount);
  addIfAbsent(enrichedNote, "relation", interact.relation);
  addIfAbsent(enrichedNote, "lastUpdateTime", stateNote.lastUpdateTime);
  if (Array.isArray(stateNote.atUserList)) {
    addIfAbsent(enrichedNote, "atUserList", cloneJson(stateNote.atUserList));
  }
  if (Array.isArray(stateNote.tagList)) {
    const tagDetails = stateNote.tagList.map((t) => ({
      id: t?.id ?? null,
      name: t?.name ?? "",
      type: t?.type ?? null,
    }));
    addIfAbsent(enrichedNote, "tagDetails", tagDetails);
  }
  if (Array.isArray(stateNote.imageList)) {
    addIfAbsent(enrichedNote, "imageMeta", mapImageMeta(stateNote.imageList));
  }
  if (isPlainObject(stateNote.video)) {
    const videoDetails = extractVideoDetails(stateNote.video);
    if (videoDetails) addIfAbsent(enrichedNote, "video", videoDetails);
  }

  const stateCommentById = new Map();
  const remember = (item) => {
    if (item && typeof item.id === "string" && item.id) stateCommentById.set(item.id, item);
  };
  for (const c of Array.isArray(stateComments.list) ? stateComments.list : []) {
    remember(c);
    for (const sc of Array.isArray(c?.subComments) ? c.subComments : []) remember(sc);
  }

  for (const c of enrichedComments) {
    const stateItem = c?.id ? stateCommentById.get(String(c.id)) : null;
    if (!stateItem) continue;
    if (c.subCommentCount === undefined && stateItem.subCommentCount !== undefined) {
      c.subCommentCount = cloneJson(stateItem.subCommentCount);
    }
    if (c.subCommentHasMore === undefined && stateItem.subCommentHasMore !== undefined) {
      c.subCommentHasMore = cloneJson(stateItem.subCommentHasMore);
    }
    if (c.subCommentCursor === undefined && stateItem.subCommentCursor !== undefined) {
      c.subCommentCursor = cloneJson(stateItem.subCommentCursor);
    }
    if (c.status === undefined && stateItem.status !== undefined) c.status = cloneJson(stateItem.status);
    if (c.invalid === undefined && stateItem.invalid !== undefined) c.invalid = cloneJson(stateItem.invalid);
    if (c.pictures === undefined && Array.isArray(stateItem.pictures)) c.pictures = cloneJson(stateItem.pictures);
    if (c.atUsers === undefined && Array.isArray(stateItem.atUsers)) c.atUsers = extractAtUserNames(stateItem.atUsers);
  }

  return {
    note: enrichedNote,
    comments: enrichedComments,
    commentsPagination:
      isPlainObject(entry) && isPlainObject(entry.comments)
        ? { cursor: entry.comments.cursor ?? null, hasMore: entry.comments.hasMore ?? null }
        : null,
    stateEnriched: stateContract.ok,
    stateContract,
    warnings,
  };
}

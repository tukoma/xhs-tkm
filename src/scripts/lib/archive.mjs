import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { ARCHIVE_NOTES_DIR, ARCHIVE_DMS_DIR, ARCHIVE_IMAGES_DIR, ARCHIVE_AUDIO_DIR } from "./config.mjs";
import { parseJsonText, readJsonFile } from "./json-io.mjs";

async function ensureArchiveDirs() {
  await fs.mkdir(ARCHIVE_NOTES_DIR, { recursive: true });
  await fs.mkdir(ARCHIVE_DMS_DIR, { recursive: true });
  await fs.mkdir(ARCHIVE_IMAGES_DIR, { recursive: true });
  await fs.mkdir(ARCHIVE_AUDIO_DIR, { recursive: true });
}

export function extractNoteIdFromUrl(urlOrId) {
  const s = String(urlOrId || "").trim();
  if (/^[a-f0-9]{24}$/i.test(s)) return s;
  const m = s.match(/\/(?:explore|search_result|discovery\/item)\/([a-f0-9]{24})/i);
  return m ? m[1] : null;
}

export function peerFileKey(peerName) {
  const safe = String(peerName || "unknown").replace(/[<>:"/\\|?*\s]+/g, "_").slice(0, 32);
  const hash = crypto.createHash("sha1").update(String(peerName || "")).digest("hex").slice(0, 8);
  return `${safe}_${hash}`;
}

function renderNoteMarkdown(record) {
  const n = record.note || {};
  const lines = [
    `# ${n.title || "(无标题笔记)"}`,
    "",
    `- **Note ID**: \`${record.noteId}\``,
    `- **作者**: ${n.authorName || "未知"} (${n.authorUrl || ""})`,
    `- **发布时间/属地**: ${n.dateText || ""}`,
    `- **媒体类型**: ${n.mediaType || "image"} (${n.imageCount ?? 0} 张图)`,
    `- **互动数据**: 赞 ${n.likeCount ?? "0"} · 藏 ${n.collectCount ?? "0"} · 评 ${n.commentCount ?? "0"}`,
    `- **归档时间**: ${record.archivedAt}`,
    `- **原链接**: ${n.url || ""}`,
    "",
    "## 正文",
    "",
    n.desc || "(无正文)",
    "",
  ];

  if (record.localImages?.length) {
    lines.push("## 本地原图（防过期/防删帖）", "");
    for (const imgPath of record.localImages) {
      lines.push(`- \`${imgPath}\``);
    }
    lines.push("");
  }

  if (record.comments?.length) {
    lines.push(`## 归档评论 (${record.comments.length} 条)`, "");
    for (const c of record.comments) {
      const prefix = c.isSubComment ? "  - ↳ " : "- ";
      const authorTag = c.isAuthor ? " [作者]" : "";
      lines.push(`${prefix}**${c.author}${authorTag}** (${c.date} ${c.ipLocation || ""} · 赞${c.likes}): ${c.content}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Download note or DM images using the live browser's cookies/Referer (`page.fetch({ saveAs })`)
 * with deterministic URL-hash deduplication so repeated reads never re-download the same media!
 */
export async function downloadImagesViaPage(page, urls = [], subDirName = "misc", maxImages = 9) {
  await ensureArchiveDirs();
  const dir = path.join(ARCHIVE_IMAGES_DIR, subDirName);
  await fs.mkdir(dir, { recursive: true });

  const saved = [];
  const targets = (urls || []).filter((u) => typeof u === "string" && u.startsWith("http")).slice(0, maxImages);

  for (let i = 0; i < targets.length; i++) {
    const rawUrl = targets[i];
    const extMatch = rawUrl.match(/\.(jpg|jpeg|png|webp|gif)(?:[?!]|$)/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : rawUrl.includes("webp") ? "webp" : "jpg";
    // Strip expiring timestamp/query params when hashing so the same underlying asset deduplicates cleanly!
    const stableUrl = rawUrl.split("?")[0].replace(/\/\d{12}\/[a-f0-9]{32}\//i, "/");
    const urlHash = crypto.createHash("sha1").update(stableUrl).digest("hex").slice(0, 12);
    const filePath = path.join(dir, `img-${urlHash}.${ext}`).replace(/\\/g, "/");
    try {
      const st = await fs.stat(filePath).catch(() => null);
      if (st && st.isFile() && st.size > 0) {
        saved.push(filePath);
        continue;
      }
      const res = await page.fetch(rawUrl, { saveAs: filePath, timeout: 12000 });
      if (res?.ok) {
        saved.push(filePath);
      }
    } catch {
      // Best-effort image save; never fail the main command
    }
  }
  return saved;
}

export function detectAudioExtension(buf, contentType = "") {
  if (buf && buf.length >= 12) {
    const ascii4 = buf.slice(0, 4).toString("ascii");
    const ftyp = buf.slice(4, 8).toString("ascii");
    if (ftyp === "ftyp") return "m4a";
    if (ascii4 === "OggS") return "ogg";
    if (ascii4 === "RIFF") return "wav";
    if (buf.slice(0, 5).toString("ascii") === "#!AMR") return "amr";
    if (ascii4.startsWith("ID3") || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return "mp3";
  }
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("mp4") || ct.includes("m4a")) return "m4a";
  if (ct.includes("aac")) return "aac";
  if (ct.includes("ogg") || ct.includes("opus")) return "ogg";
  if (ct.includes("wav")) return "wav";
  if (ct.includes("amr")) return "amr";
  return "mp3";
}

/**
 * Download captured Xiaohongshu IM voice audio files using page.fetch({ saveAs })
 * with magic-byte extension detection (XHS CDN returns octet-stream for ftypisom .m4a!)
 * so multimodal AI agents can listen/transcribe voice quotes offline!
 */
export async function downloadAudioViaPage(page, audioItems = [], subDirName = "voice", maxVoices = 5) {
  await ensureArchiveDirs();
  const dir = path.join(ARCHIVE_AUDIO_DIR, subDirName);
  await fs.mkdir(dir, { recursive: true });

  const saved = [];
  const targets = (audioItems || []).filter((x) => x && typeof x.audioUrl === "string" && x.audioUrl.startsWith("http")).slice(-maxVoices);

  for (let i = 0; i < targets.length; i++) {
    const item = targets[i];
    const idSeed = item.messageId || item.audioUrl.split("?")[0];
    const fileHash = crypto.createHash("sha1").update(String(idSeed)).digest("hex").slice(0, 12);
    // Reuse existing cached audio file if already downloaded in this deterministic peer directory!
    const existingExts = ["m4a", "mp3", "ogg", "wav", "amr", "aac"];
    let reusedPath = null;
    for (const ex of existingExts) {
      const cand = path.join(dir, `voice-${fileHash}.${ex}`).replace(/\\/g, "/");
      const st = await fs.stat(cand).catch(() => null);
      if (st && st.isFile() && st.size > 0) {
        reusedPath = { path: cand, ext: ex };
        break;
      }
    }
    if (reusedPath) {
      saved.push({
        messageId: item.messageId || null,
        duration: item.duration || "",
        audioUrl: item.audioUrl,
        format: reusedPath.ext,
        localAudioPath: reusedPath.path,
        reused: true,
      });
      continue;
    }

    const tmpPath = path.join(dir, `voice-${fileHash}.bin`).replace(/\\/g, "/");
    try {
      const res = await page.fetch(item.audioUrl, { saveAs: tmpPath, timeout: 15000 });
      if (res?.ok) {
        const ct = String(res.headers?.["content-type"] || res.headers?.["Content-Type"] || "").toLowerCase();
        const headBuf = await fs.readFile(tmpPath).then((b) => b.subarray(0, 16)).catch(() => null);
        const ext = detectAudioExtension(headBuf, ct);
        const finalPath = tmpPath.replace(/\.bin$/, `.${ext}`);
        await fs.rename(tmpPath, finalPath).catch(() => {});
        saved.push({
          messageId: item.messageId || null,
          duration: item.duration || "",
          audioUrl: item.audioUrl,
          format: ext,
          localAudioPath: finalPath,
        });
      }
    } catch {
      await fs.unlink(tmpPath).catch(() => {});
    }
  }
  return saved;
}

/**
 * Persist a complete anti-deletion snapshot of a note (JSON + Markdown).
 */
export async function saveNoteArchive({ note, comments = [], localImages = [], interaction = null, stateEnriched, stateContract, commentsPagination }) {
  await ensureArchiveDirs();
  const noteId = extractNoteIdFromUrl(note?.url || note?.noteId);
  if (!noteId) return null;

  const jsonPath = path.join(ARCHIVE_NOTES_DIR, `${noteId}.json`);
  const mdPath = path.join(ARCHIVE_NOTES_DIR, `${noteId}.md`);

  let existing = {};
  try {
    existing = await readJsonFile(jsonPath);
  } catch {
    existing = {};
  }

  const nowIso = new Date().toISOString();
  const mergedImages = [...new Set([...(existing.localImages || []), ...(localImages || [])])];
  const interactions = [...(existing.interactions || [])];
  if (interaction) {
    interactions.push({ ts: nowIso, ...interaction });
  }

  const record = {
    noteId,
    archivedAt: existing.archivedAt || nowIso,
    lastUpdatedAt: nowIso,
    note: { ...(existing.note || {}), ...note },
    comments: comments?.length ? comments : existing.comments || [],
    localImages: mergedImages,
    interactions,
    // v3.5 optional enrichment metadata; older archive records without these keys remain valid.
    ...(stateEnriched !== undefined
      ? { stateEnriched: Boolean(stateEnriched) }
      : existing.stateEnriched !== undefined
        ? { stateEnriched: existing.stateEnriched }
        : {}),
    ...(stateContract !== undefined
      ? { stateContract }
      : existing.stateContract !== undefined
        ? { stateContract: existing.stateContract }
        : {}),
    ...(commentsPagination !== undefined
      ? { commentsPagination }
      : existing.commentsPagination !== undefined
        ? { commentsPagination: existing.commentsPagination }
        : {}),
  };

  const tmpPath = `${jsonPath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(record, null, 2), "utf8");
  await fs.rename(tmpPath, jsonPath);
  await fs.writeFile(mdPath, renderNoteMarkdown(record), "utf8");

  return { noteId, jsonPath, mdPath, localImageCount: mergedImages.length };
}

export async function loadNoteArchive(noteIdOrUrl) {
  const noteId = extractNoteIdFromUrl(noteIdOrUrl);
  if (!noteId) return null;
  const jsonPath = path.join(ARCHIVE_NOTES_DIR, `${noteId}.json`);
  try {
    const raw = await fs.readFile(jsonPath, "utf8");
    return { ...parseJsonText(raw), jsonPath, mdPath: path.join(ARCHIVE_NOTES_DIR, `${noteId}.md`) };
  } catch {
    return null;
  }
}

/**
 * Persist a DM conversation snapshot + optional bound source note IDs so deleted posts
 * never erase negotiation context!
 */
export async function saveDmArchive({ peerName, chat, linkedNoteId = null, localImages = [], localVoices = [] }) {
  if (!peerName) return null;
  await ensureArchiveDirs();
  const fileKey = peerFileKey(peerName);
  const jsonPath = path.join(ARCHIVE_DMS_DIR, `${fileKey}.json`);

  let existing = {};
  try {
    existing = await readJsonFile(jsonPath);
  } catch {
    existing = {};
  }

  const nowIso = new Date().toISOString();
  const linkedNotes = [...new Set([...(existing.linkedNoteIds || []), ...(linkedNoteId ? [linkedNoteId] : [])])];
  const mergedImages = [...new Set([...(existing.localImages || []), ...(localImages || [])])];
  const mergedVoicePaths = [...new Set([...(existing.localVoices || []), ...(localVoices || []).map((v) => v.localAudioPath || v).filter(Boolean)])];

  // P1-2: Preserve previously captured localAudioPath / audioUrl on voice messages across subsequent reads/sends!
  const prevMsgById = new Map();
  for (const m of existing.messages || []) {
    if (m?.messageId) prevMsgById.set(m.messageId, m);
  }
  const mergedMessages = chat?.messages?.length
    ? chat.messages.map((m) => {
        const prev = m?.messageId ? prevMsgById.get(m.messageId) : null;
        if (!prev) return m;
        return {
          ...m,
          ...(prev.audioUrl && !m.audioUrl ? { audioUrl: prev.audioUrl } : {}),
          ...(prev.localAudioPath && !m.localAudioPath ? { localAudioPath: prev.localAudioPath } : {}),
        };
      })
    : existing.messages || [];

  const record = {
    peerName,
    archivedAt: existing.archivedAt || nowIso,
    lastUpdatedAt: nowIso,
    ...(chat?.peerUserId || existing.peerUserId ? { peerUserId: chat?.peerUserId || existing.peerUserId } : {}),
    ...(chat?.peerRedId || existing.peerRedId ? { peerRedId: chat?.peerRedId || existing.peerRedId } : {}),
    isGroupChat: Boolean(chat?.isGroupChat ?? existing.isGroupChat),
    conversationState: chat?.conversationState || existing.conversationState || "UNKNOWN",
    linkedNoteIds: linkedNotes,
    localImages: mergedImages,
    localVoices: mergedVoicePaths,
    messages: mergedMessages,
  };

  const tmpPath = `${jsonPath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(record, null, 2), "utf8");
  await fs.rename(tmpPath, jsonPath);
  return { peerName, jsonPath, linkedNoteIds: linkedNotes };
}

export async function loadDmArchive(peerName) {
  const target = String(peerName || "").trim();
  if (!target) return null;
  await ensureArchiveDirs();
  const files = await fs.readdir(ARCHIVE_DMS_DIR).catch(() => []);
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    try {
      const rec = await readJsonFile(path.join(ARCHIVE_DMS_DIR, f));
      if (String(rec?.peerName ?? "").trim() === target) return rec;
    } catch {
      // skip corrupt
    }
  }
  return null;
}

/**
 * Offline search & list across archived notes & DMs (0 browser cost, 0 risk).
 */
export async function listArchives({ type = "all", query = "", limit = 20 } = {}) {
  await ensureArchiveDirs();
  const q = String(query || "").trim().toLowerCase();
  const out = { notes: [], dms: [] };

  if (type === "all" || type === "notes") {
    const files = await fs.readdir(ARCHIVE_NOTES_DIR).catch(() => []);
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      try {
        const rec = await readJsonFile(path.join(ARCHIVE_NOTES_DIR, f));
        const hay = `${rec.note?.title || ""} ${rec.note?.desc || ""} ${rec.note?.authorName || ""} ${(rec.note?.tags || []).join(" ")}`.toLowerCase();
        if (q && !hay.includes(q)) continue;
        out.notes.push({
          noteId: rec.noteId,
          title: rec.note?.title || "(无标题)",
          author: rec.note?.authorName || "",
          dateText: rec.note?.dateText || "",
          likeCount: rec.note?.likeCount || "0",
          commentCount: rec.comments?.length || 0,
          localImageCount: rec.localImages?.length || 0,
          lastUpdatedAt: rec.lastUpdatedAt,
          mdPath: path.join(ARCHIVE_NOTES_DIR, `${rec.noteId}.md`),
        });
      } catch {
        // skip
      }
    }
    out.notes.sort((a, b) => (b.lastUpdatedAt || "").localeCompare(a.lastUpdatedAt || ""));
    out.notes = out.notes.slice(0, limit);
  }

  if (type === "all" || type === "dms") {
    const files = await fs.readdir(ARCHIVE_DMS_DIR).catch(() => []);
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      try {
        const rec = await readJsonFile(path.join(ARCHIVE_DMS_DIR, f));
        const lastMsg = rec.messages?.[rec.messages.length - 1]?.text || "";
        const hay = `${rec.peerName || ""} ${lastMsg} ${(rec.linkedNoteIds || []).join(" ")}`.toLowerCase();
        if (q && !hay.includes(q)) continue;
        out.dms.push({
          peerName: rec.peerName,
          conversationState: rec.conversationState,
          isGroupChat: rec.isGroupChat,
          messageCount: rec.messages?.length || 0,
          lastPreview: lastMsg.slice(0, 80),
          linkedNoteIds: rec.linkedNoteIds || [],
          localImageCount: rec.localImages?.length || 0,
          lastUpdatedAt: rec.lastUpdatedAt,
        });
      } catch {
        // skip
      }
    }
    out.dms.sort((a, b) => (b.lastUpdatedAt || "").localeCompare(a.lastUpdatedAt || ""));
    out.dms = out.dms.slice(0, limit);
  }

  return out;
}

export async function getArchiveStats() {
  await ensureArchiveDirs();
  const noteFiles = (await fs.readdir(ARCHIVE_NOTES_DIR).catch(() => [])).filter((f) => f.endsWith(".json"));
  const dmFiles = (await fs.readdir(ARCHIVE_DMS_DIR).catch(() => [])).filter((f) => f.endsWith(".json"));
  return { archivedNotes: noteFiles.length, archivedDms: dmFiles.length, archiveDir: ARCHIVE_NOTES_DIR };
}

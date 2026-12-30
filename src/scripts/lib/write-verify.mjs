import { SELECTORS } from "./config.mjs";
import { findErrorToast, isErrorToastText, readToastMessages, sleep } from "./human-sim.mjs";

export const ERROR_TOAST_DETECTED = "ERROR_TOAST_DETECTED";
export const WRITE_UNVERIFIED = "WRITE_UNVERIFIED";

/**
 * Pure write-outcome decision shared by every interactive write command:
 * an error toast always fails the write; otherwise post-action verification must pass.
 * Success quota is only recorded by callers when this returns `{ ok: true }`.
 */
export function evaluateWriteOutcome({ toasts = [], verified = false, errorToast = undefined } = {}) {
  const toastList = Array.isArray(toasts) ? toasts : [];
  const detected = errorToast === undefined ? findErrorToast(toastList) : errorToast;
  if (detected) {
    return { ok: false, code: ERROR_TOAST_DETECTED, verified: false, errorToast: String(detected).trim(), toasts: toastList };
  }
  if (!verified) {
    return { ok: false, code: WRITE_UNVERIFIED, verified: false, errorToast: null, toasts: toastList };
  }
  return { ok: true, verified: true, errorToast: null, toasts: toastList };
}

const SUCCESS_TOAST_RE = /(?:成功|已保存|已更新|已提交|已修改|已删除|已存入草稿|已存草稿|保存完成|操作完成|已发布|已发送|审核通过|已生效)/;

/**
 * Pure classifier for explicit success toast copy. Only used as a positive write
 * signal; error-like copy (`isErrorToastText`) and negated success copy never match.
 */
export function isSuccessToastText(text) {
  const s = String(text ?? "").trim();
  if (!s) return false;
  if (/(?:未|没|没有|不)成功/.test(s)) return false;
  if (isErrorToastText(s)) return false;
  return SUCCESS_TOAST_RE.test(s);
}

export function findSuccessToast(toasts = []) {
  for (const t of toasts || []) {
    if (isSuccessToastText(t)) return String(t).trim();
  }
  return null;
}

/**
 * Creator visibility post-write outcome: error toast always fails; success requires
 * either an explicit success toast, or the permission modal closing with the re-read
 * note card matching the requested visibility. Silent no-op submits fail closed.
 */
export function classifyCreatorVisibilityOutcome({ toasts = [], modalOpen = null, visibilityMatches = false } = {}) {
  const toastList = Array.isArray(toasts) ? toasts : [];
  const errorCheck = evaluateWriteOutcome({ toasts: toastList, verified: false });
  if (errorCheck.code === ERROR_TOAST_DETECTED) {
    return { ok: false, code: ERROR_TOAST_DETECTED, verified: false, errorToast: errorCheck.errorToast, toasts: toastList, signal: null };
  }
  const successToast = findSuccessToast(toastList);
  if (successToast) {
    return { ok: true, code: null, verified: true, errorToast: null, toasts: toastList, signal: "success_toast", successToast };
  }
  if (modalOpen === false && visibilityMatches) {
    return {
      ok: true,
      code: null,
      verified: true,
      errorToast: null,
      toasts: toastList,
      signal: "modal_closed_visibility_changed",
      successToast: null,
    };
  }
  return { ok: false, code: WRITE_UNVERIFIED, verified: false, errorToast: null, toasts: toastList, signal: null, successToast: null };
}

/**
 * Creator edit post-write outcome: error toast always fails; success requires an
 * explicit success toast, the editor/popup closing, or the URL leaving the edit /
 * publish page. Silent no-op submits fail closed.
 */
export function classifyCreatorEditOutcome({ toasts = [], editorClosed = false, leftPublishPage = false } = {}) {
  const toastList = Array.isArray(toasts) ? toasts : [];
  const errorCheck = evaluateWriteOutcome({ toasts: toastList, verified: false });
  if (errorCheck.code === ERROR_TOAST_DETECTED) {
    return { ok: false, code: ERROR_TOAST_DETECTED, verified: false, errorToast: errorCheck.errorToast, toasts: toastList, signal: null };
  }
  const successToast = findSuccessToast(toastList);
  if (successToast) {
    return { ok: true, code: null, verified: true, errorToast: null, toasts: toastList, signal: "success_toast", successToast };
  }
  if (editorClosed) {
    return { ok: true, code: null, verified: true, errorToast: null, toasts: toastList, signal: "editor_closed", successToast: null };
  }
  if (leftPublishPage) {
    return { ok: true, code: null, verified: true, errorToast: null, toasts: toastList, signal: "left_publish_page", successToast: null };
  }
  return { ok: false, code: WRITE_UNVERIFIED, verified: false, errorToast: null, toasts: toastList, signal: null, successToast: null };
}

/**
 * Bounded async poll: runs `check` up to `attempts` times, sleeping `intervalMs` between
 * attempts, and stops as soon as `isDone(result)` is truthy. Returns the last value.
 */
export async function pollUntil(check, { attempts = 6, intervalMs = 250, isDone = (v) => Boolean(v) } = {}) {
  const total = Math.max(1, Number(attempts) || 1);
  let last;
  for (let i = 0; i < total; i++) {
    last = await check(i);
    if (isDone(last)) return { done: true, value: last, attempts: i + 1 };
    if (i < total - 1) await sleep(Math.max(0, Number(intervalMs) || 0));
  }
  return { done: false, value: last, attempts: total };
}

// ---------------------------------------------------------------------------
// Comment / reply-comment verification
// ---------------------------------------------------------------------------
export function normalizeCommentText(text) {
  return String(text ?? "")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{1F1E6}-\u{1F1FF}]/gu;

/** Remove emoji from rendered/raw text (XHS renders emoji as images, so innerText drops them). */
export function stripCommentEmoji(text) {
  return normalizeCommentText(String(text ?? "").replace(EMOJI_RE, ""));
}

function cleanCommentId(value) {
  return String(value || "")
    .replace(/^comment-/, "")
    .trim();
}

/**
 * Read rendered comment nodes + noteDetailMap comment entries from the live page.
 * DOM nodes expose `{ id, text }`; state entries expose `{ id, content }` for the
 * emoji/rendered-text-differs fallback.
 */
export async function readCommentNodes(page) {
  const raw = await page.evaluate((sel) => {
    const cleanId = (v) => String(v || "").replace(/^comment-/, "").trim();
    const nodes = [...document.querySelectorAll(sel.commentItem)].map((el) => ({
      id: cleanId(el.id || el.getAttribute("data-comment-id") || el.getAttribute("data-id") || ""),
      text: (el.innerText || "").trim(),
    }));
    const stateComments = [];
    try {
      const unwrap = (v) => (v && typeof v === "object" && "value" in v ? v.value : v);
      const state = typeof window !== "undefined" ? window.__INITIAL_STATE__ : null;
      const map = state?.note?.noteDetailMap;
      if (map && typeof map === "object") {
        for (const key of Object.keys(map)) {
          const entry = unwrap(map[key]);
          const list = entry?.comments?.list;
          if (!Array.isArray(list)) continue;
          for (const c of list) {
            if (!c) continue;
            if (Array.isArray(c.subComments)) {
              for (const sc of c.subComments) {
                if (sc) stateComments.push({ id: cleanId(sc.id), content: String(sc.content ?? sc.text ?? "") });
              }
            }
            stateComments.push({ id: cleanId(c.id), content: String(c.content ?? c.text ?? "") });
          }
        }
      }
    } catch {
      // Missing/corrupt __INITIAL_STATE__ -> DOM fallback only.
    }
    return { nodes, stateComments };
  }, SELECTORS);

  const nodes = Array.isArray(raw?.nodes)
    ? raw.nodes.map((n) => ({ id: cleanCommentId(n?.id), text: String(n?.text ?? "") }))
    : [];
  const stateComments = Array.isArray(raw?.stateComments)
    ? raw.stateComments.map((c) => ({ id: cleanCommentId(c?.id), content: String(c?.content ?? c?.text ?? "") }))
    : [];
  return { nodes, stateComments };
}

/**
 * Pure verification: a comment write is verified only by a NEW rendered comment node
 * (id absent from the pre-submit snapshot), matched by rendered text, emoji-stripped
 * text, or the noteDetailMap content of that new node's id when rendering differs.
 */
export function findVerifiedNewComment({
  beforeNodes = [],
  afterNodes = [],
  stateComments = [],
  content = "",
} = {}) {
  const beforeList = Array.isArray(beforeNodes) ? beforeNodes : [];
  const afterList = Array.isArray(afterNodes) ? afterNodes : [];
  const beforeIds = new Set(beforeList.map((n) => String(n?.id || "").trim()).filter(Boolean));
  const anyIds = beforeIds.size > 0 || afterList.some((n) => String(n?.id || "").trim());

  const candidates = [];
  if (anyIds) {
    for (const node of afterList) {
      const id = String(node?.id || "").trim();
      if (id && !beforeIds.has(id)) candidates.push({ id, text: String(node?.text ?? "") });
    }
    if (afterList.length > beforeList.length) {
      for (const node of afterList.slice(beforeList.length)) {
        const id = String(node?.id || "").trim();
        const text = String(node?.text ?? "");
        if (!id && !candidates.some((c) => c.text === text)) candidates.push({ id: "", text });
      }
    }
  } else {
    for (let i = beforeList.length; i < afterList.length; i++) {
      candidates.push({ id: String(afterList[i]?.id || "").trim(), text: String(afterList[i]?.text ?? "") });
    }
  }

  const stateById = new Map();
  for (const c of stateComments || []) {
    const id = cleanCommentId(c?.id);
    if (id) stateById.set(id, String(c?.content ?? c?.text ?? ""));
  }

  const rawContent = String(content ?? "");
  const contentNorm = normalizeCommentText(rawContent);
  const contentNoEmoji = stripCommentEmoji(rawContent);

  for (const cand of candidates) {
    const domText = String(cand.text || "");
    const domNorm = normalizeCommentText(domText);
    const domNoEmoji = stripCommentEmoji(domText);
    let matchedBy = null;
    if (contentNorm) {
      if (domNorm && (domNorm.includes(contentNorm) || (contentNorm.includes(domNorm) && domNorm.length >= 4))) {
        matchedBy = "dom_text";
      } else if (contentNoEmoji.length >= 2 && domNoEmoji && domNoEmoji.includes(contentNoEmoji)) {
        matchedBy = "dom_text";
      }
    }
    if (!matchedBy && cand.id && stateById.has(cand.id)) {
      const stateText = stateById.get(cand.id);
      const stateNorm = normalizeCommentText(stateText);
      const stateNoEmoji = stripCommentEmoji(stateText);
      if (
        contentNorm &&
        stateNorm &&
        (stateNorm === contentNorm || stateNorm.includes(contentNorm) || (contentNorm.includes(stateNorm) && stateNorm.length >= 4))
      ) {
        matchedBy = "state_content";
      } else if (contentNoEmoji.length >= 2 && stateNoEmoji.includes(contentNoEmoji)) {
        matchedBy = "state_content";
      }
    }
    if (matchedBy) {
      return {
        verified: true,
        commentId: cand.id || null,
        matchedBy,
        nodeText: domText,
        stateContent: cand.id && stateById.has(cand.id) ? stateById.get(cand.id) : null,
      };
    }
  }
  return { verified: false, commentId: null, matchedBy: null, nodeText: null, stateContent: null };
}

/**
 * Bounded poll for a newly rendered comment after submit. Stops early on a verified
 * node or an error toast; returns the final poll record with toasts + counts.
 */
export async function verifyNewCommentRendered({ page, beforeNodes = [], content = "", attempts = 6, intervalMs = 250 } = {}) {
  return await pollUntil(
    async () => {
      const snapshot = await readCommentNodes(page);
      const match = findVerifiedNewComment({
        beforeNodes,
        afterNodes: snapshot.nodes,
        stateComments: snapshot.stateComments,
        content,
      });
      const toasts = await readToastMessages(page);
      return {
        ...match,
        toasts,
        errorToast: findErrorToast(toasts),
        beforeCount: beforeNodes.length,
        afterCount: snapshot.nodes.length,
      };
    },
    { attempts, intervalMs, isDone: (r) => r.verified || Boolean(r.errorToast) }
  );
}

// ---------------------------------------------------------------------------
// React (like / collect / follow) state reading + verification
// ---------------------------------------------------------------------------

/**
 * Read interaction bits from `window.__INITIAL_STATE__.note.noteDetailMap` with DOM
 * fallback (href `#liked`/`#collected`, follow button text). Returned `*Source` fields
 * tell callers whether state or DOM answered.
 */
export async function readReactState(page) {
  const raw = await page.evaluate((sel) => {
    const unwrap = (v) => {
      if (v && typeof v === "object") {
        if ("value" in v) return v.value;
        if ("_value" in v && v._value !== undefined) return v._value;
      }
      return v;
    };
    const c = document.querySelector(sel.noteContainer) || document;
    const followText = c.querySelector(sel.followBtn)?.innerText?.trim() || "";
    const likeUseHref = c.querySelector(sel.likeUse)?.getAttribute("href") || "";
    const collectUseHref = c.querySelector(sel.collectUse)?.getAttribute("href") || "";
    const dom = {
      liked: /#liked\b/i.test(likeUseHref),
      collected: /#collected\b/i.test(collectUseHref),
      followed: followText.includes("已关注") || followText.includes("互相关注"),
      followText,
      likeUseHref,
      collectUseHref,
    };
    let state = null;
    try {
      const st = typeof window !== "undefined" ? window.__INITIAL_STATE__ : null;
      const map = st?.note?.noteDetailMap;
      if (map && typeof map === "object") {
        const path = typeof location !== "undefined" ? location.pathname : "";
        const m = String(path).match(/\/(?:explore|search_result|discovery\/item)\/([a-f0-9]{24})/i);
        const noteId = m?.[1] || "";
        let entry = noteId && map[noteId] ? map[noteId] : null;
        if (!entry) {
          const keys = Object.keys(map);
          if (keys.length === 1) entry = map[keys[0]];
        }
        const note = unwrap(entry)?.note || unwrap(entry);
        const ii = note?.interactInfo;
        if (ii && typeof ii === "object") {
          const pickBool = (k) => (ii[k] === undefined || ii[k] === null ? undefined : Boolean(unwrap(ii[k])));
          state = { liked: pickBool("liked"), collected: pickBool("collected"), followed: pickBool("followed") };
        }
      }
    } catch {
      state = null;
    }
    const pick = (key) => {
      const sv = state && typeof state[key] === "boolean" ? state[key] : undefined;
      return { value: sv !== undefined ? sv : Boolean(dom[key]), source: sv !== undefined ? "state" : "dom" };
    };
    const liked = pick("liked");
    const collected = pick("collected");
    const followed = pick("followed");
    return {
      liked: liked.value,
      collected: collected.value,
      followed: followed.value,
      likedSource: liked.source,
      collectedSource: collected.source,
      followedSource: followed.source,
      followText: dom.followText,
      likeUseHref: dom.likeUseHref,
      collectUseHref: dom.collectUseHref,
      state,
      dom,
    };
  }, SELECTORS);

  const r = raw && typeof raw === "object" ? raw : {};
  return {
    liked: Boolean(r.liked),
    collected: Boolean(r.collected),
    followed: Boolean(r.followed),
    likedSource: r.likedSource || "dom",
    collectedSource: r.collectedSource || "dom",
    followedSource: r.followedSource || "dom",
    followText: String(r.followText || ""),
    likeUseHref: String(r.likeUseHref || ""),
    collectUseHref: String(r.collectUseHref || ""),
  };
}

export function reactStateMatches(state, requested = {}) {
  if (requested.like !== undefined && requested.like !== null && Boolean(state?.liked) !== Boolean(requested.like)) return false;
  if (requested.collect !== undefined && requested.collect !== null && Boolean(state?.collected) !== Boolean(requested.collect)) return false;
  if (requested.follow !== undefined && requested.follow !== null && Boolean(state?.followed) !== Boolean(requested.follow)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// DM send verification
// ---------------------------------------------------------------------------
export function isDmSendVerified({ beforeChat = null, afterChat = null, content = "" } = {}) {
  if (!afterChat || !afterChat.opened) return false;
  const beforeMsgs = Array.isArray(beforeChat?.messages) ? beforeChat.messages : [];
  const afterMsgs = Array.isArray(afterChat.messages) ? afterChat.messages : [];
  const beforeMeMsgs = beforeMsgs.filter((m) => m && m.sender === "me");
  const afterMeMsgs = afterMsgs.filter((m) => m && m.sender === "me");
  const beforeMeCount = Number(
    typeof beforeChat?.stats?.meCount === "number" ? beforeChat.stats.meCount : beforeMeMsgs.length
  );
  const afterMeCount = Number(typeof afterChat?.stats?.meCount === "number" ? afterChat.stats.meCount : afterMeMsgs.length);

  const snippet = normalizeCommentText(String(content || "").slice(0, 12));
  const snippetNoEmoji = stripCommentEmoji(String(content || "").slice(0, 12));
  const matches = (text) => {
    const t = normalizeCommentText(text);
    if (!t && !snippet) return false;
    if (snippet && t.includes(snippet)) return true;
    const tn = stripCommentEmoji(text);
    return snippetNoEmoji.length >= 2 && tn.includes(snippetNoEmoji);
  };

  const beforeIds = new Set(beforeMeMsgs.map((m) => m.messageId).filter(Boolean).map(String));
  const newById = afterMeMsgs.filter((m) => m.messageId && !beforeIds.has(String(m.messageId)));
  if (newById.length > 0) return newById.some((m) => matches(m.text));

  const delta = Math.max(0, afterMeCount - beforeMeCount);
  if (delta > 0 && afterMeMsgs.length > 0) {
    return afterMeMsgs.slice(-delta).some((m) => matches(m.text));
  }

  const lastMe = afterMeMsgs[afterMeMsgs.length - 1];
  const beforeLastMe = beforeMeMsgs[beforeMeMsgs.length - 1];
  if (lastMe && afterMeCount > 0) {
    const changed =
      !beforeLastMe ||
      (lastMe.messageId && beforeLastMe.messageId !== lastMe.messageId) ||
      normalizeCommentText(lastMe.text) !== normalizeCommentText(beforeLastMe.text);
    if (changed && matches(lastMe.text)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Creator publish outcome classification
// ---------------------------------------------------------------------------
export function parseUrlPath(url, fallbackOrigin = "https://creator.xiaohongshu.com") {
  try {
    return new URL(String(url || ""), fallbackOrigin).pathname || "/";
  } catch {
    return String(url || "");
  }
}

export function isPublishRouteUrl(url) {
  const path = parseUrlPath(url).toLowerCase();
  return path === "/publish/publish" || path.startsWith("/publish/publish/");
}

/**
 * Creator publish verification: error toast always fails; a published (non-draft) note
 * must ALSO have redirected off `/publish/publish` in addition to a success toast/result.
 * Drafts stay on the publish page (upload view) and verify via draft-saved copy/state.
 */
export function classifyCreatorPublishOutcome({
  draft = false,
  afterUrl = "",
  toasts = [],
  bodySnippet = "",
  returnedToUploadView = false,
} = {}) {
  const toastList = Array.isArray(toasts) ? toasts : [];
  const errorToast = findErrorToast(toastList);
  const stillOnPublishPage = isPublishRouteUrl(afterUrl);
  if (errorToast) {
    return { ok: false, verified: false, errorToast, toasts: toastList, stillOnPublishPage };
  }
  const body = String(bodySnippet || "");
  if (draft) {
    const ok =
      toastList.some((t) => /保存成功|暂存成功|已存草稿|已存入草稿/.test(t)) ||
      returnedToUploadView ||
      /已存入草稿|保存成功|暂存成功/.test(body);
    return { ok, verified: ok, errorToast: null, toasts: toastList, stillOnPublishPage };
  }
  const successToast = toastList.some((t) => /发布成功|定时发布成功/.test(t));
  const successUrl =
    /\/publish\/success/i.test(String(afterUrl || "")) ||
    /[?&]published=true/i.test(String(afterUrl || "")) ||
    /\/note-manager/i.test(String(afterUrl || "")) ||
    /\/new\/home/i.test(String(afterUrl || ""));
  const successBody = /发布成功/.test(body);
  const verified = !stillOnPublishPage && (successToast || successUrl || successBody);
  return { ok: verified, verified, errorToast: null, toasts: toastList, stillOnPublishPage };
}

import { SELECTORS, siteUrl, siteOrigin } from "./config.mjs";
import { preflightCheck, recordAction } from "./risk-guard.mjs";
import { extractNoteIdFromUrl, saveNoteArchive } from "./archive.mjs";
import {
  humanPause,
  readingDwell,
  humanMoveAndClick,
  humanType,
  readToastMessages,
  findErrorToast,
  clickElementChecked,
} from "./human-sim.mjs";
import { assertSafePage, applyGlobalPacing, preflightRead, gotoSafely } from "./browser-core.mjs";
import {
  ERROR_TOAST_DETECTED,
  WRITE_UNVERIFIED,
  evaluateWriteOutcome,
  pollUntil,
  readCommentNodes,
  verifyNewCommentRendered,
  readReactState,
  reactStateMatches,
} from "./write-verify.mjs";

export const NOTIFICATION_TAB_MAP = { mentions: "评论和@", likes: "赞和收藏", follows: "新增关注" };

/**
 * Strict notification tab validation (mentions | likes | follows, default mentions).
 * Runs before any preflight/browser work so an invalid tab never reaches the page.
 */
export function validateNotificationTab(raw) {
  if (raw === undefined) return { ok: true, key: "mentions", label: NOTIFICATION_TAB_MAP.mentions };
  if (typeof raw !== "string") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --tab 需要 mentions / likes / follows 之一。" };
  }
  const key = raw.trim().toLowerCase();
  if (!Object.hasOwn(NOTIFICATION_TAB_MAP, key)) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      reason: `无效的通知 --tab "${raw}"，可选：mentions（评论和@）/ likes（赞和收藏）/ follows（新增关注）。`,
    };
  }
  return { ok: true, key, label: NOTIFICATION_TAB_MAP[key] };
}

/**
 * Strict notification index validation: when --index is supplied it must be a
 * non-negative integer. Without it, -1 means "not provided, locate by author/text".
 */
export function validateNotificationIndex(raw) {
  if (raw === undefined) return { ok: true, index: -1, explicit: false };
  if (typeof raw !== "string" && typeof raw !== "number") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --index 必须为非负整数（0 表示第一条通知）。" };
  }
  const text = String(raw).trim();
  const n = Number(text);
  if (text === "" || !Number.isInteger(n) || n < 0) {
    return { ok: false, code: "INVALID_ARGUMENT", reason: `无效的 --index "${text}"：必须为非负整数（0 表示第一条通知）。` };
  }
  return { ok: true, index: n, explicit: true };
}

function clickFailure(clickRes, extra = {}) {
  return {
    ok: false,
    code: clickRes?.code || "CLICK_FAILED",
    reason: clickRes?.reason || "点击前校验失败，未执行点击。",
    verified: false,
    ...extra,
    ...(clickRes ? { click: clickRes } : {}),
  };
}

function writeFailurePayload(outcome, { reason, extra = {} } = {}) {
  return {
    ok: false,
    code: outcome.code,
    ...(outcome.errorToast ? { errorToast: outcome.errorToast } : {}),
    toasts: outcome.toasts || [],
    verified: false,
    ...extra,
    reason,
  };
}

export async function cmdComment({ task, page, args }) {
  const url = (args.url || "").trim();
  const content = (args.content || "").trim();
  const dryRun = Boolean(args.dryRun);
  if (!url || !content) throw new Error("缺少必需参数 --url 与 --content");

  const check = await preflightCheck("comment", {
    text: content,
    dryRun,
    forceContent: Boolean(args.allowSensitive),
    allowLong: Boolean(args.allowLong),
    skipStatic: Boolean(args._staticChecked),
  });
  if (!check.allowed) {
    return { ok: false, blocked: true, dryRun, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }
  await applyGlobalPacing(check);

  await gotoSafely(task, page, url);
  await page.waitForSelector(SELECTORS.noteContainer, { timeout: 12000 });

  const noteMeta = await page.evaluate((sel) => ({
    url: location.href,
    title: document.querySelector(sel.noteTitle)?.innerText?.trim() || "",
    desc: document.querySelector(sel.noteDesc)?.innerText?.trim() || "",
    authorName: document.querySelector(sel.noteAuthorName)?.innerText?.trim() || "",
  }), SELECTORS);

  const dwellMs = await readingDwell(Math.max(120, noteMeta.desc.length));

  await page.evaluate((sel) => {
    const scroller = document.querySelector(sel.noteScroller);
    if (scroller) scroller.scrollBy({ top: 300, behavior: "smooth" });
  }, SELECTORS);
  await humanPause(700, 1400);

  const hasInactive = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    return el && el.offsetParent !== null;
  }, SELECTORS.commentInputInactive);

  if (hasInactive) {
    await humanMoveAndClick(page, SELECTORS.commentInputInactive, "activate comment editor");
  } else {
    await humanMoveAndClick(page, SELECTORS.commentInput, "focus comment editor");
  }
  await humanPause(350, 750);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      dwellMs,
      warnings: check.warnings,
      previewContent: content,
      message: "DRY-RUN 完成：已通过敏感词/防重复/熔断校验并激活评论框，未点击发送。",
    };
  }

  await humanType(page, content);
  await humanPause(600, 1300);

  // Snapshot pre-existing comment node IDs so only a genuinely NEW rendered node verifies success.
  const beforeSnapshot = await readCommentNodes(page);
  const beforeNodes = beforeSnapshot.nodes;

  const submitClick = await clickElementChecked(page, SELECTORS.commentSubmitBtn, { label: "submit note comment" });
  if (!submitClick.clicked) {
    return clickFailure(submitClick, { dryRun: false, dwellMs, toasts: [], warnings: check.warnings, content });
  }
  await humanPause(1500, 2400);

  const toasts = await readToastMessages(page);
  await assertSafePage(task, page);

  const initialOutcome = evaluateWriteOutcome({ toasts, verified: false });
  if (initialOutcome.code === ERROR_TOAST_DETECTED) {
    return writeFailurePayload(initialOutcome, {
      extra: {
        dryRun: false,
        dwellMs,
        warnings: check.warnings,
        content,
        verify: { matched: false, commentId: null, matchedBy: null, beforeCount: beforeNodes.length },
      },
      reason: `评论提交后小红书返回错误提示「${initialOutcome.errorToast}」，未确认发布成功（未记录成功配额）。`,
    });
  }

  const poll = await verifyNewCommentRendered({ page, beforeNodes, content });
  const final = poll.value || {};
  const finalToasts = Array.isArray(final.toasts) ? final.toasts : toasts;
  const outcome = evaluateWriteOutcome({
    toasts: finalToasts,
    verified: Boolean(final.verified),
    errorToast: final.errorToast || undefined,
  });

  if (!outcome.ok) {
    return writeFailurePayload(outcome, {
      extra: {
        dryRun: false,
        dwellMs,
        warnings: check.warnings,
        content,
        verify: {
          matched: false,
          commentId: null,
          matchedBy: null,
          beforeCount: beforeNodes.length,
          afterCount: final.afterCount ?? beforeNodes.length,
        },
      },
      reason:
        outcome.code === ERROR_TOAST_DETECTED
          ? `评论提交后小红书返回错误提示「${outcome.errorToast}」，未确认发布成功（未记录成功配额）。`
          : "已点击发送，但未在评论区检测到新渲染的评论节点（可能被吞评/审核拦截或未真正提交），未记录成功配额。",
    });
  }

  const verify = {
    matched: true,
    commentId: final.commentId || null,
    matchedBy: final.matchedBy || "dom_text",
    beforeCount: beforeNodes.length,
    afterCount: final.afterCount ?? beforeNodes.length + 1,
  };
  await saveNoteArchive({ note: noteMeta, interaction: { type: "comment", content } });
  await recordAction("comment", {
    text: content,
    meta: { noteId: extractNoteIdFromUrl(url), verified: true, commentId: verify.commentId, toasts: finalToasts },
  });

  return {
    ok: true,
    dryRun: false,
    dwellMs,
    verified: true,
    verify,
    toasts: finalToasts,
    warnings: check.warnings,
    content,
    message: "评论已拟人化发送并在评论区核验可见（已同步归档该笔记）。",
  };
}

export async function cmdReplyComment({ task, page, args }) {
  const url = (args.url || "").trim();
  const content = (args.content || "").trim();
  const commentId = (args.commentId || "").trim();
  const author = (args.author || "").trim();
  const matchText = (args.matchText || "").trim();
  const dryRun = Boolean(args.dryRun);

  if (!url || !content) throw new Error("缺少必需参数 --url 与 --content");
  if (!commentId && !author && !matchText) {
    throw new Error("请至少提供一个目标定位参数：--comment-id / --author / --match-text");
  }

  const check = await preflightCheck("reply_comment", {
    text: content,
    dryRun,
    forceContent: Boolean(args.allowSensitive),
    allowLong: Boolean(args.allowLong),
    skipStatic: Boolean(args._staticChecked),
  });
  if (!check.allowed) {
    return { ok: false, blocked: true, dryRun, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }
  await applyGlobalPacing(check);

  await gotoSafely(task, page, url);
  await page.waitForSelector(SELECTORS.noteContainer, { timeout: 12000 });
  await readingDwell(120);

  try {
    const found = await page.evaluate(
      ({ sel, cid, auth, mtext }) => {
        document.querySelectorAll(sel.markerTarget).forEach((e) => e.removeAttribute("data-xhs-tkm-target"));
        const items = [...document.querySelectorAll(sel.commentItem)];
        let target = null;
        for (const el of items) {
          const id = (el.id || "").replace(/^comment-/, "");
          const name = el.querySelector(sel.commentAuthorName)?.innerText?.trim() || "";
          const body = el.querySelector(sel.commentBody)?.innerText?.trim() || "";
          if (cid && id === cid) {
            target = el;
            break;
          }
          if (auth && name.includes(auth) && (!mtext || body.includes(mtext))) {
            target = el;
            break;
          }
          if (!auth && mtext && body.includes(mtext)) {
            target = el;
            break;
          }
        }
        if (!target) return { found: false };
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        const replyBtn = target.querySelector(sel.commentReplyBtn);
        if (!replyBtn) return { found: false, reason: "未找到该评论的回复按钮" };
        replyBtn.setAttribute("data-xhs-tkm-target", "reply-btn");
        return {
          found: true,
          id: (target.id || "").replace(/^comment-/, ""),
          author: target.querySelector(sel.commentAuthorName)?.innerText?.trim() || "",
          content: target.querySelector(sel.commentBody)?.innerText?.trim() || "",
        };
      },
      { sel: SELECTORS, cid: commentId, auth: author, mtext: matchText }
    );

    if (!found.found) {
      return { ok: false, code: "COMMENT_NOT_FOUND", reason: found.reason || "未在当前可见评论中找到匹配目标，请先 read-note 确认评论 ID/内容。" };
    }

    await humanPause(400, 850);
    const replyClick = await clickElementChecked(page, SELECTORS.markerTargetReplyBtn, { label: "click comment reply" });
    if (!replyClick.clicked) {
      return clickFailure(replyClick, { dryRun, targetComment: found, content, toasts: [], warnings: check.warnings });
    }
    await humanPause(400, 800);

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        targetComment: found,
        previewContent: content,
        warnings: check.warnings,
        message: "DRY-RUN 完成：已通过风控校验、定位评论并激活回复框，未点击发送。",
      };
    }

    await humanType(page, content);
    await humanPause(600, 1300);

    // Snapshot existing comment IDs right before submitting the reply.
    const beforeSnapshot = await readCommentNodes(page);
    const beforeNodes = beforeSnapshot.nodes;

    const submitClick = await clickElementChecked(page, SELECTORS.commentSubmitBtn, { label: "submit comment reply" });
    if (!submitClick.clicked) {
      return clickFailure(submitClick, { dryRun: false, targetComment: found, content, toasts: [], warnings: check.warnings });
    }
    await humanPause(1500, 2300);

    const toasts = await readToastMessages(page);
    await assertSafePage(task, page);

    const initialOutcome = evaluateWriteOutcome({ toasts, verified: false });
    if (initialOutcome.code === ERROR_TOAST_DETECTED) {
      return writeFailurePayload(initialOutcome, {
        extra: {
          dryRun: false,
          targetComment: found,
          content,
          warnings: check.warnings,
          verify: { matched: false, commentId: null, matchedBy: null, beforeCount: beforeNodes.length },
        },
        reason: `回复提交后小红书返回错误提示「${initialOutcome.errorToast}」，未确认回复成功（未记录成功配额）。`,
      });
    }

    const poll = await verifyNewCommentRendered({ page, beforeNodes, content });
    const final = poll.value || {};
    const finalToasts = Array.isArray(final.toasts) ? final.toasts : toasts;
    const outcome = evaluateWriteOutcome({
      toasts: finalToasts,
      verified: Boolean(final.verified),
      errorToast: final.errorToast || undefined,
    });
    if (!outcome.ok) {
      return writeFailurePayload(outcome, {
        extra: {
          dryRun: false,
          targetComment: found,
          content,
          warnings: check.warnings,
          verify: {
            matched: false,
            commentId: null,
            matchedBy: null,
            beforeCount: beforeNodes.length,
            afterCount: final.afterCount ?? beforeNodes.length,
          },
        },
        reason:
          outcome.code === ERROR_TOAST_DETECTED
            ? `回复提交后小红书返回错误提示「${outcome.errorToast}」，未确认回复成功（未记录成功配额）。`
            : "已点击提交回复，但未在评论区检测到新渲染的回复节点（可能被吞评/审核拦截或未真正提交），未记录成功配额。",
      });
    }

    const verify = {
      matched: true,
      commentId: final.commentId || null,
      matchedBy: final.matchedBy || "dom_text",
      beforeCount: beforeNodes.length,
      afterCount: final.afterCount ?? beforeNodes.length + 1,
    };
    await recordAction("reply_comment", {
      text: content,
      meta: { url, targetId: found.id, verified: true, commentId: verify.commentId, toasts: finalToasts },
    });
    return {
      ok: true,
      dryRun: false,
      targetComment: found,
      content,
      verified: true,
      verify,
      toasts: finalToasts,
      warnings: check.warnings,
    };
  } finally {
    await page.evaluate((sel) => document.querySelectorAll(sel.markerTarget).forEach((e) => e.removeAttribute("data-xhs-tkm-target")), SELECTORS).catch(() => {});
  }
}

export async function cmdReact({ task, page, args }) {
  const url = (args.url || "").trim();
  const profileUrl = (args.profileUrl || "").trim();
  const wantLike = args.like ? true : args.unlike ? false : null;
  const wantCollect = args.collect ? true : args.uncollect ? false : null;
  const wantFollow = args.follow ? true : args.unfollow ? false : null;
  const dryRun = Boolean(args.dryRun);

  if (!url && !profileUrl) throw new Error("请提供 --url（笔记URL）或 --profile-url（用户主页URL）");
  if (profileUrl && wantFollow === null) throw new Error("使用 --profile-url 时请指定 --follow 或 --unfollow");
  if (wantLike === null && wantCollect === null && wantFollow === null) {
    throw new Error("请至少指定一个动作：--like/--unlike / --collect/--uncollect / --follow/--unfollow");
  }

  const check = await preflightCheck("react", { dryRun });
  if (!check.allowed) {
    return { ok: false, blocked: true, dryRun, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }
  await applyGlobalPacing(check);

  if (profileUrl) {
    await gotoSafely(task, page, profileUrl);
    const readProfileFollow = async () =>
      await page.evaluate((sel) => {
        const btn = document.querySelector(sel.profileFollowBtn);
        const followText = btn?.innerText?.trim() || "";
        return {
          found: !!btn,
          followed: followText.includes("已关注") || followText.includes("互相关注"),
          followText,
          userName: document.querySelector(sel.profileName)?.innerText?.trim() || "",
        };
      }, SELECTORS);

    const before = await readProfileFollow();
    if (!before.found) return { ok: false, code: "FOLLOW_BUTTON_NOT_FOUND", reason: "该用户主页未找到关注按钮。" };

    const executed = [];
    const skippedActions = [];
    if (!dryRun) {
      if (before.followed === wantFollow) {
        skippedActions.push(wantFollow ? "follow" : "unfollow");
      } else {
        const clickRes = await clickElementChecked(page, SELECTORS.profileFollowBtn, {
          label: wantFollow ? "follow user on profile" : "unfollow user on profile",
        });
        if (!clickRes.clicked) {
          return clickFailure(clickRes, { dryRun: false, mode: "profile", before, executed, skipped: false, skippedActions, toasts: [], warnings: check.warnings });
        }
        executed.push(wantFollow ? "follow" : "unfollow");
        await humanPause(750, 1400);
        await assertSafePage(task, page);
      }
    }

    const poll = dryRun
      ? null
      : await pollUntil(readProfileFollow, {
          attempts: 8,
          intervalMs: 300,
          isDone: (st) => Boolean(st?.found) && st.followed === wantFollow,
        });
    const after = poll?.value || (await readProfileFollow());
    const toasts = await readToastMessages(page);

    if (dryRun) {
      return { ok: true, dryRun: true, mode: "profile", before, after, executed, skipped: false, skippedActions, toasts, warnings: check.warnings };
    }

    const outcome = evaluateWriteOutcome({
      toasts: executed.length > 0 ? toasts : [],
      verified: Boolean(after?.found) && after.followed === wantFollow,
    });
    if (!outcome.ok) {
      return writeFailurePayload(outcome, {
        extra: { dryRun: false, mode: "profile", before, after, executed, skipped: false, skippedActions, warnings: check.warnings },
        reason:
          outcome.code === ERROR_TOAST_DETECTED
            ? `关注操作后小红书返回错误提示「${outcome.errorToast}」，未确认成功（未记录成功配额）。`
            : "点击关注后未确认主页关注状态变为目标值（未记录成功配额）。",
      });
    }
    if (executed.length > 0) {
      await recordAction("react", { meta: { profileUrl, executed, verified: true } });
    }
    return {
      ok: true,
      dryRun: false,
      mode: "profile",
      before,
      after,
      executed,
      skipped: executed.length === 0 && skippedActions.length > 0,
      skippedActions,
      verified: true,
      toasts,
      warnings: check.warnings,
    };
  }

  await gotoSafely(task, page, url);
  await page.waitForSelector(SELECTORS.noteContainer, { timeout: 12000 });
  await readingDwell(120);

  const requested = {};
  if (wantLike !== null) requested.like = wantLike;
  if (wantCollect !== null) requested.collect = wantCollect;
  if (wantFollow !== null) requested.follow = wantFollow;

  // Reads __INITIAL_STATE__.note.noteDetailMap first, falling back to DOM attributes/text.
  const before = await readReactState(page);
  const executed = [];
  const skippedActions = [];
  const actions = [];

  const plan = [];
  if (wantLike !== null) {
    plan.push({ key: "liked", want: wantLike, selector: SELECTORS.likeBtn, label: wantLike ? "like note" : "unlike note", action: wantLike ? "like" : "unlike" });
  }
  if (wantCollect !== null) {
    plan.push({
      key: "collected",
      want: wantCollect,
      selector: SELECTORS.collectBtn,
      label: wantCollect ? "collect note" : "uncollect note",
      action: wantCollect ? "collect" : "uncollect",
    });
  }
  if (wantFollow !== null) {
    plan.push({
      key: "followed",
      want: wantFollow,
      selector: SELECTORS.followBtn,
      label: wantFollow ? "follow author" : "unfollow author",
      action: wantFollow ? "follow" : "unfollow",
    });
  }

  if (!dryRun) {
    for (const item of plan) {
      const current = Boolean(before[item.key]);
      if (current === item.want) {
        // Idempotent skip: desired state already present -> no extra click, no quota.
        skippedActions.push(item.action);
        actions.push({ action: item.action, skipped: true, before: current, after: current });
        continue;
      }
      const clickRes = await clickElementChecked(page, item.selector, { label: item.label });
      if (!clickRes.clicked) {
        return clickFailure(clickRes, { dryRun: false, mode: "note", before, executed, skipped: false, skippedActions, actions, toasts: [], warnings: check.warnings });
      }
      executed.push(item.action);
      actions.push({ action: item.action, skipped: false, before: current, after: item.want });
      await humanPause(650, 1300);
    }
    await assertSafePage(task, page);
  }

  const poll = dryRun
    ? null
    : await pollUntil(() => readReactState(page), {
        attempts: 8,
        intervalMs: 300,
        isDone: (st) => reactStateMatches(st, requested),
      });
  const after = poll?.value || (await readReactState(page));
  const toasts = await readToastMessages(page);

  if (dryRun) {
    return { ok: true, dryRun: true, mode: "note", before, after, executed, skipped: false, skippedActions, actions, toasts, warnings: check.warnings };
  }

  const outcome = evaluateWriteOutcome({
    toasts: executed.length > 0 ? toasts : [],
    verified: reactStateMatches(after, requested),
  });
  if (!outcome.ok) {
    return writeFailurePayload(outcome, {
      extra: { dryRun: false, mode: "note", before, after, executed, skipped: false, skippedActions, actions, warnings: check.warnings },
      reason:
        outcome.code === ERROR_TOAST_DETECTED
          ? `互动操作后小红书返回错误提示「${outcome.errorToast}」，未确认成功（未记录成功配额）。`
          : "点击后未在页面状态（__INITIAL_STATE__ / DOM 回退）中确认目标点赞/收藏/关注状态生效（未记录成功配额）。",
    });
  }
  if (executed.length > 0) {
    await recordAction("react", { meta: { url, executed, verified: true } });
  }

  return {
    ok: true,
    dryRun: false,
    mode: "note",
    before,
    after,
    executed,
    skipped: executed.length === 0 && skippedActions.length > 0,
    skippedActions,
    actions,
    verified: true,
    toasts,
    warnings: check.warnings,
  };
}

export async function cmdNotifications({ task, page, args }) {
  const tabCheck = validateNotificationTab(args.tab);
  if (!tabCheck.ok) return { ok: false, blocked: true, code: tabCheck.code, reason: tabCheck.reason };
  const tabName = tabCheck.label;
  const limit = Math.min(30, Math.max(1, Number(args.limit || 15)));

  const check = await preflightRead("notifications", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  await gotoSafely(task, page, siteUrl("/notification"), { matchPrefix: true });

  const needSwitch = await page.evaluate(
    ({ sel, name }) => {
      const t = [...document.querySelectorAll(sel.notifTab)].find((el) => (el.innerText || "").trim().includes(name));
      if (!t || t.classList.contains("active")) return false;
      t.setAttribute("data-xhs-tkm-ntab", "1");
      return true;
    },
    { sel: SELECTORS, name: tabName }
  );
  if (needSwitch) {
    try {
      await humanMoveAndClick(page, SELECTORS.markerNotifTabSelected, `switch notification tab ${tabName}`);
      await humanPause(900, 1600);
    } finally {
      await page.evaluate((sel) => document.querySelectorAll(sel.markerNotifTab).forEach((e) => e.removeAttribute("data-xhs-tkm-ntab")), SELECTORS).catch(() => {});
    }
  }

  const items = await page.evaluate(
    ({ sel, lim, origin }) => {
      const base = origin || "https://www.xiaohongshu.com";
      return [...document.querySelectorAll(sel.notifContainer)].slice(0, lim).map((el, idx) => {
        const userEl = el.querySelector(sel.notifUserLink);
        const userHref = userEl?.getAttribute("href") || "";
        const user = (userEl?.innerText || (el.innerText || "").trim().split("\n")[0] || "").replace(/\s*作者$/, "").trim();
        const hintEl = el.querySelector(sel.notifHint);
        const action = hintEl?.querySelector("span:first-child")?.innerText?.trim() || "";
        const time = hintEl?.querySelector(sel.notifTime)?.innerText?.trim() || "";
        const content = el.querySelector(sel.notifContent)?.innerText?.trim() || "";
        const quote = el.querySelector(sel.notifQuote)?.innerText?.trim() || "";
        const noteLink = el.querySelector(sel.notifNoteLink)?.getAttribute("href") || "";
        const extraImg = (el.querySelector(sel.notifExtraImg)?.getAttribute("src") || "").replace(/^http:\/\//i, "https://");
        const canReply = !!el.querySelector(sel.notifReplyBtn);
        return {
          index: idx,
          user,
          userUrl: userHref ? new URL(userHref, base).href : "",
          action,
          time,
          content,
          quote,
          ...(noteLink ? { noteUrl: new URL(noteLink, base).href } : {}),
          ...(extraImg ? { noteThumbUrl: extraImg } : {}),
          canReply,
        };
      });
    },
    { sel: SELECTORS, lim: limit, origin: siteOrigin() }
  );

  await recordAction("notifications", { meta: { tab: tabName, count: items.length } });
  return { ok: true, tab: tabName, count: items.length, warnings: check.warnings, items };
}

export async function cmdReplyNotification({ task, page, args }) {
  const content = (args.content || "").trim();
  const indexCheck = validateNotificationIndex(args.index);
  if (!indexCheck.ok) return { ok: false, blocked: true, code: indexCheck.code, reason: indexCheck.reason };
  const index = indexCheck.index;
  const author = (args.author || "").trim();
  const matchText = (args.matchText || "").trim();
  const dryRun = Boolean(args.dryRun);

  if (!content) throw new Error("缺少必需参数 --content");
  if (index < 0 && !author && !matchText) throw new Error("请提供定位参数之一：--index / --author / --match-text");

  const check = await preflightCheck("reply_notification", {
    text: content,
    dryRun,
    forceContent: Boolean(args.allowSensitive),
    allowLong: Boolean(args.allowLong),
    skipStatic: Boolean(args._staticChecked),
  });
  if (!check.allowed) {
    return { ok: false, blocked: true, dryRun, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }
  await applyGlobalPacing(check);

  await gotoSafely(task, page, siteUrl("/notification"), { matchPrefix: true });

  try {
    const located = await page.evaluate(
      ({ sel, idx, auth, mtext }) => {
        document.querySelectorAll(sel.markerNotifAny).forEach((e) => {
          e.removeAttribute("data-xhs-tkm-notif");
          e.removeAttribute("data-xhs-tkm-notif-reply");
        });
        const rows = [...document.querySelectorAll(sel.notifContainer)];
        let targetIdx = idx;
        if (targetIdx < 0) {
          targetIdx = rows.findIndex((el) => {
            const user = (el.querySelector(sel.notifUserLink)?.innerText || (el.innerText || "").trim().split("\n")[0] || "").trim();
            const body = el.querySelector(sel.notifContent)?.innerText?.trim() || (el.innerText || "").trim();
            if (auth && user.includes(auth) && (!mtext || body.includes(mtext))) return true;
            if (!auth && mtext && body.includes(mtext)) return true;
            return false;
          });
        }
        if (targetIdx < 0 || targetIdx >= rows.length) return { found: false };
        const row = rows[targetIdx];
        const replyBtn = row.querySelector(sel.notifReplyBtn);
        if (!replyBtn) return { found: false, reason: "该通知项不支持原地回复" };
        row.setAttribute("data-xhs-tkm-notif", "target");
        replyBtn.setAttribute("data-xhs-tkm-notif-reply", "1");
        return {
          found: true,
          index: targetIdx,
          user: (row.querySelector(sel.notifUserLink)?.innerText || (row.innerText || "").trim().split("\n")[0] || "").trim(),
          content: row.querySelector(sel.notifContent)?.innerText?.trim() || "",
        };
      },
      { sel: SELECTORS, idx: index, auth: author, mtext: matchText }
    );

    if (!located.found) return { ok: false, code: "NOTIFICATION_NOT_FOUND", reason: located.reason || "未找到匹配的通知项。" };

    const openClick = await clickElementChecked(page, SELECTORS.markerNotifReply, { label: "open notification inline reply" });
    if (!openClick.clicked) {
      return clickFailure(openClick, { dryRun, target: located, content, toasts: [], warnings: check.warnings });
    }
    await humanPause(400, 800);

    const inputReady = await page.evaluate(
      (sel) => !!document.querySelector(sel.notifReplyTextareaTarget),
      SELECTORS
    );
    if (!inputReady) return { ok: false, code: "INLINE_REPLY_UNAVAILABLE", reason: "点击回复后未出现原地回复输入框。" };

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        target: located,
        previewContent: content,
        warnings: check.warnings,
        message: "DRY-RUN 完成：已通过风控校验并在通知页打开原地回复框，未点击发送。",
      };
    }

    const focusClick = await clickElementChecked(page, SELECTORS.notifReplyTextareaTarget, {
      label: "focus notification reply box",
    });
    if (!focusClick.clicked) {
      return clickFailure(focusClick, { dryRun: false, target: located, content, toasts: [], warnings: check.warnings });
    }
    await humanType(page, content);
    await humanPause(600, 1250);

    const submitClick = await clickElementChecked(page, SELECTORS.notifReplySubmitTarget, {
      label: "submit notification reply",
    });
    if (!submitClick.clicked) {
      return clickFailure(submitClick, { dryRun: false, target: located, content, toasts: [], warnings: check.warnings });
    }
    await humanPause(1400, 2200);

    const initialToasts = await readToastMessages(page);
    await assertSafePage(task, page);
    const initialError = findErrorToast(initialToasts);
    if (initialError) {
      return {
        ok: false,
        code: ERROR_TOAST_DETECTED,
        errorToast: initialError,
        toasts: initialToasts,
        dryRun: false,
        target: located,
        content,
        verified: false,
        warnings: check.warnings,
        reason: `通知回复提交后小红书返回错误提示「${initialError}」，未确认成功（未记录成功配额）。`,
      };
    }

    const poll = await pollUntil(
      async () => {
        const toasts = await readToastMessages(page);
        const state = await page.evaluate(
          (sel) => {
            const row = document.querySelector(sel.markerNotifTarget);
            const ta = row ? row.querySelector(sel.notifReplyTextarea) : null;
            return { textareaPresent: Boolean(ta), textareaValue: ta && typeof ta.value === "string" ? ta.value : "" };
          },
          SELECTORS
        );
        return {
          toasts,
          errorToast: findErrorToast(toasts),
          textareaPresent: Boolean(state?.textareaPresent),
        };
      },
      { attempts: 6, intervalMs: 250, isDone: (r) => Boolean(r.errorToast) || r.textareaPresent === false }
    );
    const final = poll.value || {};
    const finalToasts = Array.isArray(final.toasts) ? final.toasts : initialToasts;
    const outcome = evaluateWriteOutcome({
      toasts: finalToasts,
      verified: final.textareaPresent === false,
      errorToast: final.errorToast || undefined,
    });
    if (!outcome.ok) {
      return writeFailurePayload(outcome, {
        extra: { dryRun: false, target: located, content, warnings: check.warnings },
        reason:
          outcome.code === ERROR_TOAST_DETECTED
            ? `通知回复提交后小红书返回错误提示「${outcome.errorToast}」，未确认成功（未记录成功配额）。`
            : outcome.code === WRITE_UNVERIFIED
              ? "提交回复后原地回复输入框未收起，未确认回复已发送（未记录成功配额）。"
              : "通知回复未确认成功（未记录成功配额）。",
      });
    }

    await recordAction("reply_notification", { text: content, meta: { target: located, verified: true, toasts: finalToasts } });

    return { ok: true, dryRun: false, target: located, content, verified: true, toasts: finalToasts, warnings: check.warnings };
  } finally {
    await page.evaluate((sel) => {
      document.querySelectorAll(sel.markerNotifAny).forEach((e) => {
        e.removeAttribute("data-xhs-tkm-notif");
        e.removeAttribute("data-xhs-tkm-notif-reply");
      });
    }, SELECTORS).catch(() => {});
  }
}

/**
 * Validate like-notification locators. Requires at least one of commentId / index /
 * author / matchText; a supplied index must be a non-negative integer.
 */
export function validateLikeNotificationArgs(args = {}) {
  const indexCheck = validateNotificationIndex(args.index);
  if (!indexCheck.ok) return indexCheck;
  if (args.commentId !== undefined && typeof args.commentId !== "string") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --comment-id 必须是字符串。" };
  }
  if (args.author !== undefined && typeof args.author !== "string") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --author 必须是字符串。" };
  }
  if (args.matchText !== undefined && typeof args.matchText !== "string") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --match-text 必须是字符串。" };
  }
  const commentId = String(args.commentId ?? "").trim();
  const author = String(args.author ?? "").trim();
  const matchText = String(args.matchText ?? "").trim();
  if (indexCheck.index < 0 && !commentId && !author && !matchText) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      reason: "请至少提供一个定位参数：--comment-id / --index / --author / --match-text。",
    };
  }
  return {
    ok: true,
    commentId: commentId || null,
    index: indexCheck.index,
    explicitIndex: indexCheck.explicit,
    author: author || null,
    matchText: matchText || null,
  };
}

/**
 * like-notification: like or unlike a notification comment (mentions tab).
 * Idempotent: returns skipped:true with zero quota when already in the target state.
 * Live writes are verified with an error-toast check plus post-state polling.
 */
export async function cmdLikeNotification({ task, page, args }) {
  const valid = validateLikeNotificationArgs(args);
  if (!valid.ok) return { ok: false, blocked: true, code: valid.code, reason: valid.reason };
  const wantLiked = !args.unlike;
  const dryRun = Boolean(args.dryRun);

  const check = await preflightCheck("like_notification", { dryRun });
  if (!check.allowed) {
    return { ok: false, blocked: true, dryRun, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }
  await applyGlobalPacing(check);

  await gotoSafely(task, page, siteUrl("/notification"), { matchPrefix: true });
  await humanPause(500, 1000);

  const locateOnce = async () =>
    await page.evaluate(
      ({ sel, cid, idx, auth, mtext }) => {
        const unwrap = (v) => {
          if (v && typeof v === "object") {
            if ("value" in v) return v.value;
            if ("_value" in v && v._value !== undefined) return v._value;
          }
          return v;
        };
        const cleanText = (s) => String(s || "").replace(/\s+/g, " ").trim();
        document.querySelectorAll(sel.markerLikeBtn).forEach((e) => e.removeAttribute("data-xhs-tkm-like-btn"));
        document.querySelectorAll(sel.markerLikeRow).forEach((e) => e.removeAttribute("data-xhs-tkm-like-row"));
        const rows = [...document.querySelectorAll(sel.notifContainer)];
        let list = [];
        try {
          const st = typeof window !== "undefined" ? window.__INITIAL_STATE__ : null;
          const map = st?.notification?.notificationMap;
          const mentions = map ? unwrap(map.mentions) : null;
          const parsed = mentions ? unwrap(mentions.messageList) : null;
          if (Array.isArray(parsed)) list = parsed;
        } catch {
          list = [];
        }
        const rowInfo = rows.map((row, i) => {
          const stateItem = list[i] && typeof list[i] === "object" ? list[i] : null;
          const rawUser = stateItem ? stateItem.userInfo || stateItem.user || {} : {};
          const comment = stateItem && stateItem.commentInfo ? stateItem.commentInfo : {};
          const domUser = cleanText(
            row.querySelector(sel.notifUserLink)?.innerText || (row.innerText || "").trim().split("\n")[0] || ""
          ).replace(/\s*作者$/, "");
          const domContent = cleanText(row.querySelector(sel.notifContent)?.innerText || "");
          const likeBtn = row.querySelector(sel.notifLikeBtn) || row.querySelector(sel.notifLikeAction);
          const useHref = likeBtn?.querySelector("use")?.getAttribute("href") || "";
          const domLiked = Boolean(
            likeBtn &&
              (/\b(?:liked|active|selected)\b/i.test(likeBtn.className || "") ||
                likeBtn.getAttribute("aria-pressed") === "true" ||
                likeBtn.getAttribute("data-liked") === "true" ||
                useHref.toLowerCase().includes("liked"))
          );
          const stateLiked = typeof comment.liked === "boolean" ? comment.liked : null;
          return {
            rowIndex: i,
            commentId:
              typeof comment.id === "string" && comment.id
                ? comment.id
                : row.getAttribute("data-comment-id") || null,
            nickname: cleanText(rawUser.nickname || rawUser.nickName || domUser),
            content: cleanText(comment.content || domContent),
            liked: stateLiked !== null ? stateLiked : domLiked,
            likedSource: stateLiked !== null ? "state" : "dom",
            hasLikeBtn: Boolean(likeBtn),
          };
        });

        let target = null;
        let reason = null;
        if (cid) {
          target =
            rowInfo.find((r) => r.commentId === cid) ||
            (() => {
              const stateEntry = list.find((it) => it && it.commentInfo && it.commentInfo.id === cid);
              if (!stateEntry) return null;
              const snippet = cleanText(stateEntry.commentInfo.content).slice(0, 12);
              if (snippet) {
                const byText = rowInfo.find((r) => r.content.includes(snippet));
                if (byText) return byText;
              }
              const stateIdx = list.indexOf(stateEntry);
              return stateIdx >= 0 && stateIdx < rowInfo.length ? rowInfo[stateIdx] : null;
            })();
          if (!target) reason = `未在「评论和@」通知列表中找到 comment_id=${cid}（可能已删除或尚未加载）。`;
        } else if (idx >= 0) {
          if (idx < rowInfo.length) target = rowInfo[idx];
          else reason = `通知条目不足：页面仅渲染 ${rowInfo.length} 条，无法定位 index=${idx}。`;
        } else {
          target =
            rowInfo.find((r) => {
              if (auth && !r.nickname.includes(auth)) return false;
              if (mtext && !r.content.includes(mtext)) return false;
              return Boolean(auth || mtext);
            }) || null;
          if (!target) reason = "未在通知列表中找到匹配 --author / --match-text 的条目。";
        }
        if (!target) return { found: false, reason };
        if (!target.hasLikeBtn) return { found: true, hasLikeBtn: false, target };
        const row = rows[target.rowIndex];
        const likeBtn = row.querySelector(sel.notifLikeBtn) || row.querySelector(sel.notifLikeAction);
        row.setAttribute("data-xhs-tkm-like-row", "1");
        likeBtn.setAttribute("data-xhs-tkm-like-btn", "1");
        return { found: true, hasLikeBtn: true, target, domRowCount: rows.length };
      },
      { sel: SELECTORS, cid: valid.commentId, idx: valid.index, auth: valid.author, mtext: valid.matchText }
    );

  const located = await locateOnce();
  if (!located.found) {
    return {
      ok: false,
      code: "NOTIFICATION_NOT_FOUND",
      reason: located.reason || "未找到匹配的通知条目。",
      locator: { commentId: valid.commentId, index: valid.index >= 0 ? valid.index : null, author: valid.author, matchText: valid.matchText },
    };
  }
  const target = located.target;
  const targetSummary = {
    rowIndex: target.rowIndex,
    commentId: target.commentId,
    nickname: target.nickname,
    content: target.content,
  };
  if (!located.hasLikeBtn) {
    return {
      ok: false,
      dryRun,
      skipped: false,
      verified: false,
      code: "LIKE_BUTTON_NOT_FOUND",
      reason: "该通知没有点赞入口（评论可能已删除或不可点赞）。",
      target: targetSummary,
      liked: target.liked,
      warnings: check.warnings,
    };
  }

  const alreadyAtTarget = target.liked === wantLiked;
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      skipped: alreadyAtTarget,
      wouldClick: !alreadyAtTarget,
      target: targetSummary,
      before: { liked: target.liked, source: target.likedSource },
      liked: target.liked,
      wantLiked,
      warnings: check.warnings,
      message: alreadyAtTarget
        ? "DRY-RUN：目标通知已是期望状态，无需点击。"
        : `DRY-RUN：将执行${wantLiked ? "点赞" : "取消点赞"}，未点击、未记录配额。`,
    };
  }
  if (alreadyAtTarget) {
    // Idempotent skip: no click, no quota recorded.
    return {
      ok: true,
      dryRun: false,
      skipped: true,
      verified: true,
      target: targetSummary,
      commentId: target.commentId,
      nickname: target.nickname,
      liked: target.liked,
      before: { liked: target.liked, source: target.likedSource },
      toasts: [],
      warnings: check.warnings,
      message: `目标通知评论已是「${wantLiked ? "已点赞" : "未点赞"}」状态，已跳过（不消耗配额）。`,
    };
  }

  try {
    const clickRes = await clickElementChecked(page, SELECTORS.markerLikeBtnSelected, {
      label: wantLiked ? "like notification comment" : "unlike notification comment",
    });
    if (!clickRes.clicked) {
      return clickFailure(clickRes, {
        dryRun: false,
        skipped: false,
        target: targetSummary,
        toasts: [],
        warnings: check.warnings,
      });
    }
    await humanPause(450, 900);

    const readState = async () => {
      const s = await locateOnce();
      const toasts = await readToastMessages(page);
      return {
        toasts,
        errorToast: findErrorToast(toasts),
        found: Boolean(s.found),
        target: s.found ? s.target : null,
        liked: s.found && s.target ? s.target.liked : null,
        likedSource: s.found && s.target ? s.target.likedSource : null,
      };
    };
    const poll = await pollUntil(readState, {
      attempts: 12,
      intervalMs: 350,
      isDone: (r) =>
        Boolean(r.errorToast) ||
        (Boolean(r.found) && Boolean(r.target) && r.target.rowIndex === target.rowIndex && r.liked === wantLiked),
    });
    const final = poll.value || {};
    const finalToasts = Array.isArray(final.toasts) ? final.toasts : [];
    const outcome = evaluateWriteOutcome({
      toasts: finalToasts,
      verified: Boolean(final.found) && final.liked === wantLiked,
      errorToast: final.errorToast || undefined,
    });
    if (!outcome.ok) {
      return writeFailurePayload(outcome, {
        extra: {
          dryRun: false,
          skipped: false,
          target: targetSummary,
          before: { liked: target.liked, source: target.likedSource },
          after: final.found && final.target ? { liked: final.liked, source: final.likedSource } : null,
          warnings: check.warnings,
        },
        reason:
          outcome.code === ERROR_TOAST_DETECTED
            ? `通知点赞后小红书返回错误提示「${outcome.errorToast}」，未确认成功（未记录成功配额）。`
            : "点击后未在通知页面状态中确认点赞/取消点赞生效（未记录成功配额）；请先用 notifications 复核当前状态再决定是否重试。",
      });
    }

    await recordAction("like_notification", {
      meta: {
        commentId: target.commentId,
        rowIndex: target.rowIndex,
        nickname: target.nickname,
        liked: wantLiked,
        verified: true,
      },
    });
    const finalTarget = final.target || target;
    return {
      ok: true,
      dryRun: false,
      skipped: false,
      verified: true,
      target: {
        rowIndex: finalTarget.rowIndex ?? target.rowIndex,
        commentId: finalTarget.commentId ?? target.commentId,
        nickname: finalTarget.nickname ?? target.nickname,
        content: finalTarget.content ?? target.content,
      },
      commentId: finalTarget.commentId ?? target.commentId,
      nickname: finalTarget.nickname ?? target.nickname,
      liked: wantLiked,
      before: { liked: target.liked, source: target.likedSource },
      after: { liked: final.liked, source: final.likedSource },
      toasts: finalToasts,
      warnings: check.warnings,
      message: `已${wantLiked ? "点赞" : "取消点赞"}通知评论${finalTarget.nickname ? `（${finalTarget.nickname}）` : ""}并核验状态生效。`,
    };
  } finally {
    await page
      .evaluate((sel) => {
        document.querySelectorAll(sel.markerLikeAny).forEach((e) => {
          e.removeAttribute("data-xhs-tkm-like-btn");
          e.removeAttribute("data-xhs-tkm-like-row");
        });
      }, SELECTORS)
      .catch(() => {});
  }
}

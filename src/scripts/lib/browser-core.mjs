import {
  TASK_SPACE_NAME,
  SELECTORS,
  getSiteHost,
  hostMatchesSite,
  siteOrigin,
  creatorOrigin,
  isAllowedSiteUrl,
} from "./config.mjs";
import { preflightCheck, tripCircuitBreaker, setCachedAccount, updateInboxSnapshot } from "./risk-guard.mjs";
import { sleep, humanPause, detectRiskControl } from "./human-sim.mjs";

/**
 * Shared ego-browser TaskSpace lifecycle (used cleanly by both commands and finish).
 */
export async function resolveTaskSpace(ego, spaceName = TASK_SPACE_NAME, { createIfMissing = true } = {}) {
  const spaces = await ego.listTaskSpaces();
  const entry = spaces.find((s) => s.name === spaceName);
  if (!entry) {
    return createIfMissing ? await ego.createTaskSpace(spaceName) : null;
  }
  if (entry.ownership === "user") return await ego.claimTaskSpace(spaceName);
  if (entry.ownership === "agentDelegatedToUser") return await ego.takeOverTaskSpace(spaceName);
  return await ego.useTaskSpace(spaceName);
}

/**
 * Proactively pre-configure quiet browser permissions via CDP (e.g. deny geolocation)
 * so Creator Center / main site location prompts NEVER interrupt autonomous runs.
 */
export async function ensureQuietPermissions(page) {
  try {
    const { targetInfo } = await page.cdp("Target.getTargetInfo");
    const ctxId = targetInfo?.browserContextId;
    if (!ctxId) return;
    for (const origin of [creatorOrigin(), siteOrigin()]) {
      await page.cdp("Browser.setPermission", {
        permission: { name: "geolocation" },
        setting: "denied",
        origin,
        browserContextId: ctxId,
      });
    }
  } catch {
    // Non-fatal: continue gracefully if browser doesn't expose permission CDP
  }
}

export async function acquirePage(ego, spaceName = TASK_SPACE_NAME) {
  const task = await resolveTaskSpace(ego, spaceName, { createIfMissing: true });
  const tabs = await task.tabs();
  const page = tabs.length > 0 && tabs[0].label ? task.page(tabs[0].label) : task.page("p1");
  await ensureQuietPermissions(page);
  return { task, page };
}

export async function assertSafePage(task, page, { requireLogin = true } = {}) {
  const risk = await detectRiskControl(page);

  if (risk.isNotFound404) {
    const err = new Error("当前笔记或页面不可访问（404 / 链接失效或缺少有效 xsec_token）。");
    err.code = "NOTE_UNAVAILABLE_404";
    err.details = risk;
    throw err;
  }

  if (risk.riskDetected) {
    const reason = risk.matchedTexts.join(", ") || (risk.captchaEl ? "检测到验证码/滑块" : "检测到风控页面");
    await tripCircuitBreaker(reason);
    try {
      await task.handOff();
    } catch {
      // ignore
    }
    const err = new Error(`触发风控或人机验证 (${reason})，已自动触发 30 分钟熔断并将浏览器控制权交还人工处理。`);
    err.code = "RISK_CONTROL_HANDOFF";
    err.details = risk;
    throw err;
  }

  if (requireLogin && risk.loginModal) {
    try {
      await task.handOff();
    } catch {
      // ignore
    }
    const err = new Error("当前未登录小红书或登录态已过期，已将 ego-browser 控制权交还人工，请扫码登录后重试。");
    err.code = "AUTH_REQUIRED_HANDOFF";
    err.details = risk;
    throw err;
  }
  return risk;
}

export async function applyGlobalPacing(check) {
  if (check?.suggestedGlobalWaitMs > 0) {
    await sleep(check.suggestedGlobalWaitMs + Math.floor(Math.random() * 450));
  }
}

export async function preflightRead(actionType, { autoWait = true, maxAutoWaitSec = 10 } = {}) {
  let check = await preflightCheck(actionType);
  if (!check.allowed && check.blockCode === "COOLDOWN_ACTIVE" && autoWait && check.waitSec > 0 && check.waitSec <= maxAutoWaitSec) {
    await sleep(check.waitSec * 1000 + Math.floor(250 + Math.random() * 450));
    check = await preflightCheck(actionType);
  }
  if (check.allowed) {
    await applyGlobalPacing(check);
  }
  return check;
}

function assertAllowedNavigationUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url || ""));
  } catch {
    const err = new Error(`无效的导航目标 URL: ${url}`);
    err.code = "INVALID_ARGUMENT";
    throw err;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    const err = new Error(`不支持的导航协议: ${parsed.protocol}`);
    err.code = "INVALID_ARGUMENT";
    throw err;
  }
  const siteHost = getSiteHost();
  if (!hostMatchesSite(parsed.hostname, siteHost)) {
    const err = new Error(
      `导航目标域名 ${parsed.hostname} 不在允许站点 ${siteHost} 内（海外版可用 XHS_TKM_SITE_HOST=rednote.com 切换）。`
    );
    err.code = "SITE_HOST_NOT_ALLOWED";
    throw err;
  }
}

/**
 * Smart navigation: avoids wasteful full reloads when already on target route
 * (e.g., `/explore?channel_id=...` satisfies `/explore` unless `exactUrl: true`).
 * `forceReload: true` reloads even when already at target (Creator Center fresh pages).
 * Only URLs on the configured site host (xiaohongshu.com default / rednote.com) are allowed.
 */
export async function gotoSafely(task, page, url, { requireLogin = true, matchPrefix = false, forceReload = false } = {}) {
  assertAllowedNavigationUrl(url);
  const atTarget = (u) => (matchPrefix ? String(u || "").startsWith(url) : String(u || "") === url);
  const current = await page.url().catch(() => "");
  if (!atTarget(current)) {
    try {
      // Xiaohongshu's SPA keeps loading analytics/security resources long after the page is
      // usable; waiting for the full `load` event made cold starts time out. Wait for DOM
      // content instead, then allow only a short best-effort load wait.
      await page.goto(url, { waitUntil: "domcontentloaded" });
      if (typeof page.waitForLoadState === "function") {
        await page.waitForLoadState("load", { timeout: 3000 }).catch(() => {});
      }
    } catch (err) {
      // Some pages still time out while committing successfully: if the document is already
      // at the target route, continue to the safety check. Otherwise rethrow unchanged.
      const landed = await page.url().catch(() => "");
      if (!atTarget(landed)) throw err;
    }
    await humanPause(750, 1450);
  } else if (forceReload) {
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
      if (typeof page.waitForLoadState === "function") {
        await page.waitForLoadState("load", { timeout: 3000 }).catch(() => {});
      }
    } catch (err) {
      const landed = await page.url().catch(() => "");
      if (!atTarget(landed)) throw err;
    }
    await humanPause(750, 1450);
  }
  await assertSafePage(task, page, { requireLogin });
}

/**
 * Shared note-card extractor with strict 24-hex ID filtering, optional Tab isolation,
 * normalized likes, mediaType, and coverUrl.
 */
export async function extractNoteCards(page, limit = 15, xsecSourceFallback = "pc_feed", { tabIndex = -1 } = {}) {
  return await page.evaluate(
    ({ sel, lim, src, tIdx, origin }) => {
      let root = document;
      if (tIdx >= 0) {
        const panes = [...document.querySelectorAll(sel.tabContentPane)];
        if (panes[tIdx]) root = panes[tIdx];
      }

      const rawCards = [...root.querySelectorAll(sel.noteCard)].filter((sec) => {
        if (tIdx < 0 && sec.offsetParent === null) return false;
        const cover = sec.querySelector(sel.noteCardCover);
        const href = cover?.getAttribute("href") || "";
        if (!href) return false;
        const noteId = sec.dataset?.noteId || (href.match(/\/(?:explore|search_result)\/([a-f0-9]{24})/i)?.[1] || "");
        return /^[a-f0-9]{24}$/i.test(noteId);
      });

      return rawCards.slice(0, lim).map((sec, idx) => {
        const cover = sec.querySelector(sel.noteCardCover);
        const title = sec.querySelector(sel.noteCardTitle);
        const author = sec.querySelector(sel.noteCardAuthor);
        const likes = sec.querySelector(sel.noteCardLikes);
        const rawHref = cover?.getAttribute("href") || "";
        const noteId =
          sec.dataset?.noteId || (rawHref.match(/\/(?:explore|search_result)\/([a-f0-9]{24})/i)?.[1] || "");
        const tokenMatch = rawHref.match(/xsec_token=([^&]+)/);
        const xsecToken = tokenMatch ? decodeURIComponent(tokenMatch[1]) : "";
        const fullUrl =
          noteId && xsecToken
            ? `${origin}/explore/${noteId}?xsec_token=${encodeURIComponent(xsecToken)}&xsec_source=${src}`
            : new URL(rawHref, origin).href;
        const authorHref = author?.getAttribute("href") || "";
        const authorLines = (author?.innerText || "").trim().split("\n").map((s) => s.trim()).filter(Boolean);
        const rawLikes = (likes?.innerText || "").trim();
        const normLikes = !rawLikes || rawLikes === "赞" ? "0" : rawLikes;
        const isVideo = !!sec.querySelector(sel.noteCardVideoIcon);
        const coverUrl = cover?.querySelector("img")?.getAttribute("src") || "";
        return {
          index: idx,
          noteId,
          xsecToken,
          url: fullUrl,
          title: title?.innerText?.trim() || "",
          mediaType: isVideo ? "video" : "image",
          coverUrl,
          author: authorLines[0] || "",
          publishTime: authorLines[1] || "",
          authorUrl: authorHref ? new URL(authorHref, origin).href : "",
          likes: normLikes,
        };
      });
    },
    { sel: SELECTORS, lim: limit, src: xsecSourceFallback, tIdx: tabIndex, origin: siteOrigin() }
  );
}

/**
 * Read & cache the logged-in user's profile info from the current page (or sidebar).
 */
export async function readSidebarStatus(page) {
  const info = await page.evaluate(({ sel, origin }) => {
    const state = window.__INITIAL_STATE__;
    const loggedIn = Boolean(state?.user?.loggedIn?.value ?? state?.user?.loggedIn);
    const userInfo = state?.user?.userInfo?.value ?? state?.user?.userInfo ?? {};
    const profileLink = document.querySelector(sel.sidebarProfileLink)?.getAttribute("href") || null;
    const chatLinkText = document.querySelector(sel.sidebarChatLink)?.innerText?.trim() || "";
    const unreadDmMatch = chatLinkText.match(/\d+/);
    const notifLinkText = document.querySelector(sel.sidebarNotifLink)?.innerText?.trim() || "";
    const unreadNotifMatch = notifLinkText.match(/\d+/);
    const profileUrl = profileLink
      ? /^https?:\/\//i.test(profileLink)
        ? profileLink
        : `${origin}${profileLink.startsWith("/") ? "" : "/"}${profileLink}`
      : null;
    return {
      loggedIn,
      nickname: userInfo.nickname || userInfo.nick_name || null,
      redId: userInfo.red_id || userInfo.redId || null,
      profileUrl,
      unreadDmCount: unreadDmMatch ? Number(unreadDmMatch[0]) : 0,
      unreadNotifCount: unreadNotifMatch ? Number(unreadNotifMatch[0]) : 0,
      url: location.href,
    };
  }, { sel: SELECTORS, origin: siteOrigin() });

  if (info.loggedIn && info.profileUrl) {
    await setCachedAccount({
      profileUrl: info.profileUrl,
      ...(info.nickname ? { nickname: info.nickname } : {}),
      ...(info.redId ? { redId: info.redId } : {}),
    });
  }
  return info;
}

/**
 * Zero-cost sidebar unread-badge check piggybacked onto any Xiaohongshu command.
 * Reads live DOM unread counts from the persistent sidebar with 0 extra network requests.
 */
export async function readLiveInboxSignal(page) {
  try {
    const url = await page.url().catch(() => "");
    if (!isAllowedSiteUrl(url)) return null;
    const counts = await page.evaluate((sel) => {
      const chatEl = document.querySelector(sel.sidebarChatLink);
      const notifEl = document.querySelector(sel.sidebarNotifLink);
      if (!chatEl && !notifEl) return null;
      const dmMatch = (chatEl?.innerText || "").trim().match(/\d+/);
      const notifMatch = (notifEl?.innerText || "").trim().match(/\d+/);
      return {
        unreadDmCount: dmMatch ? Number(dmMatch[0]) : 0,
        unreadNotifCount: notifMatch ? Number(notifMatch[0]) : 0,
      };
    }, SELECTORS);
    if (!counts) return null;
    return await updateInboxSnapshot(counts);
  } catch {
    return null;
  }
}

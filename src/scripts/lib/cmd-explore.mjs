import { SELECTORS, siteOrigin, siteUrl, isAllowedSiteUrl } from "./config.mjs";
import {
  loadPolicy,
  recordAction,
  getQuotaReport,
  getCachedAccount,
  setCachedAccount,
  upsertUserCache,
  lookupCachedUser,
} from "./risk-guard.mjs";
import {
  extractNoteIdFromUrl,
  downloadImagesViaPage,
  saveNoteArchive,
  loadNoteArchive,
  getArchiveStats,
} from "./archive.mjs";
import { humanPause, readingDwell, humanHover, humanMoveAndClick, humanScroll, humanType } from "./human-sim.mjs";
import {
  assertSafePage,
  preflightRead,
  gotoSafely,
  extractNoteCards,
  readSidebarStatus,
} from "./browser-core.mjs";
import { buildStateEnrichment } from "./note-state.mjs";

export const READ_NOTE_SCROLL_SPEEDS = Object.freeze({ slow: 0.5, normal: 0.7, fast: 0.9 });

/** Validate --scroll-speed (slow|normal|fast, default normal). */
export function validateScrollSpeed(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ok: true, speed: "normal", ratio: READ_NOTE_SCROLL_SPEEDS.normal };
  }
  if (typeof raw === "boolean") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --scroll-speed 缺少值（可选：slow / normal / fast）。" };
  }
  const speed = String(raw).trim().toLowerCase();
  if (!Object.hasOwn(READ_NOTE_SCROLL_SPEEDS, speed)) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      reason: `无效的 --scroll-speed "${raw}"，可选：slow / normal / fast。`,
    };
  }
  return { ok: true, speed, ratio: READ_NOTE_SCROLL_SPEEDS[speed] };
}

/** Standardized pagination block emitted by read-note, search and feed. */
export function buildPagination({ cursor = null, hasMore = false, loadedCount = 0, truncated = false } = {}) {
  const loaded = Number(loadedCount);
  return {
    cursor: cursor ?? null,
    hasMore: Boolean(hasMore),
    loadedCount: Number.isFinite(loaded) ? loaded : 0,
    truncated: Boolean(truncated),
  };
}

/** Pagination block for list commands from how many items were seen vs returned. */
export function buildListPagination({ loadedCount = 0, totalSeen = 0, limit = 0, cursor = null } = {}) {
  const loaded = Number.isFinite(Number(loadedCount)) ? Number(loadedCount) : 0;
  const seen = Number.isFinite(Number(totalSeen)) ? Math.max(Number(totalSeen), loaded) : loaded;
  const lim = Number(limit);
  const truncated = seen > loaded;
  const hasMore = truncated || (Number.isFinite(lim) && lim > 0 && loaded >= lim);
  return buildPagination({ cursor, hasMore, loadedCount: loaded, truncated });
}

/** Pagination block for read-note combining state cursor/hasMore, DOM counts and truncation. */
export function buildReadNotePagination({
  statePagination = null,
  loadedCount = 0,
  rawLoadedCount = 0,
  knownTotalComments = null,
  hasMoreComments = false,
} = {}) {
  const loaded = Number.isFinite(Number(loadedCount)) ? Number(loadedCount) : 0;
  const rawLoaded = Number.isFinite(Number(rawLoadedCount)) ? Math.max(Number(rawLoadedCount), loaded) : loaded;
  const stateHasMore = typeof statePagination?.hasMore === "boolean" ? statePagination.hasMore : null;
  const totalKnown = Number.isFinite(Number(knownTotalComments)) ? Number(knownTotalComments) : null;
  const hasMore =
    stateHasMore !== null
      ? stateHasMore || (totalKnown !== null && loaded < totalKnown)
      : Boolean(hasMoreComments) || rawLoaded > loaded || (totalKnown !== null && loaded < totalKnown);
  const truncated = rawLoaded > loaded || (totalKnown !== null && totalKnown > loaded);
  return buildPagination({ cursor: statePagination?.cursor ?? null, hasMore, loadedCount: loaded, truncated });
}

function parseCommentLimit(raw, fallback, { max = 200 } = {}) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: fallback };
  if (typeof raw === "boolean") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --comment-limit / --max-comments 缺少数值。" };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, code: "INVALID_ARGUMENT", reason: `无效的评论数量 "${raw}"：必须为非负整数。` };
  }
  return { ok: true, value: Math.min(max, Math.floor(n)) };
}

function parseReplyLimit(raw, fallback = 10) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: fallback };
  if (typeof raw === "boolean") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "参数 --reply-limit 缺少数值。" };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) {
    return { ok: false, code: "INVALID_ARGUMENT", reason: `无效的 --reply-limit "${raw}"：必须为正整数（默认 10）。` };
  }
  return { ok: true, value: Math.min(200, Math.floor(n)) };
}

export async function cmdStatus({ task, page, args }) {
  await gotoSafely(task, page, siteUrl("/explore"), { requireLogin: false, matchPrefix: true });
  const live = await readSidebarStatus(page);
  const cached = await getCachedAccount();

  if (live.loggedIn) {
    if (!live.nickname && cached?.nickname) live.nickname = cached.nickname;
    if (!live.redId && cached?.redId) live.redId = cached.redId;

    // Fetch nickname & redId from profile ONLY when missing from cache or --full is explicitly requested
    if ((!live.nickname || args.full) && live.profileUrl) {
      await gotoSafely(task, page, live.profileUrl);
      const extra = await page.evaluate((sel) => ({
        nickname: document.querySelector(sel.profileName)?.innerText?.trim() || null,
        redId: (document.querySelector(sel.profileRedId)?.innerText?.trim() || "").replace(/^小红书号[：:]\s*/, "") || null,
      }), SELECTORS);
      live.nickname = extra.nickname || live.nickname;
      live.redId = extra.redId || live.redId;
      live.url = await page.url().catch(() => live.profileUrl);
      await setCachedAccount({ profileUrl: live.profileUrl, nickname: live.nickname, redId: live.redId });
    }
  }

  const quota = await getQuotaReport();
  const archive = await getArchiveStats();
  return { ok: true, live, archive, quota };
}

export async function cmdDoctorBrowser({ task, page }) {
  await gotoSafely(task, page, siteUrl("/explore"), { requireLogin: false, matchPrefix: true });
  const live = await readSidebarStatus(page);
  const cached = await getCachedAccount();

  if (live.loggedIn && !live.nickname && cached?.nickname) {
    live.nickname = cached.nickname;
    live.redId = cached.redId;
  } else if (live.loggedIn && !live.nickname && live.profileUrl) {
    await gotoSafely(task, page, live.profileUrl);
    const extra = await page.evaluate((sel) => ({
      nickname: document.querySelector(sel.profileName)?.innerText?.trim() || null,
      redId: (document.querySelector(sel.profileRedId)?.innerText?.trim() || "").replace(/^小红书号[：:]\s*/, "") || null,
    }), SELECTORS);
    live.nickname = extra.nickname;
    live.redId = extra.redId;
    await setCachedAccount({ profileUrl: live.profileUrl, nickname: live.nickname, redId: live.redId });
  }

  const quota = await getQuotaReport();
  const archive = await getArchiveStats();

  const nextSteps = [];
  if (!live.loggedIn) {
    nextSteps.push("检测到未登录小红书：请运行 `node scripts/xhs.mjs hand-off` 并在 ego-browser 中扫码登录。");
  } else if (quota.circuitBreakerActive) {
    nextSteps.push(`风控熔断器激活中（剩余 ${quota.circuitBreakerRemainSec}s）：请人工确认账号正常后再运行 reset-breaker。`);
  } else {
    nextSteps.push(`账号 ${live.nickname || "(已登录)"} 就绪！当前安全档位: ${quota.profile}，今日陌生人首条私信额度 ${quota.quotas.dm_cold.used24h}/${quota.quotas.dm_cold.limit24h}。`);
    if (live.unreadDmCount > 0) {
      nextSteps.push(`当前有 ${live.unreadDmCount} 条未读私信，可运行 \`node scripts/xhs.mjs dm-list --unread-only --limit 15\` 温和查看（不消红点）。`);
    }
    nextSteps.push("如需调整账号风控档位（new/normal/mature）或开启自动下载防删帖原图，运行 `node scripts/xhs.mjs config --profile normal --auto-save-images true`。");
  }

  return {
    ok: true,
    ready: Boolean(live.loggedIn && !quota.circuitBreakerActive),
    live,
    archive,
    policy: {
      profile: quota.profile,
      autoSaveImages: quota.autoSaveImages,
      requireHumanConfirm: quota.requireHumanConfirm,
      configFile: quota.configFile,
    },
    circuitBreakerActive: quota.circuitBreakerActive,
    dmColdQuota: quota.quotas.dm_cold,
    nextSteps,
  };
}

export async function cmdWarmup({ task, page, args }) {
  const check = await preflightRead("warmup", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  const durationSec = Math.min(90, Math.max(12, Number(args.seconds || 20)));
  await gotoSafely(task, page, siteUrl("/explore"), { matchPrefix: true });
  const endAt = Date.now() + durationSec * 1000;
  let scrolls = 0;
  let openedNotes = 0;

  while (Date.now() < endAt) {
    await humanScroll(page, Math.round(480 + Math.random() * 520), { label: "browse explore feed" });
    scrolls++;
    await humanPause(1200, 2400);

    if (openedNotes === 0 && Date.now() + 6500 < endAt && Math.random() < 0.75) {
      const hasCard = await page.evaluate(
        (sel) => document.querySelectorAll(sel).length,
        `${SELECTORS.noteCard} ${SELECTORS.noteCardCover}`
      );
      if (hasCard > 0) {
        const idx = Math.floor(Math.random() * Math.min(hasCard, 6));
        await page.click(`${SELECTORS.noteCard} ${SELECTORS.noteCardCover} >> nth=${idx}`);
        await humanPause(1100, 1900);
        await assertSafePage(task, page);
        await readingDwell(150);
        await page.keyboard.press("Escape");
        await humanPause(700, 1400);
        openedNotes++;
      }
    }
  }
  await recordAction("warmup", { meta: { durationSec, scrolls, openedNotes } });
  return { ok: true, scrolls, openedNotes, warnings: check.warnings, message: "已完成自然拟人化浏览预热。" };
}

export async function cmdFeed({ task, page, args }) {
  const channel = (args.channel || "推荐").trim();
  const limit = Math.min(30, Math.max(1, Number(args.limit || 15)));

  const check = await preflightRead("feed", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  await gotoSafely(task, page, siteUrl("/explore"), { matchPrefix: true });

  if (channel) {
    const needSwitch = await page.evaluate(
      ({ sel, ch }) => {
        const el = [...document.querySelectorAll(sel.exploreChannel)].find(
          (n) => (n.innerText || "").trim() === ch && n.offsetParent !== null
        );
        if (!el || el.classList.contains("active")) return false;
        el.setAttribute("data-xhs-tkm-ch", "1");
        return true;
      },
      { sel: SELECTORS, ch: channel }
    );
    if (needSwitch) {
      try {
        await humanMoveAndClick(page, SELECTORS.markerChannelSelected, `switch channel ${channel}`);
        await humanPause(900, 1600);
        await assertSafePage(task, page);
      } finally {
        await page.evaluate((sel) => document.querySelectorAll(sel.markerChannel).forEach((e) => e.removeAttribute("data-xhs-tkm-ch")), SELECTORS).catch(() => {});
      }
    }
  }

  if (limit > 12) {
    await humanScroll(page, 850, { label: "scroll explore feed" });
    await humanPause(800, 1400);
  }

  const items = await extractNoteCards(page, limit, "pc_feed");
  const rawCardCount = await page
    .evaluate((sel) => document.querySelectorAll(sel.noteCard).length, SELECTORS)
    .catch(() => 0);
  const pagination = buildListPagination({
    loadedCount: items.length,
    totalSeen: Number.isFinite(Number(rawCardCount)) ? Number(rawCardCount) : 0,
    limit,
  });
  await recordAction("feed", { meta: { channel, count: items.length } });
  return { ok: true, channel, count: items.length, pagination, warnings: check.warnings, items };
}

/**
 * Strict URL verification for search results so cmdSearch NEVER silently returns
 * /explore homepage cards as a false-positive search result (P0-2).
 */
export function isSearchResultUrlMatched(urlStr, expectedKeyword) {
  try {
    const u = new URL(String(urlStr || ""));
    if (!u.pathname.includes("/search_result")) return false;
    const actual = (u.searchParams.get("keyword") || "").replace(/\s+/g, " ").trim().toLowerCase();
    const expected = String(expectedKeyword || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!expected) return true;
    return actual === expected;
  } catch {
    return false;
  }
}

export async function cmdSearch({ task, page, args }) {
  const keyword = (args.keyword || "").trim();
  if (!keyword) throw new Error("缺少必需参数 --keyword");
  const limit = Math.min(30, Math.max(1, Number(args.limit || 10)));
  const noteType = (args.type || "全部").trim();
  const sort = (args.sort || "").trim();
  const time = (args.time || "").trim();
  const scope = (args.scope || "").trim();
  const distance = (args.distance || "").trim();

  const check = await preflightRead("search", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  const curUrl = await page.url().catch(() => "");
  const hasSearchBox = isAllowedSiteUrl(curUrl)
    ? await page.evaluate((sel) => !!document.querySelector(sel.searchInput), SELECTORS).catch(() => false)
    : false;
  if (!hasSearchBox) {
    await gotoSafely(task, page, siteUrl("/explore"), { matchPrefix: true });
  } else {
    await assertSafePage(task, page);
  }

  await humanMoveAndClick(page, SELECTORS.searchInput, "focus search box");
  await page.keyboard.press("ControlOrMeta+a");
  await humanPause(100, 220);
  await page.keyboard.press("Backspace");
  await humanPause(140, 300);

  await humanType(page, keyword);
  await humanPause(380, 750);

  const recommendedKeywords = await page.evaluate((sel) => {
    return [...document.querySelectorAll(sel.searchSugItem)]
      .slice(0, 10)
      .map((el) => (el.innerText || "").replace(/\s+/g, "").trim())
      .filter(Boolean);
  }, SELECTORS);

  await page.keyboard.press("Enter");
  // QA P2-5: Shorter initial Enter wait (3.5s) before smooth direct URL fallback — cuts 6.5s latency when SPA doesn't navigate
  await page.waitForURL("**/search_result**", { timeout: 3500 }).catch(() => {});
  await humanPause(700, 1100);

  // P0-2: Strictly verify we actually landed on /search_result with the matching keyword!
  // If Enter didn't trigger navigation (e.g. reused input from note detail page), navigate directly & re-verify.
  let landedUrl = await page.url().catch(() => "");
  const filterWarnings = [...check.warnings];
  if (!isSearchResultUrlMatched(landedUrl, keyword)) {
    const fallbackSearchUrl = siteUrl(`/search_result?keyword=${encodeURIComponent(keyword)}&source=web_search_result_notes`);
    await gotoSafely(task, page, fallbackSearchUrl, { matchPrefix: false });
    await page.waitForSelector(`${SELECTORS.noteCard}, ${SELECTORS.userSearchCard}, ${SELECTORS.exploreEmptyContainer}`, { timeout: 10000 }).catch(() => {});
    await humanPause(900, 1500);
    landedUrl = await page.url().catch(() => "");
    if (!isSearchResultUrlMatched(landedUrl, keyword)) {
      return {
        ok: false,
        code: "SEARCH_NAVIGATION_FAILED",
        keyword,
        landedUrl,
        reason: `搜索未能成功进入目标结果页（当前 URL: ${landedUrl}），已拒绝返回非搜索结果页内容（防止误把首页推荐流当搜索结果）。`,
      };
    }
    filterWarnings.push("搜索框回车未触发跳转，已自动通过搜索结果页 URL 兜底加载并校验关键词一致");
  }
  await assertSafePage(task, page);

  if (noteType && noteType !== "全部") {
    const clicked = await page.evaluate(
      ({ sel, t }) => {
        const el = [...document.querySelectorAll(sel.searchChannelTab)].find((n) => (n.innerText || "").trim() === t);
        if (el) {
          el.click();
          return true;
        }
        return false;
      },
      { sel: SELECTORS, t: noteType }
    );
    if (clicked) {
      await humanPause(1100, 1800);
      await assertSafePage(task, page);
    }
  }

  const appliedFilters = {};

  const isFilterPanelOpen = async () =>
    await page.evaluate((sel) => {
      const p = document.querySelector(sel.searchFilterPanel);
      if (!p) return false;
      const r = p.getBoundingClientRect();
      return r.width > 50 && r.height > 50;
    }, SELECTORS);

  // P0-3: Wait for div.filter safely; degrade with warning instead of crashing whole search if absent!
  const ensureFilterPanelOpen = async () => {
    if (await isFilterPanelOpen()) return true;
    const triggerReady = await page.waitForSelector(SELECTORS.searchFilterTrigger, { timeout: 3500 }).catch(() => null);
    const triggerVisible = triggerReady
      ? await page.evaluate((sel) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }, SELECTORS.searchFilterTrigger).catch(() => false)
      : false;
    if (!triggerVisible) return false;

    try {
      await humanHover(page, SELECTORS.searchFilterTrigger, "open search filter panel");
      await humanPause(350, 650);
      if (!(await isFilterPanelOpen())) {
        await page.click(SELECTORS.searchFilterTrigger);
        await humanPause(400, 750);
      }
      return await isFilterPanelOpen();
    } catch {
      return false;
    }
  };

  if (noteType !== "用户" && (sort || time || scope || distance)) {
    const filterPlan = [
      { group: "排序依据", val: sort, key: "sort" },
      { group: "发布时间", val: time, key: "time" },
      { group: "搜索范围", val: scope, key: "scope" },
      { group: "位置距离", val: distance, key: "distance" },
    ].filter((f) => f.val);

    let filterTriggerMissing = false;
    for (const f of filterPlan) {
      const opened = await ensureFilterPanelOpen();
      if (!opened) {
        filterTriggerMissing = true;
        appliedFilters[f.key] = false;
        continue;
      }
      const clicked = await page.evaluate(
        ({ sel, groupName, tagVal }) => {
          const panel = document.querySelector(sel.searchFilterPanel);
          if (!panel) return false;
          const grp = [...panel.querySelectorAll(sel.searchFilterGroup)].find((g) => (g.innerText || "").includes(groupName));
          if (!grp) return false;
          const target = [...grp.querySelectorAll(sel.searchFilterTag)].find((t) => {
            const txt = (t.innerText || "").trim();
            return txt === tagVal || txt.split("\n")[0]?.trim() === tagVal;
          });
          if (!target) return false;
          target.click();
          return true;
        },
        { sel: SELECTORS, groupName: f.group, tagVal: f.val }
      );

      if (!clicked) {
        filterWarnings.push(`未在筛选面板中找到 [${f.group}=${f.val}]`);
        appliedFilters[f.key] = false;
        continue;
      }

      await humanPause(1100, 1800);
      // True verification: re-open panel if auto-closed so we actually verify `.active` class!
      await ensureFilterPanelOpen();
      const isActive = await page.evaluate(
        ({ sel, groupName, tagVal }) => {
          const panel = document.querySelector(sel.searchFilterPanel);
          if (!panel) return false;
          const grp = [...panel.querySelectorAll(sel.searchFilterGroup)].find((g) => (g.innerText || "").includes(groupName));
          if (!grp) return false;
          const target = [...grp.querySelectorAll(sel.searchFilterTag)].find((t) => {
            const txt = (t.innerText || "").trim();
            return txt === tagVal || txt.split("\n")[0]?.trim() === tagVal;
          });
          return Boolean(target?.classList.contains("active"));
        },
        { sel: SELECTORS, groupName: f.group, tagVal: f.val }
      );

      if (isActive) {
        appliedFilters[f.key] = f.val;
      } else {
        filterWarnings.push(`筛选条件 [${f.group}=${f.val}] 未呈现激活状态，结果可能未严格过滤`);
        appliedFilters[f.key] = false;
      }
    }
    if (filterTriggerMissing) {
      filterWarnings.push("当前搜索结果页未检测到筛选栏触发器（div.filter），已降级保留默认排序结果");
    }

    await page.evaluate((sel) => {
      const panel = document.querySelector(sel.searchFilterPanel);
      const closeBtn = panel && [...panel.querySelectorAll("span, div, button")].find((n) => (n.innerText || "").trim() === "收起");
      if (closeBtn) closeBtn.click();
    }, SELECTORS);
    await page.mouse.move(180, 300);
    await humanPause(700, 1200);
    await assertSafePage(task, page);
  }

  if (noteType === "用户") {
    const users = await page.evaluate(
      ({ sel, lim, origin }) => {
        return [...document.querySelectorAll(sel.userSearchCard)].slice(0, lim).map((el, idx) => {
          const href = el.querySelector("a")?.getAttribute("href") || "";
          const rawText = (el.innerText || "").trim();
          const lines = rawText.split("\n").map((s) => s.trim()).filter(Boolean);
          const uidMatch = href.match(/\/user\/profile\/([a-f0-9]+)/i);
          return {
            index: idx,
            userId: uidMatch?.[1] || "",
            name: lines[0] || "",
            redId: rawText.match(/小红书号[：:]\s*([^\s\n]+)/)?.[1] || "",
            fans: rawText.match(/粉丝[・·]\s*([^\s\n]+)/)?.[1] || "",
            notes: rawText.match(/笔记[・·]\s*([^\s\n]+)/)?.[1] || "",
            followStatus: el.querySelector("button")?.innerText?.trim() || "",
            profileUrl: href ? new URL(href, origin).href : "",
          };
        });
      },
      { sel: SELECTORS, lim: limit, origin: siteOrigin() }
    );
    const rawUserCount = await page
      .evaluate((sel) => document.querySelectorAll(sel.userSearchCard).length, SELECTORS)
      .catch(() => 0);
    const pagination = buildListPagination({
      loadedCount: users.length,
      totalSeen: Number.isFinite(Number(rawUserCount)) ? Number(rawUserCount) : 0,
      limit,
    });
    // P2-2b: Cache discovered user redIds locally for zero-cost hydration in read-note & dm-read
    for (const u of users) {
      if (u.userId || u.redId) {
        await upsertUserCache({ userId: u.userId, nickname: u.name, redId: u.redId, profileUrl: u.profileUrl });
      }
    }
    await recordAction("search", { meta: { keyword, noteType, count: users.length } });
    return {
      ok: true,
      keyword,
      noteType,
      recommendedKeywords,
      count: users.length,
      pagination,
      warnings: filterWarnings,
      users,
    };
  }

  // QA P2-2: Detect empty-search state so platform "猜你喜欢" bottom recommendations are NOT misreported as search hits!
  const isEmptySearch = await page.evaluate((sel) => {
    const emptyEl = document.querySelector(sel.exploreEmptyState);
    if (emptyEl && emptyEl.getBoundingClientRect().height > 20) return true;
    const headText = (document.body?.innerText || "").slice(0, 1200);
    return /没有找到相关笔记|未找到相关内容|换个关键词试试|暂无相关结果/.test(headText);
  }, SELECTORS);
  if (isEmptySearch) {
    filterWarnings.push(`未找到与「${keyword}」匹配的笔记（已过滤页面底部“猜你喜欢”推荐流）`);
    await recordAction("search", { meta: { keyword, noteType, appliedFilters, count: 0, emptyResult: true } });
    return {
      ok: true,
      keyword,
      noteType,
      emptyResult: true,
      appliedFilters,
      recommendedKeywords,
      count: 0,
      pagination: buildPagination({ cursor: null, hasMore: false, loadedCount: 0, truncated: false }),
      warnings: filterWarnings,
      items: [],
    };
  }

  if (limit > 12) {
    await humanScroll(page, 850, { label: "scroll search results" });
    await humanPause(900, 1500);
  }
  const items = await extractNoteCards(page, limit, "pc_search");
  const rawCardCount = await page
    .evaluate((sel) => document.querySelectorAll(sel.noteCard).length, SELECTORS)
    .catch(() => 0);
  const pagination = buildListPagination({
    loadedCount: items.length,
    totalSeen: Number.isFinite(Number(rawCardCount)) ? Number(rawCardCount) : 0,
    limit,
  });

  await recordAction("search", { meta: { keyword, noteType, appliedFilters, count: items.length } });
  return {
    ok: true,
    keyword,
    noteType,
    appliedFilters,
    recommendedKeywords,
    count: items.length,
    pagination,
    warnings: filterWarnings,
    items,
  };
}

/**
 * Read the first-screen note state already embedded in the page (0 network requests).
 * Only note.noteDetailMap is returned; JSON-cloned inside the page so reactive values
 * stay serializable. Missing/broken state returns { available:false } without throwing.
 */
async function readInitialNoteState(page) {
  try {
    return await page.evaluate(() => {
      const root = window.__INITIAL_STATE__;
      if (root === undefined || root === null) return { available: false, noteDetailMap: null };
      const map = root?.note?.noteDetailMap;
      if (!map || typeof map !== "object" || Array.isArray(map)) return { available: true, noteDetailMap: null };
      try {
        return { available: true, noteDetailMap: JSON.parse(JSON.stringify(map)) };
      } catch {
        return { available: true, noteDetailMap: null };
      }
    });
  } catch {
    return { available: false, noteDetailMap: null };
  }
}

export async function cmdReadNote({ task, page, args }) {
  const url = (args.url || "").trim();
  if (!url) throw new Error("缺少必需参数 --url（须含 xsec_token，来自 feed/search）");

  const speedCheck = validateScrollSpeed(args.scrollSpeed);
  if (!speedCheck.ok) return { ok: false, blocked: true, code: speedCheck.code, reason: speedCheck.reason };
  const limitCheck = parseCommentLimit(args.commentLimit ?? args.maxComments, 20);
  if (!limitCheck.ok) return { ok: false, blocked: true, code: limitCheck.code, reason: limitCheck.reason };
  const replyLimitCheck = parseReplyLimit(args.replyLimit, 10);
  if (!replyLimitCheck.ok) {
    return { ok: false, blocked: true, code: replyLimitCheck.code, reason: replyLimitCheck.reason };
  }
  const maxComments = limitCheck.value;
  const replyLimit = replyLimitCheck.value;
  const scrollRatio = speedCheck.ratio;
  const loadMore = Boolean(args.loadMore);
  const loadAllComments = Boolean(args.loadAllComments) || loadMore;
  const expandReplies = Boolean(args.expandReplies);
  const clickMoreReplies = Boolean(args.clickMoreReplies) || expandReplies;
  const policy = await loadPolicy();
  const shouldSaveImages = args.saveImages !== undefined ? Boolean(args.saveImages) : Boolean(policy.autoSaveImages);
  const shouldArchive = !args.noArchive;

  const check = await preflightRead("read_note", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  // Navigate; if the live note was DELETED (404), seamlessly fall back to our local anti-deletion archive!
  try {
    await gotoSafely(task, page, url);
  } catch (err) {
    if (err?.code === "NOTE_UNAVAILABLE_404") {
      const archived = await loadNoteArchive(url);
      if (archived) {
        const archivedComments = Array.isArray(archived.comments) ? archived.comments : [];
        return {
          ok: true,
          fromArchive: true,
          liveStatus: "DELETED_ON_XHS",
          noteId: archived.noteId,
          archivedAt: archived.archivedAt,
          lastUpdatedAt: archived.lastUpdatedAt,
          note: archived.note,
          comments: archived.comments,
          pagination: buildPagination({
            cursor: archived.commentsPagination?.cursor ?? null,
            hasMore: Boolean(archived.commentsPagination?.hasMore),
            loadedCount: archivedComments.length,
            truncated: false,
          }),
          ...(archived.commentsPagination !== undefined ? { commentsPagination: archived.commentsPagination } : {}),
          ...(archived.stateEnriched !== undefined ? { stateEnriched: archived.stateEnriched } : {}),
          ...(archived.stateContract !== undefined ? { stateContract: archived.stateContract } : {}),
          localImages: archived.localImages || [],
          archiveFiles: { jsonPath: archived.jsonPath, mdPath: archived.mdPath },
          message: "该笔记在小红书线上已被删除或链接失效，已自动为你恢复本地防删帖归档快照！",
        };
      }
    }
    throw err;
  }

  await page.waitForSelector(SELECTORS.noteContainer, { timeout: 12000 }).catch(() => {});

  const base = await page.evaluate(({ sel, origin }) => {
    const c = document.querySelector(sel.noteContainer) || document;
    const title = c.querySelector(sel.noteTitle)?.innerText?.trim() || "";
    const desc = c.querySelector(sel.noteDesc)?.innerText?.trim() || "";
    const tags = [...c.querySelectorAll(sel.noteHashTags)]
      .map((a) => (a.innerText || "").trim())
      .filter((t) => t.startsWith("#"));
    const authorName = c.querySelector(sel.noteAuthorName)?.innerText?.trim() || "";
    const authorHref = c.querySelector(sel.noteAuthorLink)?.getAttribute("href") || "";

    const normCount = (v) => {
      const s = (v || "").trim();
      return !s || s === "赞" || s === "收藏" || s === "评论" ? "0" : s;
    };

    const likeCount = normCount(c.querySelector(sel.likeCount)?.innerText);
    const likeUseHref = c.querySelector(sel.likeUse)?.getAttribute("href") || "";
    const liked = /#liked\b/i.test(likeUseHref);

    const collectCount = normCount(c.querySelector(sel.collectCount)?.innerText);
    const collectUseHref = c.querySelector(sel.collectUse)?.getAttribute("href") || "";
    const collected = /#collected\b/i.test(collectUseHref);

    const commentCount = normCount(c.querySelector(sel.chatCount)?.innerText);
    const followText = c.querySelector(sel.followBtn)?.innerText?.trim() || "";
    const dateText = c.querySelector(sel.noteDate)?.innerText?.trim() || "";

    const hasVideo = !!c.querySelector(sel.noteVideoPlayer);
    const imgSet = new Set();
    for (const img of [...c.querySelectorAll(sel.noteMediaSlides)]) {
      const src = (img.getAttribute("src") || "").replace(/^http:\/\//i, "https://");
      if (src.startsWith("https://") && !src.includes("avatar")) {
        imgSet.add(src);
      }
    }
    const imageUrls = [...imgSet];
    const mediaType = imageUrls.length > 1 ? "image" : hasVideo ? "video" : "image";
    const noteId = location.href.match(/\/(?:explore|discovery\/item)\/([a-f0-9]{24})/i)?.[1] || "";

    return {
      noteId,
      url: location.href,
      title,
      desc,
      tags,
      mediaType,
      imageCount: imageUrls.length,
      imageUrls,
      authorName,
      authorUrl: authorHref ? new URL(authorHref, origin).href : "",
      dateText,
      likeCount,
      liked,
      collectCount,
      collected,
      commentCount,
      followText,
    };
  }, { sel: SELECTORS, origin: siteOrigin() });

  const dwellMs = await readingDwell((base.title + base.desc).length);

  // Smart commentCount-aware loading: `--load-all-comments` scrolls to THE END (bounded by
  // comment-limit * 3 attempts) and optionally expands `.show-more` replies; legacy
  // --load-more / --expand-replies remain supported as aliases.
  const knownTotalComments = /^\d+$/.test(base.commentCount) ? Number(base.commentCount) : null;
  let hasMoreComments = false;
  let expandedCount = 0;
  let skippedReplies = 0;

  const countCommentNodes = async () => {
    const n = await page
      .evaluate((sel) => document.querySelectorAll(sel.commentItem).length, SELECTORS)
      .catch(() => 0);
    return Number.isFinite(Number(n)) ? Number(n) : 0;
  };
  const isCommentsEnd = async () => {
    try {
      return Boolean(
        await page.evaluate((sel) => {
          const el = document.querySelector(sel.exploreCommentsEnd);
          const txt = ((el && el.innerText) || "").toUpperCase().replace(/\s+/g, "");
          return txt.includes("THEEND") || txt.includes("暂无更多");
        }, SELECTORS)
      );
    } catch {
      return false;
    }
  };
  const scrollComments = async (delta) => {
    await page.evaluate(
      ({ sel, dy }) => {
        const scroller = document.querySelector(sel.noteScroller) || document.querySelector(sel.noteCommentsFallbackScroller);
        if (scroller) scroller.scrollBy({ top: dy, behavior: "smooth" });
      },
      { sel: SELECTORS, dy: delta }
    );
  };
  const expandRepliesPass = async (maxChecks = 6) => {
    let clicked = 0;
    let skipped = 0;
    for (let i = 0; i < maxChecks; i++) {
      const res = await page
        .evaluate(
          ({ sel, threshold }) => {
            const buttons = [...document.querySelectorAll(sel.commentShowMore)].filter(
              (el) => el.offsetParent !== null && !el.hasAttribute("data-xhs-tkm-rskip")
            );
            for (const btn of buttons) {
              const text = (btn.innerText || "").trim();
              const m = text.match(/展开\s*(\d+)\s*条回复/);
              if (!/^展开\s*(\d+\s*条|更多)回复$/.test(text) && !m) continue;
              if (m && Number(m[1]) > threshold) {
                btn.setAttribute("data-xhs-tkm-rskip", "1");
                return { action: "skip" };
              }
              btn.scrollIntoView({ behavior: "smooth", block: "center" });
              btn.click();
              return { action: "click" };
            }
            return { action: "none" };
          },
          { sel: SELECTORS, threshold: replyLimit }
        )
        .catch(() => null);
      if (!res || res.action === "none") break;
      if (res.action === "skip") {
        skipped++;
        continue;
      }
      clicked++;
      await humanPause(650, 1200);
    }
    return { clicked, skipped };
  };
  const scrollPause = async () => {
    if (speedCheck.speed === "fast") await humanPause(350, 650);
    else if (speedCheck.speed === "slow") await humanPause(800, 1300);
    else await humanPause(550, 1000);
  };
  const scrollDelta = Math.round(800 * scrollRatio);

  if (loadAllComments && maxComments > 0) {
    const maxAttempts = Math.min(120, Math.max(6, maxComments * 3));
    let prevCount = await countCommentNodes();
    let stagnant = 0;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (await isCommentsEnd()) {
        if (clickMoreReplies) {
          const res = await expandRepliesPass(6);
          expandedCount += res.clicked;
          skippedReplies += res.skipped;
          if (res.clicked > 0) continue;
        }
        break;
      }
      if (clickMoreReplies && attempt % 3 === 0) {
        const res = await expandRepliesPass(6);
        expandedCount += res.clicked;
        skippedReplies += res.skipped;
      }
      const curCount = await countCommentNodes();
      if (curCount >= maxComments) {
        hasMoreComments = true;
        break;
      }
      if (knownTotalComments !== null && curCount >= knownTotalComments) break;
      if (curCount === prevCount) {
        stagnant++;
        if (stagnant >= 10) break;
      } else {
        stagnant = 0;
        prevCount = curCount;
      }
      await scrollComments(stagnant >= 5 ? scrollDelta * 2 : scrollDelta);
      await scrollPause();
    }
    if (clickMoreReplies) {
      const res = await expandRepliesPass(4);
      expandedCount += res.clicked;
      skippedReplies += res.skipped;
    }
  } else {
    const maxScrollRounds = loadMore ? 8 : maxComments > 5 ? 1 : 0;
    let staleCount = 0;
    let prevCommentCount = 0;
    for (let r = 0; r < maxScrollRounds; r++) {
      const curCount = await countCommentNodes();
      if (curCount >= maxComments) {
        hasMoreComments = true;
        break;
      }
      if (knownTotalComments !== null && curCount >= knownTotalComments) {
        break;
      }
      if (curCount === prevCommentCount && r > 0) {
        staleCount++;
        if (staleCount >= 2) break;
      } else {
        staleCount = 0;
      }
      prevCommentCount = curCount;
      await scrollComments(560);
      await humanPause(750, 1400);
    }
    if (clickMoreReplies) {
      const res = await expandRepliesPass(4);
      expandedCount += res.clicked;
      skippedReplies += res.skipped;
    }
  }
  await page
    .evaluate((sel) => document.querySelectorAll(sel.markerReplySkip).forEach((e) => e.removeAttribute("data-xhs-tkm-rskip")), SELECTORS)
    .catch(() => {});

  const totalLoadedComments = await countCommentNodes();
  if (totalLoadedComments > maxComments) hasMoreComments = true;

  const comments = await page.evaluate(
    ({ sel, lim, origin }) => {
      const splitDateIp = (raw) => {
        const s = (raw || "").trim();
        const m = s.match(/^((?:\d{4}-)?\d{2}-\d{2}|\d+\s*(?:分钟|小时|天)前|昨天\s*\d{2}:\d{2}|今天\s*\d{2}:\d{2}|刚刚)\s*(.*)$/);
        if (m) return { date: m[1].trim(), ipLocation: m[2].trim() };
        return { date: s, ipLocation: "" };
      };

      let currentParentId = null;
      return [...document.querySelectorAll(sel.commentItem)].slice(0, lim).map((el) => {
        const id = (el.id || "").replace(/^comment-/, "");
        const isSubComment = el.classList.contains("comment-item-sub");
        if (!isSubComment) currentParentId = id;
        const rawLikes = (el.querySelector(sel.commentLikes)?.innerText || "").trim();
        const likes = !rawLikes || rawLikes === "赞" ? "0" : rawLikes;
        const { date, ipLocation } = splitDateIp(el.querySelector(sel.commentDate)?.innerText);
        const isAuthor = !!el.querySelector(sel.commentAuthorTag)?.innerText?.includes("作者");
        const authorHref = el.querySelector(sel.commentAuthorLink)?.getAttribute("href") || "";
        const commentImgs = [...el.querySelectorAll(sel.commentImages)]
          .map((i) => (i.getAttribute("src") || "").replace(/^http:\/\//i, "https://"))
          .filter((s) => s.startsWith("https://"));

        return {
          id,
          isSubComment,
          ...(isSubComment && currentParentId ? { parentId: currentParentId } : {}),
          author: el.querySelector(sel.commentAuthorName)?.innerText?.trim() || "",
          ...(authorHref ? { authorUrl: new URL(authorHref, origin).href } : {}),
          isAuthor,
          content: el.querySelector(sel.commentBody)?.innerText?.trim() || "",
          ...(commentImgs.length ? { imageUrls: commentImgs } : {}),
          date,
          ipLocation,
          likes,
        };
      });
    },
    { sel: SELECTORS, lim: maxComments, origin: siteOrigin() }
  );

  // Local anti-deletion archiving + optional authenticated image download (beats expiring CDN signatures!)
  const maxImages = Math.min(30, Math.max(1, Number(args.maxImages || 18)));
  const noteWarnings = [...(check.warnings || [])];
  let localImages = [];
  let imageStats = { totalInNote: base.imageUrls.length, savedCount: 0, truncatedCount: 0 };
  const noteId = base.noteId || extractNoteIdFromUrl(url);
  if (shouldSaveImages && noteId && base.imageUrls.length > 0) {
    const truncatedCount = Math.max(0, base.imageUrls.length - maxImages);
    localImages = await downloadImagesViaPage(page, base.imageUrls, `note_${noteId}`, maxImages);
    imageStats = { totalInNote: base.imageUrls.length, savedCount: localImages.length, truncatedCount };
    if (truncatedCount > 0) {
      noteWarnings.push(`笔记共有 ${base.imageUrls.length} 张图片，本次仅保存前 ${maxImages} 张（可通过 --max-images 调大上限）`);
    }
  }

  // P2-2b: Extract authorUserId & zero-cost hydrate cached redId if previously observed
  const authorUserId = base.authorUrl?.match(/\/user\/profile\/([a-f0-9]{24})/i)?.[1] || "";
  const cachedAuthor = await lookupCachedUser({ userId: authorUserId, nickname: base.authorName });
  const domEnrichedNote = {
    ...base,
    ...(authorUserId ? { authorUserId } : {}),
    ...(cachedAuthor?.redId ? { authorRedId: cachedAuthor.redId } : {}),
  };

  // v3.5: enrich with state already embedded in the page (no extra network requests).
  const stateProbe = await readInitialNoteState(page);
  const stateResult = buildStateEnrichment({
    note: domEnrichedNote,
    comments,
    stateProbe,
    noteId: noteId || base.noteId || "",
  });
  noteWarnings.push(...stateResult.warnings);
  const enrichedNote = stateResult.note;
  const enrichedComments = stateResult.comments;

  const pagination = buildReadNotePagination({
    statePagination: stateResult.commentsPagination,
    loadedCount: enrichedComments.length,
    rawLoadedCount: totalLoadedComments,
    knownTotalComments,
    hasMoreComments,
  });

  let archive = null;
  if (shouldArchive && noteId) {
    archive = await saveNoteArchive({
      note: enrichedNote,
      comments: enrichedComments,
      localImages,
      stateEnriched: stateResult.stateEnriched,
      stateContract: stateResult.stateContract,
      commentsPagination: stateResult.commentsPagination,
    });
  }

  await recordAction("read_note", { meta: { noteId, title: base.title.slice(0, 40), comments: enrichedComments.length, savedImgs: localImages.length } });
  return {
    ok: true,
    fromArchive: false,
    dwellMs,
    expandedCount,
    skippedReplies,
    scrollSpeed: speedCheck.speed,
    hasMoreComments,
    pagination,
    warnings: noteWarnings,
    note: enrichedNote,
    comments: enrichedComments,
    commentsPagination: stateResult.commentsPagination,
    stateEnriched: stateResult.stateEnriched,
    stateContract: stateResult.stateContract,
    localImages,
    imageStats,
    archive,
  };
}

export async function cmdReadProfile({ task, page, args }) {
  const url = (args.url || "").trim();
  if (!url) throw new Error("缺少必需参数 --url");
  const limit = Math.min(30, Math.max(1, Number(args.limit || 12)));

  const check = await preflightRead("read_profile", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  await gotoSafely(task, page, url);

  const profile = await page.evaluate((sel) => {
    const userName = document.querySelector(sel.profileName)?.innerText?.trim() || "";
    const redId = (document.querySelector(sel.profileRedId)?.innerText?.trim() || "").replace(/^小红书号[：:]\s*/, "");
    const ipLocation = (document.querySelector(sel.profileIp)?.innerText?.trim() || "").replace(/^IP属地[：:]\s*/, "");
    const desc = document.querySelector(sel.profileDesc)?.innerText?.trim() || "";
    const followStatus = document.querySelector(sel.profileFollowBtn)?.innerText?.trim() || "";
    const canDm = !!document.querySelector(sel.profileImBtn);
    const userId = location.href.match(/\/user\/profile\/([a-f0-9]+)/i)?.[1] || "";

    const stats = { following: "", followers: "", likesAndCollects: "" };
    for (const el of [...document.querySelectorAll(sel.profileStatsItem)]) {
      const count = el.querySelector(sel.profileStatCount)?.innerText?.trim() || "";
      const label = el.querySelector(sel.profileStatLabel)?.innerText?.trim() || el.innerText || "";
      if (label.includes("关注")) stats.following = count;
      else if (label.includes("粉丝")) stats.followers = count;
      else if (label.includes("获赞")) stats.likesAndCollects = count;
    }

    return { url: location.href, userId, userName, redId, ipLocation, desc, followStatus, canDm, stats };
  }, SELECTORS);

  const notes = await extractNoteCards(page, limit, "pc_user", { tabIndex: 0 });
  if (profile.userId || profile.redId) {
    await upsertUserCache({
      userId: profile.userId,
      nickname: profile.userName,
      redId: profile.redId,
      profileUrl: profile.url,
    });
  }
  await recordAction("read_profile", { meta: { userId: profile.userId, userName: profile.userName } });
  return { ok: true, warnings: check.warnings, profile: { ...profile, notes } };
}

export async function cmdMyActivity({ task, page, args }) {
  const tab = (args.tab || "收藏").trim();
  const tabIndexMap = { 笔记: 0, 收藏: 1, 点赞: 2 };
  const tabIndex = tabIndexMap[tab] ?? 1;
  const limit = Math.min(30, Math.max(1, Number(args.limit || 15)));

  const check = await preflightRead("my_activity", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  // Fast path: reuse cached profileUrl (cuts latency by ~50% by skipping redundant /explore load!)
  let cached = await getCachedAccount();
  let profileUrl = cached?.profileUrl || null;
  if (!profileUrl) {
    await gotoSafely(task, page, siteUrl("/explore"), { matchPrefix: true });
    const sidebar = await readSidebarStatus(page);
    profileUrl = sidebar.profileUrl;
  }
  if (!profileUrl) throw new Error("未找到当前登录用户的个人主页链接，请确认已在 ego-browser 登录小红书。");

  await gotoSafely(task, page, profileUrl, { matchPrefix: true });

  const switched = await page.evaluate(
    ({ sel, targetTab }) => {
      const el = [...document.querySelectorAll(sel.ownProfileTab)].find((n) => (n.innerText || "").trim() === targetTab);
      if (!el || el.classList.contains("active")) return false;
      el.setAttribute("data-xhs-tkm-ptab", "1");
      return true;
    },
    { sel: SELECTORS, targetTab: tab }
  );
  if (switched) {
    try {
      await humanMoveAndClick(page, SELECTORS.markerProfileTabSelected, `switch profile tab ${tab}`);
      await humanPause(1000, 1700);
      await assertSafePage(task, page);
    } finally {
      await page.evaluate((sel) => document.querySelectorAll(sel.markerProfileTab).forEach((e) => e.removeAttribute("data-xhs-tkm-ptab")), SELECTORS).catch(() => {});
    }
  }

  const items = await extractNoteCards(page, limit, tab === "点赞" ? "pc_like" : "pc_collect", { tabIndex });
  await recordAction("my_activity", { meta: { tab, count: items.length } });
  return { ok: true, tab, count: items.length, warnings: check.warnings, items };
}

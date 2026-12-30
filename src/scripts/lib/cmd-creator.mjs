import fs from "node:fs/promises";
import path from "node:path";
import { SELECTORS, ARCHIVE_DIR, creatorUrl, humanConfirmRequired } from "./config.mjs";
import { preflightCheck, recordAction, appendAudit, loadPolicy } from "./risk-guard.mjs";
import {
  sleep,
  humanPause,
  humanMoveAndClick,
  humanType,
  readToastMessages,
  findErrorToast,
} from "./human-sim.mjs";
import { assertSafePage, gotoSafely, preflightRead, applyGlobalPacing } from "./browser-core.mjs";
import {
  classifyCreatorPublishOutcome,
  classifyCreatorEditOutcome,
  classifyCreatorVisibilityOutcome,
  isPublishRouteUrl,
  pollUntil,
} from "./write-verify.mjs";
import {
  validateCreatorPayload,
  validateCreatorDeleteArgs,
  validateCreatorListTab,
  validateCreatorAnalyticsRange,
  validateCreatorNoteId,
  validateCreatorTarget,
  normalizeVisibility,
  selectDraftTarget,
  draftStillPresent,
  formatAtUserTarget,
  DRY_RUN_PUBLIC_CONFIRMATION_MESSAGE,
  LIVE_PUBLIC_CONFIRMATION_MESSAGE,
  PUBLIC_CONFIRMED_WARNING,
  PUBLIC_CONFIRMED_LIVE_WARNING,
} from "./creator-validator.mjs";
import { evaluateCreatorDryRun, editPrecheckErrors } from "./creator-dry-run.mjs";
import { readJsonFile } from "./json-io.mjs";
import { ingestRemoteImages, cleanupMediaJobDir } from "./media-ingest.mjs";
import {
  startPassiveCapture,
  CREATOR_ANALYTICS_TARGET_KEYS,
  CREATOR_ANALYTICS_REQUIRED_KEYS,
  CREATOR_NOTE_STATS_TARGET_KEYS,
  CREATOR_NOTE_STATS_REQUIRED_KEYS,
  normalizeCreatorAnalyticsData,
  normalizeCreatorNoteStatsData,
  classifyCreatorPermissionPayload,
  classifyCreatorPermissionText,
  permissionBlockedResult,
} from "./cdp-capture.mjs";

/**
 * Parse the data-user attribute rendered on creator mention nodes:
 * `<a class="tiptap-at" data-user='{"userId":"...","nickname":"..."}'>@昵称</a>`.
 */
export function parseMentionUserAttr(attr) {
  if (typeof attr !== "string" || !attr.trim()) return null;
  try {
    const parsed = JSON.parse(attr);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const userId =
      typeof parsed.userId === "string" ? parsed.userId : typeof parsed.user_id === "string" ? parsed.user_id : null;
    const nickname =
      typeof parsed.nickname === "string"
        ? parsed.nickname
        : typeof parsed.nickName === "string"
          ? parsed.nickName
          : null;
    if (!userId && !nickname) return null;
    return { userId: userId || null, nickname: nickname || null };
  } catch {
    return null;
  }
}

/**
 * Candidate nickname match for mention autocomplete: exact (case-insensitive), or
 * prefix followed by a boundary separator (follower-count suffix). Ambiguous matches
 * are rejected so we never @ the wrong person.
 */
export function mentionTextMatches(candidate, name) {
  const c = String(candidate ?? "").trim().replace(/^@+/, "").trim();
  const n = String(name ?? "").trim().replace(/^@+/, "").trim();
  if (!c || !n) return false;
  if (c.toLowerCase() === n.toLowerCase()) return true;
  if (c.length > n.length && c.toLowerCase().startsWith(n.toLowerCase())) {
    const next = c.slice(n.length, n.length + 1);
    if ([" ", "\t", "\n", "·", "｜", "|", "("].includes(next)) return true;
  }
  return false;
}

/**
 * Verify a rendered mention node against the requested target. An explicit user_id
 * must match rendered identity attributes; missing/corrupt identity fails closed.
 */
export function mentionNodeMatches(node, target) {
  if (!node || typeof node !== "object" || !target) return false;
  const identity = node.dataUser ? parseMentionUserAttr(node.dataUser) : null;
  const nodeUserId = identity?.userId || node.dataUserId || node.dataAt || null;
  const nodeNickname = identity?.nickname || null;
  const nodeText = String(node.text ?? "").trim().replace(/^@+/, "").trim();
  if (target.userId) {
    if (!nodeUserId) return false;
    return String(nodeUserId).toLowerCase() === String(target.userId).toLowerCase();
  }
  if (target.nickname) {
    if (nodeNickname) return nodeNickname.trim().toLowerCase() === String(target.nickname).trim().toLowerCase();
    return mentionTextMatches(nodeText, target.nickname);
  }
  return false;
}

function creatorLogFile() {
  return path.join(ARCHIVE_DIR, "creator-notes.json");
}

/**
 * Classify an isolated card visibility label/attribute value into the canonical key.
 * Must receive ONLY the dedicated visibility label text or data attribute (never the
 * whole card/title/body); missing or unrecognized labels default conservatively to public.
 * The exact live DOM selector for the label node is pending live verification.
 */
export function classifyCardVisibility(labelText = "") {
  const s = String(labelText ?? "").trim();
  if (!s) return "public";
  const normalized = s.replace(/\s+/g, "").replace(/^(?:可见范围|权限|可见性|visibility)[：:]?/i, "");
  if (/^(?:仅自己可见|私密|私密可见|private)$/i.test(normalized)) return "private";
  if (/^(?:仅互关好友可见|互关好友可见|friends)$/i.test(normalized)) return "friends";
  if (/^(?:公开可见|公开|public)$/i.test(normalized)) return "public";
  // Unknown/ambiguous text defaults conservatively to public; never substring-scan whole cards.
  return "public";
}

export async function saveCreatorLocalRecord(entry) {
  try {
    await fs.mkdir(ARCHIVE_DIR, { recursive: true });
    const logFile = creatorLogFile();
    let list = [];
    try {
      list = await readJsonFile(logFile);
      if (!Array.isArray(list)) list = [];
    } catch {
      list = [];
    }
    list.unshift({ ts: new Date().toISOString(), ...entry });
    const tmp = `${logFile}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(list.slice(0, 200), null, 2), "utf8");
    await fs.rename(tmp, logFile);
  } catch {
    // Non-fatal backup write
  }
}

async function humanClickPoint(page, pt, label = "click creator control") {
  if (!pt) return false;
  const x = Math.round(pt.x + (Math.random() - 0.5) * Math.min(8, pt.w * 0.25));
  const y = Math.round(pt.y + (Math.random() - 0.5) * Math.min(6, pt.h * 0.25));
  await page.mouse.move(x, y);
  await humanPause(90, 210);
  await page.mouse.click(x, y, { label });
  await humanPause(260, 580);
  return true;
}

async function dismissFeatureGuide(page) {
  await page.evaluate((sel) => {
    const btn = document.querySelector(sel.creatorFeatureGuideBtn);
    if (btn && btn.getBoundingClientRect().width > 0) btn.click();
  }, SELECTORS);
}

/**
 * Click a button inside <xhs-publish-btn>'s Shadow DOM using real human coordinates.
 */
async function clickShadowPublishButton(page, targetText) {
  await page.evaluate((hostSel) => {
    const host = document.querySelector(hostSel);
    if (host) host.scrollIntoView({ behavior: "instant", block: "center" });
  }, SELECTORS.creatorPublishBtnHost);
  await humanPause(150, 280);

  const pt = await page.evaluate(
    ({ hostSel, btnSel, text }) => {
      const host = document.querySelector(hostSel);
      if (!host) return null;
      const root = host.shadowRoot || host;
      const btns = [...root.querySelectorAll(btnSel)];
      const match =
        btns.find((b) => (b.innerText || b.textContent || "").trim() === text) ||
        btns.find((b) => (b.innerText || b.textContent || "").trim().includes(text));
      if (!match) return null;
      const r = match.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      const disabled = Boolean(match.disabled || match.getAttribute("aria-disabled") === "true" || host.getAttribute(text.includes("暂存") ? "save-disabled" : "submit-disabled") === "true");
      return {
        x: Math.round(r.x + r.width / 2),
        y: Math.round(r.y + r.height / 2),
        w: r.width,
        h: r.height,
        disabled,
        actualText: (match.innerText || match.textContent || "").trim(),
      };
    },
    { hostSel: SELECTORS.creatorPublishBtnHost, btnSel: SELECTORS.creatorShadowButton, text: targetText }
  );

  if (!pt) {
    // Check host attributes for disabled state before using ego-browser closed-shadow-piercing role selector
    const hostState = await page.evaluate(
      ({ hostSel, isSave }) => {
        const host = document.querySelector(hostSel);
        if (!host) return { exists: false, disabled: false };
        return {
          exists: true,
          disabled: host.getAttribute(isSave ? "save-disabled" : "submit-disabled") === "true",
        };
      },
      { hostSel: SELECTORS.creatorPublishBtnHost, isSave: targetText.includes("暂存") }
    );
    if (hostState.exists && hostState.disabled) {
      return { ok: false, reason: `按钮「${targetText}」当前处于禁用状态（可能素材尚未上传完成或必填项为空）` };
    }
    try {
      await page.click(`loc=role:button[name="${targetText}"]`);
      await humanPause(400, 800);
      return { ok: true, method: "shadow_role_click", text: targetText };
    } catch {
      return { ok: false, reason: `未在发布页底部找到按钮「${targetText}」` };
    }
  }
  if (pt.disabled) {
    return { ok: false, reason: `按钮「${pt.actualText}」当前处于禁用状态（可能素材尚未上传完成或必填项为空）` };
  }
  await humanClickPoint(page, pt, `click ${targetText}`);
  return { ok: true, method: "shadow_mouse_click", text: pt.actualText };
}

/**
 * Move the caret to the end of the creator body editor and start a fresh tail
 * paragraph for @ mentions and # topics (shared by both so only one break is added).
 */
async function startEditorTail(page) {
  await page.evaluate((sel) => {
    const ed = document.querySelector(sel.creatorBodyEditor);
    if (!ed) return;
    ed.focus();
    const range = document.createRange();
    range.selectNodeContents(ed);
    range.collapse(false);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);
  }, SELECTORS);
  await humanPause(200, 420);
  await page.keyboard.press("Enter");
  await humanPause(200, 400);
}

async function readMentionNodes(page) {
  const raw = await page.evaluate((sel) => {
    return [...document.querySelectorAll(sel.creatorMentionNode)].map((el) => ({
      dataUser: el.getAttribute("data-user") || null,
      dataUserId: el.getAttribute("data-user-id") || null,
      dataAt: el.getAttribute("data-at") || null,
      text: (el.innerText || el.textContent || "").trim(),
    }));
  }, SELECTORS);
  return Array.isArray(raw) ? raw : [];
}

async function readMentionCandidates(page) {
  const raw = await page.evaluate((sel) => {
    const items = [...document.querySelectorAll(sel.creatorMentionItem)].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    return items.map((el) => {
      const r = el.getBoundingClientRect();
      const text = (el.innerText || "").trim();
      return {
        firstLine: (text.split("\n")[0] || "").trim(),
        x: Math.round(r.x + r.width / 2),
        y: Math.round(r.y + r.height / 2),
        w: r.width,
        h: r.height,
      };
    });
  }, SELECTORS);
  return Array.isArray(raw) ? raw : [];
}

/**
 * Insert @ mentions into the creator body editor. Each target is typed after `@`,
 * selected from the autocomplete popup, and verified by node count + rendered
 * identity (data-user JSON / data-user-id / nickname). Explicit user_id misses or
 * identity mismatches fail closed; nickname-only misses degrade to plain text with
 * a warning.
 */
async function insertMentionsInEditor(page, targets = []) {
  const results = [];
  const warnings = [];
  if (!Array.isArray(targets) || targets.length === 0) return { ok: true, results, warnings };

  for (const target of targets) {
    const query = target.nickname || target.userId;
    if (!query) continue;
    const attempts = target.nickname ? 1 : 3;
    let selected = false;
    let verifyFailure = null;

    for (let attempt = 0; attempt < attempts && !selected && !verifyFailure; attempt++) {
      if (attempt > 0) {
        const clearCount = String(query).length + 1;
        for (let i = 0; i < clearCount; i++) {
          await page.keyboard.press("Backspace");
          await sleep(15);
        }
        await humanPause(250, 420);
      }
      const beforeNodes = await readMentionNodes(page).catch(() => []);
      await page.keyboard.type("@", { delay: 60 });
      await humanPause(150, 280);
      await humanType(page, String(query));

      const maxPolls = target.nickname ? 24 : 27; // ~3.6s nickname / ~4s user_id search at 150ms
      let pt = null;
      for (let poll = 0; poll < maxPolls; poll++) {
        const candidates = await readMentionCandidates(page).catch(() => []);
        if (target.nickname) {
          const hit = candidates.find((c) => mentionTextMatches(c.firstLine, target.nickname));
          if (hit) {
            pt = hit;
            break;
          }
        } else if (candidates.length > 0) {
          pt = candidates[0];
          break;
        }
        await sleep(150);
      }
      if (!pt) continue;

      await humanClickPoint(page, pt, `select mention ${query}`);
      for (let poll = 0; poll < 12; poll++) {
        const afterNodes = await readMentionNodes(page).catch(() => []);
        if (afterNodes.length > beforeNodes.length) {
          if (afterNodes.length !== beforeNodes.length + 1) {
            verifyFailure = { code: "AT_USER_VERIFY_FAILED", reason: "编辑器插入的 @ 提及节点数量与预期不一致。" };
          } else if (!mentionNodeMatches(afterNodes[beforeNodes.length], target)) {
            verifyFailure = {
              code: "AT_USER_VERIFY_FAILED",
              reason: `插入的 @ 节点与请求用户不一致（期望 ${target.nickname || target.userId}）。`,
            };
          } else {
            selected = true;
          }
          break;
        }
        await sleep(100);
      }
      if (selected) {
        results.push({
          requested: target.raw || formatAtUserTarget(target),
          inserted: true,
          userId: target.userId || null,
          nickname: target.nickname || null,
          matchedBy: target.userId ? "user_id" : "nickname",
        });
        await page.keyboard.type(" ", { delay: 40 });
        await humanPause(120, 240);
      }
    }

    if (verifyFailure) {
      return { ok: false, code: verifyFailure.code, reason: verifyFailure.reason, results, warnings };
    }
    if (!selected) {
      if (target.userId) {
        return {
          ok: false,
          code: "AT_USER_NOT_FOUND",
          reason: `用 user_id[${target.userId}] 未能搜到候选用户，已中止发布（避免在正文中留下无效文本）。请改用 "昵称|user_id" 形式。`,
          results,
          warnings,
        };
      }
      // Nickname-only miss: leave plain text "@昵称" + trailing space and warn (never blocks publish).
      await page.keyboard.type(" ", { delay: 40 });
      results.push({
        requested: target.raw || target.nickname,
        inserted: false,
        fallbackText: true,
        userId: null,
        nickname: target.nickname || null,
      });
      warnings.push(`未找到同名用户 @${target.nickname}，已保留纯文本 @${target.nickname}`);
    }
  }
  return { ok: true, results, warnings };
}

/**
 * Insert #tags into Tiptap editor, waiting for #creator-editor-topic-container
 * and selecting the exact match before falling back to the top suggestion.
 */
async function insertTagsInEditor(page, tags = [], { startTail = true } = {}) {
  const inserted = [];
  if (!tags || tags.length === 0) return inserted;

  if (startTail) await startEditorTail(page);

  for (const tag of tags) {
    const clean = String(tag).replace(/^#+/, "").trim();
    if (!clean) continue;

    await page.keyboard.type("#", { delay: 75 });
    await humanPause(180, 360);
    await humanType(page, clean);

    // Wait up to 3.5s for topic autocomplete suggestions (first tag API response can be slightly slower)
    let clicked = false;
    try {
      await page.waitForSelector(SELECTORS.creatorTopicItem, { timeout: 3500 });
      await humanPause(250, 500);
      const itemPt = await page.evaluate(
        ({ sel, targetTag }) => {
          const items = [...document.querySelectorAll(sel.creatorTopicItem)].filter(
            (el) => el.getBoundingClientRect().width > 0
          );
          if (!items.length) return null;
          const exact = items.find((el) => {
            const firstLine = (el.innerText || "").trim().split("\n")[0].trim().replace(/^#/, "");
            return firstLine.toLowerCase() === targetTag.toLowerCase();
          });
          const pick = exact || items[0];
          const r = pick.getBoundingClientRect();
          return {
            x: Math.round(r.x + r.width / 2),
            y: Math.round(r.y + r.height / 2),
            w: r.width,
            h: r.height,
            matchedText: (pick.innerText || "").trim().split("\n")[0].trim(),
            exact: Boolean(exact),
          };
        },
        { sel: SELECTORS, targetTag: clean }
      );
      if (itemPt) {
        await humanClickPoint(page, itemPt, `select topic #${clean}`);
        inserted.push({ requested: clean, selected: itemPt.matchedText, exact: itemPt.exact });
        clicked = true;
      }
    } catch {
      // No suggestion popup appeared — finalize with space
    }

    if (!clicked) {
      await page.keyboard.press("Space");
      inserted.push({ requested: clean, selected: `#${clean}`, exact: false, fallbackText: true });
    }
    await humanPause(300, 620);
  }
  return inserted;
}

async function setVisibilityInEditor(page, targetLabel) {
  if (!targetLabel) return { applied: false };
  const current = await page.evaluate((sel) => {
    const el = document.querySelector(sel.creatorPermissionSelect);
    return el ? (el.innerText || "").trim() : "";
  }, SELECTORS);

  if (current.includes(targetLabel)) {
    return { applied: true, value: targetLabel, alreadySet: true };
  }

  await page.evaluate((sel) => {
    const el = document.querySelector(sel.creatorPermissionSelect);
    if (el) el.scrollIntoView({ behavior: "instant", block: "center" });
  }, SELECTORS);
  await humanPause(250, 420);

  const triggerPt = await page.evaluate((sel) => {
    const el = document.querySelector(sel.creatorPermissionSelect);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
  }, SELECTORS);

  if (!triggerPt) return { applied: false, reason: "未找到可见范围下拉框" };
  await humanClickPoint(page, triggerPt, "open visibility selector");
  await humanPause(450, 750);

  const optPt = await page.evaluate(
    ({ sel, label }) => {
      const opts = [...document.querySelectorAll(sel.creatorPermissionOption)].filter(
        (el) => el.getBoundingClientRect().width > 0
      );
      const hit = opts.find((el) => (el.innerText || "").trim().includes(label));
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
    },
    { sel: SELECTORS, label: targetLabel }
  );

  if (!optPt) {
    await page.keyboard.press("Escape").catch(() => {});
    return { applied: false, reason: `未在下拉列表中找到可见范围「${targetLabel}」` };
  }
  await humanClickPoint(page, optPt, `choose ${targetLabel}`);
  await humanPause(300, 550);

  const verified = await page.evaluate(
    ({ sel, label }) => {
      const el = document.querySelector(sel.creatorPermissionSelect);
      return Boolean(el && (el.innerText || "").includes(label));
    },
    { sel: SELECTORS, label: targetLabel }
  );
  return { applied: verified, value: targetLabel };
}

export async function setOriginalDeclaration(page, wantOriginal) {
  if (wantOriginal === undefined) return { applied: false };
  await page.evaluate((sel) => {
    const sw = document.querySelector(sel.creatorOriginalSwitch);
    if (sw) sw.scrollIntoView({ behavior: "instant", block: "center" });
  }, SELECTORS);
  await humanPause(200, 360);

  const state = await page.evaluate((sel) => {
    const sw = document.querySelector(sel.creatorOriginalSwitch);
    if (!sw) return null;
    const r = sw.getBoundingClientRect();
    return {
      checked: sw.className.includes("checked") && !sw.className.includes("unchecked"),
      x: Math.round(r.x + r.width / 2),
      y: Math.round(r.y + r.height / 2),
      w: r.width,
      h: r.height,
    };
  }, SELECTORS);
  if (!state) return { applied: false, reason: "未找到原创声明开关" };
  if (state.checked === Boolean(wantOriginal)) return { applied: true, value: state.checked, alreadySet: true };

  await humanPause(220, 420);
  await humanClickPoint(page, state, "toggle original declaration");
  await humanPause(450, 800);

  // If a confirmation checkbox/modal pops up for original declaration agreement, accept it naturally
  const agreePt = await page.evaluate((sel) => {
    const modals = [...document.querySelectorAll(sel.creatorModal)].filter((m) => m.getBoundingClientRect().width > 0);
    if (!modals.length) return null;
    const modal = modals[modals.length - 1];
    const cb = modal.querySelector(sel.creatorOriginalCheckbox);
    if (cb) cb.click();
    const btn = [...modal.querySelectorAll("button")].find((b) => /声明原创|确定|确认/.test((b.innerText || "").trim()));
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
  }, SELECTORS);
  if (agreePt) {
    await humanPause(250, 500);
    await humanClickPoint(page, agreePt, "confirm original declaration");
  }
  // Fail-closed: read the switch back after clicking; the requested state must be observable.
  await humanPause(250, 500);
  const verified = await page.evaluate((sel) => {
    const sw = document.querySelector(sel.creatorOriginalSwitch);
    if (!sw) return null;
    return sw.className.includes("checked") && !sw.className.includes("unchecked");
  }, SELECTORS);
  if (verified === Boolean(wantOriginal)) return { applied: true, value: verified };
  return {
    applied: false,
    value: verified,
    reason: `切换后回读原创声明状态为 ${verified === null ? "未知" : verified ? "已开启" : "未开启"}，与请求不一致`,
  };
}

export async function setContentDeclaration(page, targetLabel) {
  if (!targetLabel) return { applied: false };
  await page.evaluate((sel) => {
    const el = [...document.querySelectorAll(sel.creatorSelect)].find((x) =>
      /添加内容类型声明|笔记含AI合成内容|虚构演绎|内容包含营销广告|内容来源声明/.test(x.innerText || "")
    );
    if (el) el.scrollIntoView({ behavior: "instant", block: "center" });
  }, SELECTORS);
  await humanPause(250, 420);

  const triggerPt = await page.evaluate((sel) => {
    const el = [...document.querySelectorAll(sel.creatorSelect)].find((x) =>
      /添加内容类型声明|笔记含AI合成内容|虚构演绎|内容包含营销广告|内容来源声明/.test(x.innerText || "")
    );
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      currentText: (el.innerText || "").trim(),
      x: Math.round(r.x + r.width / 2),
      y: Math.round(r.y + r.height / 2),
      w: r.width,
      h: r.height,
    };
  }, SELECTORS);
  if (!triggerPt) return { applied: false, reason: "未找到内容类型声明下拉框" };
  if (triggerPt.currentText.includes(targetLabel)) return { applied: true, value: targetLabel, alreadySet: true };

  await humanClickPoint(page, triggerPt, "open content declaration dropdown");
  await humanPause(450, 750);

  const optPt = await page.evaluate(
    ({ sel, label }) => {
      const opts = [...document.querySelectorAll(sel.creatorDeclareOption)].filter(
        (el) => el.getBoundingClientRect().width > 0
      );
      const hit = opts.find((el) => (el.innerText || "").trim().includes(label));
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
    },
    { sel: SELECTORS, label: targetLabel }
  );

  if (!optPt) {
    await page.keyboard.press("Escape").catch(() => {});
    return { applied: false, reason: `未找到声明选项「${targetLabel}」` };
  }
  await humanClickPoint(page, optPt, `select declaration ${targetLabel}`);
  await humanPause(300, 550);
  // Fail-closed: verify the dropdown now shows the requested declaration before submit.
  const verified = await page.evaluate(({ sel, label }) => {
    const el = [...document.querySelectorAll(sel.creatorSelect)].find((x) =>
      /添加内容类型声明|笔记含AI合成内容|虚构演绎|内容包含营销广告|内容来源声明/.test(x.innerText || "")
    );
    return Boolean(el && (el.innerText || "").includes(label));
  }, { sel: SELECTORS, label: targetLabel });
  if (verified) return { applied: true, value: targetLabel };
  return { applied: false, value: targetLabel, reason: `选择后回读未看到内容声明「${targetLabel}」` };
}

async function setScheduleTimeInEditor(page, formattedTime) {
  if (!formattedTime) return { applied: false };
  await page.evaluate((sel) => {
    const sw = document.querySelector(sel.creatorScheduleSwitch);
    if (sw) sw.scrollIntoView({ behavior: "instant", block: "center" });
  }, SELECTORS);
  await humanPause(200, 360);

  const swPt = await page.evaluate((sel) => {
    const sw = document.querySelector(sel.creatorScheduleSwitch);
    if (!sw) return null;
    const r = sw.getBoundingClientRect();
    return {
      checked: sw.className.includes("checked") && !sw.className.includes("unchecked"),
      x: Math.round(r.x + r.width / 2),
      y: Math.round(r.y + r.height / 2),
      w: r.width,
      h: r.height,
    };
  }, SELECTORS);

  if (!swPt) return { applied: false, reason: "未找到定时发布开关" };
  if (!swPt.checked) {
    await humanPause(200, 400);
    await humanClickPoint(page, swPt, "enable scheduled publish");
    await humanPause(450, 800);
  }

  const inputPt = await page.evaluate((sel) => {
    const inp = document.querySelector(sel.creatorScheduleInput);
    if (!inp) return null;
    const r = inp.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
  }, SELECTORS);
  if (!inputPt) return { applied: false, reason: "未找到定时发布时间输入框" };

  await humanClickPoint(page, inputPt, "focus schedule datetime input");
  await page.keyboard.press("ControlOrMeta+A");
  await humanPause(80, 180);
  await page.keyboard.press("Backspace");
  await humanPause(120, 240);
  await page.keyboard.type(formattedTime, { delay: 55 });
  await humanPause(250, 450);
  await page.keyboard.press("Enter");
  await humanPause(350, 650);

  const actualValue = await page.evaluate((sel) => {
    const inp = document.querySelector(sel.creatorScheduleInput);
    return inp ? inp.value : "";
  }, SELECTORS);

  return { applied: actualValue.includes(formattedTime.slice(0, 13)), value: actualValue || formattedTime };
}

/**
 * 1. creator-publish: Publish image/video note OR save to Draft Box (--draft).
 */
export async function cmdCreatorPublish({ task, page, args, mediaOptions = {} }) {
  const dryRun = Boolean(args.dryRun);
  const collectAllErrors = dryRun && Boolean(args.allErrors);
  const policy = await loadPolicy();
  const requirePublicConfirmation = humanConfirmRequired(policy);

  let evaluated = null;
  let validated;
  if (collectAllErrors) {
    evaluated = await evaluateCreatorDryRun(args, { isEdit: false, requirePublicConfirmation });
    if (!evaluated.ok) return evaluated;
    validated = evaluated.validated;
  } else {
    validated = await validateCreatorPayload(args, {
      isEdit: false,
      allErrors: false,
      requirePublicConfirmation,
      confirmedPublic: Boolean(args.confirmedPublic),
      live: !dryRun,
    });
    if (!validated.ok) {
      return { ok: false, blocked: true, code: validated.code, reason: validated.reason };
    }
  }

  const { payload, warnings } = validated;
  const actionType = payload.draft
    ? "creator_draft"
    : payload.visibilityKey === "public"
      ? "creator_publish_public"
      : "creator_publish_private";

  const combinedText = `${payload.title || ""}\n${payload.content || ""}\n${(payload.tags || []).join(" ")}`.trim();
  let check;
  if (evaluated) {
    check = evaluated.check;
  } else {
    check = await preflightCheck(actionType, {
      text: combinedText || null,
      dryRun,
      forceContent: Boolean(args.allowSensitive),
      allowLong: true, // Notes have their own 40-weight title & 1000-char body rules, not DM chat length rules
      skipDuplicate: payload.draft, // Drafts should not be blocked by or pollute published dedup history
    });
    if (!check.allowed) {
      return {
        ok: false,
        blocked: true,
        dryRun,
        code: check.blockCode,
        reason: check.blockReason,
        waitSec: check.waitSec,
      };
    }
  }

  const allWarnings = [...warnings, ...(check.warnings || [])];

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      actionType,
      preview: {
        mode: payload.draft ? "save_draft" : "publish",
        mediaType: payload.mediaType,
        files: payload.files,
        fileCount: payload.files.length,
        remoteImages: payload.remoteImages,
        remoteImageCount: payload.remoteImages.length,
        title: payload.title || "",
        titleWeight: `${payload.titleWeight}/40`,
        contentLength: (payload.content || "").length,
        contentPreview: (payload.content || "").slice(0, 200),
        tags: payload.tags,
        atUsers: payload.atUsers.map(formatAtUserTarget),
        visibility: payload.visibility,
        schedule: payload.schedule,
        original: Boolean(payload.original),
        contentDeclare: payload.contentDeclare,
      },
      warnings: allWarnings,
      quota: check.quotaSnapshot,
      ...(collectAllErrors ? { errors: [] } : {}),
      message: "Dry-run 校验全部通过，未上传素材或提交发布。",
    };
  }

  await applyGlobalPacing(check);

  // Remote image URLs are SSRF-validated again per DNS answer + every redirect hop and
  // streamed into an isolated per-job temp dir; the dir is always removed in finally.
  let remoteIngestion = null;
  if (payload.remoteImages.length > 0) {
    remoteIngestion = await ingestRemoteImages(payload.remoteImages, mediaOptions);
    if (!remoteIngestion.ok) {
      return {
        ok: false,
        blocked: true,
        code: remoteIngestion.code,
        reason: remoteIngestion.reason,
        failedIndex: remoteIngestion.failedIndex ?? null,
        failedUrl: remoteIngestion.failedUrl ?? null,
        ...(remoteIngestion.blockedIp ? { blockedIp: remoteIngestion.blockedIp } : {}),
      };
    }
  }
  const uploadFiles = [...payload.files, ...((remoteIngestion?.files || []).map((f) => f.path))];
  const remoteDirToClean = remoteIngestion?.dir || null;

  try {
  const targetUrl = creatorUrl(`/publish/publish?from=homepage&target=${payload.mediaType}`);
  // Always load a fresh publish page so no stale editor state or open draft drawer persists across
  // commands; gotoSafely handles timeout tolerance, host allow-listing, fresh reload and risk checks.
  await gotoSafely(task, page, targetUrl, { requireLogin: true, forceReload: true });
  await humanPause(800, 1400);

  // Note: input.upload-input is visually hidden (0x0 / opacity:0), so wait for DOM attachment, NOT visibility!
  await page.waitForFunction(
    (sel) => Boolean(document.querySelector(sel)),
    SELECTORS.creatorUploadInput,
    { timeout: 15000 }
  );
  await humanPause(500, 1000);

  // Upload local files (plus downloaded remote images) via ego-browser native setInputFiles
  await page.setInputFiles(SELECTORS.creatorUploadInput, uploadFiles);

  // Wait for editor form to appear (videos may take longer to upload/parse)
  const editorTimeout = payload.mediaType === "video" ? 180000 : 30000;
  await page.waitForSelector(SELECTORS.creatorTitleInput, { timeout: editorTimeout });
  await humanPause(1200, 2200);
  await dismissFeatureGuide(page);
  await humanPause(300, 600);

  // Fill title
  if (payload.title) {
    await humanMoveAndClick(page, SELECTORS.creatorTitleInput, "focus note title input");
    await humanType(page, payload.title);
    await humanPause(450, 900);
  }

  // Fill body content
  if (payload.content) {
    await humanMoveAndClick(page, SELECTORS.creatorBodyEditor, "focus note body editor");
    await humanType(page, payload.content);
    await humanPause(500, 1000);
  }

  // Insert @ mentions then #tags at the editor tail (shared paragraph break).
  let mentionResults = [];
  let tagResults;
  if (payload.atUsers.length > 0) {
    await startEditorTail(page);
    const mentionRes = await insertMentionsInEditor(page, payload.atUsers);
    if (!mentionRes.ok) {
      return {
        ok: false,
        blocked: true,
        code: mentionRes.code,
        reason: mentionRes.reason,
        atUsers: mentionRes.results,
        appliedSettings: {},
      };
    }
    mentionResults = mentionRes.results;
    allWarnings.push(...mentionRes.warnings);
    tagResults = await insertTagsInEditor(page, payload.tags, { startTail: false });
  } else {
    tagResults = await insertTagsInEditor(page, payload.tags);
  }

  // Configure settings (original, AI/content declaration, visibility, schedule)
  const appliedSettings = {};
  if (payload.original !== undefined) {
    appliedSettings.original = await setOriginalDeclaration(page, payload.original);
    if (!appliedSettings.original.applied) {
      // Fail-closed: never publish with a different original-declaration state than requested.
      return {
        ok: false,
        blocked: true,
        code: "ORIGINAL_DECLARATION_SET_FAILED",
        reason: `未能确认原创声明状态为「${payload.original ? "原创" : "非原创"}」，已中止提交！`,
        appliedSettings,
      };
    }
  }
  if (payload.contentDeclare) {
    appliedSettings.contentDeclare = await setContentDeclaration(page, payload.contentDeclare);
    if (!appliedSettings.contentDeclare.applied) {
      // Fail-closed: never publish without requested mandatory AIGC / content declaration!
      return {
        ok: false,
        blocked: true,
        code: "DECLARATION_SET_FAILED",
        reason: `未能成功勾选内容声明「${payload.contentDeclare}」，为避免触发未申报 AIGC/违规限流已中止提交！`,
        appliedSettings,
      };
    }
  }
  if (!payload.draft) {
    appliedSettings.visibility = await setVisibilityInEditor(page, payload.visibility);
    if (!appliedSettings.visibility.applied && payload.visibilityKey !== "public") {
      // CRITICAL SAFETY RAIL: Never accidentally publish publicly if setting private or friends failed!
      return {
        ok: false,
        blocked: true,
        code: "VISIBILITY_SET_FAILED",
        reason: `未能成功切换为「${payload.visibility}」，为防止误公开发布已立即中止提交！`,
        appliedSettings,
      };
    }
    if (payload.schedule) {
      appliedSettings.schedule = await setScheduleTimeInEditor(page, payload.schedule);
      if (!appliedSettings.schedule.applied) {
        // CRITICAL SAFETY RAIL (P0-2): Never publish immediately if scheduled time failed to apply!
        return {
          ok: false,
          blocked: true,
          code: "SCHEDULE_SET_FAILED",
          reason: `未能成功设置定时发布时间「${payload.schedule}」，为防止定时稿被立即发出已中止提交！`,
          appliedSettings,
        };
      }
    }
  }

  // Realistic human review pause before clicking submit
  await humanPause(1200, 2400);

  // Wait briefly for video upload/processing if video submit button is still disabled
  const targetBtnText = payload.draft ? "暂存离开" : payload.schedule ? "定时发布" : "发布";
  let submitRes = await clickShadowPublishButton(page, targetBtnText);
  if (!submitRes.ok && payload.schedule && appliedSettings.schedule?.applied) {
    // Only allow button-label fallback if schedule switch+datetime were ALREADY verified applied!
    submitRes = await clickShadowPublishButton(page, "发布");
  }
  if (!submitRes.ok && payload.mediaType === "video") {
    // Wait up to 45s more for video transcode if button was disabled
    const deadline = Date.now() + 45000;
    while (!submitRes.ok && Date.now() < deadline) {
      await sleep(3000);
      submitRes = await clickShadowPublishButton(page, targetBtnText);
    }
  }
  if (!submitRes.ok) {
    return { ok: false, code: "SUBMIT_BUTTON_FAILED", reason: submitRes.reason, appliedSettings };
  }

  // Wait for toast or redirect confirmation
  await humanPause(2200, 3600);
  const toasts = await readToastMessages(page);
  let afterUrl = await page.url().catch(() => "");
  await assertSafePage(task, page, { requireLogin: true });

  const readPostState = async () =>
    await page.evaluate((sel) => ({
      bodySnippet: (document.body?.innerText || "").trim().slice(0, 400),
      returnedToUploadView: Boolean(document.querySelector(sel.creatorUploadInput)) && !document.querySelector(sel.creatorTitleInput),
    }), SELECTORS);
  let postState = await readPostState();
  let outcome = classifyCreatorPublishOutcome({
    draft: Boolean(payload.draft),
    afterUrl,
    toasts,
    bodySnippet: postState.bodySnippet,
    returnedToUploadView: postState.returnedToUploadView,
  });
  if (!outcome.ok && !outcome.errorToast && !payload.draft && outcome.stillOnPublishPage) {
    // Bounded redirect poll: success copy while still on /publish/publish is NOT proof of publish.
    const redirectPoll = await pollUntil(async () => await page.url().catch(() => ""), {
      attempts: 5,
      intervalMs: 350,
      isDone: (u) => !isPublishRouteUrl(u),
    });
    afterUrl = redirectPoll.value || afterUrl;
    postState = await readPostState();
    outcome = classifyCreatorPublishOutcome({
      draft: false,
      afterUrl,
      toasts,
      bodySnippet: postState.bodySnippet,
      returnedToUploadView: postState.returnedToUploadView,
    });
  }

  if (!outcome.ok) {
    return {
      ok: false,
      code: "PUBLISH_UNVERIFIED",
      ...(outcome.errorToast ? { errorToast: outcome.errorToast } : {}),
      reason: outcome.errorToast
        ? `提交后小红书返回提示「${outcome.errorToast}」，未确认成功（未扣减发帖配额）。`
        : outcome.stillOnPublishPage
          ? "提交后页面仍停留在 /publish/publish 未发生成功跳转，未确认发布成功（未扣减发帖配额）；请先用 creator-list 确认是否已生成笔记。"
          : "提交后未检测到成功跳转或成功提示，请先用 creator-list 确认是否已生成笔记再决定是否重试。",
      toasts: outcome.toasts,
      afterUrl,
      appliedSettings,
    };
  }
  const looksSucceeded = outcome.verified;

  // P0-1: Drafts pass text: null so they NEVER pollute 24h published anti-duplicate history!
  await recordAction(actionType, {
    text: payload.draft ? null : (combinedText || payload.title || null),
    meta: {
      mode: payload.draft ? "draft" : "publish",
      mediaType: payload.mediaType,
      visibility: payload.visibility,
      title: payload.title,
      contentDeclare: payload.contentDeclare,
    },
  });

  await saveCreatorLocalRecord({
    action: payload.draft ? "draft" : "publish",
    mediaType: payload.mediaType,
    title: payload.title || "",
    content: payload.content || "",
    tags: payload.tags,
    atUsers: payload.atUsers.map(formatAtUserTarget),
    visibility: payload.visibility,
    contentDeclare: payload.contentDeclare,
    schedule: payload.schedule,
    files: payload.files,
    remoteImages: payload.remoteImages,
  });

  return {
    ok: true,
    actionType,
    mode: payload.draft ? "save_draft" : "publish",
    verified: looksSucceeded,
    mediaType: payload.mediaType,
    title: payload.title || "",
    visibility: payload.visibility,
    contentDeclare: payload.contentDeclare,
    schedule: payload.schedule,
    tags: tagResults,
    atUsers: mentionResults,
    remoteImages: payload.remoteImages,
    appliedSettings,
    submitMethod: submitRes.method,
    toasts,
    afterUrl,
    warnings: allWarnings,
    message: payload.draft
      ? "已将笔记暂存至创作者中心草稿箱，可在草稿箱中复核或发布。"
      : `笔记已提交发布（可见范围：${payload.visibility}）。可用 creator-list 查看审核状态与 noteId。`,
  };
  } finally {
    if (remoteDirToClean) await cleanupMediaJobDir(remoteDirToClean);
  }
}

/**
 * Helper: Extract note cards on /new/note-manager.
 */
async function readNoteManagerCards(page, limit = 20) {
  return await page.evaluate(
    ({ sel, lim }) => {
      const cards = [...document.querySelectorAll(sel.creatorNoteCard)].slice(0, lim);
      return cards.map((card, idx) => {
        let noteId = null;
        try {
          const imp = JSON.parse(card.getAttribute("data-impression") || "{}");
          noteId = imp?.noteTarget?.value?.noteId || null;
        } catch {
          noteId = null;
        }
        const title = card.querySelector(sel.creatorNoteCardTitle)?.innerText?.trim() || "";
        const publishTime = card.querySelector(sel.creatorNoteCardTime)?.innerText?.trim() || "";
        const rawStats = [...card.querySelectorAll(sel.creatorNoteCardStat)].map((s) => (s.innerText || "").trim());
        const fullText = (card.innerText || "").trim();
        // Visibility comes only from the dedicated label/attribute, never from title/body text.
        const visEl = card.querySelector(sel.creatorNoteCardVisibility);
        const visLabel = String(
          (visEl && (visEl.getAttribute("data-visibility") || visEl.innerText || visEl.textContent)) ||
            card.getAttribute("data-visibility") ||
            card.getAttribute("data-note-visibility") ||
            ""
        ).trim();
        let visibility = "公开可见";
        if (visLabel.includes("仅自己可见") || visLabel.includes("私密")) visibility = "仅自己可见";
        else if (visLabel.includes("仅互关好友可见") || visLabel.includes("互关好友")) visibility = "仅互关好友可见";

        let auditStatus = "已发布";
        if (/审核中/.test(fullText)) auditStatus = "审核中";
        else if (/未通过|违规/.test(fullText)) auditStatus = "未通过";
        else if (/定时/.test(fullText)) auditStatus = "定时发布";

        const coverUrl = card.querySelector(sel.creatorNoteCardCoverImg)?.getAttribute("src") || "";
        const actionBtns = [...card.querySelectorAll(sel.creatorNoteCardActionBtn)];
        const canPin = actionBtns[1] ? !actionBtns[1].className.includes("disabled") : false;

        const toNum = (v) => {
          const s = String(v ?? "0").trim();
          return /^\d+$/.test(s) ? Number(s) : s;
        };

        return {
          index: idx,
          noteId,
          title,
          publishTime,
          visibility,
          auditStatus,
          stats: {
            views: toNum(rawStats[0]),
            comments: toNum(rawStats[1]),
            likes: toNum(rawStats[2]),
            collects: toNum(rawStats[3]),
            shares: toNum(rawStats[4]),
          },
          canPin,
          coverUrl,
        };
      });
    },
    { sel: SELECTORS, lim: limit }
  );
}

async function openNoteManagerFresh(task, page) {
  const url = creatorUrl("/new/note-manager");
  const cur = await page.url().catch(() => "");
  await gotoSafely(task, page, url, {
    requireLogin: true,
    matchPrefix: cur.startsWith(url),
    forceReload: true,
  });
  await humanPause(900, 1500);
}

/**
 * 2. creator-list: List published/auditing/rejected notes OR drafts from Creator Center.
 */
export async function cmdCreatorList({ task, page, args }) {
  const validTab = validateCreatorListTab(args.tab);
  if (!validTab.ok) {
    return { ok: false, blocked: true, code: validTab.code, reason: validTab.reason };
  }

  const check = await preflightRead("creator_read", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  const tab = validTab.tab;
  const limit = Math.min(50, Math.max(1, Number(args.limit || 20)));

  // Draft box mode (reads ALL non-zero draft tabs: 图文笔记 + 视频笔记 + ...)
  if (tab === "草稿箱" || tab.toLowerCase() === "drafts" || tab.toLowerCase() === "draft") {
    await gotoSafely(task, page, creatorUrl("/publish/publish?from=homepage&target=image"), {
      requireLogin: true,
      matchPrefix: false,
    });
    await humanPause(600, 1100);
    const boxPt = await page.evaluate((sel) => {
      const el = document.querySelector(sel.creatorDraftBox);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        text: (el.innerText || "").trim(),
        x: Math.round(r.x + r.width / 2),
        y: Math.round(r.y + r.height / 2),
        w: r.width,
        h: r.height,
      };
    }, SELECTORS);

    if (!boxPt) {
      return { ok: false, code: "ELEMENT_NOT_FOUND", reason: "未找到创作者中心草稿箱入口" };
    }
    await humanClickPoint(page, boxPt, "open draft box drawer");
    await humanPause(700, 1200);

    const tabMeta = await page.evaluate((sel) => {
      const drawer = document.querySelector(sel.creatorDraftDrawer);
      if (!drawer) return { tabs: [], nonZeroLabels: [] };
      const rawTabs = [...drawer.querySelectorAll(sel.creatorDraftTabs)]
        .filter((el) => /\(\d+\)/.test(el.innerText || "") && el.children.length <= 2)
        .map((el) => (el.innerText || "").trim());
      const tabs = [...new Set(rawTabs)];
      const nonZeroLabels = tabs.filter((t) => {
        const m = t.match(/\((\d+)\)/);
        return m && Number(m[1]) > 0;
      });
      return { tabs, nonZeroLabels };
    }, SELECTORS);

    const drafts = [];
    for (const label of tabMeta.nonZeroLabels) {
      await page.evaluate(({ sel, lbl }) => {
        const drawer = document.querySelector(sel.creatorDraftDrawer);
        if (!drawer) return;
        const hit = [...drawer.querySelectorAll(sel.creatorDraftTabAny)].find(
          (el) => el.children.length <= 1 && (el.innerText || "").trim() === lbl
        );
        if (hit) hit.click();
      }, { sel: SELECTORS, lbl: label });
      await humanPause(650, 1050);

      const batch = await page.evaluate(
        ({ sel, lim, tabLbl }) => {
          const drawer = document.querySelector(sel.creatorDraftDrawer);
          if (!drawer) return [];
          const items = [...drawer.querySelectorAll(sel.creatorDraftItem)].filter((el) => el.getBoundingClientRect().height > 20).slice(0, lim);
          return items.map((el, idx) => ({
            index: idx,
            draftTab: tabLbl,
            draftId: el.getAttribute("data-draft-id") || null,
            draftType: el.getAttribute("data-draft-type") || null,
            title: el.querySelector(sel.creatorDraftItemTitle)?.innerText?.trim() || "",
            savedTime: el.querySelector(sel.creatorDraftItemTime)?.innerText?.trim() || "",
          }));
        },
        { sel: SELECTORS, lim: limit, tabLbl: label }
      );
      drafts.push(...batch);
      if (drafts.length >= limit) break;
    }

    await recordAction("creator_read", { meta: { cmd: "creator-list", tab: "草稿箱", count: drafts.length } });
    return {
      ok: true,
      tab: "草稿箱",
      draftHeader: boxPt.text,
      draftTabs: tabMeta.tabs,
      count: drafts.slice(0, limit).length,
      drafts: drafts.slice(0, limit),
    };
  }

  // Note manager mode (always fresh reload to reflect latest audit/edit/delete state)
  await openNoteManagerFresh(task, page);

  // Click requested tab if not 全部
  if (tab && tab !== "全部") {
    const tabPt = await page.evaluate(
      ({ sel, target }) => {
        const els = [...document.querySelectorAll(sel.creatorNoteManagerTab)];
        const hit = els.find((el) => (el.innerText || "").trim().startsWith(target));
        if (!hit) return null;
        const r = hit.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
      },
      { sel: SELECTORS, target: tab }
    );
    if (!tabPt) {
      return {
        ok: false,
        blocked: true,
        code: "TAB_NOT_FOUND",
        reason: `未在笔记管理页找到可点击的「${tab}」标签按钮，已中止以免把当前激活标签的数据当成「${tab}」。`,
      };
    }
    await humanClickPoint(page, tabPt, `switch note-manager tab ${tab}`);
    await humanPause(900, 1500);
  }

  const tabs = await page.evaluate((sel) => {
    return [...document.querySelectorAll(sel.creatorNoteManagerTab)].map((el) => ({
      text: (el.innerText || "").trim(),
      active: el.className.includes("active"),
    }));
  }, SELECTORS);

  const notes = await readNoteManagerCards(page, limit);
  await recordAction("creator_read", { meta: { cmd: "creator-list", tab, count: notes.length } });

  return {
    ok: true,
    tab,
    tabs,
    count: notes.length,
    notes,
    warnings: check.warnings || [],
  };
}

/**
 * Helper: Locate a note card on /new/note-manager by exact noteId or titleMatch.
 */
async function findNoteCardActionPoint(page, { noteId, titleMatch, actionIndex, useDelSelector = false }) {
  await page.evaluate(
    ({ sel, nid, tMatch }) => {
      const cards = [...document.querySelectorAll(sel.creatorNoteCard)];
      for (const card of cards) {
        let cid = null;
        try {
          cid = JSON.parse(card.getAttribute("data-impression") || "{}")?.noteTarget?.value?.noteId || null;
        } catch {
          cid = null;
        }
        const title = card.querySelector(sel.creatorNoteCardTitle)?.innerText?.trim() || "";
        if ((nid && cid === nid) || (!nid && tMatch && title.includes(tMatch))) {
          card.scrollIntoView({ behavior: "instant", block: "center" });
          break;
        }
      }
    },
    { sel: SELECTORS, nid: noteId || null, tMatch: titleMatch || null }
  );
  await humanPause(200, 360);

  return await page.evaluate(
    ({ sel, nid, tMatch, aIdx, delSel }) => {
      const cards = [...document.querySelectorAll(sel.creatorNoteCard)];
      let matched = null;
      for (const card of cards) {
        let cid = null;
        try {
          cid = JSON.parse(card.getAttribute("data-impression") || "{}")?.noteTarget?.value?.noteId || null;
        } catch {
          cid = null;
        }
        const title = card.querySelector(sel.creatorNoteCardTitle)?.innerText?.trim() || "";
        if (nid && cid === nid) {
          matched = { card, noteId: cid, title };
          break;
        }
        if (!nid && tMatch && title.includes(tMatch)) {
          matched = { card, noteId: cid, title };
          break;
        }
      }
      if (!matched) return null;
      const btn = delSel
        ? matched.card.querySelector(sel.creatorNoteCardDelBtn)
        : matched.card.querySelectorAll(sel.creatorNoteCardActionBtn)[aIdx];
      const cardText = matched.card.innerText || "";
      const auditStatus = /审核中/.test(cardText) ? "审核中" : "已发布";
      // Dedicated visibility label/attribute only (title/body text must never decide visibility).
      const visEl = matched.card.querySelector(sel.creatorNoteCardVisibility);
      const visibilityLabel = String(
        (visEl && (visEl.getAttribute("data-visibility") || visEl.innerText || visEl.textContent)) ||
          matched.card.getAttribute("data-visibility") ||
          matched.card.getAttribute("data-note-visibility") ||
          ""
      ).trim();
      if (!btn || btn.className.includes("disabled")) {
        return { foundCard: true, noteId: matched.noteId, title: matched.title, auditStatus, visibilityLabel, btnPoint: null };
      }
      const r = btn.getBoundingClientRect();
      return {
        foundCard: true,
        noteId: matched.noteId,
        title: matched.title,
        auditStatus,
        visibilityLabel,
        btnPoint: { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height },
      };
    },
    { sel: SELECTORS, nid: noteId || null, tMatch: titleMatch || null, aIdx: actionIndex, delSel: useDelSelector }
  );
}

const CREATOR_WRITE_VERIFY_ATTEMPTS = 3;
const CREATOR_WRITE_VERIFY_INTERVAL_MS = 300;

/**
 * Read whether the permission modal is still visible after submit.
 * Returns `null` when the page cannot answer (fail-closed: not treated as closed).
 */
async function readPermissionModalState(page) {
  const raw = await page.evaluate((sel) => {
    const modal = document.querySelector(sel.creatorPermissionModal);
    const candidates = modal ? [modal] : [...document.querySelectorAll(sel.creatorModal)];
    const open = candidates.some((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      try {
        const st = window.getComputedStyle(el);
        return st.display !== "none" && st.visibility !== "hidden";
      } catch {
        return true;
      }
    });
    return { modalOpen: open };
  }, SELECTORS);
  return { modalOpen: raw && typeof raw === "object" && typeof raw.modalOpen === "boolean" ? raw.modalOpen : null };
}

/**
 * Lightweight re-read of a note-manager card's dedicated visibility label after submit.
 */
async function readNoteCardVisibilitySnapshot(page, { noteId, titleMatch }) {
  const raw = await page.evaluate(
    ({ sel, nid, tMatch }) => {
      const cards = [...document.querySelectorAll(sel.creatorNoteCard)];
      for (const card of cards) {
        let cid = null;
        try {
          cid = JSON.parse(card.getAttribute("data-impression") || "{}")?.noteTarget?.value?.noteId || null;
        } catch {
          cid = null;
        }
        const title = card.querySelector(sel.creatorNoteCardTitle)?.innerText?.trim() || "";
        if ((nid && cid === nid) || (!nid && tMatch && title.includes(tMatch))) {
          const visEl = card.querySelector(sel.creatorNoteCardVisibility);
          const visibilityLabel = String(
            (visEl && (visEl.getAttribute("data-visibility") || visEl.innerText || visEl.textContent)) ||
              card.getAttribute("data-visibility") ||
              card.getAttribute("data-note-visibility") ||
              ""
          ).trim();
          return { foundCard: true, noteId: cid, title, visibilityLabel };
        }
      }
      return { foundCard: false, noteId: null, title: "", visibilityLabel: "" };
    },
    { sel: SELECTORS, nid: noteId || null, tMatch: titleMatch || null }
  );
  if (!raw || typeof raw !== "object" || raw.foundCard !== true) {
    return { foundCard: false, noteId: null, title: "", visibilityLabel: "" };
  }
  return {
    foundCard: true,
    noteId: raw.noteId || null,
    title: String(raw.title || ""),
    visibilityLabel: String(raw.visibilityLabel || ""),
  };
}

/** True when the creator editor's title input is still rendered and visible. */
async function isEditEditorVisible(page) {
  const raw = await page.evaluate((sel) => {
    const el = document.querySelector(sel.creatorTitleInput);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }, SELECTORS);
  return raw === true;
}

async function isPageClosedSafe(page) {
  try {
    if (page && typeof page.isClosed === "function") return Boolean(await page.isClosed());
  } catch {
    // ignore
  }
  return false;
}

/**
 * Positive post-write verification for creator-visibility: explicit success toast OR
 * (permission modal closed AND re-read card visibility equals the requested visibility).
 */
async function verifyCreatorVisibilityOutcome({ page, located, target, vis, initialToasts }) {
  const initial = classifyCreatorVisibilityOutcome({ toasts: initialToasts, modalOpen: null, visibilityMatches: false });
  if (initial.errorToast || initial.verified) {
    return { ...initial, modalOpen: null, visibilityLabel: null, cardVisibility: null };
  }
  const poll = await pollUntil(
    async () => {
      const toasts = await readToastMessages(page);
      const toastOnly = classifyCreatorVisibilityOutcome({ toasts, modalOpen: null, visibilityMatches: false });
      if (toastOnly.errorToast || toastOnly.verified) {
        return { ...toastOnly, modalOpen: null, visibilityLabel: null, cardVisibility: null };
      }
      const modal = await readPermissionModalState(page);
      const card = await readNoteCardVisibilitySnapshot(page, { noteId: located.noteId, titleMatch: target.titleMatch });
      const cardVisibility = card.foundCard ? classifyCardVisibility(card.visibilityLabel) : null;
      const outcome = classifyCreatorVisibilityOutcome({
        toasts,
        modalOpen: modal.modalOpen,
        visibilityMatches: Boolean(card.foundCard) && cardVisibility === vis.key,
      });
      return { ...outcome, modalOpen: modal.modalOpen, visibilityLabel: card.foundCard ? card.visibilityLabel : null, cardVisibility };
    },
    {
      attempts: CREATOR_WRITE_VERIFY_ATTEMPTS,
      intervalMs: CREATOR_WRITE_VERIFY_INTERVAL_MS,
      isDone: (r) => r.verified || Boolean(r.errorToast),
    }
  );
  return poll.value || { ...initial, modalOpen: null, visibilityLabel: null, cardVisibility: null };
}

/**
 * Positive post-write verification for creator-edit: explicit success toast OR the
 * editor/popup closing OR the URL leaving the edit/publish page.
 */
async function verifyCreatorEditOutcome({ editPage, popupPage, beforeOnPublishPage, editorWasVisible, initialToasts }) {
  const initial = classifyCreatorEditOutcome({ toasts: initialToasts });
  if (initial.errorToast || initial.verified) {
    return { ...initial, editorClosed: null, leftPublishPage: null, afterUrl: null };
  }
  const poll = await pollUntil(
    async () => {
      const toasts = await readToastMessages(editPage);
      const toastOnly = classifyCreatorEditOutcome({ toasts });
      if (toastOnly.errorToast || toastOnly.verified) {
        return { ...toastOnly, editorClosed: null, leftPublishPage: null, afterUrl: null };
      }
      let afterUrl = "";
      try {
        afterUrl = await editPage.url();
      } catch {
        afterUrl = "";
      }
      const pageClosed = await isPageClosedSafe(editPage);
      const popupClosed = popupPage ? await isPageClosedSafe(popupPage) : false;
      const editorVisibleAfter = pageClosed ? false : await isEditEditorVisible(editPage);
      const editorClosed = Boolean(popupClosed || pageClosed || (editorWasVisible && !editorVisibleAfter));
      const leftPublishPage = beforeOnPublishPage && !isPublishRouteUrl(afterUrl);
      const outcome = classifyCreatorEditOutcome({ toasts, editorClosed, leftPublishPage });
      return { ...outcome, editorClosed, leftPublishPage, afterUrl };
    },
    {
      attempts: CREATOR_WRITE_VERIFY_ATTEMPTS,
      intervalMs: CREATOR_WRITE_VERIFY_INTERVAL_MS,
      isDone: (r) => r.verified || Boolean(r.errorToast),
    }
  );
  return poll.value || { ...initial, editorClosed: null, leftPublishPage: null, afterUrl: null };
}

/**
 * 3. creator-visibility: Fast visibility toggle via note-manager "权限设置" button (index 0).
 */
export async function cmdCreatorVisibility({ task, page, args }) {
  const target = validateCreatorTarget(args, {
    missingMessage: "请提供 --note-id 或 --title-match 定位要调整权限的笔记。",
  });
  if (!target.ok) return { ok: false, blocked: true, code: target.code, reason: target.reason };
  const vis = normalizeVisibility(args.visibility);
  if (!vis.ok) return { ok: false, blocked: true, code: vis.code, reason: vis.reason };
  if (vis.defaulted) {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "请显式传入目标 --visibility (public / private / friends)。" };
  }

  const dryRun = Boolean(args.dryRun);
  const policy = await loadPolicy();
  if (vis.key === "public" && humanConfirmRequired(policy) && !args.confirmedPublic) {
    return {
      ok: false,
      blocked: true,
      dryRun,
      code: "PUBLIC_CONFIRMATION_REQUIRED",
      reason: dryRun ? DRY_RUN_PUBLIC_CONFIRMATION_MESSAGE : LIVE_PUBLIC_CONFIRMATION_MESSAGE,
    };
  }
  const confirmWarnings =
    vis.key === "public" && args.confirmedPublic
      ? [dryRun ? PUBLIC_CONFIRMED_WARNING : PUBLIC_CONFIRMED_LIVE_WARNING]
      : [];
  const check = await preflightCheck("creator_visibility", { dryRun });
  if (!check.allowed) {
    return { ok: false, blocked: true, dryRun, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  // P2-2: Promoting a note to public ALSO enforces creator_publish_public quota so private->public cannot bypass daily caps!
  let publicCheck = null;
  if (vis.key === "public") {
    publicCheck = await preflightCheck("creator_publish_public", { dryRun });
    if (!publicCheck.allowed) {
      return {
        ok: false,
        blocked: true,
        dryRun,
        code: publicCheck.blockCode,
        reason: `转为公开可见受公开发帖频控保护：${publicCheck.blockReason}`,
        waitSec: publicCheck.waitSec,
      };
    }
  }

  await applyGlobalPacing(check);
  await openNoteManagerFresh(task, page);

  const located = await findNoteCardActionPoint(page, {
    noteId: target.noteId,
    titleMatch: target.titleMatch,
    actionIndex: 0, // Verified tooltip: 权限设置
  });

  if (!located) {
    return { ok: false, code: "NOTE_NOT_FOUND", reason: `未在笔记管理列表中找到目标笔记 (${target.noteId || target.titleMatch})。` };
  }
  if (!located.btnPoint) {
    return { ok: false, code: "ACTION_NOT_AVAILABLE", reason: `笔记「${located.title}」当前状态为「${located.auditStatus}」，暂不支持修改权限，请待审核通过后再试。` };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      noteId: located.noteId,
      title: located.title,
      targetVisibility: vis.value,
      warnings: [...(check.warnings || []), ...confirmWarnings],
      message: `Dry-run 成功定位笔记「${located.title}」，目标权限「${vis.value}」，未执行修改。`,
    };
  }

  await humanClickPoint(page, located.btnPoint, "open note permission modal");
  await humanPause(650, 1100);

  // Inside .permission-modal, open the .perm-select-wrapper .d-select dropdown first!
  const selectPt = await page.evaluate(({ sel, targetLabel }) => {
    const modal = document.querySelector(sel.creatorPermissionModal) || [...document.querySelectorAll(sel.creatorModal)].filter((el) => el.getBoundingClientRect().width > 0).pop();
    if (!modal) return null;
    const dropdown = modal.querySelector(sel.creatorPermissionModalSelect);
    if (!dropdown) return null;
    const currentText = (dropdown.innerText || "").trim();
    const r = dropdown.getBoundingClientRect();
    return {
      alreadySet: currentText.includes(targetLabel),
      currentText,
      x: Math.round(r.x + r.width / 2),
      y: Math.round(r.y + r.height / 2),
      w: r.width,
      h: r.height,
    };
  }, { sel: SELECTORS, targetLabel: vis.value });

  if (!selectPt) {
    await page.keyboard.press("Escape").catch(() => {});
    return { ok: false, code: "ELEMENT_NOT_FOUND", reason: "未找到权限设置弹窗内的下拉选择器" };
  }

  if (!selectPt.alreadySet) {
    await humanClickPoint(page, selectPt, "open permission dropdown in modal");
    await humanPause(450, 750);

    const optPt = await page.evaluate(({ sel, label }) => {
      const opts = [...document.querySelectorAll(sel.creatorPermissionModalOption)]
        .filter((el) => el.getBoundingClientRect().width > 0);
      const hit = opts.find((el) => (el.innerText || "").trim().includes(label));
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
    }, { sel: SELECTORS, label: vis.value });

    if (!optPt) {
      await page.keyboard.press("Escape").catch(() => {});
      return { ok: false, code: "ELEMENT_NOT_FOUND", reason: `未在权限设置下拉列表中找到选项「${vis.value}」` };
    }
    await humanClickPoint(page, optPt, `choose visibility ${vis.value}`);
    await humanPause(350, 650);
  }

  const confirmPt = await page.evaluate((sel) => {
    const dialog = document.querySelector(sel.creatorPermissionModal) || [...document.querySelectorAll(sel.creatorModal)].filter((el) => el.getBoundingClientRect().width > 0).pop();
    if (!dialog) return null;
    const btn = [...dialog.querySelectorAll("button")].find((b) => /^(确定|确认|保存)$/.test((b.innerText || "").trim()));
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
  }, SELECTORS);
  if (!confirmPt) {
    await page.keyboard.press("Escape").catch(() => {});
    return { ok: false, code: "CONFIRM_BUTTON_NOT_FOUND", reason: "权限设置弹窗中未找到「确定」按钮，修改未生效。" };
  }
  await humanClickPoint(page, confirmPt, "confirm permission change");
  await humanPause(1000, 1600);

  const toasts = await readToastMessages(page);
  await assertSafePage(task, page, { requireLogin: true });
  const errorToast = findErrorToast(toasts);
  if (errorToast) {
    await appendAudit({ actionType: "creator_visibility_failed", status: "error_toast", noteId: located.noteId, toast: errorToast });
    return {
      ok: false,
      code: "CREATOR_SUBMIT_FAILED",
      verified: false,
      noteId: located.noteId,
      title: located.title,
      visibility: vis.value,
      toasts,
      reason: `修改权限后小红书返回提示「${errorToast}」，未确认成功（未记录成功配额）。`,
    };
  }
  const verification = await verifyCreatorVisibilityOutcome({ page, located, target, vis, initialToasts: toasts });
  if (verification.errorToast) {
    await appendAudit({ actionType: "creator_visibility_failed", status: "error_toast", noteId: located.noteId, toast: verification.errorToast });
    return {
      ok: false,
      code: "CREATOR_SUBMIT_FAILED",
      verified: false,
      noteId: located.noteId,
      title: located.title,
      visibility: vis.value,
      toasts: verification.toasts,
      reason: `修改权限后小红书返回提示「${verification.errorToast}」，未确认成功（未记录成功配额）。`,
    };
  }
  if (!verification.ok) {
    await appendAudit({
      actionType: "creator_visibility_failed",
      status: "write_unverified",
      noteId: located.noteId,
      visibility: vis.value,
      toasts: verification.toasts,
      modalOpen: verification.modalOpen,
      visibilityLabel: verification.visibilityLabel,
      cardVisibility: verification.cardVisibility,
    });
    return {
      ok: false,
      code: "WRITE_UNVERIFIED",
      verified: false,
      noteId: located.noteId,
      title: located.title,
      visibility: vis.value,
      toasts: verification.toasts,
      verification: {
        signal: verification.signal || null,
        modalOpen: verification.modalOpen,
        visibilityLabel: verification.visibilityLabel,
        cardVisibility: verification.cardVisibility,
      },
      reason:
        "已点击确定，但未检测到成功提示，且权限设置弹窗未关闭或笔记卡片可见范围未变为目标值，未确认修改成功（未记录成功配额）。",
    };
  }
  await recordAction("creator_visibility", {
    meta: { noteId: located.noteId, visibility: vis.value, verified: true, signal: verification.signal },
  });
  if (vis.key === "public" && !selectPt.alreadySet) {
    await recordAction("creator_publish_public", { meta: { promotedFromVisibility: true, noteId: located.noteId } });
  }
  return {
    ok: true,
    verified: true,
    noteId: located.noteId,
    title: located.title,
    visibility: vis.value,
    toasts: verification.toasts,
    message: `已将笔记「${located.title}」的可见范围修改为「${vis.value}」。`,
  };
}

/**
 * 4. creator-edit: Edit an existing note via note-manager "编辑" button (index 3).
 */
export async function cmdCreatorEdit({ task, page, args }) {
  const dryRun = Boolean(args.dryRun);
  const collectAllErrors = dryRun && Boolean(args.allErrors);
  if (args.schedule !== undefined && !collectAllErrors) {
    return {
      ok: false,
      blocked: true,
      code: "INVALID_ARGUMENT",
      reason: "creator-edit 的 --schedule 仅用于 --dry-run --all-errors 离线诊断，不能用于真实编辑。",
    };
  }
  const policy = await loadPolicy();
  const requirePublicConfirmation = humanConfirmRequired(policy);

  let evaluated = null;
  let validated;
  if (collectAllErrors) {
    evaluated = await evaluateCreatorDryRun(args, { isEdit: true, requirePublicConfirmation });
    if (!evaluated.ok) return evaluated;
    validated = evaluated.validated;
  } else {
    const precheck = editPrecheckErrors(args);
    if (precheck.length > 0) {
      return { ok: false, code: precheck[0].code, reason: precheck[0].reason };
    }
    validated = await validateCreatorPayload(args, {
      isEdit: true,
      allErrors: false,
      requirePublicConfirmation,
      confirmedPublic: Boolean(args.confirmedPublic),
      live: !dryRun,
    });
    if (!validated.ok) {
      return { ok: false, blocked: true, code: validated.code, reason: validated.reason };
    }
  }

  const { payload, warnings } = validated;

  const combinedText = `${payload.title || ""}\n${payload.content || ""}\n${(payload.tags || []).join(" ")}`.trim();
  // P0-1: Editing an existing note skips 24h duplicate check (fixing a typo in your own note is NOT spam!)
  let check;
  if (evaluated) {
    check = evaluated.check;
  } else {
    check = await preflightCheck("creator_edit", {
      text: combinedText || null,
      dryRun,
      forceContent: Boolean(args.allowSensitive),
      allowLong: true,
      skipDuplicate: true,
    });
    if (!check.allowed) {
      return { ok: false, blocked: true, dryRun, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
    }
  }

  // P2-2 mirror: a live edit that switches visibility to public must honor the same
  // creator_publish_public pacing/quota gate as creator-visibility before any submit.
  if (!dryRun && payload.visibilityKey === "public") {
    const publicCheck = await preflightCheck("creator_publish_public", { dryRun: false });
    if (!publicCheck.allowed) {
      return {
        ok: false,
        blocked: true,
        dryRun: false,
        code: publicCheck.blockCode,
        reason: `编辑为公开可见受公开发帖频控保护：${publicCheck.blockReason}`,
        waitSec: publicCheck.waitSec,
      };
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      target: { noteId: args.noteId || null, titleMatch: args.titleMatch || null },
      patch: {
        title: payload.title,
        content: payload.content ? `${payload.content.slice(0, 120)}...` : undefined,
        tags: payload.tags.length ? payload.tags : undefined,
        visibility: payload.visibility,
        original: payload.original,
        contentDeclare: payload.contentDeclare,
      },
      warnings: [...warnings, ...(check.warnings || [])],
      quota: check.quotaSnapshot,
      ...(collectAllErrors ? { errors: [] } : {}),
      message: "Dry-run 编辑校验通过，未修改实际笔记。",
    };
  }

  await applyGlobalPacing(check);
  await openNoteManagerFresh(task, page);

  const located = await findNoteCardActionPoint(page, {
    noteId: args.noteId,
    titleMatch: args.titleMatch,
    actionIndex: 3, // Verified tooltip: 编辑
  });
  if (!located) {
    return { ok: false, code: "NOTE_NOT_FOUND", reason: `未在笔记管理列表中找到目标笔记 (${args.noteId || args.titleMatch})。` };
  }
  if (!located.btnPoint) {
    return { ok: false, code: "ACTION_NOT_AVAILABLE", reason: `笔记「${located.title}」当前状态为「${located.auditStatus}」，暂不支持编辑，请待审核通过后再试。` };
  }

  // Effective visibility after this edit: explicit --visibility wins; otherwise the
  // target card's current visibility is used (card without private/friends marker = public).
  const currentVisibilityKey = classifyCardVisibility(located.visibilityLabel || "");
  const effectiveVisibilityKey = payload.visibilityKey || currentVisibilityKey;
  const resultIsPublic = effectiveVisibilityKey === "public";
  if (!dryRun && payload.visibilityKey !== "public" && resultIsPublic) {
    const keptPublicCheck = await preflightCheck("creator_publish_public", { dryRun: false });
    if (!keptPublicCheck.allowed) {
      return {
        ok: false,
        blocked: true,
        dryRun: false,
        code: keptPublicCheck.blockCode,
        reason: `编辑后维持公开可见受公开发帖频控保护：${keptPublicCheck.blockReason}`,
        waitSec: keptPublicCheck.waitSec,
      };
    }
  }

  // Click 编辑 — may navigate current tab OR open a popup tab
  const popupPromise = page.waitForEvent("popup", { timeout: 5000 }).catch(() => null);
  await humanClickPoint(page, located.btnPoint, "open note editor");
  const popupPage = await popupPromise;
  const editPage = popupPage || page;

  try {
    await editPage.waitForLoadState().catch(() => {});
    await editPage.waitForSelector(SELECTORS.creatorTitleInput, { timeout: 20000 });
    await humanPause(1000, 1800);
    await dismissFeatureGuide(editPage);

    if (payload.title !== undefined) {
      await humanMoveAndClick(editPage, SELECTORS.creatorTitleInput, "focus title for edit");
      await editPage.keyboard.press("ControlOrMeta+A");
      await humanPause(100, 220);
      await editPage.keyboard.press("Backspace");
      await humanPause(150, 300);
      await humanType(editPage, payload.title);
      await humanPause(400, 800);
    }

    if (payload.content !== undefined) {
      await humanMoveAndClick(editPage, SELECTORS.creatorBodyEditor, "focus body for edit");
      await editPage.keyboard.press("ControlOrMeta+A");
      await humanPause(100, 220);
      await editPage.keyboard.press("Backspace");
      await humanPause(150, 300);
      await humanType(editPage, payload.content);
      await humanPause(450, 900);
    }

    if (payload.tags.length > 0) {
      await insertTagsInEditor(editPage, payload.tags);
    }

    const appliedSettings = {};
    if (payload.original !== undefined) {
      appliedSettings.original = await setOriginalDeclaration(editPage, payload.original);
      if (!appliedSettings.original.applied) {
        return {
          ok: false,
          blocked: true,
          code: "ORIGINAL_DECLARATION_SET_FAILED",
          reason: `未能确认原创声明状态为「${payload.original ? "原创" : "非原创"}」，已中止保存编辑！`,
          appliedSettings,
        };
      }
    }
    if (payload.contentDeclare) {
      appliedSettings.contentDeclare = await setContentDeclaration(editPage, payload.contentDeclare);
      if (!appliedSettings.contentDeclare.applied) {
        return {
          ok: false,
          blocked: true,
          code: "DECLARATION_SET_FAILED",
          reason: `未能成功勾选内容声明「${payload.contentDeclare}」，已中止保存编辑！`,
          appliedSettings,
        };
      }
    }
    if (payload.visibility) {
      appliedSettings.visibility = await setVisibilityInEditor(editPage, payload.visibility);
      if (!appliedSettings.visibility.applied && payload.visibilityKey !== "public") {
        return {
          ok: false,
          blocked: true,
          code: "VISIBILITY_SET_FAILED",
          reason: `未能成功切换为「${payload.visibility}」，为防止误公开已中止保存编辑！`,
          appliedSettings,
        };
      }
    }

    await humanPause(1000, 1800);
    let beforeSubmitUrl = "";
    try {
      beforeSubmitUrl = await editPage.url();
    } catch {
      beforeSubmitUrl = "";
    }
    const beforeOnPublishPage = isPublishRouteUrl(beforeSubmitUrl);
    const editorWasVisible = await isEditEditorVisible(editPage);
    // Edit submit button may say "发布" or "保存"
    let submitRes = await clickShadowPublishButton(editPage, "发布");
    if (!submitRes.ok) submitRes = await clickShadowPublishButton(editPage, "保存");
    if (!submitRes.ok) {
      return { ok: false, code: "SUBMIT_BUTTON_FAILED", reason: submitRes.reason, appliedSettings };
    }

    await humanPause(2000, 3200);
    const toasts = await readToastMessages(editPage);
    await assertSafePage(task, editPage, { requireLogin: true });
    const errorToast = findErrorToast(toasts);
    if (errorToast) {
      await appendAudit({ actionType: "creator_edit_failed", status: "error_toast", noteId: located.noteId, toast: errorToast });
      return {
        ok: false,
        code: "CREATOR_SUBMIT_FAILED",
        verified: false,
        noteId: located.noteId,
        previousTitle: located.title,
        appliedSettings,
        toasts,
        reason: `提交编辑后小红书返回提示「${errorToast}」，未确认成功（未记录成功配额）。`,
      };
    }
    const verification = await verifyCreatorEditOutcome({
      editPage,
      popupPage,
      beforeOnPublishPage,
      editorWasVisible,
      initialToasts: toasts,
    });
    if (verification.errorToast) {
      await appendAudit({ actionType: "creator_edit_failed", status: "error_toast", noteId: located.noteId, toast: verification.errorToast });
      return {
        ok: false,
        code: "CREATOR_SUBMIT_FAILED",
        verified: false,
        noteId: located.noteId,
        previousTitle: located.title,
        appliedSettings,
        toasts: verification.toasts,
        reason: `提交编辑后小红书返回提示「${verification.errorToast}」，未确认成功（未记录成功配额）。`,
      };
    }
    if (!verification.ok) {
      await appendAudit({
        actionType: "creator_edit_failed",
        status: "write_unverified",
        noteId: located.noteId,
        toasts: verification.toasts,
        editorClosed: verification.editorClosed,
        leftPublishPage: verification.leftPublishPage,
        afterUrl: verification.afterUrl,
      });
      return {
        ok: false,
        code: "WRITE_UNVERIFIED",
        verified: false,
        noteId: located.noteId,
        previousTitle: located.title,
        appliedSettings,
        toasts: verification.toasts,
        verification: {
          signal: verification.signal || null,
          editorClosed: verification.editorClosed,
          leftPublishPage: verification.leftPublishPage,
          afterUrl: verification.afterUrl,
        },
        reason:
          "已点击保存/发布，但未检测到成功提示，且编辑页/弹窗未关闭也未离开编辑或发布页，未确认编辑保存成功（未记录成功配额）。",
      };
    }
    await recordAction("creator_edit", {
      text: combinedText || null,
      meta: { noteId: located.noteId, title: payload.title || located.title, verified: true, signal: verification.signal },
    });
    if (resultIsPublic) {
      await recordAction("creator_publish_public", {
        meta: { promotedFromEdit: true, noteId: located.noteId },
      });
    }

    return {
      ok: true,
      verified: true,
      noteId: located.noteId,
      previousTitle: located.title,
      updatedTitle: payload.title || located.title,
      appliedSettings,
      toasts: verification.toasts,
      warnings: [...warnings, ...(check.warnings || [])],
      message: `已成功提交对笔记「${located.title}」(${located.noteId}) 的编辑更新。`,
    };
  } finally {
    if (popupPage) {
      await popupPage.close().catch(() => {});
    }
  }
}

/**
 * 5. creator-delete: Delete a published note (exact noteId + --confirm) OR a draft (--draft + --confirm).
 */
export async function cmdCreatorDelete({ task, page, args }) {
  const valid = validateCreatorDeleteArgs(args);
  if (!valid.ok) {
    return { ok: false, blocked: true, code: valid.code, reason: valid.reason };
  }

  const dryRun = Boolean(args.dryRun);
  const deleteActionType = valid.mode === "draft" ? "creator_draft_delete" : "creator_delete";
  const check = await preflightCheck(deleteActionType, { dryRun });
  if (!check.allowed) {
    return { ok: false, blocked: true, dryRun, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  await applyGlobalPacing(check);

  // Draft deletion mode
  if (valid.mode === "draft") {
    await gotoSafely(task, page, creatorUrl("/publish/publish?from=homepage&target=image"), {
      requireLogin: true,
      matchPrefix: false,
    });
    await humanPause(600, 1100);
    const boxPt = await page.evaluate((sel) => {
      const el = document.querySelector(sel.creatorDraftBox);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
    }, SELECTORS);
    if (!boxPt) return { ok: false, code: "ELEMENT_NOT_FOUND", reason: "未找到草稿箱入口" };

    await humanClickPoint(page, boxPt, "open draft drawer");
    await humanPause(600, 1000);

    const targetTabLabel = valid.draftType === "video" ? "视频笔记" : "图文笔记";
    const tabPt = await page.evaluate(({ sel, lbl }) => {
      const drawer = document.querySelector(sel.creatorDraftDrawer);
      if (!drawer) return null;
      const hit = [...drawer.querySelectorAll(sel.creatorDraftTabsSimple)].find((el) =>
        (el.innerText || "").trim().startsWith(lbl)
      );
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
    }, { sel: SELECTORS, lbl: targetTabLabel });
    if (!tabPt) {
      return {
        ok: false,
        blocked: true,
        code: "TAB_NOT_FOUND",
        reason: `未在草稿箱找到可点击的「${targetTabLabel}」标签按钮，已中止删除以免定位并删除错误草稿。`,
      };
    }
    await humanClickPoint(page, tabPt, `select ${targetTabLabel} drafts tab`);
    await humanPause(600, 1000);

    const draftItems = await page.evaluate((sel) => {
      const items = [...document.querySelectorAll(sel.creatorDraftDrawerItem)].filter((el) => el.getBoundingClientRect().height > 20);
      return items.map((item, idx) => {
        const draftId = item.getAttribute("data-draft-id") || null;
        const title = item.querySelector(sel.creatorDraftItemTitle)?.innerText?.trim() || "";
        const savedTime = item.querySelector(sel.creatorDraftItemTime)?.innerText?.trim() || "";
        const delBtn = [...item.querySelectorAll(sel.creatorDraftDeleteBtn)].find(
          (el) => (el.innerText || "").trim() === "删除" && el.getBoundingClientRect().width > 0
        );
        const r = delBtn ? delBtn.getBoundingClientRect() : null;
        return {
          index: idx,
          draftId,
          title,
          savedTime,
          text: `${title} (${savedTime})`.trim(),
          delPoint: r && r.width > 0 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height } : null,
        };
      });
    }, SELECTORS);

    const selected = selectDraftTarget(draftItems, {
      draftId: valid.draftId,
      titleMatch: valid.titleMatch,
      index: valid.index,
    });
    if (!selected.ok) {
      return {
        ok: false,
        code: selected.code,
        reason: selected.reason,
        mode: "draft",
        draftType: targetTabLabel,
        ...(selected.candidates ? { candidates: selected.candidates } : {}),
      };
    }
    const draftInfo = selected.item;
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        mode: "draft",
        draftType: targetTabLabel,
        index: draftInfo.index,
        draftId: draftInfo.draftId,
        title: draftInfo.title,
        targetPreview: draftInfo.text,
        message: "Dry-run 成功定位目标草稿，请核对 draftId 与标题后加 --confirm 执行删除。",
      };
    }
    if (!draftInfo.delPoint) {
      return { ok: false, code: "ELEMENT_NOT_FOUND", reason: "未找到该草稿项的删除按钮" };
    }

    await humanClickPoint(page, draftInfo.delPoint, "click delete draft");
    await humanPause(500, 900);

    // Confirm popconfirm (.draft-delete-popconfirm) or modal
    const confirmPt = await page.evaluate((sel) => {
      const dialog = [...document.querySelectorAll(sel.creatorDraftDeleteDialog)]
        .filter((el) => el.getBoundingClientRect().width > 0)
        .pop();
      if (!dialog) return null;
      const btn = [...dialog.querySelectorAll("button")].find((b) => /^(确定|确认|删除)$/.test((b.innerText || "").trim()));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
    }, SELECTORS);
    if (confirmPt) {
      await humanClickPoint(page, confirmPt, "confirm delete draft");
      await humanPause(900, 1500);
    }

    const toasts = await readToastMessages(page);
    await assertSafePage(task, page, { requireLogin: true });
    const afterItems = await page.evaluate((sel) => {
      return [...document.querySelectorAll(sel.creatorDraftDrawerItem)]
        .filter((el) => el.getBoundingClientRect().height > 20)
        .map((item) => ({
          draftId: item.getAttribute("data-draft-id") || null,
          title: item.querySelector(sel.creatorDraftItemTitle)?.innerText?.trim() || "",
          savedTime: item.querySelector(sel.creatorDraftItemTime)?.innerText?.trim() || "",
        }));
    }, SELECTORS);
    const errorToast = findErrorToast(toasts);
    const stillPresent = draftStillPresent(draftInfo, afterItems);
    const afterCount = afterItems.length;
    const verifiedRemoved = !stillPresent && afterCount < draftItems.length;
    if (errorToast || !verifiedRemoved) {
      await appendAudit({
        actionType: "creator_draft_delete_failed",
        status: errorToast ? "error_toast" : "unverified",
        draftId: draftInfo.draftId || null,
        toast: errorToast || null,
      });
      return {
        ok: false,
        code: "DELETE_UNVERIFIED",
        mode: "draft",
        draftId: draftInfo.draftId || null,
        title: draftInfo.title,
        verifiedRemoved,
        beforeCount: draftItems.length,
        afterCount,
        toasts,
        deletedPreview: draftInfo.text,
        reason: errorToast
          ? `删除草稿后小红书返回提示「${errorToast}」，未确认成功（未记录成功配额）。`
          : "点击删除后草稿数量未减少或目标草稿仍在列表中，请检查草稿箱确认。",
      };
    }

    await recordAction("creator_draft_delete", {
      meta: { mode: "draft", draftType: targetTabLabel, index: draftInfo.index, draftId: draftInfo.draftId || null, title: draftInfo.title },
    });
    return {
      ok: true,
      mode: "draft",
      draftId: draftInfo.draftId || null,
      title: draftInfo.title,
      verifiedRemoved: true,
      beforeCount: draftItems.length,
      afterCount,
      deletedPreview: draftInfo.text,
      toasts,
      message: `已删除草稿「${draftInfo.text}」（剩余 ${afterCount} 篇）。`,
    };
  }

  // Published note deletion mode
  await openNoteManagerFresh(task, page);

  const located = await findNoteCardActionPoint(page, {
    noteId: valid.noteId,
    useDelSelector: true,
  });

  if (!located) {
    return { ok: false, code: "NOTE_NOT_FOUND", reason: `未在笔记管理列表中找到 noteId=${valid.noteId} 的笔记。` };
  }
  if (!located.btnPoint) {
    return { ok: false, code: "ACTION_NOT_AVAILABLE", reason: `笔记「${located.title}」当前状态暂不支持删除。` };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode: "note",
      noteId: located.noteId,
      title: located.title,
      warnings: check.warnings || [],
      message: `Dry-run 已精确定位笔记「${located.title}」(${located.noteId})；确认删除请加上 --confirm。`,
    };
  }

  await humanClickPoint(page, located.btnPoint, "click delete note icon");
  await humanPause(600, 1000);

  const confirmPt = await page.evaluate((sel) => {
    const dialog = [...document.querySelectorAll(sel.creatorNoteDeleteDialog)]
      .filter((el) => el.getBoundingClientRect().width > 0)
      .pop();
    if (!dialog) return null;
    const btn = [...dialog.querySelectorAll("button")].find((b) => /^(确定|确认|确认删除|删除)$/.test((b.innerText || "").trim()));
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
  }, SELECTORS);

  if (!confirmPt) {
    return { ok: false, code: "CONFIRM_DIALOG_NOT_FOUND", reason: "点击删除后未出现二次确认弹窗，已中止以防异常。" };
  }

  await humanClickPoint(page, confirmPt, "confirm note deletion");
  await humanPause(1400, 2200);

  const toasts = await readToastMessages(page);
  await assertSafePage(task, page, { requireLogin: true });
  const stillPresent = await page.evaluate(
    ({ sel, nid }) => {
      return [...document.querySelectorAll(sel.creatorNoteCard)].some((c) => {
        try {
          return JSON.parse(c.getAttribute("data-impression") || "{}")?.noteTarget?.value?.noteId === nid;
        } catch {
          return false;
        }
      });
    },
    { sel: SELECTORS, nid: valid.noteId }
  );
  const errorToast = findErrorToast(toasts);
  if (errorToast || stillPresent) {
    await appendAudit({
      actionType: "creator_delete_failed",
      status: errorToast ? "error_toast" : "still_present",
      noteId: valid.noteId,
      toast: errorToast || null,
    });
    return {
      ok: false,
      code: "DELETE_UNVERIFIED",
      mode: "note",
      noteId: valid.noteId,
      title: located.title,
      verifiedRemoved: false,
      toasts,
      reason: errorToast
        ? `删除笔记后小红书返回提示「${errorToast}」，未确认成功（未记录成功配额）。`
        : "点击删除后目标笔记仍在管理列表中，删除未生效；请通过 creator-list 复核后再决定是否重试。",
    };
  }

  await recordAction("creator_delete", { meta: { mode: "note", noteId: valid.noteId, title: located.title } });
  await appendAudit({ actionType: "creator_delete_verified", noteId: valid.noteId, removedFromDom: true });

  return {
    ok: true,
    mode: "note",
    noteId: valid.noteId,
    title: located.title,
    verifiedRemoved: true,
    toasts,
    message: `已永久删除笔记「${located.title}」(${valid.noteId}) 并确认从列表移除。`,
  };
}

/**
 * DOM fallback for creator-analytics: reads the /new/home dashboard text and
 * clicks the requested range button. Used only when passive CDP capture yields
 * no matching creator statistics payloads.
 */
async function runCreatorAnalyticsDom({ task, page, check, rangeLabel }) {
  await gotoSafely(task, page, creatorUrl("/new/home"), {
    requireLogin: true,
    matchPrefix: true,
  });
  await humanPause(900, 1500);

  // P1-2: ALWAYS click the target range button (both 近7日 and 近30日) so reused /new/home pages never show stale period data!
  const btnPt = await page.evaluate((lbl) => {
    const el = [...document.querySelectorAll("div, span, button")].find(
      (x) => x.children.length === 0 && (x.innerText || "").trim() === lbl && x.getBoundingClientRect().width > 0
    );
    if (!el) return null;
    el.scrollIntoView({ behavior: "instant", block: "center" });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
  }, rangeLabel);
  if (!btnPt) {
    return {
      ok: false,
      blocked: true,
      code: "RANGE_BUTTON_NOT_FOUND",
      reason: `未在数据看板找到「${rangeLabel}」统计周期按钮，已中止以免返回旧周期的过期数据。`,
    };
  }
  await humanPause(150, 280);
  const settledPt = await page.evaluate((lbl) => {
    const el = [...document.querySelectorAll("div, span, button")].find(
      (x) => x.children.length === 0 && (x.innerText || "").trim() === lbl && x.getBoundingClientRect().width > 0
    );
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height };
  }, rangeLabel);
  if (!settledPt) {
    return {
      ok: false,
      blocked: true,
      code: "RANGE_BUTTON_NOT_FOUND",
      reason: `「${rangeLabel}」统计周期按钮在点击前消失，已中止以免返回旧周期的过期数据。`,
    };
  }
  await humanClickPoint(page, settledPt, `switch analytics to ${rangeLabel}`);
  await humanPause(900, 1400);

  const dashboard = await page.evaluate(() => {
    const lines = (document.body?.innerText || "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);

    const findAfter = (label) => {
      const idx = lines.indexOf(label);
      if (idx < 0) return null;
      return { value: lines[idx + 1] || null, trend: lines[idx + 2]?.startsWith("环比") ? lines[idx + 2] : null };
    };

    const findBefore = (label) => {
      const idx = lines.indexOf(label);
      return idx > 0 ? lines[idx - 1] : null;
    };

    const periodLine = lines.find((l) => l.startsWith("统计周期")) || null;
    const redIdLine = lines.find((l) => l.startsWith("小红书账号")) || null;

    const kpiKeys = [
      "曝光数",
      "观看数",
      "封面点击率",
      "视频完播率",
      "点赞数",
      "评论数",
      "收藏数",
      "分享数",
      "净涨粉",
      "新增关注",
      "取消关注",
      "主页访客",
    ];
    const metrics = {};
    for (const k of kpiKeys) {
      const hit = findAfter(k);
      if (hit) metrics[k] = hit;
    }

    return {
      redId: redIdLine ? redIdLine.replace(/^小红书账号[:：]?\s*/, "") : null,
      accountSummary: {
        following: findBefore("关注数"),
        followers: findBefore("粉丝数"),
        likesAndCollects: findBefore("获赞与收藏"),
      },
      period: periodLine,
      metrics,
    };
  });

  await recordAction("creator_read", { meta: { cmd: "creator-analytics", range: rangeLabel, dataSource: "dom" } });

  return {
    ok: true,
    dataSource: "dom",
    range: rangeLabel,
    ...dashboard,
    warnings: check.warnings || [],
  };
}

function permissionResultFromPayload(payload) {
  const permission = classifyCreatorPermissionPayload(payload);
  if (permission.state === "pending" || permission.state === "required") {
    return permissionBlockedResult(permission.state, permission.tip);
  }
  return null;
}

async function readPageBodyText(page) {
  try {
    const text = await page.evaluate(() => (document.body?.innerText || "").trim());
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

/**
 * 6. creator-analytics: Read Creator Center analytics for the last 7 or 30 days.
 * Prefers structured data passively captured from the creator statistics pages
 * (zero request signing); falls back to the /new/home DOM dashboard when no
 * matching API payloads arrive (reporting dataSource: "cdp" | "dom").
 */
export async function cmdCreatorAnalytics({ task, page, args, captureOptions = {} }) {
  const validRange = validateCreatorAnalyticsRange(args.range);
  if (!validRange.ok) {
    return { ok: false, blocked: true, code: validRange.code, reason: validRange.reason };
  }
  const check = await preflightRead("creator_read", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }
  const rangeLabel = validRange.label;
  const auditPermissionBlocked = async (code) => {
    await appendAudit({
      actionType: "creator_read",
      status: "blocked",
      meta: { command: "creator-analytics", code },
    });
  };

  const capture = await startPassiveCapture(page, {
    targetKeys: CREATOR_ANALYTICS_TARGET_KEYS,
    ...captureOptions,
  });
  let permissionBlocked = null;
  try {
    const steps = [
      { path: "/statistics/account", requireKeys: ["accountBase", "audienceSourceAccount"] },
      { path: "/statistics/data-analysis", requireKeys: ["noteAnalyzeList"] },
      { path: "/statistics/fans-data", requireKeys: ["fansOverallNew", "fansActiveNew"] },
    ];
    for (let i = 0; i < steps.length; i++) {
      if (capture.unavailable()) break;
      if (i > 0 && capture.session.allPresent(CREATOR_ANALYTICS_REQUIRED_KEYS)) break;
      try {
        await gotoSafely(task, page, creatorUrl(steps[i].path), { requireLogin: true, matchPrefix: false });
      } catch (err) {
        if (err?.code === "RISK_CONTROL_HANDOFF" || err?.code === "AUTH_REQUIRED_HANDOFF") throw err;
        break;
      }
      await humanPause(500, 900);
      const drained = await capture.drain();
      if (drained.blocked) {
        return {
          ok: false,
          blocked: true,
          code: drained.blocked.code,
          reason: drained.blocked.reason,
          dataSource: "cdp",
        };
      }
      const permPayload = capture.session.getPayload("permissionQuery");
      if (permPayload !== null) {
        const blocked = permissionResultFromPayload(permPayload);
        if (blocked) {
          permissionBlocked = blocked;
          break;
        }
      }
      const waited = await capture.waitFor({
        timeoutMs: captureOptions.defaultTimeoutMs ?? (i === 0 ? 8000 : 6000),
        isDone: (sess) => {
          const perm = sess.getPayload("permissionQuery");
          if (perm !== null && permissionResultFromPayload(perm)) return true;
          return steps[i].requireKeys.every((k) => sess.hasKey(k));
        },
      });
      if (waited.blocked) {
        return { ok: false, blocked: true, code: waited.code, reason: waited.reason, dataSource: "cdp" };
      }
      const permAfterWait = capture.session.getPayload("permissionQuery");
      if (permAfterWait !== null) {
        const blocked = permissionResultFromPayload(permAfterWait);
        if (blocked) {
          permissionBlocked = blocked;
          break;
        }
      }
    }
  } finally {
    capture.stop?.();
  }

  if (permissionBlocked) {
    await auditPermissionBlocked(permissionBlocked.code);
    return { ...permissionBlocked, dataSource: "cdp" };
  }

  const snapshot = capture.session.snapshot();
  const capturedKeys = snapshot.keys.filter((k) => k !== "permissionQuery");
  if (capturedKeys.length > 0) {
    const normalized = normalizeCreatorAnalyticsData(snapshot.results, { range: validRange.range });
    const warnings = [...(check.warnings || [])];
    for (const key of normalized.missing) warnings.push(`未捕获到统计接口 ${key}，对应数据为空。`);
    for (const err of normalized.apiErrors) warnings.push(`统计接口 ${err.key} 解析异常: ${err.message}`);
    await recordAction("creator_read", {
      meta: { cmd: "creator-analytics", range: rangeLabel, dataSource: "cdp", captured: capturedKeys },
    });
    return {
      ok: true,
      dataSource: "cdp",
      range: rangeLabel,
      periodKey: normalized.periodKey,
      period: normalized.period,
      overview: normalized.overview,
      changePercent: normalized.changePercent,
      daily: normalized.daily,
      sourcesPercent: normalized.sourcesPercent,
      notesTotal: normalized.notesTotal,
      notes: normalized.notes,
      fans: normalized.fans,
      fansDaily: normalized.fansDaily,
      activeFans: normalized.activeFans,
      permission: normalized.permission,
      capturedApis: snapshot.keys,
      warnings,
    };
  }

  // No matching CDP payloads: check the visible page for a permission block before DOM fallback.
  if (!capture.unavailable()) {
    const bodyText = await readPageBodyText(page);
    const tipState = classifyCreatorPermissionText(bodyText);
    if (tipState) {
      const blocked = permissionBlockedResult(tipState, bodyText.slice(0, 120));
      await auditPermissionBlocked(blocked.code);
      return { ...blocked, dataSource: "cdp" };
    }
  }

  const fallbackWarnings = [...(check.warnings || [])];
  if (capture.unavailable()) {
    fallbackWarnings.push(`CDP 被动捕获不可用（${capture.unavailable().reason}），已回退 DOM 看板解析。`);
  } else {
    fallbackWarnings.push("未捕获到创作者统计接口响应，已回退 DOM 看板解析（dataSource: dom）。");
  }
  const domResult = await runCreatorAnalyticsDom({ task, page, check, rangeLabel });
  if (domResult.ok) domResult.warnings = [...fallbackWarnings, ...(domResult.warnings || [])];
  return domResult;
}

/**
 * 7. creator-note-stats: Read single-note creator analytics via passive CDP capture
 * on /statistics/note-detail?noteId=... (zero request signing, permission-aware).
 */
export async function cmdCreatorNoteStats({ task, page, args, captureOptions = {} }) {
  const validNote = validateCreatorNoteId(args.noteId);
  if (!validNote.ok) {
    return { ok: false, blocked: true, code: validNote.code, reason: validNote.reason };
  }
  const noteId = validNote.noteId;
  const check = await preflightRead("creator_read", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  const capture = await startPassiveCapture(page, {
    targetKeys: CREATOR_NOTE_STATS_TARGET_KEYS,
    ...captureOptions,
  });
  let waitRes = null;
  try {
    try {
      await gotoSafely(task, page, creatorUrl(`/statistics/note-detail?noteId=${encodeURIComponent(noteId)}`), {
        requireLogin: true,
        matchPrefix: false,
      });
    } catch (err) {
      if (err?.code === "RISK_CONTROL_HANDOFF" || err?.code === "AUTH_REQUIRED_HANDOFF") throw err;
      return {
        ok: false,
        code: err?.code || "CREATOR_NOTE_STATS_NAV_FAILED",
        reason: err?.message || String(err),
        noteId,
      };
    }
    await humanPause(500, 1000);
    const drained = await capture.drain();
    if (drained.blocked) {
      return { ok: false, blocked: true, code: drained.blocked.code, reason: drained.blocked.reason, noteId, dataSource: "cdp" };
    }
    waitRes = await capture.waitFor({
      timeoutMs: captureOptions.defaultTimeoutMs ?? 20000,
      isDone: (sess) => {
        const perm = sess.getPayload("permissionQuery");
        if (perm !== null && permissionResultFromPayload(perm)) return true;
        return sess.allPresent(CREATOR_NOTE_STATS_REQUIRED_KEYS);
      },
    });
  } finally {
    capture.stop?.();
  }

  if (waitRes?.blocked) {
    return { ok: false, blocked: true, code: waitRes.code, reason: waitRes.reason, noteId, dataSource: "cdp" };
  }

  const permPayload = capture.session.getPayload("permissionQuery");
  if (permPayload !== null) {
    const blocked = permissionResultFromPayload(permPayload);
    if (blocked) return { ...blocked, noteId, dataSource: "cdp" };
  }
  if (!capture.session.hasKey("noteBase")) {
    if (capture.unavailable()) {
      return {
        ok: false,
        blocked: true,
        code: "CDP_UNAVAILABLE",
        reason: `CDP 被动捕获不可用：${capture.unavailable().reason}`,
        noteId,
      };
    }
    const bodyText = await readPageBodyText(page);
    const tipState = classifyCreatorPermissionText(bodyText);
    if (tipState) return { ...permissionBlockedResult(tipState, bodyText.slice(0, 120)), noteId, dataSource: "cdp" };
  }

  const snapshot = capture.session.snapshot();
  const normalized = normalizeCreatorNoteStatsData(snapshot.results);
  if (!normalized.ok) {
    return {
      ...normalized,
      noteId,
      dataSource: "cdp",
      capturedApis: snapshot.keys,
      timedOut: Boolean(waitRes?.timedOut),
    };
  }

  const warnings = [...(check.warnings || [])];
  for (const key of normalized.missing) warnings.push(`未捕获到统计接口 ${key}，对应数据按无数据处理。`);
  for (const err of normalized.apiErrors) warnings.push(`统计接口 ${err.key} 解析异常: ${err.message}`);
  await recordAction("creator_read", {
    meta: { cmd: "creator-note-stats", noteId: normalized.noteId || noteId, captured: snapshot.keys },
  });
  return {
    ok: true,
    dataSource: "cdp",
    noteId: normalized.noteId || noteId,
    title: normalized.title,
    type: normalized.type,
    postTime: normalized.postTime,
    topics: normalized.topics,
    dataUpdatedAt: normalized.dataUpdatedAt,
    core: normalized.core,
    fansSharePercent: normalized.fansSharePercent,
    fansOnly: normalized.fansOnly,
    compareWithSimilar: normalized.compareWithSimilar,
    daily: normalized.daily,
    hourly: normalized.hourly,
    sources: normalized.sources,
    audience: normalized.audience,
    permission: normalized.permission,
    capturedApis: snapshot.keys,
    warnings,
  };
}

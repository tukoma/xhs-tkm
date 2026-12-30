import { SELECTORS, chatItemByMessageId, siteUrl, siteOrigin } from "./config.mjs";
import {
  loadPolicy,
  preflightCheck,
  recordAction,
  updateDmPeerState,
  updateInboxSnapshot,
  lookupCachedUser,
  loadState,
} from "./risk-guard.mjs";
import {
  extractNoteIdFromUrl,
  peerFileKey,
  downloadImagesViaPage,
  downloadAudioViaPage,
  saveDmArchive,
} from "./archive.mjs";
import { humanPause, readingDwell, humanMoveAndClick, humanType, readToastMessages, findErrorToast } from "./human-sim.mjs";
import { assertSafePage, applyGlobalPacing, preflightRead, gotoSafely } from "./browser-core.mjs";
import { ERROR_TOAST_DETECTED, evaluateWriteOutcome, isDmSendVerified } from "./write-verify.mjs";

/**
 * P1-2: Select the MOST RECENT maxImages URLs (tail slice) so latest photos sent by a peer
 * are never silently dropped, and report exact truncation counts.
 */
export function selectRecentImages(urls = [], maxImages = 15) {
  const clean = (urls || []).filter((u) => typeof u === "string" && u.startsWith("http"));
  const cap = Math.min(30, Math.max(1, Number(maxImages || 15)));
  const selected = clean.length > cap ? clean.slice(-cap) : clean;
  return {
    selected,
    total: clean.length,
    truncatedCount: Math.max(0, clean.length - selected.length),
  };
}

/**
 * P1-1 & QA P1-3: Pure conversation classifier separating WAITING_FOR_REPLY first-replies,
 * MUTUAL_ACTIVE ongoing unreads (including stranger-box!), all 1-on-1 direct unreads,
 * stranger-box unreads, group-chat noise, and unified sequentially-indexed allUnread.
 */
export function classifyPollConversations(convs = [], dmState = {}, strangerBoxUnreadRaw = []) {
  const waitingPeers = Object.entries(dmState || {})
    .filter(([, v]) => v?.state === "WAITING_FOR_REPLY")
    .map(([k, v]) => ({ peer: k, ...v }));

  const enrichedStranger = (strangerBoxUnreadRaw || []).map((c, idx) => ({
    ...c,
    index: idx,
    inStrangerBox: true,
    trackedState: dmState?.[c.name]?.state || null,
  }));

  const combinedLookup = [...convs, ...enrichedStranger];
  const newlyReplied = [];
  const stillWaiting = [];

  for (const w of waitingPeers) {
    const match = combinedLookup.find((c) => c.name === w.peer) || combinedLookup.find((c) => c.name.includes(w.peer));
    if (!match) {
      stillWaiting.push({ peer: w.peer, lastSentText: w.lastSentText || "", status: "not_in_recent_list" });
      continue;
    }
    const previewChanged = Boolean(w.lastSentText && match.preview && !match.preview.includes(w.lastSentText.slice(0, 12)));
    if (match.isUnread || previewChanged) {
      newlyReplied.push({
        peer: match.name,
        time: match.time,
        latestPreview: match.preview,
        unreadBadge: match.unreadBadge,
        ...(match.inStrangerBox ? { inStrangerBox: true } : {}),
      });
    } else {
      stillWaiting.push({ peer: match.name, time: match.time, latestPreview: match.preview, status: "still_waiting" });
    }
  }

  const activeMain = convs
    .filter((c) => c.isUnread && !c.isSystemFolder && !c.isGroupLikely && dmState?.[c.name]?.state === "MUTUAL_ACTIVE")
    .map((c) => ({ ...c, trackedState: "MUTUAL_ACTIVE" }));
  const activeStranger = enrichedStranger.filter((c) => c.isUnread && c.trackedState === "MUTUAL_ACTIVE");
  const activeUnread = [...activeMain, ...activeStranger].map((c, idx) => ({ ...c, index: idx }));

  const directUnread = convs
    .filter((c) => c.isUnread && !c.isSystemFolder && !c.isGroupLikely)
    .slice(0, 25)
    .map((c, idx) => ({ ...c, index: idx, trackedState: dmState?.[c.name]?.state || null }));

  const groupUnread = convs
    .filter((c) => c.isUnread && !c.isSystemFolder && c.isGroupLikely)
    .slice(0, 20)
    .map((c, idx) => ({ ...c, index: idx }));

  const allUnread = [...directUnread, ...enrichedStranger, ...groupUnread]
    .slice(0, 30)
    .map((c, idx) => ({ ...c, index: idx }));

  return {
    waitingPeers,
    newlyReplied,
    stillWaiting,
    activeUnread,
    directUnread,
    strangerBoxUnread: enrichedStranger,
    groupUnread,
    allUnread,
  };
}

/**
 * P1-3: Enter / exit Xiaohongshu Web IM's folded "陌生人消息" secondary folder cleanly.
 */
async function enterStrangerBox(page) {
  const alreadyIn = await page.evaluate((sel) => Boolean(document.querySelector(sel.imStrangerHeader)), SELECTORS).catch(() => false);
  if (alreadyIn) return { ok: true, alreadyIn: true };

  // Ensure "陌生人消息" is loaded in the conversation list
  await scanChatConversations(page, { maxItems: 50, findTargetName: "陌生人消息" });

  // Instant-scroll "陌生人消息" to center of viewport BEFORE measuring/clicking so virtualized scroller never misses!
  const found = await page.evaluate((sel) => {
    const items = [...document.querySelectorAll(sel.imConvItem)];
    const el = items.find((n) => (n.querySelector(sel.imConvName)?.innerText || "").trim() === "陌生人消息");
    if (!el) return false;
    el.scrollIntoView({ behavior: "instant", block: "center" });
    return true;
  }, SELECTORS);
  if (!found) {
    return { ok: false, reason: "当前私信列表中未找到「陌生人消息」折叠文件夹（可能暂无陌生人来信）。" };
  }
  await humanPause(250, 420);

  const pt = await page.evaluate((sel) => {
    const items = [...document.querySelectorAll(sel.imConvItem)];
    const el = items.find((n) => (n.querySelector(sel.imConvName)?.innerText || "").trim() === "陌生人消息");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null;
  }, SELECTORS);

  if (pt) {
    await page.mouse.click(pt.x, pt.y, { label: "open stranger messages folder" });
    await page.waitForSelector(SELECTORS.imStrangerHeader, { timeout: 3000 }).catch(() => {});
  }

  let entered = await page.evaluate((sel) => Boolean(document.querySelector(sel.imStrangerHeader)), SELECTORS).catch(() => false);
  if (!entered) {
    // Fallback direct DOM click in case mouse click hit a transitioning row
    await page.evaluate((sel) => {
      const items = [...document.querySelectorAll(sel.imConvItem)];
      const el = items.find((n) => (n.querySelector(sel.imConvName)?.innerText || "").trim() === "陌生人消息");
      if (el) el.click();
    }, SELECTORS);
    await page.waitForSelector(SELECTORS.imStrangerHeader, { timeout: 3500 }).catch(() => {});
    entered = await page.evaluate((sel) => Boolean(document.querySelector(sel.imStrangerHeader)), SELECTORS).catch(() => false);
  }
  await humanPause(500, 900);
  return entered ? { ok: true } : { ok: false, reason: "点击「陌生人消息」后未进入二级列表。" };
}

async function exitStrangerBox(page) {
  const inBox = await page.evaluate((sel) => Boolean(document.querySelector(sel.imStrangerBackBtn)), SELECTORS).catch(() => false);
  if (!inBox) return;
  try {
    await humanMoveAndClick(page, SELECTORS.imStrangerBackBtn, "exit stranger messages folder");
    await humanPause(450, 800);
  } catch {
    await page.evaluate((sel) => document.querySelector(sel.imStrangerBackBtn)?.click(), SELECTORS).catch(() => {});
  }
}

async function scanChatConversations(page, { maxItems = 40, findTargetName = null } = {}) {
  const seenMap = new Map();
  let staleRounds = 0;

  for (let round = 0; round < 10; round++) {
    const batch = await page.evaluate((sel) => {
      return [...document.querySelectorAll(sel.imConvItem)].map((el) => {
        const name = (el.querySelector(sel.imConvName)?.innerText || el.querySelector(sel.imConvTop)?.children[0]?.innerText || "").trim();
        const time = (el.querySelector(sel.imConvTime)?.innerText || el.querySelector(sel.imConvTop)?.children[1]?.innerText || "").trim();
        const preview = (el.querySelector(sel.imConvBottom)?.children[0]?.innerText || "").trim();
        const badge = el.querySelector(sel.imConvBadge);
        const badgeText = (badge?.innerText || "").trim();
        const avatarSrc = el.querySelector("img")?.getAttribute("src") || "";
        const isSystemFolder = name === "陌生人消息" || name === "系统通知" || name === "小红书官方";
        const isGroupLikely =
          !isSystemFolder &&
          Boolean(avatarSrc.includes("/im-avatar/") || /加入了群聊|退出群聊/.test(preview) || /^[^\s:：]{1,18}:\s/.test(preview));
        const hasUnreadDot = Boolean(badgeText || badge?.querySelector(sel.imConvBadgeInner));
        return { name, time, preview, unreadBadge: badgeText, isUnread: hasUnreadDot, isGroupLikely, isSystemFolder };
      });
    }, SELECTORS);

    const beforeSize = seenMap.size;
    for (const item of batch) {
      if (item.name && !seenMap.has(item.name)) {
        seenMap.set(item.name, item);
      }
    }

    if (findTargetName && seenMap.has(findTargetName)) break;
    if (seenMap.size >= maxItems) break;

    if (seenMap.size === beforeSize) {
      staleRounds++;
      if (staleRounds >= 2) break;
    } else {
      staleRounds = 0;
    }

    const scrolled = await page.evaluate((sel) => {
      const scroller = document.querySelector(sel.imConvList);
      if (!scroller) return false;
      const before = scroller.scrollTop;
      scroller.scrollBy({ top: 520, behavior: "smooth" });
      return scroller.scrollTop !== before || scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 5;
    }, SELECTORS);
    if (!scrolled) break;
    await humanPause(450, 800);
  }

  return [...seenMap.values()].map((item, index) => ({ index, ...item }));
}

async function resolveConversationTarget(page, targetUser) {
  const all = await scanChatConversations(page, { maxItems: 80, findTargetName: targetUser });
  const exact = all.find((c) => c.name === targetUser);
  let chosen = exact || null;

  if (!chosen) {
    const subs = all.filter((c) => !c.isSystemFolder && c.name.includes(targetUser));
    if (subs.length > 1) {
      return {
        found: false,
        code: "AMBIGUOUS_USER",
        ambiguous: true,
        candidates: subs.map((s) => s.name),
        reason: `昵称 "${targetUser}" 匹配到多个会话 [${subs.map((s) => s.name).join("、")}]，为防止误发请传入完整精确昵称。`,
      };
    }
    chosen = subs[0] || null;
  }

  if (!chosen) {
    return {
      found: false,
      code: "USER_NOT_FOUND",
      reason: `未在私信列表（已扫描前 ${all.length} 条会话）中找到 "${targetUser}"。可先用 dm-list --query 检索，或用 dm-send --profile-url 发起首次私信。`,
    };
  }

  if (chosen.isSystemFolder) {
    return {
      found: false,
      code: "SYSTEM_FOLDER_UNSUPPORTED",
      reason:
        chosen.name === "陌生人消息"
          ? '「陌生人消息」是折叠文件夹：请改用 dm-list --stranger-box 查看内部会话，或用 dm-read --stranger-box --user "<对方精确昵称>" 读取具体陌生人消息。'
          : `"${chosen.name}" 是系统折叠文件夹而非单人会话，不支持直接作为私信对象操作。`,
    };
  }

  return { found: true, conversation: chosen };
}

async function clickConversationByExactName(page, exactName) {
  const marked = await page.evaluate(
    ({ sel, name }) => {
      document.querySelectorAll(sel.markerConv).forEach((e) => e.removeAttribute("data-xhs-tkm-conv"));
      const items = [...document.querySelectorAll(sel.imConvItem)];
      const el = items.find(
        (n) => (n.querySelector(sel.imConvName)?.innerText || n.querySelector(sel.imConvTop)?.children[0]?.innerText || "").trim() === name
      );
      if (!el) return false;
      el.setAttribute("data-xhs-tkm-conv", "1");
      return true;
    },
    { sel: SELECTORS, name: exactName }
  );
  if (!marked) return false;
  try {
    await humanMoveAndClick(page, SELECTORS.markerConvSelected, `open chat ${exactName}`);
    return true;
  } finally {
    await page.evaluate((sel) => document.querySelectorAll(sel.markerConv).forEach((e) => e.removeAttribute("data-xhs-tkm-conv")), SELECTORS).catch(() => {});
  }
}

async function inspectActiveChatState(page, { maxMessages = 40 } = {}) {
  return await page.evaluate(
    ({ sel, lim, origin }) => {
      const base = origin || "https://www.xiaohongshu.com";
      const panel = document.querySelector(sel.imMainPanel);
      if (!panel) return { opened: false };

      const headerInfo = panel.querySelector(sel.imChatHeaderInfo);
      const headerAvatar = panel.querySelector(sel.imChatHeaderAvatar);
      const headerName = panel.querySelector(sel.imChatHeaderName)?.innerText?.trim() || "";
      const msgList = panel.querySelector(sel.imMsgList);
      if (!msgList) return { opened: false, headerName };

      const headerClickable = headerInfo ? headerInfo.classList.contains("xhs-im-chat-window__header-info--clickable") : false;
      const avatarSrc = headerAvatar?.getAttribute("src") || "";
      const isGroupChat = Boolean((headerInfo && !headerClickable) || avatarSrc.includes("/im-avatar/"));

      const messages = [];
      let lastTime = "";
      let meCount = 0;
      let otherCount = 0;
      let lastOtherIndex = -1;
      let lastMeIndex = -1;
      let strangerHintIndex = -1;
      let strangerHintText = "";

      for (const el of [...msgList.children]) {
        const cls = (el.className || "").toString();
        if (cls.includes("time-divider")) {
          lastTime = (el.innerText || "").trim();
          continue;
        }
        if (!cls.includes("chat-item")) continue;

        const hintEl = el.querySelector(sel.imHintText);
        if (hintEl) {
          const text = (hintEl.innerText || "").trim();
          const idx = messages.length;
          messages.push({ sender: "system", msgType: "system", time: lastTime, text });
          if (/对方关注或回复你之前|最多只能发\s*1\s*条|回复你之前/.test(text)) {
            strangerHintIndex = idx;
            strangerHintText = text;
          }
          continue;
        }

        const isMe = !!el.querySelector(sel.imBubbleMe) || !!el.querySelector(sel.imBubbleRight);
        const isOther = !!el.querySelector(sel.imBubbleOther) || !!el.querySelector(sel.imBubbleLeft);
        const sender = isMe ? "me" : isOther ? "other" : "system";
        const senderName = el.querySelector(sel.imNickname)?.innerText?.trim() || (isOther && !isGroupChat ? headerName : undefined);
        const messageId = el.getAttribute("data-message-id") || "";

        const imgEl = el.querySelector(sel.imBubbleImage);
        const noteCardEl = el.querySelector(sel.imBubbleNoteCard);
        const textEl = el.querySelector(sel.imBubbleText);
        const voiceEl = el.querySelector(sel.imBubbleVoice);

        let msgObj;
        if (imgEl) {
          msgObj = {
            sender,
            ...(senderName ? { senderName } : {}),
            ...(messageId ? { messageId } : {}),
            msgType: "image",
            time: lastTime,
            text: "[图片]",
            mediaUrl: (imgEl.getAttribute("src") || "").replace(/^http:\/\//i, "https://"),
          };
        } else if (noteCardEl) {
          const coverUrl = (noteCardEl.querySelector(sel.imBubbleNoteCover)?.getAttribute("src") || "").replace(/^http:\/\//i, "https://");
          const isVideoCard = !!noteCardEl.querySelector(sel.imBubbleNoteVideoIcon);
          const rawLines = (noteCardEl.innerText || "").split("\n").map((s) => s.trim()).filter(Boolean);
          const noteTitle = rawLines[0] || "";
          const noteAuthor = rawLines.length > 1 ? rawLines[rawLines.length - 1] : "";
          const cardLink = noteCardEl.querySelector("a")?.getAttribute("href") || "";
          msgObj = {
            sender,
            ...(senderName ? { senderName } : {}),
            ...(messageId ? { messageId } : {}),
            msgType: "note_card",
            time: lastTime,
            text: `[笔记] ${noteTitle}`,
            noteTitle,
            ...(noteAuthor ? { noteAuthor } : {}),
            ...(cardLink ? { noteUrl: new URL(cardLink, base).href } : {}),
            coverUrl,
            isVideoCard,
          };
        } else if (voiceEl) {
          const duration = (voiceEl.innerText || "").trim();
          msgObj = {
            sender,
            ...(senderName ? { senderName } : {}),
            ...(messageId ? { messageId } : {}),
            msgType: "voice",
            duration,
            time: lastTime,
            text: `[语音] ${duration}`.trim(),
          };
        } else if (textEl) {
          msgObj = {
            sender,
            ...(senderName ? { senderName } : {}),
            ...(messageId ? { messageId } : {}),
            msgType: "text",
            time: lastTime,
            text: (textEl.innerText || "").trim(),
          };
        } else {
          const fallbackImg = (el.querySelector(sel.imBubbleImg)?.getAttribute("src") || "").replace(/^http:\/\//i, "https://");
          const fallbackText = (el.querySelector(sel.imBubble)?.innerText || el.innerText || "").trim();
          msgObj = {
            sender,
            ...(senderName ? { senderName } : {}),
            ...(messageId ? { messageId } : {}),
            msgType: fallbackImg ? "emoji" : "text",
            time: lastTime,
            text: fallbackText || (fallbackImg ? "[表情]" : ""),
            ...(fallbackImg ? { mediaUrl: fallbackImg } : {}),
          };
        }

        const idx = messages.length;
        if (sender === "me") {
          meCount++;
          lastMeIndex = idx;
        } else if (sender === "other") {
          otherCount++;
          lastOtherIndex = idx;
        }
        messages.push(msgObj);
      }

      const editor = panel.querySelector(sel.imEditor);
      const hintAfterMyMsg =
        strangerHintIndex >= 0 && lastMeIndex >= 0 && strangerHintIndex > lastMeIndex && strangerHintIndex > lastOtherIndex;
      const unrepliedFirstShot = !isGroupChat && otherCount === 0 && meCount >= 1;
      const hintActive = hintAfterMyMsg || unrepliedFirstShot;

      let conversationState = "CAN_SEND_FIRST";
      if (isGroupChat) {
        conversationState = "GROUP_CHAT";
      } else if (hintActive) {
        conversationState = "WAITING_FOR_REPLY";
      } else if (otherCount > 0) {
        conversationState = "MUTUAL_ACTIVE";
      }

      // P2-2b: Free peerUserId extraction from /chat/<24-hex> URL or data-message-id
      let peerUserId = "";
      if (!isGroupChat) {
        const urlMatch = location.href.match(/\/chat\/([a-f0-9]{24})/i);
        if (urlMatch) peerUserId = urlMatch[1];
        else {
          const openUidMatch = location.href.match(/[?&]openUid=([a-f0-9]{24})/i);
          if (openUidMatch) peerUserId = openUidMatch[1];
        }
      }

      return {
        opened: true,
        headerName,
        ...(peerUserId ? { peerUserId, peerProfileUrl: `${base}/user/profile/${peerUserId}` } : {}),
        isGroupChat,
        editorReady: !!editor,
        conversationState,
        hintActive,
        strangerHintText,
        stats: { meCount, otherCount, total: messages.length, lastMeIndex, lastOtherIndex },
        messages: messages.slice(-lim),
      };
    },
    { sel: SELECTORS, lim: maxMessages, origin: siteOrigin() }
  );
}

/**
 * P2-1: Silently capture & download voice message audio files (up to latest 5 voices)
 * by temporarily muting HTMLMediaElement / Audio, clicking the bubble like a human listening,
 * pausing immediately, and saving the audio stream via page.fetch({ saveAs }) for multimodal transcription!
 */
async function extractAndSaveVoiceAudios(page, chat, maxVoices = 5) {
  const voiceMsgs = (chat?.messages || []).filter((m) => m.msgType === "voice");
  if (!voiceMsgs.length) return [];

  const targets = voiceMsgs.slice(-maxVoices);
  const captured = [];

  // Install transient muted Audio + HTMLMediaElement.prototype.src capture hook
  // (Xiaohongshu reuses a singleton Audio instance and updates `.src` on subsequent voice clicks!)
  await page.evaluate(() => {
    if (window.__xhsOrigAudio) return;
    window.__xhsOrigAudio = window.Audio;
    window.__xhsOrigMediaSrcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
    window.__xhsOrigMediaPlay = HTMLMediaElement.prototype.play;
    window.__xhsAudioCapturedUrl = null;

    if (window.__xhsOrigMediaSrcDesc?.set) {
      Object.defineProperty(HTMLMediaElement.prototype, "src", {
        configurable: true,
        get() {
          return window.__xhsOrigMediaSrcDesc.get.call(this);
        },
        set(v) {
          if (typeof v === "string" && v.startsWith("http")) {
            window.__xhsAudioCapturedUrl = v;
          }
          this.muted = true;
          this.volume = 0;
          return window.__xhsOrigMediaSrcDesc.set.call(this, v);
        },
      });
    }
    HTMLMediaElement.prototype.play = function () {
      if (this.src && this.src.startsWith("http")) {
        window.__xhsAudioCapturedUrl = this.src;
      }
      this.muted = true;
      this.volume = 0;
      try {
        this.pause();
      } catch {
        // ignore
      }
      return Promise.resolve();
    };
    window.Audio = function (src) {
      if (src) window.__xhsAudioCapturedUrl = String(src);
      const a = new window.__xhsOrigAudio(src);
      a.muted = true;
      a.volume = 0;
      return a;
    };
  });

  try {
    for (const vm of targets) {
      await page.evaluate(() => {
        window.__xhsAudioCapturedUrl = null;
      });
      const itemSel = vm.messageId ? chatItemByMessageId(vm.messageId) : "";
      // Scroll first, wait briefly, THEN measure settled coordinates!
      const foundEl = await page.evaluate(
        ({ sel, itemSel, dur }) => {
          let item = itemSel ? document.querySelector(itemSel) : null;
          let voiceEl = item ? item.querySelector(sel.imBubbleVoice) : null;
          if (!voiceEl) {
            const all = [...document.querySelectorAll(sel.imMsgListVoice)];
            voiceEl = all.find((el) => (el.innerText || "").trim() === dur) || null;
          }
          if (!voiceEl) return false;
          voiceEl.scrollIntoView({ behavior: "instant", block: "center" });
          return true;
        },
        { sel: SELECTORS, itemSel, dur: vm.duration || "" }
      );
      if (!foundEl) continue;
      await humanPause(180, 320);

      const pt = await page.evaluate(
        ({ sel, itemSel, dur }) => {
          let item = itemSel ? document.querySelector(itemSel) : null;
          let voiceEl = item ? item.querySelector(sel.imBubbleVoice) : null;
          if (!voiceEl) {
            const all = [...document.querySelectorAll(sel.imMsgListVoice)];
            voiceEl = all.find((el) => (el.innerText || "").trim() === dur) || null;
          }
          if (!voiceEl) return null;
          const r = voiceEl.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        },
        { sel: SELECTORS, itemSel, dur: vm.duration || "" }
      );
      if (!pt) continue;

      await page.mouse.click(pt.x, pt.y, { label: "capture voice audio url" });
      await humanPause(550, 900);

      const audioUrl = await page.evaluate(() => window.__xhsAudioCapturedUrl || null);
      if (audioUrl && audioUrl.startsWith("http")) {
        captured.push({ messageId: vm.messageId || null, duration: vm.duration || "", audioUrl });
      }
      await humanPause(200, 380);
    }
  } finally {
    await page.evaluate(() => {
      if (window.__xhsOrigAudio) {
        window.Audio = window.__xhsOrigAudio;
        delete window.__xhsOrigAudio;
      }
      if (window.__xhsOrigMediaSrcDesc) {
        Object.defineProperty(HTMLMediaElement.prototype, "src", window.__xhsOrigMediaSrcDesc);
        delete window.__xhsOrigMediaSrcDesc;
      }
      if (window.__xhsOrigMediaPlay) {
        HTMLMediaElement.prototype.play = window.__xhsOrigMediaPlay;
        delete window.__xhsOrigMediaPlay;
      }
      delete window.__xhsAudioCapturedUrl;
    }).catch(() => {});
  }

  if (!captured.length) return [];
  const peerDir = `dm_${peerFileKey(chat?.headerName || "unknown")}`;
  const saved = await downloadAudioViaPage(page, captured, peerDir, maxVoices);
  for (const s of saved) {
    const targetMsg =
      (s.messageId && chat.messages.find((m) => m.messageId === s.messageId)) ||
      chat.messages.find((m) => m.msgType === "voice" && !m.localAudioPath && m.duration === s.duration);
    if (targetMsg) {
      targetMsg.audioUrl = s.audioUrl;
      targetMsg.localAudioPath = s.localAudioPath;
    }
  }
  return saved;
}

export async function cmdDmList({ task, page, args }) {
  const check = await preflightRead("dm_list", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  const limit = Math.min(100, Math.max(1, Number(args.limit || 25)));
  const unreadOnly = Boolean(args.unreadOnly);
  const strangerBox = Boolean(args.strangerBox);
  const query = (args.query || "").trim();

  await gotoSafely(task, page, siteUrl("/chat"), { matchPrefix: true });
  await page.waitForSelector(SELECTORS.imConvItem, { timeout: 12000 }).catch(() => {});
  if (!strangerBox) await exitStrangerBox(page);

  try {
    if (strangerBox) {
      const entered = await enterStrangerBox(page);
      if (!entered.ok) {
        return { ok: false, code: "STRANGER_BOX_UNAVAILABLE", reason: entered.reason };
      }
    }

    const scanCap = unreadOnly || query ? Math.max(limit, 80) : limit;
    const rawConvs = await scanChatConversations(page, { maxItems: scanCap });
    const state = await loadState();

    let enriched = rawConvs.map((c) => {
      const tracked = state.dmState?.[c.name] || null;
      let replyDetected = false;
      if (tracked?.state === "WAITING_FOR_REPLY") {
        if (c.isUnread || (tracked.lastSentText && c.preview && !c.preview.includes(tracked.lastSentText.slice(0, 12)))) {
          replyDetected = true;
        }
      }
      const activeNewReply = Boolean(tracked?.state === "MUTUAL_ACTIVE" && c.isUnread && !c.isGroupLikely && !c.isSystemFolder);
      return { ...c, trackedState: tracked?.state || null, replyDetected, activeNewReply };
    });

    if (unreadOnly) enriched = enriched.filter((c) => c.isUnread && !c.isSystemFolder);
    if (query) {
      const q = query.toLowerCase();
      enriched = enriched.filter((c) => c.name.toLowerCase().includes(q) || c.preview.toLowerCase().includes(q));
    }

    const sliced = enriched.slice(0, limit).map((c, idx) => ({ ...c, index: idx }));
    await recordAction("dm_list", { meta: { scannedCount: rawConvs.length, count: sliced.length, unreadOnly, strangerBox } });
    return {
      ok: true,
      strangerBox,
      scannedCount: rawConvs.length,
      unreadOnly,
      ...(query ? { query } : {}),
      count: sliced.length,
      warnings: check.warnings,
      conversations: sliced,
    };
  } finally {
    if (strangerBox) await exitStrangerBox(page);
  }
}

export async function cmdDmRead({ task, page, args }) {
  const user = (args.user || "").trim();
  if (!user) throw new Error("缺少必需参数 --user（私信列表中的对方精确昵称）");

  const check = await preflightRead("dm_read", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  const limit = Math.min(100, Math.max(5, Number(args.limit || 40)));
  const maxImages = Math.min(30, Math.max(1, Number(args.maxImages || 15)));
  const strangerBox = Boolean(args.strangerBox);
  const loadMore = Boolean(args.loadMore);
  const policy = await loadPolicy();
  const shouldSaveImages = args.saveImages !== undefined ? Boolean(args.saveImages) : Boolean(policy.autoSaveImages);
  const shouldSaveVoices = args.saveVoices !== undefined ? Boolean(args.saveVoices) : shouldSaveImages;
  const shouldArchive = !args.noArchive;

  await gotoSafely(task, page, siteUrl("/chat"), { matchPrefix: true });
  await page.waitForSelector(SELECTORS.imConvItem, { timeout: 12000 });
  if (!strangerBox) await exitStrangerBox(page);

  try {
    if (strangerBox) {
      const entered = await enterStrangerBox(page);
      if (!entered.ok) {
        return { ok: false, code: "STRANGER_BOX_UNAVAILABLE", reason: entered.reason };
      }
    }

    const resolved = await resolveConversationTarget(page, user);
    if (!resolved.found) {
      return { ok: false, code: resolved.code, ambiguous: Boolean(resolved.ambiguous), candidates: resolved.candidates, reason: resolved.reason };
    }

    const clicked = await clickConversationByExactName(page, resolved.conversation.name);
    if (!clicked) {
      return { ok: false, code: "CHAT_CLICK_FAILED", reason: `已定位 "${resolved.conversation.name}" 但在列表中未能点击，请重试。` };
    }

    await page.waitForSelector(SELECTORS.imMsgListItems, { timeout: 5000 }).catch(() => {});
    await humanPause(700, 1200);
    await assertSafePage(task, page);

    // Fixed --load-more: always attempt at least 1 upward scroll when explicitly requested!
    let historyScrolls = 0;
    if (loadMore) {
      let prevCount = await page.evaluate((sel) => document.querySelectorAll(sel.imMsgListItems).length, SELECTORS);
      for (let i = 0; i < 4; i++) {
        await page.evaluate((sel) => {
          const list = document.querySelector(sel.imMsgList);
          if (list) list.scrollTop = 0;
        }, SELECTORS);
        historyScrolls++;
        await humanPause(850, 1450);
        const curCount = await page.evaluate((sel) => document.querySelectorAll(sel.imMsgListItems).length, SELECTORS);
        if (curCount <= prevCount || curCount >= Math.max(limit, 60)) break;
        prevCount = curCount;
      }
    }

    const chat = await inspectActiveChatState(page, { maxMessages: loadMore ? Math.max(limit, 60) : limit });
    if (chat.opened && chat.headerName && !chat.isGroupChat) {
      // Zero-cost cached redId hydration
      const cachedPeer = await lookupCachedUser({ userId: chat.peerUserId || "", nickname: chat.headerName });
      if (cachedPeer?.redId) {
        chat.peerRedId = cachedPeer.redId;
      }
      const lastMe = [...(chat.messages || [])].reverse().find((m) => m.sender === "me");
      await updateDmPeerState(chat.headerName, {
        state: chat.conversationState,
        lastSentText: lastMe?.text || "",
        ...(chat.peerUserId ? { peerUserId: chat.peerUserId } : {}),
      });
    }

    const dmWarnings = [...(check.warnings || [])];
    const allImgUrls = chat.opened
      ? (chat.messages || []).filter((m) => m.msgType === "image" && m.mediaUrl).map((m) => m.mediaUrl)
      : [];
    let localImages = [];
    // QA P2-3: Always report accurate totalInMessages even when --save-images false!
    let imageStats = { totalInMessages: allImgUrls.length, savedCount: 0, truncatedCount: 0 };
    if (shouldSaveImages && chat.opened && allImgUrls.length > 0) {
      const picked = selectRecentImages(allImgUrls, maxImages);
      imageStats.truncatedCount = picked.truncatedCount;
      if (picked.selected.length > 0) {
        const peerDir = `dm_${peerFileKey(chat.headerName || user)}`;
        localImages = await downloadImagesViaPage(page, picked.selected, peerDir, maxImages);
        imageStats.savedCount = localImages.length;
      }
      if (picked.truncatedCount > 0) {
        dmWarnings.push(`对话共有 ${picked.total} 张图片，本次优先保存了最近的 ${picked.selected.length} 张（截断最早 ${picked.truncatedCount} 张，如需更多可传 --max-images ${Math.min(30, picked.total)}）`);
      }
    }

    let localVoices = [];
    if (shouldSaveVoices && chat.opened) {
      localVoices = await extractAndSaveVoiceAudios(page, chat, 5);
    }

    let archive = null;
    if (shouldArchive && chat.opened && chat.headerName) {
      archive = await saveDmArchive({ peerName: chat.headerName, chat, localImages, localVoices });
    }

    await recordAction("dm_read", {
      meta: { peer: chat.headerName || user, strangerBox, total: chat.stats?.total || 0, savedImgs: localImages.length, savedVoices: localVoices.length, historyScrolls },
    });
    return { ok: true, strangerBox, historyScrolls, warnings: dmWarnings, chat, localImages, imageStats, localVoices, archive };
  } finally {
    if (strangerBox) await exitStrangerBox(page);
  }
}

export async function cmdDmSend({ task, page, args }) {
  const user = (args.user || "").trim();
  const profileUrl = (args.profileUrl || "").trim();
  const content = (args.content || "").trim();
  const fromNoteId = extractNoteIdFromUrl(args.fromNote);
  const dryRun = Boolean(args.dryRun);
  const allowGroup = Boolean(args.allowGroup);
  const strangerBox = Boolean(args.strangerBox);
  const forceRecheck = Boolean(args.forceRecheck);

  if (!content) throw new Error("缺少必需参数 --content");
  if (!user && !profileUrl) throw new Error("请提供 --user（已有会话昵称）或 --profile-url（从用户主页发起首次私信）");

  // Pre-click local guard: protect unread red badges & save browser time when local state already knows peer is WAITING_FOR_REPLY
  if (user && !forceRecheck) {
    const state = await loadState();
    const tracked = state.dmState?.[user];
    if (tracked?.state === "WAITING_FOR_REPLY") {
      // Quick pre-check: only block locally without opening chat (user can run dm-poll-replies or pass --force-recheck)
      return {
        ok: false,
        blocked: true,
        dryRun,
        code: "WAITING_FOR_REPLY",
        state: "WAITING_FOR_REPLY",
        peer: user,
        fromLocalCache: true,
        reason:
          "本地状态机显示对方尚未回复你的首条私信（已免开窗预拦截，未消耗红点）。请先运行 dm-poll-replies 温和检查对方是否已回复，或传 --force-recheck 进窗实时核验。",
      };
    }

    // QA P1-1: Never falsely apply dm_cold daily cap to --stranger-box or untracked inbound inbox users!
    // Everyone in stranger-box (and untracked inbound inbox threads) messaged us first -> dm_reply!
    const expectedAction = strangerBox || !tracked?.state || tracked?.state === "MUTUAL_ACTIVE" ? "dm_reply" : "dm_cold";
    const preQuota = await preflightCheck(expectedAction, {
      text: content,
      dryRun,
      forceContent: Boolean(args.allowSensitive),
      allowLong: Boolean(args.allowLong),
      skipStatic: Boolean(args._staticChecked),
    });
    if (!preQuota.allowed) {
      return {
        ok: false,
        blocked: true,
        dryRun,
        code: preQuota.blockCode,
        actionType: expectedAction,
        peer: user,
        reason: preQuota.blockReason,
        waitSec: preQuota.waitSec,
      };
    }
  }

  let activePage = page;
  let openedPopupPage = null;

  try {
    if (profileUrl) {
      // Pre-check dm_cold quota before opening profile/popup if cold DM is likely
      const preCold = await preflightCheck("dm_cold", {
        text: content,
        dryRun,
        forceContent: Boolean(args.allowSensitive),
        allowLong: Boolean(args.allowLong),
        skipStatic: Boolean(args._staticChecked),
      });
      if (!preCold.allowed) {
        return {
          ok: false,
          blocked: true,
          dryRun,
          code: preCold.blockCode,
          actionType: "dm_cold",
          peer: profileUrl,
          reason: preCold.blockReason,
          waitSec: preCold.waitSec,
        };
      }

      await gotoSafely(task, page, profileUrl);
      const hasImBtn = await page.evaluate((sel) => !!document.querySelector(sel.profileImBtn), SELECTORS);
      if (!hasImBtn) {
        return {
          ok: false,
          code: "IM_BUTTON_NOT_FOUND",
          reason: "该用户主页未找到私信入口（button.xhs-user-im-btn），可能对方关闭了陌生人私信或需要先关注。",
        };
      }

      // Single-click popup handling (prevents weak-network double-click leaking 2 tabs!)
      const beforeLabels = new Set((await task.tabs()).map((t) => t.label));
      const popupPromise = page.waitForEvent("popup", { timeout: 8000 }).catch(() => null);
      await humanMoveAndClick(page, SELECTORS.profileImBtn, "open user private message");
      let popupPage = await popupPromise;

      if (!popupPage) {
        const afterTabs = await task.tabs();
        const newTab = afterTabs.find((t) => t.label && !beforeLabels.has(t.label));
        if (newTab) popupPage = task.page(newTab.label);
      }

      if (popupPage) {
        openedPopupPage = popupPage;
        activePage = openedPopupPage;
        await activePage.waitForLoadState().catch(() => {});
        await activePage.waitForSelector(SELECTORS.imEditor, { timeout: 12000 }).catch(() => {});
        await humanPause(800, 1400);
      } else {
        await activePage.waitForSelector(SELECTORS.imEditor, { timeout: 8000 }).catch(() => {});
      }
      await assertSafePage(task, activePage);
    } else {
      await gotoSafely(task, page, siteUrl("/chat"), { matchPrefix: true });
      await page.waitForSelector(SELECTORS.imConvItem, { timeout: 12000 });
      if (strangerBox) {
        const entered = await enterStrangerBox(page);
        if (!entered.ok) {
          return { ok: false, code: "STRANGER_BOX_UNAVAILABLE", reason: entered.reason };
        }
      } else {
        await exitStrangerBox(page);
      }

      const resolved = await resolveConversationTarget(page, user);
      if (!resolved.found) {
        return { ok: false, code: resolved.code, ambiguous: Boolean(resolved.ambiguous), candidates: resolved.candidates, reason: resolved.reason };
      }

      if (!allowGroup && resolved.conversation.isGroupLikely) {
        return {
          ok: false,
          blocked: true,
          dryRun,
          code: "GROUP_CHAT_BLOCKED",
          state: "GROUP_CHAT",
          peer: resolved.conversation.name,
          reason: `检测到 "${resolved.conversation.name}" 是群聊而非单人私信（已在打开前预拦截，未消耗未读红点）。如确需发群消息请显式加 --allow-group。`,
        };
      }

      // QA P1-4: Preserve unread red dots on --dry-run! Never click open an unread conversation during dry-run!
      if (dryRun && resolved.conversation.isUnread) {
        const state = await loadState();
        const tracked = state.dmState?.[resolved.conversation.name];
        const expectedAction = strangerBox || !tracked?.state || tracked?.state === "MUTUAL_ACTIVE" ? "dm_reply" : "dm_cold";
        const dryCheck = await preflightCheck(expectedAction, {
          text: content,
          dryRun: true,
          forceContent: Boolean(args.allowSensitive),
          allowLong: Boolean(args.allowLong),
          skipStatic: Boolean(args._staticChecked),
        });
        if (!dryCheck.allowed) {
          return { ok: false, blocked: true, dryRun: true, code: dryCheck.blockCode, actionType: expectedAction, peer: resolved.conversation.name, reason: dryCheck.blockReason, waitSec: dryCheck.waitSec };
        }
        return {
          ok: true,
          dryRun: true,
          unreadProtected: true,
          actionType: expectedAction,
          peer: resolved.conversation.name,
          strangerBox,
          isGroupChat: false,
          latestPreview: resolved.conversation.preview,
          unreadBadge: resolved.conversation.unreadBadge,
          ...(fromNoteId ? { linkedNoteId: fromNoteId } : {}),
          warnings: dryCheck.warnings,
          previewContent: content,
          message: "DRY-RUN 完成（已保护未读红点，未点开会话窗，已通过敏感词/风格/配额校验）。建议正式回复前先用 dm-read 读完对方最新消息。",
        };
      }

      const clicked = await clickConversationByExactName(page, resolved.conversation.name);
      if (!clicked) {
        return { ok: false, code: "CHAT_CLICK_FAILED", reason: `已定位 "${resolved.conversation.name}" 但在列表中未能点击，请重试。` };
      }
      await page.waitForSelector(`${SELECTORS.imMsgList} ${SELECTORS.imMsgItem}`, { timeout: 4500 }).catch(() => {});
      await humanPause(700, 1200);
      await assertSafePage(task, activePage);
    }

    const chat = await inspectActiveChatState(activePage);
    if (!chat.opened || !chat.editorReady) {
      return { ok: false, code: "CHAT_WINDOW_UNREADY", reason: "私信会话窗口或输入框未就绪，可能存在权限限制。", chat };
    }

    const peerName = chat.headerName || user || profileUrl;

    if (chat.isGroupChat && !allowGroup) {
      return {
        ok: false,
        blocked: true,
        dryRun,
        code: "GROUP_CHAT_BLOCKED",
        state: "GROUP_CHAT",
        peer: peerName,
        reason: `检测到 "${peerName}" 是群聊而非单人私信。为避免误在群聊发言触发风控，默认拦截；如确需发群消息请显式加 --allow-group。`,
        chat,
      };
    }

    if (chat.conversationState === "WAITING_FOR_REPLY") {
      await updateDmPeerState(peerName, {
        state: "WAITING_FOR_REPLY",
        hintText: chat.strangerHintText || "对方关注或回复你之前，24小时内最多只能发1条文字消息",
      });
      return {
        ok: false,
        blocked: true,
        dryRun,
        code: "WAITING_FOR_REPLY",
        state: "WAITING_FOR_REPLY",
        peer: peerName,
        reason:
          chat.strangerHintText ||
          "对方尚未关注或回复你的首条私信，按小红书规则 24 小时内最多只能发 1 条文字消息。已自动拦截，请用 dm-poll-replies 等待对方回复后再继续沟通。",
        chat,
      };
    }

    const actionType = chat.conversationState === "MUTUAL_ACTIVE" || chat.isGroupChat ? "dm_reply" : "dm_cold";
    const check = await preflightCheck(actionType, {
      text: content,
      dryRun,
      forceContent: Boolean(args.allowSensitive),
      allowLong: Boolean(args.allowLong),
      skipStatic: Boolean(args._staticChecked),
    });
    if (!check.allowed) {
      return { ok: false, blocked: true, dryRun, code: check.blockCode, actionType, peer: peerName, reason: check.blockReason, waitSec: check.waitSec };
    }
    await applyGlobalPacing(check);

    const lastOther = [...(chat.messages || [])].reverse().find((m) => m.sender === "other");
    if (lastOther) {
      await readingDwell(Math.max(40, lastOther.text.length));
    } else {
      await humanPause(900, 1600);
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        actionType,
        peer: peerName,
        isGroupChat: chat.isGroupChat,
        openedFromProfilePopup: Boolean(openedPopupPage),
        conversationState: chat.conversationState,
        ...(fromNoteId ? { linkedNoteId: fromNoteId } : {}),
        warnings: check.warnings,
        previewContent: content,
        note:
          actionType === "dm_cold"
            ? "这是向陌生人发送的首条消息（对方回复前仅有1次机会），请确保文案礼貌、完整、无导流敏感词。"
            : "双方已有互动，处于可正常交流状态。",
        message: "DRY-RUN 完成：已通过敏感词/防重复/状态机/配额全部校验，未实际发送。",
      };
    }

    await humanMoveAndClick(activePage, SELECTORS.imEditor, "focus private message editor");
    await humanPause(280, 600);
    await humanType(activePage, content);
    await humanPause(480, 1000);
    await activePage.keyboard.press("Enter");
    await humanPause(1500, 2300);

    const toasts = await readToastMessages(activePage);
    await assertSafePage(task, activePage);

    const errorToast = findErrorToast(toasts);
    if (errorToast) {
      return {
        ok: false,
        code: ERROR_TOAST_DETECTED,
        errorToast,
        toasts,
        dryRun: false,
        actionType,
        peer: peerName,
        content,
        verified: false,
        warnings: check.warnings,
        ...(fromNoteId ? { linkedNoteId: fromNoteId } : {}),
        reason: `私信发送后小红书返回错误提示「${errorToast}」，未确认送达（未记录成功配额）。`,
      };
    }

    const afterChat = await inspectActiveChatState(activePage);
    const sentVerified = isDmSendVerified({ beforeChat: chat, afterChat, content });
    const outcome = evaluateWriteOutcome({ toasts, verified: sentVerified });
    if (!outcome.ok) {
      return {
        ok: false,
        code: outcome.code,
        ...(outcome.errorToast ? { errorToast: outcome.errorToast } : {}),
        toasts: outcome.toasts,
        dryRun: false,
        actionType,
        peer: peerName,
        content,
        verified: false,
        afterState: afterChat?.conversationState || chat.conversationState,
        warnings: check.warnings,
        ...(fromNoteId ? { linkedNoteId: fromNoteId } : {}),
        reason:
          outcome.code === ERROR_TOAST_DETECTED
            ? `私信发送后小红书返回错误提示「${outcome.errorToast}」，未确认送达（未记录成功配额）。`
            : "已按下发送，但未在聊天窗口确认到新增的本人消息气泡（未记录成功配额）；请用 dm-read 核实会话后再决定是否重试。",
      };
    }

    if (!chat.isGroupChat) {
      await updateDmPeerState(peerName, {
        state: afterChat.conversationState,
        lastSentText: content,
        lastSentAt: new Date().toISOString(),
        ...(fromNoteId ? { linkedNoteId: fromNoteId } : {}),
      });
    }
    const archive = await saveDmArchive({ peerName, chat: afterChat, linkedNoteId: fromNoteId });
    await recordAction(actionType, {
      text: content,
      meta: { peer: peerName, afterState: afterChat.conversationState, sentVerified: true, linkedNoteId: fromNoteId, toasts },
    });

    return {
      ok: true,
      dryRun: false,
      actionType,
      peer: peerName,
      content,
      verified: true,
      afterState: afterChat.conversationState,
      strangerHintText: afterChat.strangerHintText || null,
      ...(fromNoteId ? { linkedNoteId: fromNoteId } : {}),
      archive,
      toasts,
      warnings: check.warnings,
      message:
        afterChat.conversationState === "WAITING_FOR_REPLY"
          ? "首条私信已发送并核验归档。对方回复前不可再发送，已记入追踪列表，稍后可用 dm-poll-replies 检查对方回复。"
          : "私信已拟人化发送并在聊天窗口核验送达。",
    };
  } finally {
    if (strangerBox) {
      await exitStrangerBox(page).catch(() => {});
    }
    if (openedPopupPage) {
      await openedPopupPage.close().catch(() => {});
    }
  }
}

export async function cmdDmPollReplies({ task, page, args }) {
  const check = await preflightRead("dm_poll", { autoWait: !args.noWait });
  if (!check.allowed) {
    return { ok: false, blocked: true, code: check.blockCode, reason: check.blockReason, waitSec: check.waitSec };
  }

  const state = await loadState();

  await gotoSafely(task, page, siteUrl("/chat"), { matchPrefix: true });
  await page.waitForSelector(SELECTORS.imConvItem, { timeout: 12000 }).catch(() => {});
  await exitStrangerBox(page);

  const convs = await scanChatConversations(page, { maxItems: 60 });

  // P1-3: If "陌生人消息" folder has unread messages, peek at its sub-list WITHOUT clicking individual chats (0 unread dots consumed!)
  let strangerBoxUnreadRaw = [];
  const strangerFolder = convs.find((c) => c.name === "陌生人消息");
  if (strangerFolder?.isUnread) {
    const entered = await enterStrangerBox(page);
    if (entered.ok) {
      try {
        const subConvs = await scanChatConversations(page, { maxItems: 30 });
        strangerBoxUnreadRaw = subConvs.filter((c) => c.isUnread).slice(0, 20);
      } finally {
        await exitStrangerBox(page);
      }
    }
  }

  const {
    waitingPeers,
    newlyReplied,
    stillWaiting,
    activeUnread,
    directUnread,
    strangerBoxUnread,
    groupUnread,
    allUnread,
  } = classifyPollConversations(convs, state.dmState || {}, strangerBoxUnreadRaw);

  await updateInboxSnapshot({
    directUnreadCount: directUnread.length + strangerBoxUnread.length,
    groupUnreadCount: groupUnread.length,
  });

  await recordAction("dm_poll", {
    meta: {
      scannedCount: convs.length,
      newlyReplied: newlyReplied.length,
      activeUnread: activeUnread.length,
      directUnread: directUnread.length,
      groupUnread: groupUnread.length,
      strangerBoxUnread: strangerBoxUnread.length,
    },
  });
  return {
    ok: true,
    scannedCount: convs.length,
    trackedWaitingCount: waitingPeers.length,
    newlyReplied,
    stillWaiting,
    activeUnreadCount: activeUnread.length,
    activeUnread,
    directUnreadCount: directUnread.length,
    directUnread,
    strangerBoxUnreadCount: strangerBoxUnread.length,
    strangerBoxUnread,
    groupUnreadCount: groupUnread.length,
    groupUnread,
    allUnreadCount: allUnread.length,
    allUnread,
    warnings: check.warnings,
  };
}

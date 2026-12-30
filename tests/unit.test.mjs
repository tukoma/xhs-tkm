import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { normalizeArgKey, parseCliArgs, validateCommandArgs } from "../src/scripts/xhs.mjs";
import {
  scanSensitiveContent,
  scanRoboticStyle,
  textSimilarity,
  parseAuditSince,
} from "../src/scripts/lib/risk-guard.mjs";
import { extractNoteIdFromUrl, saveNoteArchive, loadNoteArchive, saveDmArchive, loadDmArchive, listArchives } from "../src/scripts/lib/archive.mjs";
import { acquireRunLock } from "../src/scripts/lib/run-lock.mjs";
import {
  DEFAULT_DATA_DIR,
  resolveAccountSlug,
  resolveAccountDataPaths,
  normalizeSiteHost,
  hostMatchesSite,
  isAllowedSiteUrl,
} from "../src/scripts/lib/config.mjs";
import { classifyRiskControl, clickElementChecked } from "../src/scripts/lib/human-sim.mjs";
import {
  findVerifiedNewComment,
  isDmSendVerified,
  evaluateWriteOutcome,
  classifyCreatorPublishOutcome,
  reactStateMatches,
  pollUntil,
} from "../src/scripts/lib/write-verify.mjs";

test("CLI key normalization handles kebab, snake, and PascalCase", () => {
  assert.equal(normalizeArgKey("dry-run"), "dryRun");
  assert.equal(normalizeArgKey("Dry-Run"), "dryRun");
  assert.equal(normalizeArgKey("profile_url"), "profileUrl");
  assert.equal(normalizeArgKey("SaveImages"), "saveImages");
});

test("parseCliArgs supports --flag value, --flag=value, and booleans", () => {
  const { cmd, args } = parseCliArgs([
    "search",
    "--keyword=周末 出行",
    "--limit=8",
    "--no-wait",
    "--sort",
    "最多点赞",
  ]);
  assert.equal(cmd, "search");
  assert.equal(args.keyword, "周末 出行");
  assert.equal(args.limit, "8");
  assert.equal(args.noWait, true);
  assert.equal(args.sort, "最多点赞");
});

test("validateCommandArgs rejects dangerous typos like dryrun", () => {
  const bad = validateCommandArgs("dm-send", { user: "测试", content: "hi", dryrun: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "INVALID_ARGUMENT");
  assert.deepEqual(bad.unknownArgs, ["dryrun"]);

  const good = validateCommandArgs("dm-send", { user: "测试", content: "hi", dryRun: true, fromNote: "fee000000000000000000002" });
  assert.equal(good.ok, true);
});

test("scanSensitiveContent catches WeChat, homophones, phone numbers, URLs, and payments", () => {
  assert.ok(scanSensitiveContent("加我绿泡泡详聊").length > 0);
  assert.ok(scanSensitiveContent("手机号 13812345678").length > 0);
  assert.ok(scanSensitiveContent("看看 https://example.com").length > 0);
  assert.ok(scanSensitiveContent("先付定金再发货").length > 0);
  assert.equal(scanSensitiveContent("你好，请问这款产品春节前能发货吗？").length, 0);
});

test("scanRoboticStyle catches numbered lists, bot boilerplate, and overly long DMs", () => {
  assert.ok(scanRoboticStyle("请问：\n1. 在哪个区？\n2. 多少钱？", "dm_reply").length > 0);
  assert.ok(scanRoboticStyle("非常感谢您的回复！期待您的好消息！", "dm_reply").length > 0);
  assert.ok(scanRoboticStyle("一".repeat(85), "dm_reply").length > 0);
  assert.equal(scanRoboticStyle("大概下周过去哈 请问几点开门呀，人多不多", "dm_reply").length, 0);
  assert.equal(scanRoboticStyle("哈喽，刚看了你分享的这套工作流挺受启发，想请教下平时主力配哪个模型效果最稳呀？", "dm_cold").length, 0);
});

test("textSimilarity detects near-duplicate spam accurately", () => {
  const sim = textSimilarity("你好，请问这个周末的课程还能报名吗？", "你好请问这个周末的课程还能报名吗");
  assert.ok(sim >= 0.95);
  const diff = textSimilarity("请问停车场怎么收费？", "这门课程适合零基础学习吗？");
  assert.ok(diff < 0.3);
});

test("extractNoteIdFromUrl extracts 24-hex IDs cleanly", () => {
  assert.equal(
    extractNoteIdFromUrl("https://www.xiaohongshu.com/explore/fee000000000000000000002?xsec_token=abc&xsec_source=pc_search"),
    "fee000000000000000000002"
  );
  assert.equal(extractNoteIdFromUrl("fee000000000000000000002"), "fee000000000000000000002");
  assert.equal(extractNoteIdFromUrl("not-a-note"), null);
});

test("archive engine saves, loads, links DM<->Note, and searches offline", async () => {
  const testId = "ffffffffffffffffffffffff";
  const saved = await saveNoteArchive({
    note: { noteId: testId, title: "单元测试防删帖归档", desc: "测试正文内容", authorName: "测试作者", likeCount: "12" },
    comments: [{ id: "c1", author: "路人", content: "测试评论", date: "刚刚", ipLocation: "北京", likes: "0" }],
  });
  assert.equal(saved.noteId, testId);

  const loaded = await loadNoteArchive(testId);
  assert.equal(loaded.note.title, "单元测试防删帖归档");
  assert.equal(loaded.comments.length, 1);

  const dmSaved = await saveDmArchive({
    peerName: "__unit_test_peer__",
    chat: { isGroupChat: false, conversationState: "WAITING_FOR_REPLY", messages: [{ sender: "me", msgType: "text", text: "测试私信" }] },
    linkedNoteId: testId,
  });
  const dm = await loadDmArchive("__unit_test_peer__");
  assert.deepEqual(dm.linkedNoteIds, [testId]);

  const found = await listArchives({ type: "all", query: "单元测试防删帖", limit: 5 });
  assert.ok(found.notes.some((n) => n.noteId === testId));

  // Clean up synthetic test archive files
  await fs.unlink(saved.jsonPath).catch(() => {});
  await fs.unlink(saved.mdPath).catch(() => {});
  await fs.unlink(dmSaved.jsonPath).catch(() => {});
});

test("acquireRunLock serializes concurrent callers cleanly", async () => {
  const tmpLock = path.join(os.tmpdir(), `xhs-unit-lock-${process.pid}-${Date.now()}.lock`);
  const order = [];
  const r1 = await acquireRunLock("test-1", { lockFile: tmpLock, pollMs: 40 });
  order.push("start-1");
  const p2 = acquireRunLock("test-2", { lockFile: tmpLock, pollMs: 40 }).then(async (r2) => {
    order.push("start-2");
    await r2();
    order.push("end-2");
  });
  await new Promise((r) => setTimeout(r, 120));
  order.push("end-1");
  await r1();
  await p2;
  await fs.unlink(tmpLock).catch(() => {});
  assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
});

test("U1 account: strict slug rejects traversal/separators/reserved names and maps isolated data paths", () => {
  for (const bad of ["../evil", "..", "a/b", "a\\b", "a.b", "a b", "", "   ", "-lead", "_lead", "con", "CON", "nul", "com1", "lpt9", "x".repeat(33), "账号"]) {
    const res = resolveAccountSlug(bad);
    assert.equal(res.ok, false, `expected reject: ${JSON.stringify(bad)}`);
    assert.equal(res.code, "INVALID_ARGUMENT");
  }
  for (const bad of [null, undefined, 123, true, {}, ["brand-a"]]) {
    assert.equal(resolveAccountSlug(bad).ok, false, `expected reject: ${String(bad)}`);
  }
  for (const [raw, slug] of [
    ["brand-a", "brand-a"],
    ["Brand_A", "brand_a"],
    ["a", "a"],
    ["acct_123", "acct_123"],
    [" A1-b2 ", "a1-b2"],
  ]) {
    const res = resolveAccountSlug(raw);
    assert.equal(res.ok, true, JSON.stringify(raw));
    assert.equal(res.slug, slug);
  }

  const def = resolveAccountDataPaths(null);
  assert.equal(def.ok, true);
  assert.equal(def.slug, null);
  assert.equal(def.dataDir, DEFAULT_DATA_DIR);
  assert.equal(path.basename(def.dataDir), ".xhs-tkm");
  assert.equal(def.configFile, path.join(DEFAULT_DATA_DIR, "config.json"));
  assert.equal(def.lockFile, path.join(DEFAULT_DATA_DIR, "run.lock"));
  assert.equal(def.archiveNotesDir, path.join(DEFAULT_DATA_DIR, "archive", "notes"));

  const acct = resolveAccountDataPaths("brand-a");
  const root = path.join(DEFAULT_DATA_DIR, "accounts", "brand-a");
  assert.equal(acct.ok, true);
  assert.equal(acct.slug, "brand-a");
  assert.equal(acct.dataDir, root);
  assert.equal(acct.configFile, path.join(root, "config.json"));
  assert.equal(acct.stateFile, path.join(root, "state.json"));
  assert.equal(acct.auditLogFile, path.join(root, "audit.jsonl"));
  assert.equal(acct.runnerDir, path.join(root, "runners"));
  assert.equal(acct.lockFile, path.join(root, "run.lock"));
  assert.equal(acct.archiveNotesDir, path.join(root, "archive", "notes"));
  assert.equal(acct.archiveDmsDir, path.join(root, "archive", "dms"));
  assert.equal(resolveAccountDataPaths("../evil").ok, false);
});

test("U1 site host: normalizes xiaohongshu.com/rednote.com and matches only allowed subdomains", () => {
  assert.equal(normalizeSiteHost("xiaohongshu.com"), "xiaohongshu.com");
  assert.equal(normalizeSiteHost("www.xiaohongshu.com"), "xiaohongshu.com");
  assert.equal(normalizeSiteHost("https://www.rednote.com/explore?x=1"), "rednote.com");
  assert.equal(normalizeSiteHost("CREATOR.REDNOTE.COM:443"), "rednote.com");
  assert.equal(normalizeSiteHost("rednote.com."), "rednote.com");
  for (const bad of ["evil.com", "rednote.com.evil.com", "notrednote.com", "xiaohongshu.com.cn", "", null, undefined]) {
    assert.equal(normalizeSiteHost(bad), null, `expected null: ${String(bad)}`);
  }
  assert.equal(hostMatchesSite("www.xiaohongshu.com", "xiaohongshu.com"), true);
  assert.equal(hostMatchesSite("xiaohongshu.com", "xiaohongshu.com"), true);
  assert.equal(hostMatchesSite("creator.rednote.com", "rednote.com"), true);
  assert.equal(hostMatchesSite("notrednote.com", "rednote.com"), false);
  assert.equal(hostMatchesSite("xiaohongshu.com.evil.com", "xiaohongshu.com"), false);
  assert.equal(isAllowedSiteUrl("https://www.xiaohongshu.com/explore/123", "xiaohongshu.com"), true);
  assert.equal(isAllowedSiteUrl("https://www.rednote.com/explore/123", "xiaohongshu.com"), false);
  assert.equal(isAllowedSiteUrl("https://www.rednote.com/explore/123", "rednote.com"), true);
  assert.equal(isAllowedSiteUrl("https://creator.rednote.com/new/home", "rednote.com"), true);
  assert.equal(isAllowedSiteUrl("https://evil.com/explore", "rednote.com"), false);
  assert.equal(isAllowedSiteUrl("javascript:alert(1)", "xiaohongshu.com"), false);
  assert.equal(isAllowedSiteUrl("not a url", "xiaohongshu.com"), false);
});

test("U1 risk: path-based classification separates /website-login/captcha risk, /website-login* login, and ignores redirectPath query noise", () => {
  const captcha = classifyRiskControl({ url: "https://www.xiaohongshu.com/website-login/captcha?redirectPath=/explore" });
  assert.equal(captcha.riskDetected, true);
  assert.equal(captcha.isCaptchaUrl, true);
  assert.equal(captcha.isLoginUrl, false);
  assert.equal(captcha.loginModal, false);
  assert.equal(captcha.pathname, "/website-login/captcha");

  // The exact false-positive shape: a login URL whose redirectPath query mentions captcha.
  const loginWithCaptchaQuery = classifyRiskControl({
    url: "https://www.xiaohongshu.com/website-login?redirectPath=/website-login/captcha",
  });
  assert.equal(loginWithCaptchaQuery.riskDetected, false);
  assert.equal(loginWithCaptchaQuery.isCaptchaUrl, false);
  assert.equal(loginWithCaptchaQuery.isLoginUrl, true);
  assert.equal(loginWithCaptchaQuery.loginModal, true);

  const loginSubPath = classifyRiskControl({ url: "https://www.xiaohongshu.com/website-login/verify?x=1" });
  assert.equal(loginSubPath.riskDetected, false);
  assert.equal(loginSubPath.loginModal, true);
  assert.equal(loginSubPath.isLoginUrl, true);

  // Non-login pages carrying redirectPath=/website-login/captcha in the query must not trip.
  const exploreQuery = classifyRiskControl({ url: "https://www.xiaohongshu.com/explore?redirectPath=/website-login/captcha" });
  assert.equal(exploreQuery.riskDetected, false);
  assert.equal(exploreQuery.isCaptchaUrl, false);
  assert.equal(exploreQuery.loginModal, false);
  const exploreEncodedQuery = classifyRiskControl({
    url: "https://www.xiaohongshu.com/explore/111111111111111111111111?redirectPath=%2Fwebsite-login%2Fcaptcha",
  });
  assert.equal(exploreEncodedQuery.riskDetected, false);
  assert.equal(exploreEncodedQuery.loginModal, false);

  // A login redirect whose body only contains login copy stays login-required, not risk.
  const loginBody = classifyRiskControl({ url: "https://www.xiaohongshu.com/website-login", bodyText: "请先登录 登录后查看更多" });
  assert.equal(loginBody.loginModal, true);
  assert.equal(loginBody.riskDetected, false);

  // Explicit captcha path wins even when body also has login copy.
  const captchaBody = classifyRiskControl({ url: "https://www.xiaohongshu.com/website-login/captcha", bodyText: "请先登录 安全验证" });
  assert.equal(captchaBody.riskDetected, true);
  assert.equal(captchaBody.isCaptchaUrl, true);

  const verifyParam = classifyRiskControl({ url: "https://www.xiaohongshu.com/explore?verifyType=slide" });
  assert.equal(verifyParam.riskDetected, true);
  assert.equal(verifyParam.isCaptchaUrl, true);

  const creatorLogin = classifyRiskControl({ url: "https://creator.xiaohongshu.com/login?from=homepage" });
  assert.equal(creatorLogin.loginModal, true);
  assert.equal(creatorLogin.isLoginUrl, true);
  assert.equal(creatorLogin.riskDetected, false);
  const rednoteCreatorLogin = classifyRiskControl({ url: "https://creator.rednote.com/login", siteHost: "rednote.com" });
  assert.equal(rednoteCreatorLogin.loginModal, true);
  assert.equal(rednoteCreatorLogin.isLoginUrl, true);

  const notFound = classifyRiskControl({ url: "https://www.xiaohongshu.com/explore/abc?error_code=300031" });
  assert.equal(notFound.isNotFound404, true);
  assert.equal(notFound.riskDetected, false);
  const notFoundPath = classifyRiskControl({ url: "https://www.xiaohongshu.com/404" });
  assert.equal(notFoundPath.isNotFound404, true);

  const riskModal = classifyRiskControl({ url: "https://www.xiaohongshu.com/explore/abc", modalText: "操作过于频繁，请稍后重试" });
  assert.equal(riskModal.riskDetected, true);
  assert.ok(riskModal.matchedTexts.includes("操作过于频繁"));
  assert.equal(classifyRiskControl({ url: "https://www.xiaohongshu.com/explore/abc", captchaEl: true }).riskDetected, true);
  assert.equal(classifyRiskControl({ url: "https://www.xiaohongshu.com/explore/abc", loginModalEl: true }).loginModal, true);
});

test("U1 write-verify pure: outcome precedence, new-comment matching with emoji/state fallback, DM bubble diff, creator redirect rule", async () => {
  assert.equal(evaluateWriteOutcome({ toasts: ["操作失败，请稍后再试"], verified: true }).code, "ERROR_TOAST_DETECTED");
  assert.equal(evaluateWriteOutcome({ toasts: [], verified: false }).code, "WRITE_UNVERIFIED");
  assert.equal(evaluateWriteOutcome({ toasts: ["发布成功"], verified: true }).ok, true);
  assert.equal(evaluateWriteOutcome({ toasts: ["已保存成功，今日上限 1/5"], verified: true }).ok, true);
  assert.equal(evaluateWriteOutcome({ toasts: [], verified: false, errorToast: null }).code, "WRITE_UNVERIFIED");

  // New-rendered-node verification only counts a node whose id was absent before submit.
  const beforeNodes = [{ id: "c1", text: "旧评论" }];
  const afterWithNew = [{ id: "c1", text: "旧评论" }, { id: "c2", text: "新评论内容" }];
  const okMatch = findVerifiedNewComment({ beforeNodes, afterNodes: afterWithNew, content: "新评论内容" });
  assert.equal(okMatch.verified, true);
  assert.equal(okMatch.commentId, "c2");
  assert.equal(okMatch.matchedBy, "dom_text");
  assert.equal(findVerifiedNewComment({ beforeNodes, afterNodes: beforeNodes, content: "新评论内容" }).verified, false);
  // Existing node with identical text is not a new node.
  assert.equal(
    findVerifiedNewComment({ beforeNodes: [{ id: "c1", text: "新评论内容" }], afterNodes: [{ id: "c1", text: "新评论内容" }], content: "新评论内容" }).verified,
    false
  );
  // Emoji stripped fallback when innerText drops emoji image.
  const emojiMatch = findVerifiedNewComment({ beforeNodes: [], afterNodes: [{ id: "c3", text: "太棒了" }], content: "太棒了😀" });
  assert.equal(emojiMatch.verified, true);
  assert.equal(emojiMatch.matchedBy, "dom_text");
  // noteDetailMap fallback when rendered node text differs (emoji rendered as image placeholder).
  const stateMatch = findVerifiedNewComment({
    beforeNodes: [{ id: "c1", text: "旧评论" }],
    afterNodes: [{ id: "c1", text: "旧评论" }, { id: "c2", text: "[表情]" }],
    stateComments: [{ id: "c2", content: "太赞了😀" }],
    content: "太赞了😀",
  });
  assert.equal(stateMatch.verified, true);
  assert.equal(stateMatch.matchedBy, "state_content");
  assert.equal(stateMatch.commentId, "c2");
  // Old state comment id is not accepted as new proof.
  assert.equal(
    findVerifiedNewComment({
      beforeNodes: [{ id: "c1", text: "旧评论" }],
      afterNodes: [{ id: "c1", text: "[表情]" }],
      stateComments: [{ id: "c1", content: "目标内容" }],
      content: "目标内容",
    }).verified,
    false
  );
  // ID-less fallback uses count growth only.
  assert.equal(findVerifiedNewComment({ beforeNodes: [{ id: "", text: "旧" }], afterNodes: [{ id: "", text: "旧" }, { id: "", text: "新" }], content: "新" }).verified, true);

  // DM send verification must see a genuinely new outgoing bubble (not an old same-text one).
  const beforeChat = {
    opened: true,
    stats: { meCount: 1 },
    messages: [
      { sender: "other", msgType: "text", text: "你好" },
      { sender: "me", msgType: "text", text: "之前消息", messageId: "m1" },
    ],
  };
  assert.equal(isDmSendVerified({ beforeChat, content: "新的内容", afterChat: beforeChat }), false);
  assert.equal(isDmSendVerified({ beforeChat, content: "之前消息", afterChat: beforeChat }), false);
  assert.equal(
    isDmSendVerified({
      beforeChat,
      content: "新的内容",
      afterChat: { opened: true, stats: { meCount: 2 }, messages: [...beforeChat.messages, { sender: "me", msgType: "text", text: "新的内容", messageId: "m2" }] },
    }),
    true
  );
  // New-id delta is verified even if the DOM count stayed flat.
  assert.equal(
    isDmSendVerified({
      beforeChat,
      content: "新的内容",
      afterChat: { opened: true, stats: { meCount: 1 }, messages: [...beforeChat.messages, { sender: "me", msgType: "text", text: "新的内容", messageId: "m2" }] },
    }),
    true
  );
  const beforeNoIds = { opened: true, stats: { meCount: 1 }, messages: [{ sender: "me", text: "之前消息" }] };
  assert.equal(
    isDmSendVerified({
      beforeChat: beforeNoIds,
      content: "新的内容",
      afterChat: { opened: true, stats: { meCount: 2 }, messages: [{ sender: "me", text: "之前消息" }, { sender: "me", text: "新的内容" }] },
    }),
    true
  );
  assert.equal(
    isDmSendVerified({
      beforeChat: beforeNoIds,
      content: "新的内容",
      afterChat: { opened: true, stats: { meCount: 2 }, messages: [{ sender: "me", text: "之前消息" }, { sender: "me", text: "与发送内容无关" }] },
    }),
    false
  );
  assert.equal(isDmSendVerified({ beforeChat, content: "新的内容", afterChat: { opened: false } }), false);

  // Creator publish: must redirect off /publish/publish, not just show a success toast.
  assert.equal(
    classifyCreatorPublishOutcome({
      afterUrl: "https://creator.xiaohongshu.com/publish/publish?from=homepage&target=image",
      toasts: ["发布成功"],
      bodySnippet: "发布成功",
    }).verified,
    false
  );
  assert.equal(classifyCreatorPublishOutcome({ afterUrl: "https://creator.xiaohongshu.com/new/note-manager", toasts: [] }).verified, true);
  assert.equal(
    classifyCreatorPublishOutcome({ afterUrl: "https://creator.xiaohongshu.com/publish/success?published=true", toasts: ["发布成功"] }).verified,
    true
  );
  assert.equal(
    classifyCreatorPublishOutcome({ afterUrl: "https://creator.xiaohongshu.com/new/note-manager", toasts: ["发布失败，请稍后再试"] }).errorToast,
    "发布失败，请稍后再试"
  );
  assert.equal(
    classifyCreatorPublishOutcome({ draft: true, afterUrl: "https://creator.xiaohongshu.com/publish/publish", toasts: ["已存入草稿"] }).verified,
    true
  );
  assert.equal(
    classifyCreatorPublishOutcome({ draft: true, afterUrl: "https://creator.xiaohongshu.com/publish/publish", toasts: [] }).verified,
    false
  );

  // React desired-state matching (undefined requests are ignored).
  assert.equal(reactStateMatches({ liked: true, collected: false, followed: false }, { like: true }), true);
  assert.equal(reactStateMatches({ liked: true, collected: false, followed: false }, { like: false }), false);
  assert.equal(reactStateMatches({ liked: true, collected: false, followed: false }, {}), true);

  // pollUntil is bounded and returns the last value.
  let calls = 0;
  const polled = await pollUntil(async () => ++calls, { attempts: 3, intervalMs: 1, isDone: (v) => v >= 5 });
  assert.equal(polled.done, false);
  assert.equal(polled.value, 3);
  assert.equal(polled.attempts, 3);
  let calls2 = 0;
  const polled2 = await pollUntil(async () => ++calls2, { attempts: 5, intervalMs: 1, isDone: (v) => v >= 2 });
  assert.equal(polled2.done, true);
  assert.equal(polled2.attempts, 2);

  // parseAuditSince variants.
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  assert.equal(parseAuditSince("2026-12-29T00:00:00Z", now).sinceMs, Date.parse("2026-12-29T00:00:00Z"));
  assert.equal(parseAuditSince("2h", now).sinceMs, now - 2 * 3600 * 1000);
  assert.equal(parseAuditSince("30m", now).sinceMs, now - 30 * 60 * 1000);
  assert.equal(parseAuditSince("1d", now).sinceMs, now - 24 * 3600 * 1000);
  assert.equal(parseAuditSince("1700000000", now).sinceMs, 1700000000 * 1000);
  assert.equal(parseAuditSince("1700000000000", now).sinceMs, 1700000000000);
  assert.equal(parseAuditSince("not-a-time", now).ok, false);
  assert.equal(parseAuditSince("", now).ok, false);
});

test("U1 click: clickElementChecked verifies viewport, ancestor opacity chain and elementFromPoint hit-test before clicking", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const prev = { document: globalThis.document, window: globalThis.window, getComputedStyle: globalThis.getComputedStyle };
  const makeEl = ({ left = 100, top = 100, width = 100, height = 40, opacity = "1", display = "block", visibility = "visible", parent = null, tagName = "BUTTON" } = {}) => {
    const el = {
      tagName,
      _style: { opacity, display, visibility },
      parentElement: parent,
      getBoundingClientRect() {
        return { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height };
      },
      scrollIntoView() {},
      contains(other) {
        let n = other;
        while (n) {
          if (n === el) return true;
          n = n.parentElement;
        }
        return false;
      },
    };
    return el;
  };

  let target = null;
  let hit = null;
  globalThis.window = { innerWidth: 1000, innerHeight: 800 };
  globalThis.getComputedStyle = (el) => el._style || { opacity: "1", display: "block", visibility: "visible" };
  globalThis.document = {
    querySelector: (sel) => (sel === "#target" ? target : null),
    elementFromPoint: () => hit,
  };
  const events = [];
  const page = {
    async evaluate(fn, arg) {
      return fn(arg);
    },
    mouse: {
      async move(x, y) {
        events.push(["move", x, y]);
      },
      async click(x, y, opts) {
        events.push(["click", x, y, opts?.label]);
      },
    },
  };
  globalThis.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 1, ...args);

  try {
    // Missing element -> no click.
    target = null;
    const missing = await clickElementChecked(page, "#target", { label: "missing" });
    assert.equal(missing.clicked, false);
    assert.equal(missing.code, "ELEMENT_NOT_FOUND");
    assert.equal(events.length, 0);

    // Zero-size element -> not visible.
    target = makeEl({ width: 0, height: 0 });
    const zero = await clickElementChecked(page, "#target");
    assert.equal(zero.clicked, false);
    assert.equal(zero.code, "ELEMENT_NOT_VISIBLE");
    assert.equal(events.length, 0);

    // Ancestor opacity chain product < 0.1 -> transparent, no click.
    const dimParent = makeEl({ opacity: "0.4" });
    target = makeEl({ opacity: "0.2", parent: dimParent });
    hit = target;
    const transparent = await clickElementChecked(page, "#target");
    assert.equal(transparent.clicked, false);
    assert.equal(transparent.code, "ELEMENT_TRANSPARENT");
    assert.equal(events.length, 0);

    // Ancestor display:none / visibility:hidden -> not visible.
    target = makeEl({ parent: makeEl({ display: "none", opacity: "1" }) });
    hit = target;
    const hidden = await clickElementChecked(page, "#target");
    assert.equal(hidden.clicked, false);
    assert.equal(hidden.code, "ELEMENT_NOT_VISIBLE");
    target = makeEl({ parent: makeEl({ visibility: "hidden", opacity: "1" }) });
    const hidden2 = await clickElementChecked(page, "#target");
    assert.equal(hidden2.clicked, false);
    assert.equal(hidden2.code, "ELEMENT_NOT_VISIBLE");

    // Out of viewport -> no click.
    target = makeEl({ left: 2000, top: 100, width: 100, height: 40 });
    hit = target;
    const offscreen = await clickElementChecked(page, "#target");
    assert.equal(offscreen.clicked, false);
    assert.equal(offscreen.code, "ELEMENT_OUT_OF_VIEWPORT");
    assert.equal(events.length, 0);

    // Occluded by another element -> no click.
    const occluder = makeEl({ tagName: "DIV" });
    target = makeEl();
    hit = occluder;
    const occluded = await clickElementChecked(page, "#target");
    assert.equal(occluded.clicked, false);
    assert.equal(occluded.code, "ELEMENT_OCCLUDED");
    assert.equal(events.length, 0);

    // Visible with valid opacity chain and a child hit-target -> clicks at verified point.
    const halfParent = makeEl({ opacity: "0.5" });
    target = makeEl({ opacity: "0.5", parent: halfParent });
    const innerSpan = makeEl({ parent: target, tagName: "SPAN" });
    hit = innerSpan;
    const ok = await clickElementChecked(page, "#target", { label: "confirm action" });
    assert.equal(ok.clicked, true);
    assert.equal(ok.method, "checked_click");
    assert.equal(ok.opacity, 0.25);
    assert.equal(ok.x, 150);
    assert.equal(ok.y, 120);
    assert.deepEqual(events, [
      ["move", 150, 120],
      ["click", 150, 120, "confirm action"],
    ]);

    // A parent/ancestor returned by elementFromPoint is NOT an acceptable hit (it would swallow clicks).
    events.length = 0;
    const wrapper = makeEl();
    target = makeEl({ parent: wrapper });
    hit = wrapper;
    const ancestorHit = await clickElementChecked(page, "#target");
    assert.equal(ancestorHit.clicked, false);
    assert.equal(ancestorHit.code, "ELEMENT_OCCLUDED");
    assert.equal(events.length, 0);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.getComputedStyle = prev.getComputedStyle;
  }
});

test("U1 lock: heartbeat keeps an active lock alive past staleMs; dead PID locks reclaim; release stops the timer", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-u1-lock-"));
  const lockFile = path.join(tmpDir, "run.lock");
  try {
    const release = await acquireRunLock("long-video-upload", { lockFile, staleMs: 220, heartbeatMs: 40, pollMs: 20, graceMs: 0 });
    const first = JSON.parse(await fs.readFile(lockFile, "utf8"));
    assert.equal(first.pid, process.pid);
    assert.equal(first.cmd, "long-video-upload");
    assert.ok(typeof first.heartbeatAt === "number" && first.heartbeatAt >= first.startedAt);
    await new Promise((r) => setTimeout(r, 480)); // > 2x staleMs: without heartbeat this lock would be stale
    const beaten = JSON.parse(await fs.readFile(lockFile, "utf8"));
    assert.ok(beaten.heartbeatAt > first.heartbeatAt, `heartbeatAt should advance (${first.heartbeatAt} -> ${beaten.heartbeatAt})`);

    // A waiter must NOT reclaim the actively heartbeated lock -> LOCK_TIMEOUT while still alive.
    await assert.rejects(
      () => acquireRunLock("waiter", { lockFile, staleMs: 220, heartbeatMs: 40, pollMs: 20, timeoutMs: 160 }),
      (err) => err?.code === "LOCK_TIMEOUT"
    );
    assert.equal(JSON.parse(await fs.readFile(lockFile, "utf8")).pid, process.pid);

    await release();
    await assert.rejects(() => fs.stat(lockFile), (err) => err?.code === "ENOENT");

    // Dead PID lock is reclaimed immediately even inside a large write-grace window.
    const dead = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
    const deadPid = Number(String(dead.stdout || "").trim());
    assert.ok(deadPid > 0);
    await fs.writeFile(
      lockFile,
      JSON.stringify({ pid: deadPid, cmd: "crashed-runner", startedAt: Date.now() - 1000, heartbeatAt: Date.now() - 1000 }),
      "utf8"
    );
    const releaseAfterCrash = await acquireRunLock("after-crash", { lockFile, timeoutMs: 500, pollMs: 20, graceMs: 60000 });
    const reclaimed = JSON.parse(await fs.readFile(lockFile, "utf8"));
    assert.equal(reclaimed.cmd, "after-crash");
    assert.equal(reclaimed.pid, process.pid);

    // Stale startedAt with a live PID is still reclaimable after staleMs (crash-like stale JSON).
    await releaseAfterCrash();
    await fs.writeFile(
      lockFile,
      JSON.stringify({ pid: process.pid, cmd: "stale-heartbeat", startedAt: Date.now() - 5000, heartbeatAt: Date.now() - 5000 }),
      "utf8"
    );
    const releaseStale = await acquireRunLock("after-stale", { lockFile, timeoutMs: 500, pollMs: 20, staleMs: 200, graceMs: 60000 });
    assert.equal(JSON.parse(await fs.readFile(lockFile, "utf8")).cmd, "after-stale");

    // Release stops the heartbeat timer: lock file stays removed afterwards.
    await releaseStale();
    await new Promise((r) => setTimeout(r, 140));
    await assert.rejects(() => fs.stat(lockFile), (err) => err?.code === "ENOENT");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

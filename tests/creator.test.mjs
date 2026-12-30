import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateCommandArgs } from "../src/scripts/xhs.mjs";
import { ACCOUNT_PRESETS, DEFAULT_POLICY } from "../src/scripts/lib/config.mjs";
import {
  weightedTitleLength,
  normalizeVisibility,
  normalizeContentDeclare,
  normalizeScheduleTime,
  scanCreatorCompliance,
  validateCreatorPayload,
  validateCreatorDeleteArgs,
  validateCreatorListTab,
  validateCreatorAnalyticsRange,
} from "../src/scripts/lib/creator-validator.mjs";

test("CLI whitelist registers all 6 Phase 2 creator commands and rejects typos", () => {
  const validPub = validateCommandArgs("creator-publish", {
    title: "测试标题",
    content: "测试正文",
    images: "a.png",
    visibility: "private",
    contentDeclare: "ai",
    dryRun: true,
  });
  assert.equal(validPub.ok, true);

  const badPub = validateCommandArgs("creator-publish", {
    title: "测试",
    dryrun: true,
  });
  assert.equal(badPub.ok, false);
  assert.equal(badPub.code, "INVALID_ARGUMENT");

  assert.equal(validateCommandArgs("creator-list", { tab: "全部", limit: 10 }).ok, true);
  assert.equal(validateCommandArgs("creator-edit", { noteId: "fee000000000000000000001", title: "新标题", dryRun: true }).ok, true);
  assert.equal(validateCommandArgs("creator-visibility", { noteId: "fee000000000000000000001", visibility: "private", dryRun: true }).ok, true);
  assert.equal(validateCommandArgs("creator-delete", { noteId: "fee000000000000000000001", confirm: true }).ok, true);
  assert.equal(validateCommandArgs("creator-analytics", { range: "7d" }).ok, true);
});

test("weightedTitleLength follows Xiaohongshu 40-unit rule (CJK=2, ASCII=1)", () => {
  assert.equal(weightedTitleLength("hello"), 5);
  assert.equal(weightedTitleLength("小红书笔记"), 10);
  assert.equal(weightedTitleLength("周末3天2晚攻略"), 14); // 6 CJK (12) + 2 digits (2) = 14
  assert.equal(weightedTitleLength("一".repeat(20)), 40);
  assert.equal(weightedTitleLength("一".repeat(21)), 42);
});

test("normalizeVisibility defaults safely to 仅自己可见 and normalizes aliases", () => {
  assert.deepEqual(normalizeVisibility(undefined), { ok: true, value: "仅自己可见", key: "private", defaulted: true });
  assert.deepEqual(normalizeVisibility("private"), { ok: true, value: "仅自己可见", key: "private", defaulted: false });
  assert.deepEqual(normalizeVisibility("public"), { ok: true, value: "公开可见", key: "public", defaulted: false });
  assert.deepEqual(normalizeVisibility("公开可见"), { ok: true, value: "公开可见", key: "public", defaulted: false });
  assert.deepEqual(normalizeVisibility("friends"), { ok: true, value: "仅互关好友可见", key: "friends", defaulted: false });
  const bad = normalizeVisibility("everyone");
  assert.equal(bad.ok, false);
});

test("normalizeContentDeclare supports mandatory 2025-2026 AIGC declaration", () => {
  assert.deepEqual(normalizeContentDeclare("ai"), { ok: true, value: "笔记含AI合成内容" });
  assert.deepEqual(normalizeContentDeclare("笔记含AI合成内容"), { ok: true, value: "笔记含AI合成内容" });
  assert.deepEqual(normalizeContentDeclare("fictional"), { ok: true, value: "虚构演绎，仅供娱乐" });
  assert.deepEqual(normalizeContentDeclare("ad"), { ok: true, value: "内容包含营销广告" });
  assert.deepEqual(normalizeContentDeclare("source"), { ok: true, value: "内容来源声明" });
  assert.deepEqual(normalizeContentDeclare(""), { ok: true, value: null });
  assert.equal(normalizeContentDeclare("unknown_tag").ok, false);
});

test("normalizeScheduleTime enforces 1h..14d window and formats YYYY-MM-DD HH:mm", () => {
  const now = new Date("2026-12-16T14:00:00+08:00").getTime();

  const okIso = normalizeScheduleTime("2026-12-16T16:30:00+08:00", now);
  assert.equal(okIso.ok, true);
  assert.equal(okIso.formatted, "2026-12-16 16:30");

  const okPlain = normalizeScheduleTime("2026-12-20 09:15", now);
  assert.equal(okPlain.ok, true);
  assert.equal(okPlain.formatted, "2026-12-20 09:15");

  const tooSoon = normalizeScheduleTime("2026-12-16 14:20", now);
  assert.equal(tooSoon.ok, false);
  assert.equal(tooSoon.code, "INVALID_SCHEDULE_TIME");

  const tooFar = normalizeScheduleTime("2027-01-10 10:00", now);
  assert.equal(tooFar.ok, false);
  assert.equal(tooFar.code, "INVALID_SCHEDULE_TIME");

  const malformed = normalizeScheduleTime("tomorrow morning", now);
  assert.equal(malformed.ok, false);
});

test("scanCreatorCompliance blocks private diversion & advertising extreme words", () => {
  const div = scanCreatorCompliance({ title: "好物推荐", content: "加我绿泡泡领取资料" });
  assert.equal(div.ok, false);
  assert.equal(div.code, "SENSITIVE_CONTENT_BLOCKED");

  const ad = scanCreatorCompliance({ title: "全网最低价！绝对有效", content: "买它稳赚不赔" });
  assert.equal(ad.ok, false);
  assert.equal(ad.code, "AD_EXTREME_WORD_BLOCKED");

  const adOverride = scanCreatorCompliance({ title: "全网最低价评测", content: "客观对比三款产品", allowAdWords: true });
  assert.equal(adOverride.ok, true);
  assert.ok(adOverride.warnings.length > 0);

  const clean = scanCreatorCompliance({ title: "周末咖啡店实测记录", content: "去试了三家手冲，分享下真实口感和环境。" });
  assert.equal(clean.ok, true);
  assert.equal(clean.warnings.length, 0);
});

test("validateCreatorPayload validates files, formats, sizes, title/body/tag limits", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-tdd-"));
  const pngPath = path.join(tmpDir, "card.png");
  const gifPath = path.join(tmpDir, "anim.gif");
  const mp4Path = path.join(tmpDir, "clip.mp4");
  await fs.writeFile(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]));
  await fs.writeFile(gifPath, Buffer.from("GIF89a"));
  await fs.writeFile(mp4Path, Buffer.from("0000ftypmp42"));

  try {
    // 1. Valid image publish
    const okImg = await validateCreatorPayload({
      title: "周末散步路线",
      content: "实测公园沿线，傍晚光线很舒服。",
      images: [pngPath],
      tags: ["#周末出行", "城市漫步"],
      visibility: "private",
      contentDeclare: "ai",
    });
    assert.equal(okImg.ok, true);
    assert.equal(okImg.payload.mediaType, "image");
    assert.deepEqual(okImg.payload.tags, ["周末出行", "城市漫步"]);
    assert.equal(okImg.payload.visibility, "仅自己可见");
    assert.equal(okImg.payload.contentDeclare, "笔记含AI合成内容");

    // 2. Rejects unsupported .gif image
    const badGif = await validateCreatorPayload({
      title: "测试图",
      content: "测试正文",
      images: [gifPath],
    });
    assert.equal(badGif.ok, false);
    assert.equal(badGif.code, "INVALID_MEDIA_FILE");

    // 3. Rejects missing file
    const missing = await validateCreatorPayload({
      title: "测试图",
      content: "测试正文",
      images: [path.join(tmpDir, "nope.png")],
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "MEDIA_FILE_NOT_FOUND");

    // 4. Rejects title > 40 weighted units
    const longTitle = await validateCreatorPayload({
      title: "这是一段明显超过二十个汉字上限的小红书标题内容呀",
      content: "正文",
      images: [pngPath],
    });
    assert.equal(longTitle.ok, false);
    assert.equal(longTitle.code, "TITLE_TOO_LONG");

    // 5. Rejects body > 1000 chars
    const longBody = await validateCreatorPayload({
      title: "正常标题",
      content: "字".repeat(1001),
      images: [pngPath],
    });
    assert.equal(longBody.ok, false);
    assert.equal(longBody.code, "CONTENT_TOO_LONG");

    // 6. Rejects > 10 tags
    const tooManyTags = await validateCreatorPayload({
      title: "正常标题",
      content: "正文",
      images: [pngPath],
      tags: Array.from({ length: 11 }, (_, i) => `标签${i}`),
    });
    assert.equal(tooManyTags.ok, false);
    assert.equal(tooManyTags.code, "TOO_MANY_TAGS");

    // 7. Rejects passing BOTH images and video
    const conflict = await validateCreatorPayload({
      title: "冲突",
      content: "正文",
      images: [pngPath],
      video: mp4Path,
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, "INVALID_ARGUMENT");

    // 8. Valid video publish
    const okVid = await validateCreatorPayload({
      title: "海边日落延时",
      content: "傍晚六点拍的",
      video: mp4Path,
      visibility: "private",
    });
    assert.equal(okVid.ok, true);
    assert.equal(okVid.payload.mediaType, "video");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("creator rate limits enforce strict anti-ban caps across all account presets", () => {
  for (const name of ["new", "normal", "mature"]) {
    const p = ACCOUNT_PRESETS[name];
    assert.ok(p.dailyLimit.creator_publish_public >= 1 && p.dailyLimit.creator_publish_public <= 3);
    assert.ok(p.cooldownSec.creator_publish_public >= 3600);
    assert.ok(p.dailyLimit.creator_draft >= 3);
    assert.ok(p.dailyLimit.creator_edit >= 2);
    assert.ok(p.dailyLimit.creator_delete >= 2);
  }
  assert.ok(DEFAULT_POLICY.cooldownSec.creator_publish_public >= 3600);
  assert.ok(DEFAULT_POLICY.dailyLimit.creator_publish_public <= 3);
});

test("validateCreatorDeleteArgs enforces --confirm safety rail and valid noteId", () => {
  const noConfirm = validateCreatorDeleteArgs({ noteId: "fee000000000000000000001" });
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.code, "CONFIRM_REQUIRED");

  const dryRunOk = validateCreatorDeleteArgs({ noteId: "fee000000000000000000001", dryRun: true });
  assert.equal(dryRunOk.ok, true);

  const badId = validateCreatorDeleteArgs({ noteId: "12345", confirm: true });
  assert.equal(badId.ok, false);
  assert.equal(badId.code, "INVALID_ARGUMENT");

  const okConfirmed = validateCreatorDeleteArgs({ noteId: "fee000000000000000000001", confirm: true });
  assert.equal(okConfirmed.ok, true);

  const draftOk = validateCreatorDeleteArgs({ draft: true, draftId: "draft-1", confirm: true });
  assert.equal(draftOk.ok, true);
  assert.equal(draftOk.mode, "draft");
  assert.equal(draftOk.draftId, "draft-1");
  // v3.5: draft deletion must name a precise target; index alone is rejected.
  const draftIndexOnly = validateCreatorDeleteArgs({ draft: true, index: 0, confirm: true });
  assert.equal(draftIndexOnly.ok, false);
  assert.equal(draftIndexOnly.code, "PRECISE_TARGET_REQUIRED");
});

test("QA Regression: tags cannot bypass sensitive or advertising extreme-word compliance (P1-1)", () => {
  const sensTag = scanCreatorCompliance({
    title: "正常标题",
    content: "正常正文",
    tags: ["生活记录", "加我绿泡泡"],
  });
  assert.equal(sensTag.ok, false);
  assert.equal(sensTag.code, "SENSITIVE_CONTENT_BLOCKED");

  const adTag = scanCreatorCompliance({
    title: "正常标题",
    content: "正常正文",
    tags: ["好物分享", "全网最低"],
  });
  assert.equal(adTag.ok, false);
  assert.equal(adTag.code, "AD_EXTREME_WORD_BLOCKED");
});

test("QA Regression: CLI missing flag values (boolean true) & edit empty strings are rejected (P1-4, P1-5)", async () => {
  const boolTitle = await validateCreatorPayload({
    title: true,
    content: "正文",
    images: ["dummy.png"],
    draft: true,
  });
  assert.equal(boolTitle.ok, false);
  assert.equal(boolTitle.code, "INVALID_ARGUMENT");

  const emptyEditTitle = await validateCreatorPayload({ title: "" }, { isEdit: true });
  assert.equal(emptyEditTitle.ok, false);
  assert.equal(emptyEditTitle.code, "INVALID_ARGUMENT");

  const emptyEditVis = await validateCreatorPayload({ visibility: "" }, { isEdit: true });
  assert.equal(emptyEditVis.ok, false);
  assert.equal(emptyEditVis.code, "INVALID_ARGUMENT");
});

test("QA Regression: calendar overflow schedule date & invalid tab/range/delete-target rejected (P2-1, P2-3, P2-4)", () => {
  const now = new Date("2026-12-16T14:00:00+08:00").getTime();
  const overflow = normalizeScheduleTime("2026-11-48 12:00", now);
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, "INVALID_SCHEDULE_TIME");

  // v3.5: --title-match is accepted by the CLI for draft deletion, but note deletion still requires an exact 24-hex noteId.
  assert.equal(validateCommandArgs("creator-delete", { titleMatch: "测试", draft: true, confirm: true }).ok, true);
  const badDelArg = validateCreatorDeleteArgs({ titleMatch: "测试", confirm: true });
  assert.equal(badDelArg.ok, false);
  assert.equal(badDelArg.code, "INVALID_ARGUMENT");

  assert.equal(validateCreatorListTab("不存在").ok, false);
  assert.equal(validateCreatorListTab("已发布").ok, true);
  assert.equal(validateCreatorAnalyticsRange("90d").ok, false);
  assert.equal(validateCreatorAnalyticsRange("30d").ok, true);
});

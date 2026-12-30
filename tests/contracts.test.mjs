import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateCommandArgs } from "../src/scripts/xhs.mjs";
import {
  validateCreatorPayload,
  validateCreatorDeleteArgs,
  normalizeContentDeclare,
} from "../src/scripts/lib/creator-validator.mjs";
import { validateArtifactFile } from "../tools/validate-artifact.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "src", "scripts", "xhs.mjs");

function runCli(args, { userHome, input } = {}) {
  const env = { ...process.env };
  if (userHome) {
    env.USERPROFILE = userHome;
    env.HOME = userHome;
  }
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    input,
    timeout: 20000,
  });
}

test("contract: creator-publish --dry-run accepts UTF-8 BOM JSON and kebab/snake keys", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-contract-bom-"));
  const home = path.join(tmp, "home");
  const img = path.join(tmp, "cover.png");
  const payloadPath = path.join(tmp, "publish.json");
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(img, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]));
  const payload = {
    images: [img],
    title: "周末城市散步路线",
    content: "实测公园沿线，傍晚光线很舒服。",
    tags: ["周末出行", "城市漫步"],
    visibility: "private",
    "content-declare": "ai",
    "dry-run": true,
  };
  // Disable quiet-hours blocking so this dry-run test is deterministic at any hour.
  await fs.mkdir(path.join(home, ".xhs-tkm"), { recursive: true });
  await fs.writeFile(path.join(home, ".xhs-tkm", "config.json"), JSON.stringify({ quietHours: { start: -1, end: -1 } }), "utf8");
  // Windows PowerShell 5.1 writes a BOM with Set-Content -Encoding UTF8.
  await fs.writeFile(payloadPath, "\uFEFF" + JSON.stringify(payload), "utf8");
  try {
    const res = runCli(["creator-publish", "--json-file", payloadPath], { userHome: home });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.dryRun, true);
    assert.equal(out.offlineValidated, true);
    assert.equal(out.preview.titleWeight, "16/40");
    assert.equal(out.preview.visibility, "仅自己可见");
    assert.equal(out.preview.contentDeclare, "笔记含AI合成内容");
    assert.equal(existsSync(path.join(home, ".xhs-tkm", "audit.jsonl")), false);
    assert.equal(existsSync(path.join(home, ".xhs-tkm", "state.json")), false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("contract: invalid --json-file payload returns structured error and non-zero exit", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-contract-bad-"));
  const home = path.join(tmp, "home");
  const badJson = path.join(tmp, "bad.json");
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(badJson, "{not json", "utf8");
  try {
    const res = runCli(["creator-publish", "--json-file", badJson], { userHome: home });
    assert.notEqual(res.status, 0);
    const err = JSON.parse(res.stderr);
    assert.equal(err.ok, false);
    assert.equal(err.code, "CLI_ERROR");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("contract: missing --json-file emits stderr ENOENT JSON and non-zero exit", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-contract-enoent-"));
  const home = path.join(tmp, "home");
  await fs.mkdir(home, { recursive: true });
  const missing = path.join(tmp, "does-not-exist.json");
  try {
    const res = runCli(["creator-publish", "--json-file", missing, "--dry-run"], { userHome: home });
    assert.equal(res.status, 1);
    assert.equal(String(res.stdout || "").trim(), "");
    const err = JSON.parse(res.stderr);
    assert.equal(err.ok, false);
    assert.equal(err.code, "ENOENT");
    assert.ok(typeof err.error === "string" && err.error.length > 0);
    assert.ok(typeof err.reason === "string" && err.reason.length > 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("contract: missing AI declaration warns but never auto-sets contentDeclare", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-contract-ai-"));
  const img = path.join(tmp, "cover.png");
  await fs.writeFile(img, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  try {
    const res = await validateCreatorPayload({
      title: "正常标题",
      content: "正常正文",
      images: [img],
    });
    assert.equal(res.ok, true);
    assert.equal(res.payload.visibilityKey, "private");
    assert.equal(res.payload.contentDeclare, null);
    assert.ok(res.warnings.some((w) => w.includes("AI")));
    assert.ok(res.warnings.some((w) => w.includes("仅自己可见")));
    assert.equal(normalizeContentDeclare("ai").value, "笔记含AI合成内容");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("contract: tags are deduplicated, # stripped, max 6 warns and max 10 hard-blocks", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-contract-tags-"));
  const img = path.join(tmp, "cover.png");
  await fs.writeFile(img, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  try {
    const seven = await validateCreatorPayload({
      title: "正常标题",
      content: "正常正文",
      images: [img],
      tags: ["#周末", "周末", "出行", "散步", "拍照", "咖啡", "读书", "展览"],
    });
    assert.equal(seven.ok, true);
    assert.deepEqual(seven.payload.tags, ["周末", "出行", "散步", "拍照", "咖啡", "读书", "展览"]);
    assert.ok(seven.warnings.some((w) => w.includes("3~6")));

    const eleven = await validateCreatorPayload({
      title: "正常标题",
      content: "正常正文",
      images: [img],
      tags: Array.from({ length: 11 }, (_, i) => `标签${i}`),
    });
    assert.equal(eleven.ok, false);
    assert.equal(eleven.code, "TOO_MANY_TAGS");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("contract: creator-delete dry-run does not require --confirm, real delete does", () => {
  const noteId = "fee000000000000000000001";
  const dry = validateCreatorDeleteArgs({ noteId, dryRun: true });
  assert.equal(dry.ok, true);
  const real = validateCreatorDeleteArgs({ noteId });
  assert.equal(real.ok, false);
  assert.equal(real.code, "CONFIRM_REQUIRED");
  const draftDry = validateCreatorDeleteArgs({ draft: true, draftId: "draft-abc", dryRun: true });
  assert.equal(draftDry.ok, true);
  const draftPrecise = validateCreatorDeleteArgs({ draft: true, titleMatch: "草稿标题", dryRun: true });
  assert.equal(draftPrecise.ok, true);
  const draftNoTarget = validateCreatorDeleteArgs({ draft: true, dryRun: true });
  assert.equal(draftNoTarget.ok, false);
  assert.equal(draftNoTarget.code, "PRECISE_TARGET_REQUIRED");
  const badDraft = validateCreatorDeleteArgs({ draft: true, draftType: "audio", confirm: true });
  assert.equal(badDraft.ok, false);
  assert.equal(badDraft.code, "INVALID_ARGUMENT");
});

test("contract: CLI rejects unknown command and typo'd dangerous flag", () => {
  const unknown = validateCommandArgs("no-such-command", {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "UNKNOWN_COMMAND");
  const typo = validateCommandArgs("creator-publish", { title: "标题", dryrun: true });
  assert.equal(typo.ok, false);
  assert.equal(typo.code, "INVALID_ARGUMENT");
});

test("contract: validateArtifactFile validates typed publish payload and reports normalized values", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-contract-artifact-"));
  const img = path.join(tmp, "cover.png");
  const artifact = path.join(tmp, "publish.json");
  await fs.writeFile(img, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await fs.writeFile(
    artifact,
    JSON.stringify({
      images: [img],
      title: "周末短途出行",
      content: "公园沿线散步，傍晚光线很舒服。",
      tags: ["周末出行", "城市漫步"],
      visibility: "private",
      "content-declare": "ai",
    }),
    "utf8"
  );
  try {
    const ok = await validateArtifactFile(artifact);
    assert.equal(ok.ok, true);
    assert.equal(ok.payload.titleWeight, 12);
    assert.equal(ok.payload.visibilityKey, "private");
    assert.equal(ok.payload.contentDeclare, "笔记含AI合成内容");
    await fs.writeFile(artifact, JSON.stringify({ title: "缺图", content: "缺图", images: [] }), "utf8");
    const bad = await validateArtifactFile(artifact);
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "INVALID_ARGUMENT");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("contract: artifact validator fails closed on unconfirmed public visibility", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-contract-public-"));
  const img = path.join(tmp, "cover.png");
  const artifact = path.join(tmp, "publish.json");
  await fs.writeFile(img, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await fs.writeFile(
    artifact,
    JSON.stringify({
      images: [img],
      title: "周末短途出行",
      content: "公园沿线散步，傍晚光线很舒服。",
      tags: ["周末出行"],
      visibility: "public",
      contentDeclare: "ai",
    }),
    "utf8"
  );
  try {
    const blocked = await validateArtifactFile(artifact);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "PUBLIC_CONFIRMATION_REQUIRED");
    const confirmed = await validateArtifactFile(artifact, { allowPublic: true });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.payload.visibilityKey, "public");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

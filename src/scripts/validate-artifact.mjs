#!/usr/bin/env node
/**
 * Packaged artifact validator: validate a creator-publish JSON payload against
 * the same validator the CLI uses. Works fully offline (no browser).
 * Usage: node scripts/validate-artifact.mjs <publish.json> [--allow-public]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateCreatorPayload, publicConfirmationFailure } from "./lib/creator-validator.mjs";
import { readJsonFile } from "./lib/json-io.mjs";

function normalizeKey(key) {
  const s = String(key || "").trim();
  if (/[-_]/.test(s)) return s.toLowerCase().replace(/[-_]+([a-z0-9])/g, (_, c) => c.toUpperCase());
  return s.charAt(0).toLowerCase() + s.slice(1);
}

export async function validateArtifactFile(filePath, { allowPublic = false } = {}) {
  const parsed = await readJsonFile(path.resolve(String(filePath)));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, blocked: true, code: "INVALID_ARGUMENT", reason: "publish JSON 的根必须是对象（不能是 null/数组/标量）。" };
  }
  const args = {};
  for (const [key, value] of Object.entries(parsed)) args[normalizeKey(key)] = value;
  const result = await validateCreatorPayload({ ...args, dryRun: true }, { allErrors: false });
  if (!result.ok) return { ok: false, blocked: true, code: result.code, reason: result.reason };
  // Public visibility is an external-facing action. Fail closed unless the caller
  // explicitly records that the user confirmed it (replaces repeated prose reminders).
  if (result.payload.visibilityKey === "public" && !allowPublic) {
    return publicConfirmationFailure({ warnings: result.warnings });
  }
  return {
    ok: true,
    warnings: result.warnings,
    payload: {
      mediaType: result.payload.mediaType,
      files: result.payload.files,
      title: result.payload.title,
      titleWeight: result.payload.titleWeight,
      contentLength: result.payload.content?.length || 0,
      tags: result.payload.tags,
      visibility: result.payload.visibility,
      visibilityKey: result.payload.visibilityKey,
      contentDeclare: result.payload.contentDeclare,
      draft: result.payload.draft,
      schedule: result.payload.schedule,
    },
  };
}

export async function runValidateArtifactCli(cliArgs = process.argv.slice(2)) {
  const file = cliArgs.find((a) => !a.startsWith("--"));
  const allowPublic = cliArgs.includes("--allow-public");
  if (!file) {
    console.log(JSON.stringify({ ok: false, code: "INVALID_ARGUMENT", reason: "用法: node scripts/validate-artifact.mjs <publish.json> [--allow-public]" }, null, 2));
    process.exitCode = 1;
    return;
  }
  try {
    const result = await validateArtifactFile(file, { allowPublic });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (err) {
    console.log(JSON.stringify({ ok: false, code: "INVALID_JSON", reason: err?.message || String(err) }, null, 2));
    process.exitCode = 1;
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) await runValidateArtifactCli();

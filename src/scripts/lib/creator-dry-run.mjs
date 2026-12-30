import { validateCreatorPayload, validateCreatorTarget } from "./creator-validator.mjs";
import { preflightCheck } from "./risk-guard.mjs";

/**
 * creator-edit pre-check messages. Kept in one place so the default CLI path and the
 * --all-errors diagnostic path explain a missing target / missing edit fields the same way.
 */
export const EDIT_PRECHECK_MESSAGES = {
  missingTarget: "请提供 --note-id 或 --title-match 定位要编辑的笔记。",
  missingFields: "请至少提供一个要修改的字段（--title / --content / --tags / --visibility / --content-declare）。",
};

// --schedule only reaches creator-edit because validateCommandArgs gates it to --dry-run --all-errors.
const EDIT_FIELDS = ["title", "content", "tags", "visibility", "original", "contentDeclare", "schedule"];

export function editPrecheckErrors(args = {}) {
  const errors = [];
  const target = validateCreatorTarget(args, { missingMessage: EDIT_PRECHECK_MESSAGES.missingTarget });
  if (!target.ok) errors.push({ code: target.code, reason: target.reason });
  if (!EDIT_FIELDS.some((field) => args[field] !== undefined)) {
    errors.push({ code: "INVALID_ARGUMENT", reason: EDIT_PRECHECK_MESSAGES.missingFields });
  }
  return errors;
}

/**
 * Keep the first occurrence of every code+reason pair, in the order the layers produced them.
 */
export function dedupeValidationErrors(errors = []) {
  const seen = new Set();
  const out = [];
  for (const e of errors) {
    const key = `${e.code}\u0000${e.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ code: e.code, reason: e.reason });
  }
  return out;
}

/**
 * Offline --dry-run --all-errors evaluator shared by the CLI and the creator handlers.
 *
 * Error layers, in order:
 *   1. creator-edit pre-check (missing noteId/titleMatch, no edit field)
 *   2. validateCreatorPayload collect-all (payload, compliance, public confirmation guard)
 *   3. preflightCheck dry-run block, only when the payload itself is valid
 *
 * Nothing here dispatches a browser action or records a real publish/edit.
 */
export async function evaluateCreatorDryRun(
  args = {},
  { isEdit = false, nowMs = Date.now(), requirePublicConfirmation = true, currentVisibilityKey = null } = {}
) {
  const precheckErrors = isEdit ? editPrecheckErrors(args) : [];
  const validated = await validateCreatorPayload(args, {
    isEdit,
    nowMs,
    allErrors: true,
    requirePublicConfirmation,
    confirmedPublic: Boolean(args.confirmedPublic),
    currentVisibilityKey,
  });

  const collected = [...precheckErrors, ...(validated.ok ? [] : validated.errors)];
  let check = null;
  let actionType = null;

  if (validated.ok) {
    const { payload } = validated;
    actionType = isEdit
      ? "creator_edit"
      : payload.draft
        ? "creator_draft"
        : payload.visibilityKey === "public"
          ? "creator_publish_public"
          : "creator_publish_private";
    const combinedText = `${payload.title || ""}\n${payload.content || ""}\n${(payload.tags || []).join(" ")}`.trim();
    check = await preflightCheck(actionType, {
      text: combinedText || null,
      dryRun: true,
      forceContent: Boolean(args.allowSensitive),
      allowLong: true,
      skipDuplicate: isEdit || payload.draft,
    });
    if (!check.allowed) {
      collected.push({ code: check.blockCode, reason: check.blockReason });
    }
  }

  const errors = dedupeValidationErrors(collected);
  if (errors.length > 0) {
    const failure = {
      ok: false,
      blocked: true,
      dryRun: true,
      code: errors[0].code,
      reason: errors[0].reason,
      errors,
    };
    if (check && !check.allowed && check.waitSec !== undefined) failure.waitSec = check.waitSec;
    return failure;
  }

  return { ok: true, dryRun: true, validated, check, actionType, errors: [] };
}

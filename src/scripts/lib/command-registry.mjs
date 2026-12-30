/**
 * Single source of truth for CLI command metadata and MCP tool exposure.
 *
 * Every command in `COMMAND_ALLOWED_ARGS` must have exactly one entry here with:
 *   command, mcpName (snake_case), category, execution (offline|browser),
 *   sideEffect (read|write|destructive), mcpAnnotations, exposeInMcp, requiresConfirm,
 *   supportsDryRun and argDescriptions for every non-locked CLI argument.
 * MCP-exposed commands (`exposeInMcp: true`) also carry a `summary`; CLI-only
 * commands and server-locked args carry no descriptions because nothing emits them.
 *
 * `buildToolInputSchema()` derives the JSON Schema from COMMAND_ALLOWED_ARGS plus the
 * typed argument registries in config.mjs, so CLI parsing, help, validation, MCP schemas
 * and MCP annotations can never drift apart (enforced by tools/check.mjs).
 */
import {
  COMMAND_ALLOWED_ARGS,
  BOOLEAN_ARG_KEYS,
  NUMERIC_ARG_KEYS,
  STRING_LIST_ARG_KEYS,
} from "./config.mjs";

/**
 * Arguments that are locked on the MCP surface:
 * - `space` and `account` are server-enforced sandbox controls (set via CLI flags on
 *   `xhs mcp`) so MCP callers cannot escape the configured TaskSpace/account context.
 * - `jsonFile` reads a server-local file path and has no place in structured tool calls.
 */
export const MCP_LOCKED_ARG_KEYS = Object.freeze(["space", "account", "jsonFile"]);

const BOOLEAN_SET = new Set(BOOLEAN_ARG_KEYS);
const NUMERIC_SET = new Set(NUMERIC_ARG_KEYS);
const STRING_LIST_SET = new Set(STRING_LIST_ARG_KEYS);

/** Baseline descriptions shared across MCP-exposed commands; per-command `args` entries override. */
const BASE_ARG_DESCRIPTIONS = {
  noWait: "Return immediately during a short read cooldown instead of waiting.",
  limit: "Maximum number of items to return.",
  dryRun: "Validate and simulate offline without performing any platform write.",
  allowSensitive: "Allow normally blocked sensitive content (contact info, external links, payment words).",
  allowLong: "Allow text longer than the human-style length ceiling.",
  allowBareUrl: "Allow a note URL without xsec_token (higher 404 and risk-control cost).",
  allowAdWords: "Allow advertising-law extreme words that otherwise fail compliance checks.",
  confirm: "Explicit confirmation required for this guarded action.",
  reason: "Optional human-readable reason recorded in the audit log.",
  noArchive: "Skip writing the local anti-deletion archive for this read.",
  saveImages: "Download note/DM images into the local archive directory.",
  saveVoices: "Download DM voice messages into the local archive directory.",
  loadMore: "Scroll/load additional items beyond the initial batch.",
};

const COMMAND_DEFINITIONS = [
  {
    command: "doctor",
    mcpName: "doctor",
    summary: "One-shot health check: Node, ego-browser availability, login state, archive and quota, with next-step guidance.",
    category: "diagnostics",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {},
  },
  {
    command: "config",
    mcpName: "config",
    summary: "Show or update local policy config (profile, autoSaveImages, requireHumanConfirm); updates require confirm=true.",
    category: "config",
    execution: "offline",
    sideEffect: "write",
    exposeInMcp: true,
    requiresConfirm: true,
    args: {
      profile: "Account maturity preset to apply: new | normal | mature (requires confirm).",
      autoSaveImages: "Whether read commands automatically archive note images (requires confirm).",
      requireHumanConfirm: "Whether public visibility changes require confirmedPublic (requires confirm).",
      show: "Read-only config view. Cannot be combined with update fields.",
    },
  },
  {
    command: "status",
    mcpName: "status",
    summary: "Check login state, nickname/redId, unread counts, archive stats and quota.",
    category: "diagnostics",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      full: "Include the full status breakdown (unread counts, archive and quota details).",
    },
  },
  {
    command: "quota",
    mcpName: "quota",
    summary: "Offline quota, cooldown, circuit-breaker and tracked DM status report (no browser, in-process).",
    category: "diagnostics",
    execution: "offline",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {},
  },
  {
    command: "reset-breaker",
    mcpName: "reset_breaker",
    summary: "Clear the 30-minute circuit breaker after human confirmation; refused within 5 minutes of tripping.",
    category: "config",
    execution: "offline",
    sideEffect: "write",
    exposeInMcp: true,
    requiresConfirm: true,
    args: {
      confirm: "Required explicit confirmation to clear the circuit breaker.",
      reason: "Optional reason recorded in the audit log.",
    },
  },
  {
    command: "warmup",
    mcpName: "warmup",
    summary: "Human-like browse-only warmup session on the explore feed (read-class activity, no writes).",
    category: "session",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      seconds: "Warmup duration in seconds (clamped to 12-90, default 20).",
    },
  },
  {
    command: "hand-off",
    mcpName: "hand_off",
    category: "session",
    execution: "browser",
    sideEffect: "write",
    exposeInMcp: false,
    requiresConfirm: false,
    args: {},
  },
  {
    command: "finish",
    mcpName: "finish",
    category: "session",
    execution: "browser",
    sideEffect: "write",
    exposeInMcp: false,
    requiresConfirm: false,
    args: {},
  },
  {
    command: "feed",
    mcpName: "feed",
    summary: "Read the explore feed items for a channel.",
    category: "explore",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      channel: "Feed channel: 推荐|穿搭|美食|彩妆|影视|职场|情感|家居|游戏|旅行|健身|视频.",
      limit: "Maximum number of feed items to return.",
    },
  },
  {
    command: "search",
    mcpName: "search",
    summary: "Search notes or users with filters and return first-page results.",
    category: "explore",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      keyword: "Search keyword.",
      type: "Result type: 全部|图文|视频|用户.",
      sort: "Sort order: 综合|最新|最多点赞|最多评论|最多收藏.",
      time: "Publish time filter: 不限|一天内|一周内|半年内.",
      scope: "Search scope: 不限|已看过|未看过|已关注.",
      distance: "Location filter: 不限|同城|附近.",
      limit: "Maximum number of results to return.",
    },
  },
  {
    command: "read-note",
    mcpName: "read_note",
    summary: "Read a note (with xsec_token URL), comments and state-enriched fields; optionally archive it.",
    category: "explore",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      url: "Note URL containing xsec_token.",
      maxComments: "Maximum number of comments to collect (legacy alias, capped at 200).",
      maxImages: "Maximum number of images to inspect or download.",
      loadMore: "Load additional comments beyond the initial batch (legacy alias of loadAllComments).",
      expandReplies: "Expand sub-comment replies while reading (legacy alias of clickMoreReplies).",
      loadAllComments: "Scroll and load all comments up to the comment limit, stopping at THE END.",
      commentLimit: "Maximum number of comments to collect (overrides maxComments, capped at 200).",
      clickMoreReplies: "Expand '.show-more' reply buttons while loading comments.",
      replyLimit: "Skip '.show-more' buttons whose reply count exceeds this threshold (default 10).",
      scrollSpeed: "Comment scroll speed: slow | normal | fast.",
      saveImages: "Download note images into the local archive.",
      noArchive: "Skip saving the note into the local archive.",
      allowBareUrl: "Allow a note URL without xsec_token.",
    },
  },
  {
    command: "read-profile",
    mcpName: "read_profile",
    summary: "Read a public user profile page and its visible notes.",
    category: "explore",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      url: "User profile URL.",
      limit: "Maximum number of profile notes to return.",
    },
  },
  {
    command: "my-activity",
    mcpName: "my_activity",
    summary: "Read the logged-in user's own notes, favorites or liked notes.",
    category: "explore",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      tab: "Activity tab: 收藏|点赞|笔记.",
      limit: "Maximum number of items to return.",
    },
  },
  {
    command: "comment",
    mcpName: "comment",
    summary: "Post a comment on a note (write-outcome verified, risk-control and dedup guarded).",
    category: "interact",
    execution: "browser",
    sideEffect: "destructive",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      url: "Note URL containing xsec_token.",
      content: "Comment text.",
    },
  },
  {
    command: "reply-comment",
    mcpName: "reply_comment",
    summary: "Reply to a specific comment or author on a note (write-outcome verified).",
    category: "interact",
    execution: "browser",
    sideEffect: "destructive",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      url: "Note URL containing xsec_token.",
      content: "Reply text.",
      commentId: "Target comment id to reply to.",
      author: "Target comment author nickname (alternative to commentId).",
      matchText: "Substring of the target comment text (alternative locator).",
    },
  },
  {
    command: "react",
    mcpName: "react",
    summary: "Like/unlike, collect/uncollect or follow/unfollow a note, profile or author (idempotent state target).",
    category: "interact",
    execution: "browser",
    sideEffect: "write",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      url: "Note URL containing xsec_token (for like/unlike and collect/uncollect).",
      profileUrl: "User profile URL (for follow/unfollow).",
      like: "Set like state to liked.",
      unlike: "Set like state to not liked.",
      collect: "Set collect state to collected.",
      uncollect: "Set collect state to not collected.",
      follow: "Set follow state to following.",
      unfollow: "Set follow state to not following.",
      allowBareUrl: "Allow a note URL without xsec_token.",
    },
  },
  {
    command: "notifications",
    mcpName: "notifications",
    summary: "List notifications for a tab (mentions, likes or follows).",
    category: "interact",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      tab: "Notification tab: mentions|likes|follows.",
      limit: "Maximum number of notifications to return.",
    },
  },
  {
    command: "reply-notification",
    mcpName: "reply_notification",
    summary: "Reply to a notification comment (write-outcome verified).",
    category: "interact",
    execution: "browser",
    sideEffect: "destructive",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      index: "Zero-based notification index to reply to.",
      author: "Notification author nickname (alternative locator).",
      matchText: "Substring of the notification comment text (alternative locator).",
      content: "Reply text.",
      dryRun: "Validate and locate the notification without clicking or recording quota.",
    },
  },
  {
    command: "like-notification",
    mcpName: "like_notification",
    summary: "Like or unlike a notification comment by id/index/author/text (idempotent skip; write-outcome verified).",
    category: "interact",
    execution: "browser",
    sideEffect: "write",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      commentId: "Notification comment id (from notifications output).",
      index: "Zero-based notification row index (alternative locator).",
      author: "Notification author nickname (alternative locator).",
      matchText: "Substring of the notification comment text (alternative locator).",
      unlike: "Remove the like instead of adding it.",
      dryRun: "Locate and report the target state without clicking or recording quota.",
    },
  },
  {
    command: "dm-list",
    mcpName: "dm_list",
    summary: "List direct-message conversations, optionally filtering unread/stranger/query.",
    category: "dm",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      limit: "Maximum number of conversations to return.",
      unreadOnly: "Only return conversations with unread messages.",
      strangerBox: "Read from the stranger message box.",
      query: "Filter conversations by keyword.",
    },
  },
  {
    command: "dm-read",
    mcpName: "dm_read",
    summary: "Read a direct-message conversation with a peer, archiving notes/images/voice optionally.",
    category: "dm",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      user: "Exact peer nickname.",
      strangerBox: "Read from the stranger message box.",
      limit: "Maximum number of messages to return.",
      maxImages: "Maximum number of images to inspect or download.",
      loadMore: "Load older messages beyond the initial batch.",
      saveImages: "Download DM images into the archive.",
      saveVoices: "Download DM voice messages into the archive.",
      noArchive: "Skip writing the DM archive.",
    },
  },
  {
    command: "dm-send",
    mcpName: "dm_send",
    summary: "Send a direct message to a user (stranger state machine, dedup, quota and write verification).",
    category: "dm",
    execution: "browser",
    sideEffect: "destructive",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      user: "Exact peer nickname.",
      profileUrl: "Peer profile URL (alternative to user).",
      strangerBox: "Send via the stranger message box.",
      content: "Message text.",
      fromNote: "Note id or URL that started the conversation (binds the DM to an archived note).",
      allowGroup: "Allow sending in a group chat.",
      forceRecheck: "Force re-checking chat state before sending.",
    },
  },
  {
    command: "dm-poll-replies",
    mcpName: "dm_poll_replies",
    summary: "Poll DM replies and classify newlyReplied / activeUnread / directUnread / stranger/group unread.",
    category: "dm",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {},
  },
  {
    command: "archive-list",
    mcpName: "archive_list",
    summary: "Offline search of the local anti-deletion archive (notes and DMs, no browser).",
    category: "archive",
    execution: "offline",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      type: "Archive collection: all|notes|dms.",
      query: "Keyword filter over archived records.",
      limit: "Maximum number of archived records to return (capped at 100).",
    },
  },
  {
    command: "archive-get",
    mcpName: "archive_get",
    summary: "Offline read of a full archived note or DM conversation (by note id or exact nickname).",
    category: "archive",
    execution: "offline",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      noteId: "24-hex note id to load from the archive.",
      user: "Exact peer nickname to load DM archives for.",
    },
  },
  {
    command: "creator-publish",
    mcpName: "creator_publish",
    summary: "Publish an image/video note via the creator center (private by default; public requires confirmedPublic).",
    category: "creator",
    execution: "browser",
    sideEffect: "destructive",
    exposeInMcp: true,
    requiresConfirm: true,
    args: {
      type: "Media type override (image|video); normally inferred from --images/--video.",
      title: "Note title (weighted limit 40: Chinese=2, ASCII=1).",
      content: "Note body text (max 1000 chars).",
      images: "Image file paths or http(s) URLs (comma-separated string or string array; URLs are SSRF-checked and downloaded at publish time).",
      video: "Video file path.",
      tags: "Topic tags (comma-separated string or string array, max 10).",
      atUsers: "@ users: nickname, nickname|24hex-userId, or 24hex userId (comma-separated string or string array, max 10; overflow fails with AT_USERS_LIMIT_EXCEEDED).",
      visibility: "Visibility: private|public|friends (default private).",
      draft: "Save as draft instead of publishing.",
      schedule: "Scheduled publish time 'YYYY-MM-DD HH:mm' (1 hour to 14 days ahead).",
      original: "Declare original content.",
      contentDeclare: "AIGC/declaration choice: ai|fictional|ad|source.",
      allErrors: "With dryRun, return all validation errors in one pass.",
      confirmedPublic: "Explicit human confirmation required for public visibility.",
      allowAdWords: "Allow advertising-law extreme words.",
    },
  },
  {
    command: "creator-list",
    mcpName: "creator_list",
    summary: "List creator-center notes for a status tab.",
    category: "creator",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      tab: "Creator note tab: 全部|已发布|审核中|未通过|草稿箱.",
      limit: "Maximum number of notes to return.",
    },
  },
  {
    command: "creator-edit",
    mcpName: "creator_edit",
    summary: "Edit an existing creator note (title/content/tags/visibility); public changes require confirmedPublic.",
    category: "creator",
    execution: "browser",
    sideEffect: "destructive",
    exposeInMcp: true,
    requiresConfirm: true,
    args: {
      noteId: "24-hex note id to edit.",
      titleMatch: "Exact title substring to locate the note (alternative to noteId).",
      title: "New title.",
      content: "New body text.",
      tags: "New topic tags (comma-separated string or string array).",
      visibility: "New visibility: private|public|friends.",
      original: "Update original-content declaration.",
      contentDeclare: "Update AIGC/declaration choice: ai|fictional|ad|source.",
      schedule: "Offline diagnostic only: accepted only with dryRun + allErrors.",
      allErrors: "With dryRun, return all validation errors in one pass.",
      confirmedPublic: "Explicit human confirmation required for public visibility.",
      allowAdWords: "Allow advertising-law extreme words.",
    },
  },
  {
    command: "creator-visibility",
    mcpName: "creator_visibility",
    summary: "Change visibility of an existing creator note; making it public requires confirmedPublic.",
    category: "creator",
    execution: "browser",
    sideEffect: "destructive",
    exposeInMcp: true,
    requiresConfirm: true,
    args: {
      noteId: "24-hex note id to update.",
      titleMatch: "Exact title substring to locate the note (alternative to noteId).",
      visibility: "Target visibility: private|public|friends.",
      confirmedPublic: "Explicit human confirmation required for public visibility.",
    },
  },
  {
    command: "creator-delete",
    mcpName: "creator_delete",
    summary: "Delete a creator note or a precisely targeted draft; requires confirm=true.",
    category: "creator",
    execution: "browser",
    sideEffect: "destructive",
    exposeInMcp: true,
    requiresConfirm: true,
    args: {
      noteId: "24-hex note id to delete.",
      draft: "Target the draft box instead of published notes.",
      draftType: "Draft media type: image|video (or 图文|视频).",
      draftId: "Exact draft id (required with draft unless titleMatch is given).",
      titleMatch: "Exact draft title match for precise targeting.",
      index: "Additional index check (not a precise locator).",
      confirm: "Required explicit confirmation for deletion.",
    },
  },
  {
    command: "creator-analytics",
    mcpName: "creator_analytics",
    summary: "Read creator-center analytics for the last 7 or 30 days.",
    category: "creator",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      range: "Analytics range: 7d|30d.",
    },
  },
  {
    command: "creator-note-stats",
    mcpName: "creator_note_stats",
    summary: "Read single-note creator analytics (core, daily, hourly, sources, audience, fans share, compare with similar) via passive CDP capture.",
    category: "creator",
    execution: "browser",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      noteId: "24-hex creator note id.",
    },
  },
  {
    command: "audit",
    mcpName: "audit",
    summary: "Offline read-only search of the local audit log including rotated archives (no browser).",
    category: "audit",
    execution: "offline",
    sideEffect: "read",
    exposeInMcp: true,
    requiresConfirm: false,
    args: {
      limit: "Maximum number of audit entries to return (1-200, default 20).",
      action: "Filter by action type (e.g. comment, config_update).",
      since: "Only entries at/after this time: ISO 8601, 30m/2h/1d, or epoch 10/13 digits.",
    },
  },
  {
    command: "mcp",
    mcpName: "mcp",
    category: "mcp",
    execution: "offline",
    sideEffect: "write",
    exposeInMcp: false,
    requiresConfirm: false,
    openWorldHint: true,
    args: {},
  },
];

function buildAnnotations(def) {
  return Object.freeze({
    readOnlyHint: def.sideEffect === "read",
    destructiveHint: def.sideEffect === "destructive",
    idempotentHint: def.idempotent ?? def.sideEffect !== "destructive",
    openWorldHint: def.openWorldHint ?? (def.execution === "browser" || def.command === "mcp"),
  });
}

function buildCommandMetadata(def) {
  const allowed = COMMAND_ALLOWED_ARGS[def.command] || [];
  const overrides = def.args || {};
  const exposed = Boolean(def.exposeInMcp);
  const argDescriptions = {};
  if (exposed) {
    for (const key of allowed) {
      if (MCP_LOCKED_ARG_KEYS.includes(key)) continue;
      argDescriptions[key] = overrides[key] ?? BASE_ARG_DESCRIPTIONS[key];
    }
  }
  return Object.freeze({
    command: def.command,
    mcpName: def.mcpName,
    ...(exposed ? { summary: def.summary } : {}),
    category: def.category,
    execution: def.execution,
    sideEffect: def.sideEffect,
    mcpAnnotations: buildAnnotations(def),
    exposeInMcp: exposed,
    requiresConfirm: Boolean(def.requiresConfirm),
    supportsDryRun: allowed.includes("dryRun"),
    argDescriptions: Object.freeze(argDescriptions),
  });
}

export const COMMANDS = Object.freeze(
  Object.fromEntries(COMMAND_DEFINITIONS.map((def) => [def.command, buildCommandMetadata(def)]))
);

export const COMMAND_LIST = Object.freeze(COMMAND_DEFINITIONS.map((def) => COMMANDS[def.command]));

export const COMMAND_BY_MCP_NAME = Object.freeze(
  Object.fromEntries(COMMAND_LIST.map((meta) => [meta.mcpName, meta]))
);

/** JSON Schema fragment for one CLI argument, derived from the typed registries. */
export function buildArgSchema(key, description) {
  if (BOOLEAN_SET.has(key)) {
    return { type: "boolean", description };
  }
  if (NUMERIC_SET.has(key)) {
    return { type: "number", description };
  }
  if (STRING_LIST_SET.has(key)) {
    return {
      anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
      description,
    };
  }
  return { type: "string", description };
}

/**
 * Build the MCP JSON Schema for a CLI command from COMMAND_ALLOWED_ARGS and the typed
 * arg registries, excluding server-locked args (space/account/jsonFile).
 */
export function buildToolInputSchema(command) {
  const meta = COMMANDS[command];
  if (!meta) return null;
  const allowed = COMMAND_ALLOWED_ARGS[command] || [];
  const properties = {};
  for (const key of allowed) {
    if (MCP_LOCKED_ARG_KEYS.includes(key)) continue;
    properties[key] = buildArgSchema(key, meta.argDescriptions[key]);
  }
  return {
    type: "object",
    properties,
    additionalProperties: false,
  };
}

/**
 * MCP tools/list payload. Without `allowWrites` only read-only tools are exposed;
 * with it every `exposeInMcp` command is exposed with its registry annotations.
 */
export function listMcpTools({ allowWrites = false } = {}) {
  return COMMAND_LIST.filter((meta) => meta.exposeInMcp && (allowWrites || meta.sideEffect === "read")).map(
    (meta) => ({
      name: meta.mcpName,
      description: meta.summary,
      inputSchema: buildToolInputSchema(meta.command),
      annotations: { ...meta.mcpAnnotations },
    })
  );
}

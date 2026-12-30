import { TASK_SPACE_NAME } from "./config.mjs";
import { resolveTaskSpace, acquirePage, readLiveInboxSignal } from "./browser-core.mjs";
import {
  cmdStatus,
  cmdDoctorBrowser,
  cmdWarmup,
  cmdFeed,
  cmdSearch,
  cmdReadNote,
  cmdReadProfile,
  cmdMyActivity,
} from "./cmd-explore.mjs";
import {
  cmdComment,
  cmdReplyComment,
  cmdReact,
  cmdNotifications,
  cmdReplyNotification,
  cmdLikeNotification,
} from "./cmd-interact.mjs";
import {
  cmdDmList,
  cmdDmRead,
  cmdDmSend,
  cmdDmPollReplies,
} from "./cmd-dm.mjs";
import {
  cmdCreatorPublish,
  cmdCreatorList,
  cmdCreatorEdit,
  cmdCreatorVisibility,
  cmdCreatorDelete,
  cmdCreatorAnalytics,
  cmdCreatorNoteStats,
} from "./cmd-creator.mjs";

const HANDLERS = {
  status: cmdStatus,
  doctor: cmdDoctorBrowser,
  warmup: cmdWarmup,
  feed: cmdFeed,
  search: cmdSearch,
  "read-note": cmdReadNote,
  "read-profile": cmdReadProfile,
  "my-activity": cmdMyActivity,
  comment: cmdComment,
  "reply-comment": cmdReplyComment,
  react: cmdReact,
  notifications: cmdNotifications,
  "reply-notification": cmdReplyNotification,
  "like-notification": cmdLikeNotification,
  "dm-list": cmdDmList,
  "dm-read": cmdDmRead,
  "dm-send": cmdDmSend,
  "dm-poll-replies": cmdDmPollReplies,
  "creator-publish": cmdCreatorPublish,
  "creator-list": cmdCreatorList,
  "creator-edit": cmdCreatorEdit,
  "creator-visibility": cmdCreatorVisibility,
  "creator-delete": cmdCreatorDelete,
  "creator-analytics": cmdCreatorAnalytics,
  "creator-note-stats": cmdCreatorNoteStats,
};

export async function dispatchBrowserCommand(ego, cmd, args = {}) {
  const spaceName = args.space || TASK_SPACE_NAME;

  if (cmd === "finish") {
    const task = await resolveTaskSpace(ego, spaceName, { createIfMissing: false });
    if (!task) return { ok: true, message: `TaskSpace "${spaceName}" 不存在或已关闭。` };
    await task.finish({ keep: args.keep || [] });
    return { ok: true, message: `已安全关闭 TaskSpace "${spaceName}"。` };
  }

  if (cmd === "hand-off") {
    const task = await resolveTaskSpace(ego, spaceName, { createIfMissing: true });
    await task.handOff();
    return { ok: true, message: "已将 ego-browser 控制权交还给用户，请完成人工操作后再继续。" };
  }

  const handler = HANDLERS[cmd];
  if (!handler) {
    const err = new Error(`未知命令: ${cmd}（运行 node scripts/xhs.mjs --help 查看全量命令）`);
    err.code = "UNKNOWN_COMMAND";
    throw err;
  }

  const { task, page } = await acquirePage(ego, spaceName);
  const result = await handler({ ego, task, page, args });

  // Zero-cost sidebar unread awareness piggybacked on every browser command (like a human glancing at the red dot!)
  if (result && typeof result === "object") {
    const inboxSignal = await readLiveInboxSignal(page);
    if (inboxSignal) {
      result.inboxSignal = inboxSignal;
    }
  }
  return result;
}

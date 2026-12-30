import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR } from "./config.mjs";
import { parseJsonText } from "./json-io.mjs";

export const DEFAULT_STALE_MS = 5 * 60 * 1000;
export const DEFAULT_HEARTBEAT_MS = 15 * 1000;
// Grace period prevents TOCTOU race where Process B sees a newly-created 0-byte file
// right before Process A finishes writing its PID JSON!
export const WRITE_GRACE_MS = 3000;

/** Default lock path follows the live account-scoped DATA_DIR binding. */
export function defaultLockFile() {
  return path.join(DATA_DIR, "run.lock");
}

export function isPidAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function tryClearStaleLock(lockFile, { staleMs = DEFAULT_STALE_MS, graceMs = WRITE_GRACE_MS, now = Date.now() } = {}) {
  try {
    const st = await fs.stat(lockFile);
    const fileAge = now - st.mtimeMs;

    let raw;
    try {
      raw = await fs.readFile(lockFile, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return true;
      return false;
    }

    let info = null;
    try {
      info = parseJsonText(raw);
    } catch {
      // Corrupt/empty lockfile: only clear once it is older than the write grace period.
      if (fileAge < graceMs) return false;
      await fs.unlink(lockFile).catch(() => {});
      return true;
    }

    if (!info || typeof info !== "object" || Array.isArray(info)) {
      if (fileAge < graceMs) return false;
      await fs.unlink(lockFile).catch(() => {});
      return true;
    }

    // A valid JSON lock with a dead PID is safe to reclaim immediately: the process that
    // wrote its own metadata was alive when writing, so a dead PID can only mean a crash.
    if (!isPidAlive(info.pid)) {
      await fs.unlink(lockFile).catch(() => {});
      return true;
    }

    const lastBeatRaw = info.heartbeatAt !== undefined ? info.heartbeatAt : info.startedAt;
    const lastBeat = Number(lastBeatRaw);
    const age = now - (Number.isFinite(lastBeat) && lastBeat > 0 ? lastBeat : st.mtimeMs);
    if (age > staleMs) {
      await fs.unlink(lockFile).catch(() => {});
      return true;
    }
    return false;
  } catch (err) {
    if (err?.code === "ENOENT") return true;
    return false;
  }
}

/**
 * Acquire an exclusive TOCTOU-safe cross-process file lock so concurrent Agents
 * serialize cleanly on ego-browser without race conditions or accidental lock deletion.
 *
 * While held, an unref'd timer refreshes `heartbeatAt` in the lock JSON (and its mtime)
 * every `heartbeatMs` so long operations (>5 min video uploads) are never falsely
 * reclaimed as stale by a waiter, while dead-PID / crashed locks still clear cleanly.
 */
export async function acquireRunLock(
  cmd,
  {
    timeoutMs = 45000,
    pollMs = 350,
    lockFile = defaultLockFile(),
    staleMs = DEFAULT_STALE_MS,
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    graceMs = WRITE_GRACE_MS,
  } = {}
) {
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const effectiveStaleMs = Number(staleMs) > 0 ? Number(staleMs) : DEFAULT_STALE_MS;
  // Always beat well inside the stale window (default 15s beats vs 5min stale).
  const beatEvery = Math.max(
    5,
    Math.min(Number(heartbeatMs) > 0 ? Number(heartbeatMs) : DEFAULT_HEARTBEAT_MS, Math.max(5, Math.floor(effectiveStaleMs / 3)))
  );

  while (Date.now() < deadline) {
    try {
      const handle = await fs.open(lockFile, "wx");
      const startedAt = Date.now();
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, cmd, startedAt, heartbeatAt: startedAt }, null, 2),
          "utf8"
        );
      } finally {
        await handle.close();
      }

      let released = false;
      let chain = Promise.resolve();
      const beat = () => {
        chain = chain
          .then(async () => {
            if (released) return;
            let raw;
            try {
              raw = await fs.readFile(lockFile, "utf8");
            } catch {
              return;
            }
            let info = null;
            try {
              info = parseJsonText(raw);
            } catch {
              return;
            }
            if (!info || info.pid !== process.pid) return;
            const next = { ...info, heartbeatAt: Date.now() };
            const tmp = `${lockFile}.hb-${process.pid}`;
            try {
              await fs.writeFile(tmp, JSON.stringify(next, null, 2), "utf8");
              if (released) {
                await fs.unlink(tmp).catch(() => {});
                return;
              }
              await fs.rename(tmp, lockFile);
            } catch {
              await fs.unlink(tmp).catch(() => {});
            }
          })
          .catch(() => {});
        return chain;
      };

      const timer = setInterval(() => {
        beat();
      }, beatEvery);
      // Never keep the Node process alive solely for the heartbeat timer.
      if (typeof timer.unref === "function") timer.unref();

      return async function release() {
        if (released) return;
        released = true;
        clearInterval(timer);
        await chain.catch(() => {});
        try {
          const raw = await fs.readFile(lockFile, "utf8");
          const info = parseJsonText(raw);
          if (info.pid === process.pid) {
            await fs.unlink(lockFile).catch(() => {});
          }
        } catch {
          // already removed
        }
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const cleared = await tryClearStaleLock(lockFile, { staleMs: effectiveStaleMs, graceMs });
      if (!cleared) {
        await new Promise((r) => setTimeout(r, pollMs));
      }
    }
  }

  let holder = "unknown";
  try {
    holder = await fs.readFile(lockFile, "utf8");
  } catch {
    // ignore
  }
  const err = new Error(`并发锁超时：另一个 Agent 正在操作小红书（${holder.replace(/\s+/g, " ").trim()}），请稍后重试。`);
  err.code = "LOCK_TIMEOUT";
  throw err;
}

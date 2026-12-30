#!/usr/bin/env node
/**
 * Run `node --test` with an isolated temporary HOME so unit tests never read or
 * pollute the developer's real ~/.xhs-tkm data directory.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const tmpHome = mkdtempSync(path.join(os.tmpdir(), "xhs-tkm-test-home-"));
try {
  const res = spawnSync(process.execPath, ["--test", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
  });
  process.exitCode = res.status ?? 1;
} finally {
  rmSync(tmpHome, { recursive: true, force: true });
}

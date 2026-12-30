#!/usr/bin/env node
// Zero-dependency cross-agent installer for xhs-tkm (Node >= 20, Windows / macOS / Linux).
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const SKILL_NAME = "xhs-tkm";
const MIN_NODE_MAJOR = 20;

const AGENTS = [
  { id: "claude", label: "Claude Code", root: path.join(HOME, ".claude"), skillsDir: path.join(HOME, ".claude", "skills") },
  { id: "cursor", label: "Cursor", root: path.join(HOME, ".cursor"), skillsDir: path.join(HOME, ".cursor", "skills") },
  { id: "codex", label: "Codex", root: path.join(HOME, ".codex"), skillsDir: path.join(HOME, ".codex", "skills") },
  { id: "antigravity", label: "Antigravity", root: path.join(HOME, ".gemini", "antigravity"), skillsDir: path.join(HOME, ".gemini", "antigravity", "skills") },
  { id: "opencode", label: "OpenCode", root: path.join(HOME, ".config", "opencode"), skillsDir: path.join(HOME, ".config", "opencode", "skills") },
  { id: "agents", label: "通用 Agents (~/.agents)", root: path.join(HOME, ".agents"), skillsDir: path.join(HOME, ".agents", "skills") },
];

function looksLikeSkill(dir) {
  return existsSync(path.join(dir, "SKILL.md")) && existsSync(path.join(dir, "scripts", "xhs.mjs"));
}

function findSource() {
  for (const dir of [
    path.join(HERE, "dist", SKILL_NAME),
    path.join(HERE, SKILL_NAME),
    HERE,
    path.join(HERE, "src"),
  ]) {
    if (looksLikeSkill(dir)) return dir;
  }
  console.error("找不到 xhs-tkm 源文件（缺少 SKILL.md 或 scripts/xhs.mjs）。请先运行 npm run build，或在解压后的目录运行本脚本。");
  process.exit(1);
}

function findExecutableOnPath(name) {
  const dirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32"
    ? ["", ...String(process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)]
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const USAGE = "用法: node install.mjs [--target <技能目录或父目录>] [--all] [--dry-run] [--uninstall]\n  --target <dir>  写入 <dir>/xhs-tkm；若 <dir> 本身名为 xhs-tkm 则直接写入该目录";
const argv = process.argv.slice(2);
const opts = { target: null, all: false, dryRun: false, uninstall: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--all") opts.all = true;
  else if (a === "--dry-run") opts.dryRun = true;
  else if (a === "--uninstall") opts.uninstall = true;
  else if (a === "--target") {
    const val = argv[i + 1];
    if (!val || val.startsWith("--")) {
      console.error(`缺少 --target 的目录值。\n${USAGE}`);
      process.exit(1);
    }
    opts.target = path.resolve(val);
    i++;
  } else if (a.startsWith("--target=")) {
    const val = a.slice(9);
    if (!val) {
      console.error(`缺少 --target 的目录值。\n${USAGE}`);
      process.exit(1);
    }
    opts.target = path.resolve(val);
  } else if (a === "--help" || a === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else {
    console.error(`未知参数: ${a}\n${USAGE}`);
    process.exit(1);
  }
}

const source = opts.uninstall ? null : findSource();
const targets = opts.target
  ? [{ label: "自定义目录", dest: path.basename(opts.target) === SKILL_NAME ? opts.target : path.join(opts.target, SKILL_NAME) }]
  : (opts.all ? AGENTS : AGENTS.filter((a) => existsSync(a.root))).map((a) => ({ label: a.label, dest: path.join(a.skillsDir, SKILL_NAME) }));
if (!targets.length) targets.push({ label: "通用目录 (~/.agents/skills)", dest: path.join(HOME, ".agents", "skills", SKILL_NAME) });

console.log(`\n=== xhs-tkm ${opts.uninstall ? "卸载" : "一键安装"} ===`);
if (source) console.log(`源目录: ${source}`);
for (const t of targets) {
  console.log(`${opts.dryRun ? "[预览]" : opts.uninstall ? "[卸载]" : "[安装]"} ${t.label} -> ${t.dest}`);
  if (!opts.dryRun) {
    rmSync(t.dest, { recursive: true, force: true });
    if (!opts.uninstall) {
      mkdirSync(path.dirname(t.dest), { recursive: true });
      cpSync(source, t.dest, { recursive: true });
    }
  }
}

if (!opts.uninstall && !opts.dryRun) {
  console.log("\n=== 离线自检 ===");
  const nodeMajor = Number(String(process.versions.node).split(".")[0]);
  console.log(`Node: v${process.versions.node} (${nodeMajor >= MIN_NODE_MAJOR ? "通过" : `需升级 >= ${MIN_NODE_MAJOR}`})`);
  const cli = path.join(targets[0].dest, "scripts", "xhs.mjs");
  const versionRes = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8", windowsHide: true });
  const helpRes = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8", windowsHide: true });
  const version = String(versionRes.stdout || "").trim();
  const cliOk = versionRes.status === 0 && helpRes.status === 0 && version.includes("xhs-tkm");
  console.log(`CLI: ${cliOk ? version : "自检失败（请检查 Node 版本与安装目录）"}`);
  if (!cliOk) {
    if (versionRes.stderr) console.log(versionRes.stderr.trim());
    if (helpRes.stderr) console.log(helpRes.stderr.trim());
    process.exitCode = 1;
  }
  const ego = findExecutableOnPath("ego-browser");
  console.log(`ego-browser: ${ego ? `已检测到 (${ego})` : "未检测到（仅影响实时浏览/互动/发布；离线校验与归档命令仍可用）"}`);

  console.log("\n=== 安装完成 ===");
  console.log(`已安装到: ${targets.map((t) => t.dest).join(", ")}`);
  console.log("下一步：在你的 AI 工具中直接说明本次想在小红书上做什么（任务场景由你当次决定，技能不预设场景）。");
  console.log("如需先做环境体检，请在技能目录运行: node scripts/xhs.mjs doctor");
  console.log("实时操作前请确认 ego-browser 已安装并启动；首次登录/验证由你在浏览器中完成。");
}

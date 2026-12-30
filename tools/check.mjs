#!/usr/bin/env node
/**
 * Zero-dependency contract checker for docs, CLI surface, selectors and policy tables.
 * Run: node tools/check.mjs
 */
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  APP_NAME,
  APP_VERSION,
  TASK_SPACE_NAME,
  DEFAULT_DATA_DIR,
  COMMAND_ALLOWED_ARGS,
  DEFAULT_POLICY,
  ACCOUNT_PRESETS,
  SELECTORS,
  CREATOR_LIMITS,
  BOOLEAN_ARG_KEYS,
  NUMERIC_ARG_KEYS,
  STRING_LIST_ARG_KEYS,
} from "../src/scripts/lib/config.mjs";
import {
  COMMANDS,
  COMMAND_LIST,
  MCP_LOCKED_ARG_KEYS,
  buildToolInputSchema,
  listMcpTools,
} from "../src/scripts/lib/command-registry.mjs";
import { OFFLINE_COMMANDS } from "../src/scripts/xhs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "src");
const failures = [];
const passes = [];
const fail = (check, detail) => failures.push({ check, detail });
const pass = (check, detail = "") => passes.push({ check, detail });

async function read(rel) {
  return await fs.readFile(path.join(ROOT, rel), "utf8");
}

async function exists(rel) {
  try {
    await fs.access(path.join(ROOT, rel));
    return true;
  } catch {
    return false;
  }
}

async function listFiles(dirRel, ext) {
  const out = [];
  async function walk(absDir, relDir) {
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const childAbs = path.join(absDir, ent.name);
      if (ent.isDirectory()) await walk(childAbs, childRel);
      else if (!ext || childRel.endsWith(ext)) out.push(childRel);
    }
  }
  await walk(path.join(ROOT, dirRel), dirRel.replaceAll("\\", "/"));
  return out.sort();
}

async function allRepoFiles() {
  const out = [];
  async function walk(absDir, relDir) {
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (["node_modules", ".git", "dist", "workspace", ".tmp", ".scratch"].includes(ent.name)) continue;
      const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory()) await walk(path.join(absDir, ent.name), childRel);
      else out.push(childRel.replaceAll("\\", "/"));
    }
  }
  await walk(ROOT, "");
  return out;
}

// ---------- 1. package / version / boundaries ----------
const pkg = JSON.parse(await read("package.json"));
if (pkg.dependencies || pkg.devDependencies) fail("package.json", "runtime/dev dependencies must stay empty (zero-dependency contract)");
else pass("package.json", "zero dependencies");
if (!/^>=\s*20/.test(String(pkg.engines?.node || ""))) fail("package.json", `engines.node must be >=20, got ${pkg.engines?.node || "(missing)"}`);
for (const script of ["check", "lint", "test", "build", "release"]) {
  if (!pkg.scripts?.[script]) fail("package.json", `missing script: ${script}`);
}
if (!(await exists("VERSION")) || (await read("VERSION")).trim() !== pkg.version) {
  fail("version", `VERSION file missing or != package.json version ${pkg.version}`);
} else pass("version", `VERSION = package.json = ${pkg.version}`);
const testFiles = (await listFiles("tests", ".test.mjs")).map((f) => path.posix.basename(f));
for (const f of testFiles) {
  if (!String(pkg.scripts?.test || "").includes(`tests/${f}`)) fail("test-script", `npm test does not include tests/${f}`);
}

const srcFiles = await listFiles("src");
const badSrc = srcFiles.filter(
  (f) => !(f === "src/SKILL.md" || f.startsWith("src/references/") || f.startsWith("src/schemas/") || f.startsWith("src/scripts/"))
);
if (badSrc.length) fail("boundaries", `unexpected file in publishable src/: ${badSrc.join(", ")}`);
else pass("boundaries", `${srcFiles.length} publishable source files under allowed src/ paths`);
for (const required of [
  "src/SKILL.md",
  "src/scripts/xhs.mjs",
  "src/scripts/lib/dispatcher.mjs",
  "src/scripts/validate-artifact.mjs",
  "src/schemas/creator-publish.schema.json",
]) {
  if (!(await exists(required))) fail("boundaries", `missing required source file: ${required}`);
}

// ---------- 2. syntax / imports ----------
const allMjs = [
  ...(await listFiles("src", ".mjs")),
  ...(await listFiles("tools", ".mjs")),
  ...(await listFiles("tests", ".mjs")),
  ...(await listFiles("evals", ".mjs")),
  ...((await exists("install.mjs")) ? ["install.mjs"] : []),
];
let syntaxErrors = 0;
for (const file of allMjs) {
  const res = spawnSync(process.execPath, ["--check", path.join(ROOT, file)], { encoding: "utf8" });
  if (res.status !== 0) {
    syntaxErrors++;
    fail("syntax:" + file, (res.stderr || res.stdout || "").trim().slice(0, 500));
  }
  const text = await read(file);
  for (const m of text.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
    const spec = m[1];
    if (!spec.startsWith("node:") && !spec.startsWith("./") && !spec.startsWith("../")) {
      fail("imports:" + file, `non-standard import: ${spec}`);
    }
  }
}
if (!syntaxErrors && !failures.some((f) => f.check.startsWith("syntax:") || f.check.startsWith("imports:"))) {
  pass("syntax", `${allMjs.length} .mjs files parse with only node:/relative imports`);
}

// ---------- 3. SKILL contract ----------
const skill = await read("src/SKILL.md");
const skillBytes = Buffer.byteLength(skill, "utf8");
if (skillBytes > 1600) fail("skill-size", `SKILL.md is ${skillBytes} bytes > 1600; keep the install entry minimal and move rules to executable checks`);
else pass("skill-size", `${skillBytes} bytes <= 1600`);
const fm = skill.match(/^---\r?\n([\s\S]*?)\r?\n---/);
if (!fm) fail("skill-frontmatter", "SKILL.md must start with YAML frontmatter");
else {
  const block = fm[1];
  const nameM = block.match(/^name:\s*(.+)$/m);
  const descLines = block.split(/\r?\n/);
  const descIdx = descLines.findIndex((l) => /^description:\s*/.test(l));
  let desc = null;
  if (descIdx >= 0) {
    const first = descLines[descIdx].replace(/^description:\s*/, "").trim();
    if (/^[>|][+-]?$/.test(first)) {
      const parts = [];
      for (let i = descIdx + 1; i < descLines.length && /^\s+/.test(descLines[i]); i++) parts.push(descLines[i].trim());
      desc = parts.join(" ").trim();
    } else {
      desc = first.replace(/^["']|["']$/g, "");
    }
  }
  if (!nameM || nameM[1].trim() !== "xhs-tkm") fail("skill-frontmatter", `missing or wrong name: ${nameM?.[1] || "(missing)"}`);
  if (desc === null) fail("skill-frontmatter", "missing description");
  else {
    if (desc.length > 1024) fail("skill-frontmatter", `description ${desc.length} chars > 1024`);
    if (desc.length < 30) fail("skill-frontmatter", "description too short to route the skill");
    if (!/xiaohongshu|小红书/i.test(desc.slice(0, 250))) fail("skill-frontmatter", "trigger terms must appear within first 250 chars of description");
    if (!desc.includes("xhs-tkm")) fail("skill-frontmatter", "description must name the skill itself");
  }
  const ver = block.match(/version:\s*"([^"]+)"/);
  if (!ver) fail("skill-frontmatter", "frontmatter missing metadata.version");
  else if (ver[1] !== pkg.version) fail("skill-frontmatter", `SKILL.md version ${ver[1]} != package.json ${pkg.version}`);
}
if (/\b(?:src|tools|tests|evals)\//.test(skill) || /\bnpm run\b/.test(skill) || /package\.json/.test(skill)) {
  fail("skill-devrefs", "src/SKILL.md must not reference dev-only paths or npm scripts");
} else pass("skill-devrefs", "SKILL.md only uses packaged paths");
if (!skill.includes("node scripts/xhs.mjs --help")) fail("skill-entry", "SKILL.md missing installed CLI entry `node scripts/xhs.mjs --help`");
if (!skill.includes("node scripts/validate-artifact.mjs")) fail("skill-entry", "SKILL.md missing packaged validator entry `node scripts/validate-artifact.mjs`");
// SKILL.md carries routing, judgment and red lines only. CLI flags and mechanics are
// returned on demand by `--help` and structured `code`/`reason`, so restating them here
// only rots and inflates the always-loaded skill text.
const RESTATED_CLI_TOKENS = [
  "--confirmed-public",
  "--draft-id",
  "--title-match",
  "--require-human-confirm",
  "requireHumanConfirm",
  "--transport",
  "--allow-writes",
  "--unlike",
  "--content-declare",
  "stateEnriched",
  "stateContract",
  "WAITING_FOR_REPLY",
  "waitSec",
  "XHS_TKM_ACCOUNT",
  "--account",
];
const restatedHits = RESTATED_CLI_TOKENS.filter((tok) => skill.includes(tok));
if (restatedHits.length) {
  fail("skill-no-restated-cli", `SKILL.md must not restate CLI flags/mechanics already returned by --help or runtime code/reason: ${restatedHits.join(", ")}`);
} else pass("skill-no-restated-cli", "SKILL.md states no flags/mechanics duplicated by --help or runtime code/reason");
if (!failures.some((f) => f.check.startsWith("skill-"))) pass("skill", "frontmatter, size, entries and packaged-only references valid");

// ---------- 4. docs links / file pointers ----------
const docFiles = [
  "src/SKILL.md",
  "README.md",
  "AGENTS.md",
  "CHANGELOG.md",
  ...(await listFiles("src/references", ".md")),
  ...(await listFiles("evals", ".md")),
];
for (const doc of docFiles) {
  if (!(await exists(doc))) continue;
  const text = await read(doc);
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = m[1].split("#")[0].trim();
    if (!target || /^https?:/i.test(target)) continue;
    const candidates = [
      path.resolve(ROOT, path.dirname(doc), target),
      path.resolve(ROOT, target),
      path.resolve(SRC, target),
    ];
    if (!candidates.some((c) => existsSync(c))) fail("doc-link:" + doc, `broken link ${target}`);
  }
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const token = m[1].trim();
    if (!/^(?:src|scripts|tools|tests|schemas|references|evals)\/[A-Za-z0-9_./-]+\.(?:mjs|json|md)$/.test(token)) continue;
    const candidates = [
      path.resolve(ROOT, path.dirname(doc), token),
      path.resolve(ROOT, token),
      path.resolve(SRC, token),
    ];
    if (!candidates.some((c) => existsSync(c))) fail("doc-path:" + doc, `missing path ${token}`);
  }
}
for (const ref of await listFiles("src/references", ".md")) {
  if (!skill.includes(path.posix.basename(ref))) fail("orphan-reference", `${ref} is not linked from SKILL.md`);
}
const agentsFile = await exists("AGENTS.md") ? await read("AGENTS.md") : "";
if (!agentsFile.trim()) fail("agents-md", "AGENTS.md is empty");
if (Buffer.byteLength(agentsFile, "utf8") > 4096) fail("agents-md", "AGENTS.md too large for minimal root instructions");
if (!failures.some((f) => f.check.startsWith("doc-") || f.check.startsWith("orphan-"))) pass("docs", `${docFiles.filter(Boolean).length} docs have valid links/paths`);

// ---------- 4b. doc-version-sync: non-changelog docs never pin a stale vX.Y.Z ----------
const docVersionFiles = [
  "README.md",
  "AGENTS.md",
  "src/scripts/xhs.mjs",
];
const docVersionProblems = [];
const VERSION_TAG_RE = /\bv(\d+\.\d+\.\d+)\b/g;
for (const rel of docVersionFiles) {
  if (!(await exists(rel))) continue;
  const text = await read(rel);
  for (const m of text.matchAll(VERSION_TAG_RE)) {
    if (m[1] !== pkg.version) docVersionProblems.push(`${rel}: stale version v${m[1]} (expected v${pkg.version})`);
  }
}
if (docVersionProblems.length) fail("doc-version-sync", docVersionProblems.join("; "));
else pass("doc-version-sync", `${docVersionFiles.length} docs reference only v${pkg.version}`);

// ---------- 5. CLI help surface === whitelist ----------
const cli = path.join(SRC, "scripts", "xhs.mjs");
const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
if (help.status !== 0) {
  fail("cli-help", "xhs.mjs --help failed: " + (help.stderr || "").slice(0, 300));
} else {
  const helpCmds = new Set();
  for (const line of help.stdout.split(/\r?\n/)) {
    const m = line.match(/^  ([a-z][a-z0-9-]+)(?=\s|$)/);
    if (m && m[1] !== "node" && m[1] !== "help") helpCmds.add(m[1]);
  }
  const whitelist = new Set(Object.keys(COMMAND_ALLOWED_ARGS));
  const missingInHelp = [...whitelist].filter((c) => !helpCmds.has(c));
  const missingInWhitelist = [...helpCmds].filter((c) => !whitelist.has(c));
  if (missingInHelp.length || missingInWhitelist.length) {
    fail("cli-surface", `help vs whitelist mismatch; missingInHelp=[${missingInHelp.join(",")}] missingInWhitelist=[${missingInWhitelist.join(",")}]`);
  } else pass("cli-surface", `${helpCmds.size} commands covered by help + whitelist`);
  if (!help.stdout.includes(`${APP_NAME} v${APP_VERSION}`)) fail("cli-help", "help banner version mismatch");
}
const versionRes = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
if (versionRes.status !== 0 || String(versionRes.stdout || "").trim() !== `${APP_NAME} v${APP_VERSION}`) {
  fail("cli-version", `unexpected --version output: ${String(versionRes.stdout || versionRes.stderr || "").trim().slice(0, 160)}`);
}

// Every non-global allowed CLI flag must show up in its own command's --help block,
// so behavior flags (e.g. finish --keep) can never be added without documenting them.
const helpBlocks = new Map();
let helpBlockCmd = null;
for (const line of String(help?.stdout || "").split(/\r?\n/)) {
  const m = line.match(/^ {2}([a-z][a-z0-9-]+)(?=\s|$)/);
  if (m && m[1] !== "node" && m[1] !== "help") {
    helpBlockCmd = m[1];
    helpBlocks.set(helpBlockCmd, line);
  } else if (helpBlockCmd) {
    helpBlocks.set(helpBlockCmd, `${helpBlocks.get(helpBlockCmd)}\n${line}`);
  }
}
const GLOBAL_HELP_FLAGS = new Set(["account", "space", "jsonFile"]);
const toKebabFlag = (key) => `--${key.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()}`;
const uncoveredHelpFlags = [];
let totalHelpFlags = 0;
let coveredHelpFlags = 0;
for (const [cmd, keys] of Object.entries(COMMAND_ALLOWED_ARGS)) {
  const block = helpBlocks.get(cmd) || "";
  for (const key of keys) {
    if (GLOBAL_HELP_FLAGS.has(key)) continue;
    totalHelpFlags++;
    const flag = toKebabFlag(key);
    const flagRe = new RegExp(`(?:^|[^a-z0-9-])${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^a-z0-9-])`);
    if (flagRe.test(block)) coveredHelpFlags++;
    else uncoveredHelpFlags.push(`${cmd}:${flag}`);
  }
}
if (uncoveredHelpFlags.length) {
  fail("help-flags-covered", `${coveredHelpFlags}/${totalHelpFlags} non-global allowed CLI flags appear in their command's --help block; missing: ${uncoveredHelpFlags.join(", ")}`);
} else {
  pass("help-flags-covered", `${coveredHelpFlags}/${totalHelpFlags} non-global allowed CLI flags appear in their command's --help block`);
}

// ---------- 6. dispatcher handlers + offline handlers covered by whitelist ----------
const dispatcherSrc = await read("src/scripts/lib/dispatcher.mjs");
const handlerBlock = dispatcherSrc.match(/const HANDLERS = \{([\s\S]*?)\n\};/)?.[1] || "";
const handlerCmds = new Set();
for (const m of handlerBlock.matchAll(/^\s{2}(?:"([^"]+)"|([a-z][a-z-]+)):\s*[A-Za-z0-9_]+,?/gm)) {
  handlerCmds.add(m[1] || m[2]);
}
handlerCmds.add("finish");
handlerCmds.add("hand-off");
const xhsSrc = await read("src/scripts/xhs.mjs");
const offlineMatches = [...xhsSrc.matchAll(/cmd === "([a-z][a-z0-9-]+)"/g)].map((m) => m[1]);
const offlineCmds = new Set(offlineMatches.filter((c) => !["finish", "hand-off", "help"].includes(c)));
const allHandled = new Set([...handlerCmds, ...offlineCmds]);
const missingHandler = [...allHandled].filter((c) => !Object.hasOwn(COMMAND_ALLOWED_ARGS, c));
const missingDispatch = [...Object.keys(COMMAND_ALLOWED_ARGS)].filter((c) => !allHandled.has(c));
if (missingHandler.length || missingDispatch.length) {
  fail("command-coverage", `dispatcher/offline vs whitelist mismatch; missingWhitelist=[${missingHandler.join(",")}] missingHandler=[${missingDispatch.join(",")}]`);
} else pass("command-coverage", `${allHandled.size} commands have handlers and whitelist entries`);

// ---------- 7. selectors referenced in scripts exist in config.SELECTORS ----------
const allScriptText = (await Promise.all((await listFiles("src/scripts", ".mjs")).map((f) => read(f)))).join("\n");
const selectorRefs = new Set([...allScriptText.matchAll(/\bSELECTORS\.([A-Za-z0-9_]+)/g)].map((m) => m[1]));
const missingSelectors = [...selectorRefs].filter((k) => !Object.hasOwn(SELECTORS, k));
if (missingSelectors.length) fail("selectors", `undefined SELECTORS refs: ${missingSelectors.join(",")}`);
else pass("selectors", `${selectorRefs.size} referenced selectors all exist in config.SELECTORS (${Object.keys(SELECTORS).length} defined)`);

// ---------- 7b. selectors-no-inline: command handlers must read selectors from SELECTORS ----------
const cmdHandlerFiles = (await listFiles("src/scripts/lib", ".mjs")).filter((f) => /\/cmd-[a-z0-9-]+\.mjs$/.test(f));
const inlineSelectorHits = [];
const inlineSelectorRe = /querySelector(?:All)?\s*\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
for (const file of cmdHandlerFiles) {
  const text = await read(file);
  for (const m of text.matchAll(inlineSelectorRe)) {
    const quote = m[1];
    const raw = m[2];
    // Template literals may wrap SELECTORS references (${sel.key}); only literal text matters.
    const literalText = quote === "`" ? raw.replace(/\$\{[^}]*\}/g, "") : raw;
    if (!/[.#\[]/.test(literalText)) continue;
    const line = text.slice(0, m.index).split(/\r?\n/).length;
    inlineSelectorHits.push(`${file}:${line} ${quote}${raw}${quote}`);
  }
}
if (inlineSelectorHits.length) {
  fail(
    "selectors-no-inline",
    `raw CSS selector literals must live in config.SELECTORS, found: ${inlineSelectorHits.join("; ")}`
  );
} else pass("selectors-no-inline", `${cmdHandlerFiles.length} cmd-*.mjs handlers reference SELECTORS with no raw querySelector literals`);

// ---------- 8. policy maps cover identical action keys ----------
const baseKeys = Object.keys(DEFAULT_POLICY.dailyLimit);
for (const profile of ["new", "normal", "mature"]) {
  const p = ACCOUNT_PRESETS[profile];
  if (!p) {
    fail("policy:" + profile, "missing profile");
    continue;
  }
  for (const field of ["cooldownSec", "hourlyLimit", "dailyLimit"]) {
    const keys = Object.keys(p[field] || {});
    const missing = keys.filter((k) => !Object.hasOwn(DEFAULT_POLICY[field], k));
    if (missing.length) fail("policy:" + profile, `${field} has unknown actions: ${missing.join(",")}`);
    for (const [k, v] of Object.entries(p[field] || {})) {
      if (typeof v !== "number" || !(v > 0)) fail("policy:" + profile, `${field}.${k} must be positive number`);
    }
  }
}
for (const field of ["cooldownSec", "hourlyLimit", "dailyLimit"]) {
  const keys = Object.keys(DEFAULT_POLICY[field]);
  const missing = baseKeys.filter((k) => !keys.includes(k));
  if (missing.length) fail("policy:default", `${field} missing actions: ${missing.join(",")}`);
}
if (!failures.some((f) => f.check.startsWith("policy:"))) pass("policy", "profiles contain valid positive action overrides and no unknown actions");

// ---------- 9. schema keys subset of allowed args ----------
const schema = JSON.parse(await read("src/schemas/creator-publish.schema.json"));
const schemaHost = (() => {
  try {
    return new URL(String(schema.$id || "")).host;
  } catch {
    return null;
  }
})();
const allowedPublish = new Set(COMMAND_ALLOWED_ARGS["creator-publish"].filter((k) => k !== "jsonFile"));
const schemaKeys = Object.keys(schema.properties || {});
const badSchema = schemaKeys.filter((k) => !allowedPublish.has(k));
if (badSchema.length) fail("schema:creator-publish", `schema properties not accepted by CLI: ${badSchema.join(",")}`);
else pass("schema:creator-publish", `${schemaKeys.length} schema properties are accepted by the CLI`);

// ---------- 9b. schema enums/limits parity with creator validator + CREATOR_LIMITS ----------
const validatorSrc = await read("src/scripts/lib/creator-validator.mjs");
function extractConstObjectKeys(srcText, constName) {
  const m = srcText.match(new RegExp(`const ${constName} = \\{([\\s\\S]*?)\\n\\};`));
  if (!m) return null;
  const keys = [];
  for (const line of m[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const keyPart = trimmed.split(":")[0].trim();
    if (keyPart) keys.push(keyPart.replace(/^["']|["']$/g, ""));
  }
  return keys;
}
const schemaParityProblems = [];
const sameKeySet = (a, b) => a.length === b.length && [...a].sort().join("\u0000") === [...b].sort().join("\u0000");
const visibilityKeys = extractConstObjectKeys(validatorSrc, "VISIBILITY_MAP");
if (!visibilityKeys || !visibilityKeys.length) {
  schemaParityProblems.push("could not parse VISIBILITY_MAP from creator-validator.mjs");
} else if (!sameKeySet(schema.properties?.visibility?.enum || [], visibilityKeys)) {
  schemaParityProblems.push(`visibility enum != VISIBILITY_MAP keys [${visibilityKeys.join(",")}]`);
}
const contentDeclareKeys = extractConstObjectKeys(validatorSrc, "CONTENT_DECLARE_MAP");
if (!contentDeclareKeys || !contentDeclareKeys.length) {
  schemaParityProblems.push("could not parse CONTENT_DECLARE_MAP from creator-validator.mjs");
} else if (!sameKeySet(schema.properties?.contentDeclare?.enum || [], contentDeclareKeys)) {
  schemaParityProblems.push(`contentDeclare enum != CONTENT_DECLARE_MAP keys [${contentDeclareKeys.join(",")}]`);
}
const arrayBranch = (prop) => (prop?.oneOf || prop?.anyOf || []).find((s) => s.type === "array");
const schemaLimits = [
  ["images.maxItems", arrayBranch(schema.properties?.images)?.maxItems, CREATOR_LIMITS.maxImages],
  ["tags.maxItems", arrayBranch(schema.properties?.tags)?.maxItems, CREATOR_LIMITS.maxTags],
  ["atUsers.maxItems", arrayBranch(schema.properties?.atUsers)?.maxItems, CREATOR_LIMITS.maxAtUsers],
];
for (const [label, actual, expected] of schemaLimits) {
  if (actual !== expected) schemaParityProblems.push(`${label} ${actual} != CREATOR_LIMITS ${expected}`);
}
if (schemaParityProblems.length) fail("schema-parity", schemaParityProblems.join("; "));
else pass("schema-parity", "publish schema visibility/contentDeclare enums and image/tag/@ limits match validator + CREATOR_LIMITS");

// ---------- 10. brand / constant sanity ----------
if (CREATOR_LIMITS.titleMaxWeighted !== 40) fail("limits", "titleMaxWeighted changed without updating contract tests");
if (CREATOR_LIMITS.bodyMaxChars !== 1000) fail("limits", "bodyMaxChars changed without updating contract tests");
if (CREATOR_LIMITS.maxTags !== 10) fail("limits", "maxTags changed without updating contract tests");
if (DEFAULT_POLICY.profile !== "normal") fail("limits", "default profile must remain normal");
const brandProblems = [];
if (pkg.name !== "xhs-tkm-dev") brandProblems.push(`package.json name=${pkg.name}`);
if (pkg.bin?.["xhs-tkm"] !== "./src/scripts/xhs.mjs") brandProblems.push(`package.json bin.xhs-tkm=${pkg.bin?.["xhs-tkm"]}`);
if (APP_NAME !== "xhs-tkm") brandProblems.push(`config APP_NAME=${APP_NAME}`);
if (APP_VERSION !== pkg.version) brandProblems.push(`APP_VERSION ${APP_VERSION} != package.json ${pkg.version}`);
if (TASK_SPACE_NAME !== "xhs-tkm-agent") brandProblems.push(`TASK_SPACE_NAME=${TASK_SPACE_NAME}`);
if (path.basename(DEFAULT_DATA_DIR) !== ".xhs-tkm") brandProblems.push(`DEFAULT_DATA_DIR basename=${path.basename(DEFAULT_DATA_DIR)}`);
if (schemaHost !== "xhs-tkm.local") brandProblems.push(`schema $id host=${schemaHost}`);
if (brandProblems.length) fail("brand", brandProblems.join("; "));
else pass("brand", "package/skill/CLI/schema/data identities and versions agree");

// ---------- 11. boolean-argument registry sanity ----------
const allWhitelistKeys = new Set(Object.values(COMMAND_ALLOWED_ARGS).flat());
const booleanDuplicates = BOOLEAN_ARG_KEYS.filter((k, i) => BOOLEAN_ARG_KEYS.indexOf(k) !== i);
const booleanNotWhitelisted = BOOLEAN_ARG_KEYS.filter((k) => !allWhitelistKeys.has(k));
const typedKeys = new Set([...NUMERIC_ARG_KEYS, ...STRING_LIST_ARG_KEYS]);
const booleanOverlap = BOOLEAN_ARG_KEYS.filter((k) => typedKeys.has(k));
const typedNotWhitelisted = [...typedKeys].filter((k) => !allWhitelistKeys.has(k));
const requiredBooleans = ["dryRun", "allErrors", "confirmedPublic", "allowSensitive", "original", "autoSaveImages", "requireHumanConfirm"];
const missingRequiredBooleans = requiredBooleans.filter((k) => !BOOLEAN_ARG_KEYS.includes(k));
const boolProblems = [];
if (!Array.isArray(BOOLEAN_ARG_KEYS) || BOOLEAN_ARG_KEYS.length === 0) boolProblems.push("BOOLEAN_ARG_KEYS missing or empty");
if (booleanDuplicates.length) boolProblems.push(`duplicate keys: ${booleanDuplicates.join(",")}`);
if (booleanNotWhitelisted.length) boolProblems.push(`not whitelisted: ${booleanNotWhitelisted.join(",")}`);
if (typedNotWhitelisted.length) boolProblems.push(`numeric/list keys not whitelisted: ${typedNotWhitelisted.join(",")}`);
if (booleanOverlap.length) boolProblems.push(`boolean keys overlap numeric/list keys: ${booleanOverlap.join(",")}`);
if (missingRequiredBooleans.length) boolProblems.push(`missing required safety keys: ${missingRequiredBooleans.join(",")}`);
if (boolProblems.length) fail("boolean-args", boolProblems.join("; "));
else pass("boolean-args", `${BOOLEAN_ARG_KEYS.length} boolean flags registered and whitelisted; numeric/list keys are disjoint`);

// ---------- 12. hygiene: no preset scenario / personal history; JSON valid ----------
const PRESET_SCENARIO_RE = /看房|租房|房源|房租|房东|短租|合租|转租|租客|户型|置业/;
const repoFiles = await allRepoFiles();
const textFiles = repoFiles.filter((f) => /\.(?:mjs|js|json|md|txt)$/i.test(f) && f !== "tools/check.mjs");
const scenarioHits = [];
for (const f of textFiles) {
  const text = await read(f);
  const m = text.match(PRESET_SCENARIO_RE);
  if (m) scenarioHits.push(`${f}:${m[0]}`);
}
if (scenarioHits.length) fail("hygiene:preset-scenarios", `historical scenario fixtures must stay removed: ${scenarioHits.join(", ")}`);
else pass("hygiene:preset-scenarios", `${textFiles.length} files contain no preset scenario/person data`);

let badJson = 0;
for (const f of repoFiles.filter((x) => x.endsWith(".json"))) {
  try {
    JSON.parse((await read(f)).replace(/^\uFEFF/, ""));
  } catch (e) {
    badJson++;
    fail("json:" + f, e.message);
  }
}
if (!badJson) pass("json", "all JSON files parse");

// ---------- 13. portable paths in tests/tools ----------
const portableFiles = [...(await listFiles("tests", ".mjs")), ...(await listFiles("tools", ".mjs"))];
for (const file of portableFiles) {
  const text = await read(file);
  if (/(?:\.\.[\\/]home[\\/]|[A-Za-z]:[\\/]Users[\\/]|[A-Za-z]:[\\/]skillslab)/im.test(text)) {
    fail("portable-paths:" + file, "hard-coded drive/workspace or harness home path found; derive paths from import.meta.url/os.tmpdir()/args");
  }
}
if (!failures.some((f) => f.check.startsWith("portable-paths:"))) pass("portable-paths", "tests/tools contain no hard-coded drive or harness-home paths");

// ---------- 14. command/tool registry parity (whitelist, help, handlers, MCP schemas/annotations) ----------
const registryProblems = [];
const whitelistCommands = Object.keys(COMMAND_ALLOWED_ARGS);
const registryCommands = Object.keys(COMMANDS);
const missingInRegistry = whitelistCommands.filter((c) => !Object.hasOwn(COMMANDS, c));
const extraInRegistry = registryCommands.filter((c) => !Object.hasOwn(COMMAND_ALLOWED_ARGS, c));
if (missingInRegistry.length || extraInRegistry.length) {
  registryProblems.push(
    `registry vs COMMAND_ALLOWED_ARGS mismatch; missing=[${missingInRegistry.join(",")}] extra=[${extraInRegistry.join(",")}]`
  );
}

const VALID_EXECUTIONS = new Set(["offline", "browser"]);
const VALID_SIDE_EFFECTS = new Set(["read", "write", "destructive"]);
const ANNOTATION_KEYS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
const mcpNames = new Map();
for (const [cmd, meta] of Object.entries(COMMANDS)) {
  const tag = `registry:${cmd}`;
  const required = [
    "command",
    "mcpName",
    "category",
    "execution",
    "sideEffect",
    "mcpAnnotations",
    "exposeInMcp",
    "requiresConfirm",
    "supportsDryRun",
    "argDescriptions",
  ];
  if (meta.exposeInMcp) required.push("summary");
  const missingFields = required.filter((f) => !Object.hasOwn(meta, f));
  if (missingFields.length) {
    registryProblems.push(`${tag} missing fields: ${missingFields.join(",")}`);
    continue;
  }
  if (meta.command !== cmd) registryProblems.push(`${tag} command field ${meta.command} != ${cmd}`);
  if (!/^[a-z][a-z0-9_]*$/.test(meta.mcpName)) registryProblems.push(`${tag} mcpName not snake_case: ${meta.mcpName}`);
  if (mcpNames.has(meta.mcpName)) registryProblems.push(`${tag} duplicate mcpName ${meta.mcpName} (also ${mcpNames.get(meta.mcpName)})`);
  mcpNames.set(meta.mcpName, cmd);
  if (meta.exposeInMcp && (typeof meta.summary !== "string" || !meta.summary.trim())) registryProblems.push(`${tag} summary must be non-empty`);
  if (typeof meta.category !== "string" || !meta.category.trim()) registryProblems.push(`${tag} category must be non-empty`);
  if (!VALID_EXECUTIONS.has(meta.execution)) registryProblems.push(`${tag} invalid execution ${meta.execution}`);
  if (!VALID_SIDE_EFFECTS.has(meta.sideEffect)) registryProblems.push(`${tag} invalid sideEffect ${meta.sideEffect}`);
  if (typeof meta.exposeInMcp !== "boolean") registryProblems.push(`${tag} exposeInMcp must be boolean`);
  if (typeof meta.requiresConfirm !== "boolean") registryProblems.push(`${tag} requiresConfirm must be boolean`);
  if (typeof meta.supportsDryRun !== "boolean") registryProblems.push(`${tag} supportsDryRun must be boolean`);

  const ann = meta.mcpAnnotations || {};
  const annKeys = Object.keys(ann).sort().join(",");
  if (annKeys !== [...ANNOTATION_KEYS].sort().join(",")) registryProblems.push(`${tag} annotations keys = [${annKeys}]`);
  for (const k of ANNOTATION_KEYS) {
    if (typeof ann[k] !== "boolean") registryProblems.push(`${tag} annotation ${k} must be boolean`);
  }
  if (ann.readOnlyHint !== (meta.sideEffect === "read")) registryProblems.push(`${tag} readOnlyHint must equal sideEffect==read`);
  if (ann.destructiveHint !== (meta.sideEffect === "destructive")) registryProblems.push(`${tag} destructiveHint must equal sideEffect==destructive`);
  if (meta.sideEffect === "destructive" && ann.idempotentHint !== false) registryProblems.push(`${tag} destructive command must not claim idempotentHint`);
  const expectOpenWorld = meta.execution === "browser" || cmd === "mcp";
  if (ann.openWorldHint !== expectOpenWorld) registryProblems.push(`${tag} openWorldHint must be ${expectOpenWorld}`);

  const allowed = COMMAND_ALLOWED_ARGS[cmd] || [];
  if (meta.supportsDryRun !== allowed.includes("dryRun")) registryProblems.push(`${tag} supportsDryRun must equal allowed args containing dryRun`);
  if (meta.requiresConfirm && !allowed.includes("confirm") && !allowed.includes("confirmedPublic")) {
    registryProblems.push(`${tag} requiresConfirm=true but command has no confirm/confirmedPublic arg`);
  }

  const describedKeys = meta.exposeInMcp ? allowed.filter((k) => !MCP_LOCKED_ARG_KEYS.includes(k)) : [];
  const descKeys = Object.keys(meta.argDescriptions || {});
  const missingDesc = describedKeys.filter((k) => typeof meta.argDescriptions?.[k] !== "string" || !meta.argDescriptions[k].trim());
  const extraDesc = descKeys.filter((k) => !describedKeys.includes(k));
  if (missingDesc.length) registryProblems.push(`${tag} missing arg descriptions: ${missingDesc.join(",")}`);
  if (extraDesc.length) registryProblems.push(`${tag} arg descriptions for non-exposed/locked args: ${extraDesc.join(",")}`);
}
if (!MCP_LOCKED_ARG_KEYS.includes("space") || !MCP_LOCKED_ARG_KEYS.includes("account")) {
  registryProblems.push("MCP_LOCKED_ARG_KEYS must lock space and account");
}
if (COMMAND_LIST.length !== registryCommands.length) registryProblems.push("COMMAND_LIST length mismatch");
if (!registryProblems.length) pass("registry-parity", `${registryCommands.length} commands have complete metadata and consistent annotations`);

// MCP input schemas: derived from COMMAND_ALLOWED_ARGS + typed arg registries, locked args excluded
const schemaProblems = [];
const boolSet = new Set(BOOLEAN_ARG_KEYS);
const numSet = new Set(NUMERIC_ARG_KEYS);
const listSet = new Set(STRING_LIST_ARG_KEYS);
for (const meta of COMMAND_LIST) {
  const cmd = meta.command;
  const schema = buildToolInputSchema(cmd);
  const allowed = COMMAND_ALLOWED_ARGS[cmd] || [];
  const expectedKeys = allowed.filter((k) => !MCP_LOCKED_ARG_KEYS.includes(k));
  const propKeys = Object.keys(schema?.properties || {});
  if (schema?.type !== "object" || schema?.additionalProperties !== false) {
    schemaProblems.push(`${cmd}: inputSchema must be a closed object schema`);
  }
  if (propKeys.join(",") !== expectedKeys.join(",")) {
    schemaProblems.push(`${cmd}: schema properties [${propKeys.join(",")}] != allowed-locked [${expectedKeys.join(",")}]`);
  }
  for (const key of propKeys) {
    const prop = schema.properties[key];
    if (meta.exposeInMcp && (typeof prop.description !== "string" || !prop.description.trim())) schemaProblems.push(`${cmd}.${key}: missing description`);
    if (boolSet.has(key) && prop.type !== "boolean") schemaProblems.push(`${cmd}.${key}: expected boolean schema`);
    else if (numSet.has(key) && prop.type !== "number") schemaProblems.push(`${cmd}.${key}: expected number schema`);
    else if (listSet.has(key)) {
      const kinds = (prop.anyOf || []).map((s) => s.type).sort().join(",");
      if (kinds !== "array,string") schemaProblems.push(`${cmd}.${key}: expected string|string[] anyOf`);
    } else if (!boolSet.has(key) && !numSet.has(key) && prop.type !== "string") {
      schemaProblems.push(`${cmd}.${key}: expected string schema`);
    }
  }
  for (const locked of MCP_LOCKED_ARG_KEYS) {
    if (Object.hasOwn(schema?.properties || {}, locked)) schemaProblems.push(`${cmd}: locked arg ${locked} must not appear in MCP schema`);
  }
}
const readOnlyTools = listMcpTools({ allowWrites: false });
const allTools = listMcpTools({ allowWrites: true });
const expectedReadOnly = COMMAND_LIST.filter((m) => m.exposeInMcp && m.sideEffect === "read").map((m) => m.mcpName);
const expectedAll = COMMAND_LIST.filter((m) => m.exposeInMcp).map((m) => m.mcpName);
if (readOnlyTools.map((t) => t.name).join(",") !== expectedReadOnly.join(",")) {
  schemaProblems.push(`read-only tools/list mismatch: [${readOnlyTools.map((t) => t.name).join(",")}]`);
}
if (allTools.map((t) => t.name).join(",") !== expectedAll.join(",")) {
  schemaProblems.push(`allow-writes tools/list mismatch: [${allTools.map((t) => t.name).join(",")}]`);
}
const listedNames = new Set();
for (const tool of allTools) {
  if (listedNames.has(tool.name)) schemaProblems.push(`duplicate MCP tool ${tool.name}`);
  listedNames.add(tool.name);
  const meta = COMMAND_LIST.find((m) => m.mcpName === tool.name);
  if (!meta) {
    schemaProblems.push(`tool ${tool.name} has no registry entry`);
    continue;
  }
  if (!meta.exposeInMcp) schemaProblems.push(`non-exposed command ${meta.command} leaked into tools/list`);
  if (!tool.annotations || ANNOTATION_KEYS.some((k) => typeof tool.annotations[k] !== "boolean")) {
    schemaProblems.push(`tool ${tool.name} missing boolean annotations`);
  } else {
    for (const k of ANNOTATION_KEYS) {
      if (tool.annotations[k] !== meta.mcpAnnotations[k]) schemaProblems.push(`tool ${tool.name} annotation ${k} drifted from registry`);
    }
  }
  if (JSON.stringify(tool.inputSchema) !== JSON.stringify(buildToolInputSchema(meta.command))) {
    schemaProblems.push(`tool ${tool.name} inputSchema drifted from buildToolInputSchema`);
  }
  if (tool.description !== meta.summary) schemaProblems.push(`tool ${tool.name} description drifted from summary`);
}
for (const tool of readOnlyTools) {
  if (tool.annotations?.readOnlyHint !== true || tool.annotations?.destructiveHint !== false) {
    schemaProblems.push(`read-only tools/list exposed non-read tool ${tool.name}`);
  }
}
for (const meta of COMMAND_LIST.filter((m) => m.exposeInMcp && m.sideEffect !== "read")) {
  if (readOnlyTools.some((t) => t.name === meta.mcpName)) schemaProblems.push(`write tool ${meta.mcpName} exposed without allowWrites`);
}
if (!schemaProblems.length) {
  pass("mcp-schemas", `${allTools.length} MCP tools (${readOnlyTools.length} read-only) match registry schemas/annotations; ${MCP_LOCKED_ARG_KEYS.join("/")} locked`);
}

// Registry execution class must match offline handlers in xhs.mjs, browser handlers in dispatcher, and CLI help
const executionProblems = [];
const registryOffline = COMMAND_LIST.filter((m) => m.execution === "offline").map((m) => m.command).sort();
const expectedOffline = [...new Set([...OFFLINE_COMMANDS, "mcp"])].sort();
if (registryOffline.join(",") !== expectedOffline.join(",")) {
  executionProblems.push(`registry offline commands [${registryOffline.join(",")}] != xhs.mjs offline handlers [${expectedOffline.join(",")}]`);
}
const registryBrowser = COMMAND_LIST.filter((m) => m.execution === "browser").map((m) => m.command).sort();
const cliBrowser = [...new Set([...handlerCmds, "finish", "hand-off"])].sort();
if (registryBrowser.join(",") !== cliBrowser.join(",")) {
  executionProblems.push(`registry browser commands [${registryBrowser.join(",")}] != dispatcher handlers [${cliBrowser.join(",")}]`);
}
const helpSurfaceCmds = new Set();
for (const line of String(help?.stdout || "").split(/\r?\n/)) {
  const m = line.match(/^  ([a-z][a-z0-9-]+)(?=\s|$)/);
  if (m && m[1] !== "node" && m[1] !== "help") helpSurfaceCmds.add(m[1]);
}
const missingHelp = registryCommands.filter((c) => !helpSurfaceCmds.has(c));
const extraHelp = [...helpSurfaceCmds].filter((c) => !Object.hasOwn(COMMANDS, c));
if (missingHelp.length || extraHelp.length) {
  executionProblems.push(`registry vs help mismatch; missingInHelp=[${missingHelp.join(",")}] extraInHelp=[${extraHelp.join(",")}]`);
}
if (!executionProblems.length) {
  pass(
    "registry-coverage",
    `registry execution matches CLI help (${helpSurfaceCmds.size}), offline handlers (${OFFLINE_COMMANDS.length}+mcp) and browser handlers (${cliBrowser.length})`
  );
}

// MCP security invariants encoded as lint checks so they cannot silently regress
const mcpProblems = [];
const mcpServerSrc = await read("src/scripts/lib/mcp-server.mjs");
const mcpHttpSrc = await read("src/scripts/lib/mcp-http.mjs");
if (!mcpHttpSrc.includes("timingSafeEqual")) mcpProblems.push("mcp-http.mjs must compare bearer tokens with crypto.timingSafeEqual");
if (!/import\s+http\s+from\s+["']node:http["']/.test(mcpHttpSrc)) mcpProblems.push("mcp-http.mjs must import node:http");
if (!/import\s+crypto\s+from\s+["']node:crypto["']/.test(mcpHttpSrc)) mcpProblems.push("mcp-http.mjs must import node:crypto");
if (/access-control-allow-origin/i.test(mcpHttpSrc)) mcpProblems.push("mcp-http.mjs must not emit Access-Control-Allow-Origin headers");
if (!mcpHttpSrc.includes("MCP_AUTH_REQUIRED_FOR_NON_LOOPBACK")) mcpProblems.push("mcp-http.mjs missing non-loopback fail-closed guard");
if (!mcpHttpSrc.includes("MCP_ORIGIN_FORBIDDEN")) mcpProblems.push("mcp-http.mjs missing Origin allowlist guard");
if (!mcpServerSrc.includes("MCP_WRITE_DISABLED")) mcpProblems.push("mcp-server.mjs missing MCP_WRITE_DISABLED gate");
if (/\bconsole\.log\s*\(/.test(mcpServerSrc) || /\bconsole\.log\s*\(/.test(mcpHttpSrc)) {
  mcpProblems.push("MCP modules must never write stdout via console.log");
}
if (!/from\s+["']\.\/command-registry\.mjs["']/.test(mcpServerSrc)) {
  mcpProblems.push("mcp-server.mjs must derive tools/schemas from command-registry.mjs");
}
if (COMMANDS.mcp.exposeInMcp) mcpProblems.push("mcp server launcher must not be exposed as an MCP tool");
if (!mcpProblems.length) pass("mcp-security", "timingSafeEqual auth, loopback fail-closed guard, origin allowlist, no CORS wildcard, stderr-only diagnostics");

// MCP emitted text budget: descriptions are always in context for MCP clients, so cap creep.
const MCP_TOOLS_TEXT_BUDGET = 12000;
const MCP_INSTRUCTIONS_BUDGET = 200;
const mcpTextProblems = [];
const mcpSummaryBytes = allTools.reduce((n, t) => n + Buffer.byteLength(t.description || "", "utf8"), 0);
let mcpArgDescBytes = 0;
for (const tool of allTools) {
  for (const prop of Object.values(tool.inputSchema?.properties || {})) {
    mcpArgDescBytes += Buffer.byteLength(prop.description || "", "utf8");
  }
}
const mcpToolsTextBytes = mcpSummaryBytes + mcpArgDescBytes;
if (mcpToolsTextBytes > MCP_TOOLS_TEXT_BUDGET) {
  mcpTextProblems.push(`tools/list descriptions are ${mcpToolsTextBytes} B > ${MCP_TOOLS_TEXT_BUDGET} B`);
}
const instructionsMatch = mcpServerSrc.match(/instructions:\s*allowWrites\s*\?\s*"((?:\\.|[^"])*)"\s*:\s*"((?:\\.|[^"])*)"/);
const instructionsBytes = instructionsMatch
  ? Buffer.byteLength(instructionsMatch[1], "utf8") + Buffer.byteLength(instructionsMatch[2], "utf8")
  : Infinity;
if (!instructionsMatch) mcpTextProblems.push("could not locate allowWrites initialize.instructions strings in mcp-server.mjs");
else if (instructionsBytes > MCP_INSTRUCTIONS_BUDGET) {
  mcpTextProblems.push(`initialize.instructions total ${instructionsBytes} B > ${MCP_INSTRUCTIONS_BUDGET} B`);
}
if (mcpTextProblems.length) fail("mcp-text-budget", mcpTextProblems.join("; "));
else pass("mcp-text-budget", `tools/list text ${mcpToolsTextBytes} B <= ${MCP_TOOLS_TEXT_BUDGET} B; initialize.instructions ${instructionsBytes} B <= ${MCP_INSTRUCTIONS_BUDGET} B`);

if (registryProblems.length) fail("registry-parity", registryProblems.join("; "));
if (schemaProblems.length) fail("mcp-schemas", schemaProblems.join("; "));
if (executionProblems.length) fail("registry-coverage", executionProblems.join("; "));
if (mcpProblems.length) fail("mcp-security", mcpProblems.join("; "));

if (failures.length) {
  console.error(JSON.stringify({ ok: false, problems: failures }, null, 2));
  process.exit(1);
}
console.log(
  JSON.stringify({
    ok: true,
    version: pkg.version,
    checks: [...new Set(passes.map((p) => p.check))],
    passed: passes.length,
  })
);

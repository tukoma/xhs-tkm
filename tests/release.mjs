import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_NAME = "xhs-tkm";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist", SKILL_NAME);
const failures = [];
const checks = [];

if (!existsSync(path.join(dist, "MANIFEST.json"))) {
  console.error(JSON.stringify({ ok: false, failures: [`dist/${SKILL_NAME}/MANIFEST.json missing`] }));
  process.exit(1);
}
const manifest = JSON.parse(readFileSync(path.join(dist, "MANIFEST.json"), "utf8"));
const manifestPaths = new Set(manifest.files.map((f) => f.path));
const walk = (dir, out = []) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else out.push(path.relative(dist, full).replaceAll(path.sep, "/"));
  }
  return out;
};
const distPaths = walk(dist).filter((p) => p !== "MANIFEST.json");
for (const p of distPaths) if (!manifestPaths.has(p)) failures.push(`dist file not in MANIFEST: ${p}`);
for (const p of manifestPaths) {
  if (!distPaths.includes(p)) failures.push(`MANIFEST file missing from dist: ${p}`);
  if (/^(?:src|tests|tools|evals)\//.test(p) || p === "package.json" || p === "install.mjs" || p === "README.md") {
    failures.push(`dev-only file must not be inside ${SKILL_NAME}/: ${p}`);
  }
}

for (const f of manifest.files) {
  const full = path.join(dist, f.path);
  if (!existsSync(full)) {
    failures.push(`missing ${f.path}`);
    continue;
  }
  const hash = createHash("sha256").update(readFileSync(full)).digest("hex");
  if (hash !== f.sha256) failures.push(`hash mismatch ${f.path}`);
}
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const versionFile = readFileSync(path.join(root, "VERSION"), "utf8").trim();
if (manifest.name !== SKILL_NAME) failures.push(`manifest name mismatch ${manifest.name} != ${SKILL_NAME}`);
if (pkg.version !== manifest.version) failures.push(`version mismatch ${pkg.version} != ${manifest.version}`);
if (versionFile !== manifest.version) failures.push(`VERSION mismatch ${versionFile} != ${manifest.version}`);
if (!existsSync(path.join(dist, manifest.entry))) failures.push(`entry missing ${manifest.entry}`);
for (const required of ["SKILL.md", "scripts/xhs.mjs", "scripts/validate-artifact.mjs", "schemas/creator-publish.schema.json"]) {
  if (!manifestPaths.has(required)) failures.push(`MANIFEST must include ${required}`);
}
checks.push("manifest");

const zipPath = path.join(root, "dist", `${SKILL_NAME}-v${manifest.version}.zip`);
if (!existsSync(zipPath) || statSync(zipPath).size < 1000) {
  failures.push(`release zip missing or empty: ${zipPath}`);
} else {
  const quote = (s) => s.replaceAll("'", "''");
  const ps = `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[System.IO.Compression.ZipFile]::OpenRead('${quote(zipPath)}'); $z.Entries | ForEach-Object { $_.FullName }; $z.Dispose()`;
  const zr = process.platform === "win32"
    ? spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8", windowsHide: true })
    : spawnSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });
  const rawEntries = (zr.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (rawEntries.some((e) => e.includes("\\"))) failures.push("release zip entries must use forward slashes for cross-platform extraction");
  const entries = rawEntries.map((s) => s.replaceAll("\\", "/"));
  if (zr.status !== 0 || !entries.length) failures.push("could not inspect release zip entries");
  else {
    const required = [`${SKILL_NAME}/MANIFEST.json`, `${SKILL_NAME}/SKILL.md`, `${SKILL_NAME}/scripts/xhs.mjs`, `${SKILL_NAME}/scripts/validate-artifact.mjs`, "install.mjs", "README.md", "VERSION"];
    for (const need of required) if (!entries.includes(need)) failures.push(`zip missing ${need}`);
    for (const f of manifest.files) if (!entries.includes(`${SKILL_NAME}/${f.path}`)) failures.push(`zip missing packaged file ${f.path}`);
  }
  checks.push("zip");
}

const distSkillPath = path.join(dist, "SKILL.md");
if (!existsSync(distSkillPath)) failures.push("dist SKILL.md missing");
else {
  const distSkill = readFileSync(distSkillPath, "utf8");
  const fm = distSkill.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || "";
  if (!fm.includes(`version: "${manifest.version}"`)) failures.push("dist SKILL.md version mismatch");
  if (/\b(?:src|tools|tests|evals)\//.test(distSkill)) failures.push("dist SKILL.md references dev-only directories");
  if (/\bnpm run (?:check|test|release|lint|build)\b/.test(distSkill)) failures.push("dist SKILL.md references dev-only npm scripts");
  if (/package\.json/.test(distSkill)) failures.push("dist SKILL.md references dev-only package.json");
  if (!distSkill.includes("node scripts/xhs.mjs --help")) failures.push("dist SKILL.md missing installed CLI invocation `node scripts/xhs.mjs --help`");
  if (!distSkill.includes("node scripts/validate-artifact.mjs")) failures.push("dist SKILL.md missing packaged validator invocation");
  for (const m of distSkill.matchAll(/`((?:scripts|schemas)\/[^`\s<>]+)`/g)) {
    if (/[{}*]/.test(m[1])) continue;
    if (!existsSync(path.join(dist, m[1]))) failures.push(`dist SKILL.md points at missing packaged file: ${m[1]}`);
  }
  checks.push("dist-skill");
}

if (existsSync(zipPath) && existsSync(distSkillPath)) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "xhs-tkm-release-install-"));
  try {
    const extractDir = path.join(tmp, "extract");
    const skillsDir = path.join(tmp, "skills");
    const home = path.join(tmp, "home");
    const workDir = path.join(tmp, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const quote = (s) => s.replaceAll("'", "''");
    const extract = process.platform === "win32"
      ? spawnSync("powershell.exe", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${quote(zipPath)}' -DestinationPath '${quote(extractDir)}' -Force`], { encoding: "utf8", windowsHide: true })
      : spawnSync("unzip", ["-q", zipPath, "-d", extractDir], { encoding: "utf8" });
    if (extract.status !== 0) failures.push(`release zip extract failed: ${String(extract.stderr || "").slice(0, 200)}`);
    else {
      const env = { ...process.env, USERPROFILE: home, HOME: home, NODE_NO_WARNINGS: "1" };
      const installer = path.join(extractDir, "install.mjs");
      const install = spawnSync(process.execPath, [installer, "--target", skillsDir], { encoding: "utf8", env, windowsHide: true, timeout: 30000 });
      const installedDir = path.join(skillsDir, SKILL_NAME);
      if (install.status !== 0) failures.push(`release install failed: ${String(install.stderr || install.stdout || "").slice(0, 300)}`);
      if (!existsSync(path.join(installedDir, "SKILL.md")) || !existsSync(path.join(installedDir, "scripts", "xhs.mjs"))) {
        failures.push("release install missing SKILL.md or scripts/xhs.mjs");
      } else {
        const installedSkill = readFileSync(path.join(installedDir, "SKILL.md"), "utf8");
        if (/\b(?:src|tools|tests|evals)\//.test(installedSkill)) failures.push("installed SKILL.md references dev-only directories");
        const cli = path.join(installedDir, "scripts", "xhs.mjs");
        const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8", env, windowsHide: true, timeout: 30000 });
        if (help.status !== 0 || !String(help.stdout || "").includes(`xhs-tkm v${manifest.version}`)) {
          failures.push(`installed CLI --help failed: exit=${help.status} ${String(help.stderr || "").slice(0, 200)}`);
        }
        const version = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8", env, windowsHide: true, timeout: 30000 });
        if (version.status !== 0 || String(version.stdout || "").trim() !== `xhs-tkm v${manifest.version}`) {
          failures.push(`installed CLI --version failed: exit=${version.status} ${String(version.stderr || version.stdout || "").slice(0, 200)}`);
        }
        const quota = spawnSync(process.execPath, [cli, "quota"], { encoding: "utf8", env, windowsHide: true, timeout: 30000 });
        let quotaOut = null;
        try { quotaOut = JSON.parse(String(quota.stdout || "")); } catch {}
        if (quota.status !== 0 || !quotaOut || quotaOut.ok !== true) {
          failures.push(`installed CLI quota failed: exit=${quota.status} ${String(quota.stderr || quota.stdout || "").slice(0, 200)}`);
        }
        const audit = spawnSync(process.execPath, [cli, "audit", "--limit", "5"], { encoding: "utf8", env, windowsHide: true, timeout: 30000 });
        let auditOut = null;
        try { auditOut = JSON.parse(String(audit.stdout || "")); } catch {}
        if (audit.status !== 0 || !auditOut || auditOut.ok !== true || auditOut.limit !== 5 || !Array.isArray(auditOut.entries)) {
          failures.push(`installed CLI audit failed: exit=${audit.status} ${String(audit.stderr || audit.stdout || "").slice(0, 200)}`);
        }

        const mcpInput = [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "release-test", version: "1.0" } },
          }),
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        ].join("\n") + "\n";
        const mcp = spawnSync(process.execPath, [cli, "mcp", "--transport", "stdio"], {
          encoding: "utf8",
          env,
          input: mcpInput,
          windowsHide: true,
          timeout: 30000,
        });
        let mcpFrames = [];
        try {
          mcpFrames = String(mcp.stdout || "")
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => JSON.parse(line));
        } catch {}
        const initFrame = mcpFrames.find((f) => f && f.id === 1);
        const listFrame = mcpFrames.find((f) => f && f.id === 2);
        const mcpTools = Array.isArray(listFrame?.result?.tools) ? listFrame.result.tools : [];
        const mcpNames = mcpTools.map((t) => t?.name);
        const mcpOk =
          mcpTools.length === 19 &&
          mcpTools.every((t) => t?.annotations?.readOnlyHint === true && t?.annotations?.destructiveHint === false) &&
          mcpNames.includes("audit") &&
          mcpNames.includes("creator_note_stats") &&
          !mcpNames.includes("comment");
        if (
          mcp.status !== 0 ||
          initFrame?.result?.protocolVersion !== "2025-03-26" ||
          initFrame?.result?.serverInfo?.version !== manifest.version ||
          !mcpOk
        ) {
          failures.push(
            `installed MCP stdio failed: exit=${mcp.status} init=${JSON.stringify(initFrame?.result?.serverInfo || null)} tools=${mcpTools.length} ${String(mcp.stderr || "").slice(0, 200)}`
          );
        }

        const imgPath = path.join(workDir, "cover.png");
        writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]));
        const payload = {
          images: [imgPath],
          title: "离线校验示例",
          content: "仅做离线校验，不提交发布。",
          tags: ["离线校验"],
          visibility: "private",
          contentDeclare: "ai",
          dryRun: true,
          allErrors: true,
        };
        const payloadPath = path.join(workDir, "publish.json");
        writeFileSync(payloadPath, JSON.stringify(payload), "utf8");
        const dry = spawnSync(process.execPath, [cli, "creator-publish", "--json-file", payloadPath, "--dry-run", "--all-errors"], { encoding: "utf8", env, windowsHide: true, timeout: 30000 });
        let dryOut = null;
        try { dryOut = JSON.parse(String(dry.stdout || "")); } catch {}
        if (dry.status !== 0 || !dryOut || dryOut.ok !== true || !Array.isArray(dryOut.errors) || dryOut.errors.length !== 0) {
          failures.push(`installed CLI creator-publish dry-run failed: exit=${dry.status} ${String(dry.stderr || dry.stdout || "").slice(0, 240)}`);
        }

        const validator = path.join(installedDir, "scripts", "validate-artifact.mjs");
        const val = spawnSync(process.execPath, [validator, payloadPath], { encoding: "utf8", env, windowsHide: true, timeout: 30000 });
        let valOut = null;
        try { valOut = JSON.parse(String(val.stdout || "")); } catch {}
        if (val.status !== 0 || !valOut || valOut.ok !== true) {
          failures.push(`packaged validate-artifact failed: exit=${val.status} ${String(val.stderr || val.stdout || "").slice(0, 240)}`);
        }
        const publicPath = path.join(workDir, "publish-public.json");
        writeFileSync(publicPath, JSON.stringify({ ...payload, visibility: "public" }), "utf8");
        const pubBlocked = spawnSync(process.execPath, [validator, publicPath], { encoding: "utf8", env, windowsHide: true, timeout: 30000 });
        let pubBlockedOut = null;
        try { pubBlockedOut = JSON.parse(String(pubBlocked.stdout || "")); } catch {}
        if (pubBlocked.status !== 1 || !pubBlockedOut || pubBlockedOut.code !== "PUBLIC_CONFIRMATION_REQUIRED") {
          failures.push(`packaged validate-artifact public guard failed: exit=${pubBlocked.status} ${String(pubBlocked.stdout || "").slice(0, 200)}`);
        }
        const pubAllowed = spawnSync(process.execPath, [validator, publicPath, "--allow-public"], { encoding: "utf8", env, windowsHide: true, timeout: 30000 });
        let pubAllowedOut = null;
        try { pubAllowedOut = JSON.parse(String(pubAllowed.stdout || "")); } catch {}
        if (pubAllowed.status !== 0 || !pubAllowedOut || pubAllowedOut.ok !== true) {
          failures.push(`packaged validate-artifact --allow-public failed: exit=${pubAllowed.status} ${String(pubAllowed.stdout || "").slice(0, 200)}`);
        }
        checks.push("install", "installed-cli", "installed-audit", "installed-mcp", "packaged-validator");
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (failures.length) {
  console.error(JSON.stringify({ ok: false, failures }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, version: manifest.version, files: manifest.files.length, zipBytes: statSync(zipPath).size, checks }));

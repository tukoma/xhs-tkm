import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_NAME = "xhs-tkm";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const versionFile = path.join(root, "VERSION");
if (!existsSync(versionFile) || readFileSync(versionFile, "utf8").trim() !== pkg.version) {
  console.error(`VERSION file missing or does not match package.json version ${pkg.version}`);
  process.exit(1);
}
const src = path.join(root, "src");
const distDir = path.join(root, "dist");
const out = path.join(distDir, SKILL_NAME);
const stage = path.join(distDir, ".stage");
const zipPath = path.join(distDir, `${SKILL_NAME}-v${pkg.version}.zip`);

for (const required of ["SKILL.md", path.join("scripts", "xhs.mjs"), path.join("scripts", "validate-artifact.mjs"), path.join("schemas", "creator-publish.schema.json")]) {
  if (!existsSync(path.join(src, required))) {
    console.error(`src/${required} missing`);
    process.exit(1);
  }
}
rmSync(out, { recursive: true, force: true });
rmSync(stage, { recursive: true, force: true });
rmSync(zipPath, { force: true });
mkdirSync(distDir, { recursive: true });
cpSync(src, out, { recursive: true });

const skillFile = path.join(out, "SKILL.md");
const skill = readFileSync(skillFile, "utf8");
const end = skill.indexOf("\n---", 4);
if (end < 0) {
  console.error("dist SKILL.md missing frontmatter terminator");
  process.exit(1);
}
const front = skill.slice(0, end);
if (!/version:\s*"[^"]+"/.test(front)) {
  console.error("dist SKILL.md frontmatter missing metadata version");
  process.exit(1);
}
writeFileSync(skillFile, `${front.replace(/version:\s*"[^"]+"/, `version: "${pkg.version}"`)}${skill.slice(end)}`, "utf8");

const files = [];
const walk = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else {
      const buf = readFileSync(full);
      files.push({
        path: path.relative(out, full).replaceAll(path.sep, "/"),
        bytes: buf.length,
        sha256: createHash("sha256").update(buf).digest("hex"),
      });
    }
  }
};
walk(out);
files.sort((a, b) => a.path.localeCompare(b.path));

const manifest = {
  name: SKILL_NAME,
  version: pkg.version,
  builtAt: new Date().toISOString(),
  entry: "scripts/xhs.mjs",
  skill: "SKILL.md",
  files,
};
writeFileSync(path.join(out, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

// Build ready-to-share zip bundle: <skill>/ + install.mjs + README.md + VERSION
mkdirSync(stage, { recursive: true });
cpSync(out, path.join(stage, SKILL_NAME), { recursive: true });
for (const f of ["install.mjs", "README.md", "VERSION"]) {
  if (!existsSync(path.join(root, f))) {
    console.error(`required release file missing: ${f}`);
    process.exit(1);
  }
  cpSync(path.join(root, f), path.join(stage, f));
}
if (process.platform === "win32") {
  const quote = (s) => s.replaceAll("'", "''");
  // Use .NET ZipFile with explicit forward-slash entry names so the archive extracts
  // cleanly on Windows, macOS and Linux (Compress-Archive writes backslashes on PS 5.1).
  const ps = `Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$stage = '${quote(stage)}'
$zip = '${quote(zipPath)}'
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
$archive = [System.IO.Compression.ZipFile]::Open($zip, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  Get-ChildItem -LiteralPath $stage -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($stage.Length + 1).Replace('\\', '/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
  }
} finally {
  $archive.Dispose()
}`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) {
    console.error("zip failed:", r.stderr || r.stdout);
    process.exit(1);
  }
} else {
  const r = spawnSync("zip", ["-rq", zipPath, "."], { cwd: stage, encoding: "utf8" });
  if (r.status !== 0) {
    console.error("zip failed:", r.stderr || r.stdout);
    process.exit(1);
  }
}
rmSync(stage, { recursive: true, force: true });

console.log(
  JSON.stringify({
    ok: true,
    out,
    zip: zipPath,
    zipBytes: statSync(zipPath).size,
    version: pkg.version,
    files: files.length,
    bytes: files.reduce((s, f) => s + f.bytes, 0),
  })
);

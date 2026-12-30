import fs from "node:fs/promises";

/**
 * Parse JSON text that may start with a single UTF-8 BOM.
 * Windows PowerShell 5.1 `Set-Content -Encoding UTF8` writes a BOM into config/state/
 * archive files; that BOM is valid encoding, not corruption.
 */
export function parseJsonText(text) {
  const s = String(text ?? "");
  return JSON.parse(s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
}

/**
 * Read and parse a UTF-8 JSON file, tolerating one leading BOM.
 */
export async function readJsonFile(filePath) {
  return parseJsonText(await fs.readFile(filePath, "utf8"));
}

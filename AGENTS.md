# xhs-tkm

Zero-dependency Node.js CLI skill for human-like automation (`xhs-tkm`). Source in `src/`; `npm run release` builds `dist/xhs-tkm/` plus the zip.
Run `node src/scripts/xhs.mjs --help` for commands and flags; `npm run check` runs lint and tests; validate publish artifacts with `node tools/validate-artifact.mjs <publish.json>`.
Read structured JSON errors and follow their `code` / `reason`; do not guess flags or bypass limits.
Scenarios come from the user at runtime; never hard-code preset scenarios, personal data, or historical task records.

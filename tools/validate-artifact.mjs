#!/usr/bin/env node
/**
 * Dev entrypoint for the packaged artifact validator (`src/scripts/validate-artifact.mjs`).
 * Usage: node tools/validate-artifact.mjs <publish.json> [--allow-public]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateArtifactFile, runValidateArtifactCli } from "../src/scripts/validate-artifact.mjs";

export { validateArtifactFile };

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) await runValidateArtifactCli();

/**
 * env.js — minimal .env loader (zero dependencies).
 * Reads a `.env` file in this folder and fills in any variable not
 * already set in the environment. Real environment variables always win.
 * `.env` is optional — values may come from the shell instead.
 */
"use strict";

const fs = require("fs");
const path = require("path");

/** Parse .env text into { KEY: value }. Exported for the tests. */
function parseEnvText(text) {
  const out = {};
  for (const rawLine of String(text || "").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

function loadEnv(envPath) {
  try {
    const file = envPath || path.join(__dirname, ".env");
    if (!fs.existsSync(file)) return {};
    const parsed = parseEnvText(fs.readFileSync(file, "utf8"));
    for (const [key, value] of Object.entries(parsed)) {
      if (!(key in process.env)) process.env[key] = value;
    }
    return parsed;
  } catch (_) {
    return {};
  }
}

// Load on require, like the panel's env.js.
loadEnv();

module.exports = { parseEnvText, loadEnv };

/**
 * server.js — local control webpage for the account creator.
 * ===========================================================
 * Runs ONLY on this laptop (127.0.0.1, default port 8787). No login:
 * localhost is the barrier, like the HM B1NS panel's local mode.
 * Open http://127.0.0.1:8787 in the browser, press Start, watch the
 * log. Stop ends the run.
 *
 * The batch reads its mails from email.txt in this folder (one mail
 * per line — the TARGET muse-mails). Every account is created with
 * the SAME plain creation Gmail (CREATOR_GMAIL —
 * your-creation@gmail.com; signup with a variant of it does not
 * work), then Settings is opened after the chat loads, so the mail
 * can be changed to the next muse-mail from email.txt (Hanzla does
 * the change himself for now — he will dictate the steps later).
 * Signup OTPs are read through the creator Gmail connect on the
 * webpage; the OTP inbox (your-otp-inbox@gmail.com, where the
 * muse-mails forward) stays connected for the mail-change steps.
 *
 * API:
 *   GET  /                        — the control page
 *   GET  /api/status              — run state + log + Gmail/VPN/email.txt status
 *   POST /api/start { countries[], gapMinSec, gapMaxSec, headed } — start a batch (202)
 *   POST /api/stop                — stop the run
 *   POST /api/otp { code }        — type a code by hand (manual fallback)
 *   GET  /api/results             — data/results.json rows
 *   GET  /api/auth/gmail?which=creator|otp — start Gmail OAuth (creation Gmail / OTP inbox)
 *   GET  /api/auth/gmail/callback — Google redirects back here
 *
 * Nothing here talks to the panel or Firestore — the creator writes
 * only data/results.json, for import into the panel later.
 *
 * Run:  node server.js
 */
require("./env");
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { Runner, CREATE_GAP_MIN_MS, CREATE_GAP_MAX_MS } = require("./lib/runner");
const gmailLib = require("./lib/gmail");
const resultsLib = require("./lib/results");
const emailListLib = require("./lib/emaillist");
const { parseCountryList, readLocations } = require("./lib/vpn");

const PORT = parseInt(process.env.CREATOR_PORT || "8787", 10);
const HOST = process.env.CREATOR_HOST || "127.0.0.1";
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY_BYTES = 64 * 1024;

const runner = new Runner();

const GMAIL_CALLBACK_PATH = "/api/auth/gmail/callback";
const GMAIL_STATE_TTL_MS = 10 * 60 * 1000;
const gmailAuthStates = new Map(); // token -> expiry timestamp (ms)

function redirectUri(req) {
  return `http://${req.headers.host}${GMAIL_CALLBACK_PATH}`;
}

function newGmailState() {
  const state = crypto.randomBytes(24).toString("hex");
  gmailAuthStates.set(state, Date.now() + GMAIL_STATE_TTL_MS);
  return state;
}

function consumeGmailState(state) {
  const expiry = gmailAuthStates.get(String(state || ""));
  if (!expiry) return false;
  gmailAuthStates.delete(String(state || ""));
  return expiry > Date.now();
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const MAX_GAP_SEC = 3600; // 1h — a longer gap is never useful

/**
 * Parse one gap field from the batch form (seconds). Returns null
 * when the field was not sent (the caller wants the .env fallback),
 * { seconds } when valid, or { error } when invalid.
 */
function parseGapSec(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < 0) {
    return { error: "Gap must be a whole number of seconds, 0 or more." };
  }
  return { seconds: Math.min(n, MAX_GAP_SEC) };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/") {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
      sendJson(res, 200, runner.getStatus());
      return;
    }

    if (req.method === "GET" && pathname === "/api/results") {
      sendJson(res, 200, { results: resultsLib.loadResults() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/start") {
      if (runner.running) {
        sendJson(res, 409, { error: "A run is already going. Stop it first." });
        return;
      }
      const body = await readBody(req);
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body." });
        return;
      }
      // The batch is the email.txt list: every mail in the file, in
      // order. Missing/empty/invalid file = 400, before any browser
      // opens (the runner skips the mails already created, so a
      // re-run only attempts the ones still missing).
      let emails;
      try {
        emails = emailListLib.readEmailList();
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      // VPN profile groups for this run (US first by default); generic
      // country codes and the unclassified group are also selectable.
      const countries = parseCountryList(data && data.countries);
      if (!countries.length) {
        sendJson(res, 400, { error: "Pick at least one VPN country." });
        return;
      }
      const ovpnDir = process.env.OVPN_DIR || path.join(__dirname, "config", "ovpn");
      if (!readLocations(ovpnDir, countries).length) {
        sendJson(res, 400, { error: "No .ovpn profiles found for " + countries.join(", ").toUpperCase() + " — add provider configs to config/ovpn/ (or OVPN_DIR) first." });
        return;
      }
      // Gap after each account (seconds, from the form). 0/0 = no gap.
      // A missing field falls back to the .env CREATE_GAP values.
      const gapMin = parseGapSec(data && data.gapMinSec);      const gapMax = parseGapSec(data && data.gapMaxSec);
      if ((gapMin && gapMin.error) || (gapMax && gapMax.error)) {
        sendJson(res, 400, { error: (gapMin && gapMin.error) || (gapMax && gapMax.error) });
        return;
      }
      const gapMinMs = gapMin ? gapMin.seconds * 1000 : CREATE_GAP_MIN_MS;
      const gapMaxMs = gapMax ? gapMax.seconds * 1000 : CREATE_GAP_MAX_MS;
      if (gapMaxMs < gapMinMs) {
        sendJson(res, 400, { error: "The max gap must be at least the min gap." });
        return;
      }
      if (!runner.creatorGmail()) {
        sendJson(res, 400, { error: "CREATOR_GMAIL is not set — set the creation Gmail in .env first." });
        return;
      }
      runner.start({ emails, countries, gapMinMs, gapMaxMs, headed: data && data.headed === true });
      sendJson(res, 202, { ok: true, started: true, total: emails.length, countries, headed: runner.headed });
      return;
    }

    if (req.method === "POST" && pathname === "/api/stop") {
      const stopped = await runner.stop();
      sendJson(res, 200, { ok: true, stopped });
      return;
    }

    // Type a code by hand when Gmail auto-fetch is not set up.
    if (req.method === "POST" && pathname === "/api/otp") {
      const body = await readBody(req);
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body." });
        return;
      }
      const result = runner.provideManualOtp(data && data.code);
      if (result === "bad-code") {
        sendJson(res, 400, { error: "Enter the 6-digit code." });
        return;
      }
      if (!result) {
        sendJson(res, 409, { error: "No OTP is being waited for right now." });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // Start Gmail OAuth — the creation Gmail (which=creator:
    // your-creation@gmail.com, signup OTPs arrive in its own inbox)
    // or the OTP inbox (which=otp: your-otp-inbox@gmail.com, where the
    // muse-mails forward, so email-change OTPs land there).
    if (req.method === "GET" && pathname === "/api/auth/gmail") {
      const which = url.searchParams.get("which") || "otp";
      if (which !== "creator" && which !== "otp") {
        sendJson(res, 400, { error: "which must be creator or otp." });
        return;
      }
      try {
        const auth = gmailLib.authUrl({ which, redirectUri: redirectUri(req), state: newGmailState() });
        res.writeHead(302, { Location: auth });
        res.end();
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }

    // Google redirects back here with ?code=…&state=otp:<token> —
    // exchange the code, save the token for that inbox, go back.
    if (req.method === "GET" && pathname === GMAIL_CALLBACK_PATH) {
      const redirectBack = (result) => {
        res.writeHead(302, { Location: "/?gmail=" + result });
        res.end();
      };
      if (url.searchParams.get("error")) {
        redirectBack("denied");
        return;
      }
      const code = url.searchParams.get("code") || "";
      const state = url.searchParams.get("state") || "";
      const sep = state.indexOf(":");
      const which = sep > 0 ? state.slice(0, sep) : "";
      const token = sep > 0 ? state.slice(sep + 1) : "";
      if (!code || (which !== "creator" && which !== "otp") || !consumeGmailState(token)) {
        redirectBack("bad_state");
        return;
      }
      try {
        await gmailLib.exchangeCode({ redirectUri: redirectUri(req), code, which });
        console.log("Gmail connected for '" + which + "' — token saved in config/ (laptop only).");
        redirectBack("connected_" + which);
      } catch (err) {
        console.error("Gmail connect failed:", err.message);
        redirectBack("failed");
      }
      return;
    }

    sendJson(res, 404, { error: "Not found." });
  } catch (err) {
    console.error("Creator error:", err.message);
    sendJson(res, 500, { error: "Server error." });
  }
});

if (require.main === module) {
  // Ctrl+C / terminal close must never orphan openvpn.exe: stop the
  // run, drop the VPN tunnel, close the HTTP server, then exit.
  // (2026-12-01: the 20:03 run was killed with Ctrl+C and its openvpn
  // kept holding the single ovpn-dco adapter — every later connect
  // failed "in use or disabled".)
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  server.listen(PORT, HOST, () => {
    console.log(`🛠️  HM Muse Account Creator: http://${HOST}:${PORT}`);
    try {
      const mails = emailListLib.readEmailList();
      console.log(`📧 Mails: email.txt (${mails.length} mail(s) — already-created ones are skipped on a re-run)`);
    } catch (err) {
      console.log(`📧 Mails: ${err.message}`);
    }
    console.log(`📁 Results: data/results.json (import into the panel later)`);
    console.log(`👤 Creation Gmail: ${process.env.CREATOR_GMAIL || "(not set — add CREATOR_GMAIL to .env)"} (every account signs up with this Gmail; Settings opens after the chat loads so the mail can be changed to the next muse-mail)`);
    console.log(`📬 Domain-mail OTP: HM Inbox (hminbox.bond — addresses must be Shared on hminbox.bond/mails)${process.env.FORWARD_GMAIL ? "; legacy OTP inbox: " + process.env.FORWARD_GMAIL : ""}`);
    const hasOpenvpnCredentials = Boolean(process.env.OPENVPN_USER || process.env.OPENVPN_PASS);
    const vpnUser = hasOpenvpnCredentials ? (process.env.OPENVPN_USER || "") : (process.env.SURFSHARK_USER || "");
    const vpnPass = hasOpenvpnCredentials ? (process.env.OPENVPN_PASS || "") : (process.env.SURFSHARK_PASS || "");
    if (Boolean(vpnUser) !== Boolean(vpnPass)) {
      console.warn("⚠️  VPN credentials are incomplete — set both username and password (OPENVPN_* or legacy SURFSHARK_*), or leave both blank for profiles without login.");
    }
  });
}

let shuttingDown = false;

/**
 * Best-effort graceful shutdown: stop the run, drop the VPN tunnel,
 * close the HTTP server, then exit. `deps` is for tests: { runner,
 * server, exit } — defaults are this module's runner/server and
 * process.exit. Runs once; never hangs (5s force-exit backstop).
 *
 * The run is stopped fire-and-forget (stop() waits for the run to
 * wind down, which can take a while — the exit below does not wait
 * for it); the VPN disconnect IS awaited, so the tunnel is down
 * before the process goes away.
 */
async function shutdown(signal, deps = {}) {
  if (shuttingDown) return;
  shuttingDown = true;
  const r = deps.runner || runner;
  const s = deps.server || server;
  const exit = deps.exit || process.exit;
  console.log("\n" + signal + " — shutting down, disconnecting VPN …");
  try {
    const p = r.stop();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch { /* best effort */ }
  try {
    await r.disconnectVpn();
  } catch { /* best effort */ }
  const done = () => exit(0);
  try {
    s.close(done);
  } catch {
    done();
  }
  // Backstop, unref'd: it must not hold the process open on its own
  // (in tests, or after a clean close). If close() hangs, the open
  // server handle keeps the loop alive, so this still fires.
  setTimeout(() => exit(0), 5000).unref();
}

module.exports = { server, runner, shutdown };

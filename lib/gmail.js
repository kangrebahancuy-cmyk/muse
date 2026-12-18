/**
 * gmail.js — Gmail OTP fetch for the laptop creator (local tokens only).
 * ===================================================================
 * Two inboxes, one token each, stored ONLY on this laptop in config/:
 *   creator — the CREATION Gmail (your-creation@gmail.com). Accounts
 *             are created with it, so their signup OTPs arrive in
 *             its own inbox. Token: config/gmail-creator-token.json.
 *   otp     — LEGACY OTP inbox (your-otp-inbox@gmail.com), only for
 *             old-domain mails. @hminbox.bond domain mails read
 *             their email-change OTP from HM Inbox instead
 *             (lib/hminbox.js — no token).
 *             Token: config/gmail-otp-token.json.
 *
 * Each token comes from its own OAuth consent, using a NEW "Desktop app"
 * OAuth client made for THIS script — never the panel's or the OTP
 * site's client (separation rule). The script's webpage drives the
 * consent flow (server.js /api/auth/gmail?which=creator|otp), and the
 * token is saved to config/gmail-<which>-token.json. Tokens are never
 * logged, never printed, never leave the laptop.
 *
 * googleapis is required lazily (inside the functions that need it) so
 * the pure modules and the unit tests never load it.
 *
 * The OTP value is returned to the caller and is NEVER logged.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const otpLib = require("./otp");

const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const CONFIG_DIR = path.join(__dirname, "..", "config");

function tokenPath(which) {
  return path.join(CONFIG_DIR, `gmail-${which}-token.json`);
}

function loadToken(which) {
  try {
    const data = JSON.parse(fs.readFileSync(tokenPath(which), "utf8"));
    return data && data.refresh_token ? data : null;
  } catch {
    return null;
  }
}

function saveToken(which, tokens) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(tokenPath(which), JSON.stringify(tokens, null, 2) + "\n", { mode: 0o600 });
}

function isConnected(which) {
  return Boolean(loadToken(which));
}

function oauthClient({ clientId, clientSecret, redirectUri }) {
  if (!clientId || !clientSecret) {
    throw new Error("Google OAuth is not set up — fill GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET in .env.");
  }
  const { google } = require("googleapis");
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

/** Consent URL for one inbox ("creator" or "otp"). `state` is a one-time CSRF token kept by the server. */
function authUrl({ which, redirectUri, state }) {
  const client = oauthClient({
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || "",
    redirectUri,
  });
  return client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [GMAIL_SCOPE],
    state: `${which}:${state}`,
  });
}

/** Exchange the code Google redirects back with, and save the token for that inbox. Returns the inbox key. */
async function exchangeCode({ redirectUri, code, which }) {
  const client = oauthClient({
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || "",
    redirectUri,
  });
  const { tokens } = await client.getToken(code);
  if (!tokens || !tokens.refresh_token) {
    throw new Error("Google did not return a refresh token. Try again and pick the right account.");
  }
  saveToken(which || "otp", tokens);
  return which || "otp";
}

function gmailClient(which) {
  const token = loadToken(which);
  if (!token) throw new Error("Gmail is not connected for '" + which + "' yet — use the Connect button on the webpage.");
  const client = oauthClient({
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || "",
    redirectUri: process.env.GOOGLE_REDIRECT_URI || "http://127.0.0.1:8787/api/auth/gmail/callback",
  });
  client.setCredentials({ refresh_token: token.refresh_token });
  const { google } = require("googleapis");
  return google.gmail({ version: "v1", auth: client });
}

function decodeBody(data) {
  if (!data) return "";
  try {
    return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8");
  } catch {
    return "";
  }
}

function collectText(payload, out) {
  if (!payload) return;
  const mime = (payload.mimeType || "").toLowerCase();
  if (mime === "text/plain") out.plain.push(decodeBody(payload.body?.data));
  else if (mime === "text/html") out.html.push(decodeBody(payload.body?.data));
  for (const part of payload.parts || []) collectText(part, out);
}

function messageText(payload, snippet) {
  const out = { plain: [], html: [] };
  collectText(payload, out);
  const plain = out.plain.join("\n").trim();
  if (plain) return plain;
  const html = out.html.join("\n").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return html || snippet || "";
}

/**
 * Newest Muse OTP for one address from one inbox, or null.
 * `gmail` is injectable (tests pass a fake); when omitted, a real
 * client for `which` is built. `after` is a Date — only codes newer
 * than it count. LOCKED TO MUSE ONLY (see otp.js).
 */
async function findLatestOtp({ which, address, after, gmail }) {
  const client = gmail || gmailClient(which);
  const list = await client.users.messages.list({
    userId: "me",
    q: `to:${address} newer_than:1d`,
    maxResults: 5,
  });
  const ids = (list.data.messages || []).map((m) => m.id).filter(Boolean);
  if (!ids.length) return null;
  const afterMs = after instanceof Date ? after.getTime() : 0;
  const messages = [];
  for (const id of ids) {
    const msg = await client.users.messages.get({ userId: "me", id, format: "full" });
    const headers = msg.data.payload?.headers || [];
    const pick = (name) => headers.find((h) => h.name?.toLowerCase() === name)?.value || "";
    const from = pick("from");
    const subject = pick("subject");
    const date = pick("date");
    const dateMs = date ? Date.parse(date) : 0;
    const text = messageText(msg.data.payload, msg.data.snippet);
    const code = otpLib.extractCode(text);
    if (!code) continue;
    messages.push({ code, dateMs, from, subject });
  }
  return otpLib.pickLatestOtp(messages, afterMs);
}

module.exports = {
  GMAIL_SCOPE,
  tokenPath,
  loadToken,
  saveToken,
  isConnected,
  authUrl,
  exchangeCode,
  findLatestOtp,
};

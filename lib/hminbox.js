/**
 * hminbox.js — domain-mail OTP fetch from HM Inbox (hminbox.bond).
 * =================================================================
 * Since 12 Dec 2026 the muse-mails live on HM Inbox, Hanzla's
 * private mail site, instead of HM Mails forwarding to the OTP
 * Gmail. Mail to a created @hminbox.bond address is stored by the
 * HM Inbox Worker in Firestore (project `hm-inbox`, collection
 * `mails`). The email-change confirmation code is read back from
 * there over the Firestore REST API — no Gmail token, no OAuth,
 * nothing to connect on the webpage.
 *
 * Public read is allowed ONLY for addresses Hanzla marked Shared
 * on https://hminbox.bond/mails (Firestore rules enforce it), so
 * every address in email.txt must be created there AND shared, or
 * the query is denied and no code is ever found.
 *
 * Same selection rules as the Gmail path (otp.js): Muse-only
 * sender/subject filter, newest code wins, only codes after the
 * `after` cutoff count. The OTP value is returned to the caller
 * and is NEVER logged.
 *
 * Set HM_INBOX_OTP=off in .env to disable this provider (the
 * runner then falls back to the old Gmail OTP inbox / manual box).
 */
"use strict";

const otpLib = require("./otp");

const HM_INBOX_DOMAIN = "hminbox.bond";
const FIRESTORE_PROJECT = "hm-inbox";
const RUN_QUERY_URL =
  "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT +
  "/databases/(default)/documents:runQuery";
// receivedAt is stamped by the HM Inbox Worker (Cloudflare clock),
// `after` by this laptop. A small allowance covers clock skew so a
// fresh code is not rejected as "stale" — far smaller than the gap
// between two attempts on the same address, so an old code from an
// earlier attempt still never counts.
const CLOCK_SKEW_MS = 15000;
const FETCH_TIMEOUT_MS = 10000;

/** True when the address is an HM Inbox domain mail. */
function isHmInboxAddress(address) {
  return String(address || "").trim().toLowerCase().endsWith("@" + HM_INBOX_DOMAIN);
}

/** The local part (before @) — the Firestore `addressId`. */
function localPart(address) {
  return String(address || "").trim().toLowerCase().split("@")[0];
}

/** HM Inbox provider on unless HM_INBOX_OTP=off in .env. */
function isEnabled() {
  return String(process.env.HM_INBOX_OTP || "").trim().toLowerCase() !== "off";
}

/**
 * The Firestore structuredQuery for the newest mails of one
 * address: mails where addressId == local, receivedAt desc,
 * limit 5 (same window the Gmail path reads).
 */
function buildQuery(address) {
  return {
    structuredQuery: {
      from: [{ collectionId: "mails" }],
      where: {
        fieldFilter: {
          field: { fieldPath: "addressId" },
          op: "EQUAL",
          value: { stringValue: localPart(address) },
        },
      },
      orderBy: [{ field: { fieldPath: "receivedAt" }, direction: "DESCENDING" }],
      limit: 5,
    },
  };
}

function stringField(fields, name) {
  const v = fields && fields[name];
  return v && typeof v.stringValue === "string" ? v.stringValue : "";
}

/**
 * Turn a runQuery response into otp.js messages
 * [{ code, dateMs, from, subject }]. Rows without a document
 * (Firestore returns [{}] for no matches), without a 6-digit code,
 * or without a parseable receivedAt are dropped. The Worker's
 * pre-extracted `otp` field wins; otherwise the code is extracted
 * from the mail text with the same regex as the Gmail path.
 */
function parseRunQueryResponse(json) {
  const rows = Array.isArray(json) ? json : [];
  const messages = [];
  for (const row of rows) {
    const fields = row && row.document && row.document.fields;
    if (!fields) continue;
    const from = stringField(fields, "from");
    const subject = stringField(fields, "subject");
    const receivedAt = fields.receivedAt && fields.receivedAt.timestampValue;
    const dateMs = receivedAt ? Date.parse(receivedAt) : 0;
    if (!dateMs) continue;
    const stored = stringField(fields, "otp");
    const code = /^\d{6}$/.test(stored)
      ? stored
      : otpLib.extractCode(stringField(fields, "text"));
    if (!code) continue;
    messages.push({ code, dateMs, from, subject });
  }
  return messages;
}

/**
 * Newest Muse OTP for one @hminbox.bond address, or null.
 * `after` is a Date — only codes newer than it (minus the clock
 * skew allowance) count. `fetchImpl` is injectable for tests.
 * Throws on HTTP/network failure; the caller's waitForOtp logs it
 * and keeps polling until its cap.
 */
async function findLatestOtp({ address, after, fetchImpl }) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== "function") {
    throw new Error("HM Inbox OTP needs Node 20+ (global fetch is missing).");
  }
  const res = await doFetch(RUN_QUERY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(buildQuery(address)),
    signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout
      ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
      : undefined,
  });
  if (!res.ok) {
    // 403 = rules denied the read: the address is not created or
    // not Shared on hminbox.bond/mails. Say so in the log instead
    // of a bare status code.
    const hint = res.status === 403
      ? " — is " + address + " created AND Shared on https://hminbox.bond/mails?"
      : "";
    throw new Error("HM Inbox query failed (HTTP " + res.status + ")" + hint);
  }
  const json = await res.json();
  const afterMs = after instanceof Date ? after.getTime() : 0;
  return otpLib.pickLatestOtp(parseRunQueryResponse(json), afterMs - CLOCK_SKEW_MS);
}

module.exports = {
  HM_INBOX_DOMAIN,
  FIRESTORE_PROJECT,
  RUN_QUERY_URL,
  CLOCK_SKEW_MS,
  isHmInboxAddress,
  localPart,
  isEnabled,
  buildQuery,
  parseRunQueryResponse,
  findLatestOtp,
};

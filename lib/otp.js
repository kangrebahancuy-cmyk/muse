/**
 * otp.js — pure OTP parsing + selection for the creator.
 * ======================================================
 * Two sources feed the creator: the creation Gmail ("creator" —
 * your-creation@gmail.com, signup OTPs arrive in its own inbox,
 * read via gmail.js) and the domain mail ("otp" — the
 * email-change confirmation code, read from HM Inbox for
 * @hminbox.bond mails via hminbox.js, or from the legacy OTP
 * Gmail for old-domain mails). The caller picks the source per
 * step; the code below does not care which one it is.
 * Codes go through the same filter: a code counts only if the mail's
 * sender or subject mentions Muse / Claude / Anthropic, or it comes
 * from one of Meta's exact account-security senders (same rule as the
 * OTP site and the panel — another service's code is never accepted).
 *
 * The OTP value is returned to the caller and is NEVER logged.
 * Everything here is pure — the fetch clients live in gmail.js
 * and hminbox.js.
 */
"use strict";

const CODE_RE = /\b(\d{6})\b/;
const MUSE_RE = /muse|claude|anthropic/i;
// Meta sends Muse login codes from its account-security addresses,
// which never mention Muse in the sender. (Same list as the OTP site.)
const MUSE_SENDERS = ["security@account.meta.com", "notification@email.meta.com"];

/** Extract the first 6-digit code from a message body, or null. */
function extractCode(text) {
  const m = String(text || "").match(CODE_RE);
  return m ? m[1] : null;
}

/** True when the message looks like a Muse OTP mail (sender/subject). */
function isMuseOtpMail({ from, subject }) {
  const haystack = String(from || "") + " " + String(subject || "");
  if (MUSE_RE.test(haystack)) return true;
  const fromLower = String(from || "").toLowerCase();
  return MUSE_SENDERS.some((s) => fromLower.includes(s));
}

/**
 * Pick the newest Muse OTP from a list of messages.
 * Input: [{ code, dateMs, from, subject, ... }] — the caller fetches
 * the raw messages (gmail.js) and passes them here.
 * `afterMs` (epoch ms, 0 = any time): only codes dated AFTER it count,
 * so a flow never picks up a stale code from an earlier attempt.
 * Returns { code, dateMs, from, subject } or null. The newest
 * Muse-like code wins; other services' codes are ignored entirely.
 */
function pickLatestOtp(messages, afterMs) {
  const after = Number(afterMs) || 0;
  const candidates = (messages || [])
    .filter((m) => m && m.code && Number(m.dateMs) > after && isMuseOtpMail(m));
  if (!candidates.length) return null;
  candidates.sort((a, b) => Number(b.dateMs) - Number(a.dateMs));
  return candidates[0];
}

/**
 * Wait for an OTP using a poll function, with a visible cap.
 * `findOtp` is called with (afterDate) and returns a code object or
 * null; `onLog` gets one line per attempt ("attempt N, Xs left") and
 * `isStopped` ends the wait early (the Stop button).
 * Returns the code object, or throws when the cap is hit / stopped.
 * `opts` is for tests: { pollEveryMs, maxMs, now }.
 */
async function waitForOtp(findOtp, after, { onLog, isStopped, pollEveryMs, maxMs, now } = {}) {
  // 5s, not 10s (2026-12-01): the 19:17 run took 11s from "Fetching
  // OTP" to "OTP found" — Gmail delivery dominates, but a 10s poll
  // adds up to 10s of pure waiting after the mail lands. The 120s
  // cap is unchanged (24 Gmail lookups max per attempt).
  const pollMs = typeof pollEveryMs === "number" ? pollEveryMs : 5000;
  const max = typeof maxMs === "number" ? maxMs : 120000;
  const clock = now || Date.now;
  const deadline = clock() + max;
  let attempt = 0;
  for (;;) {
    if (isStopped && isStopped()) {
      const err = new Error("Stopped.");
      err.code = "STOPPED";
      throw err;
    }
    const leftMs = deadline - clock();
    if (leftMs <= 0) break;
    attempt++;
    let found = null;
    try {
      found = await findOtp(after);
    } catch (err) {
      if (onLog) onLog("OTP lookup failed (" + err.message + ") — attempt " + attempt + ", " + Math.ceil(leftMs / 1000) + "s left.");
    }
    if (found) return found;
    if (isStopped && isStopped()) {
      const err = new Error("Stopped.");
      err.code = "STOPPED";
      throw err;
    }
    if (onLog) onLog("Waiting for OTP… attempt " + attempt + ", " + Math.ceil(Math.max(0, deadline - clock()) / 1000) + "s left.");
    await sleep(Math.min(pollMs, Math.max(0, deadline - clock())));
  }
  throw new Error("No OTP arrived within " + Math.ceil(max / 1000) + "s.");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { extractCode, isMuseOtpMail, pickLatestOtp, waitForOtp, CODE_RE, MUSE_SENDERS };

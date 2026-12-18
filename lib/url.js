/**
 * url.js — pure URL + page-state helpers for the creator.
 * =======================================================
 * Hanzla's method, step by step: after the signup OTP a profile
 * form (first name, last name, date of birth) appears — fill it with
 * a random 18+ identity — and only then does the waitlist page
 * appear; VPN on (US) + reload makes it go away. If a verification is
 * asked for anyway, trim the URL — remove the verification part, keep up
 * to "access" — and reload. Keep switching US locations until one works.
 *
 * Everything here is a pure function of its inputs (no browser, no
 * network), so it is unit-tested directly.
 */
"use strict";

const RE_BANNED = /muse is disabled|account (has been )?(disabled|suspended|banned)|your account is (disabled|suspended)|this account (has been|is) (disabled|suspended|banned)/i;
const RE_IDENTITY = /verify your identity/i;
const RE_VERIFICATION_URL = /\/verification/i;
const RE_VERIFICATION_TEXT = /verification required|complete verification|verify (your )?(account|email)|we need to verify/i;
const RE_WAITLIST = /waitlist|you'?re on the (waiting )?list|join(ed)? the waitlist|we'?ll let you know when/i;
// Profile form (Hanzla, 1 Dec 2026, from his own manual signup):
// after the code, muse.ai asks for first name, last name and date
// of birth, before the waitlist. All three signals must be present
// — the login page has none of them, the chat has none either.
const RE_PROFILE_FIRST = /first name/i;
const RE_PROFILE_LAST = /last name/i;
const RE_PROFILE_DOB = /date of birth|birth ?date|birthday/i;
// Existing-account screen (Hanzla, 1 Dec 2026): on a retry with a
// mail that already has a Muse account, after the OTP the profile
// form does NOT appear — instead the page says a Meta Account was
// found for the info and offers Continue (use the existing account)
// or Create new account. The script must click Continue — NEVER
// "Create new account".
// REAL wording, from Hanzla's screenshot (1 Dec 19:17 PKT — the
// f63b041 detector missed it live): "Continue with your Meta
// Account / We found a Meta Account associated with your info. You
// can use Muse with your existing account, or create a new one
// instead. / 1 profile will have access to Muse / Continue /
// Create new account". The page NEVER says "already", and "Create
// new account" is a LINK, not a button — so detection is on the
// page text (innerText, links included), never on button inventory,
// and matches "existing account" as well as the old "already"
// wording. All three signals are required — "existing account" (or
// "already" + "account"), "Create new account", and "Continue" —
// so a login page (no Create-new-account link) or the waitlist
// (neither) never matches. Checked before the profile/waitlist
// matchers so neither swallows it.
const RE_EXISTING_ACCOUNT = /existing account|already (have|has|an) (an )?account|account already (exists|linked)|already linked/i;
const RE_CREATE_NEW_ACCOUNT = /create (a )?new account/i;
// screenshot of the real page): after the VPN reload, muse.ai shows
// https://muse.ai/access/disclosure — "Get started with Muse", two
// sections ("Your personal AI agent", "You're in control"), terms
// footer, one big blue Continue button.
// Detection: the URL alone is the primary signal; the fallback is
// the heading (or the word "disclosure") plus a Continue label.
// Button labels are part of the page text (innerText), so a
// "Continue" label in the text is the button signal. Checked after
// the more specific states so it never fires on chat, waitlist or
// profile text.
const RE_DISCLOSURE = /disclosure/i;
const RE_DISCLOSURE_URL = /\/disclosure/i;
const RE_DISCLOSURE_HEADING = /get started with muse/i;
const RE_CONTINUE = /\bcontinue\b/i;
const RE_LOGIN_URL = /\/(login|signin|sign-in|auth)\b/i;
const RE_LOGIN_TEXT = /(log in|sign in) to (muse|continue)|log in to your account/i;
const RE_ALIVE = /ask muse|message muse|new chat|chat with muse|what can i do for you|how can i help/i;
// Activation view (Hanzla, 1 Dec 2026, live 20:46 run): after the
// code on an already-created account, Muse lands on a name-choice
// view — "What would you like to call me?" (Archer / Pip / Muse) —
// inside the logged-in chat. The question (or the "I'm your
// personal agent" greeting) alone could be quoted anywhere, so a
// chat signal is required too — the "Chats" sidebar, "Connected",
// or the Settings button label, all of which are in the page text.
// Without a chat signal the page stays unknown.
const RE_ACTIVATION = /what would you like to call me|i'?m your personal agent/i;
const RE_ACTIVATION_CHAT = /\bchats\b|connected|settings/i;
const RE_ACTIVATION_URL = /[?&]activation_view=setup/i;

/**
 * Trim a Muse URL to the "access" step: everything after the first
 * "/access" path segment is dropped (query string and hash included).
 * Hanzla's trick when a verification screen shows: remove the
 * verification part, keep up to "access", reload.
 *   https://muse.ai/access/verify?x=1  ->  https://muse.ai/access
 *   https://muse.ai/access             ->  https://muse.ai/access
 *   https://muse.ai/                   ->  https://muse.ai/ (unchanged)
 * A URL with no "/access" segment is returned unchanged.
 */
function trimToAccess(rawUrl) {
  const u = String(rawUrl || "");
  const m = u.match(/^([^?#]*?\/access)(?:[\/?#].*)?$/i);
  if (!m) return u;
  return m[1];
}

/**
 * Classify a loaded muse.ai page for the CREATION flow.
 * Same evidence rules as the panel's health check (URL + page text),
 * plus the waitlist state the creation flow has to get past.
 * Returns { state, reason } where state is one of:
 *   alive                — chat loads (account created + reachable)
 *   profile              — first name / last name / date of birth
 *                         form (fill it, then the waitlist appears)
 *   waitlist             — the waitlist page (needs VPN + reload)
 *   disclosure           — a disclosure screen after the VPN reload
 *                         (click Continue to dismiss it)
 *   needs_verification   — a verification screen (trim URL / switch VPN)
 *   identity_verification— "Verify your identity" (manual, Hanzla only)
 *   banned               — account disabled/suspended
 *   login                — login page shows again
 *   unknown              — anything else
 */
function classifyCreationPage({ url, title, text }) {
  const u = String(url || "");
  const t = String(text || "");
  const ti = String(title || "");

  if (RE_BANNED.test(t) || RE_BANNED.test(ti)) {
    return { state: "banned", reason: "Page says the account is disabled/suspended." };
  }
  if (RE_IDENTITY.test(t) || RE_IDENTITY.test(ti)) {
    return { state: "identity_verification", reason: "Page asks to verify your identity." };
  }
  if (RE_VERIFICATION_URL.test(u) || RE_VERIFICATION_TEXT.test(t)) {
    return { state: "needs_verification", reason: "Landed on a verification screen (" + u + ")." };
  }
  // Existing account (retry with a mail that already has one):
  // "existing account" (or "already" + "account") plus BOTH labels
  // — Continue and Create new account — present in the page text
  // (links included: "Create new account" is a link, not a button).
  if (RE_EXISTING_ACCOUNT.test(t) && RE_CREATE_NEW_ACCOUNT.test(t) && RE_CONTINUE.test(t)) {
    return { state: "existing_account", reason: "Account already exists — Continue to use it, or create a new account." };
  }
  if (RE_PROFILE_FIRST.test(t) && RE_PROFILE_LAST.test(t) && RE_PROFILE_DOB.test(t)) {
    return { state: "profile", reason: "Profile form is showing (first name, last name, date of birth)." };
  }
  if (RE_WAITLIST.test(t) || RE_WAITLIST.test(ti)) {
    return { state: "waitlist", reason: "Waitlist page is showing." };
  }
  if (RE_LOGIN_URL.test(u) || RE_LOGIN_TEXT.test(t)) {
    return { state: "login", reason: "Login page shows again." };
  }
  // Disclosure: the URL alone is the primary signal; otherwise the
  // heading (or the word "disclosure") plus a Continue label.
  if (RE_DISCLOSURE_URL.test(u)) {
    return { state: "disclosure", reason: "Disclosure page is showing (" + u + ")." };
  }
  if (
    (RE_DISCLOSURE.test(t) || RE_DISCLOSURE.test(ti) || RE_DISCLOSURE_HEADING.test(t) || RE_DISCLOSURE_HEADING.test(ti)) &&
    (RE_CONTINUE.test(t) || RE_CONTINUE.test(ti))
  ) {
    return { state: "disclosure", reason: "Disclosure screen is showing (Continue to dismiss)." };
  }
  // Activation view: a name-choice screen inside the logged-in
  // chat — alive, not unknown (2026-12-01: the live 20:46 run
  // polled "unknown" for the full 30s on this screen while the
  // chat and its Settings button were right there).
  if (RE_ACTIVATION.test(t) && RE_ACTIVATION_CHAT.test(t)) {
    return { state: "alive", reason: "Chat loads normally (activation view — pick a name)." };
  }
  // Activation view by URL (5 Dec 2026, live run): after the
  // disclosure is clicked the app lands on
  // https://muse.ai/?activation_view=setup — the name-choice view
  // inside the logged-in chat. The question + chat-signal rule
  // above needs both; on this URL either one is enough — the
  // route IS the activation view, so once the page has rendered
  // at all it is a pass, not a failure. A blank page (spinner)
  // has no text and stays unknown: never a fake success.
  if (RE_ACTIVATION_URL.test(u) && t.trim()) {
    return { state: "alive", reason: "Chat loads normally (activation view — pick a name)." };
  }
  if (RE_ALIVE.test(t)) {
    return { state: "alive", reason: "Chat loads normally." };
  }
  if (/composer|message-input|textarea/i.test(t) && !/error|something went wrong/i.test(t)) {
    return { state: "alive", reason: "Chat loads normally." };
  }
  return {
    state: "unknown",
    reason: "Could not tell the state from URL/text (url: " + u + ").",
  };
}

module.exports = { trimToAccess, classifyCreationPage };

/**
 * creator.js — the Playwright engine: create ONE Muse account.
 * ============================================================
 * Hanzla's exact method, automated — create with the creation
 * Gmail, then change the email to a muse-mail in Settings:
 *   1. VPN OFF. Open muse.ai, wait for it to FULLY load (the
 *      Continue button visible + enabled), enter the creation
 *      Gmail for this account — the SAME plain Gmail for every
 *      account (CREATOR_GMAIL, your-creation@gmail.com): signup
 *      with a dot- or plus-trick variant of it does NOT work —
 *      submit.
 *   2. Enter the signup OTP (auto from the creation Gmail's own
 *      inbox, or typed on the webpage). The moment the code is
 *      accepted, the account exists — that is `createdAt` (the
 *      panel's 48h timer runs from here).
 *   3. A profile form appears (first name, last name, date of
 *      birth). Fill it with a random 18+ identity — the accounts are
 *      sold on, so no real identity is ever used, and the chosen
 *      values are never logged.
 *   4. The waitlist page appears. VPN ON (a server from the selected
 *      OpenVPN profile group — the default country order starts with
 *      US, then Canada, Japan, Singapore, Mexico, Australia, UK) +
 *      reload — the waitlist disappears. If verification is asked,
 *      trim the URL (remove the verification part, keep up to
 *      "access") and reload. Keep switching servers until one
 *      works. The location that works is returned, so the runner can
 *      stay on it for the batch (one working location yields 10–20
 *      accounts).
 *   5. A disclosure screen can appear after the reload — click its
 *      Continue button. Once the chat loads, OPEN Settings — nothing
 *      else. Settings opens Meta Accounts Center (usually a new tab,
 *      which the engine follows) and the engine changes the
 *      account's email to the target muse-mail from email.txt there
 *      itself (Meta Account -> profile card -> email row -> Add or
 *      edit contact info -> Add new contact info -> Add email ->
 *      Next -> paste the code -> Done). When the change fails, the
 *      account stays on the creation Gmail and the result says so
 *      (status "created_needs_email_change"). In headed mode the
 *      window is held open on Settings until it is closed by hand,
 *      so the change can be done right there; the next account
 *      starts when the window closes.
 *   6. On some Gmails Muse says the account can't be created right
 *      now (a popup with an OK button): click OK, close, and move
 *      to the next mail — that mail is recorded failed, the batch
 *      keeps going.
 *   7. The creation Gmail may already have an account and be logged
 *      in: muse.ai can open straight into the chat (no signup form
 *      at all — the live run, 2026-12-03, account 1/100), or the
 *      chat can load right after the email is submitted, or while
 *      the code entry is waited for. That is not a new account —
 *      there is no createdAt to record — so the whole signup is
 *      skipped and Settings is opened only, exactly as after a
 *      creation; the result row says status "already_logged_in"
 *      (createdAt empty). When the account is already on the target
 *      mail, Settings is skipped and the same status comes back.
 *
 * The engine is defensive like the panel's muse.js: every step first
 * observes the page (URL, inputs, buttons) and throws a clear error
 * describing what it found when it cannot proceed. The OTP value is
 * passed only into the page form and is NEVER logged.
 *
 * The engine never disconnects the VPN — the runner owns the tunnel
 * across the batch (stay on the working location). The browser is
 * always closed in the finally block. The VPN connects ONLY at the
 * waitlist bypass, never at the start of an account.
 *
 * playwright is required lazily (inside createAccount) so importing
 * this module never needs the browser installed.
 */
"use strict";

const { trimToAccess, classifyCreationPage } = require("./url");
const otpLib = require("./otp");
const { nextLocation } = require("./vpn");

const MUSE_BASE_URL = (process.env.MUSE_BASE_URL || "https://muse.ai").replace(/\/$/, "");
const OTP_POLL_MAX_MS = parseInt(process.env.OTP_POLL_MAX_MS || "120000", 10);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function stoppedError() {
  const err = new Error("Stopped.");
  err.code = "STOPPED";
  return err;
}

function isStoppedError(err) {
  return Boolean(err && (err.code === "STOPPED" || err.message === "Stopped."));
}

/** Sleep that a Stop can cut short (checks isStopped ~once a second). */
async function sleepInterruptible(ms, isStopped) {
  const end = Date.now() + Math.max(0, ms);
  while (Date.now() < end) {
    if (isStopped && isStopped()) return false;
    await sleep(Math.min(1000, end - Date.now()));
  }
  return !(isStopped && isStopped());
}

/**
 * Headed (visible browser) mode — Hanzla wants to watch the browser
 * work. Headed is on when the batch form's "Browser window dikhao"
 * checkbox is ticked OR CREATOR_HEADED=1 in .env (either one opts
 * in; to stay headless, leave both off). A headed run uses a
 * slow-motion delay so the clicks and typing are followable live;
 * a headless run is exactly as fast as before (no slowMo).
 */
const HEADED_SLOW_MO_MS = 150;
const HEADED_LEAVE_OPEN_TIMEOUT_MS = 5 * 60 * 1000;

/** True when CREATOR_HEADED=1/true/yes in .env. */
function isHeadedEnv() {
  const v = String(process.env.CREATOR_HEADED || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function launchOptions({ headed } = {}) {
  const isHeaded = headed === true || (headed === undefined && isHeadedEnv());
  const opts = {
    headless: !isHeaded,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  };
  if (isHeaded) opts.slowMo = HEADED_SLOW_MO_MS;
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    opts.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  return opts;
}

/**
 * Let the page settle before touching the form: wait for network idle
 * (the page's JS has loaded and React has hydrated, so the Continue
 * handler is wired) plus a short extra sleep. networkidle may never
 * fire on a page that keeps a connection open — the timeout then
 * falls through to the sleep, so the run never hangs here.
 * (2026-12-01: the form was clicked ~3s after domcontentloaded and
 * never advanced — the click landed before the form was interactive.)
 * Speed (2026-12-01): the cap was 15s + 2s; muse.ai holds
 * connections open, so a slow load burned the whole 15s. 10s + 1s
 * is still far past any real hydration — the value-stick check and
 * the re-submit retry stay as the guards against an unhydrated form.
 */
async function waitForPageSettled(page, { timeoutMs = 10000, extraMs = 1000 } = {}) {
  if (page && typeof page.waitForLoadState === "function") {
    try {
      await page.waitForLoadState("networkidle", { timeout: timeoutMs });
    } catch { /* fall through to the extra sleep */ }
  }
  await sleep(extraMs);
}

/**
 * The raw Playwright error a locator probe throws when the page is
 * mid-navigation: the frame's document is being replaced, not the
 * browser being closed. On a slow connection it fires exactly when
 * the flow probes the page right after a submit.
 */
function isPageClosedError(err) {
  return Boolean(
    err && typeof err.message === "string" &&
      /target page, context or browser has been closed/i.test(err.message)
  );
}

function pageIsClosed(page) {
  try {
    return typeof page.isClosed === "function" ? page.isClosed() : false;
  } catch {
    return false;
  }
}

/**
 * locator.count() that never surfaces the raw "closed" error: while
 * the page is alive but mid-navigation it means "nothing there
 * yet" (0 — the poll retries once the navigation lands); only a
 * genuinely closed page fails, with a clear message. Any other
 * error passes through unchanged.
 */
async function safeLocatorCount(locator, page) {
  try {
    return await locator.count();
  } catch (err) {
    if (!isPageClosedError(err)) throw err;
    if (pageIsClosed(page)) {
      throw new Error(
        "The browser page closed while the script was reading it — the run cannot continue (the page was closed, not still loading)."
      );
    }
    return 0;
  }
}

// The "can't create right now" popup (Hanzla, 1 Dec 2026): on some
// mails Muse refuses the creation with a popup — "You can't create
// a new account right now." (also seen without "new": "You can't
// create an account right now") — and an OK button. The account is
// not a failure of the script: OK is clicked, the browser closes,
// and the batch moves to the next mail with this mail recorded
// failed. The "a new" matters: the first version of this regex only
// matched "create an account" and missed the live popup's "create
// a new account" wording entirely (22:19 PKT run).
const RE_CANT_CREATE = /can[’']?t create (a new |an? )?account right now/i;

function cantCreateError() {
  const err = new Error(
    "Muse said this account can't be created right now — OK clicked, moving to the next mail."
  );
  err.code = "CANT_CREATE";
  return err;
}

function isCantCreateError(err) {
  return Boolean(err && err.code === "CANT_CREATE");
}

/**
 * If the "can't create (a new) account right now" popup is showing,
 * click its OK button and throw the CANT_CREATE error (the caller
 * records the mail failed and moves on). Returns false when no
 * such popup is on the page. The OK match is the whole label, so
 * an unrelated button is never clicked; the text gate means the
 * click only ever happens on the popup. `snap` is an optional
 * snapshot the caller already took — the poll loops pass theirs so
 * the check costs no extra snapshot per iteration.
 */
async function checkCantCreatePopup(page, onLog, snap) {
  const text = snap ? snap.text || "" : (await pageSnapshot(page)).text || "";
  if (!RE_CANT_CREATE.test(text)) return false;
  await clickControlMatching(page, /^\s*ok(ay)?\s*$/i).catch(() => {});
  if (onLog) onLog("Muse says this account can't be created right now — OK clicked, moving to the next mail.");
  throw cantCreateError();
}

/**
 * Wait for the page to FULLY load before touching it: the load
 * event first (a generous cap — on a slow connection the document
 * and its scripts can take tens of seconds; the load event implies
 * domcontentloaded), then the network settle, then a short sleep.
 * The load wait returns the moment the page is loaded — it never
 * sleeps a fixed long time — so a fast load costs nothing extra.
 * (2026-12-01: the log printed "Loaded: ..." while the page was
 * still loading on Hanzla's slow net — the old wait was
 * domcontentloaded + networkidle 10s, and the 10s cap burned
 * before the page finished, so the submit landed on a half-loaded
 * page and the first locator probe after it died with "Target
 * page, context or browser has been closed".)
 * Pass settleTimeoutMs: 0 to skip the network settle (a pure load
 * gate, for right after a submit — the code-input poll below
 * covers the form appearing), or extraMs: 0 to skip the sleep.
 */
async function waitForPageLoaded(page, { loadTimeoutMs = 60000, settleTimeoutMs = 10000, extraMs = 1000 } = {}) {
  if (page && typeof page.waitForLoadState === "function") {
    try {
      await page.waitForLoadState("load", { timeout: loadTimeoutMs });
    } catch { /* fall through — the stability check / poll below decides */ }
    if (settleTimeoutMs > 0) {
      try {
        await page.waitForLoadState("networkidle", { timeout: settleTimeoutMs });
      } catch { /* fall through to the extra sleep */ }
    }
  }
  await sleep(extraMs);
}

/**
 * The email input must be present AND stable before the mail is
 * entered: present in two probes `stableMs` apart, so a
 * half-rendered form that flashes an input before a re-render
 * replaces it does not pass. Returns the input locator, or null
 * when no stable input appears in time (the caller falls back to
 * the login-form click, as before).
 */
async function waitForStableEmailInput(page, { timeoutMs = 15000, stableMs = 1000, isStopped } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const input = await findEmailInput(page);
    if (input) {
      await sleep(stableMs);
      if (isStopped && isStopped()) throw stoppedError();
      const again = await findEmailInput(page);
      if (again) return again;
    }
    if (Date.now() >= deadline) return null;
    const ok = await sleepInterruptible(Math.min(1000, deadline - Date.now()), isStopped);
    if (!ok) throw stoppedError();
  }
}

/** Compact, value-free inventory of a page's inputs + buttons (for debugging). Selects are included — the profile form's date-of-birth dropdowns are selects. */
async function pageInventory(page) {
  try {
    return await page.evaluate(() => {
      const describe = (el) => {
        const tag = el.tagName.toLowerCase();
        const type = el.getAttribute("type") || "";
        const name = el.getAttribute("name") || "";
        const ph = el.getAttribute("placeholder") || "";
        const label = el.getAttribute("aria-label") || "";
        const text = (el.innerText || "").trim().slice(0, 40);
        return [tag, type, name, ph, label, text].filter(Boolean).join("|");
      };
      const inputs = [...document.querySelectorAll("input, textarea, select")].slice(0, 12).map(describe);
      const buttons = [...document.querySelectorAll("button, a[role=button]")].slice(0, 12).map(describe);
      return { inputs, buttons };
    });
  } catch {
    return { inputs: [], buttons: [] };
  }
}

async function pageSnapshot(page) {
  let url = "";
  try {
    url = page.url();
  } catch { /* a closed page has no URL to read — keep "" */ }
  let title = "";
  let text = "";
  try {
    title = await page.title();
  } catch { /* ignore */ }
  try {
    text = (await page.evaluate(() => document.body?.innerText || "")).slice(0, 4000);
  } catch { /* ignore */ }
  return { url, title, text };
}

/** Find the first button/link/tab/row whose text, aria-label or title matches re (null when none).
 * (3 Dec 2026: the Settings rows are divs with role=button, not
 * <button>s — the old button-only selector never saw them.) */
async function findControlMatching(page, re) {
  const els = page.locator("button, a, [role=button], [role=tab], [role=menuitem], [role=link]");
  const count = await safeLocatorCount(els, page);
  for (let i = 0; i < count; i++) {
    const el = els.nth(i);
    const text = ((await el.innerText().catch(() => "")) || "").trim();
    const label = (await el.getAttribute("aria-label").catch(() => "")) || "";
    const title = (await el.getAttribute("title").catch(() => "")) || "";
    if (!re.test(text) && !re.test(label) && !re.test(title)) continue;
    // A hidden first match must not win: the live code popup's
    // Next is a div[role=button] and an earlier "Next" in DOM
    // order (e.g. the underlying page's button behind the modal)
    // would be returned first and its click would time out.
    // Only a VISIBLE match is a candidate — keep scanning.
    const visible = await el.isVisible().catch(() => false);
    if (!visible) continue;
    return { el, text, label, title };
  }
  return null;
}

/** Click the first button/link/tab/row whose text, aria-label or title matches re.
 * `force` clicks even when the control is not visible in the viewport. */
async function clickControlMatching(page, re, { force = false } = {}) {
  const found = await findControlMatching(page, re);
  if (!found) return null;
  // Capped at 5s: a click that cannot become actionable waits
  // Playwright's 30s default otherwise (2026-12-01: the 19:17
  // run spent 31s between "OTP found" and "Submitted code" with
  // no fixed wait behind it — a stuck click is the only
  // remaining candidate). A failed click must NOT report success:
  // the 5 Dec 19:25 live run logged "Code Next clicked" while
  // the popup stayed open — the click had timed out and the
  // error was swallowed here. Callers already handle null.
  const clicked = await found.el.click({ timeout: 5000, ...(force ? { force: true } : {}) }).catch(() => false);
  if (clicked === false) return null;
  return found.text || found.label || found.title || "control";
}

/**
 * Fallback for rows that are not a button/link/role at all: find
 * the shortest element whose text matches re (the label itself,
 * not a row that merely contains it), walk up to the nearest
 * clickable ancestor when there is one, and click it. Clicking
 * the label itself also works — the click bubbles to the row's
 * handler. Returns the clicked text, or null when nothing
 * matches. (3 Dec 2026: the "Meta Account" row in Muse's
 * Settings is a div row — the control scan never saw it, so the
 * mail change failed on the live run while the fake tests, whose
 * Settings used a <button>, passed.)
 */
async function clickTextRow(page, re) {
  try {
    return await page.evaluate((source, flags) => {
      const rx = new RegExp(source, flags);
      const parentOf = (el) => el.parentElement || el.parent || null;
      const clickable = (el) => {
        const tag = (el.tagName || "").toLowerCase();
        if (tag === "button" || tag === "a") return true;
        const role = (el.getAttribute && el.getAttribute("role")) || "";
        if (/^(button|link|tab|menuitem)$/i.test(role)) return true;
        return Boolean(el.getAttribute && el.getAttribute("tabindex") !== null);
      };
      let best = null;
      let bestLen = Infinity;
      for (const el of document.querySelectorAll("*")) {
        const text = (el.innerText || "").trim();
        if (!text || !rx.test(text)) continue;
        if (text.length < bestLen) { best = el; bestLen = text.length; }
      }
      if (!best) return null;
      let target = best;
      let up = best;
      while (up) {
        if (clickable(up)) { target = up; break; }
        up = parentOf(up);
      }
      const label = (target.innerText || "").trim() || (best.innerText || "").trim();
      target.click();
      return label || "row";
    }, re.source, re.flags);
  } catch {
    return null;
  }
}

/**
 * Click the first control matching re, waiting until timeoutMs
 * for it to appear — the panel may still be rendering when the
 * step starts. Tries the control scan first, then the text-row
 * fallback (div rows that are not buttons/links). Returns the
 * clicked label, or null when nothing matched in time.
 */
async function clickControlMatchingSoon(page, re, { timeoutMs = 5000, pollMs = 250, isStopped } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const found = await clickControlMatching(page, re).catch(() => null);
    if (found) return found;
    const row = await clickTextRow(page, re);
    if (row) return row;
    if (Date.now() >= deadline) return null;
    const ok = await sleepInterruptible(Math.min(pollMs, deadline - Date.now()), isStopped);
    if (!ok) throw stoppedError();
  }
}

/**
 * Find the Continue button — the signup form's own submit button
 * first (the header "Log in" button must never be the signal),
 * else the first page-wide Continue/Next button. Returns the
 * findControlMatching match object, or null when no Continue
 * button exists yet (the form has not rendered).
 */
async function findContinueButton(page) {
  try {
    const email = await findEmailInput(page);
    if (email) {
      const form = email.locator("xpath=ancestor::form[1]");
      if (await safeLocatorCount(form, page)) {
        const submits = form.locator("button[type=submit], input[type=submit]");
        if (await safeLocatorCount(submits, page)) {
          return { el: submits.first(), text: "", label: "", title: "" };
        }
      }
    }
  } catch { /* fall through to the page-wide search */ }
  return findControlMatching(page, /continue|next/i);
}

/**
 * Hanzla's load signal (1 Dec 2026): when muse.ai (re)loads, the
 * Continue button is GREYED OUT while the page is loading and
 * becomes VISIBLE once the page has fully, properly reloaded. So
 * the open-time wait is: poll until the Continue button is visible
 * AND enabled — that IS "the page fully loaded" on his slow net,
 * not just network idle. Returns the button locator when ready,
 * or null on timeout: the caller carries on with the existing
 * guards (the input-stability check, the value-stick check, the
 * re-submit retry) instead of failing on a page shape that has no
 * Continue button yet, e.g. a Log-in entry button first.
 */
async function waitForContinueReady(page, { timeoutMs = 60000, pollMs = 500, isStopped } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const found = await findContinueButton(page);
    if (found) {
      let visible = false;
      let enabled = false;
      try {
        visible = await found.el.isVisible();
      } catch { visible = false; }
      try {
        enabled = await found.el.isEnabled();
      } catch { enabled = false; }
      if (visible && enabled) return found.el;
    }
    if (Date.now() >= deadline) return null;
    const ok = await sleepInterruptible(Math.min(pollMs, deadline - Date.now()), isStopped);
    if (!ok) throw stoppedError();
  }
}

/**
 * Find the email input on a page. Tries the email-shaped selectors
 * first (type/inputmode/name/placeholder/autocomplete), then
 * fallbacks for inputs with no email attributes at all:
 *   - an aria-label mentioning email,
 *   - the first VISIBLE, ENABLED, text-like input inside a
 *     [role="dialog"] (Meta's "Add email address" popup, live
 *     5 Dec 2026: a bare type=text input whose "Enter email
 *     address" grey text is a floating label, not a placeholder
 *     attribute — all five email selectors miss it),
 *   - the only visible, enabled, text-like input on the page.
 * A candidate that is hidden or disabled is skipped, never
 * returned — fill() would wait 30s on it and time out.
 * Polls until timeoutMs (default 0 = one immediate probe) so a
 * popup whose input mounts a moment after its heading still
 * matches. Returns the input locator, or null.
 */
async function findEmailInput(page, { timeoutMs = 0, pollMs = 250, isStopped } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const found = await findEmailInputOnce(page);
    if (found) return found;
    if (Date.now() >= deadline) return null;
    const ok = await sleepInterruptible(Math.min(pollMs, deadline - Date.now()), isStopped);
    if (!ok) throw stoppedError();
  }
}

// An input the script may fill: visible and enabled. A locator
// that only matches hidden elements (a radio in a dialog that is
// still closed, an input in a popup that has not mounted yet)
// must be skipped, not returned — fill() would wait 30s on it
// and time out.
async function isFillableInput(loc) {
  try {
    return (await loc.isVisible()) && (await loc.isEnabled());
  } catch {
    return false;
  }
}

// Text-like input types: an email field is type=text (Meta's live
// Add-email input), type=email, or has no type at all. Radios,
// checkboxes, hidden/submit/button inputs are never the field.
const TEXT_INPUT_TYPES = new Set(["", "text", "email", "tel", "search", "url"]);

async function findEmailInputOnce(page) {
  const selectors = [
    'input[type="email"]',
    'input[inputmode="email"]',
    'input[name*="email" i]',
    'input[placeholder*="email" i]',
    'input[autocomplete="email"]',
    'input[aria-label*="email" i]',
  ];
  for (const sel of selectors) {
    const el = page.locator(sel).first();
    if (await safeLocatorCount(el, page)) {
      if (await isFillableInput(el)) return el;
    }
  }
  // Meta's "Add email address" dialog (Accounts Center, live
  // 5 Dec 2026): the dialog ALSO lists the existing contact
  // points as radio inputs (name=your-creation@gmail.com, checked,
  // not visible) BEFORE the bare type=text field — .first()
  // grabs the hidden radio and fill() times out on it. So scan
  // the dialog's inputs and take the first visible, enabled,
  // text-like one.
  try {
    const inDialog = page.locator('[role="dialog"]').locator("input");
    const n = await safeLocatorCount(inDialog, page);
    for (let i = 0; i < n; i++) {
      const cand = inDialog.nth(i);
      const t = String((await cand.getAttribute("type")) || "").toLowerCase();
      if (!TEXT_INPUT_TYPES.has(t)) continue;
      if (await isFillableInput(cand)) return cand;
    }
  } catch { /* fall through to the single-input fallback */ }
  // Last resort: the page has exactly one visible, enabled,
  // text-like input — it is the email field. More than one is
  // ambiguous: do not guess.
  try {
    const all = page.locator("input");
    const n = await safeLocatorCount(all, page);
    let found = null;
    for (let i = 0; i < n; i++) {
      const cand = all.nth(i);
      const t = String((await cand.getAttribute("type")) || "").toLowerCase();
      if (!TEXT_INPUT_TYPES.has(t)) continue;
      if (!(await isFillableInput(cand))) continue;
      if (found) return null; // second one: ambiguous
      found = cand;
    }
    if (found) return found;
  } catch { /* no input at all */ }
  return null;
}

async function findCodeInput(page) {
  const single = page.locator(
    'input[inputmode="numeric"], input[maxlength="6"], input[name*="code" i], input[placeholder*="code" i]'
  );
  if (await safeLocatorCount(single, page)) return { kind: "single", el: single.first() };
  const boxes = page.locator('input[maxlength="1"]');
  const n = await safeLocatorCount(boxes, page);
  if (n >= 4) return { kind: "boxes", els: boxes };
  return null;
}

// ---------- profile form (first name, last name, date of birth) ----------
// muse.ai shows this form after the signup code, before the waitlist
// (Hanzla, 1 Dec 2026, from his own manual signup). The accounts are
// sold on, so the identity is random — no real identity is ever used,
// and the chosen values are NEVER logged anywhere.

const FIRST_NAMES = [
  "Alex", "Sam", "Jordan", "Taylor", "Chris", "Priya", "Arjun",
  "Maya", "Daniel", "Sara", "Omar", "Lena", "Noah", "Emma",
  "Liam", "Aisha", "Ryan", "Zoe", "Adam", "Ethan", "Mia", "Lucas",
  "Sofia", "Bilal", "Hana", "David", "Anna", "Yusuf",
];
const LAST_NAMES = [
  "Khan", "Smith", "Patel", "Ahmed", "Brown", "Ali", "Sharma",
  "Jones", "Malik", "Wilson", "Hassan", "Taylor", "Raza", "Martin",
  "Iqbal", "Lee", "Garcia", "Kim", "Hussain", "Davis", "Clark",
  "Walker", "Hall", "Young", "King", "Wright", "Scott", "Green",
  "Baker", "Adams", "Nelson", "Carter",
];
const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/**
 * A random profile identity: a first + last name from the built-in
 * lists and a date of birth whose exact age is 18–45.
 * `rng` and `nowMs` are injectable for tests. Returns
 * { firstName, lastName, dob: { day, month, year } }.
 */
function randomProfile({ rng = Math.random, nowMs = Date.now() } = {}) {
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const earliest = new Date(nowMs);
  earliest.setFullYear(earliest.getFullYear() - 45);
  const latest = new Date(nowMs);
  latest.setFullYear(latest.getFullYear() - 18);
  latest.setDate(latest.getDate() - 1);
  const dobMs = earliest.getTime() + rng() * (latest.getTime() - earliest.getTime());
  const dob = new Date(dobMs);
  return {
    firstName: pick(FIRST_NAMES),
    lastName: pick(LAST_NAMES),
    dob: { day: dob.getDate(), month: dob.getMonth() + 1, year: dob.getFullYear() },
  };
}

/** First locator matching any of the selectors, or null. */
async function firstMatchingLocator(page, selectors) {
  for (const sel of selectors) {
    const el = page.locator(sel).first();
    if (await el.count()) return el;
  }
  return null;
}

/**
 * Find the date-of-birth fields on the profile form. Prefers three
 * <select> dropdowns (month / day / year, matched by name/id/
 * aria-label, or — when unlabelled — three selects in month, day,
 * year order), then three text inputs, then one date-of-birth text
 * input. Returns { kind, ...fields } or null.
 */
async function findDobFields(page) {
  const selects = page.locator("select");
  const n = await selects.count();
  const byRole = { month: null, day: null, year: null };
  const unlabelled = [];
  for (let i = 0; i < n; i++) {
    const el = selects.nth(i);
    const hay = (
      ((await el.getAttribute("name").catch(() => "")) || "") + " " +
      ((await el.getAttribute("id").catch(() => "")) || "") + " " +
      ((await el.getAttribute("aria-label").catch(() => "")) || "")
    ).toLowerCase();
    if (/month/.test(hay)) byRole.month = el;
    else if (/day/.test(hay)) byRole.day = el;
    else if (/year/.test(hay)) byRole.year = el;
    else unlabelled.push(el);
  }
  if (byRole.month && byRole.day && byRole.year) {
    return { kind: "selects", month: byRole.month, day: byRole.day, year: byRole.year };
  }
  if (!byRole.month && !byRole.day && !byRole.year && unlabelled.length === 3) {
    const [month, day, year] = unlabelled;
    return { kind: "selects", month, day, year };
  }
  const monthIn = await firstMatchingLocator(page, [
    'input[name*="month" i]', 'input[id*="month" i]', 'input[placeholder*="month" i]',
  ]);
  const dayIn = await firstMatchingLocator(page, [
    'input[name*="day" i]', 'input[id*="day" i]', 'input[placeholder*="day" i]',
  ]);
  const yearIn = await firstMatchingLocator(page, [
    'input[name*="year" i]', 'input[id*="year" i]', 'input[placeholder*="year" i]',
  ]);
  if (monthIn && dayIn && yearIn) {
    return { kind: "inputs", month: monthIn, day: dayIn, year: yearIn };
  }
  const single = await firstMatchingLocator(page, [
    'input[name*="birth" i]', 'input[name*="dob" i]', 'input[placeholder*="date of birth" i]',
  ]);
  if (single) return { kind: "single", el: single };
  return null;
}

/**
 * Find the profile form: first-name + last-name inputs and the
 * date-of-birth fields. Returns { first, last, dob } or null when
 * the form is not on the page.
 */
async function findProfileForm(page) {
  const first = await firstMatchingLocator(page, [
    'input[name*="first" i]',
    'input[placeholder*="first name" i]',
    'input[autocomplete="given-name"]',
  ]);
  const last = await firstMatchingLocator(page, [
    'input[name*="last" i]',
    'input[placeholder*="last name" i]',
    'input[autocomplete="family-name"]',
  ]);
  if (!first || !last) return null;
  const dob = await findDobFields(page);
  if (!dob) return null;
  return { first, last, dob };
}

/** Pick one of the candidate option values on a <select> (tries each in turn — month dropdowns may use numbers or month names). */
async function selectDobOption(selectEl, candidates) {
  let lastErr = null;
  for (const c of candidates) {
    try {
      await selectEl.selectOption(c);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    "Could not pick a date-of-birth option (tried: " + candidates.join(", ") + ")." +
      (lastErr ? " " + lastErr.message : "")
  );
}

/** Fill the date-of-birth fields with { day, month, year }. */
async function fillDob(page, dobFields, dob) {
  if (dobFields.kind === "selects") {
    await selectDobOption(dobFields.month, [
      String(dob.month),
      MONTH_NAMES[dob.month - 1],
      String(dob.month).padStart(2, "0"),
    ]);
    await selectDobOption(dobFields.day, [
      String(dob.day),
      String(dob.day).padStart(2, "0"),
    ]);
    await selectDobOption(dobFields.year, [String(dob.year)]);
    return;
  }
  if (dobFields.kind === "inputs") {
    await dobFields.month.fill(String(dob.month));
    await dobFields.day.fill(String(dob.day));
    await dobFields.year.fill(String(dob.year));
    return;
  }
  // One date-of-birth text input — ISO date.
  const iso =
    dob.year + "-" + String(dob.month).padStart(2, "0") + "-" + String(dob.day).padStart(2, "0");
  await dobFields.el.fill(iso);
}

/**
 * After the profile form is submitted the page can be slow to leave
 * the profile step: re-snapshot every intervalMs for up to windowMs
 * instead of failing on the first snapshot that still shows the
 * form. Returns the first non-profile state. Only throws when the
 * form is still showing after the full window (same message as the
 * old single-check failure, with the page inventory).
 * (2026-12-01: muse8 failed here live — the submit went through but
 * the navigation was slow, so the first snapshot still showed the
 * profile form while the waitlist appeared seconds later.)
 * The submit button itself tells the same story: while it reads
 * "Creating account…" the form is mid-submit, not stuck — so a
 * "Creating…" button also keeps the poll waiting (still capped by
 * the same ~30s window).
 * `intervalMs` / `windowMs` are injectable for tests (defaults 2s /
 * 30s in production). The interval was 5s until 2026-12-01: a
 * settled state was noticed up to 5s late for no reason; the 30s
 * window (slow navigation is real) is unchanged.
 */
async function waitForProfileAdvance({ page, onLog, isStopped, intervalMs = 2000, windowMs = 30000, checkCantCreate } = {}) {
  const startedAt = Date.now();
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const snap = await pageSnapshot(page);
    // A refusal popup can land on this screen too (2026-12-01: it
    // appeared on the profile page after Confirm) — check every
    // iteration, before the state decides, so the mail fails fast
    // with CANT_CREATE instead of waiting the window out.
    if (typeof checkCantCreate === "function") await checkCantCreate();
    else await checkCantCreatePopup(page, onLog, snap);
    const state = classifyCreationPage(snap);
    if (state.state !== "profile") return state;
    // Still the profile form: check whether the submit is still in
    // flight before deciding it is stuck.
    const inv = await pageInventory(page);
    if (Date.now() - startedAt >= windowMs) {
      throw new Error(
        "Profile step did not advance after submitting it (url: " + snap.url + "). " +
          "Inputs: " + JSON.stringify(inv.inputs) + ". " +
          "Buttons: " + JSON.stringify(inv.buttons) + ". " +
          "Page text: " + (snap.text || "").slice(0, 300)
      );
    }
    const creating = inv.buttons.some((b) => /creating/i.test(b));
    // Log EVERY re-snapshot (2026-12-01: "print every log line" — the
    // terminal went quiet for the whole ~30s wait). Each line says
    // what was seen and how far through the window the poll is.
    const elapsedS = Math.round((Date.now() - startedAt) / 1000);
    const windowS = Math.round(windowMs / 1000);
    if (onLog) {
      onLog(
        creating
          ? "Account is still being created — waiting… (" + elapsedS + "s/" + windowS + "s)"
          : "Profile form still showing — waiting… (" + elapsedS + "s/" + windowS + "s)"
      );
    }
    await sleepInterruptible(intervalMs, isStopped);
  }
}

/**
 * The page can still be loading right after the code: when the
 * state is "unknown", re-snapshot every intervalMs for up to
 * windowMs instead of failing at once. Returns the first known
 * state — or "unknown" when the window expires, in which case the
 * caller fails with the page inventory (so the screen can be read
 * from the log).
 * (2026-12-01: muse9 showed "unknown" right after the code with no
 * profile form — the page had simply not settled yet.)
 * `intervalMs` / `windowMs` are injectable for tests (defaults 2s /
 * 30s in production). The interval was 5s until 2026-12-01 — see
 * waitForProfileAdvance: same 30s window, noticed up to 5s late.
 */
async function waitForKnownState({ page, onLog, isStopped, intervalMs = 2000, windowMs = 30000, checkCantCreate } = {}) {
  const startedAt = Date.now();
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const snap = await pageSnapshot(page);
    // Same refusal-popup check as the profile poll (see above): a
    // popup behind an "unknown" page must fail the mail at once.
    if (typeof checkCantCreate === "function") await checkCantCreate();
    else await checkCantCreatePopup(page, onLog, snap);
    const state = classifyCreationPage(snap);
    if (state.state !== "unknown") return state;
    if (Date.now() - startedAt >= windowMs) return state;
    // Log EVERY re-snapshot with the elapsed/total wait (2026-12-01:
    // "print every log line" — the terminal went quiet while the page
    // was still loading after the code).
    const elapsedS = Math.round((Date.now() - startedAt) / 1000);
    const windowS = Math.round(windowMs / 1000);
    if (onLog) onLog("After signup: unknown — waiting… (" + elapsedS + "s/" + windowS + "s)");
    await sleepInterruptible(intervalMs, isStopped);
  }
}

/**
 * The navigation away from the disclosure screen can be slow: after
 * clicking Continue the button reads "Continuing…" while the page
 * works, and the chat may arrive seconds later. Re-snapshot every
 * intervalMs for up to windowMs and return the first non-disclosure
 * state instead of failing on the first snapshot that still shows
 * the screen (2026-12-01: the live 20:04 run failed ~1s after the
 * click while the button read "Continuing…"; the chat loaded on its
 * own within ~2 minutes — the FAILED was a false negative, the
 * click had worked). A button reading "Continuing…" means the click
 * registered and the page is working — keep waiting, never treat it
 * as failure, and never re-click. A BLANK page (unknown) after the
 * click is the same story, not a failure: the app lands on
 * ?activation_view=setup showing a spinner first (live 5 Dec 2026
 * — the old code returned "unknown" on the first blank snapshot
 * and the bypass burned the next VPN location). Unknown snapshots
 * keep polling for the full window; only a blank page for the
 * whole window returns unknown — never a fake success.
 * `intervalMs` / `windowMs` are injectable for tests (defaults 2s /
 * 30s in production).
 */
async function waitForDisclosureAdvance({ page, onLog, isStopped, intervalMs = 2000, windowMs = 30000, checkCantCreate } = {}) {
  const startedAt = Date.now();
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const snap = await pageSnapshot(page);
    // Same refusal-popup check as the profile poll (see above).
    if (typeof checkCantCreate === "function") await checkCantCreate();
    else await checkCantCreatePopup(page, onLog, snap);
    const state = classifyCreationPage(snap);
    if (state.state !== "disclosure" && state.state !== "unknown") return state;
    const elapsedMs = Date.now() - startedAt;
    const elapsedS = Math.round(elapsedMs / 1000);
    const windowS = Math.round(windowMs / 1000);
    if (state.state === "unknown") {
      // The page after the disclosure click is still rendering
      // (live 5 Dec 2026: it lands on ?activation_view=setup
      // showing a spinner first) — keep waiting for the full
      // window instead of failing on the first blank snapshot.
      // A blank page for the whole window still fails: the
      // unknown state is returned, never a fake success.
      if (elapsedMs >= windowMs) return state;
      if (onLog) onLog("Page still loading — waiting for it to render… (" + elapsedS + "s/" + windowS + "s)");
      await sleepInterruptible(intervalMs, isStopped);
      continue;
    }
    const inv = await pageInventory(page);
    if (elapsedMs >= windowMs) {
      throw new Error(
        "Disclosure did not advance after continuing (url: " + snap.url + "). " +
          "Inputs: " + JSON.stringify(inv.inputs) + ". " +
          "Buttons: " + JSON.stringify(inv.buttons) + ". " +
          "Page text: " + (snap.text || "").slice(0, 300)
      );
    }
    const continuing = inv.buttons.some((b) => /continuing/i.test(b));
    // Log EVERY re-snapshot (2026-12-01: "print every log line" — the
    // terminal went quiet while the page was still working after
    // the click). Each line says what was seen and how far through
    // the window the poll is.
    if (onLog) {
      onLog(
        continuing
          ? "Disclosure is continuing — waiting… (" + elapsedS + "s/" + windowS + "s)"
          : "Disclosure still showing — waiting… (" + elapsedS + "s/" + windowS + "s)"
      );
    }
    await sleepInterruptible(intervalMs, isStopped);
  }
}

/**
 * The navigation away from the existing-account screen can be slow
 * the same way: after clicking Continue the page may take seconds
 * to land on the chat or the waitlist. Same shape as
 * waitForDisclosureAdvance (2026-12-01: the live 19:47 run took
 * 11s from the Continue click to the waitlist — the old single
 * snapshot after the settle only passed because networkidle burned
 * most of those 11s; on a slower day it would have failed the same
 * way the disclosure did at 20:05).
 */
async function waitForExistingAccountAdvance({ page, onLog, isStopped, intervalMs = 2000, windowMs = 30000, checkCantCreate } = {}) {
  const startedAt = Date.now();
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const snap = await pageSnapshot(page);
    // Same refusal-popup check as the profile poll (see above).
    if (typeof checkCantCreate === "function") await checkCantCreate();
    else await checkCantCreatePopup(page, onLog, snap);
    const state = classifyCreationPage(snap);
    if (state.state !== "existing_account") return state;
    const inv = await pageInventory(page);
    if (Date.now() - startedAt >= windowMs) {
      throw new Error(
        "Account already exists and did not advance after continuing (url: " + snap.url + "). " +
          "Inputs: " + JSON.stringify(inv.inputs) + ". " +
          "Buttons: " + JSON.stringify(inv.buttons) + ". " +
          "Page text: " + (snap.text || "").slice(0, 300)
      );
    }
    const continuing = inv.buttons.some((b) => /continuing/i.test(b));
    const elapsedS = Math.round((Date.now() - startedAt) / 1000);
    const windowS = Math.round(windowMs / 1000);
    if (onLog) {
      onLog(
        continuing
          ? "Account is continuing — waiting… (" + elapsedS + "s/" + windowS + "s)"
          : "Existing-account screen still showing — waiting… (" + elapsedS + "s/" + windowS + "s)"
      );
    }
    await sleepInterruptible(intervalMs, isStopped);
  }
}

/**
 * Dismiss the disclosure screen muse.ai shows after the VPN reload
 * (Hanzla, 1 Dec 2026, from the live run): click its Continue
 * button, then poll for the screen to clear (the navigation can be
 * slow — see waitForDisclosureAdvance) and return the new state.
 * Throws when no Continue button can be clicked or the disclosure
 * is still showing after the full poll window (same error style as
 * the profile step, with the page inventory). The disclosure text
 * itself is never logged. Never re-clicks Continue: the first
 * click's "Continuing…" state is the page working, not a missed
 * click.
 * Clicking is submitFormForInput-style: the Continue button inside
 * the disclosure's own form first, then a page-wide Continue
 * button — never a bare "Log in" / "Sign in" button (those are
 * navigation, never the dismiss action).
 * `intervalMs` / `windowMs` are injectable for tests (defaults 2s /
 * 30s in production).
 */
async function dismissDisclosure({ page, onLog, isStopped, intervalMs = 2000, windowMs = 30000, checkCantCreate } = {}) {
  const log = (msg) => {
    if (onLog) onLog(msg);
  };
  if (isStopped && isStopped()) throw stoppedError();
  log("Disclosure showing — continuing…");
  const reContinue = /\bcontinue\b/i;
  let clicked = null;
  // (a) the Continue button inside the disclosure's own form first.
  try {
    const forms = page.locator("form");
    const formCount = await forms.count();
    for (let i = 0; i < formCount && !clicked; i++) {
      clicked = await clickButtonMatching(forms.nth(i), reContinue);
    }
  } catch { /* fall through to the page-wide match */ }
  // (b) page-wide Continue button (never a bare Log in / Sign in).
  if (!clicked) clicked = await clickButtonMatching(page, reContinue);
  if (!clicked) {
    throw new Error("Disclosure is showing but no Continue button was found.");
  }
  return waitForDisclosureAdvance({ page, onLog, isStopped, intervalMs, windowMs, checkCantCreate });
}

/**
 * Dismiss the "account already exists" screen muse.ai shows on a
 * retry with a mail that already has an account (Hanzla, 1 Dec
 * 2026, from his own manual logins): after the OTP, no profile form
 * — the page says the account already exists / is already linked
 * to a Meta profile, with two buttons: Continue (use the existing
 * account) and Create new account. Click Continue — NEVER "Create
 * new account" — then poll for the screen to clear (the navigation
 * can be slow — see waitForExistingAccountAdvance) and return the
 * new state. Throws when no Continue button can be clicked or the
 * screen is still showing after the full poll window (same error
 * style as the profile step, with the page inventory). No account
 * details are ever logged.
 * Clicking is submitFormForInput-style: the Continue button inside
 * the screen's own form first, then a page-wide Continue button —
 * never a bare "Log in" / "Sign in" button.
 * `intervalMs` / `windowMs` are injectable for tests (defaults 2s /
 * 30s in production).
 */
async function dismissExistingAccount({ page, onLog, isStopped, intervalMs = 2000, windowMs = 30000, checkCantCreate } = {}) {
  const log = (msg) => {
    if (onLog) onLog(msg);
  };
  if (isStopped && isStopped()) throw stoppedError();
  log("Account already exists — continuing…");
  const reContinue = /\bcontinue\b/i;
  let clicked = null;
  // (a) the Continue button inside the screen's own form first.
  try {
    const forms = page.locator("form");
    const formCount = await forms.count();
    for (let i = 0; i < formCount && !clicked; i++) {
      clicked = await clickButtonMatching(forms.nth(i), reContinue);
    }
  } catch { /* fall through to the page-wide match */ }
  // (b) page-wide Continue button (never a bare Log in / Sign in,
  // and never "Create new account" — that button's label does not
  // contain "continue", so the regex cannot match it).
  if (!clicked) clicked = await clickButtonMatching(page, reContinue);
  if (!clicked) {
    throw new Error("Account already exists but no Continue button was found.");
  }
  return waitForExistingAccountAdvance({ page, onLog, isStopped, intervalMs, windowMs, checkCantCreate });
}

/**
 * Fill + submit the profile form muse.ai shows after the signup
 * code. Uses a random 18+ identity (see randomProfile) — the values
 * are returned for tests and are NEVER logged by callers.
 * Throws when the form is not there or a field cannot be filled.
 * `rng` / `nowMs` are injectable for tests.
 */
async function fillProfileForm({ page, onLog, isStopped, rng, nowMs } = {}) {
  const log = (msg) => {
    if (onLog) onLog(msg);
  };
  const form = await findProfileForm(page);
  if (!form) {
    throw new Error("Profile form not found — expected first name, last name and date of birth fields.");
  }
  const profile = randomProfile({ rng, nowMs });
  await form.first.fill(profile.firstName);
  await form.last.fill(profile.lastName);
  await fillDob(page, form.dob, profile.dob);
  if (isStopped && isStopped()) throw stoppedError();
  const submitted = await submitFormForInput(page, form.first, /continue|next|save|submit|create/i);
  if (submitted && submitted !== "Enter") log("Submitted profile (" + submitted + ").");
  else if (submitted === "Enter") log("Submitted profile (Enter).");
  else log("Could not submit the profile form — waiting to see if it advances anyway.");
  return profile;
}

/**
 * Click the first button/link/submit whose text, aria-label or title
 * matches re. `scope` is a Page or a Locator — both expose .locator().
 * Callers pass a form locator to search inside one form only.
 */
async function clickButtonMatching(scope, re) {
  const buttons = scope.locator("button, a[role=button], input[type=submit]");
  const count = await buttons.count();
  for (let i = 0; i < count; i++) {
    const b = buttons.nth(i);
    const text = ((await b.innerText().catch(() => "")) || "").trim();
    const value = (await b.getAttribute("value").catch(() => "")) || "";
    if (re.test(text) || re.test(value)) {
      // Capped at 5s — see clickControlMatching: a stuck click
      // waits Playwright's 30s default otherwise.
      await b.click({ timeout: 5000 }).catch(() => {});
      return text || value || "button";
    }
  }
  return null;
}

/**
 * Submit the form an input belongs to — the safe way to submit.
 * (2026-12-01: the signup submit used to click the FIRST button on
 * the page matching /continue|next|log ?in|…/, which on muse.ai is
 * the header "Log in" button — it only re-opens the same login form
 * instead of submitting the email, so the code entry never appeared
 * and all 4 accounts in the batch failed.)
 * Prefers, in order:
 *   (a) the submit button inside the same <form> as the input
 *       (button[type=submit] / input[type=submit], then a
 *       text-matching button inside that form);
 *   (b) a text-matching button anywhere on the page — the regex must
 *       NOT include bare "log in" / "sign in": those are navigation
 *       buttons, never a submit action;
 *   (c) Enter on the input itself.
 * Returns the label of the button clicked, "Enter" when the Enter
 * fallback was used, or null when nothing could submit.
 */
async function submitFormForInput(page, inputEl, textRe) {
  // (a) the input's own form first.
  try {
    const form = inputEl.locator("xpath=ancestor::form[1]");
    if (await safeLocatorCount(form, page)) {
      const submits = form.locator("button[type=submit], input[type=submit]");
      if (await safeLocatorCount(submits, page)) {
        const first = submits.nth(0);
        const label =
          ((await first.innerText().catch(() => "")) || "").trim() ||
          (await first.getAttribute("value").catch(() => "")) ||
          "submit";
        await first.click({ timeout: 5000 }).catch(() => {});
        return label;
      }
      const inForm = await clickButtonMatching(form, textRe);
      if (inForm) return inForm;
    }
  } catch { /* fall through to the page-wide match */ }
  // (b) page-wide text match (never a bare Log in / Sign in).
  const clicked = await clickButtonMatching(page, textRe);
  if (clicked) return clicked;
  // (c) Enter on the input. (Short timeout: the field may have
  // vanished if the form advanced under us — never stall here.)
  try {
    await inputEl.press("Enter", { timeout: 3000 });
    return "Enter";
  } catch {
    return null;
  }
}

/**
 * Wait for the code-entry input after submitting the email. Polls
 * (findCodeInput) instead of checking once after a fixed sleep — the
 * form can take a moment to advance. If the email form is still
 * showing with no code input after `retryAfterMs`, clicks the form's
 * submit button AGAIN (via `resubmit`, when given — a click that
 * lands after hydration works where the first, pre-hydration click
 * did nothing), then presses Enter in the email field once, and
 * keeps polling. Throws when the code input never appears — the
 * error names the button that was clicked, says whether the email
 * field still holds a value, and says the form never advanced.
 * `submittedLabel` is the button label from submitFormForInput (or
 * "Enter"). The page-text slice already in the error carries any
 * visible validation text near the form — no new text dump is added.
 */
async function waitForCodeInput(page, emailInput, { submittedLabel, resubmit, timeoutMs = 20000, retryAfterMs = 5000, pollMs = 1000, loadTimeoutMs = 60000, onLog, isStopped, checkCantCreate } = {}) {
  const log = (msg) => {
    if (onLog) onLog(msg);
  };
  // The page may still be loading right after the submit (slow
  // connection): a locator probe on a half-loaded page dies with
  // "Target page, context or browser has been closed". Wait for the
  // load event first — it returns at once when the page is already
  // loaded — so the poll below never starts on a navigating page
  // (2026-12-01: the live run failed exactly here, one second
  // after "Submitted email", on Hanzla's slow net).
  await waitForPageLoaded(page, { loadTimeoutMs, settleTimeoutMs: 0, extraMs: 0 });
  const started = Date.now();
  const deadline = started + timeoutMs;
  let retried = false;
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const codeInput = await findCodeInput(page);
    if (codeInput) return codeInput;
    // A "can't create an account right now" popup instead of the
    // code entry: OK is clicked and the mail is failed, not waited
    // out for the whole timeout (the check throws CANT_CREATE).
    if (typeof checkCantCreate === "function") await checkCantCreate();
    if (!retried && Date.now() - started >= retryAfterMs) {
      retried = true;
      const stillEmail = await findEmailInput(page);
      if (stillEmail) {
        const secs = Math.round((Date.now() - started) / 1000);
        // The first click may have landed before the form hydrated:
        // click the form's submit again, then Enter, then keep polling.
        let again = null;
        if (typeof resubmit === "function") {
          try {
            again = await resubmit();
          } catch { /* ignore — the Enter retry below still runs */ }
        }
        // The re-click may already have advanced the form — return
        // the code input at once instead of pressing Enter on a field
        // that is no longer there (a press on a detached field would
        // stall the loop on its action timeout).
        const advanced = await findCodeInput(page);
        if (advanced) return advanced;
        if (again) {
          log("Code entry has not appeared after " + secs + "s — clicking submit again (" + again + ") and pressing Enter once …");
        } else {
          log("Code entry has not appeared after " + secs + "s — pressing Enter in the email field once and waiting on …");
        }
        await emailInput.press("Enter", { timeout: 3000 }).catch(() => {});
      }
    }
    if (Date.now() >= deadline) break;
    const ok = await sleepInterruptible(Math.min(pollMs, deadline - Date.now()), isStopped);
    if (!ok) throw stoppedError();
  }
  const snap = await pageSnapshot(page);
  const inv = await pageInventory(page);
  const via = submittedLabel ? " via \"" + submittedLabel + "\"" : "";
  let valueStatus = "unknown";
  try {
    const v = await emailInput.inputValue().catch(() => null);
    valueStatus = v ? "yes" : "no";
  } catch { /* stays "unknown" */ }
  throw new Error(
    "Code entry not found after submitting the email" + via + " — the form never advanced to the code step (url: " + snap.url + "). " +
      "Email field still has a value: " + valueStatus + ". " +
      "Inputs: " + JSON.stringify(inv.inputs) + ". " +
      "Buttons: " + JSON.stringify(inv.buttons) + ". " +
      "Page text: " + (snap.text || "").slice(0, 300)
  );
}

/**
 * Headed mode only: after a failure, leave the browser window open
 * so the failure can be inspected, until the window is closed by
 * hand or the timeout hits. Resolves with WHY the wait ended —
 * "stopped" (the Stop button), "closed" (the window was closed by
 * hand), or "timeout" (the window stayed open). A Stop ends the
 * wait early so the run never hangs on an open window; the caller
 * turns a "stopped" end into a stopped run (see createAccount's
 * finally). The browser is still closed by the caller afterwards
 * (a no-op when the window is already closed).
 */
async function waitForBrowserClosed(browser, { timeoutMs = HEADED_LEAVE_OPEN_TIMEOUT_MS, onLog, isStopped } = {}) {
  if (!browser) return "closed";
  try {
    if (typeof browser.isConnected === "function" && !browser.isConnected()) return "closed";
  } catch { /* fall through to the wait */ }
  if (onLog) onLog("Browser left open — look at the page, then close the window; the next account starts as soon as you close it.");
  return new Promise((resolve) => {
    let done = false;
    const onDisconnected = () => finish("closed");
    const finish = (reason) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      if (browser && typeof browser.off === "function") browser.off("disconnected", onDisconnected);
      resolve(reason);
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    const poll = setInterval(() => {
      // The Stop flag is polled here every 500ms, alongside the
      // window-close check (2026-12-01: the run sat in the headed
      // hold after a failure and the Stop button appeared to do
      // nothing — the hold must end on Stop at once, with no
      // waiting for the window or the timeout).
      if (isStopped && isStopped()) {
        finish("stopped");
        return;
      }
      try {
        if (typeof browser.isConnected === "function" && !browser.isConnected()) finish("closed");
      } catch { /* keep waiting until the timeout */ }
    }, 500);
    if (typeof browser.on === "function") browser.on("disconnected", onDisconnected);
  });
}

/**
 * Get past the waitlist with the VPN. Tries cities one by one:
 * connect → reload → check. On a verification screen, first trims the
 * URL to "/access" and reloads; only if that still fails does it move
 * to the next city. Returns the working location object, or throws
 * when every city has been tried. `preferred` (the batch's working
 * location from earlier accounts) is tried first. `failedLocations`
 * is the RUN's set of city ids that already failed — shared across
 * accounts, so a city that failed once is never re-tried in this run.
 * (When the engine is used standalone, a fresh set is used per call.)
 * @param {number} [pollIntervalMs=2000] How often to re-snapshot
 *   while waiting for the disclosure to clear (injected by tests so
 *   the stuck case does not take the whole 30s window).
 * @param {number} [pollWindowMs=30000] How long to wait for the
 *   disclosure to clear before giving up.
 */
/**
 * One reload + waitlist check on the current tunnel: reload, read
 * the page, dismiss a disclosure if one shows, and run Hanzla's
 * trim trick (drop the verification part, keep up to "access") when
 * the page asks for verification. Returns { state, snap } — the
 * caller decides alive / banned / identity / still-waitlisted.
 */
async function reloadAndCheckWaitlist({ page, onLog, isStopped, pollIntervalMs = 2000, pollWindowMs = 30000 }) {
  await page.reload({ waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await sleep(4000);
  let snap = await pageSnapshot(page);
  let state = classifyCreationPage(snap);
  onLog("After reload: " + state.state + " — " + state.reason);
  if (state.state === "disclosure") {
    state = await dismissDisclosure({ page, onLog, isStopped, intervalMs: pollIntervalMs, windowMs: pollWindowMs });
    onLog("After disclosure: " + state.state + " — " + state.reason);
  }
  if (state.state === "needs_verification") {
    // Hanzla's trim trick: drop the verification part, keep up to
    // "access", reload on the same location before giving up on it.
    const trimmed = trimToAccess(snap.url);
    if (trimmed !== snap.url) {
      onLog("Trimming URL to " + trimmed + " and reloading …");
      await page.goto(trimmed, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      await sleep(4000);
      snap = await pageSnapshot(page);
      state = classifyCreationPage(snap);
      onLog("After trim: " + state.state + " — " + state.reason);
      if (state.state === "disclosure") {
        state = await dismissDisclosure({ page, onLog, isStopped, intervalMs: pollIntervalMs, windowMs: pollWindowMs });
        onLog("After disclosure: " + state.state + " — " + state.reason);
      }
    }
  }
  return { state, snap };
}

async function bypassWaitlist({ page, vpn, locations, preferred, failedLocations, onLog, isStopped, pollIntervalMs = 2000, pollWindowMs = 30000 }) {
  const failed = failedLocations instanceof Set ? failedLocations : new Set();
  const tried = [];
  // Preferred location first (staying on the working one is the goal);
  // then the rest in list order.
  const ordered = [];
  if (preferred) ordered.push(preferred);
  for (const loc of locations || []) {
    if (!ordered.some((o) => o.id === loc.id)) ordered.push(loc);
  }
  let fromIndex = 0;
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const picked = nextLocation(ordered, fromIndex, failed);
    if (!picked) break;
    const loc = picked.location;
    fromIndex = picked.index + 1;
    tried.push(loc.id);
    onLog("VPN: trying " + loc.label + " (" + loc.id + ") …");
    try {
      await vpn.connect(loc);
    } catch (err) {
      onLog("VPN " + loc.id + " failed: " + err.message);
      failed.add(loc.id);
      continue;
    }
    onLog("VPN connected (" + loc.id + ") — reloading …");
    const { state } = await reloadAndCheckWaitlist({ page, onLog, isStopped, pollIntervalMs, pollWindowMs });
    if (state.state === "alive") return loc;
    if (state.state === "banned") {
      throw new Error("This account looks banned: " + state.reason);
    }
    if (state.state === "identity_verification") {
      throw new Error("Identity verification needed — Hanzla must do this himself, never via codes in chat.");
    }
    // Waitlist / verification / unknown on this location: try the next.
    failed.add(loc.id);
    onLog("Location " + loc.id + " did not get past the waitlist — trying the next one.");
  }
  throw new Error(
    "No location got past the waitlist (tried: " + (tried.join(", ") || "none") + ")."
  );
}

/**
 * Open Settings after an account is created — and nothing else.
 * (Hanzla, 2 Dec 2026: the mail is changed to the target muse-mail
 * in Settings, by hand for now — he will dictate the steps later.
 * The engine only OPENS Settings.)
 * Hanzla, 3 Dec 2026: the Settings control lives inside the
 * 3-lines menu — once the chat is open, just trigger the menu's own
 * shortcut, Ctrl+,. (Clicking a "Settings" control failed: the
 * activation view has no visible Settings control, and the click
 * reported "opened" on the unchanged chat URL.) So the shortcut
 * goes first, with evidence: a new tab, a URL change, or the page
 * text changing to the Settings panel. When the shortcut opens
 * nothing, fall back to clicking the Settings control. Never looks
 * for an email field, never fills or submits anything, never fetches
 * an OTP. Returns { opened: true/false, reason } — a failure never
 * throws (the account itself is already created; the row says
 * "created_needs_email_change" with the reason instead of failing
 * the account).
 * `newPageTimeoutMs` is injectable for tests (default 5000);
 * `shortcutTimeoutMs` caps the wait after the shortcut (default
 * 2000).
 */
async function openSettings({ page, context, onLog, isStopped, newPageTimeoutMs = 5000, shortcutTimeoutMs = 2000 } = {}) {
  const log = (msg) => {
    if (onLog) onLog(msg);
  };
  try {
    if (isStopped && isStopped()) throw stoppedError();
    const hasPages = context && typeof context.pages === "function";
    const before = hasPages ? context.pages() : [];
    const beforeSnap = await pageSnapshot(page).catch(() => ({ url: "", text: "" }));
    if (page.keyboard && typeof page.keyboard.press === "function") {
      await page.keyboard.press("Control+,").catch(() => {});
      const byShortcut = await waitForSettingsAfterShortcut({
        page,
        context,
        before,
        beforeSnap,
        onLog: log,
        isStopped,
        timeoutMs: shortcutTimeoutMs,
      });
      if (byShortcut) return byShortcut;
      log("Ctrl+, did not open Settings — falling back to the Settings control.");
    }
    const clicked = await clickControlMatching(page, /settings/i);
    if (!clicked) return { opened: false, reason: "Could not open Settings from the chat page." };
    // Settings opens Meta Accounts Center — usually a new tab.
    // Give it a moment to appear, then switch to the newest page.
    let settingsPage = null;
    if (hasPages) {
      const deadline = Date.now() + newPageTimeoutMs;
      for (;;) {
        if (isStopped && isStopped()) throw stoppedError();
        const fresh = context.pages().filter((p) => !before.includes(p));
        if (fresh.length) {
          settingsPage = fresh[fresh.length - 1];
          break;
        }
        if (Date.now() >= deadline) break;
        await sleep(Math.min(500, deadline - Date.now()));
      }
    }
    const target = settingsPage || page;
    await waitForPageLoaded(target, { loadTimeoutMs: 30000, settleTimeoutMs: 5000, extraMs: 500 });
    let url = "";
    try {
      url = target.url();
    } catch { /* a closed page has no URL — keep "" */ }
    log("Settings opened" + (url ? ": " + url : "."));
    return { opened: true, reason: "Settings opened — email change steps pending." };
  } catch (err) {
    if (isStoppedError(err)) throw err;
    return { opened: false, reason: "Could not open Settings: " + err.message };
  }
}

const AC_CONTACT_POINTS_URL = "https://accountscenter.meta.com/account_overview/contact_points";
const AC_HOME_URL = "https://accountscenter.meta.com/account_overview";

/**
 * Open a fresh Accounts Center tab at the given URL and wait until
 * it is usable — the ready text is showing. Shared by the direct
 * (contact_points) and Home entries (PR #22). Returns
 * { opened: true, acPage } or { opened: false, reason }.
 */
async function openAccountsCenterTab({ context, page, url, readyRe, readyName, onLog, isStopped, stepTimeoutMs = 30000, pollMs = 250 } = {}) {
  const log = (msg) => { if (onLog) onLog(msg); };
  try {
    if (isStopped && isStopped()) throw stoppedError();
    if (!context || typeof context.newPage !== "function") {
      return { opened: false, reason: "Browser context cannot open a new tab." };
    }
    const acPage = await context.newPage();
    // The new tab must actually be a NEW tab. When newPage hands
    // back the caller's own page (a stubbed context does), a goto
    // here would navigate the muse.ai page itself away — and the
    // tab-find below would then mistake it for the Accounts
    // Center tab. Refuse before touching it.
    if (page && acPage === page) {
      return { opened: false, reason: "Browser context did not open a new tab." };
    }
    try {
      await acPage.goto(url, { timeout: 60000 });
    } catch (err) {
      // A goto TIMEOUT on a slow net is not a dead page: the
      // navigation keeps going in the tab (live 6 Dec 2026 —
      // contact_points loaded a little after the 30s timeout
      // fired, and the script had already fallen back to Home).
      // Only a non-timeout goto failure is final here — on a
      // timeout, fall through to the URL + ready-text checks
      // below and let THEM decide.
      const msg = err && err.message ? err.message : "";
      if (!/timeout/i.test(msg)) {
        return { opened: false, reason: "Could not open " + url + ": " + msg };
      }
      log("Accounts Center is still loading (" + url + ") — waiting for it …");
    }
    await waitForPageLoaded(acPage, { loadTimeoutMs: 30000, settleTimeoutMs: 5000, extraMs: 500 });
    const snap = await pageSnapshot(acPage).catch(() => ({ url: "", text: "" }));
    if (/auth\.meta\.com/i.test(snap.url || "")) {
      return { opened: false, reason: "Accounts Center opened the login page (not logged in)." };
    }
    if (!/accountscenter\.meta\.com/i.test(snap.url || "")) {
      return { opened: false, reason: "Accounts Center did not open (url: " + (snap.url || "?") + ")." };
    }
    const ready = await waitForText(acPage, readyRe, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
    if (!ready) return { opened: false, reason: readyName + " did not show on " + url + "." };
    log("Accounts Center opened — " + readyName + " (" + url + ").");
    return { opened: true, acPage };
  } catch (err) {
    if (isStoppedError(err)) throw err;
    return { opened: false, reason: "Could not open Accounts Center: " + err.message };
  }
}

/**
 * Direct entry (PR #22, Hanzla 5 Dec 2026): open
 * account_overview/contact_points in a new tab — the Default
 * contact info view, with "Add or edit contact info" right
 * there. Both the change and the removal start from that link,
 * so the Ctrl+, Settings step, the Meta Account click, and the
 * profile card + mail row clicks are all skipped.
 */
async function openAccountsCenterDirect({ context, page, onLog, isStopped, stepTimeoutMs = 30000, pollMs = 250 } = {}) {
  return openAccountsCenterTab({ context, page, url: AC_CONTACT_POINTS_URL, readyRe: /add or edit contact info/i, readyName: "Default contact info", onLog, isStopped, stepTimeoutMs, pollMs });
}

/** Home entry — the first fallback (PR #22): a fresh tab at
 * account_overview, usable once the Home heading shows. The
 * card + mail-row clicks still run from there. */
async function openAccountsCenterHome({ context, page, onLog, isStopped, stepTimeoutMs = 30000, pollMs = 250 } = {}) {
  return openAccountsCenterTab({ context, page, url: AC_HOME_URL, readyRe: /^home$/im, readyName: "Home", onLog, isStopped, stepTimeoutMs, pollMs });
}

/**
 * What the Accounts Center tab is already showing, from one
 * snapshot — the entry-state probe (PR #24, 6 Dec 2026). Live
 * 6 Dec 00:10 (muse15zezj): the direct contact_points goto
 * timed out, the script fell back to Home, and the R1 card
 * click failed while the "Default contact info" popup was
 * ALREADY open — the script was one click ("Add or edit
 * contact info") away from continuing and gave up instead.
 * Probe BEFORE the card click:
 *   "default-contact-info" — the popup is open (its heading
 *     plus the "Add or edit contact info" link): skip the card
 *     AND the mail row.
 *   "your-account" — the "Your account" popup is open: skip
 *     the card, click the mail row.
 *   "home" — neither popup is open: the normal R1 card path.
 * The Default check needs BOTH the heading and the link: the
 * "Your account" view also carries the note "This is your
 * default contact info", so a plain substring would match
 * before the popup is open (same line-anchor discipline as
 * the clickExpecting expects).
 */
async function probeAcEntryState(acPage) {
  const snap = await pageSnapshot(acPage).catch(() => null);
  const text = (snap && snap.text) || "";
  if (/^default contact info$/im.test(text) && /add or edit contact info/i.test(text)) {
    return "default-contact-info";
  }
  if (/^your account$/im.test(text)) return "your-account";
  return "home";
}

/**
 * The Accounts Center Home page: an Accounts Center URL that is
 * NOT contact_points, with the "Home" heading and the domain-mail
 * card showing. The heading alone is not enough — every Accounts
 * Center view carries a "Home" nav item — so the card (the domain
 * mail, which only lands once it is verified) must be showing
 * too. The error page ("This Page isn't available") has no Home
 * heading and no card, so it never counts as Home.
 */
function isAcHomePage(text, url, domainMailRe) {
  if (!/accountscenter\.meta\.com/i.test(url || "")) return false;
  if (/contact_points/i.test(url || "")) return false;
  if (!/^home$/im.test(text || "")) return false;
  if (domainMailRe && !domainMailRe.test(text || "")) return false;
  return true;
}

/**
 * The Default contact info view: the contact_points URL with its
 * heading and the edit link (the same pair probeAcEntryState
 * uses). The Delete-confirmation view sits on the same URL but
 * has neither — it is not this view.
 */
function isAcDefaultContactPage(text, url) {
  if (!/accountscenter\.meta\.com/i.test(url || "")) return false;
  if (!/contact_points/i.test(url || "")) return false;
  return /^default contact info$/im.test(text || "") && /add or edit contact info/i.test(text || "");
}

/**
 * Verify a deletion in Contact info when the toast was NOT seen
 * (live 6 Dec 2026, muse17wzkh: the toast showed and the page
 * stayed on Home — but on other runs the toast may never show,
 * and the Home page alone proves nothing). From Home (or the
 * Default contact info view) opens Contact info and checks the
 * listed mails. Returns { ok: true } only when the old mail is
 * GONE (only the domain mail remains); { ok: false, reason }
 * when the old mail is still listed or Contact info cannot be
 * opened. Read-only: it opens popups, it deletes nothing.
 */
async function probeRemovalInContactInfo(acPage, { oldMailRe, newMailRe, domainMail, onLog, isStopped, stepTimeoutMs = 30000, pollMs = 250 } = {}) {
  const log = (msg) => { if (onLog) onLog(msg); };
  try {
    if (isStopped && isStopped()) throw stoppedError();
    // Start state: Home or Default contact info. Anything else
    // (error page, login page) cannot be verified from here.
    const snap = await pageSnapshot(acPage).catch(() => null);
    const text = (snap && snap.text) || "";
    const url = (snap && snap.url) || "";
    const entryState = await probeAcEntryState(acPage);
    if (entryState === "default-contact-info") {
      log("Removal check: Default contact info is already open.");
    } else {
      // Same walk as the removal entry (R1+R2): "Your account"
      // already open skips the card; otherwise the Home card
      // must be showing to click it.
      if (entryState === "your-account") {
        log("Removal check: Your account is already open — card skipped.");
      } else if (isAcHomePage(text, url, newMailRe)) {
        const card = await clickControlMatchingSoon(acPage, newMailRe, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
        if (!card) return { ok: false, reason: "Could not open Your account from the profile card while verifying the removal." };
        const opened = await waitForText(acPage, /^your account$/im, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
        if (!opened) return { ok: false, reason: "Could not open Your account from the profile card while verifying the removal." };
      } else {
        return { ok: false, reason: "Accounts Center is no longer on Home or Default contact info — cannot verify the removal." };
      }
      const row = await clickExpecting(acPage, newMailRe, /^default contact info$/im, { stepTimeoutMs, pollMs, isStopped });
      if (!row) return { ok: false, reason: "Could not open Default contact info while verifying the removal." };
    }
    const edit = await clickExpecting(acPage, /add or edit contact info/i, /^contact info$/im, { stepTimeoutMs, pollMs, isStopped });
    if (!edit) return { ok: false, reason: "Could not open Contact info while verifying the removal." };
    const contactOk = await waitForText(acPage, /^contact info$/im, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
    if (!contactOk) return { ok: false, reason: "Contact info did not open while verifying the removal." };
    // The listed mails are the ground truth: the old mail must
    // be gone. Same guard as R5 — never count the domain-mail
    // row as the old mail.
    const candidates = await findAllControlsMatching(acPage, oldMailRe);
    const oldRow = candidates.find((c) => (c.text || "").trim().toLowerCase() !== domainMail.toLowerCase());
    if (oldRow) return { ok: false, reason: "Old mail is still listed in Contact info after the deletion." };
    log("Removal check: Contact info lists only the domain mail — old mail is gone.");
    return { ok: true };
  } catch (err) {
    if (isStoppedError(err)) throw err;
    return { ok: false, reason: "Removal check failed: " + err.message };
  }
}

/**
 * After the Ctrl+, shortcut, Settings counts as open when a new tab
 * appears, the URL changes, or the page text changes to show the
 * Settings panel. Returns the opened result, or null when nothing
 * changed in time (the caller falls back to the click).
 */
async function waitForSettingsAfterShortcut({ page, context, before, beforeSnap, onLog, isStopped, timeoutMs }) {
  const hasPages = context && typeof context.pages === "function";
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    if (hasPages) {
      const fresh = context.pages().filter((p) => !before.includes(p));
      if (fresh.length) {
        const target = fresh[fresh.length - 1];
        await waitForPageLoaded(target, { loadTimeoutMs: 30000, settleTimeoutMs: 5000, extraMs: 500 });
        let url = "";
        try {
          url = target.url();
        } catch { /* a closed page has no URL — keep "" */ }
        onLog("Settings opened" + (url ? ": " + url : "."));
        return { opened: true, reason: "Settings opened — email change steps pending." };
      }
    }
    const snap = await pageSnapshot(page).catch(() => null);
    if (snap && (snap.url !== beforeSnap.url || settingsPanelShown(snap.text, beforeSnap.text))) {
      onLog("Settings opened" + (snap.url ? ": " + snap.url : "."));
      return { opened: true, reason: "Settings opened — email change steps pending." };
    }
    if (Date.now() >= deadline) return null;
    const ok = await sleepInterruptible(Math.min(250, deadline - Date.now()), isStopped);
    if (!ok) throw stoppedError();
  }
}

// The Settings panel replaced the chat text: the text changed and
// now shows the Settings panel (its heading plus a panel section).
function settingsPanelShown(text, beforeText) {
  if (!text || text === beforeText) return false;
  return /settings/i.test(text) && /(general|usage|redeem invite code)/i.test(text);
}

/** All buttons/links/tabs/rows whose text, aria-label or title matches re, in DOM order.
 * (3 Dec 2026: the Settings rows are divs with role=button, not
 * <button>s — the old button-only selector never saw them.) */
async function findAllControlsMatching(page, re) {
  const els = page.locator("button, a, [role=button], [role=tab], [role=menuitem], [role=link]");
  const count = await safeLocatorCount(els, page);
  const out = [];
  for (let i = 0; i < count; i++) {
    const el = els.nth(i);
    const text = ((await el.innerText().catch(() => "")) || "").trim();
    const label = (await el.getAttribute("aria-label").catch(() => "")) || "";
    const title = (await el.getAttribute("title").catch(() => "")) || "";
    if (re.test(text) || re.test(label) || re.test(title)) out.push({ el, text, label, title });
  }
  return out;
}

/** Poll the page text until re matches, or the timeout passes. */
async function waitForText(page, re, { timeoutMs = 5000, pollMs = 250, isStopped } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const snap = await pageSnapshot(page).catch(() => null);
    if (snap && re.test(snap.text || "")) return true;
    if (Date.now() >= deadline) return false;
    const ok = await sleepInterruptible(Math.min(pollMs, deadline - Date.now()), isStopped);
    if (!ok) throw stoppedError();
  }
}

/** Poll the page text until re NO LONGER matches, or the timeout
 * passes. Empty/failed snapshots do not count as gone — a page
 * mid-reload has no text at all, so only a non-empty snapshot
 * without the text proves the view closed. */
async function waitForTextGone(page, re, { timeoutMs = 5000, pollMs = 250, isStopped } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const snap = await pageSnapshot(page).catch(() => null);
    const text = snap ? (snap.text || "") : "";
    if (text && !re.test(text)) return true;
    if (Date.now() >= deadline) return false;
    const ok = await sleepInterruptible(Math.min(pollMs, deadline - Date.now()), isStopped);
    if (!ok) throw stoppedError();
  }
}

/**
 * Click the first control matching re whose click brings up the
 * expected text; when several controls match (the previous view
 * stays mounted behind a popup), each is tried in turn. Returns
 * the clicked label, or null when none of them produced the text.
 */
async function clickExpecting(page, re, expectRe, { stepTimeoutMs = 5000, pollMs = 250, isStopped } = {}) {
  const matches = await findAllControlsMatching(page, re);
  const deadline = Date.now() + stepTimeoutMs;
  for (const m of matches.slice(0, 3)) {
    if (isStopped && isStopped()) throw stoppedError();
    // A match hidden behind a popup must never be attempted: the
    // live "Your account" popup (5 Dec 19:30) kept the Home card
    // mounted behind the modal, and trying it first burned 5s on
    // the click timeout + the full 30s expect-wait — a 40-50s
    // stall before the real row was tried.
    const visible = await m.el.isVisible().catch(() => false);
    if (!visible) continue;
    // A click that throws/times out moves to the next match
    // immediately — never burn the expect-wait after a failed
    // click.
    const clicked = await m.el.click({ timeout: 5000 }).catch(() => false);
    if (clicked === false) continue;
    // Bound the per-attempt expect-wait: a wrong match costs
    // seconds, not the whole step budget. The overall deadline
    // still caps the total wait.
    const perAttemptMs = Math.min(5000, Math.max(0, deadline - Date.now()));
    const ok = await waitForText(page, expectRe, { timeoutMs: perAttemptMs, pollMs, isStopped });
    if (ok) return m.text || m.label || m.title || "control";
    if (Date.now() >= deadline) break;
  }
  return null;
}

/** Poll until a code input appears on the page, or the timeout passes. */
async function waitForCodeInputShown(page, { stepTimeoutMs = 15000, pollMs = 250, isStopped } = {}) {
  const deadline = Date.now() + stepTimeoutMs;
  for (;;) {
    if (isStopped && isStopped()) throw stoppedError();
    const input = await findCodeInput(page).catch(() => null);
    if (input) return input;
    if (Date.now() >= deadline) return null;
    const ok = await sleepInterruptible(Math.min(pollMs, deadline - Date.now()), isStopped);
    if (!ok) throw stoppedError();
  }
}

/**
 * Change the account's mail to the target muse-mail, in Meta
 * Accounts Center — Hanzla's dictated steps (3 Dec 2026):
 *   Settings (already open on the muse.ai page) -> "Meta Account"
 *   -> new tab (Accounts Center) -> profile/mail card -> the email
 *   row in "Your account" -> "Add or edit contact info" ->
 *   "Add new contact info" -> "Add email" -> enter the muse mail
 *   -> Next -> paste the code -> Done.
 * The confirmation code is sent to the NEW mail, which forwards
 * to the OTP inbox (your-otp-inbox@gmail.com) — so the provider is
 * asked with inbox "otp", address = the new mail.
 * Returns { changed: true } or { changed: false, reason }.
 * Best-effort: any failure leaves the account on the creation
 * Gmail (the caller records created_needs_email_change and the
 * change is done by hand).
 */
async function changeEmail({ page, context, gmail, domainMail, otpProvider, onLog, isStopped, newTabTimeoutMs = 10000, stepTimeoutMs = 30000, metaTimeoutMs = 60000, pollMs = 250 } = {}) {
  const log = (msg) => { if (onLog) onLog(msg); };
  const fail = (reason) => ({ changed: false, reason });
  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    if (isStopped && isStopped()) throw stoppedError();
    if (!gmail) return fail("No current mail given.");
    if (!domainMail) return fail("No target muse-mail given.");
    if (typeof otpProvider !== "function") return fail("No OTP provider given.");

    // The card and the email row both show the current mail; the
    // mail's dots must not match any character.
    const mailRe = new RegExp(esc(gmail), "i");

    // Entry (PR #22, Hanzla 5 Dec 2026): after the muse.ai chat
    // window opens, Accounts Center opens DIRECTLY at
    // contact_points in a new tab — the Default contact info view,
    // with "Add or edit contact info" right there. No Ctrl+,
    // Settings step, no Meta Account click, no profile card or
    // mail row clicks. Fallbacks, in order: a fresh Home tab
    // (the card + mail row still run), then the Settings route
    // (Ctrl+, + Meta Account click).
    let acPage = null;
    let entry = "direct";
    const direct = await openAccountsCenterDirect({ context, page, onLog: log, isStopped, stepTimeoutMs, pollMs });
    if (direct.opened) {
      acPage = direct.acPage;
      log("Accounts Center opened directly (contact_points) — Settings, card and mail row skipped.");
    } else {
      log("Direct contact_points did not open (" + direct.reason + ") — trying Home.");
      const home = await openAccountsCenterHome({ context, page, onLog: log, isStopped, stepTimeoutMs, pollMs });
      if (home.opened) {
        acPage = home.acPage;
        entry = "home";
        log("Accounts Center Home opened — card and mail row still needed.");
      } else {
        log("Home did not open (" + home.reason + ") — falling back to Settings.");
        // Settings route (the old steps 1–2): the Meta Account row
        // may already be visible when Settings is pre-opened, so
        // probe briefly first; when it is not, open Settings, then
        // wait for the row. The probe is short on purpose — the
        // panel is closed in the normal flow, and the full
        // metaTimeoutMs wait belongs after Settings is open.
        // NOTE: `before` is captured here, not at the top — the
        // failed direct/Home tabs are in it, so the tab diff below
        // does not mistake one of them for the fresh Settings tab.
        const hasPages = context && typeof context.pages === "function";
        const before = hasPages ? context.pages() : [];
        const probeMs = Math.min(metaTimeoutMs, 500);
        let meta = await clickControlMatchingSoon(page, /meta account|password, security, personal details/i, { timeoutMs: probeMs, pollMs, isStopped });
        if (!meta) {
          log("Meta Account row not showing — opening Settings …");
          const opened = await openSettings({ page, context, onLog: log, isStopped });
          if (!opened.opened) return fail("Could not open Settings: " + opened.reason);
          log("Settings opened — " + opened.reason);
          meta = await clickControlMatchingSoon(page, /meta account|password, security, personal details/i, { timeoutMs: metaTimeoutMs, pollMs, isStopped });
        }
        if (!meta) return fail("Could not find Meta Account in Settings.");
        log("Meta Account clicked — waiting for Accounts Center …");
        // The Accounts Center tab (usually a new tab; the same
        // page when it navigates there instead).
        acPage = page;
        if (hasPages) {
          const deadline = Date.now() + newTabTimeoutMs;
          for (;;) {
            if (isStopped && isStopped()) throw stoppedError();
            const fresh = context.pages().filter((p) => !before.includes(p));
            if (fresh.length) { acPage = fresh[fresh.length - 1]; break; }
            if (Date.now() >= deadline) break;
            await sleep(Math.min(500, deadline - Date.now()));
          }
          // No new tab opened — Meta may have focused an Accounts
          // Center tab that is already open (the removal retry's probe
          // leaves one: PR #18, 5 Dec 2026). Use it instead of
          // failing: the tab is the same Accounts Center either way.
          if (acPage === page) {
            const existing = before.find((p) => {
              try { return /accountscenter\.meta\.com/i.test(p.url() || ""); } catch { return false; }
            });
            if (existing) acPage = existing;
          }
        }
        await waitForPageLoaded(acPage, { loadTimeoutMs: 30000, settleTimeoutMs: 5000, extraMs: 500 });
        const acSnap = await pageSnapshot(acPage).catch(() => ({ url: "", text: "" }));
        if (!/accountscenter|meta account/i.test((acSnap.url || "") + " " + (acSnap.text || ""))) {
          return fail("Accounts Center did not open after Meta Account (url: " + (acSnap.url || "?") + ").");
        }
        entry = "settings";
      }
    }

    // Steps 3–4 — the profile card, then the email row in
    // "Your account". Each click is verified by the heading the
    // next view shows (line-anchored: the "Your account" view
    // also carries the note "This is your default contact info",
    // so a plain substring would match before the click).
    // Skipped on the direct entry: the tab is already on Default
    // contact info. Entry-state probe (PR #24) first: a popup
    // may already be open (live 6 Dec 2026 — Default contact
    // info was up while the R1 card click failed), so skip
    // whatever is already open instead of failing on the card.
    if (entry !== "direct") {
      const entryState = await probeAcEntryState(acPage);
      if (entryState === "default-contact-info") {
        log("Default contact info is already open — card and mail row skipped.");
      } else {
        if (entryState !== "your-account") {
          const card = await clickExpecting(acPage, mailRe, /^your account$/im, { stepTimeoutMs, pollMs, isStopped });
          if (!card) return fail("Could not open Your account from the profile card.");
          log("Profile card clicked — Your account is open.");
        } else {
          log("Your account is already open — card skipped.");
        }
        const row = await clickExpecting(acPage, mailRe, /^default contact info$/im, { stepTimeoutMs, pollMs, isStopped });
        if (!row) return fail("Could not open Default contact info from the email row.");
        log("Email row clicked — Default contact info is open.");
      }
    }

    // Step 5 — "Add or edit contact info".
    const edit = await clickExpecting(acPage, /add or edit contact info/i, /add new contact info/i, { stepTimeoutMs, pollMs, isStopped });
    if (!edit) return fail("Could not open Contact info (Add or edit contact info).");
    log("Add or edit contact info clicked.");

    // Step 6 — "Add new contact info" (a menu opens).
    const addNew = await clickExpecting(acPage, /add new contact info/i, /add email/i, { stepTimeoutMs, pollMs, isStopped });
    if (!addNew) return fail("Could not open the Add menu (Add new contact info).");
    log("Add new contact info clicked.");

    // Step 7 — "Add email", then enter the muse mail. The popup's
    // input mounts a moment after its heading on a slow net, and
    // Meta's live input (5 Dec 2026) has no email attributes at
    // all — so wait up to 10s for the finder (dialog/single-input
    // fallbacks) instead of failing on the first probe.
    const addEmail = await clickExpecting(acPage, /add email/i, /enter email/i, { stepTimeoutMs, pollMs, isStopped });
    if (!addEmail) return fail("Could not open Add email.");
    const emailInput = await findEmailInput(acPage, { timeoutMs: 10000, pollMs, isStopped });
    if (!emailInput) return fail("Could not find the email field in Add email.");
    await emailInput.fill(domainMail);
    log("Target mail entered — " + domainMail);

    // Step 8 — Next, then the code, then Next again (Done or reload).
    const nextAt = new Date();
    const next = await clickControlMatching(acPage, /^\s*next\s*$/i);
    if (!next) return fail("Could not find Next in Add email.");
    log("Next clicked — waiting for the confirmation code …");
    const codeInput = await waitForCodeInputShown(acPage, { stepTimeoutMs: 15000, pollMs, isStopped });
    if (!codeInput) return fail("No code field appeared after Next.");
    const found = await otpProvider({ inbox: "otp", address: domainMail, after: nextAt, purpose: "email-change" });
    log("Code found — entering it …");
    if (codeInput.kind === "single") {
      await codeInput.el.fill(found.code);
    } else {
      const digits = String(found.code).split("");
      const n = await safeLocatorCount(codeInput.els, acPage);
      for (let i = 0; i < Math.min(n, digits.length); i++) {
        await codeInput.els.nth(i).fill(digits[i]);
      }
    }
    // After the code is entered, Meta's LIVE popup (5 Dec 2026,
    // muse11fkxo) has a blue "Next" button — not "Done". The old
    // one-shot Done click sat with the code filled in and failed.
    // Click Next (polling: the button may mount a moment after
    // the fill), then EITHER a "Done" button appears (click it)
    // OR the page reloads to Home/Contact info with the new mail
    // already showing.
    const codeNext = await clickControlMatchingSoon(acPage, /^\s*next\s*$/i, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
    if (!codeNext) return fail("Could not find Next after entering the code.");
    log("Code Next clicked — waiting for the code popup to close …");
    // The popup must actually close. A Next click that did not
    // land (live 5 Dec 19:25: the popup stayed open with the code
    // filled in, yet the change was declared complete) must fail
    // LOUDLY here — and the popup's own "We sent an email with
    // your confirmation code to <domain mail>" text would satisfy
    // the mail check below, so the mail check only runs once the
    // popup is confirmed gone.
    const codePopupRe = /enter your confirmation code/i;
    const popupGone = await waitForTextGone(acPage, codePopupRe, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
    if (!popupGone) return fail("Next click did not submit the confirmation code.");
    const newMailRe = new RegExp(esc(domainMail), "i");
    const deadline = Date.now() + stepTimeoutMs;
    let doneClicked = false;
    let mailSeen = false;
    for (;;) {
      if (isStopped && isStopped()) throw stoppedError();
      const done = await findControlMatching(acPage, /^\s*done\s*$/i).catch(() => null);
      if (done) {
        await done.el.click({ timeout: 5000 }).catch(() => {});
        doneClicked = true;
        log("Done clicked — verifying the new mail …");
        break;
      }
      const snap = await pageSnapshot(acPage).catch(() => null);
      if (snap && newMailRe.test(snap.text || "")) { mailSeen = true; break; }
      if (Date.now() >= deadline) break;
      const ok = await sleepInterruptible(Math.min(pollMs, deadline - Date.now()), isStopped);
      if (!ok) throw stoppedError();
    }
    if (!doneClicked && !mailSeen) return fail("Could not confirm the code (no Done and no new mail after Next).");
    // After Done, the popup must be gone too before the mail
    // check — a Done click that did not land leaves the popup
    // open with the domain mail in its own text.
    if (doneClicked) {
      const goneAfterDone = await waitForTextGone(acPage, codePopupRe, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
      if (!goneAfterDone) return fail("Done click did not close the confirmation popup.");
    }
    const ok = await waitForText(acPage, newMailRe, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
    if (!ok) return fail("Code was confirmed but the new mail did not appear in Contact info.");
    log("Email changed to " + domainMail + ".");
    return { changed: true };
  } catch (err) {
    if (isStoppedError(err)) throw err;
    return fail("Email change failed: " + err.message);
  }
}

/**
 * Retry the mail change + old-mail removal for an ALREADY-CREATED
 * account, from the open Settings panel (PR #18, 5 Dec 2026).
 * The runner retries created_needs_removal / created_needs_email_
 * change rows (only "created" rows are skipped), so a re-run of
 * an account whose mail is changed but whose old Gmail is still
 * attached lands in the already-logged-in branch — Settings only,
 * no signup. This is what cleans muse11fkxo on re-run.
 *
 * The account's ACTUAL contact state decides the path — the
 * domain mail is never blindly re-added (Hanzla, 5 Dec 2026):
 *   1 mail (only the creation Gmail is a contact) → run changeEmail
 *     to add the domain mail; if the add succeeds, run removeOldMail
 *     too. If the add fails, the removal never runs.
 *   2 mails (domain mail already a contact) → skip changeEmail,
 *     run removeOldMail only.
 * The probe walks to Contact info (card → mail row → Add or edit)
 * and checks whether the domain mail is listed there; the card and
 * the mail row show the DEFAULT contact, which may be either mail,
 * so both are matched.
 *
 * Returns { reached: false, reason } when the Accounts Center tab
 * cannot be reached at all (the caller keeps its current status),
 * else { reached: true, removed, reason, addFailed }.
 */
async function retryRemovalFromSettings({ page, context, gmail, domainMail, otpProvider, onLog, isStopped, newTabTimeoutMs = 10000, stepTimeoutMs = 30000, metaTimeoutMs = 60000, pollMs = 250 } = {}) {
  const log = (msg) => { if (onLog) onLog(msg); };
  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    if (isStopped && isStopped()) throw stoppedError();
    // Entry (PR #22): the Accounts Center opens DIRECTLY at
    // contact_points first — the probe starts at "Add or edit
    // contact info" there. Fallbacks, in order: a fresh Home tab
    // (card → mail row still run), then the Settings route
    // (Ctrl+, + Meta Account click). The Settings reach is
    // duplicated from changeEmail on purpose: the signup flow
    // itself must not change — extract only if both ever need to
    // move together.
    let acPage = null;
    let entry = "direct";
    const direct = await openAccountsCenterDirect({ context, page, onLog: log, isStopped, stepTimeoutMs, pollMs });
    if (direct.opened) {
      acPage = direct.acPage;
      log("Accounts Center opened directly (contact_points) — probing from Default contact info.");
    } else {
      log("Direct contact_points did not open (" + direct.reason + ") — trying Home.");
      const home = await openAccountsCenterHome({ context, page, onLog: log, isStopped, stepTimeoutMs, pollMs });
      if (home.opened) {
        acPage = home.acPage;
        entry = "home";
      } else {
        log("Home did not open (" + home.reason + ") — falling back to Settings.");
        const hasPages = context && typeof context.pages === "function";
        const before = hasPages ? context.pages() : [];
        const probeMs = Math.min(metaTimeoutMs, 500);
        let meta = await clickControlMatchingSoon(page, /meta account|password, security, personal details/i, { timeoutMs: probeMs, pollMs, isStopped });
        if (!meta) {
          log("Meta Account row not showing — opening Settings …");
          const opened = await openSettings({ page, context, onLog: log, isStopped });
          if (!opened.opened) return { reached: false, reason: "Could not open Settings: " + opened.reason };
          log("Settings opened — " + opened.reason);
          meta = await clickControlMatchingSoon(page, /meta account|password, security, personal details/i, { timeoutMs: metaTimeoutMs, pollMs, isStopped });
        }
        if (!meta) return { reached: false, reason: "Could not find Meta Account in Settings." };
        log("Meta Account clicked — waiting for Accounts Center …");
        acPage = page;
        if (hasPages) {
          const deadline = Date.now() + newTabTimeoutMs;
          for (;;) {
            if (isStopped && isStopped()) throw stoppedError();
            const fresh = context.pages().filter((p) => !before.includes(p));
            if (fresh.length) { acPage = fresh[fresh.length - 1]; break; }
            if (Date.now() >= deadline) break;
            await sleep(Math.min(500, deadline - Date.now()));
          }
        }
        await waitForPageLoaded(acPage, { loadTimeoutMs: 30000, settleTimeoutMs: 5000, extraMs: 500 });
        const acSnap = await pageSnapshot(acPage).catch(() => ({ url: "", text: "" }));
        if (!/accountscenter|meta account/i.test((acSnap.url || "") + " " + (acSnap.text || ""))) {
          return { reached: false, reason: "Accounts Center did not open after Meta Account (url: " + (acSnap.url || "?") + ")." };
        }
        entry = "settings";
      }
    }
    // Probe the ACTUAL contact state: walk to Contact info
    // (card → mail row → Add or edit) and check whether the domain
    // mail is already listed there. The card and the mail row show
    // the DEFAULT contact, which may be either mail — match both.
    // On the direct entry the tab is already on Default contact
    // info, so the card + row are skipped.
    const eitherMailRe = new RegExp(esc(gmail) + "|" + esc(domainMail), "i");
    const domainMailRe = new RegExp(esc(domainMail), "i");
    // Entry-state probe (PR #24): a popup may already be open
    // (live 6 Dec 2026 — Default contact info was up while the
    // R1 card click failed), so skip whatever is already open
    // instead of failing the probe on the card.
    if (entry !== "direct") {
      const entryState = await probeAcEntryState(acPage);
      if (entryState === "default-contact-info") {
        log("Default contact info is already open — card and mail row skipped.");
      } else {
        if (entryState !== "your-account") {
          const card = await clickExpecting(acPage, eitherMailRe, /^your account$/im, { stepTimeoutMs, pollMs, isStopped });
          if (!card) return { reached: false, reason: "Could not open Your account from the profile card." };
        } else {
          log("Your account is already open — card skipped.");
        }
        const row = await clickExpecting(acPage, eitherMailRe, /^default contact info$/im, { stepTimeoutMs, pollMs, isStopped });
        if (!row) return { reached: false, reason: "Could not open Default contact info from the email row." };
      }
    }
    const edit = await clickExpecting(acPage, /add or edit contact info/i, /^contact info$/im, { stepTimeoutMs, pollMs, isStopped });
    if (!edit) return { reached: false, reason: "Could not open Contact info (Add or edit contact info)." };
    const probeSnap = await pageSnapshot(acPage).catch(() => null);
    const hasDomainMail = Boolean(probeSnap && domainMailRe.test(probeSnap.text || ""));
    if (!hasDomainMail) {
      // 1 mail — only the creation Gmail is a contact. Add the
      // domain mail first (the full changeEmail flow), then remove
      // the old one. The probe left the tab on Contact info —
      // changeEmail starts from Home (card → mail row), so go Home
      // first.
      log("Domain mail is not a contact yet — adding it first …");
      try {
        await acPage.goto("https://accountscenter.meta.com/", { timeout: 30000 });
      } catch (err) {
        return { reached: true, removed: false, reason: "Could not load Accounts Center Home before the add: " + err.message, addFailed: true };
      }
      const change = await changeEmail({ page, context, gmail, domainMail, otpProvider, onLog: log, isStopped, newTabTimeoutMs, stepTimeoutMs, metaTimeoutMs, pollMs });
      if (!change.changed) {
        return { reached: true, removed: false, reason: change.reason, addFailed: true };
      }
      log("Email changed to " + domainMail + " — now removing the old mail …");
    } else {
      log("Domain mail is already a contact — skipping the add, removing the old mail …");
    }
    const removal = await removeOldMail({ page, context, gmail, domainMail, onLog: log, isStopped, stepTimeoutMs, metaTimeoutMs, pollMs });
    if (!removal.removed) {
      return { reached: true, removed: false, reason: removal.reason, addFailed: false };
    }
    return { reached: true, removed: true, addFailed: false };
  } catch (err) {
    if (isStoppedError(err)) throw err;
    return { reached: true, removed: false, reason: "Removal retry failed: " + err.message, addFailed: false };
  }
}

/**
 * Remove the OLD (creation) Gmail from the account, in Meta
 * Accounts Center — Hanzla's dictated steps (5 Dec 2026):
 *   after changeEmail's Done + reload to Home -> profile/mail
 *   card -> the mail row in "Your account" -> "Add or edit
 *   contact info" -> Contact info popup -> the OLD mail row
 *   (2nd) -> "Delete email address" -> confirmation "Delete"
 *   -> toast "Email address deleted" -> reload -> Meta login
 *   page. The removal signs the Accounts Center session out —
 *   the script must NOT log back in; the account work is done
 *   and the window can close for the next account.
 * Runs on the same Accounts Center tab changeEmail used (found
 * via context.pages()). Returns { removed: true } or
 * { removed: false, reason } — never throws for a removal
 * failure (a Stop still throws, like everywhere else).
 */
async function removeOldMail({ page, context, gmail, domainMail, onLog, isStopped, stepTimeoutMs = 30000, metaTimeoutMs = 60000, pollMs = 250 } = {}) {
  const log = (msg) => { if (onLog) onLog(msg); };
  const fail = (reason) => ({ removed: false, reason });
  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    if (isStopped && isStopped()) throw stoppedError();
    if (!gmail) return fail("No old mail given.");
    if (!domainMail) return fail("No current muse-mail given.");
    if (gmail.toLowerCase() === domainMail.toLowerCase()) return fail("Old mail is the same as the current mail — nothing to remove.");

    // The card and the mail row both show the NEW mail now; the
    // mail's dots must not match any character.
    const newMailRe = new RegExp(esc(domainMail), "i");
    const oldMailRe = new RegExp(esc(gmail), "i");

    // Entry (PR #22): fresh navigation to contact_points first —
    // the removal starts at "Add or edit contact info" there, so
    // the Home card + mail-row clicks are skipped. Falls back to
    // the existing Accounts Center tab (Home path) when the direct
    // tab cannot be opened.
    let acPage = null;
    const direct = await openAccountsCenterDirect({ context, page, onLog: log, isStopped, stepTimeoutMs, pollMs });
    if (direct.opened) {
      acPage = direct.acPage;
      log("Removal via direct contact_points — Home card and mail row skipped.");
    } else {
      log("Direct contact_points did not open (" + direct.reason + ") — using the existing Accounts Center tab (Home path).");
      // The Accounts Center tab changeEmail used (same tab — the
      // muse.ai page itself never leaves muse.ai).
      const hasPages = context && typeof context.pages === "function";
      if (hasPages) {
        const pages = context.pages();
        acPage = pages.find((p) => {
          try { return /accountscenter\.meta\.com/i.test(p.url() || ""); } catch { return false; }
        }) || null;
      }
      if (!acPage) return fail("Accounts Center tab not found after the email change.");

      // After the mail change the tab STAYS on Accounts Center
      // Home and just reloads (Hanzla, 5 Dec 2026, screenshot) —
      // it does NOT go back to muse.ai. A blind goto forces
      // ANOTHER reload, and the one-shot card click below landed
      // before it settled — so R1 failed with the card visible
      // (muse11fkxo, 5 Dec 17:53). Detect the state first:
      // already on Home (root or /account_overview, not
      // contact_points) → skip the goto; on Contact info (or
      // elsewhere) → go Home, and wait for it to load instead of
      // proceeding on a tolerated failure.
      let acUrl = "";
      try { acUrl = acPage.url() || ""; } catch { /* the wait below decides */ }
      const onHome = /accountscenter\.meta\.com\/?(?:[?#]|$)/i.test(acUrl) || /\/account_overview\/?(?:[?#]|$)/i.test(acUrl);
      const onContactPoints = /contact_points/i.test(acUrl);
      if (!onHome || onContactPoints) {
        try {
          await acPage.goto("https://accountscenter.meta.com/", { timeout: 30000 });
        } catch (err) {
          return fail("Could not load Accounts Center Home before the removal: " + err.message);
        }
      }

      // Wait for Home to settle BEFORE clicking: the "Home" heading
      // and the muse mail card must both be showing. The card shows
      // the domain mail once it is verified (Hanzla, 5 Dec 2026) —
      // the reload after the mail change can still be in flight
      // when this runs.
      const homeOk = await waitForText(acPage, /^home$/im, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
      if (!homeOk) return fail("Accounts Center Home did not load before the removal.");
      const mailOk = await waitForText(acPage, newMailRe, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
      if (!mailOk) return fail("Accounts Center Home did not show the muse mail card.");

      // R1 — the profile card, now showing the muse mail. Click it
      // with the POLLING helper (retry + text-row fallback), not the
      // one-shot clickExpecting: the one-shot click landed before
      // the reload settled and R1 failed with the card visible.
      // Entry-state probe (PR #24): the Default contact info
      // popup may already be open (live 6 Dec 2026) — then BOTH
      // the card and the mail row are skipped. "Your account"
      // already open skips the card only (the old probe, kept).
      const entryState = await probeAcEntryState(acPage);
      if (entryState === "default-contact-info") {
        log("Default contact info is already open — card and mail row skipped.");
      } else {
        if (entryState !== "your-account") {
          const card = await clickControlMatchingSoon(acPage, newMailRe, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
          if (!card) return fail("Could not open Your account from the profile card.");
          const opened = await waitForText(acPage, /^your account$/im, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
          if (!opened) return fail("Could not open Your account from the profile card.");
          log("Profile card clicked — Your account is open.");
        } else {
          log("Your account is already open — card skipped.");
        }

        // R2 — the mail row in "Your account" (same as changeEmail
        // step 3).
        const row = await clickExpecting(acPage, newMailRe, /^default contact info$/im, { stepTimeoutMs, pollMs, isStopped });
        if (!row) return fail("Could not open Default contact info from the email row.");
        log("Email row clicked — Default contact info is open.");
      }
    }

    // R3 — "Add or edit contact info" (same as changeEmail
    // step 4) — the Contact info popup opens.
    const edit = await clickExpecting(acPage, /add or edit contact info/i, /^contact info$/im, { stepTimeoutMs, pollMs, isStopped });
    if (!edit) return fail("Could not open Contact info (Add or edit contact info).");
    log("Add or edit contact info clicked.");

    // R4 — verify the "Contact info" popup is showing (heading
    // line-anchored: "Default contact info" must not match).
    const contactOk = await waitForText(acPage, /^contact info$/im, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
    if (!contactOk) return fail("Contact info did not open.");
    log("Contact info is open.");

    // R5 — the OLD mail row (the 2nd row). GUARD: never click a
    // row whose text is the domain mail — that would open the
    // wrong mail's popup. The old row is found by the old mail's
    // text; a row showing only the domain mail is refused.
    const candidates = await findAllControlsMatching(acPage, oldMailRe);
    const oldRow = candidates.find((c) => (c.text || "").trim().toLowerCase() !== domainMail.toLowerCase());
    if (!oldRow) {
      return fail(candidates.length > 0
        ? "Refusing to click the domain-mail row — old mail row not found."
        : "Could not find the old mail row in Contact info.");
    }
    await oldRow.el.click({ timeout: 5000 }).catch(() => {});
    const deleteShown = await waitForText(acPage, /delete email address/i, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
    if (!deleteShown) return fail("Could not open the old mail popup (Delete email address).");
    log("Old mail row clicked — delete popup is open.");

    // R6 — "Delete email address" in the old-mail popup. The
    // option may be a plain div row (like Meta Account was), so
    // fall back to the text-row click when the control scan
    // misses it.
    let del = await clickExpecting(acPage, /delete email address/i, /^delete email address\?$/im, { stepTimeoutMs, pollMs, isStopped });
    if (!del) {
      const rowClicked = await clickTextRow(acPage, /delete email address/i);
      if (rowClicked) {
        const ok = await waitForText(acPage, /^delete email address\?$/im, { timeoutMs: stepTimeoutMs, pollMs, isStopped });
        if (ok) del = rowClicked;
      }
    }
    if (!del) return fail("Could not open the Delete confirmation.");
    log("Delete email address clicked — confirmation is open.");

    // R7 — the "Delete" BUTTON in the confirmation (exact text
    // "Delete" — the heading "Delete email address?" must not
    // match, and neither must the "Delete email address" option
    // behind it).
    const confirm = await clickControlMatching(acPage, /^\s*delete\s*$/i);
    if (!confirm) return fail("Could not find Delete in the confirmation.");
    log("Delete clicked — waiting for the deletion toast …");

    // R8+R9 — toast "Email address deleted", then the reload to
    // the Meta login page. The reload can be quick: accept the
    // login page as the toast's successor (the toast may already
    // be gone when polled). Live 5 Dec 2026 (muse11fkxo): after
    // the deletion the account is logged out and Meta can show
    // the dead "This Page isn't available" error page instead of
    // the login page — the toast proves the deletion happened,
    // the error page proves the logout happened, so that pair
    // counts as success too. The error page alone, with no toast,
    // never counts — the toast is the proof of the deletion.
    // Live 6 Dec 2026 (muse17wzkh): the toast showed, but the
    // page stayed on Accounts Center Home instead of navigating
    // to the login page — the run failed with "Meta login page
    // did not appear". The toast already proves the deletion, so
    // toast + Home counts as success at once, and toast + any
    // Accounts Center page staying put counts at the deadline.
    // No toast at all: the Home (or Default contact info) page
    // alone proves nothing — verify in Contact info, and only
    // count it when the old mail is gone.
    const loginRe = /log in with your meta account/i;
    const errorPageRe = /this page isn't available/i;
    const deadline = Date.now() + stepTimeoutMs;
    let sawToast = false;
    let acSeen = false;
    let homeSeen = false;
    let contactSeen = false;
    let outcome = null; // "login" | "error-page" | "home-toast" | "ac-toast" | "probe"
    for (;;) {
      if (isStopped && isStopped()) throw stoppedError();
      const snap = await pageSnapshot(acPage).catch(() => null);
      const text = (snap && snap.text) || "";
      const url = (snap && snap.url) || "";
      if (/email address deleted/i.test(text)) sawToast = true;
      if (/accountscenter\.meta\.com/i.test(url)) acSeen = true;
      if (isAcHomePage(text, url, newMailRe)) homeSeen = true;
      if (isAcDefaultContactPage(text, url)) contactSeen = true;
      if (loginRe.test(text) && /auth\.meta\.com/i.test(url)) { outcome = "login"; break; }
      if (sawToast && errorPageRe.test(text)) { outcome = "error-page"; break; }
      if (sawToast && homeSeen) { outcome = "home-toast"; break; }
      if (Date.now() >= deadline) {
        if (!sawToast) {
          if (homeSeen || contactSeen) {
            const probe = await probeRemovalInContactInfo(acPage, { oldMailRe, newMailRe, domainMail, onLog: log, isStopped, stepTimeoutMs, pollMs });
            if (probe.ok) { outcome = "probe"; break; }
            return fail(probe.reason);
          }
          return fail("No deletion toast after Delete.");
        }
        if (acSeen) { outcome = homeSeen ? "home-toast" : "ac-toast"; break; }
        return fail("Meta login page did not appear after the deletion.");
      }
      const ok = await sleepInterruptible(Math.min(pollMs, deadline - Date.now()), isStopped);
      if (!ok) throw stoppedError();
    }
    if (outcome === "error-page") log("Old mail removed — Accounts Center went unavailable after logout (toast seen). NOT logging back in.");
    else if (outcome === "home-toast") log("Old mail removed — Accounts Center Home is showing after the deletion (toast seen). NOT logging back in.");
    else if (outcome === "ac-toast") log("Old mail removed — Accounts Center stayed put after the deletion (toast seen). NOT logging back in.");
    else if (outcome === "probe") log("Old mail removed — Contact info confirms the old mail is gone (no toast seen). NOT logging back in.");
    else log("Old mail removed — Meta login page reached. NOT logging back in.");
    return { removed: true };
  } catch (err) {
    if (isStoppedError(err)) throw err;
    return fail("Mail removal failed: " + err.message);
  }
}

/**
 * Create ONE account. Returns a result row (see results.js):
 *   { gmail, domainMail, createdAt, accessedAt, status, error, vpnLocation }
 * `opts`:
 *   gmail          — the creation Gmail to sign up with (CREATOR_GMAIL —
 *                    the plain your-creation@gmail.com; the SAME Gmail
 *                    for every account: signup with a dot- or
 *                    plus-trick variant of it does not work)
 *   domainMail     — the muse-mail the account will be switched to in
 *                    Settings (from email.txt); the result row's gmail
 *                    becomes the muse-mail when the automated change
 *                    succeeds, else it stays the signup Gmail
 *                    (created_needs_email_change)
 *   vpn            — VpnController (or null: creation still runs, but
 *                    a waitlist cannot be bypassed)
 *   vpnLocations   — location list (from vpn.locations())
 *   preferredLocation — the batch's working location, tried first
 *   failedLocations — the run's shared Set of city ids that already
 *                    failed (never re-tried in this run)
 *   otpProvider    — async ({ inbox, address, after, purpose }) => { code }
 *                    (inbox is "creator" for the signup OTP — the
 *                    creation Gmail's own inbox)
 *   onLog          — (msg) progress lines (no OTP values, ever)
 *   isStopped      — () => true when the Stop button was pressed
 *   headed         — true: show the browser window (slow motion);
 *                    false/undefined: headless, unless CREATOR_HEADED=1
 *                    in .env. On a failure in headed mode the window
 *                    is left open for inspection (see
 *                    waitForBrowserClosed) instead of closing at once.
 *                    On a success in headed mode the window is held
 *                    open on Settings the same way, so the mail change
 *                    can be done right there.
 *   profilePollIntervalMs / profilePollWindowMs — how often / how
 *                    long to re-check that the profile form has
 *                    advanced after submit (defaults 2000 / 30000);
 *                    injectable so tests need not wait 30s.
 *   stepTimeoutMs / metaTimeoutMs — how long each email-change step
 *                    waits (default 30000), and how long the Meta
 *                    Account row alone waits (default 60000 — the
 *                    Settings panel loads slowly on a slow net);
 *                    injectable so tests need not wait 60s.
 * Throws on hard failure (signup failed, waitlist unbeatable, stopped).
 * The open-Settings step never throws — it degrades to
 * "created_needs_email_change". Returns { gmail, domainMail,
 * signupGmail, createdAt, accessedAt, status:
 * "created_needs_email_change", error, vpnLocation } once the chat
 * loads AND Settings is open — the account still sits on the
 * creation Gmail; Hanzla changes the mail in Settings himself.
 * When the account is already on the target mail (same-mail skip),
 * the same row comes back with status "created" instead.
 * When the Gmail is already logged in to an existing account, the
 * signup is skipped, Settings is opened only, and the same row
 * comes back with status "already_logged_in" and createdAt null —
 * no new account was created, so no createdAt is ever recorded.
 * signupGmail is always the creation Gmail this account was
 * created with.
 */
async function createAccount(opts) {
  const {
    gmail,
    domainMail,
    vpn,
    vpnLocations,
    preferredLocation,
    failedLocations,
    otpProvider,
    onLog,
    isStopped,
    headed,
    profilePollIntervalMs = 2000,
    profilePollWindowMs = 30000,
    stepTimeoutMs = 30000,
    metaTimeoutMs = 60000,
    loadTimeoutMs = 60000,
    settleTimeoutMs = 10000,
    continueTimeoutMs = 60000,
    stableMs = 1000,
    stableTimeoutMs = 15000,
  } = opts || {};
  const log = (msg) => {
    if (onLog) onLog(msg);
    else console.log("[create] " + msg);
  };
  if (!gmail) throw new Error("No signup Gmail given.");
  if (!domainMail) throw new Error("No target muse-mail given.");
  if (typeof otpProvider !== "function") throw new Error("No OTP provider given.");

  const { chromium } = require("playwright");
  let browser = null;
  let createdAt = null;
  let accessedAt = null;
  let workingLocation = null;
  let failure = null;
  const launchOpts = launchOptions({ headed });
  const isHeaded = launchOpts.headless === false;
  try {
    // VPN for the signup: OFF (Hanzla's method) — the VPN connects
    // only at the waitlist bypass, never at the start of an account.
    if (vpn) {
      await vpn.disconnect().catch(() => {});
      log("VPN off — starting signup with VPN off.");
    }
    browser = await chromium.launch(launchOpts);
    // A Stop pressed while the previous account's headed hold was
    // ending (window closed by hand) must abort THIS account
    // promptly instead of sailing through the ~60s uninterruptible
    // opening (launch + page load + settle) before the first poll
    // check — 2026-12-01: Stop looked dead right after a manual
    // window close.
    if (isStopped && isStopped()) throw stoppedError();
    const context = await browser.newContext();
    const page = await context.newPage();
    // A native dialog saying the account can't be created right now
    // is the same popup as the in-page one: accept it (OK) and
    // remember it, so the next popup check fails the mail as
    // CANT_CREATE instead of waiting the code input out. Any other
    // dialog is dismissed. (Muse shows the refusal as an in-page
    // modal in practice; this only covers the native-dialog shape.)
    let dialogCantCreate = false;
    if (typeof page.on === "function") {
      page.on("dialog", async (d) => {
        try {
          if (RE_CANT_CREATE.test(d.message())) {
            dialogCantCreate = true;
            await d.accept();
          } else {
            await d.dismiss();
          }
        } catch { /* a dialog that is already gone needs nothing */ }
      });
    }
    // One check for both popup shapes: a native dialog already
    // accepted above, or the in-page modal (OK clicked by the
    // helper). Throws CANT_CREATE when the refusal is showing.
    const checkCantCreate = async () => {
      if (dialogCantCreate) {
        log("Muse says this account can't be created right now — moving to the next mail.");
        throw cantCreateError();
      }
      await checkCantCreatePopup(page, log);
    };

    // The creation Gmail may already have an account and be logged
    // in — muse.ai opens straight into the chat, or the chat loads
    // right after the email is submitted, or while the code entry is
    // waited for (the live run, 2026-12-03: account 1/100 opened
    // directly into the chat). That is not a new account, so there
    // is no createdAt to record: skip the whole signup, reach
    // Accounts Center directly (PR #22) and retry the removal
    // there, and return status "already_logged_in". When the
    // account is already on the target mail, the retry is pointless
    // and is skipped — the status is still "already_logged_in",
    // never "created": that status means a new account was created,
    // which did not happen here, so the same-mail early return
    // below must never swallow this case (this helper returns
    // before it is reached).
    const finishAlreadyLoggedIn = async () => {
      accessedAt = new Date().toISOString();
      if (domainMail.toLowerCase() === gmail.toLowerCase()) {
        log("Already logged in and already on the target mail (" + domainMail + ") — skipping email change.");
        return {
          gmail: domainMail,
          domainMail,
          signupGmail: gmail,
          createdAt: null,
          accessedAt,
          status: "already_logged_in",
          error: "",
          vpnLocation: workingLocation ? workingLocation.id : "",
        };
      }
      // Retry the Gmail removal for an already-created account
      // (PR #18, 5 Dec 2026): the runner retries created_needs_
      // removal rows, so a re-run lands here with the mail already
      // changed but the old Gmail still attached. The retry decides
      // from the account's actual contact state (1 mail → add the
      // domain mail first, then remove; 2 mails → remove only).
      // Success marks the account done ("created"); an add failure
      // keeps created_needs_email_change; a removal failure keeps
      // created_needs_removal. When the Accounts Center cannot be
      // reached at all, fall through to the existing already_
      // logged_in return below (headed hold included). The retry
      // reaches Accounts Center directly at contact_points (PR #22),
      // falling back to Home, then Settings — no upfront
      // openSettings here.
      const retry = await retryRemovalFromSettings({ page, context, gmail, domainMail, otpProvider, onLog: log, isStopped, stepTimeoutMs, metaTimeoutMs });
      if (retry.reached) {
        if (retry.removed) {
          log("Old mail removed — account done.");
          return {
            gmail: domainMail,
            domainMail,
            signupGmail: gmail,
            createdAt: null,
            accessedAt,
            status: "created",
            error: "",
            vpnLocation: workingLocation ? workingLocation.id : "",
          };
        }
        if (retry.addFailed) {
          log("Email change did not complete: " + retry.reason);
          if (isHeaded) {
            log("Settings khuli hui hai — mail change ke steps yahan se honge. Window band kar do to agla account chalega.");
            await waitForBrowserClosed(browser, { onLog: log, isStopped }).catch(() => "closed");
          }
          return {
            gmail,
            domainMail,
            signupGmail: gmail,
            createdAt: null,
            accessedAt,
            status: "created_needs_email_change",
            error: retry.reason || "",
            vpnLocation: workingLocation ? workingLocation.id : "",
          };
        }
        log("Old mail was not removed: " + retry.reason);
        if (isHeaded) {
          log("Old mail was not removed — remove it yourself from here. Close the window and the next account will start.");
          await waitForBrowserClosed(browser, { onLog: log, isStopped }).catch(() => "closed");
        }
        return {
          gmail: domainMail,
          domainMail,
          signupGmail: gmail,
          createdAt: null,
          accessedAt,
          status: "created_needs_removal",
          error: retry.reason || "",
          vpnLocation: workingLocation ? workingLocation.id : "",
        };
      }
      log("Removal retry could not reach the Accounts Center: " + (retry.reason || ""));
      // Headed hold (the old openSettings gate): no hold when
      // Settings itself never opened — there is no Settings window
      // to work in.
      if (isHeaded && !/^Could not open Settings/.test(retry.reason || "")) {
        log("Settings khuli hui hai — mail change ke steps yahan se honge. Window band kar do to agla account chalega.");
        await waitForBrowserClosed(browser, { onLog: log, isStopped }).catch(() => "closed");
      }
      return {
        gmail,
        domainMail,
        signupGmail: gmail,
        createdAt: null,
        accessedAt,
        status: "already_logged_in",
        error: "",
        vpnLocation: workingLocation ? workingLocation.id : "",
      };
    };

    log("Opening " + MUSE_BASE_URL + " …");
    try {
      await page.goto(MUSE_BASE_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
    } catch (err) {
      throw new Error("Could not load muse.ai: " + err.message);
    }
    if (isStopped && isStopped()) throw stoppedError();
    // Wait for the page to FULLY load before touching the form —
    // before submitting, when muse.ai has just opened (Hanzla, 1 Dec
    // 2026): the load event with a generous cap for slow networks,
    // then the network settle. The old wait (domcontentloaded +
    // networkidle 10s) printed "Loaded:" while the page was still
    // loading on his slow net, so the submit landed on a
    // half-loaded page and the first locator probe after it died.
    // Then confirm the email input is present AND stable before
    // filling it — a half-rendered form can flash an input that a
    // re-render then replaces. Input presence alone is NOT the
    // signal: the input renders before hydration completes, and
    // the existing test (a form that hydrates while the page
    // settles) fails without this wait.
    await waitForPageLoaded(page, { loadTimeoutMs, settleTimeoutMs });
    if (isStopped && isStopped()) throw stoppedError();
    // Hanzla's load signal (1 Dec 2026, 21:20 PKT): when muse.ai
    // (re)loads, the Continue button is GREYED OUT while the page
    // is loading and becomes VISIBLE once the page has fully,
    // properly reloaded — that visible + enabled Continue button
    // IS "the page fully loaded" on his slow net, not network
    // idle. Wait for it before entering the mail and submitting.
    const ready = await waitForContinueReady(page, { timeoutMs: continueTimeoutMs, isStopped });
    if (ready) log("Continue button is visible — the page has fully loaded.");
    else log("Continue button did not become visible in time — continuing anyway.");
    if (isStopped && isStopped()) throw stoppedError();
    let snap = await pageSnapshot(page);
    log("Loaded: " + snap.url);

    // The chat may already be loaded at open: this Gmail already
    // has an account and is logged in — there is no signup form to
    // fill. Skip the whole signup and open Settings only. An
    // existing-account screen here means the same thing once its
    // Continue is clicked and the chat loads (never "Create new
    // account" — dismissExistingAccount only ever clicks Continue).
    let openState = classifyCreationPage(snap);
    if (openState.state === "alive") {
      log("Already logged in — the chat is loaded, skipping signup.");
      return await finishAlreadyLoggedIn();
    }
    if (openState.state === "existing_account") {
      openState = await dismissExistingAccount({ page, onLog: log, isStopped, intervalMs: profilePollIntervalMs, windowMs: profilePollWindowMs, checkCantCreate });
      if (openState.state === "unknown") {
        openState = await waitForKnownState({ page, onLog: log, isStopped, intervalMs: profilePollIntervalMs, windowMs: profilePollWindowMs, checkCantCreate });
      }
      if (openState.state === "alive") {
        log("Already logged in — the chat is loaded, skipping signup.");
        return await finishAlreadyLoggedIn();
      }
    }

    // If a "Log in" entry button exists, open the login form first.
    let emailInput = await waitForStableEmailInput(page, { timeoutMs: stableTimeoutMs, stableMs, isStopped });
    if (!emailInput) {
      const clicked = await clickButtonMatching(page, /log ?in|sign ?in|continue with email/i);
      if (clicked) {
        log("Opened login form (" + clicked + ").");
        await sleep(2000);
        emailInput = await waitForStableEmailInput(page, { timeoutMs: 5000, stableMs, isStopped });
      }
    }
    if (!emailInput) {
      const inv = await pageInventory(page);
      throw new Error(
        "Signup form not found on this page (url: " + snap.url + "). " +
          "Inputs: " + JSON.stringify(inv.inputs) + ". " +
          "Buttons: " + JSON.stringify(inv.buttons) + ". " +
          "Page text: " + (snap.text || "").slice(0, 300)
      );
    }

    log("Entering mail …");
    await emailInput.fill(gmail);
    // The fill must stick — a form that has not hydrated yet can
    // swallow the value, and the submit then does nothing. Log only
    // whether a value is there, never the value itself. Re-fill once
    // before giving up.
    const readEmailValue = async () => {
      try {
        const v = await emailInput.inputValue().catch(() => "");
        return Boolean(v);
      } catch {
        return false;
      }
    };
    let emailStuck = await readEmailValue();
    log("Email field has a value: " + (emailStuck ? "yes" : "no") + ".");
    if (!emailStuck) {
      await emailInput.fill(gmail).catch(() => {});
      emailStuck = await readEmailValue();
      log("Email field has a value: " + (emailStuck ? "yes" : "no") + " (after re-fill).");
    }
    if (!emailStuck) {
      throw new Error(
        "The email would not stay in the field — the form never accepted the email, so submitting it cannot advance (url: " + snap.url + ")."
      );
    }
    // The OTP cutoff: Muse sends the code the moment the email is
    // submitted, so capture "now" BEFORE submitting. A cutoff taken
    // after the code input appears is already later than the mail and
    // the just-sent code is filtered out as stale forever (2026-12-01:
    // muse9 polled the full 120s while the code sat in the inbox).
    const attemptStart = new Date();
    // Submit via the form's own button — the header "Log in" button
    // only re-opens this same form (2026-12-01: all 4 accounts in a
    // batch failed exactly this way). No bare "log in" in the regex.
    const submitted = await submitFormForInput(page, emailInput, /continue|next|send( a)? code|get code/i);
    if (submitted && submitted !== "Enter") {
      log("Submitted email (" + submitted + ").");
    } else if (submitted === "Enter") {
      log("Pressed Enter on the email field.");
    } else {
      log("Could not submit the email form — waiting to see if it advances anyway.");
    }
    // 1s, not 2s: waitForCodeInput below polls every 1s for 20s, so
    // this sleep only delays its first check — the poll covers the
    // wait for the form to advance.
    await sleep(1000);
    if (isStopped && isStopped()) throw stoppedError();

    // The code entry must appear now. If the chat loads instead, this
    // Gmail already has an account and is logged in — that is not a
    // new account, so skip the signup and open Settings only rather
    // than record a wrong createdAt.
    snap = await pageSnapshot(page);
    const alreadyIn = classifyCreationPage(snap);
    if (alreadyIn.state === "alive") {
      log("Already logged in — the chat loaded after the email submit, skipping signup.");
      return await finishAlreadyLoggedIn();
    }

    // Poll for the code entry (with a submit-again + Enter retry if
    // the form is still showing) instead of checking once after a
    // fixed sleep.
    let codeInput;
    try {
      codeInput = await waitForCodeInput(page, emailInput, {
        submittedLabel: submitted,
        resubmit: () => submitFormForInput(page, emailInput, /continue|next|send( a)? code|get code/i),
        loadTimeoutMs,
        onLog: log,
        isStopped,
        checkCantCreate,
      });
    } catch (err) {
      if (isStoppedError(err) || isCantCreateError(err)) throw err;
      // The chat may have loaded during the wait instead.
      snap = await pageSnapshot(page);
      if (classifyCreationPage(snap).state === "alive") {
        log("Already logged in — the chat loaded while waiting for the code entry, skipping signup.");
        return await finishAlreadyLoggedIn();
      }
      throw err;
    }

    // Poll for the signup code (only codes newer than the submit —
    // the cutoff was captured just before submitting the email).
    // The OTP comes from the creation Gmail's own inbox — the
    // signup code is sent to the Gmail the account is created
    // with; the search is `to:<this Gmail>`.
    const found = await otpProvider({ inbox: "creator", address: gmail, after: attemptStart, purpose: "signup" });
    log("OTP found — entering it …");
    const otpSubmittedAt = new Date();
    if (codeInput.kind === "single") {
      await codeInput.el.fill(found.code);
    } else {
      const digits = found.code.split("");
      const n = await codeInput.els.count();
      for (let i = 0; i < Math.min(n, digits.length); i++) {
        await codeInput.els.nth(i).fill(digits[i]);
      }
    }
    const codeEl = codeInput.kind === "single" ? codeInput.el : codeInput.els.first();
    // The form's own submit — the header "Log in" button is never a
    // submit for a code (the old regex included log ?in: same trap).
    const confirmed = await submitFormForInput(page, codeEl, /confirm|verify|continue|submit/i);
    if (confirmed && confirmed !== "Enter") log("Submitted code (" + confirmed + ").");
    else if (!confirmed) await page.keyboard.press("Enter", { timeout: 3000 }).catch(() => {});
    await sleep(5000);
    if (isStopped && isStopped()) throw stoppedError();
    // The code submit navigates too — wait for the new page to
    // load before snapshotting / probing for the code input, the
    // same slow-network guard as after the email submit.
    await waitForPageLoaded(page, { loadTimeoutMs, settleTimeoutMs: 0, extraMs: 0 });

    // Did the code go through? The code form must be gone.
    snap = await pageSnapshot(page);
    const codeStillThere = await findCodeInput(page);
    if (codeStillThere) {
      throw new Error("The signup code was not accepted — the code form is still showing (url: " + snap.url + ").");
    }
    // The account now exists: the code was accepted.
    createdAt = otpSubmittedAt.toISOString();
    log("Signup code accepted — account created at " + createdAt + ".");
    // The refusal popup can also appear after the code instead of
    // the profile form: OK is clicked and the mail is failed, the
    // same as after the email submit.
    await checkCantCreate();

    // Profile step (Hanzla, 1 Dec 2026, from his own manual signup):
    // after the code, muse.ai asks for first name, last name and
    // date of birth — BEFORE the waitlist. Fill a random 18+
    // identity and continue; the waitlist only appears after the
    // profile is submitted. createdAt stays the OTP-accepted time.
    // The page can still be loading right after the code: an
    // "unknown" state here means "not settled yet", not "broken" —
    // poll for a known state first (2026-12-01: muse9 showed
    // "unknown" right after the code with no profile form).
    snap = await pageSnapshot(page);
    let state = classifyCreationPage(snap);
    if (state.state === "unknown") {
      state = await waitForKnownState({
        page,
        onLog: log,
        isStopped,
        intervalMs: profilePollIntervalMs,
        windowMs: profilePollWindowMs,
        checkCantCreate,
      });
    }
    // Retry with a mail that already has an account: after the
    // code, no profile form — an "account already exists" screen
    // with Continue / Create new account. Click Continue (never
    // "Create new account") and continue from wherever the page
    // lands — including a profile form, if one appears after all.
    if (state.state === "existing_account") {
      state = await dismissExistingAccount({ page, onLog: log, isStopped, intervalMs: profilePollIntervalMs, windowMs: profilePollWindowMs, checkCantCreate });
      // Clicking Continue navigates (chat or waitlist) and can pass
      // through a mid-navigation "unknown" — poll for a known state
      // before dispatching, the same as after the profile step
      // (2026-12-01: the live run failed on exactly such a stale
      // unknown while the real state arrived seconds later).
      if (state.state === "unknown") {
        state = await waitForKnownState({
          page,
          onLog: log,
          isStopped,
          intervalMs: profilePollIntervalMs,
          windowMs: profilePollWindowMs,
          checkCantCreate,
        });
      }
    }
    if (state.state === "profile") {
      log("Profile form is showing — filling it …");
      await fillProfileForm({ page, onLog: log, isStopped });
      await waitForPageSettled(page);
      if (isStopped && isStopped()) throw stoppedError();
      // The navigation away from the profile form can be slow: poll
      // instead of failing on the first snapshot that still shows
      // the form (2026-12-01: muse8 failed here live even though
      // the submit went through — the waitlist appeared seconds
      // later).
      state = await waitForProfileAdvance({
        page,
        onLog: log,
        isStopped,
        intervalMs: profilePollIntervalMs,
        windowMs: profilePollWindowMs,
        checkCantCreate,
      });
      // The navigation away from the profile form can pass through
      // a mid-navigation "unknown" (empty page at https://muse.ai/):
      // waitForProfileAdvance returns the first non-profile state,
      // even when that state is "unknown". Wait for a known state
      // before deciding, the same as right after the code
      // (2026-12-01: the live run failed here on a stale unknown
      // while the waitlist arrived seconds later at /access, so the
      // VPN bypass never ran).
      if (state.state === "unknown") {
        state = await waitForKnownState({
          page,
          onLog: log,
          isStopped,
          intervalMs: profilePollIntervalMs,
          windowMs: profilePollWindowMs,
          checkCantCreate,
        });
      }
      log("Profile filled — continuing.");
    }

    // A disclosure can also appear right after signup, before the
    // waitlist/VPN step: dismiss it the same way (the profile step
    // above stays conditional — when the page goes straight to the
    // waitlist, no profile form is ever waited for).
    if (state.state === "disclosure") {
      state = await dismissDisclosure({ page, onLog: log, isStopped, intervalMs: profilePollIntervalMs, windowMs: profilePollWindowMs, checkCantCreate });
    }

    // What does the page show now? Chat = done, no VPN needed.
    // Waitlist / verification = VPN bypass (below).
    // The loop runs the decision at most twice: when the state is
    // "unknown", the failure branch re-classifies a FRESH snapshot
    // once — the page may have settled on an actionable state in
    // the meantime — and handles that state instead of failing on
    // the stale one (2026-12-01: the live run failed on an unknown
    // taken seconds before the waitlist arrived at /access).
    for (let attempt = 0; ; attempt++) {
      log("After signup: " + state.state + " — " + state.reason);
      if (state.state === "alive") {
        // The account is logged in — change its email to the target
        // muse-mail before calling it done (the restore, 2026-12-02:
        // create with the Gmail, switch the email to a muse-mail).
        accessedAt = new Date().toISOString();
        break;
      } else if (state.state === "waitlist" || state.state === "needs_verification") {
        if (!vpn) {
          throw new Error("Waitlist is showing but no VPN is configured — add trusted OpenVPN .ovpn profiles to config/ovpn/.");
        }
        const locations = vpnLocations || vpn.locations();
        if (!locations.length) {
          throw new Error("Waitlist is showing but no .ovpn profiles were found for the selected country groups in config/ovpn/.");
        }
        workingLocation = await bypassWaitlist({
          page,
          vpn,
          locations,
          preferred: preferredLocation,
          failedLocations,
          onLog: log,
          isStopped,
          pollIntervalMs: profilePollIntervalMs,
          pollWindowMs: profilePollWindowMs,
        });
        log("Past the waitlist on " + workingLocation.id + " — chat loads.");
        // The bypass landed on the chat — change the email to the
        // target muse-mail, same as the direct alive branch above.
        accessedAt = new Date().toISOString();
        break;
      } else if (state.state === "existing_account") {
        // The existing-account screen can also surface after the
        // profile poll: dismiss it (Continue, never Create new
        // account) and re-dispatch from the new state — waiting for
        // a known state first if the page is still mid-navigation.
        state = await dismissExistingAccount({ page, onLog: log, isStopped, intervalMs: profilePollIntervalMs, windowMs: profilePollWindowMs, checkCantCreate });
        if (state.state === "unknown") {
          state = await waitForKnownState({
            page,
            onLog: log,
            isStopped,
            intervalMs: profilePollIntervalMs,
            windowMs: profilePollWindowMs,
            checkCantCreate,
          });
        }
        continue;
      } else if (state.state === "banned") {
        throw new Error("This account looks banned right after signup: " + state.reason);
      } else if (state.state === "identity_verification") {
        throw new Error("Identity verification needed — Hanzla must do this himself, never via codes in chat.");
      } else {
        // Unknown: re-classify a fresh snapshot once before failing.
        // "login" is not actionable (there is no branch for it), so
        // it fails the same way as before; every other fresh state
        // is handled by re-dispatching (disclosure via its dismiss).
        if (attempt === 0) {
          const freshSnap = await pageSnapshot(page);
          const freshState = classifyCreationPage(freshSnap);
          if (freshState.state !== "unknown" && freshState.state !== "login") {
            if (freshState.state === "disclosure") {
              state = await dismissDisclosure({ page, onLog: log, isStopped, intervalMs: profilePollIntervalMs, windowMs: profilePollWindowMs, checkCantCreate });
            } else {
              state = freshState;
            }
            continue;
          }
        }
        // Unknown even after the settle poll: fail WITH the inventory
        // + page text, so the screen can be read from the log instead
        // of guessed at (2026-12-01: muse9's unknown error carried
        // neither, so its screen stayed a mystery).
        const inv = await pageInventory(page);
        const fresh = await pageSnapshot(page);
        throw new Error(
          "Signup did not reach the chat or the waitlist. Final state: " + state.state + " — " + state.reason +
            " URL: " + fresh.url + ". " +
            "Inputs: " + JSON.stringify(inv.inputs) + ". " +
            "Buttons: " + JSON.stringify(inv.buttons) + ". " +
            "Page text: " + (fresh.text || "").slice(0, 300)
        );
      }
    }

    // No change needed when the account is already on its target
    // mail (e.g. email.txt holds the same Gmail variants used at
    // signup): skip Settings entirely and mark it created.
    if (domainMail.toLowerCase() === gmail.toLowerCase()) {
      log("Already on the target mail (" + domainMail + ") — skipping email change.");
      return {
        gmail: domainMail,
        domainMail,
        signupGmail: gmail,
        createdAt,
        accessedAt,
        status: "created",
        error: "",
        vpnLocation: workingLocation ? workingLocation.id : "",
      };
    }

    // The account is created and the chat is loaded. Open Settings
    // and change the mail to the target muse-mail there (Hanzla's
    // dictated steps, 3 Dec 2026 — now automated). Best-effort:
    // when Settings cannot be opened, or the change fails, the
    // account still exists, on the creation Gmail, and the row says
    // so instead of failing the account.
    // The account is created and the chat is loaded. Change the
    // mail to the target muse-mail (PR #22: Accounts Center opens
    // directly at contact_points — no Ctrl+, Settings step; the
    // entry falls back to Home, then to Settings). Best-effort:
    // when the change fails, the account still exists on the
    // creation Gmail and the row says so instead of failing the
    // account.
    const change = await changeEmail({ page, context, gmail, domainMail, otpProvider, onLog: log, isStopped, stepTimeoutMs, metaTimeoutMs });
    let changeError = "";
    if (change.changed) {
      // The mail is changed — now remove the old (creation)
      // Gmail from the account (Hanzla's dictated steps, 5 Dec
      // 2026). Best-effort like the change itself: when the
      // removal fails, the account still exists on the muse mail
      // and the row says so (created_needs_removal) instead of
      // failing the account. Success returns at once — no headed
      // hold, no waiting: the browser closes in the finally
      // below, the runner saves this row as created, and the
      // next account starts.
      const removal = await removeOldMail({ page, context, gmail, domainMail, onLog: log, isStopped, stepTimeoutMs, metaTimeoutMs });
      if (removal.removed) {
        log("Old mail removed — account done.");
        return {
          gmail: domainMail,
          domainMail,
          signupGmail: gmail,
          createdAt,
          accessedAt,
          status: "created",
          error: "",
          vpnLocation: workingLocation ? workingLocation.id : "",
        };
      }
      log("Old mail was not removed: " + removal.reason);
      return {
        gmail: domainMail,
        domainMail,
        signupGmail: gmail,
        createdAt,
        accessedAt,
        status: "created_needs_removal",
        error: removal.reason || "",
        vpnLocation: workingLocation ? workingLocation.id : "",
      };
    }
    changeError = change.reason;
    log("Email change did not complete: " + change.reason);
    // Headed: hold the window open so the mail change can be done
    // by hand right there — close the window and the next account
    // starts. A Stop ends the hold at once; the account is still
    // recorded (created_needs_email_change) — only the run ends, at
    // the runner's own stop check before the next account — instead
    // of being lost as a "stopped" row. No hold when Settings
    // itself never opened (the old openSettings gate): there is no
    // Settings window to work in, so the window just closes.
    if (isHeaded && !/^Could not open Settings/.test(change.reason)) {
      log("Settings khuli hui hai — mail change ke steps yahan se honge. Window band kar do to agla account chalega.");
      await waitForBrowserClosed(browser, { onLog: log, isStopped }).catch(() => "closed");
    }
    return {
      gmail,
      domainMail,
      signupGmail: gmail,
      createdAt,
      accessedAt,
      status: "created_needs_email_change",
      error: changeError,
      vpnLocation: workingLocation ? workingLocation.id : "",
    };
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    if (browser) {
      // Headed + failed (not a Stop): log the reason FIRST, so it is
      // visible in the terminal at once — the runner only logs its
      // FAILED line after this hold ends, so without this the window
      // sits open with no reason shown (2026-12-01: Hanzla had to
      // guess why muse8 failed). Then leave the window open for
      // inspection until it is closed by hand or the timeout hits;
      // headless failures close at once, as before.
      if (failure && isHeaded && !isStoppedError(failure) && !isCantCreateError(failure)) {
        log("FAILED: " + failure.message);
        const holdEnded = await waitForBrowserClosed(browser, { onLog: log, isStopped }).catch(() => "closed");
        // A Stop pressed during the hold ends the hold AND the run:
        // abort as stopped instead of reporting the original
        // failure (2026-12-01: the run sat in the headed hold after
        // a failure and the Stop button did nothing visible — the
        // hold ended but the failure still went down as FAILED and
        // the run only stopped at the next account, if at all).
        if (holdEnded === "stopped" || (isStopped && isStopped())) {
          // Close the window the hold left open for inspection
          // before aborting — otherwise the browser leaks after a
          // Stop (the close below is skipped when this throws).
          await browser.close().catch(() => {});
          throw stoppedError();
        }
      }
      await browser.close().catch(() => {});
    }
  }
}

module.exports = {
  createAccount,
  bypassWaitlist,
  openSettings,
  changeEmail,
  removeOldMail,
  findEmailInput,
  findCodeInput,
  findProfileForm,
  fillProfileForm,
  waitForProfileAdvance,
  checkCantCreatePopup,
  cantCreateError,
  isCantCreateError,
  RE_CANT_CREATE,
  waitForKnownState,
  waitForDisclosureAdvance,
  waitForExistingAccountAdvance,
  dismissDisclosure,
  dismissExistingAccount,
  randomProfile,
  FIRST_NAMES,
  LAST_NAMES,
  MONTH_NAMES,
  clickButtonMatching,
  submitFormForInput,
  waitForCodeInput,
  waitForPageSettled,
  waitForPageLoaded,
  waitForContinueReady,
  findContinueButton,
  findControlMatching,
  waitForStableEmailInput,
  waitForBrowserClosed,
  launchOptions,
  isHeadedEnv,
  HEADED_SLOW_MO_MS,
  HEADED_LEAVE_OPEN_TIMEOUT_MS,
  trimToAccess,
  classifyCreationPage,
  isStoppedError,
  sleepInterruptible,
  MUSE_BASE_URL,
  OTP_POLL_MAX_MS,
};

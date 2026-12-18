/**
 * creator.test.js — the signup submit must click the form's own
 * submit button, never a header "Log in" button, and the code-entry
 * wait must poll + retry instead of failing after one check.
 * (2026-12-01: all 4 accounts in a batch failed because the submit
 * clicked the header "Log in" button, so the code entry never
 * appeared — "Code entry not found after submitting the email".)
 *
 * The OTP cutoff must be captured BEFORE the email is submitted:
 * Muse sends the code at submit time, so a cutoff taken after the
 * code input appears is already later than the mail and the just-sent
 * code is filtered out as stale forever (2026-12-01: muse9 polled
 * the full 120s while the code sat in the inbox).
 *
 * No browser: a tiny in-memory fake page implements the Playwright
 * locator subset creator.js uses (locator/count/nth/first/innerText/
 * getAttribute/click/fill/press, plus evaluate for the page inventory).
 * createAccount is driven with a stubbed `playwright`
 * module (Module._load interception — the package is not installed
 * in this VM, and the stub works with or without it).
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const {
  createAccount,
  bypassWaitlist,
  openSettings,
  changeEmail,
  removeOldMail,
  findEmailInput,
  findCodeInput,
  findProfileForm,
  fillProfileForm,
  randomProfile,
  FIRST_NAMES,
  LAST_NAMES,
  MONTH_NAMES,
  submitFormForInput,
  waitForCodeInput,
  waitForProfileAdvance,
  waitForKnownState,
  waitForDisclosureAdvance,
  waitForExistingAccountAdvance,
  waitForPageLoaded,
  waitForContinueReady,
  waitForStableEmailInput,
  launchOptions,
  isHeadedEnv,
  waitForBrowserClosed,
  checkCantCreatePopup,
  cantCreateError,
  isCantCreateError,
  RE_CANT_CREATE,
  HEADED_SLOW_MO_MS,
  HEADED_LEAVE_OPEN_TIMEOUT_MS,
} = require("../lib/creator");
const { pickLatestOtp } = require("../lib/otp");

// ---------- tiny fake DOM ----------

class FakeEl {
  constructor({ tag = "div", attrs = {}, text = "", options = [], onClick = null, onEnter = null } = {}) {
    this.tag = String(tag).toLowerCase();
    this.attrs = { ...attrs };
    this.text = text;
    this.value = attrs.value || "";
    // <select> options (allowed values) + the chosen one.
    this.options = [...options];
    this.selectedValue = "";
    this.children = [];
    this.parent = null;
    this.onClick = onClick;
    this.onEnter = onEnter;
    this.clicked = 0;
    this.enterPressed = 0;
    // Visibility / enabled state for the Continue-button load
    // signal: a real button is visible + enabled once the page has
    // fully loaded; a test greys it out with enabled = false (or
    // visible = false) and flips it later to simulate the load
    // completing.
    this.visible = true;
    this.enabled = true;
  }
  get tagName() {
    return this.tag.toUpperCase();
  }
  get innerText() {
    return this.text;
  }
  getAttribute(name) {
    const v = this.attrs[String(name).toLowerCase()];
    return v === undefined ? null : v;
  }
  append(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...kids) {
    this.children = [];
    for (const k of kids) this.append(k);
  }
  click() {
    this.clicked++;
    if (this.onClick) this.onClick(this);
    // A real DOM click bubbles: clicking a label inside a row
    // also fires the row's handler (the Settings rows are divs
    // whose label is a nested span — 3 Dec 2026).
    if (this.parent) this.parent.click();
  }
  fill(v) {
    this.value = v;
  }
  // Playwright's selectOption matches by value or label; the fake
  // only knows the option values it was built with, and throws when
  // the value is not among them — like the real one.
  selectOption(v) {
    const val = typeof v === "string" ? v : (v && (v.value ?? v.label)) || "";
    if (this.options.length && !this.options.includes(val)) {
      throw new Error("No option with value or label: " + val);
    }
    this.selectedValue = val;
    this.value = val;
  }
  press(key) {
    if (key === "Enter") {
      this.enterPressed++;
      if (this.onEnter) this.onEnter(this);
    }
  }
  closest(tag) {
    let el = this.parent;
    while (el) {
      if (el.tag === tag) return el;
      el = el.parent;
    }
    return null;
  }
}

function parseAttr(raw) {
  const m = raw
    .trim()
    .match(/^([a-zA-Z-]+)\s*(\*?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))\s*(i)?$/);
  if (!m) return null;
  return {
    name: m[1].toLowerCase(),
    contains: m[2] === "*=",
    value: m[3] ?? m[4] ?? m[5] ?? "",
    ci: Boolean(m[6]),
  };
}

function matchesSimple(el, sel) {
  const s = sel.trim();
  const bracket = s.indexOf("[");
  let tag = "*";
  let attr = null;
  if (bracket === -1) {
    tag = s.toLowerCase();
  } else {
    tag = (s.slice(0, bracket).trim() || "*").toLowerCase();
    attr = parseAttr(s.slice(bracket + 1, s.lastIndexOf("]")));
    if (!attr) return false;
  }
  if (tag !== "*" && el.tag !== tag) return false;
  if (!attr) return true;
  const actual = el.getAttribute(attr.name);
  if (actual === null || actual === undefined) return false;
  const a = String(actual);
  if (attr.contains) {
    return attr.ci ? a.toLowerCase().includes(attr.value.toLowerCase()) : a.includes(attr.value);
  }
  return attr.ci ? a.toLowerCase() === attr.value.toLowerCase() : a === attr.value;
}

function walk(el, out) {
  for (const child of el.children) {
    out.push(child);
    walk(child, out);
  }
  return out;
}

function selectAll(root, selector) {
  const parts = String(selector)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  for (const el of walk(root, [])) {
    if (parts.some((p) => matchesSimple(el, p)) && !out.includes(el)) out.push(el);
  }
  return out;
}

class FakeLocator {
  constructor(page, els) {
    this._page = page;
    this._els = els;
  }
  async count() {
    // Tests can set page._closedErrorCalls = N to make the next N
    // count() calls throw the raw Playwright error a probe hits on
    // a page that is mid-navigation ("Target page, context or
    // browser has been closed") — the page itself stays alive, so
    // the flow must ride it out, not surface the raw error.
    if (this._page && this._page._closedErrorCalls > 0) {
      this._page._closedErrorCalls--;
      throw new Error("locator.count: Target page, context or browser has been closed");
    }
    return this._els.length;
  }
  nth(i) {
    return new FakeLocator(this._page, this._els[i] ? [this._els[i]] : []);
  }
  first() {
    return this.nth(0);
  }
  async innerText() {
    return this._els[0] ? this._els[0].innerText : "";
  }
  async getAttribute(name) {
    return this._els[0] ? this._els[0].getAttribute(name) : null;
  }
  async click() {
    if (this._els[0]) this._els[0].click();
  }
  // The Continue-button load signal: visible + enabled once the
  // page has fully loaded; a test greys the button out with
  // el.enabled = false (or el.visible = false). No element at all
  // is not visible / not enabled, like the real locator.
  async isVisible() {
    return this._els[0] ? this._els[0].visible !== false : false;
  }
  async isEnabled() {
    return this._els[0] ? this._els[0].enabled !== false : false;
  }
  async fill(v) {
    if (this._els[0]) this._els[0].fill(v);
  }
  async selectOption(v) {
    if (this._els[0]) this._els[0].selectOption(v);
  }
  async press(key) {
    if (this._els[0]) this._els[0].press(key);
  }
  async inputValue() {
    return this._els[0] ? this._els[0].value : "";
  }
  locator(sub) {
    if (typeof sub === "string" && sub.startsWith("xpath=ancestor::form")) {
      const form = this._els[0] ? this._els[0].closest("form") : null;
      return new FakeLocator(this._page, form ? [form] : []);
    }
    const out = [];
    for (const el of this._els) out.push(...selectAll(el, sub));
    return new FakeLocator(this._page, out);
  }
}

class FakePage {
  constructor(root, { url = "https://muse.ai/", bodyText = "" } = {}) {
    this._root = root;
    this._url = url;
    this._bodyText = bodyText;
    this.waitedStates = [];
    this.keyboard = { press: async () => {} };
  }
  url() {
    return this._url;
  }
  isClosed() {
    return Boolean(this._closed);
  }
  async waitForLoadState(state) {
    this.waitedStates.push(state);
  }
  setState(url, bodyText) {
    this._url = url;
    this._bodyText = bodyText;
  }
  async goto(url, options) {
    // options ({ timeout }) accepted and ignored — the fake never
    // times out on its own; the accountsCenterFlow goto override
    // simulates slow/late loads against options.timeout (PR #24).
    this._url = url;
  }
  // Tests may set page._onReload to swap the page state (the VPN
  // bypass reloads after connecting).
  async reload() {
    if (this._onReload) await this._onReload();
  }
  async title() {
    return "";
  }
  locator(sel) {
    return new FakeLocator(this, selectAll(this._root, sel));
  }
  async evaluate(fn, ...args) {
    // Tests may schedule a render (renderAfter): after N TEXT
    // evaluates the page flips to the given state — a
    // slow-rendering page after a VPN switch (spinner first,
    // content later). Inventory (querySelectorAll) evaluates do
    // not count, same as textPage.
    if (!String(fn).includes("querySelectorAll") && this._renderAfter != null) {
      this._textEvals = (this._textEvals || 0) + 1;
      if (this._textEvals >= this._renderAfter && this._renderTo) {
        this.setState(this._renderTo.url, this._renderTo.bodyText);
        this._renderAfter = null;
      }
    }
    // The helpers pass functions that read the global `document` —
    // give them this page's fake document for the duration.
    const prev = globalThis.document;
    globalThis.document = {
      querySelectorAll: (sel) => selectAll(this._root, sel),
      body: { innerText: this._bodyText },
    };
    try {
      return await fn(...args);
    } finally {
      if (prev === undefined) delete globalThis.document;
      else globalThis.document = prev;
    }
  }
  // Tests may schedule a render: after N text evaluates the page
  // flips to the given state (see evaluate above).
  renderAfter(evals, url, bodyText) {
    this._renderAfter = evals;
    this._renderTo = { url, bodyText };
    this._textEvals = 0;
  }
}

// ---------- page builders ----------

// The muse.ai shape from the live failure: a header "Log in" button
// (first in DOM order) + a form with the email input and a "Continue"
// submit button.
function loginPage({ continueType = "submit" } = {}) {
  const root = new FakeEl({ tag: "div" });
  const header = root.append(new FakeEl({ tag: "header" }));
  const headerLogin = header.append(new FakeEl({ tag: "button", text: "Log in" }));
  const form = root.append(new FakeEl({ tag: "form" }));
  const email = form.append(
    new FakeEl({ tag: "input", attrs: { type: "email", placeholder: "Mobile number or email" } })
  );
  const cont = form.append(new FakeEl({ tag: "button", attrs: { type: continueType }, text: "Continue" }));
  const page = new FakePage(root, { url: "https://muse.ai/", bodyText: "Log in Muse, AI that gets…" });
  return { page, root, headerLogin, form, email, cont };
}

function codeEl() {
  return new FakeEl({
    tag: "input",
    attrs: { inputmode: "numeric", maxlength: "6", placeholder: "Enter code" },
  });
}

const SUBMIT_RE = /continue|next|send( a)? code|get code/i;

// ---------- submitFormForInput ----------

test("submitFormForInput: clicks the form's Continue submit, not the header Log in", async () => {
  const { page, headerLogin, cont } = loginPage();
  const emailInput = await findEmailInput(page);
  assert.ok(emailInput, "email input found");
  const clicked = await submitFormForInput(page, emailInput, SUBMIT_RE);
  assert.equal(clicked, "Continue");
  assert.equal(cont.clicked, 1);
  assert.equal(headerLogin.clicked, 0);
});

test("submitFormForInput: a text-matching button inside the form is used when there is no submit-type button", async () => {
  const { page, cont } = loginPage({ continueType: "button" });
  const emailInput = await findEmailInput(page);
  const clicked = await submitFormForInput(page, emailInput, SUBMIT_RE);
  assert.equal(clicked, "Continue");
  assert.equal(cont.clicked, 1);
});

test("submitFormForInput: without a form it falls back to the page-wide text match, never Log in", async () => {
  const root = new FakeEl({ tag: "div" });
  const headerLogin = root.append(new FakeEl({ tag: "button", text: "Log in" }));
  const email = root.append(
    new FakeEl({ tag: "input", attrs: { type: "email", placeholder: "Mobile number or email" } })
  );
  const cont = root.append(new FakeEl({ tag: "button", attrs: { type: "button" }, text: "Continue" }));
  const page = new FakePage(root, { url: "https://muse.ai/" });
  const emailInput = await findEmailInput(page);
  const clicked = await submitFormForInput(page, emailInput, SUBMIT_RE);
  assert.equal(clicked, "Continue");
  assert.equal(cont.clicked, 1);
  assert.equal(headerLogin.clicked, 0);
});

test("submitFormForInput: with only a Log in button it presses Enter and never clicks Log in", async () => {
  const root = new FakeEl({ tag: "div" });
  const headerLogin = root.append(new FakeEl({ tag: "button", text: "Log in" }));
  const email = root.append(
    new FakeEl({ tag: "input", attrs: { type: "email", placeholder: "Mobile number or email" } })
  );
  const page = new FakePage(root, { url: "https://muse.ai/" });
  const emailInput = await findEmailInput(page);
  const clicked = await submitFormForInput(page, emailInput, SUBMIT_RE);
  assert.equal(clicked, "Enter");
  assert.equal(headerLogin.clicked, 0);
  assert.equal(email.enterPressed, 1);
});

test("submitFormForInput: the code form's own Verify submit is used", async () => {
  const root = new FakeEl({ tag: "div" });
  root.append(new FakeEl({ tag: "button", text: "Log in" }));
  const form = root.append(new FakeEl({ tag: "form" }));
  form.append(codeEl());
  const verify = form.append(new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Verify" }));
  const page = new FakePage(root, { url: "https://muse.ai/" });
  const found = await findCodeInput(page);
  assert.ok(found, "code input found");
  const clicked = await submitFormForInput(page, found.el, /confirm|verify|continue|submit/i);
  assert.equal(clicked, "Verify");
  assert.equal(verify.clicked, 1);
});

// ---------- waitForCodeInput ----------

test("waitForCodeInput: finds a code input that appears after the submit click (polls)", async () => {
  const { page, form, email, cont } = loginPage();
  const code = codeEl();
  // The form advances a moment after Continue is clicked.
  cont.onClick = () => {
    setTimeout(() => form.replaceChildren(code), 50);
  };
  const emailInput = await findEmailInput(page);
  const clicked = await submitFormForInput(page, emailInput, SUBMIT_RE);
  assert.equal(clicked, "Continue");
  const found = await waitForCodeInput(page, emailInput, {
    submittedLabel: clicked,
    timeoutMs: 1000,
    retryAfterMs: 5000,
    pollMs: 10,
  });
  assert.equal(found.kind, "single");
  assert.equal(email.enterPressed, 0, "no Enter retry needed when the form advances");
});

test("waitForCodeInput: presses Enter once when the email form is still showing, then finds the code input", async () => {
  const { page, form, email } = loginPage();
  const code = codeEl();
  // Continue does nothing; Enter in the email field advances the form.
  email.onEnter = () => {
    form.replaceChildren(code);
  };
  const emailInput = await findEmailInput(page);
  const clicked = await submitFormForInput(page, emailInput, SUBMIT_RE);
  const found = await waitForCodeInput(page, emailInput, {
    submittedLabel: clicked,
    timeoutMs: 1000,
    retryAfterMs: 50,
    pollMs: 10,
  });
  assert.equal(found.kind, "single");
  assert.equal(email.enterPressed, 1, "Enter pressed exactly once");
});

test("waitForCodeInput: throws naming the clicked button when the form never advances", async () => {
  const { page } = loginPage();
  const emailInput = await findEmailInput(page);
  const clicked = await submitFormForInput(page, emailInput, SUBMIT_RE);
  assert.equal(clicked, "Continue");
  await assert.rejects(
    () =>
      waitForCodeInput(page, emailInput, {
        submittedLabel: clicked,
        timeoutMs: 200,
        retryAfterMs: 50,
        pollMs: 10,
      }),
    (err) => {
      assert.match(err.message, /Continue/);
      assert.match(err.message, /never advanced/);
      assert.match(err.message, /muse\.ai/);
      // No fill happened in this test, so the field holds nothing.
      assert.match(err.message, /Email field still has a value: no/);
      return true;
    }
  );
});

test("waitForCodeInput: the timeout error reports the email value as present when the fill stuck", async () => {
  const { page } = loginPage();
  const emailInput = await findEmailInput(page);
  await emailInput.fill("muse9xxxx@devlink.bond");
  const clicked = await submitFormForInput(page, emailInput, SUBMIT_RE);
  assert.equal(clicked, "Continue");
  await assert.rejects(
    () =>
      waitForCodeInput(page, emailInput, {
        submittedLabel: clicked,
        timeoutMs: 200,
        retryAfterMs: 50,
        pollMs: 10,
      }),
    (err) => {
      assert.match(err.message, /never advanced/);
      assert.match(err.message, /Email field still has a value: yes/);
      return true;
    }
  );
});

test("waitForCodeInput: a submit that lands before hydration is re-clicked after hydration and finds the code input", async () => {
  const { page, form, email, cont } = loginPage();
  const code = codeEl();
  let clicks = 0;
  // The first click lands before hydration (does nothing); the
  // second click — after hydration — advances the form.
  cont.onClick = () => {
    clicks++;
    if (clicks >= 2) form.replaceChildren(code);
  };
  const emailInput = await findEmailInput(page);
  const clicked = await submitFormForInput(page, emailInput, SUBMIT_RE);
  assert.equal(clicked, "Continue");
  const found = await waitForCodeInput(page, emailInput, {
    submittedLabel: clicked,
    resubmit: () => submitFormForInput(page, emailInput, SUBMIT_RE),
    timeoutMs: 1000,
    retryAfterMs: 50,
    pollMs: 10,
  });
  assert.equal(found.kind, "single");
  assert.equal(clicks, 2, "submit clicked twice: once before hydration, once after");
  assert.equal(email.enterPressed, 0, "no Enter needed — the re-click already advanced the form");
});

test("waitForCodeInput: when the re-click does not advance the form, Enter is still pressed once", async () => {
  const { page, form, email } = loginPage();
  const code = codeEl();
  // The submit button does nothing at all; Enter in the email field advances the form.
  email.onEnter = () => {
    form.replaceChildren(code);
  };
  const emailInput = await findEmailInput(page);
  const clicked = await submitFormForInput(page, emailInput, SUBMIT_RE);
  assert.equal(clicked, "Continue");
  const found = await waitForCodeInput(page, emailInput, {
    submittedLabel: clicked,
    resubmit: () => submitFormForInput(page, emailInput, SUBMIT_RE),
    timeoutMs: 1000,
    retryAfterMs: 50,
    pollMs: 10,
  });
  assert.equal(found.kind, "single");
  assert.equal(email.enterPressed, 1, "Enter pressed exactly once");
});

test("waitForCodeInput: a page still loading (locator throws 'closed' mid-navigation) recovers and finds the code input", async () => {
  const { page, form, email, cont } = loginPage();
  const code = codeEl();
  cont.onClick = () => {
    setTimeout(() => form.replaceChildren(code), 10);
  };
  const emailInput = await findEmailInput(page);
  const clicked = await submitFormForInput(page, emailInput, SUBMIT_RE);
  assert.equal(clicked, "Continue");
  // The submit's navigation is still in flight on a slow net: the
  // first probes die with the raw "closed" error, then the page
  // lands and the input is there.
  page._closedErrorCalls = 2;
  const found = await waitForCodeInput(page, emailInput, {
    submittedLabel: clicked,
    timeoutMs: 5000,
    retryAfterMs: 4000,
    pollMs: 10,
    loadTimeoutMs: 1000,
  });
  assert.equal(found.kind, "single");
});

test("waitForCodeInput: a genuinely closed page fails with a clear message, not the raw locator error", async () => {
  const { page } = loginPage();
  const emailInput = await findEmailInput(page);
  // The browser/page is really gone: every probe throws, and the
  // page reports itself closed.
  page._closed = true;
  page._closedErrorCalls = 10;
  await assert.rejects(
    () =>
      waitForCodeInput(page, emailInput, {
        submittedLabel: "Continue",
        timeoutMs: 5000,
        retryAfterMs: 4000,
        pollMs: 10,
        loadTimeoutMs: 1000,
      }),
    (err) => {
      assert.match(err.message, /page closed/i);
      assert.doesNotMatch(err.message, /locator\.count/);
      return true;
    }
  );
});

// ---------- the "can't create right now" popup ----------

// A page showing Muse's refusal popup: the popup text in the body
// plus its OK button in the DOM.
function cantCreatePage() {
  const root = new FakeEl({ tag: "div" });
  const ok = root.append(new FakeEl({ tag: "button", text: "OK" }));
  const page = new FakePage(root, {
    url: "https://muse.ai/",
    bodyText: "You can't create an account right now\nPlease try again later.",
  });
  return { page, root, ok };
}

test("checkCantCreatePopup: no popup on the page returns false and clicks nothing", async () => {
  const { page } = loginPage();
  const logs = [];
  assert.equal(await checkCantCreatePopup(page, (m) => logs.push(m)), false);
  assert.deepEqual(logs, []);
});

test("checkCantCreatePopup: the refusal popup clicks OK and throws CANT_CREATE", async () => {
  const { page, ok } = cantCreatePage();
  const logs = [];
  await assert.rejects(
    () => checkCantCreatePopup(page, (m) => logs.push(m)),
    (err) => {
      assert.equal(err.code, "CANT_CREATE");
      assert.match(err.message, /can't be created right now/);
      assert.ok(isCantCreateError(err), "isCantCreateError recognises the code");
      return true;
    }
  );
  assert.equal(ok.clicked, 1, "OK was clicked once");
  assert.ok(
    logs.some((m) => /can't be created right now — OK clicked/.test(m)),
    "the dismissal was logged"
  );
});

test("cantCreateError: the refusal message matches the popup text", () => {
  assert.ok(RE_CANT_CREATE.test("You can't create an account right now"));
  assert.ok(RE_CANT_CREATE.test("You can’t create an account right now")); // curly apostrophe
  assert.ok(!RE_CANT_CREATE.test("Create your account"));
  // The live 22:19 PKT popup says "a new account" — the old regex
  // missed it entirely (it only matched "create an account").
  assert.ok(RE_CANT_CREATE.test("You can't create a new account right now."));
  assert.ok(RE_CANT_CREATE.test("You can’t create a new account right now.")); // curly apostrophe
  assert.ok(!RE_CANT_CREATE.test("You can't create a new account")); // no "right now"
});

test("createAccount: a 'can't create' popup after the submit fails the mail with CANT_CREATE", async () => {
  // Muse refuses this mail: the popup appears instead of the code
  // entry. The mail must fail with CANT_CREATE (the runner records
  // it failed and moves to the next mail) — never a 20s code-input
  // timeout, and the OTP provider must never be called.
  const { page, root, cont } = loginPage();
  const ok = root.append(new FakeEl({ tag: "button", text: "OK" }));
  cont.onClick = () => {
    page.setState("https://muse.ai/", "You can't create an account right now\nPlease try again later.");
  };
  const provider = async () => {
    throw new Error("OTP provider must not be called — the popup fails the mail first");
  };
  const restore = stubPlaywright(page);
  try {
    const logs = [];
    const started = Date.now();
    await assert.rejects(
      () => createAccount({ ...SIGNUP_OPTS, onLog: (m) => logs.push(m), otpProvider: provider }),
      (err) => {
        assert.equal(err.code, "CANT_CREATE");
        assert.match(err.message, /can't be created right now/);
        return true;
      }
    );
    assert.ok(Date.now() - started < 10000, "the popup fails fast, no 20s code-input wait");
    assert.equal(ok.clicked, 1, "OK was clicked once");
    assert.ok(logs.some((m) => /can't be created right now — OK clicked/.test(m)), "the dismissal was logged");
  } finally {
    restore();
  }
});

test("createAccount: a 'can't create' popup after the profile submit fails the mail with CANT_CREATE", async () => {
  // The live 1 Dec 22:19 PKT case, replayed: code accepted, profile
  // filled and submitted, then "You can't create a new account right
  // now." on the "Finish creating your account" page. The profile
  // poll must fail the mail at once — the live run sat on "Profile
  // form still showing — waiting…" (0s→16s) then the unknown poll
  // until Hanzla stopped it himself.
  const { page, root, prof, sentAt } = signupFlowWithProfile();
  let ok = null;
  prof.cont.onClick = () => {
    ok = root.append(new FakeEl({ tag: "button", text: "OK" }));
    page.setState("https://muse.ai/", PROFILE_TEXT + "\nYou can't create a new account right now.\nPlease try again later.");
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const logs = [];
    await assert.rejects(
      () =>
        createAccount({
          ...SIGNUP_OPTS,
          onLog: (m) => logs.push(m),
          otpProvider: provider,
          profilePollIntervalMs: 50,
          profilePollWindowMs: 200,
        }),
      (err) => {
        assert.equal(err.code, "CANT_CREATE");
        assert.match(err.message, /can't be created right now/);
        return true;
      }
    );
    assert.ok(FIRST_NAMES.includes(prof.first.value), "the profile was filled first — the popup came after the submit");
    assert.ok(ok && ok.clicked === 1, "OK was clicked once");
    assert.ok(
      !logs.some((m) => /Profile form still showing/.test(m)),
      "no 'still showing' wait lines: " + JSON.stringify(logs)
    );
    assert.ok(logs.some((m) => /can't be created right now — OK clicked/.test(m)), "the dismissal was logged");
  } finally {
    restore();
  }
});

// ---------- load wait + stable email input ----------

test("waitForPageLoaded: a loaded page returns at once after the load + settle states", async () => {
  const { page } = loginPage();
  const started = Date.now();
  await waitForPageLoaded(page, { loadTimeoutMs: 1000, settleTimeoutMs: 1000, extraMs: 0 });
  assert.ok(Date.now() - started < 500, "no fixed sleep on a loaded page");
  assert.deepEqual(page.waitedStates, ["load", "networkidle"]);
});

test("waitForStableEmailInput: returns an input that is still there a moment later", async () => {
  const { page } = loginPage();
  const found = await waitForStableEmailInput(page, { timeoutMs: 500, stableMs: 10 });
  assert.ok(found, "stable input returned");
});

test("waitForStableEmailInput: an input that vanishes before the second probe is not trusted", async () => {
  const { page, form } = loginPage();
  setTimeout(() => form.replaceChildren(), 5);
  const found = await waitForStableEmailInput(page, { timeoutMs: 300, stableMs: 30 });
  assert.equal(found, null, "a flashing input is not trusted");
});

// ---------- OTP cutoff: captured BEFORE the submit ----------

// Stub the `playwright` module createAccount requires lazily, so the
// whole signup flow runs against the fake page. Works whether or not
// the real package is installed (it is not, in this VM).
// `browser` is an optional fake Browser (see FakeBrowser) — the
// default is already "disconnected", so a headed failure never hangs
// a test on the leave-open wait.
function stubPlaywright(page, browser) {
  const fakeBrowser = browser || {
    newContext: async () => ({ newPage: async () => page }),
    close: async () => {},
    isConnected: () => false,
    on: () => {},
    off: () => {},
  };
  const fakeChromium = {
    launch: async () => fakeBrowser,
  };
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "playwright") return { chromium: fakeChromium };
    return origLoad.call(this, request, parent, isMain);
  };
  return () => {
    Module._load = origLoad;
  };
}

// A fake Playwright Browser: an EventEmitter with isConnected().
class FakeBrowser extends EventEmitter {
  constructor(page) {
    super();
    this._page = page;
    this._connected = true;
    this.closed = 0;
  }
  isConnected() {
    return this._connected;
  }
  disconnect() {
    this._connected = false;
    this.emit("disconnected");
  }
  async close() {
    this.closed++;
    this._connected = false;
  }
  async newContext() {
    return { newPage: async () => this._page };
  }
}

// A login page whose Continue click "sends" the OTP mail at click time
// and swaps the form to the code entry a moment later; Verify swaps
// the page to the chat. (The live shape: muse9's code arrived in the
// OTP inbox seconds after Continue, while the code input was
// still appearing.)
function signupFlow() {
  const { page, root, form, cont } = loginPage();
  let sentAt = null;
  const code = codeEl();
  const verify = new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Verify" });
  let settings = null;
  cont.onClick = () => {
    sentAt = Date.now();
    setTimeout(() => form.replaceChildren(code, verify), 50);
  };
  verify.onClick = () => {
    form.replaceChildren();
    settings = landOnChat(page, root);
  };
  return { page, root, settings: () => settings, sentAt: () => sentAt };
}

// The real provider's contract, reduced: apply the stale-code filter
// to one candidate mail and throw when nothing passes it. Records
// every call's inbox + address so tests can assert which inbox a
// step read from (signup = "creator"; the mail change reads the
// code from "otp", the forward inbox for the new mail).
function recordingProvider(seen, makeMail) {
  return async ({ inbox, address, after }) => {
    seen.push({ after: new Date(after), inbox, address });
    const found = pickLatestOtp([makeMail()], Number(new Date(after)));
    if (!found) throw new Error("No OTP arrived within 120s.");
    return found;
  };
}

const SIGNUP_OPTS = {
  gmail: "your-creation@gmail.com",
  domainMail: "muse9xxxx@devlink.bond",
  vpn: null,
  vpnLocations: [],
  onLog: () => {},
  isStopped: () => false,
  // Tests never burn the 60s production Continue cap: a page shape
  // with no Continue button at all (a Log-in entry button first)
  // waits at most 2s here, then carries on with the existing guards.
  continueTimeoutMs: 2000,
  // Tests never burn the 60s production Meta Account wait either:
  // every fake Settings panel has no Meta Account row, so a test
  // that reaches the chat waits at most 100ms here. The long waits
  // are covered by the changeEmail tests, which pass their own values.
  metaTimeoutMs: 100,
  stepTimeoutMs: 100,
};

test("createAccount: a code sent at submit time is picked (cutoff is before the submit)", async () => {
  const { page, sentAt } = signupFlow();
  const seen = [];
  const provider = recordingProvider(seen, () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, otpProvider: provider });
    // Signup completed (the code was accepted); Settings then opens
    // after the chat loads and the account stays on the creation
    // Gmail — the fake Settings has no Meta Account control, so
    // the automated change fails fast and the account stays on
    // the creation Gmail.
    assert.equal(row.status, "created_needs_email_change");
    assert.equal(row.gmail, "your-creation@gmail.com", "the account stays on the creation Gmail");
    assert.equal(row.signupGmail, "your-creation@gmail.com", "the signup Gmail is recorded on the row");
    assert.ok(row.createdAt, "createdAt recorded — the code was accepted");
    assert.equal(seen.length, 1, "OTP fetched once");
    assert.ok(
      seen[0].after.getTime() <= sentAt(),
      "cutoff (" + seen[0].after.toISOString() + ") predates the sent code"
    );
    assert.equal(seen[0].inbox, "creator", "the signup OTP comes from the creation Gmail's own inbox");
    assert.equal(seen[0].address, "your-creation@gmail.com", "the signup OTP search is to:<the Gmail used for this signup>");
    assert.ok(page.waitedStates.includes("networkidle"), "page settled (network idle) before the form was touched");
  } finally {
    restore();
  }
});

test("createAccount: a full run ends at created_needs_email_change with Settings open", async () => {
  // A full run must end with the account created on the creation
  // Gmail and Settings open: signup on the creation Gmail, chat
  // loads, then the open-Settings step runs (Settings → Accounts
  // Center) and the account stays on the creation Gmail — Hanzla
  // changes the mail in Settings himself, for now. The provider
  // records every call, so the signup OTP's inbox is visible too.
  const { page, root, form, cont } = loginPage();
  const code = codeEl();
  const verify = new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Verify" });
  let sentAt = null;
  let settings = null;
  cont.onClick = () => {
    sentAt = Date.now();
    setTimeout(() => form.replaceChildren(code, verify), 50);
  };
  verify.onClick = () => {
    form.replaceChildren();
    settings = landOnChat(page, root);
  };
  const calls = [];
  const provider = async (args) => {
    calls.push(args);
    const found = pickLatestOtp(
      [{ code: "399912", dateMs: sentAt + 50, from: "notification@email.meta.com", subject: "Use code 399912 to log in" }],
      Number(new Date(args.after))
    );
    if (!found) throw new Error("No OTP arrived within 120s.");
    return found;
  };
  const restore = stubPlaywright(page);
  try {
    const logs = [];
    const row = await createAccount({ ...SIGNUP_OPTS, onLog: (m) => logs.push(m), otpProvider: provider });
    assert.equal(row.status, "created_needs_email_change");
    assert.equal(row.domainMail, "muse9xxxx@devlink.bond");
    assert.equal(row.gmail, "your-creation@gmail.com", "the account stays on the creation Gmail");
    assert.equal(row.signupGmail, "your-creation@gmail.com", "the signup Gmail is recorded on the row");
    assert.ok(row.createdAt, "createdAt recorded — the code was accepted");
    assert.equal(settings.clicked, 1, "Settings was clicked — the open-Settings step runs after the chat loads");
    assert.ok(calls.length >= 1, "the signup OTP was fetched");
    assert.ok(calls.every((c) => c.inbox === "creator"), "the signup OTP comes from the creation Gmail's inbox");
    assert.ok(calls.every((c) => c.address === "your-creation@gmail.com"), "the signup OTP search is to:<the Gmail used for this signup>");
    assert.ok(
      logs.every((m) => !m.includes("399912")),
      "the OTP code value (399912) never appears in any log line — only 'OTP found' style lines"
    );
  } finally {
    restore();
  }
});

test("createAccount: a code from before the submit is still rejected (stale protection kept)", async () => {
  const { page } = signupFlow();
  const seen = [];
  const staleMs = Date.now() - 10 * 60 * 1000; // a previous account's code, 10 min ago
  const provider = recordingProvider(seen, () => ({
    code: "111111",
    dateMs: staleMs,
    from: "notification@email.meta.com",
    subject: "Use code 111111 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    await assert.rejects(
      () => createAccount({ ...SIGNUP_OPTS, otpProvider: provider }),
      (err) => {
        assert.match(err.message, /No OTP arrived within 120s/);
        return true;
      }
    );
    assert.equal(seen.length, 1);
    assert.ok(seen[0].after.getTime() > staleMs, "cutoff is after the stale code");
  } finally {
    restore();
  }
});

// ---------- settle wait + value-stick check ----------

test("createAccount: a form that hydrates while the page settles submits on the first click", async () => {
  const { page, root, form, cont } = loginPage();
  const code = codeEl();
  const verify = new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Verify" });
  let hydrated = false;
  // Hydration completes while the page settles (network idle).
  page.waitForLoadState = async (state) => {
    page.waitedStates.push(state);
    await new Promise((r) => setTimeout(r, 30));
    hydrated = true;
  };
  cont.onClick = () => {
    // Before hydration the click does nothing; after it, the form advances.
    if (hydrated) setTimeout(() => form.replaceChildren(code, verify), 10);
  };
  verify.onClick = () => {
    form.replaceChildren();
    landOnChat(page, root);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: Date.now(),
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, otpProvider: provider });
    assert.equal(row.status, "created_needs_email_change");
    assert.ok(row.createdAt, "createdAt recorded — the first click landed after hydration");
    assert.ok(page.waitedStates.includes("networkidle"));
  } finally {
    restore();
  }
});

test("createAccount: an email value that does not stick fails with a clear error", async () => {
  const { page, email } = loginPage();
  email.fill = () => {}; // the form swallows the value (not hydrated)
  const restore = stubPlaywright(page);
  try {
    await assert.rejects(
      () =>
        createAccount({
          ...SIGNUP_OPTS,
          otpProvider: async () => {
            throw new Error("must not be called");
          },
        }),
      (err) => {
        assert.match(err.message, /would not stay in the field/);
        return true;
      }
    );
  } finally {
    restore();
  }
});

// ---------- Continue button = the "page fully loaded" signal (Hanzla, 1 Dec 2026) ----------
// When muse.ai (re)loads, the Continue button is GREYED OUT while
// the page is loading and becomes VISIBLE once the page has fully,
// properly reloaded — that visible + enabled Continue button IS the
// load signal on his slow net, not network idle.

test("waitForContinueReady: a Continue button greyed out at first is waited for until it becomes enabled", async () => {
  const root = new FakeEl({ tag: "div" });
  const form = root.append(new FakeEl({ tag: "form" }));
  form.append(new FakeEl({ tag: "input", attrs: { type: "email", placeholder: "Mobile number or email" } }));
  const cont = form.append(new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Continue" }));
  cont.enabled = false; // greyed out while the page loads
  const page = new FakePage(root, { url: "https://muse.ai/", bodyText: "Log in" });
  let enabledAt = 0;
  setTimeout(() => {
    cont.enabled = true;
    enabledAt = Date.now();
  }, 60);
  const started = Date.now();
  const btn = await waitForContinueReady(page, { timeoutMs: 5000, pollMs: 10, isStopped: () => false });
  assert.ok(btn, "the button is returned once it is visible + enabled");
  assert.ok(enabledAt > 0, "the button did become enabled");
  assert.ok(Date.now() - started >= 50, "the wait held while the button was greyed out");
});

test("waitForContinueReady: a Continue button that never appears returns null after the timeout", async () => {
  // A page shape with no Continue button yet (a Log-in entry button
  // first) must NOT fail — the caller carries on with the existing
  // guards instead.
  const root = new FakeEl({ tag: "div" });
  root.append(new FakeEl({ tag: "button", text: "Log in" }));
  const page = new FakePage(root, { url: "https://muse.ai/", bodyText: "Log in" });
  const started = Date.now();
  const btn = await waitForContinueReady(page, { timeoutMs: 100, pollMs: 10, isStopped: () => false });
  assert.equal(btn, null, "no Continue button — the caller carries on with the existing guards");
  assert.ok(Date.now() - started >= 90, "waited the full timeout, not failed at once");
});

test("waitForContinueReady: a Continue button already visible + enabled returns at once", async () => {
  const { page } = loginPage();
  const started = Date.now();
  const btn = await waitForContinueReady(page, { timeoutMs: 5000, pollMs: 10, isStopped: () => false });
  assert.ok(btn, "the button is returned");
  assert.ok(Date.now() - started < 500, "the fast path is not slowed — no fixed sleep");
});

test("createAccount: a page still loading at open time is held before the submit until it loads", async () => {
  // Slow net (Hanzla, 1 Dec 2026): the log printed "Loaded: ..."
  // while the page was still loading, so the submit landed on a
  // half-loaded page and the first probe after it died with
  // "Target page, context or browser has been closed". The form
  // only renders once the load event arrives here — and the
  // Continue button is GREYED OUT (disabled) until the page has
  // fully, properly reloaded, which is the load signal: the Gmail
  // must only be entered once the button is visible + enabled.
  const root = new FakeEl({ tag: "div" });
  const form = root.append(new FakeEl({ tag: "form" }));
  const page = new FakePage(root, { url: "https://muse.ai/", bodyText: "Log in Muse, AI that gets…" });
  let loaded = false;
  let loadResolvedAt = 0;
  let enabledAt = 0;
  let fillAt = 0;
  page.waitForLoadState = async (state) => {
    page.waitedStates.push(state);
    if (state === "load" && !loaded) {
      loaded = true;
      await new Promise((r) => setTimeout(r, 60));
      const email = form.append(
        new FakeEl({ tag: "input", attrs: { type: "email", placeholder: "Mobile number or email" } })
      );
      const origFill = email.fill.bind(email);
      email.fill = (v) => {
        fillAt = Date.now();
        return origFill(v);
      };
      const code = codeEl();
      const verify = new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Verify" });
      const cont = form.append(new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Continue" }));
      // Greyed out while the page loads; becomes enabled only once
      // the page has fully, properly reloaded (Hanzla's signal).
      // The flip is 1200ms after the load event — after the load
      // wait's own 1s sleep — so the Continue wait, not the load
      // wait, is what holds the flow here.
      cont.enabled = false;
      setTimeout(() => {
        cont.enabled = true;
        enabledAt = Date.now();
      }, 1200);
      cont.onClick = () => {
        setTimeout(() => form.replaceChildren(code, verify), 10);
      };
      verify.onClick = () => {
        form.replaceChildren();
        landOnChat(page, root);
      };
      loadResolvedAt = Date.now();
    }
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: Date.now(),
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const logs = [];
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, onLog: (m) => logs.push(m), otpProvider: provider, stableMs: 10, stableTimeoutMs: 5000 });
    assert.equal(row.status, "created_needs_email_change");
    assert.ok(page.waitedStates.includes("load"), "the load event was waited for before touching the form");
    assert.ok(fillAt >= loadResolvedAt, "the Gmail was only entered after the page finished loading");
    assert.ok(enabledAt > 0 && fillAt >= enabledAt, "the Gmail was only entered after the Continue button became visible + enabled");
    assert.ok(logs.some((m) => /Continue button is visible/.test(m)), "the Continue-ready wait ran and saw the button become visible + enabled");
  } finally {
    restore();
  }
});

// ---------- headed mode ----------

test("launchOptions: headed gives a visible browser with slowMo; headless has no slowMo", async () => {
  const prev = process.env.CREATOR_HEADED;
  delete process.env.CREATOR_HEADED;
  try {
    const headed = launchOptions({ headed: true });
    assert.equal(headed.headless, false);
    assert.equal(headed.slowMo, HEADED_SLOW_MO_MS);
    const headless = launchOptions({ headed: false });
    assert.equal(headless.headless, true);
    assert.equal("slowMo" in headless, false, "headless runs stay exactly as fast as before");
    const def = launchOptions({});
    assert.equal(def.headless, true, "env unset + no flag = headless");
  } finally {
    if (prev === undefined) delete process.env.CREATOR_HEADED;
    else process.env.CREATOR_HEADED = prev;
  }
});

test("launchOptions: CREATOR_HEADED=1 is the env fallback when no flag is passed", async () => {
  const prev = process.env.CREATOR_HEADED;
  process.env.CREATOR_HEADED = "1";
  try {
    assert.equal(launchOptions({}).headless, false);
    assert.equal(launchOptions().headless, false);
    assert.equal(launchOptions({ headed: false }).headless, true, "an explicit false wins over env");
    assert.equal(isHeadedEnv(), true);
  } finally {
    if (prev === undefined) delete process.env.CREATOR_HEADED;
    else process.env.CREATOR_HEADED = prev;
  }
});

test("waitForBrowserClosed: returns at once when the browser is already disconnected", async () => {
  const b = new FakeBrowser(null);
  b.disconnect();
  const logs = [];
  await waitForBrowserClosed(b, { timeoutMs: 1000, onLog: (m) => logs.push(m) });
  assert.equal(logs.length, 0, "no leave-open line when already closed");
});

test("waitForBrowserClosed: waits until the window is closed, then resolves", async () => {
  const b = new FakeBrowser(null);
  const logs = [];
  const p = waitForBrowserClosed(b, { timeoutMs: 5000, onLog: (m) => logs.push(m) });
  assert.ok(logs.some((m) => /Browser left open/.test(m)), "the leave-open line is logged");
  setTimeout(() => b.disconnect(), 30);
  assert.equal(await p, "closed", "the wait reports why it ended");
  assert.equal(b.isConnected(), false);
});

test("waitForBrowserClosed: resolves on the timeout when the window stays open", async () => {
  const b = new FakeBrowser(null);
  const started = Date.now();
  assert.equal(await waitForBrowserClosed(b, { timeoutMs: 50 }), "timeout", "the wait reports why it ended");
  assert.ok(Date.now() - started < 2000, "resolved on the timeout");
  assert.equal(b.isConnected(), true, "still open — the caller closes it afterwards");
});

test("waitForBrowserClosed: a Stop ends the wait early", async () => {
  const b = new FakeBrowser(null);
  let stopped = false;
  const p = waitForBrowserClosed(b, { timeoutMs: 5000, isStopped: () => stopped });
  setTimeout(() => {
    stopped = true;
  }, 30);
  const started = Date.now();
  assert.equal(await p, "stopped", "the wait reports why it ended");
  assert.ok(Date.now() - started < 2000, "stop cut the wait short");
});

test("createAccount in headed mode: on failure the browser is left for inspection, then closed, and the error still propagates", async () => {
  const { page, email } = loginPage();
  email.fill = () => {}; // the value never sticks — fails before any submit
  const browser = new FakeBrowser(page);
  browser.disconnect(); // window already closed: the leave-open wait returns at once
  const restore = stubPlaywright(page, browser);
  try {
    await assert.rejects(
      () =>
        createAccount({
          ...SIGNUP_OPTS,
          headed: true,
          otpProvider: async () => {
            throw new Error("must not be called");
          },
        }),
      (err) => {
        assert.match(err.message, /would not stay in the field/);
        return true;
      }
    );
    assert.equal(browser.closed, 1, "browser closed after the (instant) leave-open wait");
  } finally {
    restore();
  }
});

test("createAccount in headed mode: a Stop pressed during the leave-open hold aborts the run as stopped, promptly", async () => {
  // The live 1 Dec 20:07 PKT case: after a failure the browser stayed
  // open, Hanzla closed the window by hand AND pressed Stop — and the
  // run still did not stop. The hold must end on Stop AND the run
  // must abort as stopped (not FAILED), with the browser closed.
  const { page, email } = loginPage();
  email.fill = () => {}; // the value never sticks — fails before any submit
  const browser = new FakeBrowser(page); // stays connected: the hold would wait the full 5 minutes
  let stopped = false;
  setTimeout(() => {
    stopped = true;
  }, 30);
  const restore = stubPlaywright(page, browser);
  try {
    const started = Date.now();
    await assert.rejects(
      () =>
        createAccount({
          ...SIGNUP_OPTS,
          headed: true,
          isStopped: () => stopped,
          otpProvider: async () => {
            throw new Error("must not be called");
          },
        }),
      (err) => {
        assert.equal(err.code, "STOPPED", "aborted as stopped, not failed: " + err.message);
        return true;
      }
    );
    assert.ok(Date.now() - started < 3000, "the hold aborted promptly on Stop instead of waiting 5 minutes");
    assert.equal(browser.closed, 1, "browser closed after the stopped hold");
  } finally {
    restore();
  }
});

test("HEADED_LEAVE_OPEN_TIMEOUT_MS is 5 minutes", () => {
  assert.equal(HEADED_LEAVE_OPEN_TIMEOUT_MS, 5 * 60 * 1000);
});

// ---------- profile form (first name, last name, date of birth) ----------
// (2026-12-01, Hanzla from his own manual signup: after the code,
// muse.ai asks for first name, last name and date-of-birth dropdowns
// BEFORE the waitlist — the script used to have no handling for it.)

const PROFILE_TEXT = "Tell us about yourself First name Last name Date of birth Continue";
const WAITLIST_TEXT = "You're on the waitlist. We'll let you know when you can join.";
// The real waitlist page from Hanzla's 1 Dec 2026 screenshot:
// heading + "not available in your country" text, at /access.
const LIVE_WAITLIST_TEXT =
  "Join the waitlist for Muse\nMuse isn't available in your country or region yet. We'll let you know when it's available to you.";
const CHAT_TEXT = "Ask Muse anything — new chat";
// The Settings view the chat's Settings control opens (General +
// Usage tabs — the same markers the panel's invite-claimed check
// looks for after opening Settings).
const SETTINGS_TEXT = "Settings\nGeneral\nUsage\nRedeem invite code";
// The real existing-account screen (1 Dec 19:17 PKT run).
const EXISTING_ACCOUNT_TEXT = [
  "Continue with your Meta Account",
  "We found a Meta Account associated with your info. You can use Muse with your existing account, or create a new one instead.",
  "muse9xxxx@devlink.bond",
  "1 profile will have access to Muse",
  "Continue",
  "Create new account",
].join("\n");
// Land on the chat AND put the chat's Settings control in the DOM:
// every fake chat has one (the live chat does). The open-Settings
// step clicks it after the chat loads — the engine only opens
// Settings, it never fills anything there.
function landOnChat(page, root) {
  const settings = new FakeEl({ tag: "button", text: "Settings" });
  settings.onClick = () => {
    // Settings opens the account settings page. The fake form below
    // is inert now — it only stays so the page still looks like the
    // live Settings view; the engine never touches it.
    page.setState("https://muse.ai/", SETTINGS_TEXT);
    const settingsForm = new FakeEl({ tag: "form" });
    settingsForm.append(new FakeEl({ tag: "input", attrs: { type: "email", name: "email" } }));
    settingsForm.append(new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Save" }));
    root.append(settingsForm);
  };
  root.append(settings);
  page.setState("https://muse.ai/", CHAT_TEXT);
  return settings;
}
// The real activation view from Hanzla's 20:46 run failure log
// (1 Dec 2026): the name-choice screen inside the logged-in chat —
// "What would you like to call me?" (Archer / Pip / Muse) — with
// the "Chats" sidebar, "Connected", and the Settings button.
const ACTIVATION_TEXT = [
  "Chats",
  "Open chat and side chats",
  "Invite",
  "Muse",
  "8:05 PM",
  "Hey Omar, I'm your personal agent, not just a regular assistant. I can help take things off your plate.",
  "What would you like to call me? You can always change this later.",
  "Archer",
  "Pip",
  "Muse",
  "Muse",
  "Connected",
  "2 scheduled tasks",
  "Agentic feature tour",
  "Dec 2,",
].join("\n");
// Same shape as landOnChat: the live activation view carries the
// chat's Settings button in the DOM — the email-change step clicks
// it and fills the settings email field, same as from the chat.
function landOnActivation(page, root) {
  const settings = new FakeEl({ tag: "button", text: "Settings" });
  settings.onClick = () => {
    page.setState("https://muse.ai/", SETTINGS_TEXT);
    const settingsForm = new FakeEl({ tag: "form" });
    settingsForm.append(new FakeEl({ tag: "input", attrs: { type: "email", name: "email" } }));
    settingsForm.append(new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Save" }));
    root.append(settingsForm);
  };
  root.append(settings);
  page.setState("https://muse.ai/", ACTIVATION_TEXT);
  return settings;
}
const DISCLOSURE_TEXT =
  "Get started with Muse Your personal AI agent Hand off tasks, from sorting your inbox to booking a reservation. " +
  "Muse keeps working while you get on with your day. You're in control Your agent can send messages, purchase, and act " +
  "in connected apps with your approval. Review its work, as mistakes can happen. By continuing, you agree to the Muse " +
  "Terms and Meta's AI Terms, which include important information about your rights and responsibilities. Learn more " +
  "about Muse's approach to privacy in the Muse Privacy Policy. Continue";

function ageOf(dob, nowMs = Date.now()) {
  const n = new Date(nowMs);
  let age = n.getFullYear() - dob.year;
  if (n.getMonth() + 1 < dob.month || (n.getMonth() + 1 === dob.month && n.getDate() < dob.day)) age--;
  return age;
}

function profileFormEl({ dobKind = "selects", monthOptions = null } = {}) {
  const form = new FakeEl({ tag: "form" });
  const first = form.append(
    new FakeEl({ tag: "input", attrs: { name: "firstName", placeholder: "First name", autocomplete: "given-name" } })
  );
  const last = form.append(
    new FakeEl({ tag: "input", attrs: { name: "lastName", placeholder: "Last name", autocomplete: "family-name" } })
  );
  let month, day, year;
  if (dobKind === "selects") {
    const years = [];
    for (let y = 1960; y <= 2008; y++) years.push(String(y));
    month = form.append(
      new FakeEl({
        tag: "select",
        attrs: { name: "birthMonth" },
        options: monthOptions || ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"],
      })
    );
    day = form.append(
      new FakeEl({
        tag: "select",
        attrs: { name: "birthDay" },
        options: Array.from({ length: 31 }, (_, i) => String(i + 1)),
      })
    );
    year = form.append(new FakeEl({ tag: "select", attrs: { name: "birthYear" }, options: years }));
  } else {
    month = form.append(new FakeEl({ tag: "input", attrs: { name: "birthMonth", placeholder: "Month" } }));
    day = form.append(new FakeEl({ tag: "input", attrs: { name: "birthDay", placeholder: "Day" } }));
    year = form.append(new FakeEl({ tag: "input", attrs: { name: "birthYear", placeholder: "Year" } }));
  }
  const cont = form.append(new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Continue" }));
  return { form, first, last, month, day, year, cont };
}

// A disclosure screen: a form with a single Continue button.
function disclosureFormEl() {
  const form = new FakeEl({ tag: "form" });
  const cont = form.append(new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Continue" }));
  return { form, cont };
}

// Signup with NO profile step: code accepted → straight to the
// waitlist. The profile step must be skipped entirely.
function signupFlowDirectWaitlist() {
  const { page, root, form, cont } = loginPage();
  let sentAt = null;
  const code = codeEl();
  const verify = new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Verify" });
  cont.onClick = () => {
    sentAt = Date.now();
    setTimeout(() => form.replaceChildren(code, verify), 50);
  };
  verify.onClick = () => {
    form.replaceChildren();
    page.setState("https://muse.ai/", WAITLIST_TEXT);
  };
  return { page, root, sentAt: () => sentAt };
}

// Signup where the code lands straight on the activation view —
// the live 20:46 run (Hanzla, 1 Dec 2026): no existing-account
// screen this time, just the name-choice chat right after the code.
// The old classifier called it unknown and the post-code poll
// burned the full 30s, then FAILED, while the chat (and its
// Settings button) was right there.
function signupFlowDirectActivation() {
  const { page, root, form, cont } = loginPage();
  let sentAt = null;
  const code = codeEl();
  const verify = new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Verify" });
  cont.onClick = () => {
    sentAt = Date.now();
    setTimeout(() => form.replaceChildren(code, verify), 50);
  };
  verify.onClick = () => {
    form.replaceChildren();
    landOnActivation(page, root);
  };
  return { page, root, sentAt: () => sentAt };
}

test("randomProfile: the date of birth is always 18–45 years old", () => {
  const nowMs = new Date(2026, 11, 1, 12).getTime(); // local noon, 1 Dec 2026
  for (const r of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 0.999]) {
    const p = randomProfile({ rng: () => r, nowMs });
    assert.ok(FIRST_NAMES.includes(p.firstName), "first name from the list");
    assert.ok(LAST_NAMES.includes(p.lastName), "last name from the list");
    const age = ageOf(p.dob, nowMs);
    assert.ok(age >= 18 && age <= 45, "age " + age + " for rng " + r + " (dob " + JSON.stringify(p.dob) + ")");
  }
});

test("randomProfile: deterministic with a fixed rng", () => {
  const nowMs = new Date(2026, 11, 1, 12).getTime();
  const p = randomProfile({ rng: () => 0, nowMs });
  assert.equal(p.firstName, FIRST_NAMES[0]);
  assert.equal(p.lastName, LAST_NAMES[0]);
  assert.deepEqual(p.dob, { day: 1, month: 12, year: 1981 });
});

test("findProfileForm: returns null when the form is not there", async () => {
  const { page } = loginPage();
  assert.equal(await findProfileForm(page), null);
});

test("fillProfileForm: fills names + DOB dropdowns and submits the form's Continue", async () => {
  const root = new FakeEl({ tag: "div" });
  const headerLogin = root.append(new FakeEl({ tag: "button", text: "Log in" }));
  const prof = profileFormEl();
  root.append(prof.form);
  const page = new FakePage(root, { url: "https://muse.ai/", bodyText: PROFILE_TEXT });
  const got = await fillProfileForm({ page, onLog: () => {}, isStopped: () => false });
  assert.ok(FIRST_NAMES.includes(got.firstName));
  assert.ok(LAST_NAMES.includes(got.lastName));
  assert.equal(prof.first.value, got.firstName);
  assert.equal(prof.last.value, got.lastName);
  assert.equal(prof.month.selectedValue, String(got.dob.month));
  assert.equal(prof.day.selectedValue, String(got.dob.day));
  assert.equal(prof.year.selectedValue, String(got.dob.year));
  assert.equal(prof.cont.clicked, 1, "the form's Continue was submitted");
  assert.equal(headerLogin.clicked, 0, "the header Log in button is never a submit");
  const age = ageOf(got.dob);
  assert.ok(age >= 18 && age <= 45, "filled DOB is 18–45 (age " + age + ")");
});

test("fillProfileForm: a month dropdown with month-name options falls back to the name", async () => {
  const root = new FakeEl({ tag: "div" });
  const prof = profileFormEl({ monthOptions: [...MONTH_NAMES] });
  root.append(prof.form);
  const page = new FakePage(root, { url: "https://muse.ai/", bodyText: PROFILE_TEXT });
  const got = await fillProfileForm({ page, onLog: () => {}, isStopped: () => false });
  assert.equal(prof.month.selectedValue, MONTH_NAMES[got.dob.month - 1]);
  assert.equal(prof.cont.clicked, 1);
});

test("fillProfileForm: text-input DOB fallback fills month/day/year inputs", async () => {
  const root = new FakeEl({ tag: "div" });
  const prof = profileFormEl({ dobKind: "inputs" });
  root.append(prof.form);
  const page = new FakePage(root, { url: "https://muse.ai/", bodyText: PROFILE_TEXT });
  const got = await fillProfileForm({ page, onLog: () => {}, isStopped: () => false });
  assert.equal(prof.month.value, String(got.dob.month));
  assert.equal(prof.day.value, String(got.dob.day));
  assert.equal(prof.year.value, String(got.dob.year));
  assert.equal(prof.cont.clicked, 1);
});

// Full signup flow with the profile step: login → code → profile →
// waitlist → VPN bypass (reload → chat) → Settings opens and the
// account stays on the creation Gmail (created_needs_email_change).
// profileSlowMs: delay the navigation away from the profile form
// after submit (simulates a slow navigation — the form stays
// showing for a while even though the submit went through).
// profileCreatingMs: the submit button reads "Creating account…"
// until the navigation lands (the live muse8 case — mid-submit,
// not stuck).
// profileUnknownMs: after the submit, the navigation passes through
// an empty mid-navigation page at https://muse.ai/ ("unknown") at
// this delay, before the waitlist arrives at /access at
// profileWaitlistMs (the live 1 Dec 14:27 case). profileUnknownStuck:
// the page stays "unknown" forever after the submit.
function signupFlowWithProfile({ profileStuck = false, profileSlowMs = 0, profileCreatingMs = 0, profileUnknownMs = 0, profileWaitlistMs = 0, profileUnknownStuck = false } = {}) {
  const { page, root, form, cont } = loginPage();
  let sentAt = null;
  const code = codeEl();
  const verify = new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Verify" });
  const prof = profileFormEl();
  cont.onClick = () => {
    sentAt = Date.now();
    setTimeout(() => form.replaceChildren(code, verify), 50);
  };
  verify.onClick = () => {
    // Code accepted → the profile form appears (before the waitlist).
    root.replaceChildren(prof.form);
    page.setState("https://muse.ai/", PROFILE_TEXT);
  };
  if (!profileStuck) {
    prof.cont.onClick = () => {
      if (profileCreatingMs) prof.cont.text = "Creating account…";
      if (profileUnknownMs) {
        // Mid-navigation "unknown": the page goes empty at
        // https://muse.ai/ (form gone, no text) before the waitlist
        // arrives at /access — or never, when stuck.
        setTimeout(() => {
          root.replaceChildren();
          page.setState("https://muse.ai/", "");
        }, profileUnknownMs);
        if (!profileUnknownStuck) {
          setTimeout(() => {
            page.setState("https://muse.ai/access", LIVE_WAITLIST_TEXT);
          }, profileWaitlistMs || profileUnknownMs + 400);
        }
      } else {
        setTimeout(() => {
          root.replaceChildren();
          page.setState("https://muse.ai/", WAITLIST_TEXT);
        }, profileSlowMs + profileCreatingMs);
      }
    };
  }
  return { page, root, prof, sentAt: () => sentAt };
}

// Code accepted → the page is still loading ("unknown") for a while,
// then the waitlist appears (or never, when stuck).
function signupFlowUnknownThenWaitlist({ unknownMs = 0, stuck = false } = {}) {
  const { page, root, form, cont } = loginPage();
  let sentAt = null;
  const code = codeEl();
  const verify = new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Verify" });
  cont.onClick = () => {
    sentAt = Date.now();
    setTimeout(() => form.replaceChildren(code, verify), 50);
  };
  verify.onClick = () => {
    form.replaceChildren();
    page.setState("https://muse.ai/", "Loading your account…");
    if (!stuck) {
      setTimeout(() => page.setState("https://muse.ai/", WAITLIST_TEXT), unknownMs);
    }
  };
  return { page, root, sentAt: () => sentAt };
}

test("createAccount: profile form after the code is filled, then the waitlist branch runs", async () => {
  const { page, root, prof, sentAt } = signupFlowWithProfile();
  let vpnConnects = 0;
  const vpn = {
    disconnect: async () => {},
    connect: async () => {
      vpnConnects++;
    },
  };
  // The VPN reload lands on the chat.
  page._onReload = async () => {
    landOnChat(page, root);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      vpn,
      vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
      otpProvider: provider,
    });
    // Profile was filled with a random 18+ identity…
    assert.ok(FIRST_NAMES.includes(prof.first.value), "first name filled from the list");
    assert.ok(LAST_NAMES.includes(prof.last.value), "last name filled from the list");
    assert.ok(prof.month.selectedValue, "month picked");
    assert.ok(prof.day.selectedValue, "day picked");
    assert.ok(prof.year.selectedValue, "year picked");
    assert.equal(prof.cont.clicked, 1, "profile submitted once");
    // …and the flow continued past the waitlist (VPN bypass ran)…
    assert.equal(vpnConnects, 1, "one VPN location tried");
    assert.ok(row.accessedAt, "chat reached after the bypass");
    assert.ok(row.createdAt, "createdAt recorded — the code was accepted");
    // …and the run ends here — Settings opens and the account stays
    // on the Gmail (created_needs_email_change).
    assert.equal(row.status, "created_needs_email_change");
  } finally {
    restore();
  }
});

test("createAccount: a profile form slow to navigate still continues to the waitlist (no false failure)", async () => {
  // The live muse8 case (2026-12-01): the submit went through but
  // the navigation was slow — the first snapshot still showed the
  // profile form. The poll must wait it out instead of failing.
  // The transition lands 3s after submit (after the 2s settle
  // sleep), so the first poll still sees the form.
  const { page, root, sentAt } = signupFlowWithProfile({ profileSlowMs: 3000 });
  const logs = [];
  let vpnConnects = 0;
  const vpn = {
    disconnect: async () => {},
    connect: async () => {
      vpnConnects++;
    },
  };
  // The VPN reload lands on the chat.
  page._onReload = async () => {
    landOnChat(page, root);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      onLog: (m) => logs.push(m),
      vpn,
      vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
      otpProvider: provider,
      profilePollIntervalMs: 50,
      profilePollWindowMs: 5000,
    });
    assert.ok(
      logs.some((m) => /Profile form still showing — waiting… \(\d+s\/\d+s\)/.test(m)),
      "the poll waited instead of failing on the first snapshot — and every re-snapshot is logged with elapsed/total"
    );
    assert.equal(vpnConnects, 1, "one VPN location tried");
    assert.ok(row.accessedAt, "chat reached after the bypass");
    assert.equal(row.status, "created_needs_email_change");
  } finally {
    restore();
  }
});

test("createAccount: a profile submit passing through 'unknown' still reaches the waitlist (no false failure)", async () => {
  // The live 1 Dec 14:27 case: after the profile submit the page
  // passed through an empty mid-navigation page at https://muse.ai/
  // ("unknown") and the waitlist only arrived seconds later at
  // /access — the old code failed on the stale unknown and the VPN
  // bypass never ran. The post-profile poll must wait for a known
  // state instead.
  // Timings: the 2s settle sleep ends ~2000ms after the submit, so
  // the profile poll first sees the form (with the "Creating
  // account…" button), then the empty page at 2100ms, then the
  // waitlist at 2500ms.
  const { page, root, sentAt } = signupFlowWithProfile({
    profileCreatingMs: 2100,
    profileUnknownMs: 2100,
    profileWaitlistMs: 2500,
  });
  const logs = [];
  let vpnConnects = 0;
  const vpn = {
    disconnect: async () => {},
    connect: async () => {
      vpnConnects++;
    },
  };
  // The VPN reload lands on the chat.
  page._onReload = async () => {
    landOnChat(page, root);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      onLog: (m) => logs.push(m),
      vpn,
      vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
      otpProvider: provider,
      profilePollIntervalMs: 50,
      profilePollWindowMs: 5000,
    });
    assert.ok(
      logs.some((m) => /Account is still being created — waiting… \(\d+s\/\d+s\)/.test(m)),
      "the profile poll saw the mid-submit form first: " + JSON.stringify(logs)
    );
    assert.ok(
      logs.some((m) => /After signup: unknown — waiting… \(\d+s\/\d+s\)/.test(m)),
      "the post-profile unknown wait ran instead of failing at once: " + JSON.stringify(logs)
    );
    assert.ok(
      logs.some((m) => /^After signup: waitlist — /.test(m)),
      "the waitlist was reached after the unknown cleared: " + JSON.stringify(logs)
    );
    assert.equal(vpnConnects, 1, "the VPN bypass ran instead of failing");
    assert.ok(row.accessedAt, "chat reached after the bypass");
    assert.equal(row.status, "created_needs_email_change");
  } finally {
    restore();
  }
});

test("createAccount: an 'unknown' page after the profile that never resolves still fails with the inventory", async () => {
  // The flip side of the fix: when the page stays unknown after the
  // profile submit, the run must still fail (with the inventory +
  // page text) once the window expires — never hang, never proceed.
  const { page, root, sentAt } = signupFlowWithProfile({
    profileUnknownMs: 100,
    profileUnknownStuck: true,
  });
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    await assert.rejects(
      () =>
        createAccount({
          ...SIGNUP_OPTS,
          vpn: { disconnect: async () => {}, connect: async () => {} },
          vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
          otpProvider: provider,
          // Small poll window so the test need not wait the 30s default.
          profilePollIntervalMs: 50,
          profilePollWindowMs: 200,
        }),
      (err) => {
        assert.match(err.message, /Signup did not reach the chat or the waitlist/);
        assert.doesNotMatch(err.message, /Profile step did not advance/, "the profile poll did not false-fail — it returned the unknown");
        assert.match(err.message, /Inputs:/, "error carries the page inventory");
        assert.match(err.message, /Page text:/, "error carries the page text");
        assert.match(err.message, /https:\/\/muse\.ai\//, "error names the page URL");
        return true;
      }
    );
  } finally {
    restore();
  }
});

test("createAccount: a profile form that does not advance fails with the profile error", async () => {
  const { page, root, sentAt } = signupFlowWithProfile({ profileStuck: true });
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    await assert.rejects(
      () =>
        createAccount({
          ...SIGNUP_OPTS,
          vpn: { disconnect: async () => {}, connect: async () => {} },
          vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
          otpProvider: provider,
          // Small poll window so the test need not wait the 30s default.
          profilePollIntervalMs: 50,
          profilePollWindowMs: 200,
        }),
      (err) => {
        assert.match(err.message, /Profile step did not advance/);
        assert.match(err.message, /firstName/, "inventory shows the profile fields");
        return true;
      }
    );
  } finally {
    restore();
  }
});

test("createAccount in headed mode: the failure reason is logged before the leave-open hold finishes", async () => {
  // The live muse8 case (2026-12-01): in headed mode the terminal
  // showed only "Browser left open…" — the reason only
  // appeared in the runner's FAILED line after the hold ended.
  // The FAILED line must print first, while the window is open.
  const { page, root, sentAt } = signupFlowWithProfile({ profileStuck: true });
  const logs = [];
  const browser = new FakeBrowser(page); // stays connected: the hold waits
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page, browser);
  let pending;
  try {
    pending = createAccount({
      ...SIGNUP_OPTS,
      headed: true,
      onLog: (m) => logs.push(m),
      vpn: { disconnect: async () => {}, connect: async () => {} },
      vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
      otpProvider: provider,
      profilePollIntervalMs: 50,
      profilePollWindowMs: 200,
    });
    // Wait for the FAILED line to appear while the hold is running.
    // (The OTP + code-acceptance phase takes ~9s before the profile
    // poll even starts, so the deadline must cover the whole flow —
    // a 10s deadline expired before the FAILED line at ~11s.)
    const deadline = Date.now() + 30000;
    while (!logs.some((m) => /^FAILED: Profile step did not advance/.test(m))) {
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const failedAt = logs.findIndex((m) => /^FAILED: Profile step did not advance/.test(m));
    const holdAt = logs.findIndex((m) => /Browser left open/.test(m));
    assert.ok(failedAt >= 0, "the failure reason was logged: " + JSON.stringify(logs));
    assert.ok(holdAt >= 0, "the leave-open hold line was logged");
    assert.ok(failedAt < holdAt, "the FAILED line came before the hold line");
    assert.equal(browser.closed, 0, "browser still open — the hold has not finished");
    // Now close the window: the hold ends and the error propagates.
    browser.disconnect();
    await assert.rejects(pending, (err) => {
      assert.match(err.message, /Profile step did not advance/);
      return true;
    });
    assert.equal(browser.closed, 1, "browser closed after the hold");
  } finally {
    // Never leave a headed hold hanging the file: if the flow is
    // still in the hold, close the window so the run can finish.
    if (browser.isConnected()) browser.disconnect();
    if (pending) await pending.catch(() => {});
    restore();
  }
});

// ---------- existing-account screen (retry on the same Gmail) ----------
// (2026-12-01, Hanzla from his own manual logins: on a retry with a
// Gmail that already has a Muse account, after the OTP no profile
// form appears — the page says the account already exists / is
// already linked to a Meta profile, with two buttons: Continue (use
// the existing account) and Create new account. The script must
// click Continue — NEVER "Create new account".)

// The screen's wording is Hanzla's description (no screenshot
// exists); the classifier needs "already" + "account" plus BOTH
// button labels.

function existingAccountFormEl() {
  const form = new FakeEl({ tag: "form" });
  const cont = form.append(new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Continue" }));
  const createNew = form.append(new FakeEl({ tag: "button", attrs: { type: "button" }, text: "Create new account" }));
  return { form, cont, createNew };
}

// Signup with NO profile step and an existing account: code accepted
// → the existing-account screen appears instead of the profile form.
function signupFlowExistingAccount() {
  const { page, root, form, cont } = loginPage();
  let sentAt = null;
  const code = codeEl();
  const verify = new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Verify" });
  const existing = existingAccountFormEl();
  cont.onClick = () => {
    sentAt = Date.now();
    setTimeout(() => form.replaceChildren(code, verify), 50);
  };
  verify.onClick = () => {
    root.replaceChildren(existing.form);
    page.setState("https://muse.ai/", EXISTING_ACCOUNT_TEXT);
  };
  // Continue lands on the waitlist. Create new account has no
  // onClick on purpose — if the script ever clicks it, its click
  // counter still proves it.
  existing.cont.onClick = () => {
    root.replaceChildren();
    page.setState("https://muse.ai/access", LIVE_WAITLIST_TEXT);
  };
  return { page, root, existing, sentAt: () => sentAt };
}

// ---------- disclosure screen (after the VPN reload) ----------
// (2026-12-01, Hanzla from the live run: after the VPN reload a
// disclosure appears — click Continue on it too.)

test("createAccount: a disclosure screen after the VPN reload is dismissed via Continue and the flow reaches the chat", async () => {
  const { page, root, sentAt } = signupFlowWithProfile();
  const logs = [];
  let vpnConnects = 0;
  const vpn = {
    disconnect: async () => {},
    connect: async () => {
      vpnConnects++;
    },
  };
  const disc = disclosureFormEl();
  // The VPN reload lands on the real disclosure page
  // (muse.ai/access/disclosure); its Continue lands on the chat.
  page._onReload = async () => {
    root.replaceChildren(disc.form);
    page.setState("https://muse.ai/access/disclosure", DISCLOSURE_TEXT);
  };
  disc.cont.onClick = () => {
    root.replaceChildren();
    landOnChat(page, root);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      onLog: (m) => logs.push(m),
      vpn,
      vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
      otpProvider: provider,
    });
    assert.equal(disc.cont.clicked, 1, "the disclosure Continue was clicked once");
    assert.ok(logs.some((m) => /Disclosure showing — continuing/.test(m)), "the disclosure was logged");
    assert.equal(vpnConnects, 1, "one VPN location tried");
    assert.ok(row.accessedAt, "chat reached after the disclosure");
    assert.equal(row.status, "created_needs_email_change");
  } finally {
    restore();
  }
});

test("createAccount: a disclosure that does not advance after Continue fails with the disclosure error", async () => {
  const { page, root, sentAt } = signupFlowWithProfile();
  const vpn = { disconnect: async () => {}, connect: async () => {} };
  const disc = disclosureFormEl();
  page._onReload = async () => {
    root.replaceChildren(disc.form);
    page.setState("https://muse.ai/access/disclosure", DISCLOSURE_TEXT);
  };
  // No onClick on Continue: the disclosure stays showing.
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    await assert.rejects(
      () =>
        createAccount({
          ...SIGNUP_OPTS,
          vpn,
          vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
          otpProvider: provider,
          // Fast poll settings: without them the stuck disclosure
          // waits out the full 30s default window.
          profilePollIntervalMs: 50,
          profilePollWindowMs: 200,
        }),
      (err) => {
        assert.match(err.message, /Disclosure did not advance/);
        assert.match(err.message, /Continue/, "inventory shows the disclosure Continue button");
        return true;
      }
    );
  } finally {
    restore();
  }
});

test("createAccount: an existing-account screen after the code clicks Continue, never Create new account", async () => {
  // The live retry case (Hanzla, 1 Dec 2026): the mail already
  // has an account, so after the OTP no profile form appears — the
  // page offers Continue (use the existing account) vs Create new
  // account. The script must click Continue and carry on to the
  // waitlist bypass.
  const { page, root, existing, sentAt } = signupFlowExistingAccount();
  const logs = [];
  let vpnConnects = 0;
  const vpn = {
    disconnect: async () => {},
    connect: async () => {
      vpnConnects++;
    },
  };
  // The VPN reload lands on the chat.
  let settings = null;
  page._onReload = async () => {
    settings = landOnChat(page, root);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      onLog: (m) => logs.push(m),
      vpn,
      vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
      otpProvider: provider,
    });
    assert.equal(existing.cont.clicked, 1, "Continue was clicked once");
    assert.equal(existing.createNew.clicked, 0, "Create new account was NEVER clicked");
    assert.ok(logs.some((m) => /Account already exists — continuing/.test(m)), "the existing-account screen was logged");
    assert.ok(!logs.some((m) => /Profile form is showing/.test(m)), "no profile form was filled — none appears on a retry");
    assert.equal(vpnConnects, 1, "the flow continued to the waitlist bypass");
    assert.ok(row.accessedAt, "chat reached after the bypass");
    // The retry reaches alive and Settings opens — with
    // NO disclosure anywhere in between (Hanzla, 1 Dec 2026: on an
    // already-created account there is no disclosure).
    assert.equal(settings.clicked, 1, "Settings was clicked on the retry path — the open-Settings step runs after the chat loads");
    assert.ok(logs.some((m) => /Settings opened/.test(m)), "Settings opened before the account was marked done");
    assert.ok(!logs.some((m) => /Disclosure/i.test(m)), "no disclosure on the retry path");
    assert.equal(row.status, "created_needs_email_change");
    assert.equal(row.gmail, "your-creation@gmail.com", "the account stays on the creation Gmail");
  } finally {
    restore();
  }
});

// ---------- already logged in: the chat is already loaded ----------

test("createAccount: the chat already loaded at open (Gmail already logged in) opens Settings only, status already_logged_in", async () => {
  // The live run, 2026-12-03 (account 1/100): muse.ai opened
  // straight into the chat — the creation Gmail already has an
  // account and is logged in. There is no signup form to fill, and
  // no new account is created, so the whole signup is skipped,
  // Settings is opened only, and the row says already_logged_in
  // with NO createdAt (never a fake one) — and no OTP is fetched.
  const { page, root } = loginPage();
  const settings = landOnChat(page, root);
  const logs = [];
  let otpCalls = 0;
  const provider = async () => {
    otpCalls++;
    throw new Error("OTP must not be fetched for an already-logged-in account");
  };
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, onLog: (m) => logs.push(m), otpProvider: provider });
    assert.equal(settings.clicked, 1, "Settings was clicked — the open-Settings step runs for the already-logged-in account");
    assert.ok(logs.some((m) => /Already logged in — the chat is loaded/.test(m)), "the already-logged-in path was logged");
    assert.ok(logs.some((m) => /Settings opened/.test(m)), "Settings opened");
    assert.equal(row.status, "already_logged_in");
    assert.equal(row.createdAt, null, "no createdAt — no new account was created");
    assert.ok(row.accessedAt, "accessedAt recorded");
    assert.equal(row.error, "");
    assert.equal(row.gmail, "your-creation@gmail.com", "the account stays on the creation Gmail");
    assert.equal(row.signupGmail, "your-creation@gmail.com");
    assert.equal(otpCalls, 0, "no OTP fetched — the signup never started");
  } finally {
    restore();
  }
});

test("createAccount: the chat loading right after the email submit opens Settings only, status already_logged_in", async () => {
  // The email is submitted and the chat loads instead of the code
  // entry: the Gmail already has an account. The signup is skipped
  // from here, Settings opens only, no OTP is fetched, no createdAt.
  const { page, root, form, cont } = loginPage();
  let settings = null;
  cont.onClick = () => {
    form.replaceChildren();
    settings = landOnChat(page, root);
  };
  const logs = [];
  let otpCalls = 0;
  const provider = async () => {
    otpCalls++;
    throw new Error("OTP must not be fetched for an already-logged-in account");
  };
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, onLog: (m) => logs.push(m), otpProvider: provider });
    assert.ok(settings, "the chat landed after the submit");
    assert.equal(settings.clicked, 1, "Settings was clicked");
    assert.ok(logs.some((m) => /Already logged in — the chat loaded after the email submit/.test(m)), "the already-logged-in path was logged");
    assert.equal(row.status, "already_logged_in");
    assert.equal(row.createdAt, null, "no createdAt — no new account was created");
    assert.ok(row.accessedAt, "accessedAt recorded");
    assert.equal(row.error, "");
    assert.equal(otpCalls, 0, "no OTP fetched — the code step never ran");
  } finally {
    restore();
  }
});

test("createAccount: the chat loading while the code entry is waited for opens Settings only, status already_logged_in", async () => {
  // Same already-logged-in outcome via the second site: the code
  // entry never appears, the chat lands mid-wait instead. The wait
  // times out (20s — waitForCodeInput's fixed timeout), the
  // re-snapshot sees the chat, and the signup is skipped the same
  // way: Settings only, no createdAt, no OTP.
  const { page, root, form, cont } = loginPage();
  let settings = null;
  cont.onClick = () => {
    setTimeout(() => {
      form.replaceChildren();
      settings = landOnChat(page, root);
    }, 1500);
  };
  const logs = [];
  let otpCalls = 0;
  const provider = async () => {
    otpCalls++;
    throw new Error("OTP must not be fetched for an already-logged-in account");
  };
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, onLog: (m) => logs.push(m), otpProvider: provider });
    assert.ok(settings, "the chat landed during the code-entry wait");
    assert.equal(settings.clicked, 1, "Settings was clicked");
    assert.ok(logs.some((m) => /Already logged in — the chat loaded while waiting for the code entry/.test(m)), "the already-logged-in path was logged");
    assert.equal(row.status, "already_logged_in");
    assert.equal(row.createdAt, null, "no createdAt — no new account was created");
    assert.ok(row.accessedAt, "accessedAt recorded");
    assert.equal(row.error, "");
    assert.equal(otpCalls, 0, "no OTP fetched — the code step never ran");
  } finally {
    restore();
  }
});

test("createAccount: an existing-account screen at open clicks Continue and, once the chat loads, opens Settings only", async () => {
  // muse.ai opens on the "account already exists" screen (no signup
  // form): Continue — never "Create new account" — and once the
  // chat loads, the signup is skipped the same way: Settings only,
  // status already_logged_in, no createdAt, no OTP.
  const { page, root } = loginPage();
  const existing = existingAccountFormEl();
  root.replaceChildren(existing.form);
  page.setState("https://muse.ai/", EXISTING_ACCOUNT_TEXT);
  let settings = null;
  existing.cont.onClick = () => {
    root.replaceChildren();
    settings = landOnChat(page, root);
  };
  const logs = [];
  let otpCalls = 0;
  const provider = async () => {
    otpCalls++;
    throw new Error("OTP must not be fetched for an already-logged-in account");
  };
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, onLog: (m) => logs.push(m), otpProvider: provider });
    assert.equal(existing.cont.clicked, 1, "Continue was clicked once");
    assert.equal(existing.createNew.clicked, 0, "Create new account was NEVER clicked");
    assert.ok(logs.some((m) => /Account already exists — continuing/.test(m)), "the existing-account screen was logged");
    assert.ok(settings, "the chat landed after Continue");
    assert.equal(settings.clicked, 1, "Settings was clicked");
    assert.equal(row.status, "already_logged_in");
    assert.equal(row.createdAt, null, "no createdAt — no new account was created");
    assert.ok(row.accessedAt, "accessedAt recorded");
    assert.equal(row.error, "");
    assert.equal(otpCalls, 0, "no OTP fetched — the signup never started");
  } finally {
    restore();
  }
});

test("createAccount: already logged in and already on the target mail skips Settings but still says already_logged_in, never created", async () => {
  // The same-mail skip must not swallow the already-logged-in
  // case: the account is already on the target mail, so Settings
  // is pointless — but the row must still say already_logged_in
  // (no new account was created), never "created".
  const { page, root } = loginPage();
  const settings = landOnChat(page, root);
  const logs = [];
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      domainMail: "your-creation@gmail.com",
      onLog: (m) => logs.push(m),
      otpProvider: async () => {
        throw new Error("OTP must not be fetched for an already-logged-in account");
      },
    });
    assert.ok(logs.some((m) => /already on the target mail/.test(m)), "the same-mail skip was logged");
    assert.equal(settings.clicked, 0, "Settings was not opened — nothing to change");
    assert.ok(!logs.some((m) => /Settings opened/.test(m)), "Settings was not opened");
    assert.equal(row.status, "already_logged_in", "never 'created' — no new account was created");
    assert.equal(row.createdAt, null, "no createdAt");
    assert.ok(row.accessedAt, "accessedAt recorded");
    assert.equal(row.error, "");
    assert.equal(row.gmail, "your-creation@gmail.com");
  } finally {
    restore();
  }
});

test("createAccount: after the code, the activation (name-choice) view is the logged-in chat — Settings opened, no 30s unknown poll", async () => {
  // The live 20:46 run (Hanzla, 1 Dec 2026): after the code the
  // page went straight to the activation view — no
  // existing-account screen, no profile form — and the old
  // classifier called it unknown, so the post-code poll burned the
  // full 30s and FAILED while the chat was right there. The view
  // must be recognized as alive at once, and the flow must open
  // Settings and mark the account created_needs_email_change —
  // never to the VPN bypass.
  const { page, root, sentAt } = signupFlowDirectActivation();
  const logs = [];
  const vpn = {
    disconnect: async () => {},
    connect: async () => {
      throw new Error("VPN must not be needed — the chat is already open");
    },
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      onLog: (m) => logs.push(m),
      vpn,
      vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
      otpProvider: provider,
    });
    assert.ok(!logs.some((m) => /After signup: unknown — waiting/.test(m)), "no 30s unknown poll — the activation view is recognized at once");
    assert.ok(logs.some((m) => /After signup: alive/.test(m)), "the activation view classified as alive");
    assert.ok(logs.some((m) => /Settings opened/.test(m)), "Settings opened after the activation view");
    assert.ok(row.accessedAt, "chat reached");
    assert.equal(row.status, "created_needs_email_change");
    assert.equal(row.gmail, "your-creation@gmail.com", "the account stays on the creation Gmail");
  } finally {
    restore();
  }
});

test("createAccount: an existing-account screen that does not advance after Continue fails with the existing-account error", async () => {
  const { page, root, existing, sentAt } = signupFlowExistingAccount();
  // No onClick on Continue: the screen stays showing.
  existing.cont.onClick = null;
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    await assert.rejects(
      () =>
        createAccount({
          ...SIGNUP_OPTS,
          vpn: { disconnect: async () => {}, connect: async () => {} },
          vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
          otpProvider: provider,
        }),
      (err) => {
        assert.match(err.message, /Account already exists and did not advance/);
        assert.match(err.message, /Create new account/, "inventory shows both buttons");
        return true;
      }
    );
  } finally {
    restore();
  }
});

test("createAccount: no profile form after the code goes straight to the waitlist (profile step skipped)", async () => {
  // The profile step stays CONDITIONAL: when the page goes straight
  // to the waitlist, no profile form is ever waited for and the
  // flow goes straight to the VPN bypass.
  const { page, root, sentAt } = signupFlowDirectWaitlist();
  const logs = [];
  let vpnConnects = 0;
  const vpn = {
    disconnect: async () => {},
    connect: async () => {
      vpnConnects++;
    },
  };
  page._onReload = async () => {
    landOnChat(page, root);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      onLog: (m) => logs.push(m),
      vpn,
      vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
      otpProvider: provider,
    });
    assert.ok(!logs.some((m) => /Profile form is showing/.test(m)), "the profile step never ran");
    assert.equal(vpnConnects, 1, "went straight to the VPN bypass");
    assert.ok(row.accessedAt, "chat reached after the bypass");
    assert.equal(row.status, "created_needs_email_change");
  } finally {
    restore();
  }
});

test("createAccount: a profile submit still showing 'Creating account…' waits instead of failing", async () => {
  // The live muse8 case (2026-12-01): the submit button read
  // "Creating account…" when the snapshot ran — mid-submit, not stuck.
  const { page, root, prof, sentAt } = signupFlowWithProfile({ profileCreatingMs: 3000 });
  const logs = [];
  let vpnConnects = 0;
  const vpn = {
    disconnect: async () => {},
    connect: async () => {
      vpnConnects++;
    },
  };
  page._onReload = async () => {
    landOnChat(page, root);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      onLog: (m) => logs.push(m),
      vpn,
      vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
      otpProvider: provider,
      profilePollIntervalMs: 50,
      profilePollWindowMs: 5000,
    });
    assert.ok(
      logs.some((m) => /Account is still being created — waiting… \(\d+s\/\d+s\)/.test(m)),
      "the poll waited out the mid-submit state"
    );
    assert.equal(prof.cont.clicked, 1, "profile submitted once");
    assert.equal(vpnConnects, 1, "one VPN location tried");
    assert.ok(row.accessedAt, "chat reached after the bypass");
    assert.equal(row.status, "created_needs_email_change");
  } finally {
    restore();
  }
});

test("createAccount: an 'unknown' page right after the code waits, then continues to the waitlist", async () => {
  // The live muse9 case (2026-12-01): "unknown" right after the code
  // with no profile form — the page had simply not settled yet.
  // Waitlist after 7s — after the ~5s code-acceptance phase, so the first
  // post-code snapshot sees "unknown" and the poll must run.
  const { page, root, sentAt } = signupFlowUnknownThenWaitlist({ unknownMs: 7000 });
  const logs = [];
  let vpnConnects = 0;
  const vpn = {
    disconnect: async () => {},
    connect: async () => {
      vpnConnects++;
    },
  };
  page._onReload = async () => {
    landOnChat(page, root);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      onLog: (m) => logs.push(m),
      vpn,
      vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
      otpProvider: provider,
      profilePollIntervalMs: 50,
      profilePollWindowMs: 5000,
    });
    assert.ok(
      logs.some((m) => /After signup: unknown — waiting… \(\d+s\/\d+s\)/.test(m)),
      "the poll waited for the page to settle"
    );
    assert.equal(vpnConnects, 1, "one VPN location tried");
    assert.ok(row.accessedAt, "chat reached after the bypass");
    assert.equal(row.status, "created_needs_email_change");
  } finally {
    restore();
  }
});

test("createAccount: an 'unknown' page that never resolves fails with the inventory + page text", async () => {
  const { page, sentAt } = signupFlowUnknownThenWaitlist({ stuck: true });
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    await assert.rejects(
      () =>
        createAccount({
          ...SIGNUP_OPTS,
          vpn: { disconnect: async () => {}, connect: async () => {} },
          vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
          otpProvider: provider,
          profilePollIntervalMs: 50,
          profilePollWindowMs: 200,
        }),
      (err) => {
        assert.match(err.message, /Signup did not reach the chat or the waitlist/);
        assert.match(err.message, /Inputs:/, "error carries the page inventory");
        assert.match(err.message, /Page text:/, "error carries the page text");
        assert.match(err.message, /Loading your account/, "page text shows the mystery screen");
        return true;
      }
    );
  } finally {
    restore();
  }
});

// ---------- poll logging: every re-snapshot prints (2026-12-01 "print every log line") ----------

// Minimal fake page for the poll helpers: pageSnapshot only needs
// url()/title()/evaluate() returning the page text, pageInventory
// uses the same evaluate() with a querySelectorAll function.
function textPage(texts, buttons, url) {
  let snap = 0;
  return {
    url: () => url || "https://muse.ai/",
    title: async () => "",
    evaluate: async (fn) => {
      if (String(fn).includes("querySelectorAll")) {
        return { inputs: [], buttons: buttons || [] };
      }
      return texts[Math.min(snap++, texts.length - 1)];
    },
  };
}

test("waitForProfileAdvance: every re-snapshot is logged with elapsed/total", async () => {
  const logs = [];
  const page = textPage([
    "First name Last name Date of birth",
    "First name Last name Date of birth",
    "Join the waitlist",
  ]);
  const state = await waitForProfileAdvance({
    page,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    intervalMs: 10,
    windowMs: 1000,
  });
  assert.equal(state.state, "waitlist", "the poll returns the first non-profile state");
  const waiting = logs.filter((m) => /Profile form still showing — waiting… \(\d+s\/\d+s\)/.test(m));
  assert.equal(waiting.length, 2, "one log line per re-snapshot that still shows the form: " + JSON.stringify(logs));
});

test("waitForProfileAdvance: a 'Creating…' submit button logs that the account is still being created", async () => {
  const logs = [];
  const page = textPage(
    [
      "First name Last name Date of birth",
      "First name Last name Date of birth",
      "Join the waitlist",
    ],
    ["button|submit|||Creating account…"]
  );
  const state = await waitForProfileAdvance({
    page,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    intervalMs: 10,
    windowMs: 1000,
  });
  assert.equal(state.state, "waitlist");
  assert.ok(
    logs.some((m) => /Account is still being created — waiting… \(\d+s\/\d+s\)/.test(m)),
    "mid-submit wording with elapsed/total: " + JSON.stringify(logs)
  );
});

test("waitForKnownState: every re-snapshot is logged with elapsed/total", async () => {
  const logs = [];
  const page = textPage(["Loading…", "Loading…", "Join the waitlist"]);
  const state = await waitForKnownState({
    page,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    intervalMs: 10,
    windowMs: 1000,
  });
  assert.equal(state.state, "waitlist", "the poll returns the first known state");
  const waiting = logs.filter((m) => /After signup: unknown — waiting… \(\d+s\/\d+s\)/.test(m));
  assert.equal(waiting.length, 2, "one log line per re-snapshot that is still unknown: " + JSON.stringify(logs));
});

test("waitForKnownState: the post-code poll recognises the real existing-account screen", async () => {
  // The 1 Dec 19:17 PKT run polled "After signup: unknown" for 30s
  // and failed while this screen was showing — the f63b041 detector
  // required "already" and never fired. The poll re-classifies every
  // snapshot, so once the detector matches, the poll must return the
  // screen instead of "unknown".
  const page = textPage([
    "Loading…",
    [
      "Continue with your Meta Account",
      "We found a Meta Account associated with your info. You can use Muse with your existing account, or create a new one instead.",
      "muse9xxxx@devlink.bond",
      "1 profile will have access to Muse",
      "Continue",
      "Create new account",
    ].join("\n"),
  ]);
  const started = Date.now();
  const state = await waitForKnownState({
    page,
    onLog: () => {},
    isStopped: () => false,
    intervalMs: 10,
    windowMs: 1000,
  });
  assert.equal(state.state, "existing_account");
  // The 2s poll (was 5s) resolves on the first re-snapshot instead
  // of waiting out the window — the 19:17 run burned 30s here.
  assert.ok(Date.now() - started < 1000, "resolves fast on the first re-snapshot");
});

// ---------- disclosure + existing-account settle polls (2026-12-01) ----------
// The 20:05 live run: the disclosure Continue click registered
// ("Continuing…") but the script failed ~1s later on a single
// snapshot — a false negative (the chat loaded on its own ~2 min
// later). Both dismiss paths now poll the same way the profile
// step does.

test("waitForDisclosureAdvance: a 'Continuing…' button waits instead of failing", async () => {
  const logs = [];
  const page = textPage(
    [DISCLOSURE_TEXT, DISCLOSURE_TEXT, CHAT_TEXT],
    ["button|Settings", "button|Continuing…"]
  );
  const state = await waitForDisclosureAdvance({
    page,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    intervalMs: 10,
    windowMs: 1000,
  });
  assert.equal(state.state, "alive", "the poll returns the chat once the disclosure clears");
  assert.ok(
    logs.some((m) => /Disclosure is continuing — waiting… \(\d+s\/\d+s\)/.test(m)),
    "a Continuing… button logs that the page is working, not failing: " + JSON.stringify(logs)
  );
});

test("waitForDisclosureAdvance: a disclosure that never advances fails only after the full window", async () => {
  const logs = [];
  const page = textPage(
    [DISCLOSURE_TEXT, DISCLOSURE_TEXT, DISCLOSURE_TEXT],
    ["button|Settings", "button|Continue"]
  );
  const started = Date.now();
  await assert.rejects(
    () =>
      waitForDisclosureAdvance({
        page,
        onLog: (m) => logs.push(m),
        isStopped: () => false,
        intervalMs: 10,
        windowMs: 100,
      }),
    (err) => {
      assert.match(err.message, /Disclosure did not advance/);
      return true;
    }
  );
  assert.ok(Date.now() - started >= 90, "failed only after the window, not on the first snapshot");
  assert.ok(
    logs.some((m) => /Disclosure still showing — waiting… \(\d+s\/\d+s\)/.test(m)),
    "the poll waited instead of failing at once: " + JSON.stringify(logs)
  );
});

test("waitForDisclosureAdvance: a blank page after the click waits for the render instead of failing", async () => {
  // Live 5 Dec 2026: after the disclosure click the app lands on
  // ?activation_view=setup showing a spinner first — the old code
  // returned "unknown" on the first blank snapshot and the bypass
  // burned the next VPN location. The blank snapshots must wait
  // for the render, not fail at once.
  const logs = [];
  const page = textPage(["", "", ACTIVATION_TEXT], [], "https://muse.ai/?activation_view=setup");
  const state = await waitForDisclosureAdvance({
    page,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    intervalMs: 10,
    windowMs: 1000,
  });
  assert.equal(state.state, "alive", "the activation view rendered after the spinner");
  assert.ok(
    logs.some((m) => /Page still loading — waiting for it to render… \(\d+s\/\d+s\)/.test(m)),
    "the blank snapshots waited, they did not fail at once: " + JSON.stringify(logs)
  );
});

test("waitForDisclosureAdvance: a blank page for the whole window returns unknown, never a fake success", async () => {
  const logs = [];
  const page = textPage(["", "", ""], [], "https://muse.ai/?activation_view=setup");
  const started = Date.now();
  const state = await waitForDisclosureAdvance({
    page,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    intervalMs: 10,
    windowMs: 100,
  });
  assert.equal(state.state, "unknown", "blank for the whole window is still a failure, not a success");
  assert.ok(Date.now() - started >= 90, "waited the window, did not fail at once");
  assert.ok(
    logs.some((m) => /Page still loading — waiting for it to render/.test(m)),
    "the wait was logged: " + JSON.stringify(logs)
  );
});

test("waitForExistingAccountAdvance: a slow advance succeeds", async () => {
  const logs = [];
  const page = textPage(
    [EXISTING_ACCOUNT_TEXT, EXISTING_ACCOUNT_TEXT, CHAT_TEXT],
    ["button|Continue", "button|Create new account"]
  );
  const state = await waitForExistingAccountAdvance({
    page,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    intervalMs: 10,
    windowMs: 1000,
  });
  assert.equal(state.state, "alive", "the poll returns the chat once the screen clears");
  assert.ok(
    logs.some((m) => /Existing-account screen still showing — waiting… \(\d+s\/\d+s\)/.test(m)),
    "the poll waited instead of failing at once: " + JSON.stringify(logs)
  );
});

test("waitForExistingAccountAdvance: a screen that never advances fails only after the full window", async () => {
  const logs = [];
  const page = textPage(
    [EXISTING_ACCOUNT_TEXT, EXISTING_ACCOUNT_TEXT, EXISTING_ACCOUNT_TEXT],
    ["button|Continue", "button|Create new account"]
  );
  const started = Date.now();
  await assert.rejects(
    () =>
      waitForExistingAccountAdvance({
        page,
        onLog: (m) => logs.push(m),
        isStopped: () => false,
        intervalMs: 10,
        windowMs: 100,
      }),
    (err) => {
      assert.match(err.message, /Account already exists and did not advance/);
      return true;
    }
  );
  assert.ok(Date.now() - started >= 90, "failed only after the window, not on the first snapshot");
  assert.ok(
    logs.some((m) => /Existing-account screen still showing — waiting… \(\d+s\/\d+s\)/.test(m)),
    "the poll waited instead of failing at once: " + JSON.stringify(logs)
  );
});

// ---------- the refusal popup in the settle polls ----------
// The live 1 Dec 22:19 PKT run: the popup appeared on the profile
// page after Confirm, and the profile poll sat on "Profile form
// still showing — waiting…" (0s→16s) then the unknown poll, until
// Hanzla stopped the run. Every settle poll now checks for the
// popup on each iteration and fails the mail with CANT_CREATE at
// once — no window burned, no headed hold.

// A page whose body text is the given screen PLUS the refusal
// popup, with its OK button in the DOM.
function popupPage(bodyText) {
  const root = new FakeEl({ tag: "div" });
  const ok = root.append(new FakeEl({ tag: "button", text: "OK" }));
  const page = new FakePage(root, { url: "https://muse.ai/", bodyText });
  return { page, root, ok };
}

const CANT_CREATE_TEXT = "You can't create a new account right now.\nPlease try again later.";

test("waitForProfileAdvance: a 'can't create' popup fails the mail with CANT_CREATE, no 30s wait", async () => {
  const { page, ok } = popupPage(PROFILE_TEXT + "\n" + CANT_CREATE_TEXT);
  const logs = [];
  const started = Date.now();
  await assert.rejects(
    () =>
      waitForProfileAdvance({
        page,
        onLog: (m) => logs.push(m),
        isStopped: () => false,
        intervalMs: 10,
        windowMs: 30000,
      }),
    (err) => {
      assert.equal(err.code, "CANT_CREATE");
      return true;
    }
  );
  assert.ok(Date.now() - started < 5000, "fails on the first iteration, not after the window");
  assert.equal(ok.clicked, 1, "OK was clicked once");
  assert.ok(
    !logs.some((m) => /Profile form still showing/.test(m)),
    "no 'still showing' lines — the live run burned 0s→16s on them: " + JSON.stringify(logs)
  );
});

test("waitForKnownState: a 'can't create' popup fails the mail with CANT_CREATE, no 30s wait", async () => {
  const { page, ok } = popupPage("Loading…\n" + CANT_CREATE_TEXT);
  const started = Date.now();
  await assert.rejects(
    () =>
      waitForKnownState({
        page,
        onLog: () => {},
        isStopped: () => false,
        intervalMs: 10,
        windowMs: 30000,
      }),
    (err) => {
      assert.equal(err.code, "CANT_CREATE");
      return true;
    }
  );
  assert.ok(Date.now() - started < 5000, "fails on the first iteration, not after the window");
  assert.equal(ok.clicked, 1, "OK was clicked once");
});

test("waitForDisclosureAdvance: a 'can't create' popup fails the mail with CANT_CREATE, no 30s wait", async () => {
  const { page, ok } = popupPage(DISCLOSURE_TEXT + "\n" + CANT_CREATE_TEXT);
  const started = Date.now();
  await assert.rejects(
    () =>
      waitForDisclosureAdvance({
        page,
        onLog: () => {},
        isStopped: () => false,
        intervalMs: 10,
        windowMs: 30000,
      }),
    (err) => {
      assert.equal(err.code, "CANT_CREATE");
      return true;
    }
  );
  assert.ok(Date.now() - started < 5000, "fails on the first iteration, not after the window");
  assert.equal(ok.clicked, 1, "OK was clicked once");
});

test("waitForExistingAccountAdvance: a 'can't create' popup fails the mail with CANT_CREATE, no 30s wait", async () => {
  const { page, ok } = popupPage(EXISTING_ACCOUNT_TEXT + "\n" + CANT_CREATE_TEXT);
  const started = Date.now();
  await assert.rejects(
    () =>
      waitForExistingAccountAdvance({
        page,
        onLog: () => {},
        isStopped: () => false,
        intervalMs: 10,
        windowMs: 30000,
      }),
    (err) => {
      assert.equal(err.code, "CANT_CREATE");
      return true;
    }
  );
  assert.ok(Date.now() - started < 5000, "fails on the first iteration, not after the window");
  assert.equal(ok.clicked, 1, "OK was clicked once");
});

// ---------- VPN: connects ONLY at the waitlist bypass ----------
// The "connect the VPN at start" feature was removed 2 Dec 2026:
// the VPN is disconnected at the start of every account and connects
// only when the waitlist shows. connectVpnOnce and the
// alreadyConnected bypass path are gone with it.

const US_NYC = { id: "us-nyc", label: "US NYC", country: "us", file: "nyc.ovpn", files: ["nyc.ovpn"] };
const US_LAX = { id: "us-lax", label: "US LAX", country: "us", file: "lax.ovpn", files: ["lax.ovpn"] };

test("bypassWaitlist: connects the VPN, then reloads", async () => {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://muse.ai/access", bodyText: WAITLIST_TEXT });
  page._onReload = async () => {
    landOnChat(page, root);
  };
  let connects = 0;
  const vpn = {
    connect: async () => { connects++; },
    disconnect: async () => {},
  };
  const got = await bypassWaitlist({
    page,
    vpn,
    locations: [US_NYC],
    preferred: US_NYC,
    failedLocations: new Set(),
    onLog: () => {},
    isStopped: () => false,
  });
  assert.equal(got.id, "us-nyc");
  assert.equal(connects, 1, "one connect, as before");
});

// The live 5 Dec 21:29 run (muse15zezj): after the VPN reload the
// disclosure shows; clicking its Continue lands on
// ?activation_view=setup — a spinner first, then the activation
// view (render: true), or never, when the page is stuck
// (render: false).
const ACTIVATION_URL = "https://muse.ai/?activation_view=setup";
function disclosureThenActivationPage({ render = true } = {}) {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://muse.ai/access", bodyText: WAITLIST_TEXT });
  const cont = root.append(new FakeEl({ tag: "button", text: "Continue" }));
  page._onReload = async () => {
    page.setState("https://muse.ai/access/disclosure", DISCLOSURE_TEXT);
  };
  cont.onClick = () => {
    page.setState(ACTIVATION_URL, "");
    if (render) page.renderAfter(2, ACTIVATION_URL, ACTIVATION_TEXT);
  };
  return { page, root, cont };
}

test("bypassWaitlist: disclosure clicked, activation view renders — succeeds, no next location", async () => {
  const { page } = disclosureThenActivationPage({ render: true });
  const logs = [];
  let connects = 0;
  const vpn = {
    connect: async () => { connects++; },
    disconnect: async () => {},
  };
  const got = await bypassWaitlist({
    page,
    vpn,
    locations: [US_NYC, US_LAX],
    preferred: US_NYC,
    failedLocations: new Set(),
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    pollIntervalMs: 10,
    pollWindowMs: 5000,
  });
  assert.equal(got.id, "us-nyc");
  assert.equal(connects, 1, "no next location — the activation view is alive");
  assert.ok(
    logs.some((m) => /After disclosure: alive/.test(m)),
    "activation view recognised after the disclosure: " + JSON.stringify(logs)
  );
  assert.ok(
    logs.some((m) => /Page still loading — waiting for it to render/.test(m)),
    "the blank spinner waited, it did not fail at once: " + JSON.stringify(logs)
  );
});

test("bypassWaitlist: disclosure clicked, activation view never renders — next location tried", async () => {
  const { page } = disclosureThenActivationPage({ render: false });
  const logs = [];
  let connects = 0;
  const vpn = {
    connect: async () => { connects++; },
    disconnect: async () => {},
  };
  await assert.rejects(
    () =>
      bypassWaitlist({
        page,
        vpn,
        locations: [US_NYC, US_LAX],
        preferred: US_NYC,
        failedLocations: new Set(),
        onLog: (m) => logs.push(m),
        isStopped: () => false,
        pollIntervalMs: 10,
        pollWindowMs: 100,
      }),
    (err) => {
      assert.match(err.message, /No location got past the waitlist \(tried: us-nyc, us-lax\)/);
      return true;
    }
  );
  assert.equal(connects, 2, "both locations tried");
  assert.ok(
    logs.some((m) => /Page still loading — waiting for it to render/.test(m)),
    "the blank page waited the window before failing: " + JSON.stringify(logs)
  );
  assert.ok(
    !logs.some((m) => /After disclosure: alive/.test(m)),
    "never a fake success on a blank page: " + JSON.stringify(logs)
  );
});

test("bypassWaitlist: waitlist never leaves — tries every location then fails", async () => {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://muse.ai/access", bodyText: WAITLIST_TEXT });
  let connects = 0;
  const vpn = {
    connect: async () => { connects++; },
    disconnect: async () => {},
  };
  await assert.rejects(
    () =>
      bypassWaitlist({
        page,
        vpn,
        locations: [US_NYC, US_LAX],
        preferred: US_NYC,
        failedLocations: new Set(),
        onLog: () => {},
        isStopped: () => false,
        pollIntervalMs: 10,
        pollWindowMs: 100,
      }),
    (err) => {
      assert.match(err.message, /No location got past the waitlist \(tried: us-nyc, us-lax\)/);
      return true;
    }
  );
  assert.equal(connects, 2, "both locations tried, none passed");
});

test("createAccount: VPN is disconnected at the start and never connected when no waitlist shows", async () => {
  const { page, sentAt } = signupFlow();
  const events = [];
  const vpn = {
    disconnect: async () => { events.push("disconnect"); },
    connect: async (loc) => { events.push("connect:" + loc.id); },
  };
  const origGoto = page.goto.bind(page);
  page.goto = async (url) => {
    events.push("goto");
    return origGoto(url);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      vpn,
      vpnLocations: [US_NYC],
      otpProvider: provider,
    });
    assert.equal(row.status, "created_needs_email_change");
    assert.equal(row.vpnLocation, "", "no VPN location — the bypass never ran");
    assert.deepEqual(events.slice(0, 2), ["disconnect", "goto"], "VPN off first, then the first goto: " + JSON.stringify(events));
    assert.ok(!events.some((e) => e.startsWith("connect:")), "no connect at all — the chat loaded directly, no waitlist");
  } finally {
    restore();
  }
});

test("createAccount: a disclosure that shows 'Continuing…' for a while still advances to the chat", async () => {
  // The live 1 Dec 20:05 PKT case, replayed: the Continue click
  // registered ("Continuing…") but the navigation took ~150ms and
  // the old single check failed ~1s after the click. The settle
  // poll must wait it out — never re-click — and the run must end
  // created_needs_email_change, with Settings open.
  const { page, root, sentAt } = signupFlowWithProfile();
  const logs = [];
  let vpnConnects = 0;
  const vpn = {
    disconnect: async () => {},
    connect: async () => {
      vpnConnects++;
    },
  };
  const disc = disclosureFormEl();
  page._onReload = async () => {
    root.replaceChildren(disc.form);
    page.setState("https://muse.ai/access/disclosure", DISCLOSURE_TEXT);
  };
  disc.cont.onClick = () => {
    // The click registers: the button reads "Continuing…" while
    // the navigation runs, and the chat lands 150ms later.
    disc.cont.text = "Continuing…";
    setTimeout(() => {
      root.replaceChildren();
      landOnChat(page, root);
    }, 150);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      onLog: (m) => logs.push(m),
      vpn,
      vpnLocations: [{ id: "us-nyc", label: "US NYC" }],
      otpProvider: provider,
      profilePollIntervalMs: 50,
      profilePollWindowMs: 5000,
    });
    assert.equal(disc.cont.clicked, 1, "Continue clicked exactly once — never re-clicked while Continuing…");
    assert.ok(
      logs.some((m) => /Disclosure is continuing — waiting… \(\d+s\/\d+s\)/.test(m)),
      "the poll waited while Continuing… instead of failing: " + JSON.stringify(logs)
    );
    assert.equal(vpnConnects, 1, "one VPN location tried");
    assert.ok(logs.some((m) => /Settings opened/.test(m)), "Settings opened after the chat loaded");
    assert.equal(row.status, "created_needs_email_change");
    assert.equal(row.gmail, "your-creation@gmail.com", "the account stays on the creation Gmail");
  } finally {
    restore();
  }
});

test("createAccount: reaching the chat opens Settings, then marks the account created_needs_email_change", async () => {
  const { page, settings, sentAt } = signupFlow();
  const logs = [];
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({
      ...SIGNUP_OPTS,
      onLog: (m) => logs.push(m),
      otpProvider: provider,
    });
    assert.equal(row.status, "created_needs_email_change");
    assert.equal(row.gmail, "your-creation@gmail.com", "the account stays on the creation Gmail");
    assert.ok(settings(), "the chat carried a Settings control");
    assert.equal(settings().clicked, 1, "Settings was clicked — the open-Settings step runs after the chat loads");
    assert.ok(logs.some((m) => /Settings opened/.test(m)), "Settings opened before the account was marked done");
  } finally {
    restore();
  }
});

test("createAccount: a run that never reaches alive fails — Settings is never touched", async () => {
  const { page, settings } = signupFlow();
  const logs = [];
  const staleMs = Date.now() - 10 * 60 * 1000; // a previous account's code, 10 min ago
  const provider = recordingProvider([], () => ({
    code: "111111",
    dateMs: staleMs,
    from: "notification@email.meta.com",
    subject: "Use code 111111 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    await assert.rejects(
      () =>
        createAccount({
          ...SIGNUP_OPTS,
          onLog: (m) => logs.push(m),
          otpProvider: provider,
        }),
      (err) => {
        assert.match(err.message, /No OTP arrived within 120s/);
        return true;
      }
    );
    assert.equal(settings(), null, "the chat never loaded, so no Settings control ever existed");
    assert.ok(!logs.some((m) => /Settings/i.test(m)), "no Settings line in the log");
  } finally {
    restore();
  }
});

test("createAccount: a chat with no Settings control keeps the account on the creation Gmail (created_needs_email_change)", async () => {
  // The account itself is created and logged in — but with no
  // Settings control the email cannot be changed, so the account
  // stays on the creation Gmail and the row says so instead of
  // failing the account: a re-run retries the change (the target
  // mail has no "created" row) and the fuel import skips it until
  // the change is done.
  const { page, form, cont } = loginPage();
  const code = codeEl();
  const verify = new FakeEl({ tag: "button", attrs: { type: "submit" }, text: "Verify" });
  let sentAt = null;
  cont.onClick = () => {
    sentAt = Date.now();
    setTimeout(() => form.replaceChildren(code, verify), 50);
  };
  verify.onClick = () => {
    form.replaceChildren();
    // The chat loads but carries NO Settings control at all.
    page.setState("https://muse.ai/", CHAT_TEXT);
  };
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, otpProvider: provider });
    assert.equal(row.status, "created_needs_email_change", "a missing Settings control degrades the account, never fails it");
    assert.equal(row.gmail, "your-creation@gmail.com", "the account stays on the signup Gmail");
    assert.equal(row.domainMail, "muse9xxxx@devlink.bond", "the target mail is still recorded");
    assert.equal(row.signupGmail, "your-creation@gmail.com", "the Gmail used is recorded");
    assert.match(row.error, /Settings/, "the reason names Settings");
    assert.ok(row.createdAt, "createdAt recorded — the account exists");
    assert.ok(row.accessedAt, "chat reached");
  } finally {
    restore();
  }
});

// ---------- openSettings (Settings only — no email change) ----------
// Hanzla, 2 Dec 2026: after an account is created the engine only
// OPENS Settings (Meta Accounts Center) — the mail change happens
// there, by hand for now. Hanzla, 3 Dec 2026: the Settings control
// lives inside the 3-lines menu, so openSettings triggers the
// menu's own shortcut, Ctrl+,, first (the activation view has no
// visible Settings control to click), and falls back to clicking
// the Settings control when the shortcut opens nothing. It follows
// the new tab when one opens, logs the URL, and never fills or
// submits anything.

// A fake browser context: pages() returns a FRESH array each call
// (like real Playwright — openSettings snapshots the list before the
// click and diffs it after, so a shared array would hide a new tab).
// `openTab` simulates Settings opening Accounts Center in a new tab.
function fakeContext(pages) {
  const list = [...pages];
  return {
    pages: () => [...list],
    openTab: (page) => list.push(page),
  };
}

test("openSettings: Settings opens Accounts Center in a new tab — opened, URL logged, nothing filled", async () => {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://muse.ai/" });
  const accountsRoot = new FakeEl({ tag: "div" });
  const accountsPage = new FakePage(accountsRoot, { url: "https://accountscenter.meta.com/profile" });
  // An email field on the Accounts Center page — the engine must
  // never touch it.
  const email = accountsRoot.append(new FakeEl({ tag: "input", attrs: { type: "email", name: "email" } }));
  const context = fakeContext([page]);
  const settings = root.append(new FakeEl({ tag: "button", text: "Settings" }));
  settings.onClick = () => context.openTab(accountsPage);
  page.setState("https://muse.ai/", CHAT_TEXT);
  const logs = [];
  const got = await openSettings({
    page,
    context,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
  });
  assert.equal(got.opened, true);
  assert.equal(got.reason, "Settings opened — email change steps pending.");
  assert.equal(settings.clicked, 1, "Settings was clicked once");
  assert.ok(
    logs.some((m) => m.includes("https://accountscenter.meta.com/profile")),
    "the Settings URL is logged: " + JSON.stringify(logs)
  );
  assert.equal(email.value, "", "the email field on the new tab was never filled");
});

test("openSettings: no new tab — Settings opens on the same page", async () => {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://muse.ai/" });
  const context = fakeContext([page]);
  const settings = root.append(new FakeEl({ tag: "button", text: "Settings" }));
  settings.onClick = () => page.setState("https://muse.ai/", SETTINGS_TEXT);
  page.setState("https://muse.ai/", CHAT_TEXT);
  const logs = [];
  const got = await openSettings({
    page,
    context,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
  });
  assert.equal(got.opened, true);
  assert.equal(got.reason, "Settings opened — email change steps pending.");
  assert.equal(settings.clicked, 1);
  assert.ok(logs.some((m) => m.includes("https://muse.ai/")), "the same-page URL is logged");
});

test("openSettings: Ctrl+, opens the Settings panel on the same page — opened, shortcut used, control never clicked", async () => {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://muse.ai/" });
  const context = fakeContext([page]);
  // A Settings control exists in the DOM, but the shortcut must win —
  // the click fallback must never run.
  const settings = root.append(new FakeEl({ tag: "button", text: "Settings" }));
  settings.onClick = () => page.setState("https://muse.ai/", SETTINGS_TEXT);
  page.setState("https://muse.ai/", CHAT_TEXT);
  const pressed = [];
  page.keyboard.press = async (key) => {
    pressed.push(key);
    page.setState("https://muse.ai/", SETTINGS_TEXT);
  };
  const logs = [];
  const got = await openSettings({
    page,
    context,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    shortcutTimeoutMs: 1000,
  });
  assert.equal(got.opened, true);
  assert.equal(got.reason, "Settings opened — email change steps pending.");
  assert.deepEqual(pressed, ["Control+,"]);
  assert.equal(settings.clicked, 0, "the Settings control was never clicked");
  assert.ok(logs.some((m) => m.includes("https://muse.ai/")), "the URL is logged");
});

test("openSettings: Ctrl+, opens Accounts Center in a new tab — opened, URL logged", async () => {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://muse.ai/" });
  const accountsRoot = new FakeEl({ tag: "div" });
  const accountsPage = new FakePage(accountsRoot, { url: "https://accountscenter.meta.com/profile" });
  const context = fakeContext([page]);
  const pressed = [];
  page.keyboard.press = async (key) => {
    pressed.push(key);
    context.openTab(accountsPage);
  };
  page.setState("https://muse.ai/", CHAT_TEXT);
  const logs = [];
  const got = await openSettings({
    page,
    context,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    shortcutTimeoutMs: 1000,
  });
  assert.equal(got.opened, true);
  assert.equal(got.reason, "Settings opened — email change steps pending.");
  assert.deepEqual(pressed, ["Control+,"]);
  assert.ok(
    logs.some((m) => m.includes("https://accountscenter.meta.com/profile")),
    "the Settings URL is logged: " + JSON.stringify(logs)
  );
});

test("openSettings: Ctrl+, does nothing — falls back to the Settings control", async () => {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://muse.ai/" });
  const context = fakeContext([page]);
  const settings = root.append(new FakeEl({ tag: "button", text: "Settings" }));
  settings.onClick = () => page.setState("https://muse.ai/", SETTINGS_TEXT);
  page.setState("https://muse.ai/", CHAT_TEXT);
  const pressed = [];
  page.keyboard.press = async (key) => {
    pressed.push(key);
  };
  const logs = [];
  const got = await openSettings({
    page,
    context,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    shortcutTimeoutMs: 50,
    newPageTimeoutMs: 50,
  });
  assert.equal(got.opened, true);
  assert.deepEqual(pressed, ["Control+,"]);
  assert.equal(settings.clicked, 1, "fell back to clicking the Settings control");
  assert.ok(logs.some((m) => m.includes("Ctrl+, did not open Settings")));
});

test("openSettings: no Settings control → not opened, with a clear reason", async () => {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://muse.ai/", bodyText: CHAT_TEXT });
  const context = fakeContext([page]);
  const got = await openSettings({
    page,
    context,
    onLog: () => {},
    isStopped: () => false,
  });
  assert.equal(got.opened, false);
  assert.match(got.reason, /Could not open Settings/);
});

test("openSettings: a Stop while waiting after the Ctrl+, shortcut throws stopped, promptly", async () => {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://muse.ai/" });
  const context = fakeContext([page]);
  const settings = root.append(new FakeEl({ tag: "button", text: "Settings" }));
  // The shortcut never opens Settings, and the Stop lands during the
  // wait after it — the click fallback must never run.
  settings.onClick = () => {};
  page.setState("https://muse.ai/", CHAT_TEXT);
  const pressed = [];
  page.keyboard.press = async (key) => {
    pressed.push(key);
  };
  let stopped = false;
  setTimeout(() => {
    stopped = true;
  }, 10);
  const started = Date.now();
  await assert.rejects(
    () =>
      openSettings({
        page,
        context,
        onLog: () => {},
        isStopped: () => stopped,
        shortcutTimeoutMs: 30000,
      }),
    (err) => {
      assert.equal(err.code, "STOPPED");
      return true;
    }
  );
  assert.ok(Date.now() - started < 3000, "the wait aborted promptly on Stop instead of the 30s cap");
  assert.deepEqual(pressed, ["Control+,"]);
  assert.equal(settings.clicked, 0, "the click fallback never ran after the stop");
});

// ---------- changeEmail: Meta Accounts Center mail change ----------
// Hanzla's dictated steps (3 Dec 2026): Settings -> "Meta Account"
// (new tab) -> profile card -> email row -> "Add or edit contact
// info" -> "Add new contact info" -> "Add email" -> enter the muse
// mail -> Next -> paste the code -> Done.

const AC_HOME_TEXT = [
  "Meta Account",
  "Home",
  "Manage your settings across your profiles and Meta devices all in one place.",
  "your-creation@gmail.com",
  "1 profile",
  "Meta Security Checkup",
  "More from Meta",
].join("\n");
const AC_YOUR_ACCOUNT_TEXT = [
  "Your account",
  "your-creation@gmail.com",
  "This is your default contact info. It helps you recognize your account.",
  "Friday",
  "Muse",
  "Add more",
].join("\n");
const AC_DEFAULT_CONTACT_TEXT = [
  "Default contact info",
  "Use this to recognize your account across Meta apps. Changing your default won't change how you get notifications or log in.",
  "Preview",
  "Meta Account",
  "your-creation@gmail.com",
  "Default",
  "your-creation@gmail.com",
  "Add or edit contact info",
].join("\n");
const AC_CONTACT_INFO_TEXT = [
  "Contact info",
  "Use this info to log in or recover your profiles and devices in this Meta Account.",
  "your-creation@gmail.com",
  "See notification preferences",
  "Add new contact info",
].join("\n");
const AC_MENU_TEXT = ["Add mobile number", "Add email"].join("\n");
const AC_ADD_EMAIL_TEXT = [
  "Add email",
  "You can use this email to access any profiles or devices in this Meta Account.",
  "Enter email",
  "Next",
].join("\n");
// The LIVE code popup (5 Dec 2026, Hanzla's screenshot): the
// heading is "Enter your confirmation code" and the note names
// the domain mail — that note is what the old mail check
// false-positived on while the popup was still open.
const AC_CODE_TEXT = [
  "Enter your confirmation code",
  "We sent an email with your confirmation code to muse9xxxx@devlink.bond",
  "Next",
].join("\n");
// What the code popup shows after its Next is clicked (the
// "done" shape): a Done button to confirm.
const AC_CODE_DONE_TEXT = [
  "Enter the code",
  "Code confirmed",
  "Done",
].join("\n");
const AC_DONE_TEXT = [
  "Contact info",
  "Use this info to log in or recover your profiles and devices in this Meta Account.",
  "your-creation@gmail.com",
  "muse9xxxx@devlink.bond",
  "See notification preferences",
  "Add new contact info",
].join("\n");

// ---------- removal views (5 Dec 2026, live dictation) ----------
// After the mail change + reload, Home shows the MUSE mail card;
// the removal walks card -> Your account -> Default contact info
// -> Contact info (BOTH mails) -> old-mail popup -> Delete
// confirmation -> toast -> Meta login page.
const AC_HOME_AFTER_CHANGE_TEXT = [
  "Home",
  "Manage your settings across your profiles and Meta devices all in one place.",
  "muse9xxxx@devlink.bond",
  "1 profile",
  "Meta Security Checkup",
  "More from Meta",
].join("\n");
// Home loaded, but the domain-mail card has not landed yet
// (verification still in flight after the auto-reload).
const AC_HOME_LOADING_TEXT = [
  "Home",
  "Manage your settings across your profiles and Meta devices all in one place.",
  "Meta Security Checkup",
  "More from Meta",
].join("\n");
const AC_YOUR_ACCOUNT_AFTER_CHANGE_TEXT = [
  "Your account",
  "muse9xxxx@devlink.bond",
  "This is your default contact info. It helps you recognize your account.",
  "Muse",
  "Add more",
].join("\n");
const AC_DEFAULT_CONTACT_AFTER_CHANGE_TEXT = [
  "Default contact info",
  "Use this to recognize your account across Meta apps. Changing your default won't change how you get notifications or log in.",
  "Preview",
  "Meta Account",
  "muse9xxxx@devlink.bond",
  "Default",
  "muse9xxxx@devlink.bond",
  "your-creation@gmail.com",
  "Add or edit contact info",
].join("\n");
const AC_CONTACT_INFO_BOTH_TEXT = [
  "Contact info",
  "Use this info to log in or recover your profiles and devices in this Meta Account.",
  "muse9xxxx@devlink.bond",
  "your-creation@gmail.com",
  "See notification preferences",
  "Add new contact info",
].join("\n");
// The Contact info view after the deletion took: only the domain
// mail remains (the probe's ground truth when no toast was seen).
const AC_CONTACT_INFO_DOMAIN_ONLY_TEXT = [
  "Contact info",
  "Use this info to log in or recover your profiles and devices in this Meta Account.",
  "muse9xxxx@devlink.bond",
  "See notification preferences",
  "Add new contact info",
].join("\n");
const AC_OLD_MAIL_TEXT = [
  "your-creation@gmail.com",
  "Manage visibility",
  "Delete email address",
].join("\n");
const AC_DELETE_CONFIRM_TEXT = [
  "Delete email address?",
  "You'll no longer be able to use this email address to log in, reset your password or receive notifications. If this is the only contact info in this Meta Account, you may not be able to delete it.",
  "Delete",
  "Cancel",
].join("\n");
const AC_TOAST_TEXT = "Email address deleted";
const AC_LOGIN_TEXT = [
  "Log in with your Meta Account",
  "m*******g@d*****.bond",
  "Use another account",
].join("\n");
// The dead page Meta shows instead of the login page after the
// logout that follows the deletion (live 5 Dec 2026, muse11fkxo):
// "This Page isn't available" on accountscenter.meta.com, with
// the deletion toast still showing at the bottom.
const AC_ERROR_PAGE_TEXT = [
  "This Page isn't available",
  "We're having trouble with loading this Page at the moment. You can try again later.",
  "Try again",
].join("\n");

// A fake Accounts Center tab whose views swap as the flow is
// clicked through, like the real route changes (the URL moves with
// each step). Returns the pages plus handles to assert on.
// metaRow: how the Settings "Meta Account" row is built —
// "role-button" (default: a div row with role=button, like the real
// Settings row in the 3 Dec 2026 screenshot), "plain-div" (a div
// row with no role at all, for the text-row fallback), or
// "subtitle-only" (a div row whose only text is the subtitle
// "Password, security, personal details" — the live 3 Dec 23:08
// screenshot, where the subtitle was visible while the title was
// still loading).
function accountsCenterFlow({ otpCode = "123456", otpThrows = null, metaRow = "role-button", emailInputShape = "email-type", noOldRow = false, noConfirmDelete = false, codeAfterNext = "done", removalEntry = "pre-change", hiddenNextFirst = false, staleCardBehindPopup = false, afterDelete = "login", directEntry = false, gotoSlowMs = 0, gotoLate = false, homePopup = null, probeOldGone = false } = {}) {
  const gmail = "your-creation@gmail.com";
  const domainMail = "muse9xxxx@devlink.bond";
  // Whether the mail change already happened (the removal-entry
  // state). "pre-change" = the Home the change flow starts from
  // (creation-Gmail card); any other entry is post-change, so the
  // goto override shows the muse-mail Home.
  let mailChanged = removalEntry !== "pre-change";
  const museRoot = new FakeEl({ tag: "div" });
  const musePage = new FakePage(museRoot, { url: "https://muse.ai/" });
  const acRoot = new FakeEl({ tag: "div" });
  const acPage = new FakePage(acRoot, { url: "https://accountscenter.meta.com/" });
  const context = fakeContext([musePage]);
  // directEntry (PR #22): the Accounts Center tab is opened
  // directly at contact_points instead of via Settings. true =
  // the direct tab loads the Default contact info view; "fail" =
  // contact_points never shows it (direct fails, Home fallback
  // runs); "fail-home" = Home fails too (Settings fallback runs).
  if (directEntry) {
    context.newPage = async () => {
      context.openTab(acPage);
      return acPage;
    };
  }
  // emailInputShape: "email-type" (default — the input the 3 Dec
  // fake used) or "bare-dialog" (the LIVE 5 Dec 2026 Meta shape: a
  // bare type=text input with no email attributes at all, inside a
  // role=dialog — its "Enter email address" grey text is a floating
  // label, not a placeholder attribute).
  const emailInput = new FakeEl({
    tag: "input",
    attrs: emailInputShape === "bare-dialog" ? { type: "text" } : { type: "email", placeholder: "Enter email" },
  });
  const codeInput = new FakeEl({ tag: "input", attrs: { inputmode: "numeric" } });
  const doneBtn = new FakeEl({ tag: "button", text: "Done" });
  const nextBtn = new FakeEl({ tag: "button", text: "Next" });
  const codeNextBtn = new FakeEl({ tag: "button", text: "Next" });
  const addEmailBtn = new FakeEl({ tag: "button", text: "Add email" });
  const addNewBtn = new FakeEl({ tag: "button", text: "Add new contact info" });
  const editBtn = new FakeEl({ tag: "button", text: "Add or edit contact info" });
  const rowBtn = new FakeEl({ tag: "button", text: gmail });
  const cardBtn = new FakeEl({ tag: "button", text: gmail + "\n1 profile" });
  // The live "Your account" popup (5 Dec 19:30) keeps the Home
  // card mounted behind the modal: TWO controls match the mail —
  // the covered card first in DOM order, then the real popup row.
  // staleCardBehindPopup: the card stays mounted (hidden) behind
  // the popup — the row click must skip it, not wait on it.
  const staleCardBtn = new FakeEl({ tag: "button", text: gmail + "\n1 profile" });
  staleCardBtn.visible = false;
  const metaRowEl = new FakeEl({
    tag: "div",
    attrs: metaRow === "role-button" ? { role: "button" } : {},
    text: metaRow === "subtitle-only" ? "Password, security, personal details" : "Meta Account\nPassword, security, personal details",
  });
  if (metaRow === "subtitle-only") {
    metaRowEl.append(new FakeEl({ tag: "span", text: "Password, security, personal details" }));
  } else {
    metaRowEl.append(new FakeEl({ tag: "span", text: "Meta Account" }));
    metaRowEl.append(new FakeEl({ tag: "span", text: "Password, security, personal details" }));
  }
  // Every view the fixture shows, in order — lets a test assert
  // a transient view (the deletion toast) was shown even after
  // the page moved on to the login page.
  const shownTexts = [];
  const show = (url, text, els) => {
    shownTexts.push(text);
    acPage.setState(url, text);
    acRoot.replaceChildren(...els);
  };
  let addEmailEls = [emailInput, nextBtn];
  if (emailInputShape === "bare-dialog") {
    const dialog = new FakeEl({ tag: "div", attrs: { role: "dialog" } });
    // Live 5 Dec 2026: the dialog ALSO lists the existing contact
    // point as a checked radio (hidden) BEFORE the bare text field
    // — a naive .first() grabs the radio and fill() times out.
    const radio = new FakeEl({ tag: "input", attrs: { type: "radio", name: "your-creation@gmail.com", value: "your-creation@gmail.com" } });
    radio.visible = false;
    dialog.append(radio);
    dialog.append(emailInput);
    addEmailEls = [dialog, nextBtn];
  }
  doneBtn.onClick = () => {
    mailChanged = true; // the code was confirmed — the mail is added
    show("https://accountscenter.meta.com/account_overview/contact_points", AC_DONE_TEXT, []);
  };
  // After the code is entered, the LIVE popup (5 Dec 2026) has a
  // blue "Next" button. codeAfterNext: "done" (default — Next
  // opens a Done popup, then the mail), "reload" (Next reloads to
  // Home with the muse mail, no Done), "no-next" (the code popup
  // has no Next button at all), "stuck" (Next is clicked but
  // nothing happens — the popup stays open, live 5 Dec 19:25).
  // hiddenNextFirst: a hidden "Next" sits earlier in DOM order
  // than the popup's Next (the underlying page's button behind
  // the modal, live 5 Dec 19:27) — the scan must skip it.
  const hiddenNextBtn = new FakeEl({ tag: "button", text: "Next" });
  hiddenNextBtn.visible = false;
  const codeEls = codeAfterNext === "no-next" ? [codeInput] : hiddenNextFirst ? [codeInput, hiddenNextBtn, codeNextBtn] : [codeInput, codeNextBtn];
  codeNextBtn.onClick = () => {
    if (codeAfterNext === "stuck") return; // click lands, popup stays open
    mailChanged = true; // the code was accepted — the mail is added
    if (codeAfterNext === "reload") {
      show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT, [rmCardBtn]);
    } else {
      show("https://accountscenter.meta.com/account_overview/contact_points", AC_CODE_DONE_TEXT, [doneBtn]);
    }
  };
  nextBtn.onClick = () => show("https://accountscenter.meta.com/account_overview/contact_points", AC_CODE_TEXT, codeEls);
  addEmailBtn.onClick = () => show("https://accountscenter.meta.com/account_overview/contact_points", AC_ADD_EMAIL_TEXT, addEmailEls);
  addNewBtn.onClick = () => show("https://accountscenter.meta.com/account_overview/contact_points", AC_MENU_TEXT, [addEmailBtn]);
  editBtn.onClick = () => show("https://accountscenter.meta.com/account_overview/contact_points", AC_CONTACT_INFO_TEXT, [addNewBtn]);
  rowBtn.onClick = () => show("https://accountscenter.meta.com/account_overview/contact_points", AC_DEFAULT_CONTACT_TEXT, [editBtn]);
  cardBtn.onClick = () => show("https://accountscenter.meta.com/account_overview", AC_YOUR_ACCOUNT_TEXT, staleCardBehindPopup ? [staleCardBtn, rowBtn] : [rowBtn]);
  metaRowEl.onClick = () => {
    context.openTab(acPage);
    // Opening Accounts Center from Settings loads Home (a fresh
    // tab) — reset the view, so a fallback that reaches Settings
    // after failed direct/Home gotos still lands on Home.
    if (mailChanged) show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT, [rmCardBtn]);
    else show("https://accountscenter.meta.com/", AC_HOME_TEXT, [cardBtn]);
  };
  // Removal views (5 Dec 2026 dictation): the same popups, but
  // now the muse mail is the default and the old Gmail is the
  // 2nd contact row.
  const rmCardBtn = new FakeEl({ tag: "button", text: domainMail + "\n1 profile" });
  const rmRowBtn = new FakeEl({ tag: "button", text: domainMail });
  const rmEditBtn = new FakeEl({ tag: "button", text: "Add or edit contact info" });
  const rmMuseRowBtn = new FakeEl({ tag: "button", text: domainMail });
  const rmOldRowBtn = new FakeEl({ tag: "button", text: gmail });
  const rmAddNewBtn = new FakeEl({ tag: "button", text: "Add new contact info" });
  const rmManageBtn = new FakeEl({ tag: "button", text: "Manage visibility" });
  const rmDeleteOptionBtn = new FakeEl({ tag: "button", text: "Delete email address" });
  const rmDeleteBtn = new FakeEl({ tag: "button", text: "Delete" });
  const rmCancelBtn = new FakeEl({ tag: "button", text: "Cancel" });
  // The Contact info view lists the muse mail first and the old
  // Gmail second; noOldRow drops the old row (the domain-mail row
  // must never be clicked instead). noConfirmDelete drops the
  // Delete button from the confirmation.
  const rmContactEls = noOldRow ? [rmMuseRowBtn, rmAddNewBtn] : [rmMuseRowBtn, rmOldRowBtn, rmAddNewBtn];
  const rmConfirmEls = noConfirmDelete ? [rmCancelBtn] : [rmDeleteBtn, rmCancelBtn];
  // Whether Delete was clicked: after it, the Contact info view
  // reflects the deletion — probeOldGone = the old row is gone
  // (only the domain mail remains). Before the deletion both
  // rows show.
  let deleted = false;
  rmCardBtn.onClick = () => show("https://accountscenter.meta.com/account_overview", AC_YOUR_ACCOUNT_AFTER_CHANGE_TEXT, [rmRowBtn]);
  rmRowBtn.onClick = () => show("https://accountscenter.meta.com/account_overview/contact_points", AC_DEFAULT_CONTACT_AFTER_CHANGE_TEXT, [rmEditBtn]);
  rmEditBtn.onClick = () => {
    const gone = deleted && probeOldGone;
    show("https://accountscenter.meta.com/account_overview/contact_points", gone ? AC_CONTACT_INFO_DOMAIN_ONLY_TEXT : AC_CONTACT_INFO_BOTH_TEXT, gone ? [rmMuseRowBtn, rmAddNewBtn] : rmContactEls);
  };
  rmOldRowBtn.onClick = () => show("https://accountscenter.meta.com/account_overview/contact_points", AC_OLD_MAIL_TEXT, [rmManageBtn, rmDeleteOptionBtn]);
  rmDeleteOptionBtn.onClick = () => show("https://accountscenter.meta.com/account_overview/contact_points", AC_DELETE_CONFIRM_TEXT, rmConfirmEls);
  rmDeleteBtn.onClick = () => {
    deleted = true;
    // afterDelete: "login" (default — toast, then the Meta login
    // page), "error-page" (toast, then the dead "This Page isn't
    // available" page instead of the login page — live 5 Dec 2026,
    // muse11fkxo), "error-no-toast" (the error page with NO toast
    // at all), "no-toast" (nothing after Delete — the toast never
    // appears and no successor page loads), "home-toast" (the toast
    // shows on the Home page and the page stays there — live 6 Dec
    // 2026, muse17wzkh), "home-no-toast" (Home with no toast —
    // the probe must verify in Contact info), "toast-stays" (the
    // toast shows on contact_points and nothing ever navigates).
    if (afterDelete === "error-no-toast") {
      show("https://accountscenter.meta.com/", AC_ERROR_PAGE_TEXT, []);
      return;
    }
    if (afterDelete === "no-toast") return;
    if (afterDelete === "home-toast") {
      show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT + "\n" + AC_TOAST_TEXT, [rmCardBtn]);
      return;
    }
    if (afterDelete === "home-no-toast") {
      show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT, [rmCardBtn]);
      return;
    }
    if (afterDelete === "toast-stays") {
      show("https://accountscenter.meta.com/account_overview/contact_points", AC_TOAST_TEXT, []);
      return;
    }
    show("https://accountscenter.meta.com/account_overview/contact_points", AC_TOAST_TEXT, []);
    // The toast shows, then the page reloads to the Meta login
    // page by itself (live 5 Dec 2026).
    if (afterDelete === "error-page") {
      setTimeout(() => show("https://accountscenter.meta.com/", AC_ERROR_PAGE_TEXT, []), 50);
    } else {
      setTimeout(() => show("https://auth.meta.com/?waterfall_id=deadbeef", AC_LOGIN_TEXT, []), 50);
    }
  };
  // removeOldMail goes Home first (the tab may still sit on
  // Contact info after Done) — a goto to the Accounts Center
  // home loads the Home view. Which Home depends on whether the
  // mail change already happened: after the change the card shows
  // the muse mail, before it the creation Gmail.
  const origGoto = acPage.goto.bind(acPage);
  acPage.goto = async (url, options) => {
    const timeoutMs = (options && options.timeout) || 30000;
    await origGoto(url, options);
    // gotoSlowMs (PR #24): the page takes this long to load. Past
    // the goto timeout it never loads — the tab stays blank and
    // Playwright's timeout is raised. Within the budget the view
    // lands (virtualized: no real sleep). gotoLate: the navigation
    // lands AFTER the timeout fired (live 6 Dec 2026 — the
    // contact_points link loaded a little after the 30s timeout)
    // — the view below already shows; the timeout is still raised
    // so the caller must cope with a loaded-but-timed-out tab.
    if (gotoSlowMs > timeoutMs && !gotoLate) {
      show(String(url), "", []);
      throw new Error("page.goto: Timeout " + timeoutMs + "ms exceeded.");
    }
    if (/accountscenter\.meta\.com/i.test(String(url))) {
      if (/contact_points/i.test(String(url))) {
        // The direct entry (PR #22): the tab lands on Default
        // contact info. The fail modes never show it (direct
        // fails, then Home, then Settings).
        if (directEntry === "fail" || directEntry === "fail-home") {
          show(String(url), "", []);
        } else if (mailChanged) {
          show("https://accountscenter.meta.com/account_overview/contact_points", AC_DEFAULT_CONTACT_AFTER_CHANGE_TEXT, [rmEditBtn]);
        } else {
          show("https://accountscenter.meta.com/account_overview/contact_points", AC_DEFAULT_CONTACT_TEXT, [editBtn]);
        }
      } else if (directEntry === "fail-home") {
        show(String(url), "", []);
      } else if (homePopup === "default-contact") {
        // PR #24 (live 6 Dec 2026): Home loaded with the Default
        // contact info popup already open over it.
        show("https://accountscenter.meta.com/", AC_HOME_TEXT + "\n" + AC_DEFAULT_CONTACT_TEXT, [editBtn]);
      } else if (homePopup === "your-account") {
        // PR #24: Home loaded with the "Your account" popup
        // already open over it.
        show("https://accountscenter.meta.com/", AC_HOME_TEXT + "\n" + AC_YOUR_ACCOUNT_TEXT, [rowBtn]);
      } else if (removalEntry === "home-default-popup") {
        // PR #24: the removal's Home (re)loads with the Default
        // contact info popup already open over it.
        show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT + "\n" + AC_DEFAULT_CONTACT_AFTER_CHANGE_TEXT, [rmEditBtn]);
      } else if (removalEntry === "home-your-account") {
        // PR #24: the removal's Home (re)loads with the "Your
        // account" popup already open over it.
        show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT + "\n" + AC_YOUR_ACCOUNT_AFTER_CHANGE_TEXT, [rmRowBtn]);
      } else if (mailChanged) show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT, [rmCardBtn]);
      else show("https://accountscenter.meta.com/", AC_HOME_TEXT, [cardBtn]);
    }
    if (gotoSlowMs > timeoutMs) {
      throw new Error("page.goto: Timeout " + timeoutMs + "ms exceeded.");
    }
  };
  museRoot.append(metaRowEl);
  musePage.setState("https://muse.ai/", SETTINGS_TEXT);
  // removeOldMail entry state (5 Dec 2026, live): after the mail
  // change the tab stays on Home and just reloads. removalEntry:
  // "pre-change" (default — the Home the change flow starts from,
  // creation-Gmail card), "home" (Home after the change, muse-mail
  // card, no navigation needed), "contact" (Contact info after the
  // change, both mails), "delayed-home" (Home root, empty until
  // the reload settles — the one-shot R1 click would miss it),
  // "delayed-mail" (Home loaded, but the domain-mail card lands
  // only after the verification reload — the mail wait polls).
  if (removalEntry === "home") {
    show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT, [rmCardBtn]);
  } else if (removalEntry === "home-default-popup") {
    // PR #24 (live 6 Dec 2026): Home after the change with the
    // Default contact info popup already open over it.
    show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT + "\n" + AC_DEFAULT_CONTACT_AFTER_CHANGE_TEXT, [rmEditBtn]);
  } else if (removalEntry === "home-your-account") {
    // PR #24: Home after the change with the "Your account"
    // popup already open over it.
    show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT + "\n" + AC_YOUR_ACCOUNT_AFTER_CHANGE_TEXT, [rmRowBtn]);
  } else if (removalEntry === "contact") {
    show("https://accountscenter.meta.com/account_overview/contact_points", AC_CONTACT_INFO_BOTH_TEXT, rmContactEls);
  } else if (removalEntry === "delayed-mail") {
    show("https://accountscenter.meta.com/", AC_HOME_LOADING_TEXT, []);
    setTimeout(() => show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT, [rmCardBtn]), 100);
  } else if (removalEntry === "delayed-home") {
    show("https://accountscenter.meta.com/", "", []);
    setTimeout(() => show("https://accountscenter.meta.com/", AC_HOME_AFTER_CHANGE_TEXT, [rmCardBtn]), 100);
  } else {
    show("https://accountscenter.meta.com/", AC_HOME_TEXT, [cardBtn]);
  }
  const calls = [];
  const otpProvider = async ({ inbox, address, after, purpose }) => {
    calls.push({ inbox, address, purpose });
    if (otpThrows) throw otpThrows;
    return { code: otpCode };
  };
  return { page: musePage, context, acPage, gmail, domainMail, emailInput, codeInput, doneBtn, nextBtn, codeNextBtn, hiddenNextBtn, staleCardBtn, rowBtn, cardBtn, editBtn, metaRowEl, otpProvider, calls, rmCardBtn, rmRowBtn, rmEditBtn, rmMuseRowBtn, rmOldRowBtn, rmDeleteOptionBtn, rmDeleteBtn, rmCancelBtn, shownTexts };
}

test("changeEmail: the full dictated flow adds the muse mail and clicks Done", async () => {
  const f = accountsCenterFlow();
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.emailInput.value, f.domainMail, "the muse mail was entered in Add email");
  assert.equal(f.codeInput.value, "123456", "the code was pasted");
  assert.equal(f.doneBtn.clicked, 1, "Done was clicked once");
  assert.deepEqual(
    f.calls,
    [{ inbox: "otp", address: f.domainMail, purpose: "email-change" }],
    "the code was fetched from the OTP inbox for the new mail"
  );
});

test("changeEmail: Meta Account as a plain div row (no role) — the text-row fallback clicks it", async () => {
  const f = accountsCenterFlow({ metaRow: "plain-div" });
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.doneBtn.clicked, 1, "Done was clicked once — the flow ran to the end");
  assert.equal(f.metaRowEl.clicked, 1, "the div row itself was clicked (via the bubbled label click)");
});

test("changeEmail: Meta Account appears late — the step waits instead of failing at once", async () => {
  const f = accountsCenterFlow();
  // The Settings panel is still rendering: the row is not there yet.
  f.page._root.replaceChildren();
  setTimeout(() => f.page._root.append(f.metaRowEl), 30);
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.doneBtn.clicked, 1, "Done was clicked once — the late row was still found");
});

test("changeEmail: Meta Account appears very late — step 1 waits its own 60s timeout, not the step timeout", async () => {
  const f = accountsCenterFlow();
  // The Settings panel is still loading: the row shows up 200ms in —
  // long after the 100ms step timeout — but inside the 1000ms Meta
  // Account wait, so the flow must still run to the end. (Live
  // 3 Dec 23:08: the popup was still loading when the 5s wait gave up.)
  f.page._root.replaceChildren();
  setTimeout(() => f.page._root.append(f.metaRowEl), 200);
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    metaTimeoutMs: 1000,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.doneBtn.clicked, 1, "Done was clicked once — the late row was still found");
});

test("changeEmail: Meta Account row found by its subtitle when the title never renders", async () => {
  const f = accountsCenterFlow({ metaRow: "subtitle-only" });
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    metaTimeoutMs: 1000,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.doneBtn.clicked, 1, "Done was clicked once — the flow ran to the end");
  assert.equal(f.metaRowEl.clicked, 1, "the subtitle row itself was clicked");
});

test("changeEmail: no Meta Account control — fails fast, OTP never fetched", async () => {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://muse.ai/" });
  root.append(new FakeEl({ tag: "button", text: "Settings" }));
  page.setState("https://muse.ai/", SETTINGS_TEXT);
  const context = fakeContext([page]);
  const calls = [];
  const got = await changeEmail({
    page,
    context,
    gmail: "your-creation@gmail.com",
    domainMail: "muse9xxxx@devlink.bond",
    otpProvider: async (a) => {
      calls.push(a);
      return { code: "123456" };
    },
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 100,
    stepTimeoutMs: 50,
    metaTimeoutMs: 50,
    pollMs: 5,
  });
  assert.equal(got.changed, false);
  assert.match(got.reason, /Meta Account/);
  assert.equal(calls.length, 0, "no code was fetched when the flow never started");
});

test("changeEmail: the code never arrives — fails, mail entered but Done never clicked", async () => {
  const f = accountsCenterFlow({ otpThrows: new Error("No OTP arrived within 120s.") });
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, false);
  assert.match(got.reason, /No OTP arrived/);
  assert.equal(f.emailInput.value, f.domainMail, "the mail was entered before the code wait");
  assert.equal(f.doneBtn.clicked, 0, "Done was never clicked without a code");
});

// ---------- changeEmail step 8: the code popup's Next button (live 5 Dec 2026) ----------
// Meta's live "Enter your confirmation code" popup has a blue
// "Next" button, not "Done" — the old one-shot Done click sat
// with the code filled in and failed (muse11fkxo). After the
// code, Next is clicked (polling), then EITHER a Done popup
// appears OR the page reloads with the new mail already showing.

test("changeEmail: after the code, Next then Done — the mail change completes", async () => {
  const f = accountsCenterFlow();
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.codeNextBtn.clicked, 1, "the code popup's Next was clicked");
  assert.equal(f.doneBtn.clicked, 1, "Done was clicked after Next");
  assert.equal(f.codeInput.value, "123456", "the code was pasted");
});

test("changeEmail: after the code, Next reloads to Home with the muse mail (no Done) — the mail change completes", async () => {
  const f = accountsCenterFlow({ codeAfterNext: "reload" });
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.codeNextBtn.clicked, 1, "the code popup's Next was clicked");
  assert.equal(f.doneBtn.clicked, 0, "no Done exists on the reload path");
  assert.ok(f.shownTexts.includes(AC_HOME_AFTER_CHANGE_TEXT), "the page reloaded to Home with the muse mail");
});

test("changeEmail: no Next button after the code — fails, Done never clicked", async () => {
  const f = accountsCenterFlow({ codeAfterNext: "no-next" });
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, false);
  assert.match(got.reason, /Could not find Next after entering the code/);
  assert.equal(f.codeInput.value, "123456", "the code was entered before the Next wait");
  assert.equal(f.doneBtn.clicked, 0, "Done was never clicked without Next");
});

// ---------- findEmailInput: Meta's bare Add-email input (live 5 Dec 2026) ----------
// The live "Add email address" popup's input has no email attributes
// at all — bare type=text, no placeholder/name/inputmode — so the
// five email-shaped selectors all miss it. The finder must fall
// back to the dialog input, the single input on the page, and
// polling for a late-mounting input.

test("findEmailInput: a bare text input inside a role=dialog is found", async () => {
  const root = new FakeEl({ tag: "div" });
  const dialog = root.append(new FakeEl({ tag: "div", attrs: { role: "dialog" } }));
  const input = dialog.append(new FakeEl({ tag: "input", attrs: { type: "text" } }));
  root.append(new FakeEl({ tag: "button", text: "Next" }));
  const page = new FakePage(root, { url: "https://accountscenter.meta.com/account_overview/contact_points" });
  const found = await findEmailInput(page);
  assert.ok(found, "the bare dialog input was found");
  await found.fill("muse10example@devlink.bond");
  assert.equal(input.value, "muse10example@devlink.bond");
});

test("findEmailInput: the only input on the page is found when it has no email attributes", async () => {
  const root = new FakeEl({ tag: "div" });
  const input = root.append(new FakeEl({ tag: "input", attrs: { type: "text" } }));
  const page = new FakePage(root, { url: "https://accountscenter.meta.com/account_overview/contact_points" });
  const found = await findEmailInput(page);
  assert.ok(found, "the single bare input was found");
  await found.fill("muse10example@devlink.bond");
  assert.equal(input.value, "muse10example@devlink.bond");
});

test("findEmailInput: two bare inputs and no email attributes — returns null, never guesses", async () => {
  const root = new FakeEl({ tag: "div" });
  root.append(new FakeEl({ tag: "input", attrs: { type: "text" } }));
  root.append(new FakeEl({ tag: "input", attrs: { type: "text" } }));
  const page = new FakePage(root, { url: "https://accountscenter.meta.com/account_overview/contact_points" });
  const found = await findEmailInput(page);
  assert.equal(found, null, "with two bare inputs there is no safe guess");
});

test("findEmailInput: polls until the input mounts", async () => {
  const root = new FakeEl({ tag: "div" });
  const page = new FakePage(root, { url: "https://accountscenter.meta.com/account_overview/contact_points" });
  let input = null;
  setTimeout(() => {
    input = root.append(new FakeEl({ tag: "input", attrs: { type: "text" } }));
  }, 30);
  const found = await findEmailInput(page, { timeoutMs: 500, pollMs: 10 });
  assert.ok(found, "the late-mounting input was found by polling");
  await found.fill("muse10example@devlink.bond");
  assert.equal(input.value, "muse10example@devlink.bond");
});

test("changeEmail: Add email with Meta's bare dialog input (live 5 Dec shape) — the full flow still completes", async () => {
  const f = accountsCenterFlow({ emailInputShape: "bare-dialog" });
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.emailInput.value, f.domainMail, "the muse mail was entered in the bare dialog input");
  assert.equal(f.doneBtn.clicked, 1, "Done was clicked once");
});

test("findEmailInput: a hidden radio before the bare dialog input is skipped", async () => {
  const root = new FakeEl({ tag: "div" });
  const dialog = root.append(new FakeEl({ tag: "div", attrs: { role: "dialog" } }));
  const radio = dialog.append(new FakeEl({ tag: "input", attrs: { type: "radio", name: "your-creation@gmail.com", value: "your-creation@gmail.com" } }));
  radio.visible = false;
  const input = dialog.append(new FakeEl({ tag: "input", attrs: { type: "text" } }));
  root.append(new FakeEl({ tag: "button", text: "Next" }));
  const page = new FakePage(root, { url: "https://accountscenter.meta.com/account_overview/contact_points" });
  const found = await findEmailInput(page);
  assert.ok(found, "the visible bare input was found, not the hidden radio");
  await found.fill("muse10example@devlink.bond");
  assert.equal(input.value, "muse10example@devlink.bond");
  assert.equal(radio.value, "your-creation@gmail.com", "the radio was never filled");
});

test("findEmailInput: a dialog with only a hidden radio — returns null, never guesses", async () => {
  const root = new FakeEl({ tag: "div" });
  const dialog = root.append(new FakeEl({ tag: "div", attrs: { role: "dialog" } }));
  const radio = dialog.append(new FakeEl({ tag: "input", attrs: { type: "radio", name: "your-creation@gmail.com", value: "your-creation@gmail.com" } }));
  radio.visible = false;
  const page = new FakePage(root, { url: "https://accountscenter.meta.com/account_overview/contact_points" });
  const found = await findEmailInput(page);
  assert.equal(found, null, "a hidden radio alone is not the email field");
});

test("findEmailInput: one visible text input among hidden radios on the page — found", async () => {
  const root = new FakeEl({ tag: "div" });
  const radio = root.append(new FakeEl({ tag: "input", attrs: { type: "radio", name: "your-creation@gmail.com", value: "your-creation@gmail.com" } }));
  radio.visible = false;
  const input = root.append(new FakeEl({ tag: "input", attrs: { type: "text" } }));
  const page = new FakePage(root, { url: "https://accountscenter.meta.com/account_overview/contact_points" });
  const found = await findEmailInput(page);
  assert.ok(found, "the single visible text input was found");
  await found.fill("muse10example@devlink.bond");
  assert.equal(input.value, "muse10example@devlink.bond");
});

// ---------- removeOldMail: the old Gmail is deleted (5 Dec 2026 dictation) ----------
// After the mail change, the creation Gmail is still a 2nd contact;
// the removal deletes it and the Accounts Center session signs
// out to the Meta login page. The script must NOT log back in.

test("removeOldMail: the full dictated removal deletes the old Gmail and lands on the Meta login page", async () => {
  const f = accountsCenterFlow({ removalEntry: "home" });
  // The Accounts Center tab exists after changeEmail's Done.
  f.context.openTab(f.acPage);
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(f.rmCardBtn.clicked, 1, "the Home card was clicked once");
  assert.equal(f.rmRowBtn.clicked, 1, "the Your-account mail row was clicked once");
  assert.equal(f.rmEditBtn.clicked, 1, "Add or edit contact info was clicked once");
  assert.equal(f.rmOldRowBtn.clicked, 1, "the old-mail row was clicked once");
  assert.equal(f.rmMuseRowBtn.clicked, 0, "the domain-mail row was never clicked");
  assert.equal(f.rmDeleteOptionBtn.clicked, 1, "Delete email address was clicked once");
  assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
  assert.equal(f.rmCancelBtn.clicked, 0, "Cancel was never clicked");
  assert.ok(f.shownTexts.includes(AC_TOAST_TEXT), "the deletion toast was shown: " + JSON.stringify(f.shownTexts));
  assert.ok(/auth\.meta\.com/i.test(f.acPage.url()), "the tab ended on the Meta login page: " + f.acPage.url());
  assert.ok(/log in with your meta account/i.test(f.shownTexts[f.shownTexts.length - 1]), "the login page text is showing");
});

test("removeOldMail: toast seen then the Accounts Center error page — removal still counts", async () => {
  // Live 5 Dec 2026 (muse11fkxo): the deletion toast showed,
  // then Meta showed "This Page isn't available" instead of the
  // login page — the account was logged out. The toast proves
  // the deletion, the error page proves the logout.
  const f = accountsCenterFlow({ removalEntry: "home", afterDelete: "error-page" });
  f.context.openTab(f.acPage);
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
  assert.ok(f.shownTexts.includes(AC_TOAST_TEXT), "the deletion toast was shown: " + JSON.stringify(f.shownTexts));
  assert.ok(f.shownTexts.includes(AC_ERROR_PAGE_TEXT), "the error page was shown: " + JSON.stringify(f.shownTexts));
  assert.ok(/accountscenter\.meta\.com/i.test(f.acPage.url()), "the tab stayed on Accounts Center: " + f.acPage.url());
});

test("removeOldMail: error page with NO deletion toast — not declared success", async () => {
  // The error page alone proves nothing without the toast — the
  // deletion may never have happened. Must fail, not succeed.
  const f = accountsCenterFlow({ removalEntry: "home", afterDelete: "error-no-toast" });
  f.context.openTab(f.acPage);
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, false, "removed: " + JSON.stringify(got));
  assert.ok(/no deletion toast/i.test(got.reason || ""), "reason names the missing toast: " + got.reason);
  assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
});

test("removeOldMail: no deletion toast at all — fails", async () => {
  const f = accountsCenterFlow({ removalEntry: "home", afterDelete: "no-toast" });
  f.context.openTab(f.acPage);
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, false, "removed: " + JSON.stringify(got));
  assert.ok(/no deletion toast/i.test(got.reason || ""), "reason names the missing toast: " + got.reason);
});

test("removeOldMail: old-mail row missing — fails without touching the domain-mail row", async () => {
  const f = accountsCenterFlow({ removalEntry: "home", noOldRow: true });
  f.context.openTab(f.acPage);
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, false, "removed: " + JSON.stringify(got));
  assert.ok(/old mail row/i.test(got.reason || ""), "reason names the missing row: " + got.reason);
  assert.equal(f.rmMuseRowBtn.clicked, 0, "the domain-mail row was never clicked");
  assert.equal(f.rmOldRowBtn.clicked, 0, "the old-mail row does not exist");
  assert.equal(f.rmDeleteBtn.clicked, 0, "Delete was never reached");
});

test("removeOldMail: confirmation Delete button missing — fails without clicking Cancel", async () => {
  const f = accountsCenterFlow({ removalEntry: "home", noConfirmDelete: true });
  f.context.openTab(f.acPage);
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, false, "removed: " + JSON.stringify(got));
  assert.ok(/delete/i.test(got.reason || ""), "reason names Delete: " + got.reason);
  assert.equal(f.rmDeleteOptionBtn.clicked, 1, "Delete email address was clicked");
  assert.equal(f.rmCancelBtn.clicked, 0, "Cancel was never clicked");
  assert.equal(f.rmDeleteBtn.clicked, 0, "no Delete button existed to click");
});

test("removeOldMail: entry already on Home after the change — no goto, the card click completes the removal", async () => {
  // The live state (5 Dec 17:57, Hanzla's screenshot): after the
  // mail change the tab stays on Home and just reloads — no
  // navigation is needed, and the old blind goto forced ANOTHER
  // reload that the one-shot R1 click landed before.
  const f = accountsCenterFlow({ removalEntry: "home" });
  let gotos = 0;
  const prevGoto = f.acPage.goto.bind(f.acPage);
  f.acPage.goto = async (url) => { gotos++; await prevGoto(url); };
  f.context.openTab(f.acPage);
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(gotos, 0, "no goto — the tab was already on Home");
  assert.equal(f.rmCardBtn.clicked, 1, "the Home card was clicked once");
  assert.equal(f.rmOldRowBtn.clicked, 1, "the old-mail row was clicked once");
  assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
  assert.ok(/auth\.meta\.com/i.test(f.acPage.url()), "the tab ended on the Meta login page: " + f.acPage.url());
});

test("removeOldMail: entry on the Contact info page — goes Home first, then the removal completes", async () => {
  // After changeEmail's Done the tab still sits on Contact info:
  // the entry goes Home (one goto) and waits for Home to settle
  // before the card click.
  const f = accountsCenterFlow({ removalEntry: "contact" });
  let gotos = 0;
  const prevGoto = f.acPage.goto.bind(f.acPage);
  f.acPage.goto = async (url) => { gotos++; await prevGoto(url); };
  f.context.openTab(f.acPage);
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(gotos, 1, "one goto — Contact info back to Home");
  assert.equal(f.rmCardBtn.clicked, 1, "the Home card was clicked once");
  assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
  assert.ok(/auth\.meta\.com/i.test(f.acPage.url()), "the tab ended on the Meta login page: " + f.acPage.url());
});

test("removeOldMail: the Home card appears only after the reload settles — polling finds it", async () => {
  // REGRESSION (muse11fkxo, 5 Dec 17:53): the reload after the
  // mail change was still in flight when R1 ran, so the one-shot
  // card click found nothing and failed — even though the card was
  // visible a moment later. The polling R1 click waits for it.
  const f = accountsCenterFlow({ removalEntry: "delayed-home" });
  f.context.openTab(f.acPage);
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(f.rmCardBtn.clicked, 1, "the late card was clicked once it appeared");
  assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
  assert.ok(/auth\.meta\.com/i.test(f.acPage.url()), "the tab ended on the Meta login page: " + f.acPage.url());
});

test("changeEmail: code entry clicks Next once, page auto-reloads to Home — no script-side navigation", async () => {
  // FINAL spec (Hanzla, 5 Dec 19:05): code enter → click Next →
  // don't reload — the page auto-reloads by itself after Next.
  // The change flow performs zero navigations after the code.
  const f = accountsCenterFlow({ codeAfterNext: "reload" });
  let gotos = 0;
  const prevGoto = f.acPage.goto.bind(f.acPage);
  f.acPage.goto = async (url) => { gotos++; await prevGoto(url); };
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.codeNextBtn.clicked, 1, "the code popup's Next was clicked exactly once");
  assert.equal(f.doneBtn.clicked, 0, "no Done exists on the auto-reload path");
  assert.equal(gotos, 0, "no goto/reload by the script anywhere in the change flow");
  assert.ok(f.shownTexts.includes(AC_HOME_AFTER_CHANGE_TEXT), "the page auto-reloaded to Home with the muse mail");
});

test("changeEmail: code Next click does nothing, popup stays open — fails loudly, change NOT declared", async () => {
  // Live 5 Dec 19:25 (muse11fkxo): the code was entered, the
  // log said "Code Next clicked", yet the popup stayed open —
  // and the change was declared complete anyway, because the
  // popup's own "We sent an email ... to <domain mail>" text
  // satisfied the mail check. The popup-gone gate must fail
  // loudly instead, and the mail must never be declared changed
  // while the popup is open.
  const f = accountsCenterFlow({ codeAfterNext: "stuck" });
  const logs = [];
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, false, "changed: " + JSON.stringify(got));
  assert.match(got.reason, /did not submit the confirmation code/, "reason: " + got.reason);
  assert.equal(f.codeNextBtn.clicked, 1, "Next was clicked once");
  assert.ok(!logs.some((m) => /Email changed to/.test(m)), "the change was never declared complete");
});

test("changeEmail: a hidden Next earlier in DOM order is skipped — the visible popup Next is clicked", async () => {
  // Live 5 Dec 19:27: the code popup's Next is a div[role=button]
  // and an earlier "Next" in DOM order (the underlying page's
  // button behind the modal) was returned first — its click timed
  // out, the error was swallowed, and the real button was never
  // tried. findControlMatching must skip hidden matches.
  const f = accountsCenterFlow({ codeAfterNext: "reload", hiddenNextFirst: true });
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.codeNextBtn.clicked, 1, "the visible popup Next was clicked");
  assert.equal(f.hiddenNextBtn.clicked, 0, "the hidden Next was never clicked");
});

test("changeEmail: the code Next click throws — fails loudly instead of reporting success", async () => {
  // clickControlMatching must return null when the Playwright
  // click throws/times out, not the label as success.
  const f = accountsCenterFlow({ codeAfterNext: "reload" });
  f.codeNextBtn.onClick = () => { throw new Error("locator.click: Timeout 5000ms exceeded"); };
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, false, "changed: " + JSON.stringify(got));
  assert.match(got.reason, /Could not find Next after entering the code/, "reason: " + got.reason);
});

test("changeEmail: Home card mounted behind the Your-account popup is skipped — the visible mail row is clicked", async () => {
  // Live 5 Dec 19:30: on the "Your account" popup the script
  // took ~40-50s to click the mail row — the Home card stayed
  // mounted behind the modal, its click timed out after 5s, then
  // the expect-wait burned the full 30s before the real row was
  // tried. clickExpecting must skip the hidden match outright,
  // so the click lands on the visible row at once.
  const f = accountsCenterFlow({ staleCardBehindPopup: true });
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: () => {},
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 100,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.rowBtn.clicked, 1, "the visible mail row was clicked");
  assert.equal(f.staleCardBtn.clicked, 0, "the covered Home card was never clicked");
});

test("removeOldMail: the domain-mail card lands only after the verification reload — polling waits, removal completes", async () => {
  // The domain mail appears on the Home tab only once verified
  // (Hanzla, 5 Dec 2026): Home is loaded but the card lands
  // late, after the auto-reload. The mail wait polls for it —
  // no goto, no forced reload.
  const f = accountsCenterFlow({ removalEntry: "delayed-mail" });
  let gotos = 0;
  const prevGoto = f.acPage.goto.bind(f.acPage);
  f.acPage.goto = async (url) => { gotos++; await prevGoto(url); };
  f.context.openTab(f.acPage);
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(gotos, 0, "no goto — the tab was already on Home");
  assert.equal(f.rmCardBtn.clicked, 1, "the late domain-mail card was clicked once it landed");
  assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
  assert.ok(/auth\.meta\.com/i.test(f.acPage.url()), "the tab ended on the Meta login page: " + f.acPage.url());
});

// ---------- PR #22 direct entry: contact_points first ----------
// Hanzla, 5 Dec 2026: after the muse.ai chat window opens, open
// accountscenter.meta.com/account_overview/contact_points DIRECTLY
// in a new tab — the Default contact info view, with "Add or edit
// contact info" right there. The Ctrl+, Settings step, the Meta
// Account click, and the profile card + mail row clicks are all
// skipped. Fallbacks: Home (card + row still run), then Settings.

test("changeEmail: direct contact_points entry — change completes, no Settings open, no Meta Account click", async () => {
  const f = accountsCenterFlow({ directEntry: true, codeAfterNext: "reload" });
  const logs = [];
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.metaRowEl.clicked, 0, "Meta Account never clicked — the direct entry skips Settings");
  assert.equal(f.cardBtn.clicked, 0, "the profile card never clicked");
  assert.equal(f.rowBtn.clicked, 0, "the mail row never clicked");
  assert.equal(f.emailInput.value, f.domainMail, "the target mail was entered");
  assert.equal(f.codeNextBtn.clicked, 1, "the code popup's Next was clicked");
  assert.ok(logs.some((m) => /opened directly \(contact_points\)/.test(m)), "the direct entry was logged: " + JSON.stringify(logs));
});

test("removeOldMail: direct contact_points entry — removal completes, zero card clicks", async () => {
  const f = accountsCenterFlow({ directEntry: true, removalEntry: "home" });
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(f.rmCardBtn.clicked, 0, "the Home card never clicked — the direct entry skips it");
  assert.equal(f.rmRowBtn.clicked, 0, "the mail row never clicked");
  assert.equal(f.rmOldRowBtn.clicked, 1, "the old-mail row was clicked once");
  assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
  assert.ok(/auth\.meta\.com/i.test(f.acPage.url()), "the tab ended on the Meta login page: " + f.acPage.url());
});

test("changeEmail: contact_points does not load usable — falls back to Home and still completes", async () => {
  const f = accountsCenterFlow({ directEntry: "fail", codeAfterNext: "reload" });
  const logs = [];
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.metaRowEl.clicked, 0, "Settings never used — the Home fallback sufficed");
  assert.equal(f.cardBtn.clicked, 1, "the Home card was clicked (Home fallback)");
  assert.equal(f.rowBtn.clicked, 1, "the mail row was clicked (Home fallback)");
  assert.ok(logs.some((m) => /trying Home/.test(m)), "the Home fallback was logged: " + JSON.stringify(logs));
});

test("changeEmail: Home fails too — falls back to the Settings route and still completes", async () => {
  const f = accountsCenterFlow({ directEntry: "fail-home", codeAfterNext: "reload" });
  const logs = [];
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 500,
    metaTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.metaRowEl.clicked, 1, "Meta Account clicked once (Settings fallback)");
  assert.equal(f.cardBtn.clicked, 1, "the Home card was clicked after Settings");
  assert.ok(logs.some((m) => /falling back to Settings/.test(m)), "the Settings fallback was logged: " + JSON.stringify(logs));
});

// ---------- PR #24: slow contact_points + already-open popups ----------
// Live 6 Dec 2026 (muse15zezj re-run): the direct contact_points
// goto timed out at 30s while the page loaded a little later over
// VPN, and the R1 card click failed while the "Default contact
// info" popup was already open. Fix: 60s goto + re-check the tab
// after a timeout + probe the entry state before the card click.

test("changeEmail: slow contact_points page (45s) still opens within the 60s goto timeout — direct entry completes", async () => {
  const f = accountsCenterFlow({ directEntry: true, gotoSlowMs: 45000, codeAfterNext: "reload" });
  const logs = [];
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.cardBtn.clicked, 0, "the profile card never clicked");
  assert.equal(f.rowBtn.clicked, 0, "the mail row never clicked");
  assert.ok(logs.some((m) => /opened directly \(contact_points\)/.test(m)), "the direct entry was logged: " + JSON.stringify(logs));
});

test("changeEmail: contact_points slower than 60s fails the direct entry and falls back — the change still completes", async () => {
  // 70s is past the new 60s goto timeout (and past the old 30s
  // too): the direct entry must fail, Home/Settings must take
  // over, and the change must still complete.
  const f = accountsCenterFlow({ directEntry: true, gotoSlowMs: 70000, codeAfterNext: "reload" });
  const logs = [];
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.ok(logs.some((m) => /still loading/.test(m)), "the slow goto was logged: " + JSON.stringify(logs));
  assert.ok(!logs.some((m) => /opened directly \(contact_points\)/.test(m)), "the direct entry really failed: " + JSON.stringify(logs));
});

test("changeEmail: contact_points goto times out but the tab already landed — continues on the direct tab, no Home fallback", async () => {
  // Live 6 Dec 2026: the goto timed out, but the navigation
  // landed a moment later — the tab IS on contact_points with
  // Default contact info showing. The script must continue
  // there instead of opening Home.
  const f = accountsCenterFlow({ directEntry: true, gotoSlowMs: 70000, gotoLate: true, codeAfterNext: "reload" });
  const logs = [];
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.cardBtn.clicked, 0, "the profile card never clicked — the direct tab was used");
  assert.equal(f.rowBtn.clicked, 0, "the mail row never clicked");
  assert.ok(logs.some((m) => /still loading/.test(m)), "the timed-out goto was logged: " + JSON.stringify(logs));
  assert.ok(logs.some((m) => /opened directly \(contact_points\)/.test(m)), "the direct entry was kept: " + JSON.stringify(logs));
  assert.ok(!logs.some((m) => /trying Home/.test(m)), "no Home fallback ran: " + JSON.stringify(logs));
});

test("changeEmail: Home fallback with Default contact info already open — skips card and mail row, clicks Add or edit contact info", async () => {
  // Live 6 Dec 2026: the popup was already open on Home while
  // the R1 card click failed — the script was one click away.
  const f = accountsCenterFlow({ directEntry: "fail", homePopup: "default-contact", codeAfterNext: "reload" });
  const logs = [];
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.cardBtn.clicked, 0, "the profile card never clicked — the popup was already open");
  assert.equal(f.rowBtn.clicked, 0, "the mail row never clicked");
  assert.equal(f.editBtn.clicked, 1, "Add or edit contact info was clicked once");
  assert.ok(logs.some((m) => /already open — card and mail row skipped/.test(m)), "the skip was logged: " + JSON.stringify(logs));
});

test("changeEmail: Home fallback with Your account already open — skips the card, clicks the mail row", async () => {
  const f = accountsCenterFlow({ directEntry: "fail", homePopup: "your-account", codeAfterNext: "reload" });
  const logs = [];
  const got = await changeEmail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    otpProvider: f.otpProvider,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    newTabTimeoutMs: 1000,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.changed, true, "changed: " + JSON.stringify(got));
  assert.equal(f.cardBtn.clicked, 0, "the profile card never clicked — Your account was already open");
  assert.equal(f.rowBtn.clicked, 1, "the mail row was clicked once");
  assert.ok(logs.some((m) => /already open — card skipped/.test(m)), "the skip was logged: " + JSON.stringify(logs));
});

test("removeOldMail: Home path with neither popup open — normal R1 card click runs", async () => {
  const f = accountsCenterFlow({ directEntry: "fail", removalEntry: "home" });
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(f.rmCardBtn.clicked, 1, "the Home card was clicked (normal R1 path)");
  assert.equal(f.rmRowBtn.clicked, 1, "the mail row was clicked");
  assert.equal(f.rmOldRowBtn.clicked, 1, "the old-mail row was clicked once");
  assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
});

test("removeOldMail: Home path with Default contact info already open — skips card and mail row", async () => {
  const f = accountsCenterFlow({ directEntry: "fail", removalEntry: "home-default-popup" });
  const logs = [];
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(f.rmCardBtn.clicked, 0, "the Home card never clicked — the popup was already open");
  assert.equal(f.rmRowBtn.clicked, 0, "the mail row never clicked");
  assert.equal(f.rmEditBtn.clicked, 1, "Add or edit contact info was clicked once");
  assert.ok(logs.some((m) => /already open — card and mail row skipped/.test(m)), "the skip was logged: " + JSON.stringify(logs));
});

test("removeOldMail: Home path with Your account already open — skips the card, clicks the mail row", async () => {
  const f = accountsCenterFlow({ directEntry: "fail", removalEntry: "home-your-account" });
  const logs = [];
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(f.rmCardBtn.clicked, 0, "the Home card never clicked — Your account was already open");
  assert.equal(f.rmRowBtn.clicked, 1, "the mail row was clicked once");
  assert.ok(logs.some((m) => /already open — card skipped/.test(m)), "the skip was logged: " + JSON.stringify(logs));
});

// ---------- PR #25: Home stays after the deletion (6 Dec 2026) ----------
// Live (muse17wzkh): the toast showed, but the page stayed on
// Accounts Center Home instead of navigating to the login page —
// the run failed with "Meta login page did not appear". The toast
// already proves the deletion, so toast + Home counts at once;
// with no toast the Home page alone proves nothing and Contact
// info must be probed.

test("removeOldMail: toast seen and the page stays on Home — removal counts at once, no probe", async () => {
  // Live 6 Dec 2026 (muse17wzkh): "toast aya tha", page stayed
  // on Home — the old code waited the full 30s for a login page
  // that never came and marked created_needs_removal.
  const f = accountsCenterFlow({ directEntry: true, removalEntry: "home", afterDelete: "home-toast" });
  const logs = [];
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
  assert.equal(f.rmEditBtn.clicked, 1, "Add or edit contact info was clicked once (R3 only — no probe ran)");
  assert.equal(f.rmCardBtn.clicked, 0, "the Home card never clicked — direct entry, and no probe ran");
  assert.ok(f.shownTexts.some((t) => /email address deleted/i.test(t) && /^home$/im.test(t)), "a view showed the toast on Home: " + JSON.stringify(f.shownTexts));
  assert.ok(logs.some((m) => /Home is showing after the deletion \(toast seen\)/.test(m)), "the Home-toast success was logged: " + JSON.stringify(logs));
});

test("removeOldMail: no toast but Home stays — Contact info probe finds the old mail gone, removal counts", async () => {
  const f = accountsCenterFlow({ directEntry: true, removalEntry: "home", afterDelete: "home-no-toast", probeOldGone: true });
  const logs = [];
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(f.rmCardBtn.clicked, 1, "the probe clicked the Home card once");
  assert.equal(f.rmRowBtn.clicked, 1, "the probe clicked the mail row once");
  assert.equal(f.rmEditBtn.clicked, 2, "Add or edit contact info was clicked twice (R3 + probe)");
  assert.ok(f.shownTexts.includes(AC_CONTACT_INFO_DOMAIN_ONLY_TEXT), "the probe opened Contact info with only the domain mail: " + JSON.stringify(f.shownTexts));
  assert.ok(logs.some((m) => /Contact info confirms the old mail is gone/.test(m)), "the probe success was logged: " + JSON.stringify(logs));
});

test("removeOldMail: no toast and Home stays — Contact info probe finds the old mail still listed, removal fails", async () => {
  const f = accountsCenterFlow({ directEntry: true, removalEntry: "home", afterDelete: "home-no-toast" });
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: () => {},
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, false, "removed: " + JSON.stringify(got));
  assert.ok(/still listed/i.test(got.reason || ""), "reason names the still-listed old mail: " + got.reason);
  assert.equal(f.rmEditBtn.clicked, 2, "the probe opened Contact info (R3 + probe)");
});

test("removeOldMail: toast seen and the page stays on contact_points — removal counts at the deadline", async () => {
  // The toast proves the deletion even when nothing navigates
  // at all — the run must not burn the account as
  // created_needs_removal for a missing login page.
  const f = accountsCenterFlow({ directEntry: true, removalEntry: "home", afterDelete: "toast-stays" });
  const logs = [];
  const got = await removeOldMail({
    page: f.page,
    context: f.context,
    gmail: f.gmail,
    domainMail: f.domainMail,
    onLog: (m) => logs.push(m),
    isStopped: () => false,
    stepTimeoutMs: 500,
    pollMs: 5,
  });
  assert.equal(got.removed, true, "removed: " + JSON.stringify(got));
  assert.equal(f.rmEditBtn.clicked, 1, "Add or edit contact info was clicked once (R3 only — no probe ran)");
  assert.ok(logs.some((m) => /stayed put after the deletion \(toast seen\)/.test(m)), "the stayed-put success was logged: " + JSON.stringify(logs));
});

// ---------- PR #18 retry path: already-logged-in accounts ----------
// A createAccount run that lands already-logged-in, with the
// Accounts Center fixture attached — the retry path's setup: the
// chat is loaded, Settings opens the panel (the Meta Account row
// is already in the DOM from the fixture), and the AC tab opens on
// the given entry state.
function retryAccountFlow({ removalEntry = "pre-change", directEntry = false } = {}) {
  const f = accountsCenterFlow({ removalEntry, directEntry });
  f.page.setState("https://muse.ai/", CHAT_TEXT);
  const settingsBtn = f.page._root.append(new FakeEl({ tag: "button", text: "Settings" }));
  settingsBtn.onClick = () => {
    f.page.setState("https://muse.ai/", SETTINGS_TEXT);
  };
  // Ctrl+, opens the Settings panel too (no 2s shortcut wait).
  f.page.keyboard.press = async () => {
    f.page.setState("https://muse.ai/", SETTINGS_TEXT);
  };
  // createAccount launches its own browser/context — point the
  // context at the fixture's, so the Accounts Center tab the Meta
  // Account row opens is the fixture's tab. The FIRST newPage is
  // createAccount's own muse.ai tab; later newPage calls are the
  // direct-entry Accounts Center tabs (PR #22). Without a
  // direct-entry newPage every call is the muse page itself.
  const browser = new FakeBrowser(f.page);
  browser.newContext = async () => {
    let calls = 0;
    return {
      ...f.context,
      newPage: async () => {
        calls++;
        if (directEntry && calls > 1) return f.context.newPage();
        return f.page;
      },
    };
  };
  return { ...f, browser, settingsBtn };
}

test("createAccount: already-logged-in retry, domain mail already a contact (2 mails) — removal runs, row status created", async () => {
  // muse11fkxo on re-run (5 Dec 2026): the mail is changed but
  // the old Gmail is still attached. The retry probes Contact
  // info, sees the domain mail already listed, skips the add and
  // removes the old Gmail only — the row becomes "created".
  const f = retryAccountFlow({ removalEntry: "home" });
  const logs = [];
  let otpCalls = 0;
  const provider = async () => {
    otpCalls++;
    throw new Error("OTP must not be fetched — the add is skipped when the mail is already a contact");
  };
  const restore = stubPlaywright(f.page, f.browser);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, stepTimeoutMs: 500, metaTimeoutMs: 500, onLog: (m) => logs.push(m), otpProvider: provider });
    assert.equal(row.status, "created", "row: " + JSON.stringify(row));
    assert.equal(row.gmail, "muse9xxxx@devlink.bond", "the row is on the domain mail");
    assert.equal(row.createdAt, null, "no createdAt — no new account was created");
    assert.equal(row.error, "");
    assert.equal(otpCalls, 0, "no OTP fetched — the add was skipped");
    assert.ok(logs.some((m) => /already a contact — skipping the add/.test(m)), "the probe's 2-mail branch was logged");
    assert.equal(f.metaRowEl.clicked, 1, "Meta Account was clicked once (the probe's reach)");
    assert.equal(f.rmOldRowBtn.clicked, 1, "the old-mail row was clicked once");
    assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
    assert.ok(/auth\.meta\.com/i.test(f.acPage.url()), "the tab ended on the Meta login page: " + f.acPage.url());
  } finally {
    restore();
  }
});

test("createAccount: already-logged-in retry, domain mail NOT a contact yet (1 mail) — the add runs, then the removal runs, row status created", async () => {
  // The 1-mail rule (Hanzla, 5 Dec 2026): only the creation
  // Gmail is a contact, so the retry adds the domain mail first
  // (changeEmail), then removes the old Gmail — full add-then-
  // remove flow, row becomes "created".
  const f = retryAccountFlow();
  const logs = [];
  const otpCalls = [];
  const provider = async ({ purpose }) => {
    otpCalls.push(purpose);
    return { code: "123456" };
  };
  const restore = stubPlaywright(f.page, f.browser);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, stepTimeoutMs: 500, metaTimeoutMs: 500, onLog: (m) => logs.push(m), otpProvider: provider });
    assert.equal(row.status, "created", "row: " + JSON.stringify(row));
    assert.equal(row.gmail, "muse9xxxx@devlink.bond", "the row is on the domain mail");
    assert.equal(row.createdAt, null, "no createdAt — no new account was created");
    assert.equal(row.error, "");
    assert.deepEqual(otpCalls, ["email-change"], "the code was fetched once, for the add");
    assert.ok(logs.some((m) => /not a contact yet — adding it first/.test(m)), "the probe's 1-mail branch was logged");
    assert.equal(f.emailInput.value, "muse9xxxx@devlink.bond", "the domain mail was entered in Add email");
    assert.equal(f.codeNextBtn.clicked, 1, "the code popup's Next was clicked");
    assert.equal(f.doneBtn.clicked, 1, "Done was clicked after Next");
    assert.equal(f.metaRowEl.clicked, 2, "Meta Account was clicked twice (probe reach + changeEmail step 1)");
    assert.equal(f.rmOldRowBtn.clicked, 1, "the old-mail row was clicked once");
    assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
    assert.ok(/auth\.meta\.com/i.test(f.acPage.url()), "the tab ended on the Meta login page: " + f.acPage.url());
  } finally {
    restore();
  }
});

test("createAccount: already-logged-in retry, 1 mail, the add fails — status created_needs_email_change, removal never runs", async () => {
  // The add's code never arrives: the row keeps the existing
  // created_needs_email_change status and the removal must NOT
  // run (there is no new mail to make default yet).
  const f = retryAccountFlow();
  const logs = [];
  let otpCalls = 0;
  const provider = async () => {
    otpCalls++;
    throw new Error("No OTP arrived within 120s.");
  };
  const restore = stubPlaywright(f.page, f.browser);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, stepTimeoutMs: 500, metaTimeoutMs: 500, onLog: (m) => logs.push(m), otpProvider: provider });
    assert.equal(row.status, "created_needs_email_change", "row: " + JSON.stringify(row));
    assert.equal(row.gmail, "your-creation@gmail.com", "the account stays on the creation Gmail");
    assert.equal(row.createdAt, null, "no createdAt — no new account was created");
    assert.ok(/No OTP arrived/.test(row.error || ""), "reason names the missing code: " + row.error);
    assert.equal(otpCalls, 1, "the code was fetched once, for the add");
    assert.equal(f.emailInput.value, "muse9xxxx@devlink.bond", "the domain mail was entered before the code wait");
    assert.equal(f.doneBtn.clicked, 0, "Done was never clicked — the add did not complete");
    assert.equal(f.rmCardBtn.clicked, 0, "the removal never ran — its Home card was never clicked");
    assert.equal(f.rmOldRowBtn.clicked, 0, "the old-mail row was never clicked");
    assert.equal(f.rmDeleteBtn.clicked, 0, "Delete was never clicked");
  } finally {
    restore();
  }
});

test("createAccount: already-logged-in retry via direct contact_points — probe skips card+row, removal runs, row status created", async () => {
  // PR #22: the retry reaches Accounts Center directly at
  // contact_points — the probe starts at "Add or edit contact
  // info", so the Home card + mail row are never clicked and
  // Settings is never opened. The 2-mail branch removes the old
  // Gmail only — the row becomes "created".
  const f = retryAccountFlow({ removalEntry: "home", directEntry: true });
  const logs = [];
  let otpCalls = 0;
  const provider = async () => {
    otpCalls++;
    throw new Error("OTP must not be fetched — the add is skipped when the mail is already a contact");
  };
  const restore = stubPlaywright(f.page, f.browser);
  try {
    const row = await createAccount({ ...SIGNUP_OPTS, stepTimeoutMs: 500, metaTimeoutMs: 500, onLog: (m) => logs.push(m), otpProvider: provider });
    assert.equal(row.status, "created", "row: " + JSON.stringify(row));
    assert.equal(row.gmail, "muse9xxxx@devlink.bond", "the row is on the domain mail");
    assert.equal(row.createdAt, null, "no createdAt — no new account was created");
    assert.equal(row.error, "");
    assert.equal(otpCalls, 0, "no OTP fetched — the add was skipped");
    assert.ok(logs.some((m) => /already a contact — skipping the add/.test(m)), "the probe's 2-mail branch was logged");
    assert.equal(f.metaRowEl.clicked, 0, "Meta Account never clicked — direct entry");
    assert.equal(f.rmCardBtn.clicked, 0, "the Home card never clicked");
    assert.equal(f.rmRowBtn.clicked, 0, "the mail row never clicked");
    assert.equal(f.rmOldRowBtn.clicked, 1, "the old-mail row was clicked once");
    assert.equal(f.rmDeleteBtn.clicked, 1, "Delete was clicked once");
    assert.ok(/auth\.meta\.com/i.test(f.acPage.url()), "the tab ended on the Meta login page: " + f.acPage.url());
  } finally {
    restore();
  }
});

// ---------- headed mode: the Settings hold ----------
// After an account is created, headed mode holds the window open on
// Settings so the mail can be changed right there — close the window
// and the next account starts. A Stop ends the hold at once, and the
// created account is still recorded (created_needs_email_change),
// not lost as a "stopped" row.

test("createAccount in headed mode: after Settings opens, the window is held open on Settings until it is closed", async () => {
  const { page, sentAt } = signupFlow();
  const logs = [];
  const browser = new FakeBrowser(page); // stays connected: the hold waits
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page, browser);
  let pending;
  try {
    pending = createAccount({
      ...SIGNUP_OPTS,
      headed: true,
      onLog: (m) => logs.push(m),
      otpProvider: provider,
    });
    // Wait for the Settings hold line to appear while the hold runs.
    const deadline = Date.now() + 30000;
    while (!logs.some((m) => /Settings khuli hui hai/.test(m))) {
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const holdAt = logs.findIndex((m) => /Settings khuli hui hai/.test(m));
    assert.ok(holdAt >= 0, "the Settings hold line was logged: " + JSON.stringify(logs));
    assert.ok(logs.some((m) => /Settings opened/.test(m)), "Settings opened before the hold");
    assert.equal(browser.closed, 0, "browser still open — the hold has not finished");
    // Now close the window: the hold ends and the row comes back.
    browser.disconnect();
    const row = await pending;
    assert.equal(row.status, "created_needs_email_change");
    assert.equal(row.gmail, "your-creation@gmail.com", "the account stays on the creation Gmail");
    // The fake Settings has no Meta Account control, so the
    // automated change fails fast and the row records why the
    // account still needs its mail changed by hand.
    assert.equal(row.error, "Could not find Meta Account in Settings.");
    assert.equal(browser.closed, 1, "browser closed after the hold");
  } finally {
    // Never leave a headed hold hanging the file: if the flow is
    // still in the hold, close the window so the run can finish.
    if (browser.isConnected()) browser.disconnect();
    if (pending) await pending.catch(() => {});
    restore();
  }
});

test("createAccount in headed mode: a Stop pressed during the Settings hold still records the created account", async () => {
  const { page, sentAt } = signupFlow();
  const logs = [];
  const browser = new FakeBrowser(page); // stays connected: the hold waits
  let stopped = false;
  const provider = recordingProvider([], () => ({
    code: "399912",
    dateMs: sentAt() + 50,
    from: "notification@email.meta.com",
    subject: "Use code 399912 to log in",
  }));
  const restore = stubPlaywright(page, browser);
  let pending;
  try {
    pending = createAccount({
      ...SIGNUP_OPTS,
      headed: true,
      onLog: (m) => logs.push(m),
      isStopped: () => stopped,
      otpProvider: provider,
    });
    // Wait for the Settings hold line, then press Stop.
    const deadline = Date.now() + 30000;
    while (!logs.some((m) => /Settings khuli hui hai/.test(m))) {
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(logs.some((m) => /Settings khuli hui hai/.test(m)), "the hold started: " + JSON.stringify(logs));
    stopped = true;
    const started = Date.now();
    const row = await pending;
    assert.ok(Date.now() - started < 3000, "the hold aborted promptly on Stop instead of waiting 5 minutes");
    assert.equal(row.status, "created_needs_email_change", "the created account is recorded, not lost as stopped");
    assert.ok(row.createdAt, "createdAt recorded — the account exists");
    assert.equal(browser.closed, 1, "browser closed after the stopped hold");
  } finally {
    if (browser.isConnected()) browser.disconnect();
    if (pending) await pending.catch(() => {});
    restore();
  }
});

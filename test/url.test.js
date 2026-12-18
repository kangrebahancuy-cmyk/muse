/**
 * url.test.js — trimToAccess + classifyCreationPage.
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { trimToAccess, classifyCreationPage } = require("../lib/url");

test("trimToAccess: drops everything after /access", () => {
  assert.equal(trimToAccess("https://muse.ai/access/verify?x=1"), "https://muse.ai/access");
  assert.equal(trimToAccess("https://muse.ai/access/verify#step"), "https://muse.ai/access");
  assert.equal(trimToAccess("https://muse.ai/access/"), "https://muse.ai/access");
  assert.equal(trimToAccess("https://muse.ai/access"), "https://muse.ai/access");
});

test("trimToAccess: no /access segment — unchanged", () => {
  assert.equal(trimToAccess("https://muse.ai/"), "https://muse.ai/");
  assert.equal(trimToAccess("https://muse.ai/login?next=/x"), "https://muse.ai/login?next=/x");
  assert.equal(trimToAccess(""), "");
});

test("trimToAccess: only the FIRST /access counts", () => {
  assert.equal(trimToAccess("https://muse.ai/access/access/verify"), "https://muse.ai/access");
});

test("classifyCreationPage: waitlist", () => {
  const r = classifyCreationPage({ url: "https://muse.ai/", title: "", text: "You're on the waitlist. We'll let you know when you can join." });
  assert.equal(r.state, "waitlist");
});

test("classifyCreationPage: alive chat", () => {
  const r = classifyCreationPage({ url: "https://muse.ai/", title: "Muse", text: "Ask Muse anything… New chat" });
  assert.equal(r.state, "alive");
});

test("classifyCreationPage: activation view (name choice) is the logged-in chat", () => {
  // The live 20:46 run (Hanzla, 1 Dec 2026): after the code on an
  // already-created account, Muse lands on "What would you like to
  // call me?" (Archer / Pip / Muse) inside the chat — "Chats"
  // sidebar, "Connected", the Settings button. The old classifier
  // called it unknown and the post-code poll burned the full 30s,
  // then FAILED, while the chat was right there. Text from the
  // real failure log (page text + button inventory).
  const text = [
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
  const r = classifyCreationPage({ url: "https://muse.ai/", title: "Chat — Muse", text });
  assert.equal(r.state, "alive");
  // The greeting alone (no question) with a chat signal is alive too.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "Hey Omar, I'm your personal agent. Chats Connected" }).state,
    "alive"
  );
});

test("classifyCreationPage: activation words without a chat signal stay unknown", () => {
  // The question + name choices, but no "Chats" / "Connected" /
  // Settings — a stray page quoting the view, not the chat.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "What would you like to call me? You can always change this later. Archer Pip Muse" }).state,
    "unknown"
  );
  // The greeting alone, no chat signal — also unknown.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "Hey, I'm your personal agent, not just a regular assistant." }).state,
    "unknown"
  );
});

test("classifyCreationPage: activation view by URL — chat text only is alive", () => {
  // Live 5 Dec 2026: after the disclosure click the app lands on
  // ?activation_view=setup. The route IS the activation view, so
  // chat text alone (no name-choice question) is a pass — the old
  // rule needed both and called this unknown.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/?activation_view=setup", title: "", text: "Chats\nConnected\nSettings" }).state,
    "alive"
  );
});

test("classifyCreationPage: activation view by URL — question text only is alive", () => {
  // Same text as the "stay unknown" test above, but ON the
  // activation URL: the question without a chat signal is a pass
  // there — the route itself is the signal.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/?activation_view=setup", title: "", text: "What would you like to call me? You can always change this later. Archer Pip Muse" }).state,
    "alive"
  );
});

test("classifyCreationPage: activation view by URL — a blank page stays unknown", () => {
  // A spinner-stuck page has no text: never a fake success, even
  // on the activation URL.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/?activation_view=setup", title: "", text: "" }).state,
    "unknown"
  );
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/?activation_view=setup", title: "", text: "   \n  " }).state,
    "unknown"
  );
});

test("classifyCreationPage: activation view by URL — full activation text is alive", () => {
  const text = [
    "Chats",
    "Hey Omar, I'm your personal agent, not just a regular assistant.",
    "What would you like to call me? You can always change this later.",
    "Archer",
    "Pip",
    "Muse",
    "Connected",
  ].join("\n");
  const r = classifyCreationPage({ url: "https://muse.ai/?activation_view=setup", title: "Chat — Muse", text });
  assert.equal(r.state, "alive");
  assert.match(r.reason, /activation view/);
});

test("classifyCreationPage: verification by URL and by text", () => {
  assert.equal(classifyCreationPage({ url: "https://muse.ai/verification", title: "", text: "hello" }).state, "needs_verification");
  assert.equal(classifyCreationPage({ url: "https://muse.ai/", title: "", text: "Verification required — complete verification to continue." }).state, "needs_verification");
});

test("classifyCreationPage: banned beats verification", () => {
  const r = classifyCreationPage({ url: "https://muse.ai/verification", title: "", text: "Muse is disabled for this account." });
  assert.equal(r.state, "banned");
});

test("classifyCreationPage: identity verification", () => {
  const r = classifyCreationPage({ url: "https://muse.ai/", title: "", text: "Verify your identity to continue." });
  assert.equal(r.state, "identity_verification");
});

test("classifyCreationPage: login page", () => {
  assert.equal(classifyCreationPage({ url: "https://muse.ai/login", title: "", text: "Welcome back" }).state, "login");
  assert.equal(classifyCreationPage({ url: "https://muse.ai/", title: "", text: "Log in to Muse to continue" }).state, "login");
});

test("classifyCreationPage: profile form (first name, last name, date of birth)", () => {
  const r = classifyCreationPage({
    url: "https://muse.ai/",
    title: "",
    text: "Tell us about yourself — First name, Last name, Date of birth. Continue.",
  });
  assert.equal(r.state, "profile");
});

test("classifyCreationPage: profile needs all three signals", () => {
  assert.notEqual(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "First name, Last name — continue." }).state,
    "profile"
  );
});

test("classifyCreationPage: profile beats the waitlist text", () => {
  const r = classifyCreationPage({
    url: "https://muse.ai/",
    title: "",
    text: "First name Last name Date of birth — join the waitlist after this step.",
  });
  assert.equal(r.state, "profile");
});

test("classifyCreationPage: disclosure by URL (the real /access/disclosure page)", () => {
  // Hanzla's screenshot (1 Dec 2026): muse.ai/access/disclosure,
  // "Get started with Muse", two sections, terms footer, one
  // Continue button.
  const r = classifyCreationPage({
    url: "https://muse.ai/access/disclosure",
    title: "",
    text: "Get started with Muse Your personal AI agent Hand off tasks, from sorting your inbox to booking a reservation. Muse keeps working while you get on with your day. You're in control Your agent can send messages, purchase, and act in connected apps with your approval. Review its work, as mistakes can happen. By continuing, you agree to the Muse Terms and Meta's AI Terms, which include important information about your rights and responsibilities. Learn more about Muse's approach to privacy in the Muse Privacy Policy. Continue",
  });
  assert.equal(r.state, "disclosure");
});

test("classifyCreationPage: disclosure by heading + Continue (no /disclosure in URL)", () => {
  const r = classifyCreationPage({
    url: "https://muse.ai/access",
    title: "",
    text: "Get started with Muse Your personal AI agent Continue",
  });
  assert.equal(r.state, "disclosure");
});

test("classifyCreationPage: disclosure (disclosure + Continue)", () => {
  const r = classifyCreationPage({
    url: "https://muse.ai/access",
    title: "",
    text: "Important disclosure about Muse — please read. Continue",
  });
  assert.equal(r.state, "disclosure");
});

test("classifyCreationPage: disclosure needs BOTH signals", () => {
  // "Disclosure" with no Continue button → unknown, not disclosure.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/access", title: "", text: "Disclosure: please read this." }).state,
    "unknown"
  );
  // "Continue" with no disclosure word → not disclosure (login here).
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "Log in to Muse to continue" }).state,
    "login"
  );
});

test("classifyCreationPage: disclosure never fires on chat / waitlist / profile text", () => {
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/", title: "Muse", text: "Ask Muse anything… New chat" }).state,
    "alive"
  );
  assert.equal(
    classifyCreationPage({
      url: "https://muse.ai/",
      title: "",
      text: "You're on the waitlist. We'll let you know when you can join.",
    }).state,
    "waitlist"
  );
  assert.equal(
    classifyCreationPage({
      url: "https://muse.ai/",
      title: "",
      text: "Tell us about yourself — First name, Last name, Date of birth. Continue.",
    }).state,
    "profile"
  );
});

test("classifyCreationPage: existing account (retry with a mail that already has one)", () => {
  // Hanzla, 1 Dec 2026, from his own manual logins: after the OTP,
  // no profile form — the page says the account already exists /
  // is already linked to a Meta profile, with Continue + Create new
  // account buttons. The REAL screenshot wording is covered by the
  // next test; this one keeps the "already" variants working.
  const text =
    "An account already exists for this email. This account is already linked to a Meta profile. Continue to use this account, or create a new account.";
  assert.equal(classifyCreationPage({ url: "https://muse.ai/", title: "", text }).state, "existing_account");
  // Variants of the wording.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "You already have an account. Continue or create a new account." }).state,
    "existing_account"
  );
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "This account is already linked. Continue or create a new account." }).state,
    "existing_account"
  );
});

test("classifyCreationPage: existing account — the REAL screen (screenshot, 1 Dec 2026 19:17 PKT)", () => {
  // The f63b041 detector missed this live: the run polled "unknown"
  // for 30s and failed while this screen was showing. The page NEVER
  // says "already" — it says "existing account" — and "Create new
  // account" is a link, not a button, so detection is on page text.
  const text = [
    "Continue with your Meta Account",
    "We found a Meta Account associated with your info. You can use Muse with your existing account, or create a new one instead.",
    "muse9xxxx@devlink.bond",
    "1 profile will have access to Muse",
    "Continue",
    "Create new account",
  ].join("\n");
  const r = classifyCreationPage({ url: "https://muse.ai/", title: "Muse — Your Personal AI Agent", text });
  assert.equal(r.state, "existing_account");
});

test("classifyCreationPage: existing account needs ALL THREE signals", () => {
  // "existing account" + Continue, but no Create-new-account link → not the screen.
  assert.notEqual(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "You can use Muse with your existing account. Continue" }).state,
    "existing_account"
  );
  // "existing account" + Create new account, but no Continue → not the screen.
  assert.notEqual(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "You can use Muse with your existing account, or create a new account." }).state,
    "existing_account"
  );
  // A login page that mentions "existing account" but has no
  // Create-new-account link is a login page, not the screen.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "Log in to Muse to continue. Log in to your existing account. Continue with Google." }).state,
    "login"
  );
  // A plain login page (Continue button, no "existing account" text) is a login page.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "Log in to Muse to continue. Continue with Google." }).state,
    "login"
  );
});

test("classifyCreationPage: existing account is not confused with profile / waitlist / disclosure", () => {
  // The profile form has no "already" text and no Create-new-account button.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "Tell us about yourself — First name, Last name, Date of birth. Continue." }).state,
    "profile"
  );
  // The waitlist has no "already" text and no Create-new-account button.
  assert.equal(
    classifyCreationPage({
      url: "https://muse.ai/access",
      title: "",
      text: "Join the waitlist for Muse Muse isn't available in your country or region yet. We'll let you know when it's available to you.",
    }).state,
    "waitlist"
  );
  // The disclosure has no "already" text and no Create-new-account button.
  assert.equal(
    classifyCreationPage({ url: "https://muse.ai/access/disclosure", title: "", text: "Get started with Muse Your personal AI agent Continue" }).state,
    "disclosure"
  );
  // And the existing-account screen is not a waitlist or a disclosure.
  const text = "An account already exists for this email. Continue to use this account, or create a new account.";
  assert.equal(classifyCreationPage({ url: "https://muse.ai/", title: "", text }).state, "existing_account");
  // Without the Create-new-account button it is NOT an existing-account screen.
  assert.notEqual(
    classifyCreationPage({ url: "https://muse.ai/", title: "", text: "An account already exists for this email. Continue." }).state,
    "existing_account"
  );
});

test("classifyCreationPage: unknown when nothing matches", () => {
  const r = classifyCreationPage({ url: "https://muse.ai/", title: "", text: "Something entirely different." });
  assert.equal(r.state, "unknown");
  assert.match(r.reason, /https:\/\/muse\.ai\//);
});

/**
 * otp.test.js — code extraction, Muse-only filter, latest pick, wait.
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { extractCode, isMuseOtpMail, pickLatestOtp, waitForOtp } = require("../lib/otp");

test("extractCode: first 6-digit code, or null", () => {
  assert.equal(extractCode("Your Muse code is 123456. It expires soon."), "123456");
  assert.equal(extractCode("Code: 987654"), "987654");
  assert.equal(extractCode("No code here."), null);
  // A 5-digit run is too short and a 7-digit run is not a 6-digit code —
  // the regex refuses both instead of grabbing a substring.
  assert.equal(extractCode("12345 is too short, 1234567 is too long"), null);
  assert.equal(extractCode(""), null);
});

test("isMuseOtpMail: Muse/Claude/Anthropic sender or subject", () => {
  assert.equal(isMuseOtpMail({ from: "noreply@muse.ai", subject: "Your code" }), true);
  assert.equal(isMuseOtpMail({ from: "team@anthropic.com", subject: "Sign-in code" }), true);
  assert.equal(isMuseOtpMail({ from: "x@y.com", subject: "Your Claude verification code" }), true);
});

test("isMuseOtpMail: Meta account-security senders count, others do not", () => {
  assert.equal(isMuseOtpMail({ from: "security@account.meta.com", subject: "Your verification code" }), true);
  assert.equal(isMuseOtpMail({ from: "notification@email.meta.com", subject: "123456 is your code" }), true);
  assert.equal(isMuseOtpMail({ from: "noreply@google.com", subject: "Your verification code" }), false);
  assert.equal(isMuseOtpMail({ from: "noreply@facebook.com", subject: "Your code" }), false);
});

test("pickLatestOtp: newest Muse code wins; stale and foreign codes ignored", () => {
  const msgs = [
    { code: "111111", dateMs: 1000, from: "noreply@muse.ai", subject: "Your code" },
    { code: "222222", dateMs: 3000, from: "security@account.meta.com", subject: "Your code" },
    { code: "333333", dateMs: 5000, from: "noreply@google.com", subject: "Your code" },
    { code: "444444", dateMs: 4000, from: "team@anthropic.com", subject: "Your code" },
  ];
  // Newest Muse-like code wins (444444 @ 4000 beats 222222 @ 3000);
  // the Google code @ 5000 is ignored entirely.
  assert.equal(pickLatestOtp(msgs, 0).code, "444444");
  // Only codes after `after` count — 222222 is too old now.
  assert.equal(pickLatestOtp(msgs, 3500).code, "444444");
  assert.equal(pickLatestOtp(msgs, 9999), null);
  assert.equal(pickLatestOtp([], 0), null);
  assert.equal(pickLatestOtp([{ code: "555555", dateMs: 100, from: "x@google.com", subject: "code" }], 0), null);
});

test("waitForOtp: returns the code when it shows up on a later attempt", async () => {
  let calls = 0;
  const found = await waitForOtp(
    async () => (++calls >= 3 ? { code: "123456" } : null),
    new Date(),
    { pollEveryMs: 5, maxMs: 5000, onLog: () => {} }
  );
  assert.equal(found.code, "123456");
  assert.equal(calls, 3);
});

test("waitForOtp: caps at maxMs with a plain error", async () => {
  await assert.rejects(
    waitForOtp(async () => null, new Date(), { pollEveryMs: 5, maxMs: 60, onLog: () => {} }),
    /No OTP arrived within/
  );
});

test("waitForOtp: the default poll interval is 5s (not 10s)", async () => {
  // Real timers, loose bounds — the only way to prove the default.
  // (2026-12-01: the 19:17 run took 11s from "Fetching OTP" to
  // "OTP found"; Gmail delivery dominates, but a 10s poll added up
  // to 10s of pure waiting after the mail landed.)
  let calls = 0;
  const at = [];
  const found = await waitForOtp(
    async () => {
      at.push(Date.now());
      return ++calls >= 2 ? { code: "123456" } : null;
    },
    new Date(),
    { onLog: () => {} }
  );
  assert.equal(found.code, "123456");
  const gap = at[1] - at[0];
  assert.ok(gap >= 4000, "second poll ~5s after the first, not at once: " + gap + "ms");
  assert.ok(gap < 9000, "second poll ~5s after the first, not 10s: " + gap + "ms");
});

test("waitForOtp: a lookup error is logged and polling continues", async () => {
  const lines = [];
  let calls = 0;
  const found = await waitForOtp(
    async () => {
      calls++;
      if (calls === 1) throw new Error("Gmail API is disabled");
      return { code: "654321" };
    },
    new Date(),
    { pollEveryMs: 5, maxMs: 5000, onLog: (m) => lines.push(m) }
  );
  assert.equal(found.code, "654321");
  assert.ok(lines.some((l) => l.includes("OTP lookup failed") && l.includes("Gmail API is disabled")));
});

test("waitForOtp: stopping ends the wait early", async () => {
  let stopped = false;
  setTimeout(() => { stopped = true; }, 20);
  await assert.rejects(
    waitForOtp(async () => null, new Date(), {
      pollEveryMs: 5,
      maxMs: 60000,
      onLog: () => {},
      isStopped: () => stopped,
    }),
    (err) => err.code === "STOPPED"
  );
});

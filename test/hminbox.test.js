/**
 * hminbox.test.js — HM Inbox domain-mail OTP fetch (mocked fetch,
 * no network): query shape, response parsing, after-filter,
 * Muse-only filter, error hints.
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const hm = require("../lib/hminbox");

function mailRow({ from, subject, text, otp, receivedAt }) {
  const fields = {
    addressId: { stringValue: "muse1-xxxx" },
    to: { stringValue: "muse1-xxxx@hminbox.bond" },
    from: { stringValue: from },
    subject: { stringValue: subject },
    text: { stringValue: text || "" },
    receivedAt: { timestampValue: receivedAt },
    read: { booleanValue: false },
  };
  if (otp) fields.otp = { stringValue: otp };
  return { document: { name: "projects/hm-inbox/databases/(default)/documents/mails/x", fields } };
}

function fakeFetch(rows, capture) {
  return async (url, opts) => {
    if (capture) capture.push({ url, opts });
    return { ok: true, status: 200, json: async () => rows };
  };
}

test("isHmInboxAddress / localPart", () => {
  assert.equal(hm.isHmInboxAddress("muse1-xxxx@hminbox.bond"), true);
  assert.equal(hm.isHmInboxAddress("  Muse1-G2WM@HMINBOX.BOND "), true);
  assert.equal(hm.isHmInboxAddress("muse9xxxx@devlink.bond"), false);
  assert.equal(hm.isHmInboxAddress("your-creation@gmail.com"), false);
  assert.equal(hm.isHmInboxAddress(""), false);
  assert.equal(hm.localPart("muse1-xxxx@hminbox.bond"), "muse1-xxxx");
});

test("buildQuery: mails where addressId == local, newest first, limit 5", () => {
  const q = hm.buildQuery("muse1-xxxx@hminbox.bond").structuredQuery;
  assert.deepEqual(q.from, [{ collectionId: "mails" }]);
  assert.equal(q.where.fieldFilter.field.fieldPath, "addressId");
  assert.equal(q.where.fieldFilter.op, "EQUAL");
  assert.equal(q.where.fieldFilter.value.stringValue, "muse1-xxxx");
  assert.deepEqual(q.orderBy, [{ field: { fieldPath: "receivedAt" }, direction: "DESCENDING" }]);
  assert.equal(q.limit, 5);
});

test("parseRunQueryResponse: stored otp field wins, text extraction fallback, junk rows dropped", () => {
  const msgs = hm.parseRunQueryResponse([
    mailRow({ from: "security@account.meta.com", subject: "Your code", otp: "482913", text: "code 111111", receivedAt: "2026-12-12T16:00:00Z" }),
    mailRow({ from: "noreply@muse.ai", subject: "Verify", text: "Your Muse code is 654321.", receivedAt: "2026-12-12T15:00:00Z" }),
    {}, // Firestore's no-match row
    { document: { fields: {} } }, // no receivedAt — dropped
    mailRow({ from: "x@y.com", subject: "hi", text: "no code", receivedAt: "2026-12-12T14:00:00Z" }),
  ]);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].code, "482913");
  assert.equal(msgs[1].code, "654321");
  assert.deepEqual(hm.parseRunQueryResponse([{}]), []);
  assert.deepEqual(hm.parseRunQueryResponse(null), []);
});

test("findLatestOtp: POSTs runQuery and returns newest Muse code after the cutoff", async () => {
  const after = new Date("2026-12-12T16:00:00Z");
  const rows = [
    // Newest overall but not a Muse mail — ignored.
    mailRow({ from: "noreply@google.com", subject: "Your code", otp: "999999", receivedAt: "2026-12-12T16:05:00Z" }),
    mailRow({ from: "security@account.meta.com", subject: "Your verification code", otp: "482913", receivedAt: "2026-12-12T16:02:00Z" }),
    // Stale code from an earlier attempt — ignored.
    mailRow({ from: "security@account.meta.com", subject: "Your verification code", otp: "111111", receivedAt: "2026-12-12T15:30:00Z" }),
  ];
  const capture = [];
  const found = await hm.findLatestOtp({ address: "muse1-xxxx@hminbox.bond", after, fetchImpl: fakeFetch(rows, capture) });
  assert.equal(found.code, "482913");
  assert.equal(capture.length, 1);
  assert.equal(capture[0].url, hm.RUN_QUERY_URL);
  assert.equal(capture[0].opts.method, "POST");
  const body = JSON.parse(capture[0].opts.body);
  assert.equal(body.structuredQuery.where.fieldFilter.value.stringValue, "muse1-xxxx");
});

test("findLatestOtp: clock-skew allowance, but a genuinely old code still never counts", async () => {
  const after = new Date("2026-12-12T16:00:00Z");
  // 10s before the cutoff (laptop clock ahead of the Worker) — counts.
  const skewed = [mailRow({ from: "security@account.meta.com", subject: "code", otp: "222222", receivedAt: "2026-12-12T15:59:50Z" })];
  const found = await hm.findLatestOtp({ address: "muse1-xxxx@hminbox.bond", after, fetchImpl: fakeFetch(skewed) });
  assert.equal(found.code, "222222");
  // 5 minutes before — stale, no code.
  const stale = [mailRow({ from: "security@account.meta.com", subject: "code", otp: "333333", receivedAt: "2026-12-12T15:55:00Z" })];
  assert.equal(await hm.findLatestOtp({ address: "muse1-xxxx@hminbox.bond", after, fetchImpl: fakeFetch(stale) }), null);
  // No mail at all — null, so waitForOtp keeps polling.
  assert.equal(await hm.findLatestOtp({ address: "muse1-xxxx@hminbox.bond", after, fetchImpl: fakeFetch([{}]) }), null);
});

test("findLatestOtp: 403 explains the Shared requirement, other errors carry the status", async () => {
  const after = new Date();
  const denied = async () => ({ ok: false, status: 403, json: async () => ({}) });
  await assert.rejects(
    hm.findLatestOtp({ address: "muse1-xxxx@hminbox.bond", after, fetchImpl: denied }),
    /HTTP 403.*Shared on https:\/\/hminbox\.bond\/mails/
  );
  const broken = async () => ({ ok: false, status: 500, json: async () => ({}) });
  await assert.rejects(
    hm.findLatestOtp({ address: "muse1-xxxx@hminbox.bond", after, fetchImpl: broken }),
    /HTTP 500/
  );
});

test("isEnabled: on by default, HM_INBOX_OTP=off disables", () => {
  const saved = process.env.HM_INBOX_OTP;
  try {
    delete process.env.HM_INBOX_OTP;
    assert.equal(hm.isEnabled(), true);
    process.env.HM_INBOX_OTP = "off";
    assert.equal(hm.isEnabled(), false);
    process.env.HM_INBOX_OTP = "on";
    assert.equal(hm.isEnabled(), true);
  } finally {
    if (saved === undefined) delete process.env.HM_INBOX_OTP;
    else process.env.HM_INBOX_OTP = saved;
  }
});

test("runner otpProvider: @hminbox.bond domain mail reads HM Inbox, no Gmail needed", async () => {
  const { Runner } = require("../lib/runner");
  const runner = new Runner({});
  runner.log = () => {};
  const savedFetch = globalThis.fetch;
  const savedEnv = process.env.HM_INBOX_OTP;
  delete process.env.HM_INBOX_OTP;
  globalThis.fetch = fakeFetch([
    mailRow({ from: "security@account.meta.com", subject: "Your verification code", otp: "482913", receivedAt: new Date(Date.now() + 1000).toISOString() }),
  ]);
  try {
    const found = await runner.otpProvider({
      inbox: "otp",
      address: "muse1-xxxx@hminbox.bond",
      after: new Date(),
      purpose: "email-change",
    });
    assert.equal(found.code, "482913");
  } finally {
    globalThis.fetch = savedFetch;
    if (savedEnv === undefined) delete process.env.HM_INBOX_OTP;
    else process.env.HM_INBOX_OTP = savedEnv;
  }
});

test("runner otpProvider: old-domain mail does NOT hit HM Inbox (manual/Gmail fallback)", async () => {
  const { Runner } = require("../lib/runner");
  const runner = new Runner({});
  runner.log = () => {};
  const savedFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("must not be called"); };
  try {
    // No Gmail token in the test env, so it waits for a typed code.
    const pending = runner.otpProvider({
      inbox: "otp",
      address: "muse9xxxx@devlink.bond",
      after: new Date(),
      purpose: "email-change",
    });
    assert.equal(runner.provideManualOtp("123456"), true);
    assert.equal((await pending).code, "123456");
    assert.equal(fetchCalls, 0, "HM Inbox is never queried for old-domain mails");
  } finally {
    globalThis.fetch = savedFetch;
  }
});

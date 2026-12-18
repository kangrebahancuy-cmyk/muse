/**
 * server.test.js — the /api/start gap field + the email.txt batch.
 *
 * The server runs on an ephemeral port with a stubbed Runner (no
 * browser, no real VPN, no real Gmail). Env is set BEFORE requiring
 * the server (it reads the results path + .ovpn dir + email.txt path
 * at require time). A fake .ovpn file makes the /api/start .ovpn
 * check pass. The batch is the tmp email.txt list (2 TARGET mails) —
 * every account is created with the plain creation Gmail, then
 * Settings opens so the mail can be changed to the next muse-mail:
 * every run attempts the whole list, and re-runs skip the mails
 * already created, so tests that start a run delete the results
 * file first.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "creator-server-"));
process.env.CREATE_GAP_MIN_MS = "5";
process.env.CREATE_GAP_MAX_MS = "10";
process.env.CREATOR_RESULTS_FILE = path.join(tmpDir, "results.json");
const resultsFile = process.env.CREATOR_RESULTS_FILE;
const ovpnDir = path.join(tmpDir, "ovpn");
fs.mkdirSync(ovpnDir, { recursive: true });
fs.writeFileSync(path.join(ovpnDir, "us-nyc.prod.surfshark.com.udp.ovpn"), "");
process.env.OVPN_DIR = ovpnDir;
process.env.CREATOR_GMAIL = "your-creation@gmail.com"; // the creation Gmail every account signs up with
// The batch list for every /api/start in this file.
const emailListFile = path.join(tmpDir, "email.txt");
const EMAIL_LIST_TEXT = "muse9xxxx@devlink.bond\nmuse10yyyy@myyportfolio.cyou\n";
fs.writeFileSync(emailListFile, EMAIL_LIST_TEXT);
process.env.CREATOR_EMAIL_LIST_FILE = emailListFile;

const test = require("node:test");
const assert = require("node:assert/strict");
const { server, runner, shutdown } = require("../server");
const { loadResults } = require("../lib/results");

// No browser, no tunnel: the run just records "created" rows —
// the stub stands in for the real engine (which returns
// created_needs_email_change rows now that it only opens Settings).
runner._createFn = async (opts) => ({
  gmail: opts.domainMail,
  domainMail: opts.domainMail,
  createdAt: "2026-12-01T06:00:00.000Z",
  accessedAt: "2026-12-01T06:01:00.000Z",
  status: "created",
  error: "",
  vpnLocation: "us-nyc",
});
runner._vpnFactory = () => ({
  locations: () => [{ id: "us-nyc", label: "US NYC", country: "us", file: "x.ovpn", files: ["x.ovpn"] }],
  disconnect: async () => {},
});

let port;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
});
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function postStart(body) {
  const r = await fetch(`http://127.0.0.1:${port}/api/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, body: d };
}

// A fresh batch: delete the results file so no mail is skipped as
// already created.
function freshResults() {
  try { fs.unlinkSync(resultsFile); } catch { /* already gone */ }
}

test("invalid gap values are rejected with 400 and no run starts", async () => {
  const bad = [
    { gapMinSec: -1, gapMaxSec: 0 },
    { gapMinSec: 0, gapMaxSec: -5 },
    { gapMinSec: 1.5, gapMaxSec: 2 },
    { gapMinSec: "abc", gapMaxSec: 0 },
    { gapMinSec: 10, gapMaxSec: 5 },
  ];
  for (let i = 0; i < bad.length; i++) {
    const { status, body } = await postStart({
      countries: ["us"],
      ...bad[i],
    });
    assert.equal(status, 400, "case " + JSON.stringify(bad[i]) + " should be 400, got " + status);
    assert.match(String(body.error || ""), /gap/i);
    assert.equal(runner.running, false);
  }
});

test("a missing email.txt is a 400 before any browser opens", async () => {
  fs.renameSync(emailListFile, emailListFile + ".bak");
  try {
    const { status, body } = await postStart({ countries: ["us"], gapMinSec: 0, gapMaxSec: 0 });
    assert.equal(status, 400);
    assert.match(String(body.error || ""), /email\.txt not found/);
    assert.equal(runner.running, false, "no run started");
  } finally {
    fs.renameSync(emailListFile + ".bak", emailListFile);
  }
});

test("a missing CREATOR_GMAIL is a 400 before any browser opens", async () => {
  const savedGmail = process.env.CREATOR_GMAIL;
  delete process.env.CREATOR_GMAIL;
  try {
    const { status, body } = await postStart({ countries: ["us"], gapMinSec: 0, gapMaxSec: 0 });
    assert.equal(status, 400);
    assert.match(String(body.error || ""), /CREATOR_GMAIL/);
    assert.equal(runner.running, false, "no run started");
  } finally {
    if (savedGmail !== undefined) process.env.CREATOR_GMAIL = savedGmail;
  }
});

test("an empty email.txt is a 400 before any browser opens", async () => {
  fs.writeFileSync(emailListFile, "\n");
  try {
    const { status, body } = await postStart({ countries: ["us"], gapMinSec: 0, gapMaxSec: 0 });
    assert.equal(status, 400);
    assert.match(String(body.error || ""), /email\.txt is empty/);
    assert.equal(runner.running, false, "no run started");
  } finally {
    fs.writeFileSync(emailListFile, EMAIL_LIST_TEXT);
  }
});

test("gap 0/0 starts a batch that runs back to back", async () => {
  freshResults();
  const started = Date.now();
  const { status, body } = await postStart({
    countries: ["us"],
    gapMinSec: 0,
    gapMaxSec: 0,
  });
  assert.equal(status, 202);
  assert.equal(body.total, 2, "the whole email.txt list, 2 mails");
  await runner._runPromise;
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, "gap-0 run took " + elapsed + "ms, expected < 2000ms");
  const rows = loadResults();
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.status === "created"));
  assert.deepEqual(rows.map((r) => r.gmail), ["muse9xxxx@devlink.bond", "muse10yyyy@myyportfolio.cyou"]);
  assert.deepEqual(rows.map((r) => r.domainMail), ["muse9xxxx@devlink.bond", "muse10yyyy@myyportfolio.cyou"], "the target mail is recorded on every row");
});

test("no gap fields falls back to the .env gap", async () => {
  freshResults();
  const { status } = await postStart({
    countries: ["us"],
  });
  assert.equal(status, 202);
  await runner._runPromise;
  const rows = loadResults();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].status, "created");
});

test("headed: true is accepted and forwarded to the run", async () => {
  freshResults();
  const seen = [];
  const prev = runner._createFn;
  runner._createFn = async (opts) => {
    seen.push(opts.headed);
    return prev(opts);
  };
  try {
    const { status, body } = await postStart({
      countries: ["us"],
      headed: true,
      gapMinSec: 0,
      gapMaxSec: 0,
    });
    assert.equal(status, 202);
    assert.equal(body.headed, true);
    await runner._runPromise;
    assert.deepEqual(seen, [true, true], "one call per mail in email.txt");
  } finally {
    runner._createFn = prev;
  }
});

test("start carries no start-VPN option — the VPN connects only at the waitlist bypass", async () => {
  freshResults();
  const seen = [];
  const prev = runner._createFn;
  runner._createFn = async (opts) => {
    seen.push(opts.vpnFromStart);
    return prev(opts);
  };
  try {
    const { status, body } = await postStart({
      countries: ["us"],
      vpnFromStart: true, // a stale client sending it must not revive the feature
      gapMinSec: 0,
      gapMaxSec: 0,
    });
    assert.equal(status, 202);
    assert.ok(!("vpnFromStart" in body), "no start-VPN field in the response");
    await runner._runPromise;
    assert.deepEqual(seen, [undefined, undefined], "the engine never receives a start-VPN flag");
  } finally {
    runner._createFn = prev;
  }
});

test("the Gmail connect accepts the creation Gmail and the OTP inbox", async () => {
  // which=creator starts OAuth for your-creation (signup OTPs arrive
  // in its own inbox); which=otp for your-otp-inbox (email-change OTPs
  // land there). No OAuth client is configured in the test env, so a
  // valid `which` fails later than validation — the point here is
  // that neither inbox is rejected as invalid.
  for (const which of ["creator", "otp"]) {
    const r = await fetch(`http://127.0.0.1:${port}/api/auth/gmail?which=${which}`);
    assert.notEqual(r.status, 400, "which=" + which + " is a valid inbox");
    const d = await r.json().catch(() => ({}));
    assert.ok(!/which must be/.test(String(d.error || "")), "no which-validation error for " + which);
  }
  const r = await fetch(`http://127.0.0.1:${port}/api/auth/gmail?which=bogus`);
  assert.equal(r.status, 400, "an unknown inbox is rejected");
  const d = await r.json().catch(() => ({}));
  assert.match(String(d.error || ""), /which must be creator or otp/);
});

test("the form has a headed checkbox, off by default, sent with the batch", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /<input type="checkbox" id="headed">/);
  assert.ok(html.includes("Show browser window"));
  assert.ok(!/id="headed"[^>]*checked/.test(html), "unchecked by default");
  assert.ok(html.includes('headed: $("headed").checked'));
});

test("the form has no VPN-from-start checkbox — the feature was removed", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.ok(!html.includes('id="vpn-from-start"'), "no start-VPN checkbox");
  assert.ok(!html.includes("Start the VPN"), "no start-VPN label");
  assert.ok(!html.includes("vpnFromStart"), "no start-VPN flag anywhere on the page");
});

test("the form defaults the gap to 0/0", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /id="gap-min"[^>]*value="0"/);
  assert.match(html, /id="gap-max"[^>]*value="0"/);
  assert.ok(html.includes("gapMinSec"));
  assert.ok(html.includes("gapMaxSec"));
});

test("the form exposes the email.txt batch controls and both Gmail connects", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.ok(!html.includes('id="mails"'), "no leftover mails textarea");
  assert.ok(!html.includes("fill-next"), "no fill-next button");
  assert.ok(!html.includes("connect-forward"), "no second Gmail connect button");
  assert.ok(!html.includes("/api/mails/next"), "no mails endpoint call");
  // No count input — the batch is the whole email.txt list.
  assert.ok(!html.includes('id="gmail"'), "no creation-Gmail input");
  assert.ok(!html.includes('id="count"'), "no how-many input");
  // Both Gmails are connected on the page: the creation Gmail
  // (signup OTPs) and the OTP inbox (email-change OTPs).
  assert.ok(html.includes('id="connect-creator"'), "creation-Gmail connect button");
  assert.ok(html.includes("which=creator"), "creation-Gmail auth link");
  assert.ok(html.includes("CREATOR_GMAIL"), "CREATOR_GMAIL reference");
  assert.ok(html.includes("your-creation@gmail.com"), "creation Gmail address");
  assert.ok(html.includes('id="gmail-creator"'), "creation Gmail card");
  // The batch is the email.txt list; the Gmail connect is the OTP inbox.
  assert.ok(html.includes('id="email-list-status"'), "email.txt status line");
  assert.ok(html.includes('id="connect-otp"'), "OTP-inbox connect button");
  assert.ok(html.includes("which=otp"), "OTP-inbox auth link");
  assert.ok(html.includes("Domain-mail OTP"), "domain-mail OTP card");
  assert.ok(html.includes("HM Inbox"), "HM Inbox named on the page");
  assert.ok(html.includes("email.txt"), "the mail list is named");
  assert.ok(html.includes('id="log"'), "logs sidebar stays");
  assert.ok(html.includes("layout"), "two-column layout");
});

test("shutdown: stops the run, drops the VPN, closes the server, exits 0 — and runs only once", async () => {
  // 2026-12-01: Ctrl+C orphaned openvpn.exe, which kept holding the
  // single ovpn-dco adapter — every later connect failed "in use".
  // The handler is wired with stubbed runner/server/exit (no real
  // server, no real VPN); the 5s force-exit timer is unref'd, so it
  // does not hold the test process open.
  let stopped = false;
  let disconnected = false;
  let closed = false;
  let exited = null;
  const fakeRunner = {
    stop: async () => { stopped = true; },
    disconnectVpn: async () => { disconnected = true; },
  };
  const fakeServer = { close: (cb) => { closed = true; cb(); } };
  const exit = (code) => { exited = code; };
  await shutdown("SIGINT", { runner: fakeRunner, server: fakeServer, exit });
  assert.equal(stopped, true, "the run is stopped first");
  assert.equal(disconnected, true, "the VPN is dropped before exit");
  assert.equal(closed, true, "the HTTP server is closed");
  assert.equal(exited, 0, "exits 0");
  // Second call is a no-op (the runs-once guard).
  let secondDisconnected = false;
  await shutdown("SIGTERM", {
    runner: { stop: async () => {}, disconnectVpn: async () => { secondDisconnected = true; } },
    server: { close: (cb) => cb() },
    exit: () => {},
  });
  assert.equal(secondDisconnected, false, "a second signal does nothing");
});

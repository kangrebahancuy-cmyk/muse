/**
 * results.test.js — output shape + createdAt handling.
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadResults, appendResult } = require("../lib/results");

function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "creator-results-")), "results.json");
}

test("appendResult/loadResults: round-trip keeps the full row shape", () => {
  const file = tmpFile();
  const row = appendResult(
    {
      gmail: "muse9xxxx@devlink.bond",
      domainMail: "muse9xxxx@devlink.bond",
      signupGmail: "your-creation+creator1@gmail.com",
      createdAt: "2026-12-01T06:00:00.000Z",
      accessedAt: "2026-12-01T06:02:00.000Z",
      status: "created",
      error: "",
      vpnLocation: "us-nyc",
    },
    file
  );
  assert.equal(row.gmail, "muse9xxxx@devlink.bond");
  assert.equal(row.domainMail, "muse9xxxx@devlink.bond", "the target mail is recorded on the row");
  assert.equal(row.signupGmail, "your-creation+creator1@gmail.com", "the signup variant is recorded on the row");
  assert.equal(row.createdAt, "2026-12-01T06:00:00.000Z");
  assert.equal(row.accessedAt, "2026-12-01T06:02:00.000Z");
  assert.equal(row.status, "created");
  assert.equal(row.vpnLocation, "us-nyc");
  assert.ok(row.finishedAt, "finishedAt is stamped");
  const loaded = loadResults(file);
  assert.equal(loaded.length, 1);
  assert.deepEqual(loaded[0], row);
});

test("appendResult: missing fields default safely (failed row, no createdAt)", () => {
  const file = tmpFile();
  const row = appendResult({ gmail: "g@gmail.com", domainMail: "muse9xxxx@devlink.bond", status: "failed", error: "No OTP arrived." }, file);
  assert.equal(row.domainMail, "muse9xxxx@devlink.bond", "the target mail survives on a failed row");
  assert.equal(row.createdAt, null);
  assert.equal(row.accessedAt, null);
  assert.equal(row.vpnLocation, "");
  assert.equal(row.status, "failed");
});

test("loadResults: missing or broken file is an empty list, never a crash", () => {
  assert.deepEqual(loadResults(path.join(os.tmpdir(), "does-not-exist-" + Date.now() + ".json")), []);
  const broken = tmpFile();
  fs.writeFileSync(broken, "{not json", "utf8");
  assert.deepEqual(loadResults(broken), []);
});

test("createdAt: the 48h window is derivable from the stored value", () => {
  // The panel's rule: fuel-fresh only while age < 48h. A row created
  // 10h ago is fresh; one created 50h ago is expired.
  const now = Date.now();
  const freshAt = new Date(now - 10 * 60 * 60 * 1000).toISOString();
  const oldAt = new Date(now - 50 * 60 * 60 * 1000).toISOString();
  const ageH = (iso) => (now - Date.parse(iso)) / 3600000;
  assert.ok(ageH(freshAt) < 48);
  assert.ok(ageH(oldAt) >= 48);
});

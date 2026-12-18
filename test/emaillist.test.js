/**
 * emaillist.test.js — email.txt is the batch: one muse-mail per
 * line, blanks + # comments skipped, duplicates removed, bad lines
 * fail fast naming the lines. Missing/empty = a clear human message
 * before any browser opens.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "creator-emaillist-"));

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseEmailListText, readEmailList } = require("../lib/emaillist");

test("parseEmailListText: blanks, comments and duplicates are dropped, order kept", () => {
  const mails = parseEmailListText(
    [
      "muse9xxxx@devlink.bond",
      "",
      "  muse10yyyy@myyportfolio.cyou  ",
      "# the 11 already-made mails are not in this file",
      "MUSE11ZZZZ@sideproject.cyou",
      "muse9xxxx@devlink.bond", // duplicate
      "MUSE10YYYY@myyportfolio.cyou", // duplicate, different case of the same mail
    ].join("\n")
  );
  assert.deepEqual(mails, [
    "muse9xxxx@devlink.bond",
    "muse10yyyy@myyportfolio.cyou",
    "muse11zzzz@sideproject.cyou",
  ]);
});

test("parseEmailListText: an invalid line fails fast naming it", () => {
  assert.throws(
    () => parseEmailListText("muse9xxxx@devlink.bond\nnot-an-email\nmuse10yyyy@myyportfolio.cyou\n"),
    (err) => {
      assert.match(err.message, /not-an-email/);
      assert.match(err.message, /not email addresses/);
      return true;
    }
  );
});

test("parseEmailListText: an empty file fails with a clear message", () => {
  assert.throws(() => parseEmailListText(""), /email\.txt is empty/);
  assert.throws(() => parseEmailListText("\n\n# only comments\n"), /email\.txt is empty/);
});

test("readEmailList: a missing file fails with a clear human message", () => {
  assert.throws(
    () => readEmailList(path.join(tmpDir, "no-such-email.txt")),
    (err) => {
      assert.match(err.message, /email\.txt not found/);
      assert.match(err.message, /one mail per line/);
      return true;
    }
  );
});

test("readEmailList: a sample file reads back in order", () => {
  const file = path.join(tmpDir, "email.txt");
  fs.writeFileSync(file, "muse9xxxx@devlink.bond\nmuse10yyyy@myyportfolio.cyou\n\nmuse11zzzz@sideproject.cyou\n");
  assert.deepEqual(readEmailList(file), [
    "muse9xxxx@devlink.bond",
    "muse10yyyy@myyportfolio.cyou",
    "muse11zzzz@sideproject.cyou",
  ]);
});

test("readEmailList: an empty file on disk fails before any browser opens", () => {
  const file = path.join(tmpDir, "empty.txt");
  fs.writeFileSync(file, "\n");
  assert.throws(() => readEmailList(file), /email\.txt is empty/);
});

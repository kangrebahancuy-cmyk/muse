/**
 * env.test.js — .env text parsing.
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseEnvText } = require("../env");

test("parseEnvText: keys, values, quotes, comments, blanks", () => {
  const parsed = parseEnvText(
    [
      "# a comment",
      "",
      "FORWARD_GMAIL=your-otp-inbox@gmail.com",
      "SURFSHARK_PASS=\"p@ss=word\"",
      "SINGLE='quoted value'",
      "EMPTY=",
      "NO_EQUALS_LINE",
      "  SPACED  =  trimmed  ",
    ].join("\n")
  );
  assert.equal(parsed.FORWARD_GMAIL, "your-otp-inbox@gmail.com");
  assert.equal(parsed.SURFSHARK_PASS, "p@ss=word");
  assert.equal(parsed.SINGLE, "quoted value");
  assert.equal(parsed.EMPTY, "");
  assert.equal(parsed.SPACED, "trimmed");
  assert.equal("NO_EQUALS_LINE" in parsed, false);
});

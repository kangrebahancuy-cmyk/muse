/**
 * results.js — the creator's output file.
 * ================================
 * Every account the script creates (or fails on) is appended to
 * data/results.json — one line per account, written atomically
 * (tmp file + rename) so a crash can never half-write it:
 *   {
 *     gmail,            // the mail the account ends up on: the
 *                       // target muse-mail when the email change
 *                       // succeeded (status "created"); the
 *                       // creation Gmail when the change did not
 *                       // happen (status "created_needs_email_change");
 *                       // the target muse-mail on a failed row.
 *     domainMail,       // the target muse-mail from email.txt
 *     signupGmail,      // the creation Gmail the account was created
 *                       // with (the plain CREATOR_GMAIL — the SAME
 *                       // Gmail for every account; signup with a
 *                       // variant does not work). "" on rows from
 *                       // before the creation Gmail was recorded.
 *     createdAt,        // ISO time the signup OTP was accepted — the
 *                       // account's creation time. The panel's 48h
 *                       // timer runs from here. null when creation failed.
 *     accessedAt,       // ISO time the chat first loaded (waitlist
 *                       // bypassed) — null when it never did.
 *     status,           // created | created_needs_email_change |
 *                       // failed | stopped
 *     error,            // short error text when status is failed
 *                       // (or why the email change did not happen)
 *     vpnLocation,      // US location id that worked ("" when none)
 *     finishedAt        // ISO time this row was written
 *   }
 *
 * "created" rows are the import source for the panel — their gmail
 * is the muse-mail, so a re-run skips exactly those mails.
 * "created_needs_email_change" rows are accounts that exist on the
 * creation Gmail but were never switched to their target mail:
 * the target mail has no "created" row, so a re-run retries it
 * (the retry signs in to the existing account and opens Settings
 * again), and the fuel import skips these rows until the change
 * is done.
 *
 * This file is the import source for the panel: Hanzla (or a later
 * import step) reads it and adds the accounts to the panel with their
 * createdAt. The script NEVER writes to the panel's Firestore —
 * no panel credentials live on the laptop.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "data");
// CREATOR_RESULTS_FILE overrides the path (used by the runner test so
// it never touches the real data/results.json).
const RESULTS_FILE = process.env.CREATOR_RESULTS_FILE || path.join(DATA_DIR, "results.json");

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadResults(resultsFile) {
  const file = resultsFile || RESULTS_FILE;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveResults(rows, resultsFile) {
  const file = resultsFile || RESULTS_FILE;
  ensureDataDir();
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/** Append one result row (adds finishedAt) and return the row. */
function appendResult(row, resultsFile) {
  const rows = loadResults(resultsFile);
  const full = {
    gmail: row.gmail || "",
    domainMail: row.domainMail || "",
    signupGmail: row.signupGmail || "",
    createdAt: row.createdAt || null,
    accessedAt: row.accessedAt || null,
    status: row.status || "failed",
    error: row.error || "",
    vpnLocation: row.vpnLocation || "",
    finishedAt: new Date().toISOString(),
  };
  rows.push(full);
  saveResults(rows, resultsFile);
  return full;
}

module.exports = {
  DATA_DIR,
  RESULTS_FILE,
  loadResults,
  saveResults,
  appendResult,
};

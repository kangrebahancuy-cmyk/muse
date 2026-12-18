/**
 * runner.js — the batch run: state, gaps, OTP provider, Stop.
 * ==========================================================
 * One run = every mail in email.txt (one per line), one at a time,
 * in order: create an account on that mail, record the result, then
 * wait the batch's gap before the next one. Every account is created
 * with the SAME plain creation Gmail (CREATOR_GMAIL —
 * your-creation@gmail.com): signup with a Gmail variant does not
 * work, so there is no per-account variant anymore. After the chat
 * loads, the engine only opens Settings — Hanzla changes the mail
 * to the target muse-mail there himself (he will dictate the steps
 * later) — so every row comes back "created_needs_email_change"
 * until then. The run is idempotent: mails that already have a
 * "created" row in data/results.json are skipped, so a re-run only
 * attempts the mails still missing.
 * The gap is set on the webpage ("Gap after each account",
 * seconds, 0 = no gap, the default) — the .env CREATE_GAP_MIN/MAX_MS
 * values are only the fallback when the batch sends no gap.
 * The batch remembers the US location that worked and tries it first
 * for the next account (one working location yields 10–20 accounts).
 * The VPN tunnel stays up across the batch and is disconnected only
 * when the run ends or is stopped.
 *
 * OTP provider: signup codes come from the creation Gmail (Gmail
 * auto-fetch when connected on the webpage). Domain-mail codes
 * (the email-change confirmation) come from HM Inbox
 * (hminbox.bond, lib/hminbox.js) — the muse-mails live there
 * since 12 Dec 2026, so no OTP Gmail token is needed for them;
 * old-domain mails still use the Gmail OTP inbox
 * (your-otp-inbox@gmail.com, where HM Mails forwarded). When no
 * auto-fetch applies, it asks the webpage — a manual OTP box
 * appears, Hanzla types the code, POST /api/otp resolves it.
 * Every wait is visible in the log with attempts + time left,
 * and the Stop button ends any wait within ~1s.
 *
 * OTP values are never stored in the log — only "OTP found" lines.
 */
"use strict";

const creator = require("./creator");
const gmailLib = require("./gmail");
const hmInboxLib = require("./hminbox");
const otpLib = require("./otp");
const resultsLib = require("./results");
const emailListLib = require("./emaillist");
const { VpnController, parseCountryList, readLocations, groupByCountry, COUNTRY_NAMES, DEFAULT_COUNTRIES } = require("./vpn");

const CREATE_GAP_MIN_MS = parseInt(process.env.CREATE_GAP_MIN_MS || "120000", 10);
const CREATE_GAP_MAX_MS = parseInt(process.env.CREATE_GAP_MAX_MS || "300000", 10);
const MANUAL_OTP_TIMEOUT_MS = parseInt(process.env.MANUAL_OTP_TIMEOUT_MS || "300000", 10);
const OTP_POLL_MAX_MS = parseInt(process.env.OTP_POLL_MAX_MS || "120000", 10);
const MAX_LOG_LINES = 1000; // a whole 10-account run stays visible on the webpage (was 200 — early lines vanished)

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function randomGapMs(min, max) {
  const lo = Math.max(0, min);
  const hi = Math.max(lo, max);
  return Math.round(lo + Math.random() * (hi - lo));
}

class Runner {
  constructor({ createFn, vpnFactory } = {}) {
    this._createFn = createFn || creator.createAccount;
    this._vpnFactory = vpnFactory || ((opts) => new VpnController(opts));
    this.running = false;
    this.stopped = false;
    this.current = null; // { index, total, gmail, step }
    this.logLines = []; // [{ t, msg }]
    this.workingLocation = null;
    this.failedLocations = new Set(); // city ids that failed in this run — never re-tried
    this.countries = null; // country codes for the current run (null = default list)
    this.pendingOtp = null; // { id, address, purpose, resolve, reject, deadlineMs }
    this.headed = false; // show the browser window this run (checkbox or CREATOR_HEADED=1)
    this._vpn = null;
    this._runPromise = null;
  }

  /** The .ovpn folder (OVPN_DIR or config/ovpn). */
  ovpnDir() {
    return process.env.OVPN_DIR || require("path").join(__dirname, "..", "config", "ovpn");
  }

  /** The ONE Gmail every account is created with (CREATOR_GMAIL in .env). There is no default: a run cannot start until it is set. */
  creatorGmail() {
    return (process.env.CREATOR_GMAIL || "").trim();
  }

  /** Countries this run (or the next one) uses, in priority order. */
  selectedCountries() {
    return this.countries || parseCountryList(process.env.VPN_COUNTRIES);
  }

  /**
   * Available locations on disk, grouped by country (for the webpage).
   * Keep the original preferred countries first, then add any country
   * codes and the unclassified group found in local .ovpn profiles.
   */
  vpnCountrySummary() {
    const all = readLocations(this.ovpnDir(), "*");
    const groups = groupByCountry(all);
    const counts = new Map(groups.map((g) => [g.code, g.count]));
    const names = new Map(groups.map((g) => [g.code, g.name]));
    const extras = groups.map((g) => g.code).filter((code) => !DEFAULT_COUNTRIES.includes(code)).sort();
    return [...DEFAULT_COUNTRIES, ...extras].map((code) => ({
      code,
      name: names.get(code) || COUNTRY_NAMES[code] || code.toUpperCase(),
      count: counts.get(code) || 0,
    }));
  }

  log(msg) {
    const line = { t: new Date().toISOString(), msg: String(msg) };
    this.logLines.push(line);
    if (this.logLines.length > MAX_LOG_LINES) this.logLines.shift();
    console.log("[creator] " + msg);
  }

  isStopped() {
    return this.stopped;
  }

  /**
   * The OTP provider the engine calls. `inbox` is "creator" (the
   * creation Gmail — your-creation@gmail.com; signup OTPs arrive in
   * its own inbox) or "otp" (the domain mail — the email-change
   * confirmation code). For @hminbox.bond mails the code is read
   * from HM Inbox (lib/hminbox.js; address must be Shared there);
   * old-domain mails use the Gmail OTP inbox
   * (your-otp-inbox@gmail.com) when connected. Otherwise wait for
   * a code typed on the webpage (pendingOtp). Throws on
   * stop/timeout.
   */
  async otpProvider({ inbox, address, after, purpose }) {
    if (this.isStopped()) {
      const err = new Error("Stopped.");
      err.code = "STOPPED";
      throw err;
    }
    // Domain mails live on HM Inbox (hminbox.bond) since 12 Dec
    // 2026: the email-change code is read from HM Inbox's
    // Firestore, no Gmail token needed. The address must be
    // created AND Shared on hminbox.bond/mails or the read is
    // denied. Old-domain mails keep the Gmail OTP inbox path
    // below; HM_INBOX_OTP=off forces that fallback too.
    if (inbox === "otp" && hmInboxLib.isHmInboxAddress(address) && hmInboxLib.isEnabled()) {
      this.log("Fetching OTP from HM Inbox (" + address + ") …");
      return otpLib.waitForOtp(
        (a) => hmInboxLib.findLatestOtp({ address, after: a }),
        after,
        {
          onLog: (m) => this.log(m),
          isStopped: () => this.isStopped(),
          maxMs: OTP_POLL_MAX_MS,
        }
      );
    }
    if (gmailLib.isConnected(inbox)) {
      this.log("Fetching OTP from Gmail (" + inbox + ") …");
      return otpLib.waitForOtp(
        (a) => gmailLib.findLatestOtp({ which: inbox, address, after: a }),
        after,
        {
          onLog: (m) => this.log(m),
          isStopped: () => this.isStopped(),
          maxMs: OTP_POLL_MAX_MS,
        }
      );
    }
    // Manual fallback: the webpage shows an OTP box.
    this.log("Gmail (" + inbox + ") is not connected — waiting for the code to be typed on the webpage (" + purpose + ", " + address + ").");
    return this._waitForManualOtp({ address, purpose });
  }

  _waitForManualOtp({ address, purpose }) {
    if (this.pendingOtp) {
      throw new Error("An OTP is already being waited for — answer it on the webpage first.");
    }
    return new Promise((resolve, reject) => {
      const id = Math.random().toString(36).slice(2, 10);
      const deadlineMs = Date.now() + MANUAL_OTP_TIMEOUT_MS;
      const timer = setTimeout(() => {
        if (this.pendingOtp && this.pendingOtp.id === id) {
          this.pendingOtp = null;
          reject(new Error("No OTP was typed within " + Math.ceil(MANUAL_OTP_TIMEOUT_MS / 1000) + "s."));
        }
      }, MANUAL_OTP_TIMEOUT_MS);
      this.pendingOtp = {
        id,
        address,
        purpose,
        deadlineMs,
        resolve: (code) => {
          clearTimeout(timer);
          this.pendingOtp = null;
          resolve({ code });
        },
        reject: (err) => {
          clearTimeout(timer);
          this.pendingOtp = null;
          reject(err);
        },
      };
    });
  }

  /** Resolve the pending manual OTP with the code typed on the webpage. Returns false when there is none. */
  provideManualOtp(code) {
    const pending = this.pendingOtp;
    if (!pending) return false;
    const clean = String(code || "").trim();
    if (!/^\d{6}$/.test(clean)) return "bad-code";
    pending.resolve(clean);
    return true;
  }

  /** Cancel a pending manual OTP wait (e.g. when stopping). */
  _cancelPendingOtp() {
    if (this.pendingOtp) {
      const err = new Error("Stopped.");
      err.code = "STOPPED";
      this.pendingOtp.reject(err);
    }
  }

  async _makeVpn() {
    const ovpnDir = this.ovpnDir();
    const countries = this.selectedCountries();
    // New provider-neutral names take priority as a pair. The legacy
    // Surfshark variables remain a fallback for existing .env files.
    const openvpnUser = process.env.OPENVPN_USER || "";
    const openvpnPass = process.env.OPENVPN_PASS || "";
    const hasOpenvpnCredentials = Boolean(openvpnUser || openvpnPass);
    const vpn = this._vpnFactory({
      ovpnDir,
      user: hasOpenvpnCredentials ? openvpnUser : (process.env.SURFSHARK_USER || ""),
      pass: hasOpenvpnCredentials ? openvpnPass : (process.env.SURFSHARK_PASS || ""),
      // Stream the openvpn process output live into the run log
      // (2026-12-01: print every log line).
      onLog: (m) => this.log(m),
    });
    const locations = vpn.locations(countries);
    if (!locations.length) {
      this.log("WARNING: no .ovpn profiles found for " + countries.join(", ").toUpperCase() + " in " + ovpnDir + " — add provider profiles to that folder first.");
      return { vpn: null, locations: [] };
    }
    const byCountry = groupByCountry(locations)
      .map((g) => g.name + " " + g.count)
      .join(", ");
    this.log("VPN: " + locations.length + " location(s) ready — " + byCountry + ".");
    return { vpn, locations };
  }

  /**
   * Start a batch. `emails` is the mail list from email.txt (the
   * server reads the file and passes it in) — the TARGET mails: each
   * account is created with the creation Gmail (CREATOR_GMAIL) and
   * then Settings is opened, so the mail can be changed to the next
   * mail in this list (Hanzla does the change himself for now).
   * `countries` (optional) is the list of country codes this run may
   * use, in priority order (US first by default). `gapMinMs`/`gapMaxMs`
   * (optional) override the gap for this run in milliseconds — 0/0
   * means no gap at all; omitted means the .env CREATE_GAP_MIN/MAX_MS
   * values. `headed` (optional) shows the browser window in slow
   * motion; it is on when true OR CREATOR_HEADED=1 in .env.
   * Fire-and-forget: the server calls this without awaiting; progress
   * lives in getStatus(). Returns false when a run is already going
   * or the mail list is empty.
   */
  start({ emails, countries, gapMinMs, gapMaxMs, headed }) {
    if (this.running) return false;
    if (!Array.isArray(emails) || !emails.length) return false;
    if (!this.creatorGmail()) {
      this.log("CREATOR_GMAIL is not set — set the creation Gmail in .env before starting a run.");
      return false;
    }
    this.running = true;
    this.stopped = false;
    this.workingLocation = null;
    this.failedLocations = new Set();
    this.countries = countries && countries.length ? parseCountryList(countries) : null;
    // Headed (visible browser): the form checkbox OR the .env
    // CREATOR_HEADED=1 fallback — either one opts in.
    this.headed = headed === true || creator.isHeadedEnv();
    // Per-batch gap override (ms). Undefined = fall back to the .env
    // CREATE_GAP_MIN/MAX_MS values. 0/0 = no gap at all.
    this.gapMinMs = gapMinMs;
    this.gapMaxMs = gapMaxMs;
    this._runPromise = this._run({ emails }).finally(() => {
      this.running = false;
      this.current = null;
    });
    return true;
  }

  async _run({ emails }) {
    // Idempotent re-runs: a mail that already has a "created" row in
    // results.json is skipped — only the mails still missing are
    // attempted. (A mail that failed before is re-tried: its row
    // says failed, not created.)
    const created = new Set(
      resultsLib.loadResults()
        .filter((r) => r.status === "created")
        .map((r) => String(r.gmail || "").toLowerCase())
    );
    const skipped = emails.filter((m) => created.has(String(m).toLowerCase()));
    const todo = emails.filter((m) => !created.has(String(m).toLowerCase()));
    const total = todo.length;
    // Every account signs up with the SAME plain creation Gmail
    // (CREATOR_GMAIL): signup with a Gmail variant does not work,
    // so there is no per-account variant to spend or run out of.
    const gmail = this.creatorGmail();
    const summary = []; // one row per attempted account, for the end-of-run summary
    this.log(
      "Run started — " + total + " mail(s) from email.txt" +
        (skipped.length ? " (" + skipped.length + " already created — skipping)" : "") +
        " (signing up every account with " + gmail + ")."
    );
    if (skipped.length) {
      for (const mail of skipped) this.log("Skipping " + mail + " — already created.");
    }
    const { vpn, locations } = await this._makeVpn();
    this._vpn = vpn;
    try {
      for (let i = 0; i < total; i++) {
        const domainMail = todo[i];
        if (this.isStopped()) {
          this.log("Stopped before account " + (i + 1) + ".");
          break;
        }
        // The same plain creation Gmail for every account — signup
        // with a variant does not work, so there is nothing to
        // spend or run out of.
        this.current = { index: i + 1, total, gmail: domainMail, step: "creating" };
        this.log("— Account " + (i + 1) + "/" + total + " (" + domainMail + ", created with " + gmail + ") —");
        let row;
        try {
          row = await this._createFn({
            gmail,
            domainMail,
            vpn,
            vpnLocations: locations,
            preferredLocation: this.workingLocation,
            failedLocations: this.failedLocations,
            otpProvider: (args) => this.otpProvider(args),
            onLog: (m) => this.log(m),
            isStopped: () => this.isStopped(),
            headed: this.headed,
          });
          if (row.vpnLocation) {
            const found = locations.find((l) => l.id === row.vpnLocation);
            if (found) this.workingLocation = found;
          }
          // The working city failed later in this account's bypass:
          // drop it so the next account does not try it again.
          if (this.workingLocation && this.failedLocations.has(this.workingLocation.id)) {
            this.log("Working location " + this.workingLocation.id + " failed — dropping it for the rest of the run.");
            this.workingLocation = null;
          }
        } catch (err) {
          if (creator.isStoppedError(err) || (err && err.code === "STOPPED")) {
            this.log("Stopped during account " + (i + 1) + ".");
            const stoppedRow = {
              gmail: domainMail,
              domainMail,
              signupGmail: gmail,
              createdAt: null,
              accessedAt: null,
              status: "stopped",
              error: "Stopped by admin.",
              vpnLocation: "",
            };
            resultsLib.appendResult(stoppedRow);
            summary.push(stoppedRow);
            break;
          }
          this.log("FAILED account " + (i + 1) + "/" + total + ": " + err.message);
          row = {
            gmail: domainMail,
            domainMail,
            signupGmail: gmail,
            createdAt: null,
            accessedAt: null,
            status: "failed",
            error: String(err.message || err).slice(0, 300),
            vpnLocation: "",
          };
        }
        resultsLib.appendResult(row);
        summary.push(row);
        this.log(
          "Result account " + (i + 1) + "/" + total + ": " + row.status +
            (row.createdAt ? " (created " + row.createdAt + ")" : "") +
            (row.error ? " — " + row.error : "")
        );
        // Gap before the next account. No gap after the last account.
        // 0 = no gap: the next account starts straight away. A Stop
        // during the gap ends the run.
        if (i < total - 1 && !this.isStopped()) {
          const gapMin = this.gapMinMs ?? CREATE_GAP_MIN_MS;
          const gapMax = this.gapMaxMs ?? CREATE_GAP_MAX_MS;
          const gap = randomGapMs(gapMin, gapMax);
          if (gap > 0) {
            this.log("Waiting " + Math.round(gap / 1000) + "s before the next account …");
            const waited = await creator.sleepInterruptible(gap, () => this.isStopped());
            if (!waited) {
              this.log("Stopped during the gap.");
              break;
            }
          } else {
            this.log("No gap — moving straight to the next account.");
          }
        }
      }
    } finally {
      if (this._vpn) {
        await this._vpn.disconnect().catch(() => {});
        this._vpn = null;
        this.log("VPN disconnected.");
      }
      // End-of-run summary (2026-12-01: print the whole run's logs) — every
      // account's outcome plus the totals, so the terminal shows the
      // whole run at a glance instead of only the last account.
      if (summary.length || skipped.length) {
        const createdCount = summary.filter((r) => r.status === "created").length;
        const needsChange = summary.filter((r) => r.status === "created_needs_email_change").length;
        const failed = summary.filter((r) => r.status === "failed").length;
        const stopped = summary.filter((r) => r.status === "stopped").length;
        this.log("— Run summary —");
        summary.forEach((r, idx) => {
          const reason = r.error ? " — " + String(r.error).slice(0, 120) : "";
          this.log("Account " + (idx + 1) + "/" + summary.length + ": " + r.status + reason);
        });
        this.log(
          "Total: " + createdCount + " created" +
            (needsChange ? ", " + needsChange + " created — email change pending" : "") +
            ", " + failed + " failed" +
            (stopped ? ", " + stopped + " stopped" : "") +
            (skipped.length ? ", " + skipped.length + " skipped (already created)" : "") + "."
        );
      }
      this.log("Run finished.");
    }
  }

  /**
   * Drop the VPN tunnel right now (the Ctrl+C handler in server.js).
   * Safe when no tunnel is up; the run's own finally also
   * disconnects, which is a no-op afterwards.
   */
  async disconnectVpn() {
    if (!this._vpn) return;
    await this._vpn.disconnect().catch(() => {});
    this._vpn = null;
  }

  /** Stop the run: the engine stops at its next check (~1s), the gap ends, the browser closes, the VPN drops. */
  async stop() {
    if (!this.running) return false;
    this.stopped = true;
    this._cancelPendingOtp();
    if (this._runPromise) await this._runPromise.catch(() => {});
    return true;
  }

  /**
   * The email.txt list as the dashboard shows it: how many mails
   * the file holds, how many already have a "created" row (skipped
   * on a re-run), and how many are still to do. Never throws — a
   * missing/empty file reports { available: false, error } so the
   * dashboard can say so instead of breaking /api/status.
   */
  emailListStatus() {
    try {
      const emails = emailListLib.readEmailList();
      const created = new Set(
        resultsLib.loadResults()
          .filter((r) => r.status === "created")
          .map((r) => String(r.gmail || "").toLowerCase())
      );
      const done = emails.filter((m) => created.has(m)).length;
      return { available: true, total: emails.length, created: done, remaining: emails.length - done, error: "" };
    } catch (err) {
      return { available: false, total: 0, created: 0, remaining: 0, error: err.message };
    }
  }

  getStatus() {
    const results = resultsLib.loadResults();
    return {
      running: this.running,
      stopped: this.stopped,
      current: this.current,
      log: this.logLines.slice(-MAX_LOG_LINES), // the full retained log — never just the last 80 (2026-12-01: print every log line)
      resultsCount: results.length,
      createdCount: results.filter((r) => r.status === "created").length,
      workingLocation: this.workingLocation ? this.workingLocation.id : null,
      failedLocations: [...this.failedLocations],
      selectedCountries: this.selectedCountries(),
      vpnCountries: this.vpnCountrySummary(),
      pendingOtp: this.pendingOtp
        ? { address: this.pendingOtp.address, purpose: this.pendingOtp.purpose, deadlineMs: this.pendingOtp.deadlineMs }
        : null,
      gmailConnected: { creator: gmailLib.isConnected("creator"), otp: gmailLib.isConnected("otp") },
      // Domain-mail OTPs come from HM Inbox (hminbox.bond) — no
      // Gmail token. enabled=false only when HM_INBOX_OTP=off.
      hmInbox: { domain: hmInboxLib.HM_INBOX_DOMAIN, enabled: hmInboxLib.isEnabled() },
      // The creation Gmail (.env CREATOR_GMAIL) and the legacy OTP
      // inbox (.env FORWARD_GMAIL, old-domain mails only — HM
      // Inbox mails need no Gmail); see the cards in the
      // dashboard. The
      // creation Gmail IS the signup identity: every account signs
      // up with it (signup with a variant does not work).
      creatorGmail: this.creatorGmail(),
      otpInbox: process.env.FORWARD_GMAIL || "",
      emailList: this.emailListStatus(),
      headed: Boolean(this.headed),
      results,
    };
  }
}

module.exports = { Runner, randomGapMs, CREATE_GAP_MIN_MS, CREATE_GAP_MAX_MS, MANUAL_OTP_TIMEOUT_MS, OTP_POLL_MAX_MS };

/**
 * vpn.js — Surfshark OpenVPN location rotation + tunnel control.
 * =============================================================
 * The creation flow needs a VPN location that Muse accepts. No
 * location works forever: the script tries them one by one
 * (connect → reload → check the page) until one gets past the
 * waitlist, then STAYS on it for the batch — Hanzla's experience is
 * that one working location yields 10–20 accounts.
 *
 * Large sets: Hanzla downloads ALL server files for each country
 * (the US alone has dozens of cities), so config/ovpn/ holds
 * hundreds of files. Rotation is CITY-level, not file-level: one
 * entry per city, tried in country order (US first) then
 * alphabetically — so attempts spread across cities instead of
 * hammering one city's servers. A city keeps all its server files:
 * if the tunnel fails to come up on one file, the next file for the
 * same city is tried (up to 3) before the city is written off.
 * Cities that fail are remembered for the WHOLE run (not per
 * account), so a later account never re-tries a city that already
 * failed in this run.
 *
 * Which countries? Only the countries where Muse is available
 * (confirmed by Hanzla): US, Canada, Japan, Singapore, Mexico,
 * Australia, United Kingdom — tried in that order, US first. The
 * list lives in VPN_COUNTRIES (.env) so it can change without
 * editing code; the webpage lets Hanzla pick which of them a run
 * uses. Surfshark names its UK servers "uk-*" — "uk" is accepted
 * as an alias for "gb" everywhere.
 *
 * Config lives only on the laptop, never in the repo:
 *   config/ovpn/*.ovpn  — Surfshark manual OpenVPN config files
 *                         (downloaded from your Surfshark account)
 *   .env                — SURFSHARK_USER / SURFSHARK_PASS
 * The username/password are written to a temp credentials file for
 * OpenVPN and deleted the moment the tunnel goes down. They are never
 * logged, never printed, never stored anywhere else.
 *
 * Windows note: OpenVPN needs Administrator rights. Run the terminal
 * as Administrator, or install OpenVPN with its service. The binary
 * path comes from OPENVPN_BIN or the PATH ("openvpn").
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

// Countries where Muse is available (confirmed by Hanzla) — the
// script only tries VPN servers in these countries, in this order.
// This list is Muse-availability-driven, not arbitrary.
const COUNTRY_NAMES = {
  us: "United States",
  ca: "Canada",
  jp: "Japan",
  sg: "Singapore",
  mx: "Mexico",
  au: "Australia",
  gb: "United Kingdom",
};
const DEFAULT_COUNTRIES = ["us", "ca", "jp", "sg", "mx", "au", "gb"];

// How many server files to try in one city before writing the city
// off. A city can have dozens of servers; three failures in a row
// means the city (not just one server) is the problem.
const MAX_FILES_PER_CITY = 3;

// Surfshark names its UK servers "uk-*"; treat "uk" as "gb".
function normalizeCountry(code) {
  const c = String(code || "").trim().toLowerCase();
  return c === "uk" ? "gb" : c;
}

/**
 * Parse the country list from .env / the webpage (string "us,ca,jp"
 * or array ["us", "ca"]). Unknown/invalid codes are dropped, "uk"
 * becomes "gb", duplicates are removed. Unset input (undefined, null
 * or an empty string) returns the default list (US, Canada, Japan,
 * Singapore, Mexico, Australia, UK). An explicitly empty array means
 * "no countries" and stays empty — so unchecking every country on
 * the webpage is an error, not a silent fallback to all of them.
 */
function parseCountryList(value) {
  if (value === undefined || value === null) return [...DEFAULT_COUNTRIES];
  const parts = Array.isArray(value) ? value : String(value).split(",");
  const nonEmpty = parts.map((s) => String(s).trim()).filter(Boolean);
  if (!nonEmpty.length) return Array.isArray(value) ? [] : [...DEFAULT_COUNTRIES];
  const list = [];
  for (const raw of nonEmpty) {
    const code = normalizeCountry(raw);
    // Only known Muse-available countries count — a typo like "ux"
    // is dropped instead of becoming a country with zero servers.
    if (code in COUNTRY_NAMES && !list.includes(code)) list.push(code);
  }
  return list;
}

/**
 * Parse a Surfshark .ovpn filename into a location id + label.
 * Filenames look like: us-nyc.prod.surfshark.com_udp.ovpn,
 * us-lax-v123.prod.surfshark.com_tcp.ovpn, de-ber.prod.surfshark.com_udp.ovpn
 * (the real Surfshark downloads use an UNDERSCORE before udp/tcp;
 * the older dot form, ...com.udp.ovpn, is also accepted).
 * The id is the part before ".prod.surfshark.com" (e.g. "us-nyc").
 * Returns null when the name does not parse.
 */
function parseOvpnFilename(filename) {
  const base = String(filename || "").trim();
  const m = base.match(/^([a-z]{2}(?:-[a-z0-9]+)*?)(?:-v\d+)?\.prod\.surfshark\.com[._](?:udp|tcp)\.ovpn$/i);
  if (!m) return null;
  const id = m[1].toLowerCase();
  return { id, label: id.toUpperCase().replace(/-/g, " ") };
}

/** The country code of a location ("us" for us-nyc, "gb" for uk-lon). */
function countryOf(loc) {
  const id = String((loc && loc.id) || "").toLowerCase();
  const m = id.match(/^([a-z]{2})-/);
  return m ? normalizeCountry(m[1]) : "";
}

/**
 * Build the ordered location list from .ovpn filenames, for the given
 * countries (in priority order — the first country is tried first).
 * Only files whose country is in the list are returned. One entry per
 * CITY (not per file): a city keeps ALL its server files (udp first),
 * so the tunnel can fall back to another server in the same city.
 * Entries are ordered by country priority, then alphabetically by
 * city — attempts spread across cities instead of hammering one.
 * Input: array of filenames (or full paths — the basename is used).
 * Returns [{ id, label, country, file, files }] where file is the
 * first (preferred) server file and files is every file for the city.
 */
function listLocations(files, countries) {
  const order = parseCountryList(countries);
  const rank = new Map(order.map((c, i) => [c, i]));
  const byId = new Map();
  for (const entry of files || []) {
    const name = path.basename(String(entry || ""));
    const parsed = parseOvpnFilename(name);
    if (!parsed) continue;
    const country = countryOf(parsed);
    if (!rank.has(country)) continue;
    if (!byId.has(parsed.id)) {
      byId.set(parsed.id, { ...parsed, country, file: entry, files: [entry] });
    } else {
      byId.get(parsed.id).files.push(entry);
    }
  }
  // Per city: udp files first (preferred), then tcp, each in filename order.
  // (The separator before udp/tcp is "." in old names, "_" in real downloads.)
  for (const loc of byId.values()) {
    loc.files.sort((a, b) => {
      const aUdp = /[._]udp\.ovpn$/i.test(a) ? 0 : 1;
      const bUdp = /[._]udp\.ovpn$/i.test(b) ? 0 : 1;
      return aUdp - bUdp || String(a).localeCompare(String(b));
    });
    loc.file = loc.files[0];
  }
  return [...byId.values()].sort(
    (a, b) => rank.get(a.country) - rank.get(b.country) || a.id.localeCompare(b.id)
  );
}

/**
 * Read the .ovpn directory and return the ordered location list for
 * the given countries. Returns [] when the folder is missing (the
 * caller reports it as "no configs yet" instead of crashing).
 */
function readLocations(ovpnDir, countries) {
  try {
    const names = fs.readdirSync(ovpnDir);
    return listLocations(names.map((n) => path.join(ovpnDir, n)), countries);
  } catch {
    return [];
  }
}

/**
 * Group a location list by country: [{ code, name, count, locations }]
 * in the order the countries first appear in the list.
 */
function groupByCountry(locations) {
  const groups = new Map();
  for (const loc of locations || []) {
    const code = countryOf(loc);
    if (!code) continue;
    if (!groups.has(code)) {
      groups.set(code, { code, name: COUNTRY_NAMES[code] || code.toUpperCase(), count: 0, locations: [] });
    }
    const g = groups.get(code);
    g.count++;
    g.locations.push(loc);
  }
  return [...groups.values()];
}

/**
 * Pick the next location to try. Pure rotation over the list:
 * start at `fromIndex` (0 = fresh), skip every id in `failed` (a Set
 * or array of ids already tried and failed in this run), wrap around
 * once. Returns { location, index } or null when every location has
 * been tried.
 */
function nextLocation(locations, fromIndex, failed) {
  const list = locations || [];
  if (!list.length) return null;
  // `failed` is a Set (the runner's shared set) or an array — the
  // docstring promises both, and bypassWaitlist passes the Set.
  // (2026-12-01: a Set here used to throw — Set has no .map — so the
  // first live waitlist bypass would have crashed on the first pick.)
  const failedList = failed instanceof Set ? [...failed] : failed || [];
  const failedSet = new Set(failedList.map((f) => String(f).toLowerCase()));
  for (let step = 0; step < list.length; step++) {
    const index = (fromIndex + step) % list.length;
    const loc = list[index];
    if (!failedSet.has(String(loc.id).toLowerCase())) {
      return { location: loc, index };
    }
  }
  return null;
}

/**
 * Build the openvpn command line for one location. The credentials
 * file path is passed in (the controller creates it); --auth-nocache
 * keeps OpenVPN from caching the password in memory longer than the
 * run. Returns { bin, args } — never includes the credentials.
 *
 * --disable-dco (2026-12-02): OpenVPN 2.7 defaults to the DCO
 * driver, but on this laptop every connect fails with "CreateFile
 * failed on ovpn-dco device: Access is denied" + "All ovpn-dco
 * adapters on this system are currently in use or disabled" — even
 * with Device Manager showing everything OK, no process holding the
 * adapter (taskkill finds no openvpn.exe), and the Surfshark app
 * itself failing the same way. --disable-dco makes OpenVPN use the
 * tap-windows6 driver instead, bypassing the broken DCO path
 * entirely. (OpenVPN 2.7 removed the wintun driver, so TAP is the
 * only non-DCO driver; the TAP adapters are present on this laptop.)
 */
function buildOpenVpnCommand({ bin, ovpnFile, credsFile }) {
  return {
    bin: bin || "openvpn",
    args: ["--config", ovpnFile, "--auth-user-pass", credsFile, "--auth-nocache", "--disable-dco"],
  };
}

/**
 * VpnController — one tunnel at a time, driven by the creator engine.
 * `deps` is for tests only: { spawnFn, fsModule } lets tests stub the
 * child process without running OpenVPN.
 *
 *   const vpn = new VpnController({ ovpnDir, user, pass, bin });
 *   await vpn.connect(location);   // throws on timeout / bad exit
 *   vpn.isConnected();             // true while the tunnel is up
 *   await vpn.disconnect();        // kills openvpn, deletes creds file
 *
 * The tunnel is "up" when OpenVPN prints "Initialization Sequence
 * Completed". Disconnect kills the process and removes the temp
 * credentials file (created under os.tmpdir, mode 0600).
 */
class VpnController {
  constructor({ ovpnDir, user, pass, bin, connectTimeoutMs, onLog, deps } = {}) {
    this.ovpnDir = ovpnDir || "";
    this.user = user || "";
    this.pass = pass || "";
    this.bin = bin || process.env.OPENVPN_BIN || "openvpn";
    this.connectTimeoutMs = connectTimeoutMs || parseInt(process.env.VPN_CONNECT_TIMEOUT_MS || "30000", 10);
    // onLog streams the openvpn process output live to the terminal
    // (2026-12-01: "sare logs print" — a silent connect hid slow and
    // failing tunnels). Every stdout/stderr line is streamed as
    // "[vpn] ..."; nothing secret ever passes through openvpn output.
    this._onLog = typeof onLog === "function" ? onLog : null;
    this._spawn = (deps && deps.spawnFn) || spawn;
    this._fs = (deps && deps.fsModule) || fs;
    this._os = (deps && deps.osModule) || require("os");
    this._proc = null;
    this._credsFile = null;
    this._current = null; // location object while connected
    this._ready = false;
  }

  locations(countries) {
    return readLocations(this.ovpnDir, countries);
  }

  isConnected() {
    return Boolean(this._proc && this._ready);
  }

  currentLocation() {
    return this._current;
  }

  _writeCredsFile() {
    const tmp = this._os.tmpdir();
    const file = path.join(tmp, `muse-creator-creds-${process.pid}-${Date.now()}.txt`);
    this._fs.writeFileSync(file, this.user + "\n" + this.pass + "\n", { mode: 0o600 });
    return file;
  }

  _removeCredsFile() {
    if (!this._credsFile) return;
    try {
      this._fs.unlinkSync(this._credsFile);
    } catch { /* already gone */ }
    this._credsFile = null;
  }

  /**
   * Kill a spawned openvpn process and wait until it is really gone.
   * Returns immediately when there is no process or it is already
   * dead (Node sets exitCode/signalCode once it has exited).
   * Otherwise SIGTERM, then SIGKILL after `graceMs` if it is still
   * alive — the wait is bounded, never open-ended.
   *
   * (2026-12-01: a timed-out connect used to just reject and leave
   * the process running — it kept holding the single ovpn-dco
   * adapter, so every later attempt in the run failed with "All
   * ovpn-dco adapters … in use or disabled". A failed attempt must
   * never leave a live process behind.)
   */
  _killProc(proc, graceMs = 1500) {
    if (!proc) return Promise.resolve();
    if ((proc.exitCode !== null && proc.exitCode !== undefined) || proc.signalCode) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          try { if (typeof proc.kill === "function") proc.kill("SIGKILL"); } catch { /* ignore */ }
          resolve();
        }
      }, graceMs);
      proc.on("exit", () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve();
        }
      });
      try { if (typeof proc.kill === "function") proc.kill("SIGTERM"); } catch { /* ignore */ }
    });
  }

  /**
   * Connect to one city. A city keeps several server files — the
   * tunnel is tried on each in turn (udp first, up to
   * MAX_FILES_PER_CITY) until one comes up. A tunnel failure on one
   * server file does not write the city off; only when every tried
   * file fails does connect() throw. The credentials file is written
   * once for the whole city and removed only when connect gives up
   * (or on disconnect).
   */
  async connect(location) {
    if (!location || (!location.file && !(location.files && location.files.length))) {
      throw new Error("No VPN location given.");
    }
    if (!this.user || !this.pass) {
      throw new Error("Surfshark login is missing — set SURFSHARK_USER and SURFSHARK_PASS in .env.");
    }
    await this.disconnect();
    this._credsFile = this._writeCredsFile();
    const files = (location.files && location.files.length ? location.files : [location.file]).slice(0, MAX_FILES_PER_CITY);
    let lastErr = null;
    for (let i = 0; i < files.length; i++) {
      try {
        await this._connectOne(location, files[i]);
        return location;
      } catch (err) {
        lastErr = err;
        // _connectOne guarantees the failed process is dead before it
        // rejects (killed + awaited — see _killProc), so the next
        // server file in this city starts with a free adapter.
        this._proc = null;
        this._ready = false;
      }
    }
    this._removeCredsFile();
    throw new Error(
      "Could not connect to " + location.id + " (tried " + files.length + " server file(s)): " + (lastErr ? lastErr.message : "unknown error")
    );
  }

  /** One tunnel attempt on one server file. Resolves when OpenVPN prints "Initialization Sequence Completed". */
  _connectOne(location, ovpnFile) {
    const { bin, args } = buildOpenVpnCommand({ bin: this.bin, ovpnFile, credsFile: this._credsFile });
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          this._proc = null;
          this._ready = false;
          // A failed attempt must never leave a live process behind:
          // a timed-out openvpn keeps holding the ovpn-dco adapter,
          // so every later attempt fails with "in use or disabled".
          // Kill it and wait until it is gone BEFORE the rejection
          // lands, so the next file/city starts clean.
          this._killProc(proc).then(() => reject(err));
        } else {
          this._ready = true;
          this._current = location;
          resolve(location);
        }
      };
      const timer = setTimeout(() => {
        finish(new Error("VPN did not come up within " + Math.round(this.connectTimeoutMs / 1000) + "s (" + location.id + ")."));
      }, this.connectTimeoutMs);
      let proc;
      try {
        proc = this._spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        finish(new Error("Could not start OpenVPN (" + bin + "): " + err.message));
        return;
      }
      this._proc = proc;
      let stderr = "";
      // Stream the process output LIVE (prefix "[vpn] ") instead of
      // swallowing it: a connect that hangs or fails mid-handshake
      // must be visible while it happens, not only as a 200-char
      // tail after the fact. The stderr tail is still kept for the
      // early-exit error below.
      const emitLines = (buf) => (d) => {
        buf.text += String(d);
        const parts = buf.text.split("\n");
        buf.text = parts.pop();
        for (const line of parts) {
          const trimmed = line.replace(/\r$/, "").trim();
          if (trimmed && this._onLog) this._onLog("[vpn] " + trimmed);
        }
      };
      const outBuf = { text: "" };
      const errBuf = { text: "" };
      proc.stdout.on("data", (d) => {
        emitLines(outBuf)(d);
        if (String(d).includes("Initialization Sequence Completed")) finish(null);
      });
      proc.stderr.on("data", (d) => {
        emitLines(errBuf)(d);
        stderr += String(d).slice(-500);
      });
      proc.on("error", (err) => finish(new Error("OpenVPN failed to start: " + err.message)));
      proc.on("exit", (code) => {
        if (!settled) finish(new Error("OpenVPN exited early (code " + code + "). " + stderr.trim().slice(0, 200)));
      });
    });
  }

  async disconnect() {
    const proc = this._proc;
    this._proc = null;
    this._ready = false;
    this._current = null;
    this._removeCredsFile();
    if (!proc) return;
    await this._killProc(proc, 3000);
  }
}

module.exports = {
  COUNTRY_NAMES,
  DEFAULT_COUNTRIES,
  MAX_FILES_PER_CITY,
  normalizeCountry,
  parseCountryList,
  parseOvpnFilename,
  countryOf,
  listLocations,
  readLocations,
  groupByCountry,
  nextLocation,
  buildOpenVpnCommand,
  VpnController,
};

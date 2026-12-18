/**
 * vpn.js — provider-neutral OpenVPN profile rotation + tunnel control.
 * ===================================================================
 * The program uses the OpenVPN client with local .ovpn profiles. A
 * profile may come from any provider, including a free service; OpenVPN
 * is the client/protocol, not a VPN server or free-server directory.
 * Profiles that need no login work without credentials. For providers
 * that require a login, OPENVPN_USER / OPENVPN_PASS are optional.
 *
 * Profiles live locally in config/ovpn (or OVPN_DIR), never in git.
 * Existing Surfshark profile names are still grouped city-by-city and
 * their legacy SURFSHARK_USER / SURFSHARK_PASS variables remain valid.
 * Other .ovpn files are accepted too: a filename beginning with a
 * country code (for example, us-new-york.ovpn) is grouped under that
 * country; names without a detectable country appear under Other.
 *
 * Credentials, when configured, are written to a temporary file for
 * OpenVPN only and deleted when the tunnel goes down. They are never
 * logged or printed. Only use .ovpn profiles from a provider you trust:
 * OpenVPN profiles can contain directives that affect the local system.
 *
 * Windows note: OpenVPN may need Administrator rights. Run the terminal
 * as Administrator, or install OpenVPN with its service. The binary
 * path comes from OPENVPN_BIN or the PATH ("openvpn").
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

// Preserve the existing preferred country order. Profiles for any
// other two-letter country code are also supported, plus an "other"
// group for generic filenames whose country cannot be inferred.
const OTHER_COUNTRY = "other";
const COUNTRY_NAMES = {
  us: "United States",
  ca: "Canada",
  jp: "Japan",
  sg: "Singapore",
  mx: "Mexico",
  au: "Australia",
  gb: "United Kingdom",
  [OTHER_COUNTRY]: "Other / unclassified",
};
const DEFAULT_COUNTRIES = ["us", "ca", "jp", "sg", "mx", "au", "gb"];
const REGION_NAMES = typeof Intl.DisplayNames === "function"
  ? new Intl.DisplayNames(["en"], { type: "region" })
  : null;

function countryName(code) {
  if (COUNTRY_NAMES[code]) return COUNTRY_NAMES[code];
  try {
    const name = REGION_NAMES && REGION_NAMES.of(String(code).toUpperCase());
    if (name && name.toLowerCase() !== String(code).toLowerCase()) return name;
  } catch { /* unknown region code */ }
  return String(code || "").toUpperCase();
}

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
 * or array ["us", "ca"]). A two-letter ISO-style code and "other"
 * are accepted; "uk" becomes "gb" and duplicates are removed. Unset
 * input returns the preferred default countries. An explicitly empty
 * array means "no countries" and stays empty — so unchecking every
 * country on the webpage is an error, not a silent fallback to all.
 */
function parseCountryList(value) {
  if (value === undefined || value === null) return [...DEFAULT_COUNTRIES];
  const parts = Array.isArray(value) ? value : String(value).split(",");
  const nonEmpty = parts.map((s) => String(s).trim()).filter(Boolean);
  if (!nonEmpty.length) return Array.isArray(value) ? [] : [...DEFAULT_COUNTRIES];
  const list = [];
  for (const raw of nonEmpty) {
    const code = normalizeCountry(raw);
    if ((code === OTHER_COUNTRY || /^[a-z]{2}$/.test(code)) && !list.includes(code)) list.push(code);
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

/**
 * Parse a non-Surfshark OpenVPN profile. Generic profiles are kept
 * one-per-file. A leading country code plus dash/underscore (for
 * example, "de-berlin.ovpn" or "JP_server_12.ovpn") puts the profile
 * in that country's group; everything else is shown under "Other".
 */
function parseGenericOvpnFilename(filename) {
  const normalized = String(filename || "").trim().replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  if (!/\.ovpn$/i.test(base)) return null;
  const stem = base.slice(0, -5);
  const id = stem.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "").slice(0, 80);
  if (!id) return null;
  const prefix = stem.match(/^([a-z]{2})(?:[-_]|(?=\d)|$)/i);
  const country = prefix ? normalizeCountry(prefix[1]) : OTHER_COUNTRY;
  return { id, label: id.replace(/[._-]+/g, " ").toUpperCase(), country };
}

/** The country code of a location ("us" for us-nyc, "gb" for uk-lon). */
function countryOf(loc) {
  if (!loc) return "";
  const id = String(loc.id || "").toLowerCase();
  const m = id.match(/^([a-z]{2})-/);
  if (m) return normalizeCountry(m[1]);
  const country = normalizeCountry(loc.country || "");
  return country === OTHER_COUNTRY || /^[a-z]{2}$/.test(country) ? country : "";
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
  // "*" / "all" is used only for dashboard discovery so it can show
  // every installed profile. Normal run selections remain explicit.
  const includeAll = countries === "*" || String(countries || "").trim().toLowerCase() === "all";
  const order = includeAll ? [...DEFAULT_COUNTRIES] : parseCountryList(countries);
  const rank = new Map(order.map((c, i) => [c, i]));
  const byId = new Map();
  for (const entry of files || []) {
    const name = path.posix.basename(String(entry || "").replace(/\\/g, "/"));
    const parsed = parseOvpnFilename(name) || parseGenericOvpnFilename(name);
    if (!parsed) continue;
    const country = parsed.country || countryOf(parsed);
    if (!includeAll && !rank.has(country)) continue;
    if (!byId.has(parsed.id)) {
      byId.set(parsed.id, { ...parsed, country, file: entry, files: [entry] });
    } else {
      byId.get(parsed.id).files.push(entry);
    }
  }
  // For Surfshark's same-city UDP/TCP files, prefer UDP then sort by
  // filename. Generic profiles stay one-per-file and use the same order.
  for (const loc of byId.values()) {
    loc.files.sort((a, b) => {
      const aUdp = /[._]udp\.ovpn$/i.test(a) ? 0 : 1;
      const bUdp = /[._]udp\.ovpn$/i.test(b) ? 0 : 1;
      return aUdp - bUdp || String(a).localeCompare(String(b));
    });
    loc.file = loc.files[0];
  }
  return [...byId.values()].sort((a, b) => {
    const aRank = rank.has(a.country) ? rank.get(a.country) : Number.MAX_SAFE_INTEGER;
    const bRank = rank.has(b.country) ? rank.get(b.country) : Number.MAX_SAFE_INTEGER;
    return aRank - bRank || a.country.localeCompare(b.country) || a.id.localeCompare(b.id);
  });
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
      groups.set(code, { code, name: countryName(code), count: 0, locations: [] });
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
 * Build the OpenVPN command line for one profile. Credentials are
 * optional: profiles that authenticate themselves or need no login
 * are launched as-is. When a credentials file is supplied,
 * --auth-nocache asks OpenVPN not to retain the password. The return
 * value never includes the credentials themselves.
 *
 * --disable-dco avoids compatibility problems with DCO drivers on
 * systems whose OpenVPN/TAP setup is not healthy. The profile is still
 * responsible for its own protocol, remote, certificates, and routes.
 */
function buildOpenVpnCommand({ bin, ovpnFile, credsFile }) {
  const args = ["--config", ovpnFile];
  if (credsFile) args.push("--auth-user-pass", credsFile, "--auth-nocache");
  args.push("--disable-dco");
  return { bin: bin || "openvpn", args };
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
 * Completed". Disconnect kills the process and removes the optional
 * temp credentials file (created under os.tmpdir, mode 0600).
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
   * Connect to one location. Surfshark city groups can keep several
   * server files — the tunnel is tried on each in turn (udp first, up to
   * MAX_FILES_PER_CITY) until one comes up. A tunnel failure on one
   * server file does not write the location off; only when every tried
   * file fails does connect() throw. When both credentials are set,
   * their temp file is shared across attempts and removed on failure
   * or disconnect; without credentials, profiles run as-is.
   */
  async connect(location) {
    if (!location || (!location.file && !(location.files && location.files.length))) {
      throw new Error("No VPN location given.");
    }
    if (Boolean(this.user) !== Boolean(this.pass)) {
      throw new Error("VPN credentials are incomplete — set both username and password, or leave both blank for profiles without login.");
    }
    await this.disconnect();
    if (this.user && this.pass) this._credsFile = this._writeCredsFile();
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
    const profilePath = String(ovpnFile || "");
    const pathApi = /^[a-z]:[\\/]/i.test(profilePath) || profilePath.includes("\\") ? path.win32 : path;
    const cwd = pathApi.dirname(profilePath) || process.cwd();
    const { bin, args } = buildOpenVpnCommand({
      bin: this.bin,
      ovpnFile: pathApi.basename(profilePath),
      credsFile: this._credsFile,
    });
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
        // The config is passed by basename with cwd set to its directory,
        // so relative ca/cert/key references in provider profiles resolve.
        proc = this._spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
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
        const text = String(d);
        emitLines(errBuf)(d);
        stderr += text.slice(-500);
        if (text.includes("Initialization Sequence Completed")) finish(null);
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
  OTHER_COUNTRY,
  DEFAULT_COUNTRIES,
  MAX_FILES_PER_CITY,
  normalizeCountry,
  parseCountryList,
  parseOvpnFilename,
  parseGenericOvpnFilename,
  countryOf,
  listLocations,
  readLocations,
  groupByCountry,
  nextLocation,
  buildOpenVpnCommand,
  VpnController,
};

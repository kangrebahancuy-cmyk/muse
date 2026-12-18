/**
 * vpn.test.js — country list, filename parsing, city-level rotation,
 * multi-file connect fallback.
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("node:events");
const {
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
} = require("../lib/vpn");

test("DEFAULT_COUNTRIES: US first, then Canada, Japan, Singapore, Mexico, Australia, UK", () => {
  assert.deepEqual(DEFAULT_COUNTRIES, ["us", "ca", "jp", "sg", "mx", "au", "gb"]);
  assert.equal(COUNTRY_NAMES.gb, "United Kingdom");
  assert.equal(COUNTRY_NAMES.us, "United States");
});

test("normalizeCountry: uk is an alias for gb", () => {
  assert.equal(normalizeCountry("uk"), "gb");
  assert.equal(normalizeCountry("UK"), "gb");
  assert.equal(normalizeCountry(" us "), "us");
  assert.equal(normalizeCountry(""), "");
});

test("parseCountryList: country codes, Other, order, deduplication, and empty behavior", () => {
  assert.deepEqual(parseCountryList("jp,us,jp"), ["jp", "us"]);
  assert.deepEqual(parseCountryList(["uk", "ca"]), ["gb", "ca"]);
  assert.deepEqual(parseCountryList("us,de,other,de,123"), ["us", "de", "other"]);
  assert.deepEqual(parseCountryList(""), DEFAULT_COUNTRIES);
  assert.deepEqual(parseCountryList(null), DEFAULT_COUNTRIES);
  assert.deepEqual(parseCountryList(undefined), DEFAULT_COUNTRIES);
  assert.deepEqual(parseCountryList([]), []); // explicitly empty stays empty
});

test("parseOvpnFilename: all seven countries + versioned names", () => {
  assert.deepEqual(parseOvpnFilename("us-nyc.prod.surfshark.com.udp.ovpn"), { id: "us-nyc", label: "US NYC" });
  assert.deepEqual(parseOvpnFilename("us-lax-v123.prod.surfshark.com.tcp.ovpn"), { id: "us-lax", label: "US LAX" });
  assert.deepEqual(parseOvpnFilename("ca-tor.prod.surfshark.com.udp.ovpn"), { id: "ca-tor", label: "CA TOR" });
  assert.deepEqual(parseOvpnFilename("jp-tok.prod.surfshark.com.udp.ovpn"), { id: "jp-tok", label: "JP TOK" });
  assert.deepEqual(parseOvpnFilename("sg-sin.prod.surfshark.com.udp.ovpn"), { id: "sg-sin", label: "SG SIN" });
  assert.deepEqual(parseOvpnFilename("mx-mex.prod.surfshark.com.udp.ovpn"), { id: "mx-mex", label: "MX MEX" });
  assert.deepEqual(parseOvpnFilename("au-syd.prod.surfshark.com.udp.ovpn"), { id: "au-syd", label: "AU SYD" });
  assert.deepEqual(parseOvpnFilename("uk-lon.prod.surfshark.com.udp.ovpn"), { id: "uk-lon", label: "UK LON" });
  assert.equal(parseOvpnFilename("random-file.ovpn"), null);
  assert.equal(parseOvpnFilename("us-nyc.prod.surfshark.com.ovpn"), null);
  assert.equal(parseOvpnFilename(""), null);
});

test("parseOvpnFilename: real Surfshark underscore names (downloads use _udp/_tcp)", () => {
  // The files Surfshark actually serves use an UNDERSCORE, not a dot,
  // before udp/tcp — this is the form Hanzla hit live on his laptop.
  assert.deepEqual(parseOvpnFilename("us-nyc.prod.surfshark.com_udp.ovpn"), { id: "us-nyc", label: "US NYC" });
  assert.deepEqual(parseOvpnFilename("us-nyc.prod.surfshark.com_tcp.ovpn"), { id: "us-nyc", label: "US NYC" });
  assert.deepEqual(parseOvpnFilename("us-lax-v123.prod.surfshark.com_tcp.ovpn"), { id: "us-lax", label: "US LAX" });
  assert.deepEqual(parseOvpnFilename("ca-tor.prod.surfshark.com_udp.ovpn"), { id: "ca-tor", label: "CA TOR" });
  assert.deepEqual(parseOvpnFilename("jp-tok.prod.surfshark.com_udp.ovpn"), { id: "jp-tok", label: "JP TOK" });
  assert.deepEqual(parseOvpnFilename("sg-sng.prod.surfshark.com_udp.ovpn"), { id: "sg-sng", label: "SG SNG" });
  assert.deepEqual(parseOvpnFilename("mx-qro.prod.surfshark.com_udp.ovpn"), { id: "mx-qro", label: "MX QRO" });
  assert.deepEqual(parseOvpnFilename("au-syd.prod.surfshark.com_udp.ovpn"), { id: "au-syd", label: "AU SYD" });
  assert.deepEqual(parseOvpnFilename("uk-lon.prod.surfshark.com_udp.ovpn"), { id: "uk-lon", label: "UK LON" });
  // The older dot form is still accepted.
  assert.deepEqual(parseOvpnFilename("us-nyc.prod.surfshark.com.udp.ovpn"), { id: "us-nyc", label: "US NYC" });
  assert.equal(parseOvpnFilename("us-nyc.prod.surfshark.com.ovpn"), null);
  assert.equal(parseOvpnFilename("random-file.ovpn"), null);
  assert.equal(parseOvpnFilename(""), null);
});

test("parseGenericOvpnFilename: generic names, country prefix, and unclassified profiles", () => {
  assert.deepEqual(parseGenericOvpnFilename("de-berlin.ovpn"), {
    id: "de-berlin", label: "DE BERLIN", country: "de",
  });
  assert.deepEqual(parseGenericOvpnFilename("JP_server_12.ovpn"), {
    id: "jp_server_12", label: "JP SERVER 12", country: "jp",
  });
  assert.deepEqual(parseGenericOvpnFilename("freevpn-server.ovpn"), {
    id: "freevpn-server", label: "FREEVPN SERVER", country: OTHER_COUNTRY,
  });
  assert.deepEqual(parseGenericOvpnFilename("UK.ovpn").country, "gb");
  assert.equal(parseGenericOvpnFilename("README.txt"), null);
  assert.equal(parseGenericOvpnFilename(".ovpn"), null);
});

test("countryOf: two-letter prefix, uk counts as gb", () => {
  assert.equal(countryOf({ id: "us-nyc" }), "us");
  assert.equal(countryOf({ id: "uk-lon" }), "gb");
  assert.equal(countryOf({ id: "jp-tok" }), "jp");
  assert.equal(countryOf({ id: "nope" }), "");
  assert.equal(countryOf(null), "");
});

test("listLocations: country priority order, one entry per city, all files kept (udp first)", () => {
  const files = [
    "ca-tor.prod.surfshark.com.udp.ovpn",
    "us-nyc.prod.surfshark.com.tcp.ovpn",
    "us-nyc-v2.prod.surfshark.com.udp.ovpn",
    "us-nyc-v1.prod.surfshark.com.udp.ovpn",
    "jp-tok.prod.surfshark.com.udp.ovpn",
    "uk-lon.prod.surfshark.com.udp.ovpn",
    "de-ber.prod.surfshark.com.udp.ovpn",
    "not-a-config.txt",
  ];
  const list = listLocations(files);
  // US first, then Canada, Japan, UK (gb); Germany is not in the list.
  assert.deepEqual(list.map((l) => l.id), ["us-nyc", "ca-tor", "jp-tok", "uk-lon"]);
  const nyc = list[0];
  assert.equal(nyc.country, "us");
  assert.deepEqual(nyc.files, [
    "us-nyc-v1.prod.surfshark.com.udp.ovpn",
    "us-nyc-v2.prod.surfshark.com.udp.ovpn",
    "us-nyc.prod.surfshark.com.tcp.ovpn",
  ]);
  assert.equal(nyc.file, "us-nyc-v1.prod.surfshark.com.udp.ovpn");
});

test("listLocations: underscore names group by city, udp first", () => {
  const files = [
    "ca-tor.prod.surfshark.com_udp.ovpn",
    "us-nyc.prod.surfshark.com_tcp.ovpn",
    "us-nyc-v2.prod.surfshark.com_udp.ovpn",
    "us-nyc-v1.prod.surfshark.com_udp.ovpn",
    "jp-tok.prod.surfshark.com_udp.ovpn",
    "uk-lon.prod.surfshark.com_udp.ovpn",
    "de-ber.prod.surfshark.com_udp.ovpn",
    "not-a-config.txt",
  ];
  const list = listLocations(files);
  assert.deepEqual(list.map((l) => l.id), ["us-nyc", "ca-tor", "jp-tok", "uk-lon"]);
  const nyc = list[0];
  assert.equal(nyc.country, "us");
  assert.deepEqual(nyc.files, [
    "us-nyc-v1.prod.surfshark.com_udp.ovpn",
    "us-nyc-v2.prod.surfshark.com_udp.ovpn",
    "us-nyc.prod.surfshark.com_tcp.ovpn",
  ]);
  assert.equal(nyc.file, "us-nyc-v1.prod.surfshark.com_udp.ovpn");
});

test("listLocations: a custom country list reorders + filters", () => {
  const files = [
    "us-nyc.prod.surfshark.com.udp.ovpn",
    "ca-tor.prod.surfshark.com.udp.ovpn",
    "jp-tok.prod.surfshark.com.udp.ovpn",
  ];
  assert.deepEqual(listLocations(files, ["jp", "us"]).map((l) => l.id), ["jp-tok", "us-nyc"]);
  assert.deepEqual(listLocations(files, ["ca"]).map((l) => l.id), ["ca-tor"]);
  assert.deepEqual(listLocations(files, []), []);
  assert.deepEqual(listLocations(null), []);
});

test("listLocations: accepts generic OpenVPN profiles and discovery returns all countries", () => {
  const files = [
    "us-free.ovpn",
    "de-berlin.ovpn",
    "JP_server_12.ovpn",
    "freevpn-server.ovpn",
    "not-a-config.txt",
  ];
  assert.deepEqual(listLocations(files).map((l) => l.id), ["us-free", "jp_server_12"]);
  const all = listLocations(files, "*");
  assert.deepEqual(all.map((l) => [l.id, l.country]), [
    ["us-free", "us"],
    ["jp_server_12", "jp"],
    ["de-berlin", "de"],
    ["freevpn-server", OTHER_COUNTRY],
  ]);
  assert.deepEqual(listLocations(files, ["de", "other"]).map((l) => l.id), ["de-berlin", "freevpn-server"]);
});

test("readLocations: reads a real directory, [] when missing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "creator-ovpn-"));
  for (const name of [
    "us-atl.prod.surfshark.com.udp.ovpn",
    "us-bos.prod.surfshark.com.udp.ovpn",
    "ca-van.prod.surfshark.com.udp.ovpn",
  ]) {
    fs.writeFileSync(path.join(dir, name), "# fake ovpn\n");
  }
  const list = readLocations(dir);
  assert.deepEqual(list.map((l) => l.id), ["us-atl", "us-bos", "ca-van"]);
  assert.deepEqual(readLocations(path.join(os.tmpdir(), "no-such-dir-" + Date.now())), []);
});

// The real downloaded set (78 files, gitignored — present on the laptop
// and in this workspace, absent on a fresh checkout). Skipped when the
// folder is not there, so a clean clone still passes.
const REAL_OVPN_DIR = path.join(__dirname, "..", "config", "ovpn");
const HAS_REAL_OVPN =
  fs.existsSync(REAL_OVPN_DIR) &&
  fs.readdirSync(REAL_OVPN_DIR).some((n) => n.endsWith(".ovpn"));

test(
  "readLocations: real config/ovpn folder — 78 files, 39 cities, all 7 countries",
  { skip: !HAS_REAL_OVPN },
  () => {
    const list = readLocations(REAL_OVPN_DIR);
    assert.equal(list.length, 39);
    const counts = new Map(groupByCountry(list).map((g) => [g.code, g.count]));
    assert.deepEqual([...counts.entries()], [
      ["us", 24],
      ["ca", 3],
      ["jp", 1],
      ["sg", 1],
      ["mx", 1],
      ["au", 5],
      ["gb", 4],
    ]);
    // Every city has its tcp+udp pair, udp preferred first.
    for (const loc of list) {
      assert.equal(loc.files.length, 2);
      assert.match(loc.file, /[._]udp\.ovpn$/i);
    }
  }
);

test("groupByCountry: counts per country, in first-appearance order", () => {
  const groups = groupByCountry([
    { id: "us-nyc", country: "us" },
    { id: "us-lax", country: "us" },
    { id: "ca-tor", country: "ca" },
    { id: "de-berlin", country: "de" },
    { id: "freevpn-server", country: OTHER_COUNTRY },
  ]);
  assert.deepEqual(groups.map((g) => [g.code, g.count]), [["us", 2], ["ca", 1], ["de", 1], [OTHER_COUNTRY, 1]]);
  assert.equal(groups[0].name, "United States");
  assert.equal(groups[2].name, "Germany");
  assert.equal(groups[3].name, "Other / unclassified");
});

test("nextLocation: walks in order, skips failed, wraps once, null when all failed", () => {
  const locs = [{ id: "us-nyc" }, { id: "us-lax" }, { id: "us-mia" }];
  assert.deepEqual(nextLocation(locs, 0, []).location.id, "us-nyc");
  assert.deepEqual(nextLocation(locs, 0, ["us-nyc"]).location.id, "us-lax");
  assert.deepEqual(nextLocation(locs, 2, ["us-mia"]).location.id, "us-nyc"); // wraps
  assert.equal(nextLocation(locs, 0, ["us-nyc", "us-lax", "us-mia"]), null);
  assert.equal(nextLocation([], 0, []), null);
});

test("nextLocation: accepts a Set of failed ids (the runner passes its shared Set)", () => {
  const locs = [{ id: "us-nyc" }, { id: "us-lax" }, { id: "us-mia" }];
  assert.deepEqual(nextLocation(locs, 0, new Set(["us-nyc"])).location.id, "us-lax");
  assert.equal(nextLocation(locs, 0, new Set(["us-nyc", "us-lax", "us-mia"])), null);
  assert.deepEqual(nextLocation(locs, 0, new Set()).location.id, "us-nyc");
});

test("buildOpenVpnCommand: auth args are optional and credentials never enter the command", () => {
  const cmd = buildOpenVpnCommand({ bin: "openvpn", ovpnFile: "C:\\vpn\\us-nyc.ovpn", credsFile: "C:\\Temp\\creds.txt" });
  assert.equal(cmd.bin, "openvpn");
  assert.deepEqual(cmd.args, ["--config", "C:\\vpn\\us-nyc.ovpn", "--auth-user-pass", "C:\\Temp\\creds.txt", "--auth-nocache", "--disable-dco"]);
  const noAuth = buildOpenVpnCommand({ ovpnFile: "free.ovpn" });
  assert.equal(noAuth.bin, "openvpn");
  assert.deepEqual(noAuth.args, ["--config", "free.ovpn", "--disable-dco"]);
});

test("buildOpenVpnCommand: always disables DCO (tap-windows6 instead of the broken ovpn-dco driver)", () => {
  // 2026-12-02: the DCO driver fails on Hanzla's laptop with
  // "Access is denied" / "in use or disabled" even with Device
  // Manager OK and no process holding it, and the Surfshark app
  // fails the same way — so every connect must bypass DCO.
  const cmd = buildOpenVpnCommand({ bin: "openvpn", ovpnFile: "us-ash.ovpn", credsFile: "creds.txt" });
  assert.ok(cmd.args.includes("--disable-dco"), "args must include --disable-dco, got: " + cmd.args.join(" "));
});

// --- VpnController.connect with a fake openvpn process ---

class FakeProc extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
    this.exitCode = null;
    this.signalCode = null;
  }
  kill() {
    this.killed = true;
    this.signalCode = "SIGTERM";
    // Async, like a real process: the exit listener is attached
    // after kill() returns, so a sync emit would be missed.
    setImmediate(() => this.emit("exit", null));
  }
}

// outcomes: config file path -> "ok" | "fail" | "hang" (never comes
// up — the connect timeout path). Counts spawns; `procs` collects
// every spawned process so a test can assert it was killed.
function fakeSpawnFactory(outcomes, procs) {
  const calls = [];
  const commandCalls = [];
  const spawnFn = (bin, args) => {
    const file = args[args.indexOf("--config") + 1];
    calls.push(file);
    commandCalls.push({ bin, args: [...args] });
    const proc = new FakeProc();
    if (procs) procs.push(proc);
    setImmediate(() => {
      if (outcomes[file] === "ok") {
        proc.stdout.emit("data", Buffer.from("Initialization Sequence Completed\n"));
      } else if (outcomes[file] === "hang") {
        // Never emits anything: the tunnel never comes up.
      } else {
        proc.stderr.emit("data", Buffer.from("AUTH_FAILED\n"));
        proc.exitCode = 1;
        proc.emit("exit", 1);
      }
    });
    return proc;
  };
  spawnFn.calls = calls;
  spawnFn.commandCalls = commandCalls;
  return spawnFn;
}

function makeController(spawnFn) {
  return new VpnController({
    ovpnDir: "",
    user: "surf-user",
    pass: "surf-pass",
    connectTimeoutMs: 5000,
    deps: { spawnFn },
  });
}

test("VpnController.connect: tries the next server file in the same city when the first fails", async () => {
  const spawnFn = fakeSpawnFactory({ "bad.ovpn": "fail", "good.ovpn": "ok" });
  const vpn = makeController(spawnFn);
  const loc = { id: "us-nyc", label: "US NYC", country: "us", file: "bad.ovpn", files: ["bad.ovpn", "good.ovpn"] };
  const got = await vpn.connect(loc);
  assert.equal(got, loc);
  assert.equal(vpn.isConnected(), true);
  assert.equal(vpn.currentLocation(), loc);
  assert.deepEqual(spawnFn.calls, ["bad.ovpn", "good.ovpn"]);
  assert.ok(vpn._credsFile && fs.existsSync(vpn._credsFile), "creds file exists while connected");
  await vpn.disconnect();
  assert.equal(vpn.isConnected(), false);
  assert.equal(vpn._credsFile, null);
});

test("VpnController.connect: throws after every server file in a city fails", async () => {
  const spawnFn = fakeSpawnFactory({ "a.ovpn": "fail", "b.ovpn": "fail" });
  const vpn = makeController(spawnFn);
  const loc = { id: "us-lax", label: "US LAX", country: "us", file: "a.ovpn", files: ["a.ovpn", "b.ovpn"] };
  await assert.rejects(vpn.connect(loc), /Could not connect to us-lax \(tried 2 server file/);
  assert.equal(vpn.isConnected(), false);
  assert.deepEqual(spawnFn.calls, ["a.ovpn", "b.ovpn"]);
});

test("VpnController.connect: tries at most MAX_FILES_PER_CITY files per city", async () => {
  assert.ok(MAX_FILES_PER_CITY >= 1);
  const outcomes = {};
  const files = ["f1.ovpn", "f2.ovpn", "f3.ovpn", "f4.ovpn", "f5.ovpn"];
  for (const f of files) outcomes[f] = "fail";
  const spawnFn = fakeSpawnFactory(outcomes);
  const vpn = makeController(spawnFn);
  const loc = { id: "us-mia", label: "US MIA", country: "us", file: files[0], files };
  await assert.rejects(vpn.connect(loc), new RegExp("tried " + MAX_FILES_PER_CITY + " server file"));
  assert.equal(spawnFn.calls.length, MAX_FILES_PER_CITY);
});

test("VpnController.connect: a connect that times out kills the process — nothing stays running", async () => {
  // 2026-12-01 live incident: the first us-ash attempt reached
  // "UDP link remote" but never printed "Initialization Sequence
  // Completed" in 30s — and the timed-out openvpn kept running,
  // holding the single ovpn-dco adapter, so every later attempt
  // failed with "in use or disabled". The rejection must land only
  // after the process is dead, and the next connect must work.
  const procs = [];
  const spawnFn = fakeSpawnFactory({ "hang.ovpn": "hang", "good.ovpn": "ok" }, procs);
  const vpn = new VpnController({
    ovpnDir: "",
    user: "surf-user",
    pass: "surf-pass",
    connectTimeoutMs: 50,
    deps: { spawnFn },
  });
  const hangLoc = { id: "us-ash", label: "US ASH", country: "us", file: "hang.ovpn", files: ["hang.ovpn"] };
  await assert.rejects(vpn.connect(hangLoc), /did not come up within/);
  assert.equal(procs.length, 1);
  assert.equal(procs[0].killed, true, "the timed-out openvpn must be killed");
  assert.equal(vpn._proc, null, "no live process left behind");
  assert.equal(vpn.isConnected(), false);
  // The adapter is free again: the next connect comes up.
  const goodLoc = { id: "us-atl", label: "US ATL", country: "us", file: "good.ovpn", files: ["good.ovpn"] };
  const got = await vpn.connect(goodLoc);
  assert.equal(got, goodLoc);
  assert.equal(vpn.isConnected(), true);
  await vpn.disconnect();
});

test("VpnController.connect: a connect that exits early leaves no live process (no kill on a dead proc)", async () => {
  const procs = [];
  const spawnFn = fakeSpawnFactory({ "bad.ovpn": "fail" }, procs);
  const vpn = makeController(spawnFn);
  const loc = { id: "us-lax", label: "US LAX", country: "us", file: "bad.ovpn", files: ["bad.ovpn"] };
  await assert.rejects(vpn.connect(loc), /Could not connect to us-lax/);
  assert.equal(procs.length, 1);
  assert.equal(procs[0].killed, false, "an already-dead process must not be killed");
  assert.equal(vpn._proc, null);
  assert.equal(vpn.isConnected(), false);
});

test("VpnController.connect: no-credential profiles connect without an auth file", async () => {
  const spawnFn = fakeSpawnFactory({ "free.ovpn": "ok" });
  const vpn = new VpnController({ ovpnDir: "", connectTimeoutMs: 5000, deps: { spawnFn } });
  const loc = { id: "free-profile", label: "FREE PROFILE", country: OTHER_COUNTRY, file: "free.ovpn", files: ["free.ovpn"] };
  try {
    await vpn.connect(loc);
    assert.equal(vpn.isConnected(), true);
    assert.equal(vpn._credsFile, null);
    assert.deepEqual(spawnFn.commandCalls[0].args, ["--config", "free.ovpn", "--disable-dco"]);
  } finally {
    await vpn.disconnect();
  }
});

test("VpnController.connect: partial provider credentials fail before OpenVPN starts", async () => {
  let spawned = false;
  const vpn = new VpnController({
    ovpnDir: "",
    user: "provider-user",
    pass: "",
    deps: { spawnFn: () => { spawned = true; throw new Error("must not spawn"); } },
  });
  await assert.rejects(
    vpn.connect({ id: "free-profile", file: "free.ovpn", files: ["free.ovpn"] }),
    /VPN credentials are incomplete/
  );
  assert.equal(spawned, false);
});

test("VpnController.connect: starts from the profile directory for relative certificate paths", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "creator-openvpn-profile-"));
  const profile = path.join(dir, "free.ovpn");
  fs.writeFileSync(profile, "client\n");
  let spawnOptions;
  let spawnArgs;
  const vpn = new VpnController({
    ovpnDir: dir,
    connectTimeoutMs: 5000,
    deps: {
      spawnFn: (_bin, args, opts) => {
        spawnOptions = opts;
        spawnArgs = args;
        const proc = new FakeProc();
        setImmediate(() => proc.stdout.emit("data", Buffer.from("Initialization Sequence Completed\\n")));
        return proc;
      },
    },
  });
  const relativeProfile = path.relative(process.cwd(), profile);
  try {
    await vpn.connect({ id: "free-profile", file: relativeProfile, files: [relativeProfile] });
    assert.equal(spawnOptions.cwd, path.dirname(relativeProfile));
    assert.deepEqual(spawnArgs.slice(0, 2), ["--config", "free.ovpn"]);
  } finally {
    await vpn.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("VpnController.connect: openvpn stdout/stderr lines are streamed live to onLog", async () => {
  // 2026-12-01 "sare logs print": the terminal went quiet while the
  // tunnel was coming up — every openvpn line must reach the log as
  // it is printed, prefixed "[vpn] ", on both streams.
  const lines = [];
  const vpn = new VpnController({
    ovpnDir: "",
    user: "surf-user",
    pass: "surf-pass",
    connectTimeoutMs: 5000,
    onLog: (m) => lines.push(m),
    deps: {
      spawnFn: () => {
        const proc = new FakeProc();
        setImmediate(() => {
          proc.stderr.emit("data", Buffer.from("UDP link remote: [AF_INET]1.2.3.4:1194\n"));
          proc.stdout.emit("data", Buffer.from("Some stdout note\n"));
          proc.stderr.emit("data", Buffer.from("Initialization Sequence Completed\n"));
        });
        return proc;
      },
    },
  });
  try {
    const loc = await vpn.connect({ id: "us-nyc", label: "US NYC", file: "nyc.ovpn", files: ["nyc.ovpn"] });
    assert.equal(loc.id, "us-nyc", "the tunnel still comes up");
    assert.ok(
      lines.some((m) => m === "[vpn] UDP link remote: [AF_INET]1.2.3.4:1194"),
      "stderr line streamed live: " + JSON.stringify(lines)
    );
    assert.ok(
      lines.some((m) => m === "[vpn] Some stdout note"),
      "stdout line streamed live: " + JSON.stringify(lines)
    );
  } finally {
    await vpn.disconnect();
  }
});

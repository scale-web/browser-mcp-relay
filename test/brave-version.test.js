// brave-version.test.js — src/brave-version.js (2026-12-17, plan B): Brave
// updated in place under a running relay Brave. Every reader runs on injected
// output (plutil, ps); no Brave, no real ps, nothing signalled.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const bv = require("../src/brave-version.js");

const APP = "/Applications/Brave Browser.app";
const EXE = `${APP}/Contents/MacOS/Brave Browser`;
const VERS = `${APP}/Contents/Frameworks/Brave Browser Framework.framework/Versions/`;
const helper = (v, kind = "GPU") => `${VERS}${v}/Helpers/Brave Browser Helper (${kind}).app/Contents/MacOS/Brave Browser Helper (${kind}) --type=gpu-process --user-data-dir=/x`;
const DARWIN = { _platform: "darwin" };

/** A spawnSync stand-in that records its calls and answers `reply`. */
function fakeSpawn(reply) {
  const calls = [];
  const fn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); if (reply instanceof Error) throw reply; return reply; };
  fn.calls = calls;
  return fn;
}

// ── installed ──────────────────────────────────────────────────────────

test("appRootFor: the .app of a macOS exe path; anything else null", () => {
  assert.strictEqual(bv.appRootFor(EXE), APP);
  assert.strictEqual(bv.appRootFor("/usr/bin/brave-browser"), null);
  assert.strictEqual(bv.appRootFor("/fake/brave"), null);
  assert.strictEqual(bv.appRootFor(null), null);
});

test("readInstalledVersion: plutil's CFBundleShortVersionString from <app>/Contents/Info.plist, with a timeout", () => {
  const sp = fakeSpawn({ status: 0, stdout: "159.1.101.66\n" });
  assert.strictEqual(bv.readInstalledVersion(EXE, { ...DARWIN, _spawnSync: sp }), "159.1.101.66");
  assert.strictEqual(sp.calls.length, 1);
  assert.strictEqual(sp.calls[0].cmd, "/usr/bin/plutil");
  assert.deepStrictEqual(sp.calls[0].args, ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", `${APP}/Contents/Info.plist`]);
  assert.ok(sp.calls[0].opts.timeout > 0, "bounded");
});

test("readInstalledVersion: a failed, timed-out, garbled or thrown read is null; off macOS nothing runs", () => {
  for (const reply of [{ status: 1, stdout: "" }, { status: null, stdout: "", error: new Error("ETIMEDOUT") }, { status: 0, stdout: "not a version\n" }, { status: 0, stdout: "" }, new Error("spawn failed")]) {
    assert.strictEqual(bv.readInstalledVersion(EXE, { ...DARWIN, _spawnSync: fakeSpawn(reply) }), null, JSON.stringify(String(reply.stdout || reply)));
  }
  const sp = fakeSpawn({ status: 0, stdout: "1.2.3\n" });
  assert.strictEqual(bv.readInstalledVersion(EXE, { _platform: "linux", _spawnSync: sp }), null);
  assert.strictEqual(bv.readInstalledVersion("/fake/brave", { ...DARWIN, _spawnSync: sp }), null);
  assert.strictEqual(sp.calls.length, 0, "no plutil off macOS or for a non-.app path");
});

// ── running ────────────────────────────────────────────────────────────

const PS = [
  `  100     1 ${EXE} --remote-debugging-port=0 --user-data-dir=/x`,
  `  101   100 ${helper("159.1.101.63", "GPU")}`,
  `  102   100 ${helper("159.1.101.63", "Renderer")}`,
  `  200     1 ${EXE} --user-data-dir=/y`,
  `  201   200 ${helper("159.1.101.66", "GPU")}`, // another Brave, newer: not ours
  "",
].join("\n");

test("readRunningVersion: the Versions/<v>/ segment of OUR Brave's helpers (children of its pid), not another Brave's", () => {
  const sp = fakeSpawn({ status: 0, stdout: PS });
  assert.deepStrictEqual(bv.readRunningVersion(100, EXE, { ...DARWIN, _spawnSync: sp }), { version: "159.1.101.63", versionsDir: VERS });
  assert.strictEqual(sp.calls[0].cmd, "/bin/ps");
  assert.ok(sp.calls[0].opts.timeout > 0, "bounded");
  assert.deepStrictEqual(bv.readRunningVersion(200, EXE, { ...DARWIN, _spawnSync: fakeSpawn({ status: 0, stdout: PS }) }).version, "159.1.101.66");
});

test("readRunningVersion: unknown (null) when no helper, a helper of another install, two versions, ps fails, no pid, or off macOS", () => {
  const run = (pid, stdout, opts = DARWIN) => bv.readRunningVersion(pid, EXE, { ...opts, _spawnSync: fakeSpawn({ status: 0, stdout }) });
  assert.strictEqual(run(300, PS), null, "no children");
  const other = `  101   100 /Volumes/Other/Brave Browser.app/Contents/Frameworks/Brave Browser Framework.framework/Versions/1.0.0/Helpers/H.app/Contents/MacOS/H --type=gpu-process\n`;
  assert.strictEqual(run(100, other), null, "a helper outside <app>/Contents/Frameworks");
  const mixed = `  101   100 ${helper("1.0.0")}\n  102   100 ${helper("2.0.0")}\n`;
  assert.strictEqual(run(100, mixed), null, "two versions: cannot say");
  assert.strictEqual(bv.readRunningVersion(100, EXE, { ...DARWIN, _spawnSync: fakeSpawn({ status: 1, stdout: "" }) }), null);
  assert.strictEqual(bv.readRunningVersion(100, EXE, { ...DARWIN, _spawnSync: fakeSpawn(new Error("boom")) }), null);
  const sp = fakeSpawn({ status: 0, stdout: PS });
  assert.strictEqual(bv.readRunningVersion(null, EXE, { ...DARWIN, _spawnSync: sp }), null);
  assert.strictEqual(bv.readRunningVersion(100, EXE, { _platform: "win32", _spawnSync: sp }), null);
  assert.strictEqual(sp.calls.length, 0, "no ps without a pid or off macOS");
});

// ── the cached check ───────────────────────────────────────────────────

function checker({ installed = "2.0.0", running = "1.0.0", present = true } = {}) {
  let t = 0;
  const reads = { installed: 0, running: 0 };
  const vals = { installed, running };
  const vc = bv.createVersionCheck({
    readInstalled: () => { reads.installed++; return vals.installed; },
    readRunning: () => { reads.running++; return vals.running ? { version: vals.running, versionsDir: "/v/" } : null; },
    exists: () => present,
    now: () => t,
    ttlMs: 5000,
  });
  return { vc, reads, vals, advance: (ms) => { t += ms; } };
}

test("check: running older than installed → mismatch flagged", () => {
  const { vc } = checker();
  assert.deepStrictEqual(vc.check({ handle: {}, bravePid: 100, bravePath: EXE }), { installed: "2.0.0", running: "1.0.0", mismatch: true, frameworkPresent: true });
});

test("check: same version → not flagged", () => {
  const { vc } = checker({ installed: "1.0.0", running: "1.0.0" });
  assert.strictEqual(vc.check({ handle: {}, bravePid: 100, bravePath: EXE }).mismatch, false);
});

test("check: either version unreadable → not flagged (unknown is never a mismatch)", () => {
  for (const o of [{ installed: null }, { running: null }, { installed: null, running: null }]) {
    const { vc } = checker(o);
    const st = vc.check({ handle: {}, bravePid: 100, bravePath: EXE });
    assert.strictEqual(st.mismatch, false, JSON.stringify(o));
  }
  const { vc } = checker({ running: null });
  assert.strictEqual(vc.check({ handle: {}, bravePid: 100, bravePath: EXE }).frameworkPresent, null);
});

test("check: the version dir's absence is reported (frameworkPresent false)", () => {
  const { vc } = checker({ present: false });
  assert.strictEqual(vc.check({ handle: {}, bravePid: 100, bravePath: EXE }).frameworkPresent, false);
});

test("check: cheap — installed re-read at most once per ttl; a Brave's running version read once per handle; a failed read retried after the ttl", () => {
  const c = checker();
  const h = {};
  for (let i = 0; i < 10; i++) c.vc.check({ handle: h, bravePid: 100, bravePath: EXE });
  assert.deepStrictEqual(c.reads, { installed: 1, running: 1 });
  c.advance(5000);
  c.vc.check({ handle: h, bravePid: 100, bravePath: EXE });
  assert.deepStrictEqual(c.reads, { installed: 2, running: 1 }, "installed re-read after the ttl; running kept for the handle");
  c.vc.check({ handle: {}, bravePid: 100, bravePath: EXE });
  assert.strictEqual(c.reads.running, 2, "a new handle (a relaunch, even on a reused pid) reads afresh");

  const f = checker({ running: null });
  const h2 = {};
  f.vc.check({ handle: h2, bravePid: 100, bravePath: EXE });
  f.vc.check({ handle: h2, bravePid: 100, bravePath: EXE });
  assert.strictEqual(f.reads.running, 1, "a failed read is not retried within the ttl");
  f.vals.running = "1.0.0";
  f.advance(5000);
  assert.strictEqual(f.vc.check({ handle: h2, bravePid: 100, bravePath: EXE }).running, "1.0.0", "retried after it");
});

// ── the relaunch decision ──────────────────────────────────────────────

const MISMATCH = { installed: "2.0.0", running: "1.0.0", mismatch: true, frameworkPresent: false };

function decide({ state = MISMATCH, inFlight = [1], lock = { locked: false }, hold = null, exited } = {}) {
  const seen = { relaunch: 0, probe: 0 };
  const held = { n: 0 };
  let i = 0;
  return bv.relaunchIfOutdated({
    state,
    inFlight: () => inFlight[Math.min(i++, inFlight.length - 1)],
    // `lock` may be an array: one answer per probe (the last repeats).
    probeLock: async () => { const l = Array.isArray(lock) ? lock[Math.min(seen.probe, lock.length - 1)] : lock; seen.probe++; if (l instanceof Error) throw l; return l; },
    probeHold: async () => { held.n++; if (hold instanceof Error) throw hold; return hold; },
    relaunch: async () => { seen.relaunch++; return exited; },
  }).then((r) => (held.n > 1 ? assert.fail("hold probed twice") : { ...r, ...seen, ...(held.n ? { held: held.n } : {}) }));
}

test("relaunch: mismatch, this call alone, lock off → the relaunch path runs exactly once", async () => {
  const r = await decide();
  assert.strictEqual(r.action, "relaunched");
  assert.strictEqual(r.relaunch, 1);
  assert.strictEqual(r.probe, 2, "the lock is probed fresh first, and again after the hold check");
  assert.strictEqual(r.held, 1, "and the reaper's holds once");
});

test("relaunch: a lock that comes on during the hold check (a password page opened by hand) still holds it; a failed re-probe too", async () => {
  const on = await decide({ lock: [{ locked: false }, { locked: true, reason: "a password field holds a value" }] });
  assert.strictEqual(on.action, "deferred");
  assert.match(on.reason, /lock is on \(a password field holds a value\)/);
  assert.strictEqual(on.held, 1, "the hold check ran in between");
  assert.strictEqual(on.relaunch, 0);
  const failed = await decide({ lock: [{ locked: false }, new Error("probe hung")] });
  assert.strictEqual(failed.action, "deferred");
  assert.match(failed.reason, /probe failed: probe hung/);
  assert.strictEqual(failed.relaunch, 0);
});

test("relaunch: never while the idle reaper's holds apply (keep-alive file, a script on the CDP port), or when that check fails", async () => {
  const held = await decide({ hold: "a script (pid 40001) is driving this Brave over its CDP port" });
  assert.strictEqual(held.action, "deferred");
  assert.strictEqual(held.reason, "a script (pid 40001) is driving this Brave over its CDP port");
  assert.strictEqual(held.relaunch, 0);
  const failed = await decide({ hold: new Error("lsof hung") });
  assert.strictEqual(failed.action, "deferred");
  assert.match(failed.reason, /check for scripts using this Brave failed: lsof hung/);
  assert.strictEqual(failed.relaunch, 0);
  const locked = await decide({ lock: { locked: true }, hold: "x" });
  assert.strictEqual(locked.held, undefined, "the lock is checked first; a locked Brave needs no lsof");
});

test("relaunch: an old Brave that has not exited (relaunch() → false) is close-pending, never relaunched", async () => {
  const r = await decide({ exited: false });
  assert.strictEqual(r.action, "close-pending");
  assert.strictEqual(r.relaunch, 1);
  assert.strictEqual((await decide({ exited: true })).action, "relaunched");
});

test("waitForPidExit: true once the pid is gone (ESRCH); polls signal 0 only; false at the bound, for EPERM (exists), or with no pid", async () => {
  const esrch = Object.assign(new Error("no such process"), { code: "ESRCH" });
  const eperm = Object.assign(new Error("not permitted"), { code: "EPERM" });
  let t = 0;
  const clock = { now: () => t, _sleep: async (ms) => { t += ms; } };
  let calls = [];
  let gone = await bv.waitForPidExit(4242, { ...clock, timeoutMs: 1000, intervalMs: 100, _probe: (p) => { calls.push(p); if (calls.length >= 3) throw esrch; } });
  assert.strictEqual(gone, true);
  assert.deepStrictEqual(calls, [4242, 4242, 4242]);
  t = 0; calls = [];
  gone = await bv.waitForPidExit(4242, { ...clock, timeoutMs: 1000, intervalMs: 100, _probe: (p) => { calls.push(p); } });
  assert.strictEqual(gone, false, "still alive at the bound");
  assert.ok(calls.length >= 10 && calls.length <= 12, String(calls.length));
  t = 0;
  assert.strictEqual(await bv.waitForPidExit(4242, { ...clock, timeoutMs: 300, _probe: () => { throw eperm; } }), false, "EPERM: it exists");
  for (const pid of [null, undefined, 0, -1, 1.5, "4242"]) {
    assert.strictEqual(await bv.waitForPidExit(pid, { ...clock, _probe: () => assert.fail("probed") }), false, String(pid));
  }
  // The real probe against real processes: this one (alive) and an exited child of ours.
  assert.strictEqual(await bv.waitForPidExit(process.pid, { timeoutMs: 150, intervalMs: 50 }), false);
  const { spawnSync } = require("node:child_process");
  const done = spawnSync(process.execPath, ["-e", "0"]);
  assert.strictEqual(await bv.waitForPidExit(done.pid, { timeoutMs: 500 }), true);
});

test("relaunch: never while another relay call is running (checked before the lock probe)", async () => {
  const r = await decide({ inFlight: [2] });
  assert.strictEqual(r.action, "deferred");
  assert.match(r.reason, /another relay call is running/);
  assert.strictEqual(r.relaunch, 0);
  assert.strictEqual(r.probe, 0);
});

test("relaunch: never when another call arrived while the lock was probed", async () => {
  const r = await decide({ inFlight: [1, 2] });
  assert.strictEqual(r.action, "deferred");
  assert.strictEqual(r.relaunch, 0);
});

test("relaunch: never while the secret-on-page lock is on, or when its probe fails (fail closed)", async () => {
  const locked = await decide({ lock: { locked: true, reason: "a password field holds a value" } });
  assert.strictEqual(locked.action, "deferred");
  assert.match(locked.reason, /lock is on \(a password field holds a value\)/);
  assert.strictEqual(locked.relaunch, 0);
  const failed = await decide({ lock: new Error("probe hung") });
  assert.strictEqual(failed.action, "deferred");
  assert.match(failed.reason, /probe failed: probe hung/);
  assert.strictEqual(failed.relaunch, 0);
  const empty = await decide({ lock: null });
  assert.strictEqual(empty.relaunch, 0, "no lock state at all counts as locked");
});

test("relaunch: matching or unreadable versions → nothing probed, nothing relaunched", async () => {
  for (const state of [{ installed: "1.0.0", running: "1.0.0", mismatch: false }, { installed: null, running: "1.0.0", mismatch: false }, { installed: "1.0.0", running: null, mismatch: false }, null]) {
    const r = await decide({ state });
    assert.deepStrictEqual(r, { action: "none", relaunch: 0, probe: 0 }, JSON.stringify(state));
  }
});

test("the module never signals a process (its one kill call is waitForPidExit's signal-0 existence check)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "brave-version.js"), "utf8");
  const code = src.replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
  assert.strictEqual(code.match(/process\.kill\(p, 0\)/g).length, 1);
  assert.doesNotMatch(code.replace("process.kill(p, 0)", ""), /process\.kill|\.kill\(|"kill"/);
});

test("buildRelayStatus: braveVersion + braveVersionMismatch next to braveAlive; absent → null / false", () => {
  const { buildRelayStatus } = require("../src/status-sidecar.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brave-version-status-"));
  try {
    const base = { dir: path.join(root, "p"), baseDir: null, mode: "base", clonesRoot: path.join(root, "none"), cloneBelongsTo: () => false, metaGuard: "x" };
    const self = { sessionId: "S", braveAlive: true, cdpPort: 1, bravePid: 2 };
    const a = buildRelayStatus({ ...base, self: { ...self, braveVersion: { ...MISMATCH, extra: "dropped" } } });
    assert.deepStrictEqual(a.braveVersion, { installed: "2.0.0", running: "1.0.0", frameworkPresent: false });
    assert.strictEqual(a.braveVersionMismatch, true);
    assert.strictEqual(a.braveAlive, true, "braveAlive unchanged");
    const b = buildRelayStatus({ ...base, self });
    assert.strictEqual(b.braveVersion, null);
    assert.strictEqual(b.braveVersionMismatch, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the version-relaunch backoff is 10 minutes in production (harness tests override it)", () => {
  assert.strictEqual(bv.versionStuckBackoffMs(), 10 * 60_000);
});

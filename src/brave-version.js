// brave-version.js — is the relay's running Brave older than the installed app?
// (2026-12-17, relay-fixes plan B, ask as-ops/ask-uw4dqy.)
//
// Brave updates itself in place: the app's Info.plist moves to the new version
// and, as measured on 2026-12-17, the framework's `Versions/<old>/` dir is
// removed. A Brave started before the update keeps running and keeps asking for
// its helpers (renderers, GPU, …) under its OWN version dir, so it can no longer
// open a tab — while the relay's handle, and relay_status.braveAlive, say it is
// alive (nothing closed, so no Playwright event fired).
//
//   installed  <app>/Contents/Info.plist CFBundleShortVersionString, read with
//              /usr/bin/plutil (2 s timeout); <app> from the exe path.
//   running    the `<…>.framework/Versions/<v>/Helpers/` segment of a helper
//              process whose parent is the Brave main pid (one `ps`). The pid is
//              only READ here — nothing in this module signals anything
//              (waitForPidExit's process.kill(pid, 0) only asks if it exists).
//
// macOS only. Any read that fails is null ("unknown"), and unknown is never a
// mismatch, so it never triggers a relaunch. No network.

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const VERSION_RE = /^\d+(?:\.\d+)+$/;
const HELPER_RE = /^(\/.*?\.framework\/Versions\/)(\d+(?:\.\d+)+)\/Helpers\//;

/** `<x>.app` for an exe at `<x>.app/Contents/MacOS/<name>`, else null. */
function appRootFor(bravePath) {
  if (typeof bravePath !== "string" || !/\.app\/Contents\/MacOS\/[^/]+$/.test(bravePath)) return null;
  return path.resolve(bravePath, "..", "..", "..");
}

/** The installed app's version string, or null. Seams: _spawnSync, _platform. */
function readInstalledVersion(bravePath, opts = {}) {
  if ((opts._platform || process.platform) !== "darwin") return null;
  const app = appRootFor(bravePath);
  if (!app) return null;
  const run = opts._spawnSync || spawnSync;
  try {
    const r = run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", path.join(app, "Contents", "Info.plist")],
      { encoding: "utf8", timeout: 2000 });
    if (!r || r.status !== 0 || typeof r.stdout !== "string") return null;
    const v = r.stdout.trim();
    return VERSION_RE.test(v) ? v : null;
  } catch { return null; }
}

/**
 * The version the running Brave `bravePid` was started from, read off its helper
 * processes' paths, or null. A helper outside `<app>/Contents/Frameworks/` (some
 * other install) or helpers naming two versions → null. Seams: _spawnSync, _platform.
 * @returns {{ version: string, versionsDir: string } | null}
 */
function readRunningVersion(bravePid, bravePath, opts = {}) {
  if ((opts._platform || process.platform) !== "darwin") return null;
  const app = appRootFor(bravePath);
  if (!app || !Number.isInteger(bravePid) || bravePid <= 0) return null;
  const run = opts._spawnSync || spawnSync;
  let out;
  try {
    const r = run("/bin/ps", ["-axww", "-o", "pid=,ppid=,args="], { encoding: "utf8", timeout: 3000, maxBuffer: 16 * 1024 * 1024 });
    if (!r || r.status !== 0 || typeof r.stdout !== "string") return null;
    out = r.stdout;
  } catch { return null; }
  const frameworks = path.join(app, "Contents", "Frameworks") + "/";
  let found = null;
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m || Number(m[2]) !== bravePid) continue;
    const h = m[3].match(HELPER_RE);
    if (!h || !h[1].startsWith(frameworks)) continue;
    if (found && found.version !== h[2]) return null; // two versions: cannot say
    found = { version: h[2], versionsDir: h[1] };
  }
  return found;
}

/**
 * A cached checker. The installed version is re-read at most every `ttlMs`; a
 * Brave's running version never changes, so once read it is kept for that
 * handle (a WeakMap, so a relaunch on a reused pid starts fresh); a failed read
 * is retried after `ttlMs`.
 *   check({ handle, bravePid, bravePath }) → { installed, running, mismatch, frameworkPresent }
 */
function createVersionCheck({ readInstalled = readInstalledVersion, readRunning = readRunningVersion, exists = fs.existsSync, now = Date.now, ttlMs = 5000 } = {}) {
  let inst = { key: null, at: -Infinity, value: null };
  const running = new WeakMap(); // handle → { at, value }
  function check({ handle, bravePid, bravePath }) {
    const t = now();
    if (inst.key !== bravePath || t - inst.at >= ttlMs) inst = { key: bravePath, at: t, value: readInstalled(bravePath) };
    let r = handle ? running.get(handle) : null;
    if (!r || (r.value === null && t - r.at >= ttlMs)) {
      r = { at: t, value: readRunning(bravePid, bravePath) };
      if (handle) running.set(handle, r);
    }
    const run = r.value;
    const installed = inst.value;
    let frameworkPresent = null;
    if (run) { try { frameworkPresent = !!exists(run.versionsDir + run.version); } catch { frameworkPresent = null; } }
    return {
      installed,
      running: run ? run.version : null,
      mismatch: !!(installed && run && installed !== run.version),
      frameworkPresent,
    };
  }
  return { check };
}

/**
 * Relaunch an out-of-date Brave — only when nothing else could be hurt:
 * `inFlight()` (relay calls running, this one included) must be 1, before AND
 * after the probes; `probeLock()` must say unlocked, both before the hold
 * check and again right after it (a throw counts as locked: someone may be
 * typing a password); and `probeHold()` — the idle
 * reaper's own holds (a fresh keep-alive file, a script on the CDP port) —
 * must return null (a reason string, or a throw, holds). `relaunch()` is the
 * caller's hard-close of its OWN handle; it resolves false when the old Brave
 * has not exited yet ("close-pending": the caller must not launch now).
 * Unknown or matching versions do nothing.
 * @returns {Promise<{ action: "none" | "deferred" | "relaunched" | "close-pending", reason?: string }>}
 */
async function relaunchIfOutdated({ state, inFlight, probeLock, probeHold = async () => null, relaunch }) {
  if (!state || !state.mismatch) return { action: "none" };
  if (inFlight() > 1) return { action: "deferred", reason: "another relay call is running" };
  const lockOn = async () => {
    let st;
    try { st = await probeLock(); } catch (e) { st = { locked: true, reason: `the lock probe failed: ${e.message}` }; }
    return !st || st.locked ? `the secret-on-page lock is on${st && st.reason ? ` (${st.reason})` : ""}` : null;
  };
  let why = await lockOn(); // first, so a locked Brave needs no lsof
  if (why) return { action: "deferred", reason: why };
  let hold;
  try { hold = await probeHold(); } catch (e) { hold = `the check for scripts using this Brave failed: ${e.message}`; }
  if (hold) return { action: "deferred", reason: hold };
  // Again, right before closing: the hold check can take seconds (lsof), and
  // a password page opened by hand meanwhile must still hold the relaunch.
  why = await lockOn();
  if (why) return { action: "deferred", reason: why };
  if (inFlight() > 1) return { action: "deferred", reason: "another relay call is running" };
  const exited = await relaunch();
  return exited === false ? { action: "close-pending" } : { action: "relaunched" };
}

/**
 * Wait for `pid` to exit WITHOUT signalling it: polls process.kill(pid, 0) —
 * signal 0 sends nothing, it only asks whether the pid exists (the one kill
 * call in this module). Resolves true once it is gone (ESRCH), false at
 * `timeoutMs` or for a missing pid (unknown is never "gone"). Seams: _probe,
 * _sleep, now.
 */
async function waitForPidExit(pid, { timeoutMs = 10_000, intervalMs = 100, _probe = (p) => process.kill(p, 0), _sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const gone = () => { try { _probe(pid); return false; } catch (e) { return !!e && e.code === "ESRCH"; } };
  const end = now() + timeoutMs;
  for (;;) {
    if (gone()) return true;
    if (now() >= end) return false;
    await _sleep(intervalMs);
  }
}

// After an old Brave did not close or exit when a version relaunch asked it
// to, index.js tries no relaunch on that same pid for this long. A function so
// the isolated test harness can shorten it ($HARNESS_DIR/stuck-backoff-ms).
const VERSION_STUCK_BACKOFF_MS = 10 * 60_000;
function versionStuckBackoffMs() { return VERSION_STUCK_BACKOFF_MS; }

module.exports = { appRootFor, readInstalledVersion, readRunningVersion, createVersionCheck, relaunchIfOutdated, waitForPidExit, versionStuckBackoffMs };

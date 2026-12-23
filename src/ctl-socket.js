"use strict";

// ctl-socket.js — a local script asks the relay that owns a profile to (re)start
// that profile's Brave and tell it the CDP port (2026-12-18, plan C; ask
// as-ops/ask-uw4dqy). Field case: the idle reaper closed a session's Brave
// after 45 min (10 min while another relay Brave was open), and a script run
// hourly from a background job then read the profile's DevToolsActivePort and
// dialled a dead port. A keep-alive was ruled out; this is "start it now".
//
// Transport: a Unix domain socket only, never TCP —
//   <cache root>/ctl/<relay pid>.sock   (folder 0700, socket 0600)
// Only the owning user can reach it: the folder's mode is the control (any
// path through it needs search permission), the socket's own mode a second
// one (BSD and Linux both check write permission on connect; test/ctl-socket
// demonstrates EACCES on a 000 socket). Node's net module exposes no peer
// credentials (no getpeereid / SO_PEERCRED), so the peer uid is not checked.
//
// Protocol: one JSON line in (at most MAX_LINE bytes, within READ_TIMEOUT_MS),
// one JSON line out, then the connection closes. Exactly one request:
//   {"op":"ensure","dir":"<the profile dir, realpath>","holdMinutes":N}
// `dir` is an identity check, not a parameter: a relay refuses a dir that is
// not its own claimed profile (a stale sidecar whose pid was reused by another
// relay must never hand out THAT relay's Brave). `holdMinutes` (optional,
// HOLD_MIN..HOLD_MAX, default HOLD_DEFAULT) is how long the idle reaper leaves
// this Brave alone after the ensure — a bounded hold, not a keep-alive. Any
// other key, op or value is refused. Reply:
// {"ok":true,"cdpPort":N,"dir":"<the profile this Brave runs on, realpath>",
// "mode":"base"|"clone"} (the port is on 127.0.0.1; dir/mode added 2026-12-23
// for the lazy base, where a relay asked for its base may have claimed a clone
// — an onEnsure handler that returns a bare port number still gets the old
// {"ok":true,"cdpPort":N}) or {"ok":false,"error":"…"}. One request runs at a time;
// another gets {"ok":false,"error":"busy"} (the client retries).
//
// The plain-flags relay never opens one (startCtlSocket throws): CDP from
// outside would bypass its sign-in lock and tool allowlist.
//
// Lazy base (2026-12-23, ask as-ops/ask-6xzcxq): a default relay holds no
// profile before its first browser call, nor after it gave the BASE back on an
// idle close (src/index.js), so no profile's status sidecar or claim record
// names it. While it holds none it writes <ctl folder>/<pid>.home — one JSON
// line {"v":1,"pid":N,"home":"<its project's base profile dir, realpath>"},
// 0600 — and removes it when it claims a profile and when it exits; an ensure
// with "dir" = that home then claims a profile and launches as a tool call
// would. scripts/relay-ensure.js reads it only when no live relay owns the
// profile. A SIGKILLed relay's file is swept like its socket.

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const CTL_DIRNAME = "ctl";
const MAX_LINE = 1024;
const READ_TIMEOUT_MS = 5000;
const HOLD_MIN = 1;
const HOLD_MAX = 10;
const HOLD_DEFAULT = 5;
// macOS sun_path is 104 bytes including the terminating NUL (Linux: 108).
const SUN_PATH_MAX = 103;
const PLAINFLAGS_REFUSAL =
  "the plain-flags relay refuses ensure: a script driving its Brave over CDP would bypass its sign-in lock and tool list";
const ALLOWED_KEYS = new Set(["op", "dir", "holdMinutes"]);

function ctlDir(cacheRoot) { return path.join(cacheRoot, CTL_DIRNAME); }
function ctlSocketPath(cacheRoot, pid = process.pid) { return path.join(ctlDir(cacheRoot), `${pid}.sock`); }
/** Lazy base: the file naming the base profile of a relay that holds no profile. */
function ctlHomePath(cacheRoot, pid = process.pid) { return path.join(ctlDir(cacheRoot), `${pid}.home`); }
/** The hold, in ms, for `holdMinutes` (a seam: the relay harness shortens a minute). */
function holdMs(holdMinutes) { return holdMinutes * 60_000; }

/** One request line → { ok: true, dir, holdMinutes } or { ok: false, error }. */
function parseRequest(line) {
  let req;
  try { req = JSON.parse(line); } catch { return { ok: false, error: "bad request: not JSON" }; }
  if (!req || typeof req !== "object" || Array.isArray(req)) return { ok: false, error: "bad request: not an object" };
  for (const k of Object.keys(req)) if (!ALLOWED_KEYS.has(k)) return { ok: false, error: `bad request: unknown key ${JSON.stringify(k).slice(0, 40)}` };
  if (req.op !== "ensure") return { ok: false, error: "bad request: the only op is \"ensure\"" };
  if (typeof req.dir !== "string" || !path.isAbsolute(req.dir)) return { ok: false, error: "bad request: dir must be the absolute profile dir" };
  let holdMinutes = HOLD_DEFAULT;
  if (req.holdMinutes !== undefined) {
    holdMinutes = req.holdMinutes;
    if (typeof holdMinutes !== "number" || !Number.isFinite(holdMinutes) || holdMinutes < HOLD_MIN || holdMinutes > HOLD_MAX) {
      return { ok: false, error: `bad request: holdMinutes must be a number from ${HOLD_MIN} to ${HOLD_MAX}` };
    }
  }
  return { ok: true, dir: req.dir, holdMinutes };
}

/** Create (or tighten) the 0700 ctl folder; refuse a symlink, a non-folder, or one another user owns. */
function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a plain folder (a symlink or a file) — not opening a control socket there`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${dir} belongs to uid ${st.uid} — not opening a control socket there`);
  if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

/** A leftover socket at OUR pid's path (a previous process with this pid died
 *  without cleaning up) is removed; anything else there is refused. */
function clearStaleSocket(sockPath) {
  let st;
  try { st = fs.lstatSync(sockPath); } catch (e) { if (e.code === "ENOENT") return; throw e; }
  const mine = typeof process.getuid !== "function" || st.uid === process.getuid();
  if (!st.isSocket() || !mine) throw new Error(`${sockPath} exists and is not a stale socket of ours — not replacing it`);
  fs.unlinkSync(sockPath);
}

/**
 * Remove sockets a SIGKILLed relay left in the ctl folder (fix round 1): only
 * entries named <digits>.sock whose pid is gone (signal 0 → ESRCH; EPERM or
 * alive → kept) that are sockets this user owns (lstat: a symlink is never
 * followed, and never removed). `ownPid`'s own path is clearStaleSocket's.
 * Returns the names removed.
 */
function sweepDeadSockets(dir, ownPid = process.pid) {
  const removed = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return removed; }
  for (const name of names) {
    const m = /^([1-9][0-9]{0,6})\.sock$/.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === ownPid) continue;
    const p = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(p); } catch { continue; }
    if (!st.isSocket()) continue;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) continue;
    let gone = false;
    try { process.kill(pid, 0); } catch (e) { gone = e.code === "ESRCH"; }
    if (!gone) continue;
    try {
      const again = fs.lstatSync(p);
      if (again.ino === st.ino) { fs.unlinkSync(p); removed.push(name); } // the same socket file still
    } catch { /* gone meanwhile */ }
  }
  return removed;
}

/**
 * Lazy base: remove <pid>.home files a SIGKILLed relay left (regular files of
 * this user whose pid is gone; ESRCH only). Returns the names removed.
 */
function sweepDeadHomes(dir, ownPid = process.pid) {
  const removed = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return removed; }
  for (const name of names) {
    const m = /^([1-9][0-9]{0,6})\.home$/.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === ownPid) continue;
    const p = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(p); } catch { continue; }
    if (!st.isFile()) continue;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) continue;
    let gone = false;
    try { process.kill(pid, 0); } catch (e) { gone = e.code === "ESRCH"; }
    if (!gone) continue;
    try { fs.unlinkSync(p); removed.push(name); } catch { /* gone meanwhile */ }
  }
  return removed;
}

/** Write (home: the base dir, realpath) or remove (home null) this relay's <pid>.home, tmp+rename 0600. */
function writeHome(cacheRoot, home, pid = process.pid) {
  const p = ctlHomePath(cacheRoot, pid);
  if (!home) {
    try { fs.unlinkSync(p); } catch (e) { if (e.code !== "ENOENT") throw e; }
    return;
  }
  const tmp = `${p}.${pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, pid, home }) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, p);
}

/**
 * Listen on <cacheRoot>/ctl/<pid>.sock. Resolves { path, close() }.
 * onEnsure({ dir, holdMinutes }) resolves the CDP port (or { port, dir, mode },
 * passed on in the reply as cdpPort, dir, mode) or throws (its message
 * is the reply's error). It is never given anything else from the caller.
 */
async function startCtlSocket({ cacheRoot, plain, onEnsure, pid = process.pid, log = () => {} }) {
  if (plain) throw new Error(PLAINFLAGS_REFUSAL);
  if (process.platform === "win32") throw new Error("no control socket on Windows");
  if (typeof onEnsure !== "function") throw new Error("startCtlSocket: onEnsure is required");
  const dir = ctlDir(cacheRoot);
  const sockPath = ctlSocketPath(cacheRoot, pid);
  if (Buffer.byteLength(sockPath) > SUN_PATH_MAX) throw new Error(`control socket path is ${Buffer.byteLength(sockPath)} bytes, over the ${SUN_PATH_MAX}-byte limit: ${sockPath}`);
  ensurePrivateDir(dir);
  clearStaleSocket(sockPath);
  try {
    const swept = sweepDeadSockets(dir, pid);
    if (swept.length) log(`control socket: removed ${swept.length} left by relays that are gone (${swept.join(", ")})`);
  } catch (e) { log(`control socket: sweep of dead relays' sockets failed: ${e.message}`); }
  try {
    const swept = sweepDeadHomes(dir, pid);
    if (swept.length) log(`control socket: removed ${swept.length} .home file(s) left by relays that are gone (${swept.join(", ")})`);
  } catch (e) { log(`control socket: sweep of dead relays' .home files failed: ${e.message}`); }

  let busy = false;
  const server = net.createServer((sock) => {
    let buf = "";
    let got = false;
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    const reply = (obj) => { try { sock.end(JSON.stringify(obj) + "\n"); } catch { /* gone */ } };
    const timer = setTimeout(() => { if (!got) { got = true; reply({ ok: false, error: "timed out waiting for the request" }); } }, READ_TIMEOUT_MS);
    timer.unref();
    sock.on("data", async (chunk) => {
      if (got) return;
      buf += chunk;
      const nl = buf.indexOf("\n");
      const line = nl === -1 ? buf : buf.slice(0, nl);
      if (Buffer.byteLength(line) > MAX_LINE) { got = true; clearTimeout(timer); reply({ ok: false, error: `bad request: over ${MAX_LINE} bytes` }); return; }
      if (nl === -1) return;
      got = true;
      clearTimeout(timer);
      const req = parseRequest(line);
      if (!req.ok) { log(`control socket: refused a request (${req.error})`); reply({ ok: false, error: req.error }); return; }
      if (busy) { reply({ ok: false, error: "busy" }); return; }
      busy = true;
      try {
        // A number (the port), or { port, dir, mode }: the profile the ensure
        // ended up on (lazy base: a relay with no profile may claim a clone).
        const res = await onEnsure({ dir: req.dir, holdMinutes: req.holdMinutes });
        const port = res && typeof res === "object" ? res.port : res;
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("no CDP port");
        reply({ ok: true, cdpPort: port, ...(res && typeof res === "object" && res.dir ? { dir: res.dir, mode: res.mode } : {}) });
      } catch (e) {
        reply({ ok: false, error: String((e && e.message) || e).slice(0, 500) });
      } finally {
        busy = false;
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => { server.off("error", reject); resolve(); });
  });
  server.on("error", (e) => log(`control socket error: ${e.message}`));
  // The folder (0700) already keeps others out between listen() and this.
  fs.chmodSync(sockPath, 0o600);
  const ino = fs.lstatSync(sockPath).ino;
  let closed = false;
  return {
    path: sockPath,
    /** Lazy base: name the base profile this relay will claim (home), or stop naming one (null). Throws on a write failure. */
    setHome(home) {
      if (closed && home) return;
      writeHome(cacheRoot, home, pid);
    },
    /**
     * Stop listening and remove the socket file. Synchronous. libuv itself
     * unlinks a listening pipe's path when the server closes (measured: Node
     * v26 on macOS), so the ino-checked unlink here is the fallback for a
     * platform that does not. Only a SIGKILLed relay leaves the file behind;
     * the next relay with that pid replaces it (clearStaleSocket), and any
     * relay starting once that pid is gone removes it (sweepDeadSockets).
     */
    close() {
      if (closed) return;
      closed = true;
      try { writeHome(cacheRoot, null, pid); } catch { /* best-effort */ }
      try {
        const st = fs.lstatSync(sockPath);
        if (st.isSocket() && st.ino === ino) fs.unlinkSync(sockPath);
      } catch { /* gone */ }
      try { server.close(); } catch { /* not listening */ }
    },
  };
}

module.exports = {
  CTL_DIRNAME, MAX_LINE, READ_TIMEOUT_MS, HOLD_MIN, HOLD_MAX, HOLD_DEFAULT, SUN_PATH_MAX, PLAINFLAGS_REFUSAL,
  ctlDir, ctlSocketPath, ctlHomePath, holdMs, parseRequest, ensurePrivateDir, clearStaleSocket, sweepDeadSockets,
  sweepDeadHomes, writeHome, startCtlSocket,
};

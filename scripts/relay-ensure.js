#!/usr/bin/env node
"use strict";
// relay-ensure.js — have the relay session that owns a profile (re)start that
// profile's Brave, and print its CDP port (127.0.0.1). For local scripts that
// drive a session's Brave over CDP between tool calls (plan C, 2026-12-18):
// the idle reaper may have closed it, and its DevToolsActivePort is then gone
// (or, from an older relay, stale). This never launches a Brave itself: it
// asks the live relay that owns the profile, over that relay's control socket
// (src/ctl-socket.js), to run its normal launch/attach path.
//
//   node scripts/relay-ensure.js --profile <claimed profile dir> [--hold-minutes N]
//   node scripts/relay-ensure.js --project <slug> [--hold-minutes N]
//   [--cache-root <dir>]   (default: the relay's cache root)
//
// Prints the port alone on stdout. Exit codes:
//   0  ok
//   1  the relay refused or failed (the reason on stderr): plain-flags relay,
//      the secret-on-page lock is on, the launch failed, …
//   2  usage
//   3  no live relay session owns that profile (open the session) — nothing
//      was launched. The relay is found from the profile's status sidecar, or,
//      before the session's first tool call (no sidecar yet), from the claim
//      record the relay writes when it claims (.mcp-wrapper-lock). Lazy base
//      (2026-12-23): a relay that holds no profile yet, or gave its base back
//      after an idle close, is found instead from <cache root>/ctl/<pid>.home,
//      which names its project's base dir — only when no live relay owns that
//      dir; the ensure then claims a profile as a tool call would (the base
//      when free, else a clone) and the port printed is that Brave's.
//   4  --project matched more than one live session, or --profile a base that
//      more than one profile-less session would claim: pass --profile, or make
//      a browser call in the session you mean first
//
// --hold-minutes (1-10, default 5): the idle reaper leaves this Brave alone for
// that long after the ensure. Not a keep-alive: while the script holds a CDP
// connection the reaper's own CDP-client check keeps the Brave; after that its
// usual idle rules apply.
//
// Only the first ensure for a Brave since it started or since the last tool
// call gets a hold; any other gets the port with no grace period, so an idle
// reap can close the Brave before the caller connects. If connecting to the
// returned port fails, run relay-ensure once more (a fresh launch gets a hold).

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { SIDECAR_NAME } = require("../src/status-sidecar.js");
const { RECORD_NAME } = require("../src/profile-lock.js");
const ctlSocket = require("../src/ctl-socket.js");

const EXIT = { OK: 0, FAILED: 1, USAGE: 2, NO_RELAY: 3, AMBIGUOUS: 4 };
const REPLY_TIMEOUT_MS = 90_000;
const BUSY_RETRY_MS = 30_000;

class EnsureError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function parseArgs(argv) {
  const o = { profile: null, project: null, holdMinutes: undefined, cacheRoot: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new EnsureError(EXIT.USAGE, `${a} needs a value`);
      return argv[++i];
    };
    if (a === "--profile") o.profile = val();
    else if (a === "--project") o.project = val();
    else if (a === "--cache-root") o.cacheRoot = val();
    else if (a === "--hold-minutes") {
      const n = Number(val());
      if (!Number.isFinite(n) || n < ctlSocket.HOLD_MIN || n > ctlSocket.HOLD_MAX) {
        throw new EnsureError(EXIT.USAGE, `--hold-minutes must be a number from ${ctlSocket.HOLD_MIN} to ${ctlSocket.HOLD_MAX}`);
      }
      o.holdMinutes = n;
    } else throw new EnsureError(EXIT.USAGE, `unknown argument ${a}`);
  }
  if (!o.profile === !o.project) throw new EnsureError(EXIT.USAGE, "give exactly one of --profile <dir> or --project <slug>");
  return o;
}

function defaultCacheRoot() {
  // The relay's own definition (loaded only when --cache-root is not given).
  return require("../src/pool-shared.js").userCacheRoot();
}

const uidOk = (st) => typeof process.getuid !== "function" || st.uid === process.getuid();

function pidAlive(pid) {
  // Signal 0: an existence check only, nothing is delivered.
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM" ? null : false; }
}

/**
 * The live relay owning `profileDir`, from its status sidecar or else its
 * claim record — or an EnsureError. Requires: that file is a regular file of
 * ours (not a symlink), its pid is alive, and the socket is exactly
 * <cacheRoot>/ctl/<pid>.sock, a socket of ours in a 0700 folder of ours.
 */
function relayFor(profileDir, cacheRoot) {
  const noRelay = (why) => new EnsureError(EXIT.NO_RELAY, `no live relay session owns ${profileDir} (${why}); open that session — nothing was launched`);
  // A relay writes its sidecar only from its first tool call or Brave launch
  // on (never at start: /next reads one as "this session used the relay").
  // Before that, or when the sidecar is a killed relay's, the claim record it
  // writes when it claims (profile-lock.js) names its pid; its socket can then only
  // be <cacheRoot>/ctl/<pid>.sock, checked below like a sidecar's.
  let side = readPidFile(path.join(profileDir, SIDECAR_NAME), "status sidecar", noRelay);
  const sideLive = !!side && pidAlive(side.pid) === true;
  let rec = null;
  try { rec = readPidFile(path.join(profileDir, RECORD_NAME), "claim record", noRelay); } catch (e) { if (!sideLive) throw e; }
  // The claim record names the relay that holds the profile now: a sidecar naming
  // another live pid is a killed relay's whose pid was reused.
  if (rec && pidAlive(rec.pid) === true && (!sideLive || side.pid !== rec.pid)) side = { pid: rec.pid, ctlSocket: ctlSocket.ctlSocketPath(cacheRoot, rec.pid) };
  // Lazy base: no live relay owns the dir — a relay holding no profile whose
  // .home names it would claim it at an ensure.
  if (!side || pidAlive(side.pid) !== true) {
    const idle = idleRelaysFor(profileDir, cacheRoot);
    if (idle.length === 1) return idle[0];
    if (idle.length > 1) {
      throw new EnsureError(EXIT.AMBIGUOUS, `${idle.length} live sessions hold no profile and would claim ${profileDir} (relay pids ${idle.map((r) => r.pid).join(", ")}); make a browser call in the session you mean first, then pass --profile with the dir it claimed`);
    }
  }
  if (!side) throw noRelay("no status sidecar or claim record: no session holds it, or it has ended");
  if (pidAlive(side.pid) !== true) throw noRelay(`relay pid ${side.pid} is not running`);
  return checkedRelay(side, profileDir, cacheRoot, noRelay);
}

/** `side` ({pid, ctlSocket, ctlRefused?}) once its socket is exactly
 *  <cacheRoot>/ctl/<pid>.sock, a socket of ours in a 0700 folder of ours. */
function checkedRelay(side, profileDir, cacheRoot, noRelay) {
  if (!side.ctlSocket) {
    if (side.ctlRefused) throw new EnsureError(EXIT.FAILED, `the relay (pid ${side.pid}) has no control socket: ${side.ctlRefused}`);
    throw noRelay(`relay pid ${side.pid} has no control socket (a relay from before 2026-12-18?)`);
  }
  const want = ctlSocket.ctlSocketPath(cacheRoot, side.pid);
  if (side.ctlSocket !== want) throw noRelay(`its control socket is not ${want}`);
  let dst;
  try { dst = fs.lstatSync(path.dirname(want)); } catch { throw noRelay("no control socket folder"); }
  if (!dst.isDirectory() || !uidOk(dst) || (dst.mode & 0o077) !== 0) throw noRelay("the control socket folder is not a private (0700) folder of yours");
  let sst;
  try { sst = fs.lstatSync(want); } catch { throw noRelay("its control socket is gone"); }
  if (!sst.isSocket() || !uidOk(sst)) throw noRelay("its control socket is not a socket of yours");
  return { pid: side.pid, socket: want, dir: profileDir };
}

/**
 * Lazy base: live relays that hold no profile and whose <cacheRoot>/ctl/<pid>.home
 * names `profileDir` (realpath) as their base — each checked like a sidecar's
 * relay (a regular file of ours, a live pid matching its name, its socket a
 * socket of ours in the 0700 folder). Anything that fails a check is skipped.
 */
function idleRelaysFor(profileDir, cacheRoot) {
  const dir = ctlSocket.ctlDir(cacheRoot);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  const skip = (why) => new EnsureError(EXIT.NO_RELAY, why);
  for (const name of names) {
    const m = /^([1-9][0-9]{0,6})\.home$/.exec(name);
    if (!m) continue;
    try {
      const o = readPidFile(path.join(dir, name), ".home file", skip);
      if (!o || o.pid !== Number(m[1]) || o.home !== profileDir || pidAlive(o.pid) !== true) continue;
      out.push(checkedRelay({ pid: o.pid, ctlSocket: ctlSocket.ctlSocketPath(cacheRoot, o.pid) }, profileDir, cacheRoot, skip));
    } catch { /* not a usable relay */ }
  }
  return out;
}

/** `file`'s JSON when it is a regular file of ours naming a pid; null when absent. */
function readPidFile(file, what, noRelay) {
  let st;
  try { st = fs.lstatSync(file); } catch { return null; }
  if (!st.isFile() || !uidOk(st)) throw noRelay(`its ${what} is not a regular file of yours`);
  let o;
  try { o = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw noRelay(`unreadable ${what}`); }
  if (!o || typeof o !== "object" || !Number.isInteger(o.pid) || o.pid < 2) throw noRelay(`no relay pid in its ${what}`);
  return o;
}

/** Live relays for project `slug`: its base profile and its session clones (default relay roots). */
function findProjectRelays(slug, cacheRoot) {
  if (!/^[\w.@+-]+$/.test(slug) || slug === "." || slug === "..") throw new EnsureError(EXIT.USAGE, `not a project slug: ${JSON.stringify(slug)}`);
  const dirs = [path.join(cacheRoot, "profiles", slug)];
  const clonesRoot = path.join(cacheRoot, "session-clones");
  let names = [];
  try { names = fs.readdirSync(clonesRoot); } catch { /* none */ }
  const re = new RegExp(`^${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-p\\d+-[a-z0-9]+$`);
  for (const n of names) if (re.test(n)) dirs.push(path.join(clonesRoot, n));
  const live = [];
  const refusals = [];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    try { live.push(relayFor(realDir(d), cacheRoot)); } catch (e) {
      if (e.code === EXIT.FAILED) refusals.push(e);
      // Lazy base: several profile-less sessions of this project, each one live.
      else if (e.code === EXIT.AMBIGUOUS) live.push(...idleRelaysFor(realDir(d), cacheRoot));
    }
  }
  if (live.length === 1) return live[0];
  if (live.length > 1) {
    // Lazy base: sessions that hold no profile yet all name the base dir — one
    // line for it (with their pids), and --profile cannot pick between them.
    const idle = live.filter((r) => idleRelaysFor(r.dir, cacheRoot).some((x) => x.pid === r.pid));
    const lines = [];
    for (const r of live) {
      const pids = idle.filter((x) => x.dir === r.dir).map((x) => x.pid);
      const line = `  ${r.dir}${pids.length ? ` (${pids.length} session(s) holding no profile yet: relay pid ${pids.join(", ")})` : ""}`;
      if (!lines.includes(line)) lines.push(line);
    }
    const advice = idle.length > 1 ? `\nSessions holding no profile yet share their base dir: make a browser call in the session you mean first, then pass --profile with the dir it claimed.` : "";
    throw new EnsureError(EXIT.AMBIGUOUS, `${live.length} live sessions for project "${slug}" — pass --profile with one of:\n${lines.join("\n")}${advice}`);
  }
  if (refusals.length) throw refusals[0];
  throw new EnsureError(EXIT.NO_RELAY, `no live relay session for project "${slug}" under ${cacheRoot} — open that session; nothing was launched`);
}

function realDir(d) {
  const abs = path.resolve(d);
  try { return fs.realpathSync(abs); } catch { /* not there yet: resolve its nearest existing parent */ }
  const parent = path.dirname(abs);
  return parent === abs ? abs : path.join(realDir(parent), path.basename(abs));
}

/** One request over the socket → the reply object. */
function exchange(socketPath, req, { timeoutMs = REPLY_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    let buf = "";
    let settled = false;
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(t); sock.destroy(); fn(v); };
    const t = setTimeout(() => done(reject, new EnsureError(EXIT.FAILED, `no reply from the relay within ${timeoutMs / 1000} s`)), timeoutMs);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify(req) + "\n"));
    sock.on("data", (c) => {
      buf += c;
      if (buf.length > 4096) return done(reject, new EnsureError(EXIT.FAILED, "the relay's reply is too long"));
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      try { done(resolve, JSON.parse(buf.slice(0, nl))); } catch { done(reject, new EnsureError(EXIT.FAILED, "the relay's reply is not JSON")); }
    });
    sock.on("error", (e) => done(reject, (e.code === "ECONNREFUSED" || e.code === "ENOENT")
      ? new EnsureError(EXIT.NO_RELAY, `the relay's control socket does not answer (${e.code}); the session may have just ended — nothing was launched`)
      : new EnsureError(EXIT.FAILED, `control socket: ${e.message}`)));
    sock.on("end", () => done(reject, new EnsureError(EXIT.FAILED, "the relay closed the connection without a reply")));
  });
}

async function ensure(opts) {
  const cacheRoot = opts.cacheRoot ? path.resolve(opts.cacheRoot) : defaultCacheRoot();
  const relay = opts.project ? findProjectRelays(opts.project, cacheRoot) : relayFor(realDir(opts.profile), cacheRoot);
  const req = { op: "ensure", dir: relay.dir, ...(opts.holdMinutes !== undefined ? { holdMinutes: opts.holdMinutes } : {}) };
  const deadline = Date.now() + BUSY_RETRY_MS;
  for (;;) {
    const r = await exchange(relay.socket, req);
    if (r && r.ok === true && Number.isInteger(r.cdpPort)) {
      // Lazy base: a session holding no profile claims at the ensure — the
      // base if still free, else a clone. Say which, when it is not the dir asked for.
      if (typeof r.dir === "string" && r.dir !== relay.dir) {
        process.stderr.write(`relay-ensure: note: the session claimed ${r.dir}${r.mode ? ` (${r.mode})` : ""}, not ${relay.dir} — another session took that profile first; the port is this session's Brave\n`);
      }
      return r.cdpPort;
    }
    const err = r && typeof r.error === "string" ? r.error : "unknown error";
    if (err === "busy" && Date.now() < deadline) { await new Promise((res) => setTimeout(res, 250)); continue; }
    throw new EnsureError(EXIT.FAILED, `the relay (pid ${relay.pid}) refused: ${err}`);
  }
}

async function cli(argv) {
  try {
    const port = await ensure(parseArgs(argv));
    process.stdout.write(`${port}\n`);
    return EXIT.OK;
  } catch (e) {
    process.stderr.write(`relay-ensure: ${e.message}\n`);
    return e instanceof EnsureError ? e.code : EXIT.FAILED;
  }
}

if (require.main === module) {
  cli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = { EXIT, parseArgs, relayFor, idleRelaysFor, findProjectRelays, ensure, cli };

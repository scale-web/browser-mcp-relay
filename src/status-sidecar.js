// status-sidecar.js — what this relay is doing, readable by other relays and
// scripts (spec v4 §1c).
//
// `<profile dir>/.mcp-relay-status.json`, written tmp+rename, mode 0600:
//   { v, pid, ppid, sessionId, lane, lastToolCallAt, braveAlive, cdpPort,
//     bravePid, braveVersion, braveVersionMismatch, mode, ctlSocket, ctlRefused,
//     conflict? }
// ctlSocket: this relay's control socket (src/ctl-socket.js,
// <cache root>/ctl/<pid>.sock; scripts/relay-ensure.js reads it), or null with
// ctlRefused saying why (the plain-flags relay refuses; an open that failed).
// Both are staged at relay start and written only with the first real write
// (a tool call, a Brave launch, …): the file must not exist before then, since
// ~/.claude/commands/next.md reads its existence for a session as "this
// session used the relay" and then probes it (which launches a Brave).
// braveVersion {installed, running, frameworkPresent} / braveVersionMismatch
// (src/brave-version.js; null / false with no Brave) are written by index.js
// whenever a version check's answer changes — each relay_status, each browser
// call that reuses the Brave, and the minute tick.
// External consumers (gate 2: own-relay-port.mjs and friends) read cdpPort /
// bravePid here instead of guessing a port from the slot. Tool-call activity is
// written at most once a minute (an unref'd interval); Brave and mode changes
// are written immediately, because a consumer needs the new cdpPort right away.
// Lazy base (2026-12-23, ask as-ops/ask-6xzcxq): a default relay claims its
// profile only at its first browser call and may give the BASE back after an
// idle close (src/index.js). While it holds no profile (mode "none") the
// sidecar has no dir: nothing is written, and setDir() moves it to the dir of
// the next claim (the file in the old dir, if still ours, is removed).

const fs = require("node:fs");
const path = require("node:path");
const profileLock = require("./profile-lock.js");

const SIDECAR_NAME = ".mcp-relay-status.json";
const SIDECAR_VERSION = 1;
// relay_status's mode while a lazy-base relay holds no profile (src/index.js).
const NO_PROFILE = "none";

function writeSidecarFile(dir, data) {
  const p = path.join(dir, SIDECAR_NAME);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function readSidecar(dir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, SIDECAR_NAME), "utf8"));
    return v && typeof v === "object" ? v : null;
  } catch { return null; }
}

class StatusSidecar {
  /**
   * @param {{ dir: string|null, mode: string, intervalMs?: number, onTick?: () => void, _now?: () => number }} opts
   *   dir null: no profile yet (lazy base) — nothing is written until setDir().
   */
  constructor({ dir, mode, intervalMs = 60_000, onTick = null, _now = () => Date.now() }) {
    this.dir = dir;
    this.onTick = onTick;
    this._now = _now;
    this.intervalMs = intervalMs;
    this.lastWriteAt = 0;
    this.dirty = false;
    this.data = {
      v: SIDECAR_VERSION,
      pid: process.pid,
      ppid: process.ppid,
      sessionId: process.env.CLAUDE_CODE_SESSION_ID || null,
      lane: null,
      lastToolCallAt: null,
      braveAlive: false,
      cdpPort: null,
      bravePid: null,
      braveVersion: null,
      braveVersionMismatch: false,
      mode,
      ctlSocket: null,
      ctlRefused: null,
    };
    this.timer = null;
  }

  /** Merge `partial`; write now if `force`, else at most once per interval. */
  update(partial, { force = false } = {}) {
    Object.assign(this.data, partial);
    this.dirty = true;
    if (force || this._now() - this.lastWriteAt >= this.intervalMs) this.flush();
  }

  /**
   * Merge `partial` WITHOUT a write of its own: it goes out with the next
   * write something else triggers (a tool call, a Brave launch or close, a
   * conflict). For fields that must not create the file by themselves (fix
   * round 1, plan C: ctlSocket / ctlRefused are known at relay start, but
   * /next reads the file's existence as "this session used the relay").
   */
  stage(partial) {
    Object.assign(this.data, partial);
  }

  /**
   * Lazy base: this relay now holds profile `dir` (null: none) in `mode`. The
   * file in the old dir goes if it is still ours; the data waits (dirty) for
   * the next write, which lands in the new dir.
   */
  setDir(dir, mode) {
    if (this.dir && this.dir !== dir) this.removeOwnFile();
    this.dir = dir || null;
    this.data.mode = mode;
    this.dirty = true;
  }

  flush() {
    if (!this.dirty || !this.dir) return;
    try {
      writeSidecarFile(this.dir, this.data);
      this.lastWriteAt = this._now();
      this.dirty = false;
    } catch (e) {
      process.stderr.write(`[mcp-relay] status sidecar write failed: ${e.message}\n`);
    }
  }

  start() {
    this.flush();
    this.timer = setInterval(() => {
      if (this.onTick) { try { this.onTick(); } catch { /* best-effort */ } }
      this.flush();
    }, this.intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Remove the file at shutdown — only if it is still ours. */
  remove() {
    this.stop();
    this.removeOwnFile();
  }

  /** Unlink this dir's file when it is ours (its pid is this process); never another relay's. */
  removeOwnFile() {
    if (!this.dir) return;
    const side = readSidecar(this.dir);
    if (side && side.pid === process.pid) {
      try { fs.unlinkSync(path.join(this.dir, SIDECAR_NAME)); } catch { /* gone */ }
    }
  }
}

/** Who holds `baseDir`, as far as its record and sidecar tell. */
function describeHolder(dir, opts = {}) {
  let rec;
  try { rec = profileLock.readRecord(dir, opts); } catch { rec = { kind: "unparseable" }; }
  if (rec.kind === "absent") return null;
  if (rec.kind !== "ok") return { format: "unreadable record" };
  const legacy = !(Number.isFinite(rec.meta.v) && rec.meta.v >= profileLock.RECORD_VERSION);
  const held = profileLock.recordHeld(rec, opts).held;
  const side = readSidecar(dir);
  const fresh = side && side.pid === rec.meta.pid ? side : null;
  return {
    pid: rec.meta.pid,
    alive: held,
    sessionId: rec.meta.sessionId || null,
    startedAt: rec.meta.startedAt || null,
    format: legacy ? "legacy (pre-change relay)" : "v2",
    lastToolCallAt: fresh ? fresh.lastToolCallAt : (legacy ? "unknown (pre-change relay)" : null),
    braveAlive: fresh ? fresh.braveAlive : null,
  };
}

const HOW_TO_GET_BASE =
  "The base profile (this project's saved logins) is held by another session. Logins made in this CLONE are deleted " +
  "when this session ends. To work in the base: finish (or close) the session that holds it, then reconnect this " +
  "relay (/mcp). A session also gives the base back once its browser has been closed for being idle; a relay " +
  "reconnected after that claims the base at its first browser call. Never sign in to client accounts here unless " +
  "losing that login at session end is fine.";

const NO_PROFILE_NOTE =
  "This relay holds no browser profile right now. Its next browser call claims one: the BASE profile (this project's " +
  "saved logins) when no other session holds it, else a CLONE (logins made there are deleted when this session ends). " +
  "A relay that holds the base gives it back once its browser has been closed for being idle, so other sessions can " +
  "use it. Call relay_status again after a browser call to see which one this relay got.";

/**
 * Build relay_status's payload. Reads only records and sidecars — never
 * launches Brave or claims anything. `homeDir`: the project's base profile
 * dir, for a relay that holds no profile (lazy base: dir null, mode "none").
 */
function buildRelayStatus({ self, dir, baseDir, mode, homeDir = null, clonesRoot, cloneBelongsTo, metaGuard }) {
  const project = path.basename(baseDir || dir || homeDir);
  const clones = [];
  let names = [];
  try { names = fs.readdirSync(clonesRoot); } catch { /* none yet */ }
  for (const name of names) {
    if (!cloneBelongsTo(name, project)) continue;
    const d = path.join(clonesRoot, name);
    const holder = describeHolder(d);
    clones.push({ name, self: d === dir, ownerPid: holder ? holder.pid : null, alive: holder ? holder.alive : false,
      lastToolCallAt: holder ? holder.lastToolCallAt : null, braveAlive: holder ? holder.braveAlive : null });
  }
  const out = {
    mode,
    profile: project,
    dir,
    pid: process.pid,
    sessionId: self.sessionId,
    braveAlive: self.braveAlive,
    cdpPort: self.cdpPort,
    bravePid: self.bravePid,
    // src/brave-version.js: the installed app's version and the one this Brave
    // runs (null = unknown or no Brave). A mismatch means Brave updated itself
    // in place; the next browser call relaunches it when it safely can.
    braveVersion: self.braveVersion
      ? { installed: self.braveVersion.installed, running: self.braveVersion.running, frameworkPresent: self.braveVersion.frameworkPresent }
      : null,
    braveVersionMismatch: !!(self.braveVersion && self.braveVersion.mismatch),
    metaGuard,
  };
  if (mode === "clone") {
    out.base = { dir: baseDir, holder: describeHolder(baseDir) };
    out.howToGetBase = HOW_TO_GET_BASE;
  }
  if (mode === NO_PROFILE) {
    out.base = { dir: homeDir, holder: homeDir ? describeHolder(homeDir) : null };
    out.note = NO_PROFILE_NOTE;
  }
  if (self.conflict) out.conflict = self.conflict;
  out.clonesInThisProject = clones;
  return out;
}

const LOST_BASE_NOTE =
  " This session gave the base back when its browser was closed for being idle, and another session took it; this " +
  "clone is kept for the rest of the session. To get the base again: once that session's browser has been idle-closed " +
  "(or the session ends), reconnect this relay (/mcp) — its next browser call claims the base. Reconnecting ends this " +
  "clone: sign-ins made only in it are lost, so finish any work that depends on them first.";

/** The leading text item announced on a mode change. `lostBase`: this relay
 *  held the base earlier and gave it back on an idle close (lazy base). */
function modeAnnouncement(mode, project, { lostBase = false } = {}) {
  if (mode === "base") {
    return `[browser-mcp-relay] Browser profile: BASE profile "${project}" — logins persist across sessions. Call relay_status for details.`;
  }
  if (mode === "clone") {
    return `[browser-mcp-relay] Browser profile: CLONE of "${project}" (another session holds the base) — logins made here are DELETED when this session ends. Call relay_status before any sign-in.${lostBase ? LOST_BASE_NOTE : ""}`;
  }
  return `[browser-mcp-relay] Browser profile: TEMPORARY (temp-dir project) — nothing persists after this session. Call relay_status for details.`;
}

module.exports = {
  SIDECAR_NAME,
  SIDECAR_VERSION,
  NO_PROFILE,
  NO_PROFILE_NOTE,
  StatusSidecar,
  readSidecar,
  describeHolder,
  buildRelayStatus,
  modeAnnouncement,
  HOW_TO_GET_BASE,
};

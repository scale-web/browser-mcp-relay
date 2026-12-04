// default-lock.js — the DEFAULT relay's secret-on-page lock (register A77;
// Trevor's ruling as-ops/ask-a2ggu5 rev 2, "Lock, except session-filled
// values"). The plain-flags lock (src/plainflags-lock.js) run with
// `mode: "default"`: it locks on a FILLED SECRET FIELD only (no sign-in-URL
// rule), and a field holding exactly a value this relay process filled itself
// (interaction_fill / form_fill args, recorded just before the call runs) does
// not lock. Characters typed with interaction_press-key are not recorded (they
// lock).
//
// RelayServer runs it as the default relay's `policy`: the tool list and every
// argument pass unchanged; before every call but relay_status / tabs_list (and
// dialog_handle — fix round 2: a JavaScript dialog on a tab where a secret
// field was seen fails that tab closed, and the session must still be able to
// handle it) the lock is probed (locked → refused), and again after every call
// but relay_status / tabs_list (locked → the result, or a thrown error, is
// withheld and a screenshot file it names is deleted). Each lock and unlock is
// logged as one line (`episode`; rule tags, counts and a host only).
// Everything else in the default relay is untouched (tool list, launch flags,
// A76 body stripping, the Meta guard, the vault). An ACCIDENT GUARD, not a
// boundary: `execute`, `cookies_export` and any local CDP client still read
// anything, on purpose.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createLock, createSessionFills, EXEMPT } = require("./plainflags-lock.js");

// Run without the BEFORE-call probe (its result is still probed and withheld): dialog_handle (fix round 2).
const NO_PRE_PROBE = new Set(["dialog_handle"]);
// 2026-12-04 (ask as-ops/ask-psduma): a session could not recover from a FAIL-CLOSED lock (a frame it could not read
// beside a password field) — every tool but relay_status / tabs_list was refused, tabs_close included, and one lock
// held ~15 h. A fail-closed lock means "could not tell", not "nothing typed" (Trevor may be signing in inside the
// frame that cannot be read), so recovery waits RECOVERY_AFTER_MS, timed PER TAB (review round 2: not from the
// start of the lock, which a newer tab or a change of reason inherits): while the lock is fail-closed only (no typed
// secret in any frame that WAS read), the session may close a tab that has failed closed on every probe for that
// long (tabs_close of exactly that tab) and, when that tab is the ONLY tab (tabs_close refuses the last one), open one blank tab
// (tabs_new, its arguments dropped — a tabs_new with a url, or with 8 tabs open, would navigate or prune others).
// Closing reads nothing; tabs_close answers with the index and URL tabs_list already shows. Both are still probed
// AFTER the call, so a result is withheld while locked. (review of e1a26af, M1 and M2)
const RECOVERY_AFTER_MS = 10 * 60 * 1000;
const RECOVERY_HINT = " — part of a tab could not be read beside a password field (fail closed); none of what could be read holds a typed password or code. A real sign-in clears this by itself. If it has held 10 minutes: find the tab with tabs_list and close it with tabs_close (allowed then, for that tab only; if it is the only tab, first open a blank one with tabs_new), or ask Trevor.";
// Upstream tools that write a screenshot file and name it in their result.
const SHOT_TOOLS = new Set(["content_take-screenshot", "navigation_go-to", "navigation_go-back-or-forward", "navigation_reload"]);
const SHOT_KEYS = new Set(["filePath", "screenshotFilePath"]);

/** Absolute .png / .jpeg paths a screenshot result names (structuredContent and its JSON text). */
function screenshotFiles(response) {
  const out = new Set();
  const walk = (v, depth) => {
    if (!v || typeof v !== "object" || depth > 8) return;
    for (const [k, x] of Object.entries(v)) {
      if (SHOT_KEYS.has(k) && typeof x === "string") out.add(x);
      else walk(x, depth + 1);
    }
  };
  if (response && typeof response === "object") {
    walk(response.structuredContent, 0);
    for (const c of Array.isArray(response.content) ? response.content : []) {
      if (c && c.type === "text" && typeof c.text === "string") { try { walk(JSON.parse(c.text), 0); } catch { /* prose */ } }
    }
  }
  return [...out].filter((f) => path.isAbsolute(f) && /\.(png|jpe?g)$/i.test(f));
}

function deleteScreenshots(name, response) {
  if (!SHOT_TOOLS.has(name)) return;
  for (const f of screenshotFiles(response)) {
    try { if (fs.lstatSync(f).isFile()) fs.rmSync(f, { force: true }); } catch { /* gone */ }
  }
}

/**
 * @param {object} o
 * @param {() => (object|null)} o.getContext  the relay's Playwright BrowserContext (null while no Brave)
 * @param {(text: string) => void} [o.notice]  LOCKED / UNLOCKED, on the next tool result
 * @param {(m: string) => void} [o.log]
 * @param {object} [o.lock]  test seam (default: createLock in default mode)
 * @param {object} [o.sessionFills]  test seam (default: createSessionFills())
 * @param {(e: object) => void} [o.episode]  one call per lock / unlock (the lock-episode log)
 */
function createDefaultLockPolicy({ getContext, notice = () => {}, log = () => {}, lock = null, sessionFills = null, frameTimeoutMs, episode = null } = {}) {
  const fills = sessionFills || createSessionFills();
  const theLock = lock || createLock({ getContext, notice, log, mode: "default", sessionFills: fills, episode, ...(frameTimeoutMs ? { frameTimeoutMs } : {}) });
  const now = typeof theLock.now === "function" ? theLock.now : () => Date.now(); // the lock's own clock
  const text = theLock.LOCK_TEXT;
  const locked = (reason, tail = "") => ({ isError: true, content: [{ type: "text", text: `[mcp-relay] ${text} (${reason})${tail}` }] });
  const probeOrFail = async () => { try { return await theLock.probe(); } catch { return { locked: true, reason: "the lock probe failed — fail closed" }; } };
  // Fail-closed only: some frame could not be read and NO typed secret was readable anywhere (a failed probe or
  // read, which leaves no counts, never qualifies).
  const failClosedOnly = (st) => st.filled === 0 && st.unreadable > 0;
  // This tab has failed closed, on every probe, for RECOVERY_AFTER_MS or more.
  const stuck = (page) => { const t = typeof theLock.failedClosedSince === "function" ? theLock.failedClosedSince(page) : null; return Number.isFinite(t) && now() - t >= RECOVERY_AFTER_MS; };
  // → { args } to let the call run, or null.
  function recovery(name, args) {
    if (name !== "tabs_close" && name !== "tabs_new") return null;
    let pages = [];
    try { const ctx = getContext(); pages = ctx ? ctx.pages() : []; } catch { return null; }
    if (name === "tabs_new") return pages.length === 1 && stuck(pages[0]) ? { args: {} } : null;
    const a = args && typeof args === "object" ? args : {};
    return Number.isInteger(a.index) && a.index >= 0 && a.index < pages.length && stuck(pages[a.index]) ? { args } : null;
  }

  return {
    lock: theLock,
    filterToolsList: (tools) => tools,

    async beforeCall(name, args) {
      if (EXEMPT.includes(name) || NO_PRE_PROBE.has(name)) return { args };
      let st;
      try { st = await theLock.probe(); } catch (e) { return { refusal: locked(`the lock probe failed: ${e.message} — fail closed`) }; }
      if (st.locked) {
        if (failClosedOnly(st)) {
          const ok = recovery(name, args);
          if (ok) return ok;
        }
        return { refusal: locked(st.reason, failClosedOnly(st) ? RECOVERY_HINT : "") };
      }
      // The exception: what this call will put into the page (its own args), recorded just before it runs.
      const a = args && typeof args === "object" ? args : {};
      if (name === "interaction_fill") fills.record(a.value);
      if (name === "form_fill" && Array.isArray(a.fields)) for (const f of a.fields) if (f && typeof f === "object") fills.record(f.value);
      return { args };
    },

    async afterCall(name, response) {
      if (EXEMPT.includes(name)) return response;
      const st = await probeOrFail();
      if (!st.locked) return response;
      deleteScreenshots(name, response);
      return locked(st.reason, " — the result of this call was withheld: the lock came on while it ran." + (failClosedOnly(st) ? RECOVERY_HINT : ""));
    },

    async filterThrown(name, err) {
      if (EXEMPT.includes(name)) return err;
      const st = await probeOrFail();
      if (!st.locked) return err;
      const out = new Error(`[mcp-relay] ${text} (${st.reason}) — this call's error was withheld: the lock came on while it ran.`);
      if (err && err.code !== undefined) out.code = err.code;
      return out;
    },
  };
}

module.exports = { createDefaultLockPolicy, screenshotFiles, SHOT_TOOLS, NO_PRE_PROBE, RECOVERY_HINT, RECOVERY_AFTER_MS };

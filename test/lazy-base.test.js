// lazy-base.test.js — the default relay claims its profile at its first browser
// call, not at start, and gives the BASE back once the idle reaper has closed
// its Brave (src/index.js, 2026-12-23, ask as-ops/ask-6xzcxq).
//
// Real relay processes (src/index.js main() under test/fixtures/relay-harness.js:
// a fake Brave, the mock upstream). The claim tests run the harness's
// "real-pool" mode: the REAL pool-shared.js — kernel flock, claim record,
// retry + clone fallback — on fixture profile dirs under a temp HOME made here.
// No Brave is launched and nothing outside the temp dirs is claimed or
// signalled (reapOrphansFor never runs in that mode). Assertions are on the
// claim record, the flock and the logs on disk.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const mkTmp = require("./helpers/tmp-dirs.js").tmpDirs(test.after);
const { startRelay, waitFor, isAlive } = require("./helpers/reaper-relay.js");
const lock = require("../src/profile-lock.js");
const ctl = require("../src/ctl-socket.js");
const { SIDECAR_NAME } = require("../src/status-sidecar.js");

const T = { timeout: 60000, skip: process.platform !== "darwin" ? "the kernel flock is darwin-only (profile-lock.js)" : false };
const T_CTL = { timeout: 30000, skip: process.platform === "win32" ? "Unix sockets only" : false };
const NOTICE = "[browser-mcp-relay]";
const CLIENT = path.join(__dirname, "..", "scripts", "relay-ensure.js");

/** A temp HOME with one project base profile under the relay's cache root. */
function fixtureHome() {
  const home = fs.realpathSync(mkTmp("lb-"));
  const cache = path.join(home, "Library", "Caches", "browser-mcp-relay");
  const base = path.join(cache, "profiles", "lazyproj");
  fs.mkdirSync(base, { recursive: true });
  // A Brave path that exists (loadConfig step 1), so no real Brave app is read.
  const brave = path.join(home, "fake-brave");
  fs.writeFileSync(brave, "");
  return { home, cache, base, brave, clones: path.join(cache, "session-clones") };
}

/** A relay on the real pool code, its profiles in `h`. */
function realRelay(h, { idleMinutes = "0", files = {}, extraEnv = {} } = {}) {
  return startRelay({
    idleMinutes,
    files: { "real-pool": "1", ...files },
    extraEnv: { HOME: h.home, BROWSER_RELAY_POOL_DIR: h.base, BROWSER_RELAY_BRAVE_PATH: h.brave, ...extraEnv },
  });
}

async function tool(r, name, args = {}) {
  const res = await r.request("tools/call", { name, arguments: args });
  const notices = res.content.filter((c) => c.text.startsWith(NOTICE)).map((c) => c.text);
  return { res, notices, text: res.content[res.content.length - 1].text };
}
const browse = (r) => tool(r, "navigation_go-to", { url: "about:blank" });
const status = async (r) => JSON.parse((await tool(r, "relay_status")).text);
const record = (dir) => lock.readRecord(dir);
const recordPid = (dir) => { const x = record(dir); return x.kind === "ok" ? x.meta.pid : null; };
/** Whether the dir's flock is free right now (taken and closed at once). */
function flockFree(dir) {
  const c = lock.classifyDir(dir);
  if (c.free) lock.closeFlock(c.flock);
  return !!c.free;
}
const claimEvents = (logFile) => {
  try { return fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const clonesOf = (h) => { try { return fs.readdirSync(h.clones).filter((n) => /^lazyproj-p\d+-[a-z0-9]+$/.test(n)); } catch { return []; } };

// ───── claim order ─────

test("a session that never opens a browser does not hold the base: the first session to USE the browser gets it, not the first to start", T, async () => {
  const h = fixtureHome();
  const a = await realRelay(h);
  let b = null;
  try {
    await a.request("tools/list", {});
    const sa = await status(a);
    assert.strictEqual(sa.mode, "none");
    assert.strictEqual(sa.base.dir, h.base);
    assert.strictEqual(record(h.base).kind, "absent", "A, never having used the browser, wrote no claim record");
    assert.ok(flockFree(h.base), "and holds no flock on the base");
    assert.strictEqual(fs.existsSync(path.join(h.base, SIDECAR_NAME)), false, "nor a status sidecar there");

    b = await realRelay(h);
    const first = await browse(b);
    assert.strictEqual(first.res.isError, undefined, first.text);
    assert.ok(first.notices.some((t) => /Browser profile: BASE profile "lazyproj"/.test(t)), first.notices.join("\n"));
    assert.strictEqual(recordPid(h.base), b.child.pid, "B, the first to use the browser, holds the base");
    assert.strictEqual((await status(b)).mode, "base");

    const later = await browse(a);
    assert.strictEqual(later.res.isError, undefined, later.text);
    assert.ok(later.notices.some((t) => /Browser profile: CLONE of "lazyproj"/.test(t)), later.notices.join("\n"));
    assert.ok(!later.notices.some((t) => /gave the base back/.test(t)), "A never held the base: no lost-base hint");
    const sa2 = await status(a);
    assert.strictEqual(sa2.mode, "clone");
    assert.strictEqual(sa2.base.holder.pid, b.child.pid);
    assert.strictEqual(recordPid(h.base), b.child.pid, "the base record is untouched");
    assert.strictEqual(recordPid(sa2.dir), a.child.pid, "A's own clone record");
    assert.ok(fs.existsSync(path.join(sa2.dir, SIDECAR_NAME)), "A's sidecar moved to its clone");
  } finally {
    await a.stop();
    if (b) await b.stop();
  }
});

test("two sessions racing to their first browser call: the kernel lock gives the base to exactly one, the other runs on a clone", T, async () => {
  const h = fixtureHome();
  const a = await realRelay(h);
  const b = await realRelay(h);
  try {
    const [ra, rb] = await Promise.all([browse(a), browse(b)]);
    assert.strictEqual(ra.res.isError, undefined, ra.text);
    assert.strictEqual(rb.res.isError, undefined, rb.text);
    const modes = [(await status(a)).mode, (await status(b)).mode].sort();
    assert.deepStrictEqual(modes, ["base", "clone"]);
    const holder = recordPid(h.base);
    assert.ok(holder === a.child.pid || holder === b.child.pid, `base record pid ${holder}`);
    assert.strictEqual(clonesOf(h).length, 1, "one clone, for the loser");
  } finally {
    await a.stop();
    await b.stop();
  }
});

test("crash while holding the base: a SIGKILLed holder's claim is taken by the next session's first browser call", T, async () => {
  const h = fixtureHome();
  const a = await realRelay(h);
  let b = null;
  try {
    assert.strictEqual((await browse(a)).res.isError, undefined);
    assert.strictEqual(recordPid(h.base), a.child.pid);
    const exited = new Promise((res) => a.child.once("exit", res));
    a.child.kill("SIGKILL"); // the relay this test started
    await exited;
    assert.strictEqual(recordPid(h.base), a.child.pid, "precondition: the dead holder's record is left behind");

    b = await realRelay(h);
    const r = await browse(b);
    assert.strictEqual(r.res.isError, undefined, r.text);
    assert.ok(r.notices.some((t) => /BASE profile/.test(t)), r.notices.join("\n"));
    assert.strictEqual(recordPid(h.base), b.child.pid, "the stale record was replaced");
    assert.strictEqual(clonesOf(h).length, 0, "no clone needed");
  } finally {
    await a.stop();
    if (b) await b.stop();
  }
});

// ───── release on idle close ─────

test("release on idle close: once the reaper has closed its Brave the holder gives the base back; the next session to browse gets it, and the old holder lands on a clone", T, async () => {
  const h = fixtureHome();
  const a = await realRelay(h, { idleMinutes: "0.01", files: { "reaper-tick-ms": "50" } });
  let b = null;
  try {
    assert.strictEqual((await browse(a)).res.isError, undefined);
    assert.strictEqual(recordPid(h.base), a.child.pid);
    assert.ok(fs.existsSync(path.join(h.base, SIDECAR_NAME)), "precondition: A's sidecar is in the base");
    await waitFor(() => /lazy base: gave back the base profile/.test(a.stderr()), 8000, "A releases the base");
    assert.match(a.stderr(), /HARNESS brave-closed brave-1 hard/, "Brave was closed before the release");
    assert.ok(a.stderr().indexOf("brave-closed brave-1 hard") < a.stderr().indexOf("gave back the base profile"), "close first, release last");
    assert.strictEqual(record(h.base).kind, "absent", "A's record is gone");
    assert.ok(flockFree(h.base), "and its flock");
    assert.strictEqual(fs.existsSync(path.join(h.base, SIDECAR_NAME)), false, "and its sidecar");
    const ev = claimEvents(path.join(h.cache, "profile-claims.log")).filter((e) => e.pid === a.child.pid).map((e) => e.event);
    assert.deepStrictEqual(ev, ["lazy-claim", "base-released"]);
    assert.strictEqual((await status(a)).mode, "none");

    b = await realRelay(h);
    const rb = await browse(b);
    assert.ok(rb.notices.some((t) => /BASE profile/.test(t)), rb.notices.join("\n"));
    assert.strictEqual(recordPid(h.base), b.child.pid);

    const ra = await browse(a); // A's next browser call: B holds the base now
    assert.strictEqual(ra.res.isError, undefined, ra.text);
    assert.ok(ra.notices.some((t) => /CLONE of "lazyproj"/.test(t)), ra.notices.join("\n"));
    assert.ok(ra.notices.some((t) => /gave the base back .*reconnect this relay \(\/mcp\)/.test(t)), `says how to get the base again: ${ra.notices.join("\n")}`);
    assert.ok(ra.notices.some((t) => /Reconnecting ends this clone: sign-ins made only in it are lost/.test(t)), `warns what a reconnect costs: ${ra.notices.join("\n")}`);
    assert.strictEqual((await status(a)).mode, "clone");
    assert.strictEqual(recordPid(h.base), b.child.pid);
  } finally {
    await a.stop();
    if (b) await b.stop();
  }
});

test("a released holder that browses again while the base is free takes it back (no clone)", T, async () => {
  const h = fixtureHome();
  const a = await realRelay(h, { idleMinutes: "0.01", files: { "reaper-tick-ms": "50" } });
  try {
    await browse(a);
    await waitFor(() => /gave back the base profile/.test(a.stderr()), 8000, "release");
    const r = await browse(a);
    assert.strictEqual(r.res.isError, undefined, r.text);
    assert.deepStrictEqual(r.notices.filter((t) => /Browser profile:/.test(t)), [], "same mode as announced before: nothing new to announce");
    assert.strictEqual(recordPid(h.base), a.child.pid);
    assert.strictEqual(clonesOf(h).length, 0);
    assert.strictEqual(a.count(/HARNESS claim\b/g), 2, "claimed twice: first use, and after the release");
  } finally {
    await a.stop();
  }
});

test("the base is kept while a Brave still runs on it, or while the process list cannot be read; released once it is clear", T, async () => {
  const h = fixtureHome();
  const a = await realRelay(h, { idleMinutes: "0.01", files: { "reaper-tick-ms": "50", "brave-on-dir": "yes" } });
  try {
    await browse(a);
    await waitFor(() => /HARNESS brave-closed brave-1 hard/.test(a.stderr()), 8000, "the idle reap");
    await waitFor(() => /keeping the base profile for now \(a Brave still runs on it\)/.test(a.stderr()), 4000, "kept");
    await new Promise((res) => setTimeout(res, 1500)); // more ticks: still kept
    assert.strictEqual(recordPid(h.base), a.child.pid);
    assert.doesNotMatch(a.stderr(), /gave back the base profile/);
    assert.strictEqual((a.stderr().match(/keeping the base profile/g) || []).length, 1, "logged once per idle period");

    fs.writeFileSync(path.join(a.dir, "brave-on-dir"), "fail");
    await waitFor(() => /keeping the base profile for now \(the process list could not be read\)/.test(a.stderr()), 4000, "kept: unreadable");
    assert.strictEqual(recordPid(h.base), a.child.pid);

    fs.rmSync(path.join(a.dir, "brave-on-dir"));
    await waitFor(() => /gave back the base profile .*\(idle, no Brave\)/.test(a.stderr()), 6000, "released by the no-Brave path");
    assert.strictEqual(record(h.base).kind, "absent");
    const ev = claimEvents(path.join(h.cache, "profile-claims.log")).map((e) => [e.event, e.reason]);
    assert.deepStrictEqual(ev, [["lazy-claim", undefined], ["base-kept", "brave-on-dir"], ["base-kept", "ps-failed"], ["base-released", "idle, no Brave"]]);
  } finally {
    await a.stop();
  }
});

test("no release while the idle close is still closing Brave: not by the reaper's next ticks, nor after a call that lands mid-close starts a new Brave", T, async () => {
  const h = fixtureHome();
  // 3 s idle window, 50 ms ticks, the first hard close takes 1.5 s.
  const a = await realRelay(h, { idleMinutes: "0.05", files: { "reaper-tick-ms": "50", "close-hard-delay-ms": "1500" } });
  try {
    await browse(a);
    await waitFor(() => /HARNESS close-hard-started brave-1/.test(a.stderr()), 10000, "the idle close starts");
    fs.rmSync(path.join(a.dir, "close-hard-delay-ms")); // only this close is slow
    await new Promise((res) => setTimeout(res, 400)); // ~8 reaper ticks with no Brave handle
    assert.doesNotMatch(a.stderr(), /gave back the base profile/, "brave-1 may still be on the dir: kept while its close runs");
    const r = await browse(a); // the handle is already forgotten, so this launches brave-2
    assert.strictEqual(r.res.isError, undefined, r.text);
    await waitFor(() => /HARNESS brave-closed brave-1 hard/.test(a.stderr()), 4000, "the slow close ends");
    await new Promise((res) => setTimeout(res, 300));
    assert.doesNotMatch(a.stderr(), /gave back the base profile/, "brave-2 runs on the base: it must not be given away");
    assert.strictEqual(recordPid(h.base), a.child.pid);
    assert.strictEqual(a.count(/HARNESS claim\b/g), 1, "the claim was never dropped");
  } finally {
    await a.stop();
  }
});

test("a fresh keep-alive holds the base too, even with no Brave", T, async () => {
  const h = fixtureHome();
  const a = await realRelay(h, { idleMinutes: "0.02", files: { "reaper-tick-ms": "50", "brave-on-dir": "yes" } });
  let toucher = null;
  try {
    await browse(a);
    await waitFor(() => /keeping the base profile for now/.test(a.stderr()), 8000, "reaped, base kept");
    const ka = path.join(h.base, ".mcp-relay-keepalive");
    fs.writeFileSync(ka, "");
    toucher = setInterval(() => { const t = Date.now() / 1000; try { fs.utimesSync(ka, t, t); } catch {} }, 100);
    fs.rmSync(path.join(a.dir, "brave-on-dir")); // only the keep-alive holds now
    await new Promise((res) => setTimeout(res, 3000)); // > 2 idle windows
    assert.strictEqual(recordPid(h.base), a.child.pid, "held by the keep-alive");
    clearInterval(toucher); toucher = null;
    await waitFor(() => /gave back the base profile/.test(a.stderr()), 8000, "released once the keep-alive is stale");
  } finally {
    if (toucher) clearInterval(toucher);
    await a.stop();
  }
});

test("a clone is never given back on an idle close (its sign-ins would go with it)", T, async () => {
  const h = fixtureHome();
  const holder = await realRelay(h); // reaper off: keeps the base
  const a = await realRelay(h, { idleMinutes: "0.01", files: { "reaper-tick-ms": "50" } });
  try {
    await browse(holder);
    await browse(a);
    const sa = await status(a);
    assert.strictEqual(sa.mode, "clone");
    await waitFor(() => /HARNESS brave-closed brave-1 hard/.test(a.stderr()), 8000, "A's idle reap");
    await new Promise((res) => setTimeout(res, 1000));
    assert.doesNotMatch(a.stderr(), /gave back|keeping the base/);
    assert.strictEqual(recordPid(sa.dir), a.child.pid, "A still holds its clone");
    assert.ok(fs.existsSync(sa.dir));
    const again = await browse(a);
    assert.deepStrictEqual(again.notices.filter((t) => /Browser profile:/.test(t)), [], "still the same clone");
    assert.strictEqual((await status(a)).dir, sa.dir);
  } finally {
    await a.stop();
    await holder.stop();
  }
});

test("BROWSER_RELAY_LAZY_BASE=0: the base is claimed at start and kept through idle reaps, as before", T, async () => {
  const h = fixtureHome();
  const a = await realRelay(h, { idleMinutes: "0.01", files: { "reaper-tick-ms": "50" }, extraEnv: { BROWSER_RELAY_LAZY_BASE: "0" } });
  try {
    await a.request("tools/list", {});
    assert.strictEqual(recordPid(h.base), a.child.pid, "claimed before any tool call");
    assert.strictEqual((await status(a)).mode, "base");
    await browse(a);
    await waitFor(() => /HARNESS brave-closed brave-1 hard/.test(a.stderr()), 8000, "the idle reap");
    await new Promise((res) => setTimeout(res, 1000));
    assert.doesNotMatch(a.stderr(), /gave back/);
    assert.strictEqual(recordPid(h.base), a.child.pid, "still held");
  } finally {
    await a.stop();
  }
});

test("shutdown after a lazy claim releases the base as before: record, flock and sidecar gone; a clone dir removed", T, async () => {
  const h = fixtureHome();
  const a = await realRelay(h);
  const b = await realRelay(h);
  try {
    await browse(a);
    await browse(b);
    const sb = await status(b);
    assert.strictEqual(sb.mode, "clone");
    for (const r of [b, a]) {
      const exited = new Promise((res) => r.child.once("exit", res));
      r.child.stdin.end(); // the MCP client goes away
      await exited;
    }
    assert.strictEqual(record(h.base).kind, "absent");
    assert.ok(flockFree(h.base));
    assert.strictEqual(fs.existsSync(path.join(h.base, SIDECAR_NAME)), false);
    assert.strictEqual(fs.existsSync(sb.dir), false, "the clone dir is removed at exit");
  } finally {
    await a.stop();
    await b.stop();
  }
});

test("shutdown of a relay that never claimed releases nothing and leaves no files in the base", T, async () => {
  const h = fixtureHome();
  const a = await realRelay(h);
  await status(a);
  const exited = new Promise((res) => a.child.once("exit", res));
  a.child.stdin.end();
  await exited;
  await a.stop();
  assert.deepStrictEqual(fs.readdirSync(h.base), [], "nothing was written to the base profile");
});

// ───── stub pool: the plain-flags relay stays eager; the control socket ─────

test("the plain-flags relay still claims at start; the default relay only at its first browser call", T_CTL, async () => {
  const pf = await startRelay({ idleMinutes: "0", files: { plainflags: "1" }, extraEnv: { BROWSER_RELAY_PROFILE_MODE: "plainflags" } });
  try {
    await pf.request("tools/list", {});
    assert.match(pf.stderr(), /HARNESS claim\b/, "plain-flags: claimed at start");
  } finally {
    await pf.stop();
  }
  const d = await startRelay({ idleMinutes: "0" });
  try {
    await d.request("tools/list", {});
    await tool(d, "relay_status");
    assert.doesNotMatch(d.stderr(), /HARNESS claim\b/, "default: nothing claimed by tools/list or relay_status");
    await browse(d);
    assert.strictEqual(d.count(/HARNESS claim\b/g), 1);
  } finally {
    await d.stop();
  }
});

/** Run the relay-ensure client; resolves { code, stdout, stderr }. */
function client(args) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLIENT, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (x) => { stdout += x; });
    c.stderr.on("data", (x) => { stderr += x; });
    c.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

test("control socket: a relay with no profile names its base in ctl/<pid>.home; relay-ensure finds it and the ensure claims + launches; the file goes at the claim", T_CTL, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  const cache = path.join(r.dir, "cache");
  const homeFile = ctl.ctlHomePath(cache, r.child.pid);
  try {
    await r.request("tools/list", {});
    await waitFor(() => fs.existsSync(homeFile), 3000, ".home file");
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(homeFile, "utf8")), { v: 1, pid: r.child.pid, home: fs.realpathSync(r.profileDir) });
    assert.strictEqual(fs.lstatSync(homeFile).mode & 0o777, 0o600);
    assert.strictEqual(fs.existsSync(path.join(r.profileDir, SIDECAR_NAME)), false, "no sidecar: nothing claimed");

    const out = await client(["--profile", r.profileDir, "--cache-root", cache]);
    assert.strictEqual(out.code, 0, out.stderr);
    assert.strictEqual(out.stdout, "10032\n");
    assert.strictEqual(r.count(/HARNESS claim\b/g), 1, "the ensure claimed");
    assert.strictEqual(fs.existsSync(homeFile), false, "the .home file goes at the claim");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(r.profileDir, SIDECAR_NAME), "utf8")).mode, "base", "the sidecar is in the claimed dir");
  } finally {
    await r.stop();
  }
});

test("control socket: after an idle release the .home file is back and relay-ensure relaunches through it", T_CTL, async () => {
  const r = await startRelay({ idleMinutes: "0.01", files: { "reaper-tick-ms": "50" } });
  const cache = path.join(r.dir, "cache");
  const homeFile = ctl.ctlHomePath(cache, r.child.pid);
  try {
    await browse(r);
    assert.strictEqual(fs.existsSync(homeFile), false, "claimed: no .home file");
    await waitFor(() => /gave back the base profile/.test(r.stderr()), 8000, "release");
    assert.ok(fs.existsSync(homeFile), "the .home file is back");
    assert.strictEqual(fs.existsSync(path.join(r.profileDir, SIDECAR_NAME)), false, "the sidecar left the base");
    const out = await client(["--profile", r.profileDir, "--cache-root", cache, "--hold-minutes", "1"]);
    assert.strictEqual(out.code, 0, out.stderr);
    assert.strictEqual(r.count(/HARNESS claim\b/g), 2);
    assert.strictEqual(r.count(/Brave ready/g), 2, "a new Brave");
  } finally {
    await r.stop();
  }
});

test("control socket: a relay with no profile refuses an ensure for any dir but its base; one that holds a clone refuses its base", T_CTL, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  const cache = path.join(r.dir, "cache");
  const ask = (dir) => new Promise((resolve, reject) => {
    const s = require("node:net").connect(ctl.ctlSocketPath(cache, r.child.pid));
    let buf = "";
    s.on("connect", () => s.write(JSON.stringify({ op: "ensure", dir }) + "\n"));
    s.on("data", (c) => { buf += c; });
    s.on("end", () => resolve(JSON.parse(buf)));
    s.on("error", reject);
  });
  try {
    await r.request("tools/list", {});
    await waitFor(() => fs.existsSync(ctl.ctlHomePath(cache, r.child.pid)), 3000, ".home file");
    assert.deepStrictEqual(await ask(path.join(fs.realpathSync(r.dir), "other")), { ok: false, error: "this relay does not own that profile dir" });
    assert.strictEqual(r.count(/HARNESS claim\b/g), 0, "nothing claimed");
  } finally {
    await r.stop();
  }
  const c = await startRelay({ idleMinutes: "0", files: { "clone-mode": "1" } });
  const ccache = path.join(c.dir, "cache");
  try {
    await browse(c); // claims the (stub) clone
    const reply = await new Promise((resolve, reject) => {
      const s = require("node:net").connect(ctl.ctlSocketPath(ccache, c.child.pid));
      let buf = "";
      s.on("connect", () => s.write(JSON.stringify({ op: "ensure", dir: fs.realpathSync(c.profileDir) }) + "\n"));
      s.on("data", (x) => { buf += x; });
      s.on("end", () => resolve(JSON.parse(buf)));
      s.on("error", reject);
    });
    assert.deepStrictEqual(reply, { ok: false, error: "this relay does not own that profile dir" }, "a clone holder is not its base's owner");
  } finally {
    await c.stop();
  }
});

test("relay-ensure: two profile-less sessions of one base → exit 4 naming both pids; one → that one; a dead or foreign .home is skipped; none → exit 3", T_CTL, async () => {
  const { relayFor, idleRelaysFor } = require("../scripts/relay-ensure.js");
  const root = fs.realpathSync(mkTmp("re-"));
  const cache = root;
  const base = path.join(cache, "profiles", "acme");
  fs.mkdirSync(base, { recursive: true });
  let h = null;
  let other = null;
  try {
    h = await ctl.startCtlSocket({ cacheRoot: cache, plain: false, onEnsure: async () => 1 });
    h.setHome(base);
    assert.deepStrictEqual(relayFor(base, cache), { pid: process.pid, socket: ctl.ctlSocketPath(cache, process.pid), dir: base });

    // A second live relay with its own socket and .home naming the same base.
    other = spawn(process.execPath, ["-e", `
      const ctl = require(${JSON.stringify(path.join(__dirname, "..", "src", "ctl-socket.js"))});
      ctl.startCtlSocket({ cacheRoot: ${JSON.stringify(cache)}, plain: false, onEnsure: async () => 2 })
        .then((h) => { h.setHome(${JSON.stringify(base)}); process.stdout.write("ready\\n"); });
      setInterval(() => {}, 1e6);`], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((res) => other.stdout.once("data", res));
    assert.strictEqual(idleRelaysFor(base, cache).length, 2);
    const out = await client(["--profile", base, "--cache-root", cache]);
    assert.strictEqual(out.code, 4, out.stderr);
    assert.ok(out.stderr.includes(String(process.pid)) && out.stderr.includes(String(other.pid)), out.stderr);
    assert.match(out.stderr, /make a browser call in the session you mean first/);
    const proj = await client(["--project", "acme", "--cache-root", cache]);
    assert.strictEqual(proj.code, 4, proj.stderr);
    assert.strictEqual(proj.stderr.split(base).length - 1, 1, `the base dir is listed once: ${proj.stderr}`);
    assert.ok(proj.stderr.includes(String(process.pid)) && proj.stderr.includes(String(other.pid)), proj.stderr);
    assert.match(proj.stderr, /make a browser call in the session you mean first/);

    // A relay owning the dir wins over any .home: the claim record's live pid
    // (this process), not the profile-less relay (the child) whose .home names it.
    h.setHome(null);
    fs.writeFileSync(path.join(base, ".mcp-wrapper-lock"), JSON.stringify({ v: 2, pid: process.pid }));
    assert.strictEqual(relayFor(base, cache).pid, process.pid, "the owner, not the idle relay");
    fs.rmSync(path.join(base, ".mcp-wrapper-lock"));
    assert.strictEqual(relayFor(base, cache).pid, other.pid, "no owner: the one idle relay");
    h.setHome(base);

    // A .home naming another base, and one whose pid is gone: both skipped.
    const exitedP = new Promise((res) => other.once("exit", res));
    other.kill("SIGKILL"); // the child this test started
    await exitedP;
    assert.strictEqual(idleRelaysFor(base, cache).length, 1, "a dead relay's .home is skipped");
    h.setHome(path.join(cache, "profiles", "else"));
    assert.strictEqual(idleRelaysFor(base, cache).length, 0, "a .home naming another base is skipped");
    const none = await client(["--profile", base, "--cache-root", cache]);
    assert.strictEqual(none.code, 3, none.stderr);
    // close() removes this relay's .home.
    h.close();
    h = null;
    assert.strictEqual(fs.existsSync(ctl.ctlHomePath(cache, process.pid)), false);
  } finally {
    if (other && isAlive(other.pid)) other.kill("SIGKILL");
    if (h) h.close();
  }
});

test("control socket: the ensure reply names the profile it ended up on; relay-ensure says so when a profile-less relay claimed a clone instead of the base", T_CTL, async () => {
  // The stub claim is a clone (another session took the base between the client's lookup and the claim).
  const r = await startRelay({ idleMinutes: "0", files: { "clone-mode": "1" } });
  const cache = path.join(r.dir, "cache");
  try {
    await r.request("tools/list", {});
    await waitFor(() => fs.existsSync(ctl.ctlHomePath(cache, r.child.pid)), 3000, ".home file");
    const out = await client(["--profile", r.profileDir, "--cache-root", cache]);
    assert.strictEqual(out.code, 0, out.stderr);
    assert.strictEqual(out.stdout, "10032\n", "stdout stays the port alone");
    const clone = path.join(fs.realpathSync(r.dir), "clone");
    assert.ok(out.stderr.includes(`the session claimed ${clone} (clone), not ${fs.realpathSync(r.profileDir)}`), out.stderr);
    // The raw reply carries dir + mode.
    const reply = await new Promise((resolve, reject) => {
      const s = require("node:net").connect(ctl.ctlSocketPath(cache, r.child.pid));
      let buf = "";
      s.on("connect", () => s.write(JSON.stringify({ op: "ensure", dir: clone }) + "\n"));
      s.on("data", (c) => { buf += c; });
      s.on("end", () => resolve(JSON.parse(buf)));
      s.on("error", reject);
    });
    assert.deepStrictEqual(reply, { ok: true, cdpPort: 10032, dir: clone, mode: "clone" });
  } finally {
    await r.stop();
  }
});

test("local-config.json: an unquoted false / 0 for BROWSER_RELAY_LAZY_BASE turns the lazy base off (it is not dropped); true / 1 / unset keep it on; other keys still ignore non-strings", () => {
  const { loadLocalConfig, applyLocalConfigToEnv } = require("../src/local-config.js");
  const { lazyBaseEnabled } = require("../src/index.js");
  const dir = mkTmp("lb-cfg-");
  const file = path.join(dir, "local-config.json");
  const lazy = (value) => {
    fs.writeFileSync(file, JSON.stringify({ BROWSER_RELAY_LAZY_BASE: value, BROWSER_RELAY_IDLE_MINUTES: 5 }));
    const env = applyLocalConfigToEnv({}, { path: file, refresh: true });
    return { on: lazyBaseEnabled({ plain: false, env }), env };
  };
  assert.strictEqual(lazy(false).on, false, "boolean false");
  assert.strictEqual(lazy(0).on, false, "number 0");
  assert.strictEqual(lazy("0").on, false, "string \"0\"");
  assert.strictEqual(lazy("off").on, false, "string \"off\"");
  assert.strictEqual(lazy(true).on, true, "boolean true");
  assert.strictEqual(lazy(1).on, true, "number 1");
  assert.strictEqual(lazy(2).env.BROWSER_RELAY_LAZY_BASE, undefined, "another number is still ignored");
  assert.strictEqual(lazy(false).env.BROWSER_RELAY_IDLE_MINUTES, undefined, "other keys keep ignoring non-strings");
  assert.strictEqual(lazyBaseEnabled({ plain: false, env: {} }), true, "unset: on");
  assert.strictEqual(lazyBaseEnabled({ plain: true, env: {} }), false, "never for plain-flags");
  assert.deepStrictEqual(loadLocalConfig({ path: file, refresh: true }), { BROWSER_RELAY_LAZY_BASE: "0" });
  loadLocalConfig({ refresh: true }); // leave the cache on the repo's own path
});

test("ctl: sweepDeadHomes removes only regular .home files of gone pids", T_CTL, async () => {
  const dir = fs.realpathSync(mkTmp("ctl-home-"));
  const dead = await new Promise((res) => { const c = spawn(process.execPath, ["-e", ""]); c.on("exit", () => res(c.pid)); });
  fs.writeFileSync(path.join(dir, `${dead}.home`), "{}");
  fs.writeFileSync(path.join(dir, `${process.pid}.home`), "{}");
  fs.writeFileSync(path.join(dir, `${dead}.sock`), "");
  fs.symlinkSync(path.join(dir, `${process.pid}.home`), path.join(dir, `${dead + 1}.home`));
  const removed = ctl.sweepDeadHomes(dir, 1);
  assert.deepStrictEqual(removed, [`${dead}.home`]);
  assert.ok(fs.existsSync(path.join(dir, `${process.pid}.home`)), "a live pid's file is kept");
  assert.ok(fs.existsSync(path.join(dir, `${dead}.sock`)), "not a .home file");
  assert.ok(fs.lstatSync(path.join(dir, `${dead + 1}.home`)).isSymbolicLink(), "a symlink is never removed");
});

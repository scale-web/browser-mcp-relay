// relay-ensure.test.js — plan C (2026-12-18): a local script has the relay
// that owns a profile (re)start that profile's Brave and gets its CDP port,
// through the relay's control socket (src/ctl-socket.js) and
// scripts/relay-ensure.js. Runs the real index.js main() under
// test/fixtures/relay-harness.js (fake Brave) and the real client as a child
// process, and asserts on the harness's launch / close records, the status
// sidecar, the socket's modes and reap-events.log.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { startRelay, waitFor } = require("./helpers/reaper-relay.js");
const ctl = require("../src/ctl-socket.js");

const T = { timeout: 30000, skip: process.platform === "win32" ? "Unix sockets only" : false };
const CLIENT = path.join(__dirname, "..", "scripts", "relay-ensure.js");
const NOTICE = "[browser-mcp-relay]";

const launches = (dir) => { try { return fs.readFileSync(path.join(dir, "brave-launches"), "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
const sidecarOf = (profileDir) => JSON.parse(fs.readFileSync(path.join(profileDir, ".mcp-relay-status.json"), "utf8"));
const reapEvents = (r) => { try { return fs.readFileSync(path.join(r.dir, "cache", "reap-events.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ensures = (r) => reapEvents(r).filter((e) => e.event === "ctl-ensure").map(({ ok, launched, holdMinutes, reason }) => ({ ok, launched, holdMinutes, ...(reason ? { reason } : {}) }));
async function tool(r, name, args = {}) {
  const res = await r.request("tools/call", { name, arguments: args });
  return { res, notices: res.content.filter((c) => c.text.startsWith(NOTICE)).map((c) => c.text) };
}
const go = (r) => tool(r, "navigation_go-to", { url: "about:blank" });
// relay_status: a tool call that launches no Brave. The relay writes its status
// sidecar (which names the socket) only from its first real write on — a tool
// call, a Brave launch; before that the client finds it from the claim record.
const status = (r) => tool(r, "relay_status");
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const sidecarFile = (profileDir) => path.join(profileDir, ".mcp-relay-status.json");
// The relay claims its profile at start, as before the lazy base (src/index.js).
const EAGER_ENV = { BROWSER_RELAY_LAZY_BASE: "0" };

/** Run the client; resolves { code, stdout, stderr }. */
function client(args) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLIENT, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => { stdout += d; });
    c.stderr.on("data", (d) => { stderr += d; });
    c.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}
const ensureVia = (r, ...extra) => client(["--profile", r.profileDir, "--cache-root", path.join(r.dir, "cache"), ...extra]);

/** Stop the relay the way its MCP client going away does; resolves once it has exited. */
async function endRelay(r) {
  const exited = new Promise((res) => r.child.once("exit", res));
  r.child.stdin.end();
  await exited;
}

test("before any tool call the relay writes NO status sidecar (initialize + tools/list, sidecar ticks included); the client finds the relay from its claim record and the ensure launches the Brave; after a tool call, the sidecar names the socket", T, async () => {
  // idleMinutes 1 + reaper-tick-ms 50: every 60 s interval in the relay — the
  // sidecar's own write tick included — fires every 50 ms, so ~30 ticks run.
  const r = await startRelay({ idleMinutes: "1", files: { "reaper-tick-ms": "50" } });
  try {
    await r.request("tools/list", {});
    await sleep(1500);
    assert.strictEqual(fs.existsSync(sidecarFile(r.profileDir)), false, "no status file before a tool call (~/.claude/commands/next.md reads one as 'this session used the relay')");
    assert.ok(fs.existsSync(path.join(r.dir, "cache", "ctl")), "precondition: the socket is open all the same");
    // The harness stubs the pool claim, so write the record a real claim
    // (profile-lock.js claimDir) writes at start: the relay's own pid.
    fs.writeFileSync(path.join(r.profileDir, ".mcp-wrapper-lock"), JSON.stringify({ v: 2, pid: r.child.pid }));
    const out = await ensureVia(r);
    assert.strictEqual(out.code, 0, out.stderr);
    assert.strictEqual(out.stdout, "10032\n");
    assert.deepStrictEqual(launches(r.dir), ["brave-1 port=10032 attached=false"]);
    await status(r);
    const side = sidecarOf(r.profileDir);
    assert.ok(side.ctlSocket && side.ctlSocket.endsWith(`${side.pid}.sock`), "the first real write carries the staged socket path");
    assert.strictEqual(launches(r.dir).length, 1, "relay_status launched nothing more");
  } finally {
    await r.stop();
  }
});

test("no Brave: ensure runs the relay's normal launch path and prints the port; the sidecar names a 0600 socket in a 0700 folder; the session is told; shutdown removes the socket", T, async () => {
  // Eager claim (BROWSER_RELAY_LAZY_BASE=0): this test reads the status sidecar a
  // relay_status writes before any launch, which a lazy-base relay (no profile
  // yet) does not; the lazy-base cases are in test/lazy-base.test.js.
  const r = await startRelay({ idleMinutes: "0", extraEnv: EAGER_ENV });
  try {
    await status(r);
    const side = sidecarOf(r.profileDir);
    const sock = path.join(r.dir, "cache", "ctl", `${side.pid}.sock`);
    assert.strictEqual(side.ctlSocket, sock);
    assert.strictEqual(side.ctlRefused, null);
    assert.strictEqual(fs.lstatSync(path.dirname(sock)).mode & 0o777, 0o700);
    assert.ok(fs.lstatSync(sock).isSocket());
    assert.strictEqual(fs.lstatSync(sock).mode & 0o777, 0o600);
    assert.strictEqual(launches(r.dir).length, 0, "precondition: no Brave");

    const out = await ensureVia(r);
    assert.strictEqual(out.code, 0, out.stderr);
    assert.strictEqual(out.stdout, "10032\n", "the port alone");
    assert.deepStrictEqual(launches(r.dir), ["brave-1 port=10032 attached=false"]);
    assert.strictEqual(r.count(/HARNESS guard-installed ws:\/\/127\.0\.0\.1:10032\//g), 1, "the Meta guard armed, as on any launch");
    const after = sidecarOf(r.profileDir);
    assert.strictEqual(after.braveAlive, true);
    assert.strictEqual(after.cdpPort, 10032);
    assert.deepStrictEqual(ensures(r), [{ ok: true, launched: true, holdMinutes: 5 }], "one reap-events line");

    const res = await go(r);
    assert.ok(res.notices.some((t) => /Brave was LAUNCHED outside a tool call by a local script/.test(t)), res.notices.join("\n"));
    assert.strictEqual(launches(r.dir).length, 1, "the tool call reused it");

    await endRelay(r);
    assert.strictEqual(fs.existsSync(sock), false, "the socket is removed at shutdown");
  } finally {
    await r.stop();
  }
});

test("a live Brave: ensure returns its port without a relaunch", T, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  try {
    await go(r);
    assert.strictEqual(launches(r.dir).length, 1);
    const out = await ensureVia(r, "--hold-minutes", "2");
    assert.strictEqual(out.code, 0, out.stderr);
    assert.strictEqual(out.stdout, "10032\n");
    assert.strictEqual(launches(r.dir).length, 1, "no relaunch");
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 0);
    assert.deepStrictEqual(ensures(r), [{ ok: true, launched: false, holdMinutes: 2 }]);
  } finally {
    await r.stop();
  }
});

test("the reaper is held for the ensure's window (not the idle clock), then reaps as usual", T, async () => {
  // 0.6 s idle window, 50 ms ticks; one hold "minute" = 1.5 s. The relay has
  // been idle since it started, so without the hold the first tick after the
  // ensure would reap.
  // Eager claim (BROWSER_RELAY_LAZY_BASE=0): this test reads the status sidecar a
  // relay_status writes before any launch, which a lazy-base relay (no profile
  // yet) does not; the lazy-base cases are in test/lazy-base.test.js.
  const r = await startRelay({ idleMinutes: "0.01", files: { "reaper-tick-ms": "50", "ctl-minute-ms": "1500" }, extraEnv: EAGER_ENV });
  try {
    await status(r);
    await sleep(700);
    const t0 = Date.now();
    const out = await ensureVia(r, "--hold-minutes", "1");
    assert.strictEqual(out.code, 0, out.stderr);
    assert.strictEqual(launches(r.dir).length, 1);
    await new Promise((res) => setTimeout(res, Math.max(0, 1000 - (Date.now() - t0))));
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 0, "held: not reaped 1 s into a 1.5 s hold");
    await waitFor(() => r.count(/HARNESS brave-closed brave-1 hard/g) === 1, 5000, "the reap after the hold");
    const reapedAfter = Date.now() - t0;
    assert.ok(reapedAfter >= 1400, `reaped ${reapedAfter} ms after the ensure began`);
    assert.ok(reapedAfter < 4500, `and soon after the hold ended (${reapedAfter} ms)`);
    assert.strictEqual(sidecarOf(r.profileDir).braveAlive, false);
  } finally {
    await r.stop();
  }
});

test("after an idle reap the closed Brave's DevToolsActivePort is deleted; one naming another Brave is kept", T, async () => {
  const r = await startRelay({ idleMinutes: "0.01", files: { "reaper-tick-ms": "50" } });
  const portFile = path.join(r.profileDir, "DevToolsActivePort");
  try {
    await go(r); // brave-1, uuid …0001
    fs.writeFileSync(portFile, "10032\n/devtools/browser/00000000-0000-0000-0000-000000000001");
    await waitFor(() => r.count(/HARNESS brave-closed brave-1 hard/g) === 1, 5000, "reap 1");
    await waitFor(() => !fs.existsSync(portFile), 2000, "the closed Brave's DevToolsActivePort removed");

    await go(r); // brave-2, uuid …0002
    const other = "10032\n/devtools/browser/00000000-0000-0000-0000-000000000099";
    fs.writeFileSync(portFile, other);
    await waitFor(() => r.count(/HARNESS brave-closed brave-2 hard/g) === 1, 5000, "reap 2");
    await new Promise((res) => setTimeout(res, 300));
    assert.strictEqual(fs.readFileSync(portFile, "utf8"), other, "a file naming another Brave stays");
  } finally {
    await r.stop();
  }
});

test("plain-flags relay: no control socket; the sidecar and the client say why; nothing is launched", T, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "relay-ensure-home-"));
  const r = await startRelay({
    idleMinutes: "0",
    files: { plainflags: "" },
    extraEnv: { BROWSER_RELAY_PROFILE_MODE: "plainflags", HOME: home },
  });
  try {
    const profileDir = path.join(r.dir, "cache", "profiles-plainflags", "harness");
    await status(r);
    const side = sidecarOf(profileDir);
    assert.strictEqual(side.ctlSocket, null);
    assert.strictEqual(side.ctlRefused, ctl.PLAINFLAGS_REFUSAL);
    assert.strictEqual(fs.existsSync(path.join(r.dir, "cache", "ctl", `${side.pid}.sock`)), false, "no socket opened");
    const out = await client(["--profile", profileDir, "--cache-root", path.join(r.dir, "cache")]);
    assert.strictEqual(out.code, 1);
    assert.match(out.stderr, /plain-flags relay refuses ensure/);
    assert.strictEqual(out.stdout, "");
    assert.strictEqual(launches(r.dir).length, 0);
  } finally {
    await r.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a concurrent tool call and ensure share one launch: one Brave", T, async () => {
  // Eager claim (BROWSER_RELAY_LAZY_BASE=0): this test reads the status sidecar a
  // relay_status writes before any launch, which a lazy-base relay (no profile
  // yet) does not; the lazy-base cases are in test/lazy-base.test.js.
  const r = await startRelay({ idleMinutes: "0", files: { "launch-delay-ms": "800" }, extraEnv: EAGER_ENV });
  try {
    await status(r);
    const [res, out] = await Promise.all([go(r), ensureVia(r)]);
    assert.strictEqual(res.res.isError, undefined);
    assert.strictEqual(out.code, 0, out.stderr);
    assert.strictEqual(out.stdout, "10032\n");
    assert.deepStrictEqual(launches(r.dir), ["brave-1 port=10032 attached=false"], "exactly one Brave");
  } finally {
    await r.stop();
  }
});

test("the relay refuses an ensure for a dir it does not own (a stale sidecar whose pid another relay now has)", T, async () => {
  // Eager claim (BROWSER_RELAY_LAZY_BASE=0): this test reads the status sidecar a
  // relay_status writes before any launch, which a lazy-base relay (no profile
  // yet) does not; the lazy-base cases are in test/lazy-base.test.js.
  const r = await startRelay({ idleMinutes: "0", extraEnv: EAGER_ENV });
  try {
    await status(r);
    const sock = sidecarOf(r.profileDir).ctlSocket;
    const reply = await new Promise((resolve, reject) => {
      const s = net.connect(sock);
      let buf = "";
      s.on("connect", () => s.write(JSON.stringify({ op: "ensure", dir: path.join(fs.realpathSync(r.dir), "some-other-profile") }) + "\n"));
      s.on("data", (c) => { buf += c; });
      s.on("end", () => resolve(JSON.parse(buf)));
      s.on("error", reject);
    });
    assert.deepStrictEqual(reply, { ok: false, error: "this relay does not own that profile dir" });
    assert.strictEqual(launches(r.dir).length, 0, "nothing launched");
    assert.deepStrictEqual(ensures(r), [{ ok: false, launched: false, holdMinutes: 5, reason: "wrong-dir" }]);
  } finally {
    await r.stop();
  }
});

test("client: no live relay owns the profile → exit 3, and it never launches anything", T, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "re-"));
  const profile = path.join(root, "profile");
  fs.mkdirSync(profile);
  const cache = path.join(root, "cache");
  const sidecar = path.join(profile, ".mcp-relay-status.json");
  const run = () => client(["--profile", profile, "--cache-root", cache]);
  try {
    let out = await run();
    assert.strictEqual(out.code, 3);
    assert.match(out.stderr, /no live relay session owns .*no status sidecar.*nothing was launched/);

    // A relay that died without cleaning up: its pid is gone.
    const dead = spawn(process.execPath, ["-e", ""]);
    await new Promise((res) => dead.once("exit", res));
    fs.writeFileSync(sidecar, JSON.stringify({ pid: dead.pid, ctlSocket: ctl.ctlSocketPath(cache, dead.pid) }));
    out = await run();
    assert.strictEqual(out.code, 3);
    assert.match(out.stderr, new RegExp(`relay pid ${dead.pid} is not running`));

    // A live pid, but its sidecar points the socket somewhere else.
    fs.writeFileSync(sidecar, JSON.stringify({ pid: process.pid, ctlSocket: path.join(root, "elsewhere.sock") }));
    out = await run();
    assert.strictEqual(out.code, 3);
    assert.match(out.stderr, /its control socket is not /);

    // The right path, but no socket there (and none listening).
    fs.writeFileSync(sidecar, JSON.stringify({ pid: process.pid, ctlSocket: ctl.ctlSocketPath(cache, process.pid) }));
    out = await run();
    assert.strictEqual(out.code, 3);
    assert.match(out.stderr, /no control socket folder/);

    // A symlinked sidecar is not trusted.
    const real = path.join(root, "real-sidecar.json");
    fs.renameSync(sidecar, real);
    fs.symlinkSync(real, sidecar);
    out = await run();
    assert.strictEqual(out.code, 3);
    assert.match(out.stderr, /not a regular file of yours/);

    assert.deepStrictEqual(fs.readdirSync(profile).sort(), [".mcp-relay-status.json"], "nothing created in the profile");
    assert.strictEqual(fs.existsSync(cache), false, "nothing created in the cache root");
    assert.strictEqual(out.stdout, "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("client: after the relay exits, the profile has no live relay → exit 3", T, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  try {
    const profile = r.profileDir;
    await endRelay(r);
    const out = await client(["--profile", profile, "--cache-root", path.join(r.dir, "cache")]);
    assert.strictEqual(out.code, 3, out.stderr);
    assert.strictEqual(launches(r.dir).length, 0);
  } finally {
    await r.stop();
  }
});

test("client --project: one live session → that profile; two → exit 4 naming both; usage errors → exit 2", T, async () => {
  const { findProjectRelays } = require("../scripts/relay-ensure.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "re-"));
  const cache = fs.realpathSync(root);
  const base = path.join(cache, "profiles", "acme");
  const clone = path.join(cache, "session-clones", "acme-p123-abc1");
  const unrelated = path.join(cache, "session-clones", "acme-pages-p124-abc2");
  const sockPath = ctl.ctlSocketPath(cache, process.pid);
  let h = null;
  try {
    for (const d of [base, clone, unrelated]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, ".mcp-relay-status.json"), JSON.stringify({ pid: process.pid, ctlSocket: sockPath }));
    }
    h = await ctl.startCtlSocket({ cacheRoot: cache, plain: false, onEnsure: async () => 1 });

    let out = await client(["--project", "acme", "--cache-root", cache]);
    assert.strictEqual(out.code, 4, out.stderr);
    assert.ok(out.stderr.includes(base) && out.stderr.includes(clone), out.stderr);
    assert.ok(!out.stderr.includes(unrelated), "acme-pages is another project");

    fs.rmSync(path.join(clone, ".mcp-relay-status.json"));
    assert.strictEqual(findProjectRelays("acme", cache).dir, base);
    assert.throws(() => findProjectRelays("nobody", cache), (e) => e.code === 3);

    for (const args of [[], ["--profile", base, "--project", "acme"], ["--project", "../x"], ["--profile", base, "--hold-minutes", "11"], ["--bogus"]]) {
      out = await client([...args, "--cache-root", cache]);
      assert.strictEqual(out.code, 2, `${args.join(" ")}: ${out.stderr}`);
    }
  } finally {
    if (h) h.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("client: no sidecar, or a dead relay's sidecar → the claim record's live pid names the socket; a dead record pid too → exit 3", T, async () => {
  const { relayFor } = require("../scripts/relay-ensure.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "re-"));
  const cache = fs.realpathSync(root);
  const prof = path.join(cache, "profiles", "acme");
  const side = path.join(prof, ".mcp-relay-status.json");
  const rec = path.join(prof, ".mcp-wrapper-lock");
  let h = null;
  try {
    // A pid that has exited: a child of ours, waited for.
    const dead = await new Promise((res) => { const c = spawn(process.execPath, ["-e", ""]); c.on("exit", () => res(c.pid)); });
    fs.mkdirSync(prof, { recursive: true });
    h = await ctl.startCtlSocket({ cacheRoot: cache, plain: false, onEnsure: async () => 1 });
    fs.writeFileSync(rec, JSON.stringify({ v: 2, pid: process.pid }));
    assert.deepStrictEqual(relayFor(prof, cache), { pid: process.pid, socket: ctl.ctlSocketPath(cache, process.pid), dir: prof }, "no sidecar");
    fs.writeFileSync(side, JSON.stringify({ pid: dead, ctlSocket: ctl.ctlSocketPath(cache, dead) }));
    assert.strictEqual(relayFor(prof, cache).pid, process.pid, "a killed relay's sidecar");
    // A killed relay's sidecar whose pid a non-relay process now has: the claim record wins.
    const reused = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    try {
      fs.writeFileSync(side, JSON.stringify({ pid: reused.pid, ctlSocket: ctl.ctlSocketPath(cache, reused.pid) }));
      assert.strictEqual(relayFor(prof, cache).pid, process.pid, "a stale sidecar naming a reused, live pid");
    } finally {
      reused.kill();
    }
    // A damaged claim record never breaks a working sidecar.
    fs.writeFileSync(side, JSON.stringify({ pid: process.pid, ctlSocket: ctl.ctlSocketPath(cache, process.pid) }));
    fs.writeFileSync(rec, "{ not json");
    assert.strictEqual(relayFor(prof, cache).pid, process.pid, "a damaged claim record beside a working sidecar");
    fs.writeFileSync(side, JSON.stringify({ pid: dead, ctlSocket: ctl.ctlSocketPath(cache, dead) }));
    fs.writeFileSync(rec, JSON.stringify({ v: 2, pid: dead }));
    assert.throws(() => relayFor(prof, cache), (e) => e.code === 3 && /relay pid \d+ is not running/.test(e.message));
    fs.rmSync(side);
    fs.rmSync(rec);
    assert.throws(() => relayFor(prof, cache), (e) => e.code === 3 && /no status sidecar or claim record/.test(e.message));
  } finally {
    if (h) h.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a caller looping on ensure cannot hold one Brave past its one hold: no ensure extends or renews another's hold until a tool call; the Brave is reaped once the first hold ends", T, async () => {
  // 0.6 s idle window, 50 ms ticks, a 1.5 s hold; an ensure every ~300 ms for 4 s.
  const r = await startRelay({ idleMinutes: "0.01", files: { "reaper-tick-ms": "50", "ctl-minute-ms": "1500" } });
  try {
    await status(r);
    await sleep(700);
    const t0 = Date.now();
    const reaped = waitFor(() => r.count(/HARNESS brave-closed brave-1 hard/g) === 1, 8000, "brave-1 reaped while the loop runs");
    while (Date.now() - t0 < 4000) {
      const out = await ensureVia(r, "--hold-minutes", "1");
      assert.strictEqual(out.code, 0, out.stderr);
      await sleep(300);
    }
    await reaped;
    // Timed from the relay's own log lines (not this process's clock, which
    // client start-up under load skews): the hold is honoured, and an ensure
    // that came within 1.5 s before the reap — so would have held past it,
    // had it renewed or extended the hold — did not.
    const lines = reapEvents(r);
    const t = (e) => Date.parse(e.ts);
    const reapTs = t(lines.find((e) => e.event === "reaped"));
    const before = lines.filter((e) => e.event === "ctl-ensure" && t(e) < reapTs);
    assert.ok(reapTs - t(before[0]) >= 1400, `reaped ${reapTs - t(before[0])} ms after the first ensure: not before its 1.5 s hold ended`);
    const last = before[before.length - 1];
    assert.ok(before.length >= 2 && last.holdGranted === false && reapTs - t(last) < 1500, `an ensure ${reapTs - t(last)} ms before the reap, of ${before.length}, did not hold it`);
    const ev = ensures(r);
    assert.ok(ev.length >= 6, `${ev.length} ensures`);
    assert.deepStrictEqual(ev[0], { ok: true, launched: true, holdMinutes: 1 });
    const granted = reapEvents(r).filter((e) => e.event === "ctl-ensure").map((e) => [e.launched, e.holdGranted]);
    assert.deepStrictEqual(granted[0], [true, true], "the first ensure holds");
    assert.deepStrictEqual(granted[1], [false, false], "the next, for the same Brave, does not");
    for (const [launched, held] of granted) assert.strictEqual(held, launched, "a hold only for a Brave the ensure launched (no tool call ran)");
    assert.ok(launches(r.dir).length >= 2, "the loop's next ensure after the reap started a new Brave (with a hold of its own)");
  } finally {
    await r.stop();
  }
});

test("a tool call re-arms the hold: ensure holds, a second ensure does not, a tool call, then an ensure holds again", T, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  try {
    await status(r);
    for (const step of ["ensure", "ensure", "tool", "ensure", "ensure"]) {
      if (step === "tool") { await status(r); continue; }
      const out = await ensureVia(r);
      assert.strictEqual(out.code, 0, out.stderr);
    }
    assert.deepStrictEqual(reapEvents(r).filter((e) => e.event === "ctl-ensure").map((e) => e.holdGranted), [true, false, true, false]);
    assert.strictEqual(launches(r.dir).length, 1);
    assert.match(r.stderr(), /no new hold: an earlier ensure already held this Brave and no tool call since/);
  } finally {
    await r.stop();
  }
});

test("the secret-on-page lock refuses an ensure, with no port: with no Brave (the launch still happens and the session is told) and with a live one (no relaunch)", T, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  try {
    await status(r);
    fs.writeFileSync(path.join(r.dir, "force-locked"), "");
    let out = await ensureVia(r);
    assert.strictEqual(out.code, 1, out.stderr);
    assert.strictEqual(out.stdout, "", "no port");
    assert.match(out.stderr, /secret-on-page lock is on \(harness: forced\)/);
    assert.strictEqual(launches(r.dir).length, 1, "the launch ran before the probe (a Brave must exist to probe)");
    const res = await status(r);
    assert.ok(res.notices.some((t) => /Brave was LAUNCHED outside a tool call by a local script/.test(t)), "the session is told of the Brave even though the ensure was refused");

    out = await ensureVia(r);
    assert.strictEqual(out.code, 1, out.stderr);
    assert.strictEqual(out.stdout, "");
    assert.strictEqual(launches(r.dir).length, 1, "a live Brave: no relaunch");
    assert.deepStrictEqual(ensures(r), [
      { ok: false, launched: true, holdMinutes: 5, reason: "locked" },
      { ok: false, launched: false, holdMinutes: 5, reason: "locked" },
    ]);
    fs.rmSync(path.join(r.dir, "force-locked"));
    out = await ensureVia(r);
    assert.strictEqual(out.code, 0, `lock off again: ${out.stderr}`);
  } finally {
    await r.stop();
  }
});

test("a slow lock probe on an idle relay: the ensure is an in-flight call, so nothing is reaped mid-ensure and it gets the port", T, async () => {
  // 0.6 s idle window, 50 ms ticks; the probe takes 1.5 s, run after the launch.
  const r = await startRelay({ idleMinutes: "0.01", files: { "reaper-tick-ms": "50", "ctl-minute-ms": "300", "lock-delay-ms": "1500" } });
  try {
    await status(r);
    await sleep(700);
    const out = await ensureVia(r, "--hold-minutes", "1");
    assert.strictEqual(out.code, 0, out.stderr);
    assert.strictEqual(out.stdout, "10032\n");
    assert.strictEqual(r.count(/HARNESS lock-probe-started/g), 1, "precondition: the probe was the slow one");
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 0, "not reaped during the ensure");
    assert.deepStrictEqual(ensures(r), [{ ok: true, launched: true, holdMinutes: 1 }]);
    await waitFor(() => r.count(/HARNESS brave-closed brave-1 hard/g) === 1, 5000, "reaped once the ensure and its hold are over");
  } finally {
    await r.stop();
  }
});

test("wiring: the hold is a deadline of its own (never the idle clock), checked before and after the tick's async checks; the plain-flags flag reaches startCtlSocket; shutdown closes the socket", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "index.js"), "utf8");
  const start = src.indexOf("async function ctlEnsure(");
  assert.ok(start > 0);
  const body = src.slice(start, src.indexOf("\n  }\n", start));
  assert.doesNotMatch(body, /lastActivityAt|bumpActivity/, "never the idle clock");
  assert.strictEqual((src.match(/if \(Date\.now\(\) < ensureHoldUntil\) return;/g) || []).length, 2, "checked before and after the tick's async hold checks");
  assert.match(src, /plain,\n\s+onEnsure: ctlEnsure,/, "the plain-flags flag reaches startCtlSocket");
  assert.match(src, /function releaseClaim\(\) \{\n\s+if \(ctl\) \{ try \{ ctl\.close\(\); \}/);
  assert.match(src, /await closeBraveHard\(b\);\n\s+removeClosedBravesPortFile\(b\);/);
});

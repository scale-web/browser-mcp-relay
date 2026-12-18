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

test("no Brave: ensure runs the relay's normal launch path and prints the port; the sidecar names a 0600 socket in a 0700 folder; the session is told; shutdown removes the socket", T, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  try {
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
  const r = await startRelay({ idleMinutes: "0.01", files: { "reaper-tick-ms": "50", "ctl-minute-ms": "1500" } });
  try {
    await new Promise((res) => setTimeout(res, 700));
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
  const r = await startRelay({ idleMinutes: "0", files: { "launch-delay-ms": "800" } });
  try {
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
  const r = await startRelay({ idleMinutes: "0" });
  try {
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

test("wiring: ensure counts as an in-flight call, probes the real lock, holds the reaper by a bounded deadline, and shutdown closes the socket", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "index.js"), "utf8");
  const start = src.indexOf("async function ctlEnsure(");
  assert.ok(start > 0);
  const body = src.slice(start, src.indexOf("\n  }\n", start));
  assert.match(body, /inFlightRequests\+\+;\n\s+try \{/, "counted before anything awaits");
  assert.match(body, /\} finally \{\n\s+inFlightRequests--;/);
  assert.match(body, /b = await ensureBrave\(call\)/, "the same ensureBrave a tool call runs");
  assert.match(body, /st = await policy\.lock\.probe\(\)/, "the same lock");
  assert.match(body, /if \(st\.locked\) \{ reason = "locked"; throw /);
  assert.match(body, /if \(want !== ownDirReal\)/);
  assert.match(body, /ensureHoldUntil = Math\.max\(ensureHoldUntil, Date\.now\(\) \+ ctlSocket\.holdMs\(holdMinutes\)\)/);
  assert.doesNotMatch(body, /lastActivityAt|bumpActivity/, "never the idle clock");
  assert.strictEqual((src.match(/if \(Date\.now\(\) < ensureHoldUntil\) return;/g) || []).length, 2, "checked before and after the tick's async hold checks");
  assert.match(src, /plain,\n\s+onEnsure: ctlEnsure,/, "the plain-flags flag reaches startCtlSocket");
  assert.match(src, /function releaseClaim\(\) \{\n\s+if \(ctl\) \{ try \{ ctl\.close\(\); \}/);
  assert.match(src, /await closeBraveHard\(b\);\n\s+removeClosedBravesPortFile\(b\);/);
});

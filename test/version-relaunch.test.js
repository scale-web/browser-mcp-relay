// version-relaunch.test.js — Brave updated in place under a running relay
// Brave (2026-12-17, plan B). Runs the real index.js main() under
// test/fixtures/relay-harness.js (fake Brave; the version check reads
// $HARNESS_DIR/brave-versions) and asserts on the harness's launch / close
// records and the tool results: relay_status flags the mismatch and never
// closes anything; the next browser call hard-closes the relay's OWN handle
// (closeBraveHard, as the idle reaper does) and launches again — but not while
// another call is running, a fresh keep-alive file or a script on the CDP port
// holds it (the idle reaper's own holds), and, for an ATTACHED Brave (whose
// close only sends CDP Browser.close), not before its pid has exited. The lock
// guard is covered in brave-version.test.js.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { startRelay, waitFor, isAlive, listener, cdpClientChild } = require("./helpers/reaper-relay.js");

const T = { timeout: 30000 };
const NOTICE = "[browser-mcp-relay]";

async function tool(r, name, args = {}) {
  const res = await r.request("tools/call", { name, arguments: args });
  const notices = res.content.filter((c) => c.text.startsWith(NOTICE)).map((c) => c.text);
  const rest = res.content.filter((c) => !c.text.startsWith(NOTICE));
  return { res, notices, text: rest[0] && rest[0].text };
}
const launches = (dir) => { try { return fs.readFileSync(path.join(dir, "brave-launches"), "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
const checks = (dir) => { try { return fs.readFileSync(path.join(dir, "version-checks"), "utf8").trim().split("\n").filter(Boolean).length; } catch { return 0; } };
const setVersions = (r, v) => fs.writeFileSync(path.join(r.dir, "brave-versions"), JSON.stringify(v));
const go = (r) => tool(r, "navigation_go-to", { url: "about:blank" });
const sidecarOf = (r) => JSON.parse(fs.readFileSync(path.join(r.profileDir, ".mcp-relay-status.json"), "utf8"));
const reapEvents = (r) => { try { return fs.readFileSync(path.join(r.dir, "cache", "reap-events.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
/** A process of ours standing in for an attached Brave's main pid (alive until we stop it). */
function standIn() { return spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" }); }
async function stopStandIn(c) {
  if (c.exitCode !== null || c.signalCode !== null) return;
  const exited = new Promise((res) => c.once("exit", res));
  c.kill("SIGKILL");
  await exited;
}

test("mismatch: relay_status flags it and closes nothing; the next browser call hard-closes the relay's own Brave and launches the new one", T, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  try {
    await go(r);
    assert.strictEqual(launches(r.dir).length, 1, "precondition: brave-1 up");
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });

    const st = JSON.parse((await tool(r, "relay_status")).text);
    assert.strictEqual(st.braveVersionMismatch, true);
    assert.deepStrictEqual(st.braveVersion, { installed: "2.0.0", running: "1.0.0", frameworkPresent: null });
    assert.strictEqual(st.braveAlive, true);
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 0, "relay_status never closes or launches");
    assert.strictEqual(launches(r.dir).length, 1);
    const side = sidecarOf(r);
    assert.strictEqual(side.braveVersionMismatch, true, "mirrored into the status sidecar for external scripts");
    assert.deepStrictEqual(side.braveVersion, { installed: "2.0.0", running: "1.0.0", frameworkPresent: null });

    const res = await go(r);
    assert.strictEqual(res.res.isError, undefined, res.text);
    assert.strictEqual(r.count(/HARNESS brave-closed brave-1 hard/g), 1, "the old handle closed through closeBraveHard");
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 1, "nothing else closed");
    assert.deepStrictEqual(launches(r.dir).map((l) => l.split(" ")[0]), ["brave-1", "brave-2"]);
    assert.ok(res.notices.some((t) => /Brave was updated while this browser was open \(running 1\.0\.0, installed 2\.0\.0\): the relay closed its old Brave/.test(t)), res.notices.join("\n"));
    assert.ok(res.notices.some((t) => /Brave LAUNCHED for this call/.test(t)), "the launch is announced as usual");
    assert.ok(res.notices.some((t) => /open tabs were closed; its profile \(logins\) is kept\./.test(t)), res.notices.join("\n"));
    assert.strictEqual(r.count(/HARNESS exit-wait/g), 0, "a LAUNCHED Brave is not waited for (Playwright already waited)");
    assert.deepStrictEqual(reapEvents(r).filter((e) => e.event.startsWith("version")).map((e) => [e.event, e.running, e.installed]), [["version-relaunch", "1.0.0", "2.0.0"]]);

    const st2 = JSON.parse((await tool(r, "relay_status")).text);
    assert.strictEqual(st2.braveVersionMismatch, false);
    assert.strictEqual(st2.braveVersion.running, "2.0.0");
    assert.strictEqual(sidecarOf(r).braveVersionMismatch, false, "the sidecar follows");
    assert.strictEqual(sidecarOf(r).braveVersion.running, "2.0.0");
    await go(r);
    assert.strictEqual(launches(r.dir).length, 2, "no further relaunch once versions match");
  } finally {
    await r.stop();
  }
});

test("mismatch while another call is running: no relaunch (the session is told); the next lone call relaunches", T, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  try {
    await go(r);
    setVersions(r, { installed: "1.0.0" }); // matching: checks are logged, nothing happens
    fs.writeFileSync(path.join(r.dir, "call-delay-ms"), "1500");
    const before = checks(r.dir);
    const a = go(r); // passes ensureBrave, then waits 1.5 s on upstream
    await waitFor(() => checks(r.dir) > before, 3000, "call A past its version check");
    await new Promise((res) => setTimeout(res, 100));
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });
    const b = await go(r);
    const ra = await a;
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 0, "no close while call A ran");
    assert.strictEqual(launches(r.dir).length, 1);
    const all = [...ra.notices, ...b.notices];
    assert.ok(all.some((t) => /Not relaunched now: another relay call is running/.test(t)), all.join("\n"));

    fs.rmSync(path.join(r.dir, "call-delay-ms"));
    await go(r);
    assert.strictEqual(r.count(/HARNESS brave-closed brave-1 hard/g), 1, "relaunched once alone");
    assert.strictEqual(launches(r.dir).length, 2);
  } finally {
    await r.stop();
  }
});

test("wiring: the relaunch closes the relay's OWN handle (forgetBrave + closeBraveHard), probes the real lock, counts the real in-flight calls, and never signals a pid", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "index.js"), "utf8");
  const start = src.indexOf("async function relaunchIfBraveOutdated()");
  assert.ok(start > 0);
  const body = src.slice(start, src.indexOf("\n  }\n", start));
  assert.match(body, /inFlight: \(\) => inFlightRequests,/);
  assert.match(body, /probeLock: \(\) => policy\.lock\.probe\(\),/);
  assert.match(body, /probeHold: \(\) => externalUseHold\(\),/);
  assert.match(body, /forgetBrave\(b\);(\s+\/\/[^\n]*)+\s+const c = await withTimeout\(closeBraveHard\(b\), BRAVE_CLOSE_CAP_MS, /, "the hard close is capped, as the idle reaper's is");
  assert.match(src, /withTimeout\(idleReapBrave\(\), BRAVE_CLOSE_CAP_MS, /, "the same cap as the idle reaper");
  assert.doesNotMatch(body, /process\.kill|\.kill\(/);
  const hold = src.slice(src.indexOf("async function externalUseHold()"), src.indexOf("\n  }\n", src.indexOf("async function externalUseHold()")));
  assert.match(hold, /freshKeepaliveAgeMs\(dir, idleWindowMs\(\)\)/, "the reaper's own keep-alive check");
  assert.match(hold, /listExternalCdpClients\(\{ port, excludePids: cdpClientExcludePids\(\), timeoutMs: 3000 \}\)/, "the reaper's own CDP-client check, same exclusions");
  assert.match(src, /const r = await listExternalCdpClients\(\{ port, excludePids: cdpClientExcludePids\(\), timeoutMs: 3000 \}\);/, "the reaper uses the same exclusion list");
  assert.match(src, /if \(versionRelaunchPromise && \(await versionRelaunchPromise\) === false\) throw new Error\(versionClosePendingText\);\n(\s+\/\/[^\n]*\n)+\s+if \(bridge\) await relaunchIfBraveOutdated\(\);/,
    "ensureBrave waits for a relaunch in progress (and refuses if its old Brave has not exited) before its version check");
  assert.match(src, /if \(bridge\) await relaunchIfBraveOutdated\(\);\n(\s+\/\/[^\n]*\n)*\s+if \(relayShuttingDown\) throw new Error\(/,
    "a shutdown that began during the relaunch launches nothing after it");
});

test("unreadable versions (no brave-versions file: the real check on /fake/brave) → no flag, no relaunch", T, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  try {
    await go(r);
    await go(r);
    const st = JSON.parse((await tool(r, "relay_status")).text);
    assert.strictEqual(st.braveVersionMismatch, false);
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 0);
    assert.strictEqual(launches(r.dir).length, 1);
  } finally {
    await r.stop();
  }
});

test("attached Brave that has not exited after Browser.close: nothing is launched this call (an error says so, a version-relaunch-pending line is logged); the next call re-evaluates", T, async () => {
  const old = standIn();
  const r = await startRelay({ idleMinutes: "0", files: { "exit-wait-ms": "600", attachable: JSON.stringify({ pid: old.pid, port: 10040, wsEndpoint: "ws://127.0.0.1:10040/devtools/browser/attach-1" }) } });
  try {
    await go(r);
    assert.deepStrictEqual(launches(r.dir), ["brave-1 port=10040 attached=true"], "precondition: attached to the stand-in");
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });
    let err = null;
    try { await go(r); } catch (e) { err = e; }
    assert.ok(err, "the call fails rather than launching beside a closing Brave");
    assert.match(err.message, new RegExp(`asked its old Brave \\(pid ${old.pid}, one it attached to\\) to close, but it had not exited after 10 s, so no new Brave was launched`));
    assert.strictEqual(r.count(/HARNESS brave-closed brave-1 hard/g), 1, "closed through the relay's own handle");
    assert.strictEqual(r.count(new RegExp(`HARNESS exit-wait ${old.pid} false`, "g")), 1);
    assert.strictEqual(launches(r.dir).length, 1, "no launch, no re-attach");
    assert.ok(isAlive(old.pid), "the old Brave was never signalled");
    assert.deepStrictEqual(reapEvents(r).filter((e) => e.event.startsWith("version")).map((e) => [e.event, e.running, e.installed]), [["version-relaunch-pending", "1.0.0", "2.0.0"]]);
    assert.strictEqual(JSON.parse((await tool(r, "relay_status")).text).braveAlive, false, "the handle was forgotten");

    // It exits; the next call finds nothing to attach to and launches the new version.
    await stopStandIn(old);
    fs.rmSync(path.join(r.dir, "attachable"));
    const res = await go(r);
    assert.strictEqual(res.res.isError, undefined, res.text);
    assert.deepStrictEqual(launches(r.dir), ["brave-1 port=10040 attached=true", "brave-2 port=10032 attached=false"]);
  } finally {
    await stopStandIn(old);
    await r.stop();
  }
});

test("attached Brave: the relaunch waits for its pid to exit (no signal), then launches", T, async () => {
  const old = standIn();
  const r = await startRelay({ idleMinutes: "0", files: { "exit-wait-ms": "8000", attachable: JSON.stringify({ pid: old.pid, port: 10041, wsEndpoint: "ws://127.0.0.1:10041/devtools/browser/attach-2" }) } });
  try {
    await go(r);
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });
    fs.rmSync(path.join(r.dir, "attachable")); // once closed it is no longer attachable
    const pending = go(r);
    await waitFor(() => r.count(/HARNESS brave-closed brave-1 hard/g) === 1, 5000, "the hard close");
    await new Promise((res) => setTimeout(res, 400));
    assert.strictEqual(launches(r.dir).length, 1, "no launch while the old Brave's pid is alive");
    assert.ok(isAlive(old.pid), "and it was never signalled");
    await stopStandIn(old);
    const res = await pending;
    assert.strictEqual(res.res.isError, undefined, res.text);
    assert.strictEqual(r.count(new RegExp(`HARNESS exit-wait ${old.pid} true`, "g")), 1);
    assert.deepStrictEqual(launches(r.dir).map((l) => l.split(" ")[0]), ["brave-1", "brave-2"]);
    assert.ok(res.notices.some((t) => /the relay closed its old Brave and launched the new version/.test(t)), res.notices.join("\n"));
  } finally {
    await stopStandIn(old);
    await r.stop();
  }
});

test("a fresh keep-alive file holds the relaunch (the idle reaper's hold); once it is gone the next call relaunches", T, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  try {
    await go(r);
    const ka = path.join(r.profileDir, ".mcp-relay-keepalive");
    fs.writeFileSync(ka, "");
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });
    const held = await go(r);
    assert.strictEqual(held.res.isError, undefined, held.text);
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 0);
    assert.strictEqual(launches(r.dir).length, 1);
    assert.ok(held.notices.some((t) => /Not relaunched now: \.mcp-relay-keepalive was touched \d+s ago/.test(t)), held.notices.join("\n"));
    fs.rmSync(ka);
    await go(r);
    assert.strictEqual(r.count(/HARNESS brave-closed brave-1 hard/g), 1);
    assert.strictEqual(launches(r.dir).length, 2);
  } finally {
    await r.stop();
  }
});

test("a script driving the Brave over its CDP port (real lsof) holds the relaunch; once it disconnects the next call relaunches", T, async () => {
  const l = await listener();
  let ext = null;
  const r = await startRelay({ idleMinutes: "0", files: { "brave-port": String(l.port) } });
  try {
    await go(r);
    await waitFor(() => l.accepted() >= 1, 3000, "the relay's own CDP connection");
    const base = l.accepted();
    ext = cdpClientChild(l.port);
    await waitFor(() => l.accepted() > base, 3000, "the script's connection");
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });
    const held = await go(r);
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 0, "the relay's own and upstream's connections do not hold; the script's does");
    assert.ok(held.notices.some((t) => new RegExp(`Not relaunched now: a script \\(pid ${ext.pid}\\) is driving this Brave over its CDP port`).test(t)), held.notices.join("\n"));
    await stopStandIn(ext);
    await waitFor(() => l.accepted() <= base, 3000, "the script's disconnect");
    await go(r);
    assert.strictEqual(r.count(/HARNESS brave-closed brave-1 hard/g), 1);
    assert.strictEqual(launches(r.dir).length, 2);
  } finally {
    if (ext) await stopStandIn(ext);
    await r.stop();
    l.close();
  }
});

test("clone mode: the notice says the clone may be re-seeded from its base (logins are not promised)", T, async () => {
  const r = await startRelay({ idleMinutes: "0", files: { "clone-mode": "" } });
  try {
    await go(r);
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });
    const res = await go(r);
    const n = res.notices.find((t) => /the relay closed its old Brave/.test(t));
    assert.ok(n, res.notices.join("\n"));
    assert.match(n, /may be re-seeded from its base profile at the launch, which replaces sign-ins made only in the clone/);
    assert.doesNotMatch(n, /logins\) is kept|logins are kept/);
  } finally {
    await r.stop();
  }
});

test("a call that arrives while the relaunch waits for an attached Brave that never exits fails too — it never launches beside it", T, async () => {
  const old = standIn();
  const r = await startRelay({ idleMinutes: "0", files: { "exit-wait-ms": "1500", attachable: JSON.stringify({ pid: old.pid, port: 10042, wsEndpoint: "ws://127.0.0.1:10042/devtools/browser/attach-3" }) } });
  try {
    await go(r);
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });
    fs.rmSync(path.join(r.dir, "attachable"));
    const a = go(r).then(() => null, (e) => e);
    await waitFor(() => r.count(/HARNESS brave-closed brave-1 hard/g) === 1, 5000, "the hard close");
    const b = await go(r).then(() => null, (e) => e);
    const ea = await a;
    assert.ok(ea && /had not exited after 10 s/.test(ea.message), String(ea));
    assert.ok(b && /had not exited after 10 s/.test(b.message), `the waiting call: ${b}`);
    assert.strictEqual(launches(r.dir).length, 1, "neither call launched");
    assert.ok(isAlive(old.pid));
  } finally {
    await stopStandIn(old);
    await r.stop();
  }
});

/** A fake lsof (the harness's lsof-bin hook) running `body`; its dir is removed by the caller. */
function fakeLsof(body) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "relay-fake-lsof-"));
  fs.writeFileSync(path.join(bin, "lsof"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { bin, lsof: path.join(bin, "lsof") };
}

test("a hard close that never finishes is capped at 8 s: the call fails saying so (a call waiting on it too), nothing is launched beside it, and the next call is not stuck", { timeout: 40000 }, async () => {
  const r = await startRelay({ idleMinutes: "0" });
  try {
    await go(r);
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });
    fs.writeFileSync(path.join(r.dir, "close-hard-hang"), "");
    const t0 = Date.now();
    const a = go(r).then(() => null, (e) => e);
    await waitFor(() => r.count(/HARNESS brave-closed brave-1 hard/g) === 1, 5000, "the hard close");
    const b = go(r).then(() => null, (e) => e);
    const ea = await a;
    const took = Date.now() - t0;
    const eb = await b;
    assert.ok(ea && /asked its old Brave \(pid unknown\) to close, but the close had not finished after 8 s, so no new Brave was launched for this call/.test(ea.message), String(ea));
    assert.ok(took >= 7500 && took < 10500, `the call failed after ${took} ms`);
    assert.ok(eb && /close had not finished after 8 s/.test(eb.message), `the waiting call: ${eb}`);
    assert.strictEqual(launches(r.dir).length, 1, "nothing launched while the close hung");
    assert.deepStrictEqual(reapEvents(r).filter((e) => e.event.startsWith("version")).map((e) => [e.event, e.stage, e.waitS]), [["version-relaunch-pending", "close", 8]]);
    const t1 = Date.now();
    const res = await go(r);
    assert.strictEqual(res.res.isError, undefined, res.text);
    assert.ok(Date.now() - t1 < 3000, `the next call took ${Date.now() - t1} ms`);
    assert.deepStrictEqual(launches(r.dir).map((l) => l.split(" ")[0]), ["brave-1", "brave-2"], "the next call launches");
  } finally {
    await r.stop();
  }
});

test("a failed lsof (the CDP-client check cannot answer) holds the relaunch", T, async () => {
  const f = fakeLsof("echo 'lsof: harness failure' >&2\nexit 2");
  const r = await startRelay({ idleMinutes: "0", files: { "lsof-bin": f.lsof } });
  try {
    await go(r);
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });
    const held = await go(r);
    assert.strictEqual(held.res.isError, undefined, held.text);
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 0, "not closed");
    assert.strictEqual(launches(r.dir).length, 1);
    assert.ok(held.notices.some((t) => /Not relaunched now: the check for scripts on this Brave's CDP port failed \(lsof failed \(2: lsof: harness failure\)\)/.test(t)), held.notices.join("\n"));
  } finally {
    await r.stop();
    fs.rmSync(f.bin, { recursive: true, force: true });
  }
});

test("an attached Brave that dies on its own during the hold check: the relaunch still waits on ITS pid (read before the checks) and launches", T, async () => {
  const old = standIn();
  const f = fakeLsof(': > "$(dirname "$0")/ran"\nsleep 2\nexit 1'); // no sockets, after 2 s
  const r = await startRelay({ idleMinutes: "0", files: { "exit-wait-ms": "3000", "lsof-bin": f.lsof, attachable: JSON.stringify({ pid: old.pid, port: 10043, wsEndpoint: "ws://127.0.0.1:10043/devtools/browser/attach-4" }) } });
  try {
    await go(r);
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });
    fs.rmSync(path.join(r.dir, "attachable"));
    const pending = go(r);
    await waitFor(() => fs.existsSync(path.join(f.bin, "ran")), 5000, "the hold check (lsof) running");
    await r.killBrave(); // Playwright's close event: forgetBrave clears the sidecar's pid
    await stopStandIn(old);
    const res = await pending;
    assert.strictEqual(res.res.isError, undefined, res.text);
    assert.strictEqual(r.count(new RegExp(`HARNESS exit-wait ${old.pid} true`, "g")), 1, "waited on the old pid, not on null");
    assert.deepStrictEqual(launches(r.dir), ["brave-1 port=10043 attached=true", "brave-2 port=10032 attached=false"]);
  } finally {
    await stopStandIn(old);
    await r.stop();
    fs.rmSync(f.bin, { recursive: true, force: true });
  }
});

test("backoff: an attached Brave that ignored the close is re-attached, but not closed and waited on again on the next call (a notice instead)", T, async () => {
  const old = standIn();
  const r = await startRelay({ idleMinutes: "0", files: { "exit-wait-ms": "600", attachable: JSON.stringify({ pid: old.pid, port: 10044, wsEndpoint: "ws://127.0.0.1:10044/devtools/browser/attach-5" }) } });
  try {
    await go(r);
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0", "brave-2": "1.0.0" } });
    let err = null;
    try { await go(r); } catch (e) { err = e; }
    assert.ok(err && /had not exited after 10 s/.test(err.message), String(err));
    await go(r); // re-attaches to the same, still-running Brave
    assert.deepStrictEqual(launches(r.dir).map((l) => l.split(" ")[0]), ["brave-1", "brave-2"]);
    const res = await go(r);
    assert.strictEqual(res.res.isError, undefined, res.text);
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 1, "not closed again");
    assert.strictEqual(r.count(/HARNESS exit-wait/g), 1, "not waited on again");
    assert.ok(res.notices.some((t) => new RegExp(`Not relaunched now: this Brave \\(pid ${old.pid}\\) did not close when the relay last asked it to; the relay tries again in about 10 min`).test(t)), res.notices.join("\n"));
    assert.ok(isAlive(old.pid), "never signalled");
  } finally {
    await stopStandIn(old);
    await r.stop();
  }
});

const attachable = (pid, port, n) => JSON.stringify({ pid, port, wsEndpoint: `ws://127.0.0.1:${port}/devtools/browser/attach-${n}` });

test("backoff is per pid: stuck on one attached Brave, a different out-of-date attached Brave is still closed and waited on", T, async () => {
  const a = standIn();
  const b = standIn();
  const r = await startRelay({ idleMinutes: "0", files: { "exit-wait-ms": "600", attachable: attachable(a.pid, 10045, 6) } });
  try {
    await go(r);
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0", "brave-2": "1.0.0" } });
    const e1 = await go(r).then(() => null, (e) => e);
    assert.ok(e1 && new RegExp(`pid ${a.pid}, one it attached to\\) to close, but it had not exited`).test(e1.message), String(e1));
    fs.writeFileSync(path.join(r.dir, "attachable"), attachable(b.pid, 10046, 7));
    await go(r); // the handle was forgotten: attaches to B
    assert.deepStrictEqual(launches(r.dir), ["brave-1 port=10045 attached=true", "brave-2 port=10046 attached=true"]);
    const e2 = await go(r).then(() => null, (e) => e);
    assert.ok(e2 && new RegExp(`pid ${b.pid}, one it attached to\\) to close, but it had not exited`).test(e2.message), String(e2));
    assert.strictEqual(r.count(/HARNESS brave-closed brave-2 hard/g), 1, "B is closed although A is in its backoff");
    assert.strictEqual(r.count(new RegExp(`HARNESS exit-wait ${b.pid} false`, "g")), 1, "and waited on");
    assert.ok(isAlive(a.pid) && isAlive(b.pid), "neither was signalled");
  } finally {
    await stopStandIn(a);
    await stopStandIn(b);
    await r.stop();
  }
});

test("backoff expires: once the window is over, the same Brave is closed and waited on again", T, async () => {
  const old = standIn();
  const windowMs = 3000;
  const r = await startRelay({ idleMinutes: "0", files: { "exit-wait-ms": "300", "stuck-backoff-ms": String(windowMs), attachable: attachable(old.pid, 10047, 8) } });
  try {
    await go(r);
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0", "brave-2": "1.0.0", "brave-3": "1.0.0" } });
    const e1 = await go(r).then(() => null, (e) => e);
    assert.ok(e1 && /had not exited/.test(e1.message), String(e1));
    await go(r); // re-attaches to the same Brave
    const held = await go(r);
    assert.strictEqual(held.res.isError, undefined, held.text);
    assert.ok(held.notices.some((t) => /did not close when the relay last asked it to/.test(t)), held.notices.join("\n"));
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 1, "inside the window: not closed again");
    await new Promise((res) => setTimeout(res, windowMs + 200));
    const e2 = await go(r).then(() => null, (e) => e);
    assert.ok(e2 && new RegExp(`pid ${old.pid}, one it attached to\\) to close, but it had not exited`).test(e2.message), String(e2));
    assert.strictEqual(r.count(/HARNESS brave-closed brave-2 hard/g), 1, "after the window: closed again");
    assert.strictEqual(r.count(new RegExp(`HARNESS exit-wait ${old.pid} false`, "g")), 2, "and waited on again");
    assert.ok(isAlive(old.pid), "never signalled");
  } finally {
    await stopStandIn(old);
    await r.stop();
  }
});

test("backoff after a CLOSE that hit the 8 s cap (known pid): the re-attached Brave is not closed again; the call carries a notice", { timeout: 40000 }, async () => {
  const old = standIn();
  const r = await startRelay({ idleMinutes: "0", files: { "exit-wait-ms": "600", attachable: attachable(old.pid, 10048, 9) } });
  try {
    await go(r);
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0", "brave-2": "1.0.0" } });
    fs.writeFileSync(path.join(r.dir, "close-hard-hang"), "");
    const e1 = await go(r).then(() => null, (e) => e);
    assert.ok(e1 && new RegExp(`asked its old Brave \\(pid ${old.pid}\\) to close, but the close had not finished after 8 s`).test(e1.message), String(e1));
    fs.rmSync(path.join(r.dir, "close-hard-hang"));
    await go(r); // re-attaches to the same Brave
    const res = await go(r);
    assert.strictEqual(res.res.isError, undefined, res.text);
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 1, "not closed again");
    assert.strictEqual(r.count(/HARNESS exit-wait/g), 0, "not waited on");
    assert.ok(res.notices.some((t) => new RegExp(`Not relaunched now: this Brave \\(pid ${old.pid}\\) did not close when the relay last asked it to`).test(t)), res.notices.join("\n"));
  } finally {
    await stopStandIn(old);
    await r.stop();
  }
});

test("shutdown waits (bounded) for a version relaunch still waiting on its old Brave before it releases the claim", T, async () => {
  const old = standIn();
  const r = await startRelay({ idleMinutes: "0", files: { "exit-wait-ms": "1500", attachable: attachable(old.pid, 10049, 10) } });
  try {
    await go(r);
    setVersions(r, { installed: "2.0.0", running: { "brave-1": "1.0.0" } });
    fs.rmSync(path.join(r.dir, "attachable"));
    const pending = go(r).then(() => null, (e) => e);
    await waitFor(() => r.count(/HARNESS brave-closed brave-1 hard/g) === 1, 5000, "the hard close");
    await r.stop(); // stdin end: shutdownAsync
    await pending;
    const s = r.stderr();
    const waited = s.indexOf(`HARNESS exit-wait ${old.pid} false`);
    const released = s.indexOf("HARNESS pool-released");
    assert.ok(waited >= 0, "the relaunch's wait finished before the relay exited");
    assert.ok(released > waited, "the claim was released only after it");
    assert.ok(isAlive(old.pid), "never signalled");
  } finally {
    await stopStandIn(old);
    await r.stop();
  }
});

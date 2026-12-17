// version-relaunch.test.js — Brave updated in place under a running relay
// Brave (2026-12-17, plan B). Runs the real index.js main() under
// test/fixtures/relay-harness.js (fake Brave; the version check reads
// $HARNESS_DIR/brave-versions) and asserts on the harness's launch / close
// records and the tool results: relay_status flags the mismatch and never
// closes anything; the next browser call hard-closes the relay's OWN handle
// (closeBraveHard, as the idle reaper does) and launches again — but not while
// another call is running. The lock guard is covered in brave-version.test.js.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { startRelay, waitFor } = require("./helpers/reaper-relay.js");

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

    const res = await go(r);
    assert.strictEqual(res.res.isError, undefined, res.text);
    assert.strictEqual(r.count(/HARNESS brave-closed brave-1 hard/g), 1, "the old handle closed through closeBraveHard");
    assert.strictEqual(r.count(/HARNESS brave-closed/g), 1, "nothing else closed");
    assert.deepStrictEqual(launches(r.dir).map((l) => l.split(" ")[0]), ["brave-1", "brave-2"]);
    assert.ok(res.notices.some((t) => /Brave was updated while this browser was open \(running 1\.0\.0, installed 2\.0\.0\): the relay closed its old Brave/.test(t)), res.notices.join("\n"));
    assert.ok(res.notices.some((t) => /Brave LAUNCHED for this call/.test(t)), "the launch is announced as usual");

    const st2 = JSON.parse((await tool(r, "relay_status")).text);
    assert.strictEqual(st2.braveVersionMismatch, false);
    assert.strictEqual(st2.braveVersion.running, "2.0.0");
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
  assert.match(body, /forgetBrave\(b\);\s+await closeBraveHard\(b\);/);
  assert.doesNotMatch(body, /process\.kill|\.kill\(|bravePid/);
  assert.match(src, /if \(versionRelaunchPromise\) await versionRelaunchPromise;\n(\s+\/\/[^\n]*\n)+\s+if \(bridge\) await relaunchIfBraveOutdated\(\);/,
    "ensureBrave waits for a relaunch in progress before its version check");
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

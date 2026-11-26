// launch-notice.test.js — a call that LAUNCHES Brave says so in its result
// (field report 2026-11-26, as-growth clone, ask as-ops/ask-l2u2dx).
//
// relay_status was called before any browser tool: braveAlive false (true at
// that moment). The next call, tabs_list, launched Brave as its side effect
// (ensureBrave) and returned its tabs with nothing saying a Brave had just
// been started — on macOS with its first window opened in the background
// (cdp-bridge.js openFirstWindow), never raised. The session read the old
// relay_status as current, asked a person to sign in, and the person could
// not find the window. The call that launches a Brave must carry a notice.
//
// Runs the real index.js main() under test/fixtures/relay-harness.js (fake
// Brave, real RelayServer / ensureBrave / notices); asserts on the launches the
// harness recorded and on the tool results.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { startRelay } = require("./helpers/reaper-relay.js");

const T = { timeout: 30000 };
const NOTICE = "[browser-mcp-relay]";

function launches(dir) {
  try { return fs.readFileSync(path.join(dir, "brave-launches"), "utf8").trim().split("\n").filter(Boolean); } catch { return []; }
}

async function tool(r, name, args = {}) {
  const res = await r.request("tools/call", { name, arguments: args });
  const notices = res.content.filter((c) => c.text.startsWith(NOTICE)).map((c) => c.text);
  const rest = res.content.filter((c) => !c.text.startsWith(NOTICE));
  return { res, notices, text: rest[0] && rest[0].text };
}

const launchNotices = (notices) => notices.filter((t) => /Brave LAUNCHED/.test(t));

test("the call that launches Brave says so; a relay_status read before it is called out of date", T, async () => {
  const r = await startRelay({
    idleMinutes: "0",
    files: { "fake-pages": JSON.stringify(["about:blank", "https://app.example.test/login"]) },
  });
  try {
    const st0 = await tool(r, "relay_status");
    const status0 = JSON.parse(st0.text);
    assert.strictEqual(status0.braveAlive, false, "precondition: no Brave before any browser tool");
    assert.strictEqual(launches(r.dir).length, 0, "relay_status must not launch Brave");

    const list = await tool(r, "tabs_list");
    assert.strictEqual(launches(r.dir).length, 1, "precondition: tabs_list launched Brave (ensureBrave)");
    assert.strictEqual(JSON.parse(list.text).count, 2, "precondition: tabs_list answered from the Brave it launched");
    const ln = launchNotices(list.notices);
    assert.strictEqual(ln.length, 1, `the launching call must carry exactly one launch notice; got: ${JSON.stringify(list.notices)}`);
    assert.match(ln[0], /relay_status read before this call is out of date/);
    if (process.platform === "darwin") assert.match(ln[0], /BACKGROUND/, "macOS: the window opens without focus — say so");

    const st1 = JSON.parse((await tool(r, "relay_status")).text);
    assert.strictEqual(st1.braveAlive, true, "relay_status after the launch reports the Brave");

    // Same Brave: no second notice.
    const again = await tool(r, "tabs_list");
    assert.strictEqual(launches(r.dir).length, 1);
    assert.deepStrictEqual(launchNotices(again.notices), [], "no launch notice when no Brave was launched");

    // Brave dies; the forwarded call that relaunches it carries the notice too.
    await r.killBrave();
    const nav = await tool(r, "navigation_go-to", { url: "about:blank" });
    assert.strictEqual(launches(r.dir).length, 2, "precondition: the forwarded call relaunched Brave");
    assert.strictEqual(launchNotices(nav.notices).length, 1, `the relaunching forwarded call must carry the notice; got: ${JSON.stringify(nav.notices)}`);
  } finally {
    await r.stop();
  }
});

test("an ATTACH to an existing Brave is not announced as a launch", T, async () => {
  const r = await startRelay({
    idleMinutes: "0",
    files: { attachable: JSON.stringify({ pid: 4242, port: 10032, wsEndpoint: "ws://127.0.0.1:10032/devtools/browser/attach-1" }) },
  });
  try {
    const list = await tool(r, "tabs_list");
    assert.match(launches(r.dir)[0] || "", /attached=true/, "precondition: the attach path ran");
    assert.deepStrictEqual(launchNotices(list.notices), []);
  } finally {
    await r.stop();
  }
});

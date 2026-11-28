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
    assert.match(ln[0], /, base profile "/, "the default relay names its own profile kind");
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

// Review of fc02bed, L1: the notice belongs to the call that launched, not to
// whichever call returns next.
test("parallel calls: only the call that launched Brave carries the notice, even when another returns first", T, async () => {
  // Upstream answers late, so navigation_go-to is still in flight AFTER its
  // launch completed while relay_status returns (the reviewer's probe).
  const r = await startRelay({ idleMinutes: "0", files: { "call-delay-ms": "1500" } });
  try {
    const nav = tool(r, "navigation_go-to", { url: "about:blank" });
    const { waitFor } = require("./helpers/reaper-relay.js");
    await waitFor(() => launches(r.dir).length === 1, 5000, "the launch to complete");
    const st = await tool(r, "relay_status");
    assert.strictEqual(JSON.parse(st.text).braveAlive, true, "precondition: relay_status answered after the launch, before the launching call returned");
    assert.deepStrictEqual(launchNotices(st.notices), [], "relay_status launched nothing and must not carry the notice");
    const navRes = await nav;
    assert.strictEqual(launches(r.dir).length, 1);
    assert.strictEqual(launchNotices(navRes.notices).length, 1, `the launching call must carry it; got: ${JSON.stringify(navRes.notices)}`);

    // Two browser calls race one launch: exactly one of them started it.
    fs.rmSync(path.join(r.dir, "call-delay-ms"));
    await r.killBrave();
    const [a, b] = await Promise.all([tool(r, "tabs_list"), tool(r, "tabs_list")]);
    assert.strictEqual(launches(r.dir).length, 2, "precondition: one relaunch shared by both calls");
    assert.strictEqual(launchNotices(a.notices).length + launchNotices(b.notices).length, 1,
      `exactly one call carries the notice; got ${JSON.stringify([a.notices, b.notices])}`);
  } finally {
    await r.stop();
  }
});

test("a call that launches Brave and then fails carries the notice in its error; the next call does not", T, async () => {
  const r = await startRelay({ idleMinutes: "0", extraEnv: { BROWSER_RELAY_UPSTREAM_PATH: "/nonexistent/relay-test-upstream.js" } });
  try {
    await assert.rejects(
      r.request("tools/call", { name: "navigation_go-to", arguments: { url: "about:blank" } }),
      (e) => {
        assert.match(e.message, /no file at that path/, "precondition: the upstream spawn failed after the launch");
        assert.match(e.message, /Brave LAUNCHED for this call/);
        return true;
      },
    );
    assert.strictEqual(launches(r.dir).length, 1, "precondition: Brave was launched before the failure");
    const list = await tool(r, "tabs_list");
    assert.strictEqual(launches(r.dir).length, 1, "precondition: tabs_list launched nothing");
    assert.deepStrictEqual(launchNotices(list.notices), [], "a call that launched nothing must not carry the notice");
  } finally {
    await r.stop();
  }
});

test("two calls failing on ONE shared upstream-spawn error: only the launcher's error carries the notice", T, async () => {
  const r = await startRelay({ idleMinutes: "0", extraEnv: { BROWSER_RELAY_UPSTREAM_PATH: "/nonexistent/relay-test-upstream.js" } });
  try {
    const send = () => r.request("tools/call", { name: "navigation_go-to", arguments: { url: "about:blank" } })
      .then(() => assert.fail("precondition: the upstream spawn must fail"), (e) => e.message);
    const msgs = await Promise.all([send(), send()]);
    assert.strictEqual(launches(r.dir).length, 1, "precondition: one launch shared by both calls");
    for (const m of msgs) assert.match(m, /no file at that path/, "precondition: both failed on the upstream spawn");
    assert.strictEqual(msgs.filter((m) => /Brave LAUNCHED/.test(m)).length, 1,
      `exactly one error (the launcher's) carries the notice; got ${JSON.stringify(msgs)}`);
  } finally {
    await r.stop();
  }
});

// Review of 585a448, LOW a: the error a launching call throws is a NEW Error
// (the thrown one may be shared). The MCP SDK answers a thrown error with its
// message, code and data (shared/protocol.js _onrequest): the new one must keep
// the original's code and data, and the shared original stays as it was.
test("a launching call that fails with a coded error keeps its code and data, on the wire too; the shared error is not mutated", T, async () => {
  const { RelayServer } = require("../src/relay-server.js");
  const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
  const { CallToolRequestSchema } = require("@modelcontextprotocol/sdk/types.js");

  const NOTE = `${NOTICE} Brave LAUNCHED for this call (test)`;
  const shared = Object.assign(new Error("upstream refused the call"), { code: -32050, data: { reason: "fixture", n: 1 } });
  const before = { message: shared.message, code: shared.code, data: structuredClone(shared.data), keys: Object.keys(shared).sort() };
  let launched = false;
  const relay = new RelayServer({
    getUpstream: async () => ({
      request: async (method) => {
        if (method === "tools/call") throw shared;
        throw new Error(`unexpected method ${method}`);
      },
      close() {},
    }),
    // Like index.js: only the invocation whose launch it is gets the notice.
    ensureBrave: async (call) => { if (!launched) { launched = true; if (call) call.launchNotice = NOTE; } },
  });
  const unchanged = () => {
    assert.strictEqual(shared.message, before.message, "the shared error's message must not carry the notice");
    assert.strictEqual(shared.code, before.code);
    assert.deepStrictEqual(shared.data, before.data);
    assert.deepStrictEqual(Object.keys(shared).sort(), before.keys);
  };

  // Direct: the thrown error's own state.
  await assert.rejects(relay.handleToolsCall({ name: "navigation_go-to", arguments: { url: "about:blank" } }), (e) => {
    assert.notStrictEqual(e, shared, "a NEW error, not the shared one");
    assert.strictEqual(e.message, `${before.message}\n${NOTE}`);
    assert.strictEqual(e.code, -32050, "the original's code is carried over");
    assert.deepStrictEqual(e.data, before.data, "the original's data is carried over");
    assert.strictEqual(e.cause, shared);
    return true;
  });
  unchanged();

  // On the wire: what an MCP client receives for the launching call.
  launched = false;
  const server = new Server({ name: "t", version: "0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => relay.handleToolsCall(req.params, extra));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    await assert.rejects(client.callTool({ name: "navigation_go-to", arguments: { url: "about:blank" } }), (e) => {
      assert.strictEqual(e.code, -32050, `the JSON-RPC error code is the original's, not -32603; got ${e.code}`);
      assert.deepStrictEqual(e.data, before.data, "the JSON-RPC error data is the original's");
      assert.ok(e.message.includes(before.message) && e.message.includes(NOTE), e.message);
      return true;
    });
    // A second call launched nothing: its error is the shared one, no notice.
    await assert.rejects(client.callTool({ name: "navigation_go-to", arguments: { url: "about:blank" } }), (e) => {
      assert.strictEqual(e.code, -32050);
      assert.ok(!e.message.includes(NOTE), e.message);
      return true;
    });
  } finally {
    await client.close();
    await server.close();
  }
  unchanged();
});

// Review of 585a448, LOW b: the plain-flags relay (a separate, unseeded
// profile) reaches ensureBrave() through its policy's beforeCall (relay-server
// passes it the call's context), and its launch also arms the sign-in guard.
// The call that launches its Brave must carry the notice too.
test("plain-flags relay: the call that launches its Brave says so, own tool and forwarded", T, async () => {
  const os = require("node:os");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "relay-pf-home-"));
  const MODE_LINE = require("../src/plainflags-mode.js").MODE_LINE;
  const r = await startRelay({
    idleMinutes: "0",
    files: { plainflags: "", "fake-pages": JSON.stringify(["about:blank"]) },
    extraEnv: { BROWSER_RELAY_PROFILE_MODE: "plainflags", HOME: home },
  });
  try {
    const st0 = await tool(r, "relay_status");
    const status0 = JSON.parse(st0.text);
    assert.strictEqual(status0.profileMode, "plainflags", "precondition: the plain-flags relay is running");
    assert.strictEqual(status0.braveAlive, false);
    assert.strictEqual(launches(r.dir).length, 0);

    const list = await tool(r, "tabs_list");
    assert.ok(!list.res.isError, list.text);
    assert.strictEqual(launches(r.dir).length, 1, "precondition: tabs_list launched the plain-flags Brave");
    assert.match(r.stderr(), /HARNESS signin-guard-installed/, "precondition: the plain-flags launch path ran (sign-in guard armed)");
    assert.ok(list.notices.includes(MODE_LINE), `precondition: a plain-flags result; got ${JSON.stringify(list.notices)}`);
    const ln = launchNotices(list.notices);
    assert.strictEqual(ln.length, 1, `the launching call must carry exactly one launch notice; got: ${JSON.stringify(list.notices)}`);
    assert.match(ln[0], /relay_status read before this call is out of date/);
    assert.match(ln[0], /, PLAIN-FLAGS profile "/, `the notice names the plain-flags profile; got: ${ln[0]}`);
    assert.doesNotMatch(ln[0], /\bbase\b/, `the plain-flags notice must not call it the base profile; got: ${ln[0]}`);

    const again = await tool(r, "tabs_list");
    assert.strictEqual(launches(r.dir).length, 1);
    assert.deepStrictEqual(launchNotices(again.notices), [], "no launch notice when no Brave was launched");

    // A forwarded call relaunches it (ensureBrave inside the policy's beforeCall).
    await r.killBrave();
    const nav = await tool(r, "navigation_go-to", { url: "about:blank" });
    assert.strictEqual(launches(r.dir).length, 2, "precondition: the forwarded call relaunched Brave");
    assert.strictEqual(launchNotices(nav.notices).length, 1, `the relaunching forwarded call must carry the notice; got: ${JSON.stringify(nav)}`);
    assert.match(launchNotices(nav.notices)[0], /, PLAIN-FLAGS profile "/);
  } finally {
    await r.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// Review of e5a7247, LOW: the copy reads the error AFTER the policy's
// filterThrown replaced it, never the raw one. Plain-flags' filterThrown keeps
// only `code` (upstream's data can carry an unscrubbed URL): a launching
// call's noticed error must not bring the raw data back.
test("a launching call's noticed error copies code/data from the FILTERED error: data the policy withheld stays withheld", T, async () => {
  const { RelayServer } = require("../src/relay-server.js");
  const NOTE = `${NOTICE} Brave LAUNCHED for this call (test)`;
  const raw = Object.assign(new Error("upstream failed at https://app.example.test/x?token=SECRET"),
    { code: -32050, data: { url: "https://app.example.test/x?token=SECRET" } });
  let launched = false;
  const relay = new RelayServer({
    getUpstream: async () => ({
      request: async (method) => {
        if (method === "tools/call") throw raw;
        throw new Error(`unexpected method ${method}`);
      },
      close() {},
    }),
    ensureBrave: async (call) => { if (!launched) { launched = true; if (call) call.launchNotice = NOTE; } },
    // The shape of plain-flags' filterThrown: a new Error, message scrubbed, code only.
    policy: {
      filterToolsList: (t) => t,
      beforeCall: async (name, args, ctx) => { await ctx.ensureBrave(); return { args }; },
      afterCall: async (name, response) => response,
      filterThrown: async (name, err) => Object.assign(new Error("[mcp-relay] the call failed (filtered)"), { code: err.code }),
    },
  });
  await assert.rejects(relay.handleToolsCall({ name: "navigation_go-to", arguments: { url: "about:blank" } }), (e) => {
    assert.ok(launched, "precondition: this call launched Brave");
    assert.strictEqual(e.message, `[mcp-relay] the call failed (filtered)\n${NOTE}`, "the filtered message plus the notice");
    assert.strictEqual(e.code, -32050, "the code the filter kept is carried over");
    assert.strictEqual(e.data, undefined, "data the filter withheld must not come back from the raw error");
    assert.ok(!("data" in e), "no data key at all");
    assert.ok(!JSON.stringify({ m: e.message, d: e.data }).includes("token=SECRET"));
    return true;
  });
});

// Check of 6cca1a5, LOW: a plain-flags session on a temporary clone keeps the
// word "clone" in every launch notice (its sign-ins end with the session; the
// one-time CLONE mode notice may be far behind it).
test("plain-flags clone: the launch notice says PLAIN-FLAGS clone profile, on relaunch too", T, async () => {
  const os = require("node:os");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "relay-pf-home-"));
  const r = await startRelay({
    idleMinutes: "0",
    files: { plainflags: "", "clone-mode": "", "fake-pages": JSON.stringify(["about:blank"]) },
    extraEnv: { BROWSER_RELAY_PROFILE_MODE: "plainflags", HOME: home },
  });
  try {
    const st0 = JSON.parse((await tool(r, "relay_status")).text);
    assert.strictEqual(st0.profileMode, "plainflags", "precondition: the plain-flags relay");
    assert.match(r.stderr(), /ephemeral session clone/, "precondition: the claim is a session clone");
    const list = await tool(r, "tabs_list");
    assert.strictEqual(launches(r.dir).length, 1, "precondition: tabs_list launched Brave");
    const ln = launchNotices(list.notices);
    assert.strictEqual(ln.length, 1, `exactly one launch notice; got ${JSON.stringify(list.notices)}`);
    assert.match(ln[0], /, PLAIN-FLAGS clone profile "harness"/, `got: ${ln[0]}`);

    await r.killBrave();
    const nav = await tool(r, "navigation_go-to", { url: "about:blank" });
    assert.strictEqual(launches(r.dir).length, 2, "precondition: the forwarded call relaunched Brave");
    const ln2 = launchNotices(nav.notices);
    assert.strictEqual(ln2.length, 1, `got ${JSON.stringify(nav.notices)}`);
    assert.match(ln2[0], /, PLAIN-FLAGS clone profile "harness"/, `got: ${ln2[0]}`);
  } finally {
    await r.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

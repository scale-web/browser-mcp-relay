// relay-stub.test.js — the lazy DEFAULT relay (ask as-ops/ask-gnfh6o):
// launch-project-isolated.js replaces itself with relay-stub.py (execve, same
// pid), which answers the handshake from default-tools.json and starts the real
// relay — the launcher again, BROWSER_RELAY_LAZY_START=0 — on the first tool
// call. The stub's machinery is plainflags-stub.py's (test/plainflags-stub.test.js
// covers it in depth); this file covers what the default profile changes and the
// launcher's hand-over. A FAKE relay (fake-plainflags-relay.js behind a small
// env recorder, copied under the system temp dir) stands in for the relay.
// Harness only: it spawns processes.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { REPO, isolated, SKIP_MSG } = require("./helpers/isolation.js");
const { startRelay } = require("./helpers/mcp.js");

const PY = "/usr/bin/python3";
const STUB = path.join(REPO, "relay-stub.py");
const LAUNCHER = path.join(REPO, "launch-project-isolated.js");
const FAKE = path.join(REPO, "test", "fixtures", "fake-plainflags-relay.js");
const TOOLS_FILE = path.join(REPO, "default-tools.json");
const FILE = JSON.parse(fs.readFileSync(TOOLS_FILE, "utf8"));
const TOKEN = "${os.tmpdir()}";
const [NODE_MAJOR, NODE_MINOR] = process.versions.node.split(".").map(Number);
const EXECVE = typeof process.execve === "function" && (NODE_MAJOR > 26 || (NODE_MAJOR === 26 && NODE_MINOR >= 1));
const OPTS = {
  skip: !isolated() ? SKIP_MSG : (!fs.existsSync(PY) ? "no /usr/bin/python3" : (process.platform === "win32" ? "posix only" : false)),
  timeout: 60000,
};
const LAUNCH_OPTS = { ...OPTS, skip: OPTS.skip || (!EXECVE ? "needs process.execve (Node >= 26.1)" : false) };
const CLIENT_INIT = { protocolVersion: "2025-06-18", capabilities: { roots: {} }, clientInfo: { name: "claude-code-test", version: "9.9.9" } };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const untoken = (v, tmp) => JSON.parse(JSON.stringify(v).split(JSON.stringify(TOKEN)).join(JSON.stringify(tmp)));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
async function waitDead(pids, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pids.every((p) => !alive(p))) return; await sleep(50); }
  assert.fail(`still alive after ${ms} ms: ${pids.filter(alive).join(", ")}`);
}
const commandOf = (pid) => (spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout || "").trim();
const childrenOf = (pid) => (spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout || "").trim().split("\n").filter(Boolean).map(Number);
const text = (r) => JSON.parse(r.result.content[0].text);

const LIVE = new Set();
test.after(async () => { for (const s of LIVE) await s.stop(); });
const mkTmp = require("./helpers/tmp-dirs.js").tmpDirs(test.after);

// Records the env the stub started it with, then runs the plain-flags fake relay unchanged.
const RECORDER = `
const fs = require("node:fs"), path = require("node:path");
fs.writeFileSync(path.join(process.env.FAKE_DIR, "env-" + process.pid + ".json"), JSON.stringify({
  execPath: process.execPath,
  profileMode: process.env.BROWSER_RELAY_PROFILE_MODE ?? null,
  lazyStart: process.env.BROWSER_RELAY_LAZY_START ?? null,
  stubNode: process.env.BROWSER_RELAY_STUB_NODE ?? null,
}));
require("./fake-plainflags-relay.js");
`;

/**
 * Starts relay-stub.py directly, or (`launcher: true`) `node launch-project-isolated.js`,
 * which must hand over to the stub. The fake relay is the stub's test child.
 */
function start({ launcher = false, env = {}, mode = "", real = false } = {}) {
  const dir = mkTmp("relay-stub-");
  fs.copyFileSync(FAKE, path.join(dir, "fake-plainflags-relay.js"));
  const fake = path.join(dir, "recorder.js");
  fs.writeFileSync(fake, RECORDER);
  const home = mkTmp("relay-stub-home-");
  const cwd = mkTmp("relay-stub-cwd-");
  const fullEnv = {
    ...process.env,
    HOME: home,
    CLAUDE_PROJECT_DIR: path.join(home, "Documents", "proj"),
    PLAINFLAGS_STUB_TEST_CHILD: fake,
    PLAINFLAGS_STUB_TEST_TIMINGS: "5,3,1.5",
    FAKE_DIR: dir, FAKE_MODE: mode, FAKE_STATIC: TOOLS_FILE,
    ...env,
  };
  if (real) delete fullEnv.PLAINFLAGS_STUB_TEST_CHILD; // the real launcher beside the stub
  delete fullEnv.BROWSER_RELAY_LAZY_START; // the harness turns it off; these tests run it on
  if (env.BROWSER_RELAY_LAZY_START !== undefined) fullEnv.BROWSER_RELAY_LAZY_START = env.BROWSER_RELAY_LAZY_START;
  const child = launcher
    ? spawn(process.execPath, [LAUNCHER], { cwd, env: fullEnv, stdio: ["pipe", "pipe", "pipe"] })
    : spawn(PY, [STUB], { cwd, env: fullEnv, stdio: ["pipe", "pipe", "pipe"] });
  const messages = [];
  const waiters = [];
  let stderr = "";
  let buf = "";
  child.stderr.on("data", (c) => { stderr += c; });
  child.stdin.on("error", () => {});
  child.stdout.on("data", (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const msg = JSON.parse(line);
      messages.push(msg);
      for (const w of waiters.slice()) if (w.pred(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
    }
  });
  const exited = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })));
  const waitFor = (pred, ms = 10000) => new Promise((resolve, reject) => {
    const hit = messages.find(pred);
    if (hit) return resolve(hit);
    const t = setTimeout(() => reject(new Error(`no matching message in ${ms} ms; got ${JSON.stringify(messages).slice(0, 1500)}\nstderr: ${stderr}`)), ms);
    waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
  });
  let nextId = 1;
  const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
  const request = (method, params, id = nextId++, ms) => {
    send({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
    return waitFor((m) => m.id === id && !m.method, ms);
  };
  const handshake = async () => {
    const r = await request("initialize", CLIENT_INIT);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return r;
  };
  const call = (name, args = {}, id, ms) => request("tools/call", { name, arguments: args }, id, ms);
  const read = (f) => { try { return fs.readFileSync(path.join(dir, f), "utf8"); } catch { return ""; } };
  const received = () => read("received.jsonl").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const pids = () => read("pids").trim().split("\n").filter(Boolean).map((l) => l.split(" ").map(Number));
  const envOf = (pid) => JSON.parse(read(`env-${pid}.json`));
  const stop = async () => {
    LIVE.delete(api);
    if (child.exitCode === null && child.signalCode === null) { child.stdin.end(); await Promise.race([exited, sleep(15000)]); }
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    for (const p of pids().flat()) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } } // this test's fakes only
  };
  const api = { child, home, cwd, dir, messages, waitFor, request, handshake, call, received, pids, envOf, exited, stop, stderr: () => stderr };
  LIVE.add(api);
  return api;
}

test("default-tools.json has the shape relay-stub.py serves and names the default relay", () => {
  assert.strictEqual(FILE.initialize.serverInfo.name, "browser-mcp-relay");
  assert.match(FILE.initialize.instructions, /relay_status/);
  assert.ok(!/PLAIN-FLAGS/.test(FILE.initialize.instructions), "the default relay's instructions, not the plain-flags one's");
  assert.ok(FILE.toolsList.tools.length >= 60, `${FILE.toolsList.tools.length} tools`);
  for (const t of ["relay_status", "navigation_go-to", "tabs_list", "cookies_export", "debug_put-logpoint", "lighthouse_audit"]) {
    assert.ok(FILE.toolsList.tools.some((x) => x.name === t), t);
  }
  assert.strictEqual(new Set(FILE.toolsList.tools.map((t) => t.name)).size, FILE.toolsList.tools.length, "no duplicate names");
  assert.deepStrictEqual(FILE.otherMethods["server/discover"].error.code, -32601);
});

test("stub: the handshake (server/discover, initialize, initialized, tools/list, ping) is answered from default-tools.json; no relay starts", OPTS, async () => {
  const s = start();
  try {
    assert.deepStrictEqual((await s.request("server/discover", {}, "disc-1")).error, FILE.otherMethods["server/discover"].error);
    const init = await s.handshake();
    assert.strictEqual(init.result.protocolVersion, "2025-06-18");
    assert.deepStrictEqual(init.result.serverInfo, FILE.initialize.serverInfo);
    assert.strictEqual(init.result.instructions, FILE.initialize.instructions);
    assert.deepStrictEqual(init.result.capabilities.tools, { listChanged: true });
    const list = await s.request("tools/list", {});
    assert.deepStrictEqual(list.result, untoken(FILE.toolsList, os.tmpdir()), "the whole list, every name and schema, as recorded");
    assert.deepStrictEqual((await s.request("ping")).result, {});
    await sleep(500);
    assert.deepStrictEqual(s.pids(), [], "no relay started");
    assert.deepStrictEqual(childrenOf(s.child.pid), [], "the stub has no child process");
    s.child.stdin.end();
    assert.deepStrictEqual(await s.exited, { code: 0, sig: null });
  } finally { await s.stop(); }
});

test("stub: the first tools/call starts the relay in default mode with lazy start off (no recursion), replays the client's exact initialize, and passes the answer and notifications through", OPTS, async () => {
  const s = start({ env: { BROWSER_RELAY_STUB_NODE: process.execPath } });
  try {
    await s.handshake();
    const r = await s.call("echo", { n: 7 }, 70);
    assert.deepStrictEqual(text(r), { id: 70, args: { n: 7 } });
    await s.waitFor((m) => m.method === "notifications/message" && m.params.data === "fake-note");
    await s.call("listchanged", {}, 71);
    await s.waitFor((m) => m.method === "notifications/tools/list_changed");
    const got = s.received();
    assert.strictEqual(got[0].method, "initialize");
    assert.deepStrictEqual(got[0].params, CLIENT_INIT, "the client's own initialize");
    assert.match(String(got[0].id), /^relay-stub:/, "under the default stub's own id");
    assert.ok(s.messages.every((m) => typeof m.id !== "string"), "no answer to the stub's own requests reached the client");
    const [[pid]] = s.pids();
    assert.deepStrictEqual(s.envOf(pid), { execPath: process.execPath, profileMode: "default", lazyStart: "0", stubNode: null },
      "the given node runs it; mode default and lazy start off forced; the node hint not passed on");
    assert.match(s.stderr(), /\[relay-stub\] .*starting the relay/);
    assert.ok(!/plainflags-stub|plain-flags/.test(s.stderr()), "the default profile's names only");
    assert.strictEqual(s.pids().length, 1, "one relay");
  } finally { await s.stop(); }
});

test("stub: a relay crash answers the call with the default relay's error, prefixed relay-stub", OPTS, async () => {
  const s = start();
  try {
    await s.handshake();
    const r = await s.call("crash", {}, 80);
    assert.strictEqual(r.error.code, -32000);
    assert.match(r.error.message, /^\[relay-stub\] the relay exited \(code 3\)/);
  } finally { await s.stop(); }
});

test("stub: stdin EOF stops the relay and its process tree — nothing left", OPTS, async () => {
  const s = start();
  try {
    await s.handshake();
    await s.call("echo", {}, 90);
    const [[relay, grandchild]] = s.pids();
    s.child.stdin.end();
    const ex = await Promise.race([s.exited, sleep(8000).then(() => null)]);
    assert.ok(ex, "the stub exited");
    await waitDead([relay, grandchild], 3000);
  } finally { await s.stop(); }
});

test("launcher: hands over to relay-stub.py in the SAME process — nothing written, no relay, no child — until the first tool call starts the relay", LAUNCH_OPTS, async () => {
  const s = start({ launcher: true });
  try {
    await s.handshake();
    assert.match(commandOf(s.child.pid), /relay-stub\.py/, "the launcher's pid now runs the stub");
    assert.strictEqual((await s.request("tools/list", {})).result.tools.length, FILE.toolsList.tools.length);
    await sleep(300);
    assert.deepStrictEqual(childrenOf(s.child.pid), [], "no relay process");
    // (CLT Python itself writes ~/Library/Caches/com.apple.python; only the relay's cache root counts.)
    assert.ok(!fs.existsSync(path.join(s.home, "Library", "Caches", "browser-mcp-relay")), "no registry, no profile dir before the first call");
    assert.ok(!/\[relay-wrapper\] project=/.test(s.stderr()), "the launcher did not run past the hand-over");
    const r = await s.call("echo", { n: 1 }, 100);
    assert.deepStrictEqual(text(r), { id: 100, args: { n: 1 } });
    const [[pid]] = s.pids();
    assert.deepStrictEqual(s.envOf(pid), { execPath: process.execPath, profileMode: "default", lazyStart: "0", stubNode: null },
      "the launcher's own node runs the relay");
    s.child.stdin.end();
    assert.ok(await Promise.race([s.exited, sleep(8000).then(() => null)]), "the stub exited on EOF");
    await waitDead(s.pids().flat(), 3000);
  } finally { await s.stop(); }
});

test("launcher: BROWSER_RELAY_LAZY_START=0 / false / off runs the relay itself (no hand-over)", OPTS, async () => {
  for (const v of ["0", "false", "OFF"]) {
    const home = mkTmp("relay-eager-home-");
    const r = await startRelay({ env: { HOME: home, CLAUDE_PROJECT_DIR: path.join(home, "Documents", "proj"), BROWSER_RELAY_LAZY_START: v } });
    try {
      assert.match(commandOf(r.child.pid), /launch-project-isolated\.js/, `${v}: still the launcher`);
      // A HOME under the temp dir makes the project a temp path: an ephemeral profile dir, made at start.
      assert.ok(fs.existsSync(path.join(home, "Library", "Caches", "browser-mcp-relay", "session-clones")), `${v}: profile dir made at start`);
    } finally { await r.stop(); }
  }
});

test("launcher: the plain-flags mode never hands over to relay-stub.py", LAUNCH_OPTS, async () => {
  const home = mkTmp("relay-pf-home-");
  const env = { ...process.env, HOME: home, CLAUDE_PROJECT_DIR: path.join(home, "Documents", "proj"), BROWSER_RELAY_PROFILE_MODE: "plainflags" };
  delete env.BROWSER_RELAY_LAZY_START;
  const child = spawn(process.execPath, [LAUNCHER], { cwd: mkTmp("relay-pf-cwd-"), env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c; });
  const exited = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })));
  try {
    const end = Date.now() + 15000;
    while (!/\[relay-wrapper\] project=/.test(stderr) && Date.now() < end && child.exitCode === null) await sleep(50);
    assert.match(stderr, /\[relay-wrapper\] project=\S+ PLAIN-FLAGS/, "the launcher ran on (no hand-over)");
    assert.match(commandOf(child.pid), /launch-project-isolated\.js/);
  } finally {
    child.stdin.end();
    const ex = await Promise.race([exited, sleep(10000).then(() => null)]);
    if (!ex) { child.kill("SIGKILL"); await exited; }
  }
});

test("e2e: launcher → stub → the REAL relay (real upstream, no Brave): the first relay_status call works through the stub, the live list equals the snapshot (no list_changed), EOF leaves no relay or upstream", { ...LAUNCH_OPTS, timeout: 120000 }, async () => {
  const s = start({ launcher: true, real: true, env: { BROWSER_RELAY_TEST_LAUNCH: "1", BROWSER_HEADLESS_ENABLE: "true", TELEMETRY_ENABLE: "false", BROWSER_RELAY_IDLE_MINUTES: "0" } });
  try {
    await s.handshake();
    assert.deepStrictEqual(childrenOf(s.child.pid), [], "no relay before the first call");
    const r = await s.call("relay_status", {}, 200, 60000);
    assert.ok(r.result && Array.isArray(r.result.content), JSON.stringify(r).slice(0, 500));
    const relays = childrenOf(s.child.pid).filter((c) => /launch-project-isolated\.js/.test(commandOf(c)));
    assert.strictEqual(relays.length, 1, "one relay, a child of the stub");
    const upstream = childrenOf(relays[0]);
    await sleep(1500); // the stub's own tools/list check has been answered
    assert.ok(!s.messages.some((m) => m.method === "notifications/tools/list_changed"), "the real relay's list equals default-tools.json");
    assert.ok(!/differs from default-tools\.json/.test(s.stderr()), s.stderr().slice(-1500));
    const list = await s.request("tools/list", {}, 201, 30000); // now answered by the relay
    assert.deepStrictEqual(list.result, untoken(FILE.toolsList, os.tmpdir()));
    s.child.stdin.end();
    assert.ok(await Promise.race([s.exited, sleep(15000).then(() => null)]), "the stub exited on EOF");
    await waitDead([...relays, ...upstream], 5000);
  } finally { await s.stop(); }
});

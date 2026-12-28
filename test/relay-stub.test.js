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
// FAKE_BRAVE: a stand-in Brave (a symlink to /bin/sleep whose name says Brave) started as the relay's child.
if (process.env.FAKE_BRAVE) {
  const b = require("node:child_process").spawn(process.env.FAKE_BRAVE, ["300"], { stdio: "ignore" });
  fs.appendFileSync(path.join(process.env.FAKE_DIR, "brave"), b.pid + require("node:os").EOL);
}
require("./fake-plainflags-relay.js");
`;

/**
 * Starts relay-stub.py directly, or (`launcher: true`) `node launch-project-isolated.js`,
 * which must hand over to the stub. The fake relay is the stub's test child.
 */
function start({ launcher = false, env = {}, mode = "", real = false, stub = STUB } = {}) {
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
    : spawn(PY, [stub], { cwd, env: fullEnv, stdio: ["pipe", "pipe", "pipe"] });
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
  const braves = () => read("brave").trim().split("\n").filter(Boolean).map(Number);
  const pids = () => read("pids").trim().split("\n").filter(Boolean).map((l) => l.split(" ").map(Number));
  const envOf = (pid) => JSON.parse(read(`env-${pid}.json`));
  const stop = async () => {
    LIVE.delete(api);
    if (child.exitCode === null && child.signalCode === null) { child.stdin.end(); await Promise.race([exited, sleep(15000)]); }
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    for (const p of [...pids().flat(), ...braves()]) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } } // this test's fakes only
  };
  const api = { child, home, cwd, dir, messages, waitFor, request, handshake, call, received, pids, braves, envOf, exited, stop, stderr: () => stderr };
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

test("stub: the launcher's node is used while it exists; once it is gone (a removed node-v* folder) the first call falls back to node on PATH", OPTS, async () => {
  for (const removeIt of [false, true]) {
    const bin = mkTmp("relay-stub-node-");
    const wrapper = path.join(bin, "node");
    const marker = path.join(bin, "used");
    fs.writeFileSync(wrapper, `#!/bin/sh\necho used >> '${marker}'\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
    const s = start({ env: { BROWSER_RELAY_STUB_NODE: wrapper } });
    try {
      await s.handshake();
      if (removeIt) fs.rmSync(wrapper);
      const r = await s.call("echo", { n: 1 }, 300);
      assert.deepStrictEqual(text(r), { id: 300, args: { n: 1 } }, `the first call works (node ${removeIt ? "removed" : "present"})`);
      assert.strictEqual(fs.existsSync(marker), !removeIt, removeIt ? "the removed node was not used" : "the launcher's node ran the relay");
      if (removeIt) assert.match(s.stderr(), /\[relay-stub\] .* is gone — starting the relay with node on PATH/);
    } finally { await s.stop(); }
  }
});

test("profile settings: the default profile spares Brave and waits 20 s before a tree kill; the plain-flags profile is unchanged (kills Brave, 10 s)", OPTS, () => {
  const code = [
    "import importlib.util, json, sys",
    "sys.dont_write_bytecode = True",
    `spec = importlib.util.spec_from_file_location("core", ${JSON.stringify(path.join(REPO, "plainflags-stub.py"))})`,
    "core = importlib.util.module_from_spec(spec); spec.loader.exec_module(core)",
    "before = [core.KILL_BRAVE, core.EXIT_GRACE_S, core.NAME]",
    "core.use_profile('default')",
    "print(json.dumps([before, [core.KILL_BRAVE, core.EXIT_GRACE_S, core.NAME]]))",
  ].join("\n");
  const r = spawnSync(PY, ["-I", "-c", code], { encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), [[true, 10, "plainflags-stub"], [false, 20, "relay-stub"]]);
});

test("ps cannot name the processes: brave_pids() is None; the default stub then reads each pid alone — Brave spared, an upstream-like child killed, an unreadable pid spared — while the plain-flags one still takes the tree", OPTS, () => {
  const bin = mkTmp("relay-stub-none-");
  const fakeBrave = path.join(bin, "Brave Browser Helper fake");
  fs.symlinkSync("/bin/sleep", fakeBrave);
  const code = [
    "import importlib.util, json, subprocess, sys",
    "sys.dont_write_bytecode = True",
    `spec = importlib.util.spec_from_file_location("core", ${JSON.stringify(path.join(REPO, "plainflags-stub.py"))})`,
    "core = importlib.util.module_from_spec(spec); spec.loader.exec_module(core)",
    "real_run = subprocess.run",
    "def boom(*a, **k): raise subprocess.TimeoutExpired('ps', 2)",
    "subprocess.run = boom",
    "out = {'none': core.brave_pids([1])}",
    "subprocess.run = real_run",
    "real_brave = core.brave_pids",
    "def run(profile, fail):",
    "    if profile: core.use_profile(profile)",
    "    calls = []",
    "    def patched(pids, timeout=2.0):",
    "        calls.append(list(pids))",
    "        return None if fail == 'all' or len(calls) == 1 else real_brave(pids, timeout=timeout)",
    "    core.brave_pids = patched",
    `    relay = subprocess.Popen(['/bin/sleep', '30']); upstream = subprocess.Popen(['/bin/sleep', '30']); brave = subprocess.Popen([${JSON.stringify(fakeBrave)}, '30'])`,
    "    core.kill_targets = lambda r, rows, tree: {upstream.pid, brave.pid}",
    "    stub = object.__new__(core.Stub); stub.proc = relay; stub.tree = {}",
    "    res = stub.kill_tree()",
    "    relay_code = relay.wait(5)",
    "    alive = {'upstream': upstream.poll() is None, 'brave': brave.poll() is None}",
    "    for c in (upstream, brave):",
    "        if c.poll() is None: c.kill()",
    "        c.wait(5)",
    "    return {'result': list(res), 'relay': relay_code, 'alive': alive}",
    "out['plainflags'] = run(None, 'batch')",
    "out['default'] = run('default', 'batch')",
    "out['defaultUnreadable'] = run('default', 'all')",
    "print(json.dumps(out))",
  ].join("\n");
  const r = spawnSync(PY, ["-I", "-c", code], { encoding: "utf8", timeout: 30000 });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), {
    none: null,
    plainflags: { result: [2, 0, 0, 0], relay: -9, alive: { upstream: false, brave: false } },
    default: { result: [1, 0, "unknown", 0], relay: -9, alive: { upstream: false, brave: true } },
    defaultUnreadable: { result: [0, 0, "unknown", 2], relay: -9, alive: { upstream: true, brave: true } },
  });
});

test("brave_pids' ps: killed by a signal, or a non-zero exit with no line (2, or 1 for exited pids) → None; a non-zero exit with lines → an answer; default kill_tree spares all on such a ps; a slow ps: the per-pid reads share one ~2 s deadline", OPTS, () => {
  const bin = mkTmp("relay-stub-ps-");
  const sigPs = path.join(bin, "ps-signal");
  fs.writeFileSync(sigPs, "#!/bin/sh\nkill -KILL $$\n", { mode: 0o755 });
  const rc1Ps = path.join(bin, "ps-rc1");
  fs.writeFileSync(rc1Ps, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const rc2Ps = path.join(bin, "ps-rc2");
  fs.writeFileSync(rc2Ps, "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  const slowPs = path.join(bin, "ps-slow");
  fs.writeFileSync(slowPs, "#!/bin/sh\nexec /bin/sleep 10\n", { mode: 0o755 });
  const fakeBrave = path.join(bin, "Brave Browser Helper fake");
  fs.symlinkSync("/bin/sleep", fakeBrave);
  const code = [
    "import importlib.util, json, subprocess, sys, time",
    "sys.dont_write_bytecode = True",
    `spec = importlib.util.spec_from_file_location("core", ${JSON.stringify(path.join(REPO, "plainflags-stub.py"))})`,
    "core = importlib.util.module_from_spec(spec); spec.loader.exec_module(core)",
    "out = {}",
    `core.BRAVE_PS = ${JSON.stringify(sigPs)}`,
    "out['signalBatch'] = core.brave_pids([1, 2])",
    "out['signalOne'] = core.brave_pids([1])",
    `core.BRAVE_PS = ${JSON.stringify(rc1Ps)}`,
    "out['rc1'] = core.brave_pids([1])",
    `core.BRAVE_PS = ${JSON.stringify(rc2Ps)}`,
    "out['rc2'] = core.brave_pids([1])",
    "core.BRAVE_PS = '/bin/ps'",
    "gone = subprocess.Popen(['/usr/bin/true']); gone.wait()",
    "out['rc1WithLines'] = sorted(core.brave_pids([1, gone.pid]))",
    "real_brave = core.brave_pids; reads = []",
    "def recorded(pids, timeout=2.0):",
    "    reads.append([len(pids), timeout])",
    "    return real_brave(pids, timeout=timeout)",
    "core.brave_pids = recorded",
    "core.ps_table = lambda: {}  # no real ps -ax in the timed path (load cannot slow it)",
    "core.use_profile('default')",
    "def run(ps):",
    "    core.BRAVE_PS = ps",
    "    relay = subprocess.Popen(['/bin/sleep', '30'])",
    `    kids = [subprocess.Popen(['/bin/sleep', '30']), subprocess.Popen([${JSON.stringify(fakeBrave)}, '30']), subprocess.Popen(['/bin/sleep', '30'])]`,
    "    core.kill_targets = lambda r, rows, tree: {k.pid for k in kids}",
    "    stub = object.__new__(core.Stub); stub.proc = relay; stub.tree = {}",
    "    del reads[:]; res = stub.kill_tree(); took = [r[1] for r in reads[1:]]  # the per-pid reads' timeouts",
    "    relay_code = relay.wait(5)",
    "    alive = [k.poll() is None for k in kids]",
    "    for k in kids:",
    "        if k.poll() is None: k.kill()",
    "        k.wait(5)",
    "    return {'result': list(res), 'relay': relay_code, 'alive': alive, 'took': took}",
    `out['signalKill'] = run(${JSON.stringify(sigPs)})`,
    `out['rc2Kill'] = run(${JSON.stringify(rc2Ps)})`,
    `out['slowKill'] = run(${JSON.stringify(slowPs)})`,
    "print(json.dumps(out))",
  ].join("\n");
  const r = spawnSync(PY, ["-I", "-c", code], { encoding: "utf8", timeout: 40000 });
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.signalBatch, null, "a ps killed by a signal is no answer (batch)");
  assert.strictEqual(out.signalOne, null, "… nor for one pid");
  assert.strictEqual(out.rc1, null, "exit 1 with no line (all pids exited) → None: it only spares pids already gone");
  assert.strictEqual(out.rc2, null, "exit 2 with no line → None");
  assert.deepStrictEqual(out.rc1WithLines, [], "exit 1 WITH a line (pid 1 is there, one exited) → an answer");
  for (const k of ["signalKill", "rc2Kill", "slowKill"]) {
    assert.deepStrictEqual(out[k].result, [0, 0, "unknown", 3], `${k}: no name read → all three spared, relay only`);
    assert.strictEqual(out[k].relay, -9, `${k}: the relay is killed`);
    assert.deepStrictEqual(out[k].alive, [true, true, true], `${k}: every unnamed pid spared`);
  }
  // The per-pid reads share one 2 s deadline: each gets only what is left, and no read starts once it has passed
  // (serial 2 s reads would be three, each given 2 s). Timeouts are asserted, not wall time, so load cannot fail it.
  const t = out.slowKill.took;
  assert.ok(t.length >= 1 && t.length < 3, `per-pid reads made: ${JSON.stringify(t)}`);
  assert.ok(t.every((x) => x > 0 && x <= 2.0) && t.every((x, i) => i === 0 || x < t[i - 1]), `timeouts: ${JSON.stringify(t)}`);
  assert.strictEqual(out.signalKill.took.length, 3, "a fast-failing ps leaves time to read every pid on its own");
});

test("tree kill on an unexpected relay exit: the default stub spares the relay's Brave (and logs brave_spared); the plain-flags stub still kills it", OPTS, async () => {
  for (const [stubPath, braveSurvives] of [[STUB, true], [path.join(REPO, "plainflags-stub.py"), false]]) {
    const bin = mkTmp("relay-stub-brave-");
    const fakeBrave = path.join(bin, "Brave Browser Helper fake");
    fs.symlinkSync("/bin/sleep", fakeBrave);
    const log = path.join(mkTmp("relay-stub-log-"), "events.log");
    const s = start({ stub: stubPath, env: { FAKE_BRAVE: fakeBrave, PLAINFLAGS_STUB_EVENT_LOG: log } });
    try {
      await s.handshake();
      await s.call("echo", {}, 400);
      const [[relay, grandchild]] = s.pids();
      const [brave] = s.braves();
      assert.ok(brave && alive(brave), "the fake Brave runs");
      const r = await s.call("crash", {}, 401);
      assert.match(r.error.message, /exited \(code 3\)/);
      await waitDead([relay, grandchild], 3000);
      await sleep(300);
      assert.strictEqual(alive(brave), braveSurvives, `${path.basename(stubPath)}: Brave ${braveSurvives ? "spared" : "killed"}`);
      const line = fs.readFileSync(log, "utf8").split("\n").find((l) => / tree-kill /.test(l)) || "";
      if (braveSurvives) assert.match(line, /others=1 brave=0 brave_spared=1/, line);
      else assert.match(line, /others=2 brave=1$/, line);
    } finally { await s.stop(); }
  }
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

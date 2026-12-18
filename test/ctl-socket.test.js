// ctl-socket.test.js — the relay's control socket (src/ctl-socket.js, plan C
// 2026-12-18): a user-only Unix socket that accepts exactly one request,
// `ensure`. Real sockets in a temp dir; onEnsure is a stub (the relay's ensure
// path is covered through the harness in relay-ensure.test.js).

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const ctl = require("../src/ctl-socket.js");

const POSIX = process.platform !== "win32";
const T = { skip: POSIX ? false : "Unix sockets only" };

function tmpRoot() {
  // Short on purpose: sun_path is 104 bytes on macOS.
  return fs.mkdtempSync(path.join(os.tmpdir(), "ctl-"));
}

/** Send raw text, resolve the reply line (parsed) or the error code. */
function send(sockPath, text, { end = false } = {}) {
  return new Promise((resolve) => {
    const s = net.connect(sockPath);
    let buf = "";
    s.setEncoding("utf8");
    s.on("connect", () => { if (text !== null) s.write(text); if (end) s.end(); });
    s.on("data", (c) => { buf += c; });
    s.on("end", () => { try { resolve(JSON.parse(buf.split("\n")[0])); } catch { resolve({ raw: buf }); } });
    s.on("error", (e) => resolve({ errno: e.code }));
  });
}

/** Expect startCtlSocket to refuse; a handle it opens anyway (a broken guard) is closed, so the run cannot hang. */
async function refused(opts, re) {
  let h = null;
  let err = null;
  try { h = await ctl.startCtlSocket(opts); } catch (e) { err = e; }
  if (h) h.close();
  assert.ok(err, "expected startCtlSocket to refuse");
  if (typeof re === "string") assert.strictEqual(err.message, re); else assert.match(err.message, re);
}

async function withSocket(opts, fn) {
  const root = tmpRoot();
  const calls = [];
  const h = await ctl.startCtlSocket({
    cacheRoot: root,
    plain: false,
    onEnsure: async (args) => { calls.push(args); return opts.port === undefined ? 9444 : opts.port(args); },
    ...opts.start,
  });
  try { await fn({ root, h, calls }); } finally { h.close(); fs.rmSync(root, { recursive: true, force: true }); }
}

test("parseRequest: only {op:'ensure', dir, holdMinutes?}; holdMinutes 1-10, default 5", () => {
  assert.deepStrictEqual(ctl.parseRequest('{"op":"ensure","dir":"/p"}'), { ok: true, dir: "/p", holdMinutes: 5 });
  assert.deepStrictEqual(ctl.parseRequest('{"op":"ensure","dir":"/p","holdMinutes":1}'), { ok: true, dir: "/p", holdMinutes: 1 });
  assert.deepStrictEqual(ctl.parseRequest('{"op":"ensure","dir":"/p","holdMinutes":10}'), { ok: true, dir: "/p", holdMinutes: 10 });
  for (const bad of [
    "not json", "[]", "null", '"ensure"',
    '{"op":"launch","dir":"/p"}', '{"dir":"/p"}',
    '{"op":"ensure"}', '{"op":"ensure","dir":"rel/p"}', '{"op":"ensure","dir":5}',
    '{"op":"ensure","dir":"/p","holdMinutes":0}', '{"op":"ensure","dir":"/p","holdMinutes":0.5}',
    '{"op":"ensure","dir":"/p","holdMinutes":11}', '{"op":"ensure","dir":"/p","holdMinutes":"5"}',
    '{"op":"ensure","dir":"/p","holdMinutes":1e400}',
    '{"op":"ensure","dir":"/p","url":"https://x"}', '{"op":"ensure","dir":"/p","args":[]}',
  ]) {
    const r = ctl.parseRequest(bad);
    assert.strictEqual(r.ok, false, bad);
    assert.match(r.error, /^bad request: /, bad);
  }
});

test("folder 0700, socket 0600, at <cacheRoot>/ctl/<pid>.sock; close removes it", T, async () => {
  await withSocket({}, async ({ root, h }) => {
    assert.strictEqual(h.path, path.join(root, "ctl", `${process.pid}.sock`));
    assert.strictEqual(fs.lstatSync(path.join(root, "ctl")).mode & 0o777, 0o700);
    const st = fs.lstatSync(h.path);
    assert.ok(st.isSocket());
    assert.strictEqual(st.mode & 0o777, 0o600);
    h.close();
    assert.strictEqual(fs.existsSync(h.path), false, "close() unlinks the socket");
  });
});

test("an existing ctl folder with looser modes is tightened to 0700", T, async () => {
  const root = tmpRoot();
  try {
    fs.mkdirSync(path.join(root, "ctl"), { mode: 0o755 });
    fs.chmodSync(path.join(root, "ctl"), 0o755);
    const h = await ctl.startCtlSocket({ cacheRoot: root, plain: false, onEnsure: async () => 1 });
    try { assert.strictEqual(fs.lstatSync(path.join(root, "ctl")).mode & 0o777, 0o700); } finally { h.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the socket's own mode is enforced on connect (demonstrated: 000 → EACCES); 0600 → connects", T, async () => {
  if (process.getuid && process.getuid() === 0) return; // root ignores modes
  await withSocket({}, async ({ h }) => {
    fs.chmodSync(h.path, 0o000);
    const r = await send(h.path, '{"op":"ensure","dir":"/p"}\n');
    assert.strictEqual(r.errno, "EACCES");
    fs.chmodSync(h.path, 0o600);
    assert.deepStrictEqual(await send(h.path, '{"op":"ensure","dir":"/p"}\n'), { ok: true, cdpPort: 9444 });
  });
});

test("a ctl folder that is a symlink is refused; nothing is created through it", T, async () => {
  const root = tmpRoot();
  const elsewhere = tmpRoot();
  try {
    fs.symlinkSync(elsewhere, path.join(root, "ctl"));
    await refused({ cacheRoot: root, plain: false, onEnsure: async () => 1 }, /not a plain folder/);
    assert.deepStrictEqual(fs.readdirSync(elsewhere), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(elsewhere, { recursive: true, force: true }); }
});

/** A socket file left behind the crash way: a child of ours listens, then is SIGKILLed. */
async function staleSocketAt(p) {
  const { spawn } = require("node:child_process");
  const c = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(p)}, () => console.log("up"))`], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((r) => c.stdout.once("data", r));
  const exited = new Promise((r) => c.once("exit", r));
  c.kill("SIGKILL");
  await exited;
  assert.ok(fs.lstatSync(p).isSocket(), "precondition: the socket file outlived its server");
}

test("a stale socket of ours at our pid's path is replaced; a regular file or symlink there is refused (and kept)", T, async () => {
  const root = tmpRoot();
  try {
    const p = ctl.ctlSocketPath(root);
    fs.mkdirSync(path.dirname(p), { mode: 0o700 });
    await staleSocketAt(p);
    assert.strictEqual((await send(p, "x\n")).errno, "ECONNREFUSED", "precondition: nobody answers on it");
    const h = await ctl.startCtlSocket({ cacheRoot: root, plain: false, onEnsure: async () => 7 });
    try {
      assert.deepStrictEqual(await send(p, '{"op":"ensure","dir":"/p"}\n'), { ok: true, cdpPort: 7 }, "a new socket replaced it");
    } finally { h.close(); }
    for (const make of [(q) => fs.writeFileSync(q, "x"), (q) => fs.symlinkSync("/nonexistent-target", q)]) {
      make(p);
      await refused({ cacheRoot: root, plain: false, onEnsure: async () => 1 }, /not a stale socket of ours/);
      assert.ok(fs.lstatSync(p), "left in place");
      fs.unlinkSync(p);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("start sweeps sockets left by relays that are gone: <pid>.sock of a dead pid, a socket of ours, is removed; a live or EPERM pid, a regular file, a symlink and other names are kept", T, async () => {
  const { spawn } = require("node:child_process");
  const root = tmpRoot();
  const elsewhere = tmpRoot();
  const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" });
  let h = null;
  try {
    const dead = spawn(process.execPath, ["-e", ""]);
    await new Promise((r) => dead.once("exit", r));
    const dir = ctl.ctlDir(root);
    fs.mkdirSync(dir, { mode: 0o700 });
    const at = (name) => path.join(dir, name);
    const stale = async (name) => { const tmp = at("tmp.sock"); await staleSocketAt(tmp); fs.renameSync(tmp, at(name)); };
    await stale(`${dead.pid}.sock`); // a dead relay's: removed
    await stale(`${live.pid}.sock`); // a live process's: kept
    await stale("1.sock"); // launchd, another user's process: EPERM → kept
    await stale("abc.sock"); // not a pid name: kept
    const target = path.join(elsewhere, "t.sock");
    await staleSocketAt(target);
    // Two more pids nobody has (ESRCH), for names that must be kept anyway.
    const free = [];
    for (let p = dead.pid + 1; free.length < 2 && p < dead.pid + 500; p++) {
      try { process.kill(p, 0); } catch (e) { if (e.code === "ESRCH") free.push(p); }
    }
    assert.strictEqual(free.length, 2, "precondition: two unused pids");
    const linkName = `${free[0]}.sock`;
    const fileName = `${free[1]}.sock`;
    fs.symlinkSync(target, at(linkName)); // a symlink to a dead socket: never followed, kept
    fs.writeFileSync(at(fileName), "x"); // a regular file: kept
    const logs = [];
    h = await ctl.startCtlSocket({ cacheRoot: root, plain: false, onEnsure: async () => 1, log: (m) => logs.push(m) });
    const left = fs.readdirSync(dir).sort();
    assert.deepStrictEqual(left, [fileName, `${live.pid}.sock`, `${process.pid}.sock`, "1.sock", linkName, "abc.sock"].sort());
    assert.ok(fs.lstatSync(at(linkName)).isSymbolicLink());
    assert.ok(fs.lstatSync(target).isSocket(), "the symlink's target untouched");
    assert.ok(logs.some((m) => m.includes(`removed 1 left by relays that are gone (${dead.pid}.sock)`)), logs.join("\n"));
  } finally {
    if (h) h.close();
    live.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("plain-flags: no socket is opened (refused with the reason)", T, async () => {
  const root = tmpRoot();
  try {
    await refused({ cacheRoot: root, plain: true, onEnsure: async () => 1 }, ctl.PLAINFLAGS_REFUSAL);
    assert.strictEqual(fs.existsSync(path.join(root, "ctl")), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a path over the sun_path limit is refused before anything is created", T, async () => {
  const root = path.join(tmpRoot(), "x".repeat(100));
  try {
    await refused({ cacheRoot: root, plain: false, onEnsure: async () => 1 }, /over the 103-byte limit/);
    assert.strictEqual(fs.existsSync(root), false);
  } finally { fs.rmSync(path.dirname(root), { recursive: true, force: true }); }
});

test("requests: ensure gets only {dir, holdMinutes}; bad / oversize / unknown op are refused without calling onEnsure", T, async () => {
  await withSocket({}, async ({ h, calls }) => {
    assert.deepStrictEqual(await send(h.path, '{"op":"ensure","dir":"/p","holdMinutes":3}\n'), { ok: true, cdpPort: 9444 });
    assert.deepStrictEqual(calls, [{ dir: "/p", holdMinutes: 3 }]);
    assert.match((await send(h.path, '{"op":"exec","dir":"/p"}\n')).error, /only op is "ensure"/);
    assert.match((await send(h.path, `{"op":"ensure","dir":"/${"a".repeat(1100)}"}\n`)).error, /over 1024 bytes/);
    assert.match((await send(h.path, "x".repeat(2000))).error, /over 1024 bytes/, "no newline needed to be refused");
    assert.match((await send(h.path, '{"op":"ensure","dir":"/p","holdMinutes":60}\n')).error, /holdMinutes must be/);
    assert.strictEqual(calls.length, 1, "none of the refused requests reached onEnsure");
  });
});

test("an onEnsure error is the reply's error; a non-port result is refused", T, async () => {
  let mode = "throw";
  await withSocket({ port: () => { if (mode === "throw") throw new Error("launch failed: x"); return "9444"; } }, async ({ h }) => {
    assert.deepStrictEqual(await send(h.path, '{"op":"ensure","dir":"/p"}\n'), { ok: false, error: "launch failed: x" });
    mode = "string";
    assert.deepStrictEqual(await send(h.path, '{"op":"ensure","dir":"/p"}\n'), { ok: false, error: "no CDP port" });
  });
});

test("one ensure at a time: a second while the first runs gets busy", T, async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  await withSocket({ port: async () => { await gate; return 9555; } }, async ({ h }) => {
    const first = send(h.path, '{"op":"ensure","dir":"/p"}\n');
    await new Promise((r) => setTimeout(r, 100));
    const second = await Promise.race([send(h.path, '{"op":"ensure","dir":"/p"}\n'), new Promise((r) => setTimeout(() => r({ noReplyWithin: 2000 }), 2000))]);
    release();
    assert.deepStrictEqual(second, { ok: false, error: "busy" }, "answered at once, not queued behind the first");
    assert.deepStrictEqual(await first, { ok: true, cdpPort: 9555 });
    assert.deepStrictEqual(await send(h.path, '{"op":"ensure","dir":"/p"}\n'), { ok: true, cdpPort: 9555 }, "free again");
  });
});

test("close() is idempotent and leaves nothing at the path; a fresh start after it works", T, async () => {
  await withSocket({}, async ({ root, h }) => {
    h.close();
    h.close();
    assert.strictEqual(fs.existsSync(h.path), false);
    const h2 = await ctl.startCtlSocket({ cacheRoot: root, plain: false, onEnsure: async () => 4 });
    try { assert.deepStrictEqual(await send(h2.path, '{"op":"ensure","dir":"/p"}\n'), { ok: true, cdpPort: 4 }); } finally { h2.close(); }
  });
});

// Runs the REAL src/index.js main() — real RelayServer, real MCP stdio server,
// real spawnUpstream/getUpstream/ensureBrave/restart logic, real child
// processes — with only its external collaborators replaced:
//   - cdp-bridge.js   → a fake Brave (no browser is launched)
//   - pool-shared.js  → a claim in $HARNESS_DIR (no real profile, lock or reap);
//                       with $HARNESS_DIR/real-pool, the REAL module under the
//                       test's temp HOME (see below)
//   - meta-guard.js   → layers 2/3 are no-ops (no CDP endpoint to attach to);
//                       layer 1 (checkToolArgs) stays real
//   - scripts/patch-bdmcp-bundle.js → no-op (never write node_modules)
//   - scripts/patch-bdmcp-request-body.js → no-op that logs "HARNESS a76-patch <distDir>"
//   - scripts/patch-bdmcp-quiet-page.js → no-op that logs "HARNESS a1-patch <distDir>"
//   - scripts/patch-bdmcp-repin.js → no-op that logs "HARNESS r1-patch <distDir>"
// The upstream child is test/fixtures/mock-bdmcp-session.js via
// BROWSER_RELAY_UPSTREAM_PATH.
//
// SIGUSR2 simulates Brave dying (crash / user quit): the fake context emits
// "close" exactly as Playwright does, and $HARNESS_DIR/brave-alive changes.
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const SRC = path.resolve(__dirname, "..", "..", "src");
const SCRIPTS = path.resolve(__dirname, "..", "..", "scripts");
const dir = process.env.HARNESS_DIR;
const log = (m) => process.stderr.write(`HARNESS ${m}\n`);

// $HARNESS_DIR/reaper-tick-ms = N: the idle reaper's interval — the one
// index.js arms with Math.min(60000, idleMs) — fires every N ms instead, so a
// test can have a tick much shorter than the idle window, as in production
// (45 min window, 1 min tick). Other intervals are untouched.
(() => {
  let tickMs = null;
  try { tickMs = Number(fs.readFileSync(path.join(dir, "reaper-tick-ms"), "utf8")); } catch { return; }
  const idleMs = parseFloat(process.env.BROWSER_RELAY_IDLE_MINUTES) * 60_000;
  if (!(tickMs > 0) || !(idleMs > 0)) return;
  const want = Math.min(60_000, idleMs);
  const realSetInterval = global.setInterval;
  global.setInterval = (fn, ms, ...rest) => realSetInterval(fn, ms === want ? tickMs : ms, ...rest);
})();

// $HARNESS_DIR/ps-hang: the `ps` and `lsof -d cwd` children that name a
// hold's holders never report back — as when one is stuck in uninterruptible
// sleep — so the reaper's hard cap is all that ends the wait. Patched before
// src/reap-hold.js captures execFile. The CDP-client lsof is untouched.
if (fs.existsSync(path.join(dir, "ps-hang"))) {
  const cp = require("node:child_process");
  const realExecFile = cp.execFile;
  cp.execFile = (cmd, args, ...rest) => {
    if (cmd === "/bin/ps" || (Array.isArray(args) && args.includes("cwd"))) {
      fs.appendFileSync(path.join(dir, "ps-hung"), `${cmd}\n`);
      return { kill() {}, on() {} }; // never calls back
    }
    return realExecFile(cmd, args, ...rest);
  };
}

function stubModule(absPath, exports) {
  require.cache[absPath] = { id: absPath, filename: absPath, loaded: true, exports };
}

let braveSeq = 0;
let current = null;
// Every fake launch gets the SAME port (the "relaunch on the same port" case)
// but its own browser uuid — exactly like a real port-0 relaunch that
// happens to be handed the same number.
const FAKE_PORT = 10032;
// $HARNESS_DIR/brave-port = N: launches use port N instead — a real listener
// the test owns — and the relay process itself holds a TCP connection to it,
// as Playwright's CDP connection does (idle-reaper-cdp-clients.test.js).
const bravePort = () => { try { return Number(fs.readFileSync(path.join(dir, "brave-port"), "utf8")); } catch { return null; } };
function holdRelayCdpConnection(port, context) {
  const sock = require("node:net").connect(port, "127.0.0.1");
  sock.on("error", () => {});
  context.on("close", () => sock.destroy());
}
function fakeBrave(port, attached, wsEndpoint) {
  const id = `brave-${++braveSeq}`;
  wsEndpoint = wsEndpoint || `ws://127.0.0.1:${port}/devtools/browser/00000000-0000-0000-0000-${String(braveSeq).padStart(12, "0")}`;
  fs.writeFileSync(path.join(dir, "brave-alive"), id);
  fs.appendFileSync(path.join(dir, "brave-launches"), `${id} port=${port} attached=${attached}\n`);
  const browser = new EventEmitter();
  const context = new EventEmitter();
  context.browser = () => browser;
  context.close = async () => { context.emit("close"); };
  // $HARNESS_DIR/fake-pages = JSON array of URLs: the tabs this Brave has
  // (tabs_select needs some). Default: none. An entry may instead be
  // {url, secret, throws, hang, frameUrls}: its main frame's evaluate() (the
  // overlap reaper's secret-field probe) returns `secret`, throws, or never
  // settles; frameUrls adds child frames with those URLs.
  let pages = [];
  try {
    pages = JSON.parse(fs.readFileSync(path.join(dir, "fake-pages"), "utf8")).map((entry) => {
      const spec = typeof entry === "string" ? { url: entry } : entry;
      const evaluate = async () => {
        if (spec.hang) await new Promise(() => {});
        if (spec.throws) throw new Error("harness: frame unreadable");
        return !!spec.secret;
      };
      const frames = [{ url: () => spec.url, evaluate },
        ...(spec.frameUrls || []).map((fu) => ({ url: () => fu, evaluate: async () => false }))];
      return Object.assign(new EventEmitter(), {
        url: () => spec.url, isClosed: () => false, bringToFront: async () => {}, frames: () => frames,
      });
    });
  } catch { /* none */ }
  context.pages = () => pages;
  const handle = { context, cdpConnectUrl: `http://127.0.0.1:${port}`, port, wsEndpoint, id };
  if (attached) Object.assign(handle, { attached: true, browser });
  if (port === bravePort()) holdRelayCdpConnection(port, context);
  current = handle;
  // $HARNESS_DIR/die-on-launch = N: Brave launch N dies right after
  // ensureBrave() returns it — before the forwarded call reaches upstream —
  // and Playwright's close event lands only later.
  let dieOn = null;
  try { dieOn = Number(fs.readFileSync(path.join(dir, "die-on-launch"), "utf8")); } catch {}
  if (dieOn === braveSeq) {
    setImmediate(() => fs.writeFileSync(path.join(dir, "brave-alive"), "dead"));
    setTimeout(() => { context.emit("close"); log(`brave-died-late ${id}`); }, 400);
  }
  return handle;
}

const launchDelay = () => { try { return Number(fs.readFileSync(path.join(dir, "launch-delay-ms"), "utf8")); } catch { return 0; } };
stubModule(path.join(SRC, "cdp-bridge.js"), {
  launchBrave: async () => {
    const ms = launchDelay();
    if (ms) { log(`launch-started`); await new Promise((r) => setTimeout(r, ms)); }
    return fakeBrave(bravePort() || FAKE_PORT, false);
  },
  attachBrave: async ({ port, wsEndpoint }) => fakeBrave(port, true, wsEndpoint),
  closeBrave: async (h) => { if (h) { log(`brave-closed ${h.id}`); h.context.emit("close"); } },
  // $HARNESS_DIR/close-hard-hang: a hard close never settles (a wedged
  // renderer hanging context.close()); it still logs that it was asked.
  // $HARNESS_DIR/close-hard-delay-ms = N: a hard close takes N ms (logs
  // "close-hard-started" first), e.g. an idle close a tool call lands in.
  closeBraveHard: async (h) => {
    if (!h) return;
    let delay = 0;
    try { delay = Number(fs.readFileSync(path.join(dir, "close-hard-delay-ms"), "utf8")); } catch { /* none */ }
    if (delay > 0) { log(`close-hard-started ${h.id}`); await new Promise((r) => setTimeout(r, delay)); }
    log(`brave-closed ${h.id} hard`);
    if (fs.existsSync(path.join(dir, "close-hard-hang"))) await new Promise(() => {});
    h.context.emit("close");
  },
  testLaunchRequested: () => false,
  assertTestLaunchAllowed: () => {},
});

const realMetaGuard = require(path.join(SRC, "meta-guard.js"));
stubModule(path.join(SRC, "meta-guard.js"), {
  ...realMetaGuard,
  installMetaGuard: async ({ wsEndpoint }) => {
    log(`guard-installed ${wsEndpoint}`);
    return { alive: () => true, close: () => {}, recentlyBlocked: () => false };
  },
  installWatchdog: () => {},
});

// $HARNESS_DIR/real-pool: the REAL pool-shared.js — the kernel flock, the claim
// record, retry + session-clone fallback, clone GC, snapshots — on the profile
// dirs the test names in the relay's env (BROWSER_RELAY_POOL_DIR, HOME). Refused
// unless HOME is a temp dir and the pool dir is under it. Only what could reach
// beyond those dirs is replaced: reapOrphansFor (it signals processes) never
// runs, findAttachableBrave reads $HARNESS_DIR/attachable as above, and
// findBraveMainPid is null (no real Brave). braveRunsOnDir: see below.
const REAL_POOL = fs.existsSync(path.join(dir, "real-pool"));
// The lazy base release's "does a Brave run on this dir?": $HARNESS_DIR/brave-on-dir
// = "yes" (a Brave still runs on it) or "fail" (the process list could not be
// read); re-read on every call, each call logged as "HARNESS brave-on-dir <answer>".
function braveRunsOnDirAnswer(d, fallback) {
  let v = null;
  try { v = fs.readFileSync(path.join(dir, "brave-on-dir"), "utf8").trim(); } catch { /* none */ }
  const answer = v === "yes" ? true : v === "fail" ? null : fallback(d);
  log(`brave-on-dir ${answer}`);
  return answer;
}
if (REAL_POOL) {
  const os = require("node:os");
  const real = (p) => fs.realpathSync(p);
  const under = (c, parent) => { const rel = path.relative(parent, c); return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel); };
  const home = real(os.homedir());
  const poolDir = process.env.BROWSER_RELAY_POOL_DIR;
  if (!under(home, real(os.tmpdir())) || !poolDir || !under(path.resolve(poolDir), home)) {
    log(`real-pool refused: HOME ${home} must be under ${real(os.tmpdir())} and BROWSER_RELAY_POOL_DIR (${poolDir}) under HOME`);
    process.exit(1);
  }
  const realPool = require(path.join(SRC, "pool-shared.js"));
  stubModule(path.join(SRC, "pool-shared.js"), {
    ...realPool,
    claimSlotWithRetry: async (...a) => { log("claim"); return realPool.claimSlotWithRetry(...a); },
    reapOrphansFor: () => 0,
    findAttachableBrave: async () => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, "attachable"), "utf8")); } catch { return null; }
    },
    findBraveMainPid: () => null,
    braveRunsOnDir: (d) => braveRunsOnDirAnswer(d, (x) => realPool.braveRunsOnDir(x)),
  });
} else {
stubModule(path.join(SRC, "pool-shared.js"), {
  CONFIG: {
    poolDirs: [], standalone: true, cookieSourceProfile: null,
    cookieFreshnessWarnDays: 999, bravePath: "/fake/brave", proxyUrl: null,
  },
  PORT_BASE: 9333,
  PORT_SCAN_END: 9349,
  SNAPSHOT_FILES: [],
  // $HARNESS_DIR/clone-mode makes the claim an ephemeral session clone.
  // $HARNESS_DIR/plainflags: the claim is a dir under the plain-flags profiles
  // root (the only place that mode drives); with clone-mode too, a session
  // clone of it under the plain-flags clones root.
  claimSlotWithRetry: async () => (log("claim"), fs.existsSync(path.join(dir, "plainflags"))
    ? (fs.existsSync(path.join(dir, "clone-mode"))
      ? (fs.mkdirSync(path.join(dir, "cache", "session-clones-plainflags", "harness-p1"), { recursive: true }),
        { dir: path.join(dir, "cache", "session-clones-plainflags", "harness-p1"), lock: null, role: "default", release: () => {},
          cleanup: () => { log("pool-released"); }, ephemeral: true, baseDir: path.join(dir, "cache", "profiles-plainflags", "harness") })
      : (fs.mkdirSync(path.join(dir, "cache", "profiles-plainflags", "harness"), { recursive: true }),
        { dir: path.join(dir, "cache", "profiles-plainflags", "harness"), lock: null, role: "default",
          release: () => { log("pool-released"); }, ephemeral: false, baseDir: null }))
    : fs.existsSync(path.join(dir, "clone-mode"))
    ? { dir: path.join(dir, "clone"), lock: null, role: "default", release: () => {},
      cleanup: () => { log("pool-released"); }, ephemeral: true, baseDir: path.join(dir, "profile") }
    : { dir: path.join(dir, "profile"), lock: null, role: "default",
      release: () => { log("pool-released"); }, ephemeral: false, baseDir: null }),
  gcSessionClones: () => 0,
  // The project's base dir (index.js: the lazy base's home): the same dir the
  // claim above returns as the base (or as a clone's base).
  pickDirCandidates: () => [fs.existsSync(path.join(dir, "plainflags"))
    ? path.join(dir, "cache", "profiles-plainflags", "harness") : path.join(dir, "profile")],
  braveRunsOnDir: (d) => braveRunsOnDirAnswer(d, () => false),
  // Clone refresh: logs what ensureBrave passed; "refreshes" with a sentinel
  // snapshot time so a test can see it carried into the next launch.
  cloneRefreshMaxAgeMs: (env) => Number(env.BROWSER_RELAY_CLONE_REFRESH_HOURS || 12) * 3_600_000,
  refreshStaleClone: (o) => {
    log(`clone-refresh cloneDir=${o.cloneDir} baseDir=${o.baseDir} snapshotAt=${o.snapshotAt} maxAgeMs=${o.maxAgeMs}`);
    return { refreshed: true, reason: "refreshed", snapshotAt: 12345 };
  },
  findBraveMainPid: () => null,
  sessionClonesRoot: () => path.join(dir, "clones"),
  plainflagsProfilesRoot: () => path.join(dir, "cache", "profiles-plainflags"),
  userCacheRoot: () => path.join(dir, "cache"),
  cloneBelongsTo: () => false,
  // $HARNESS_DIR/attachable = {"pid":1,"port":N,"wsEndpoint":"ws://…"} makes
  // ensureBrave take the attach path.
  findAttachableBrave: async () => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, "attachable"), "utf8")); } catch { return null; }
  },
  reapOrphansFor: () => 0,
  findCookiesFile: () => null,
  checkCookieAgeDays: () => null,
  snapshotCookiesFrom: () => 0,
  snapshotDirsFrom: () => ({ copied: 0, total: 0, bytes: 0, elapsedMs: 0 }),
});
}

// $HARNESS_DIR/plainflags (with BROWSER_RELAY_PROFILE_MODE=plainflags in the
// relay's env): the plain-flags relay runs against the fake Brave. Its test
// fixture is in $HARNESS_DIR (no known accounts, an empty sign-in list, no
// asks — never the repo's plainflags-signin.json or ~/.claude-asks), its
// profiles root is $HARNESS_DIR/cache/profiles-plainflags, and the sign-in
// guard's CDP side (layer 2, the watchdog, the launch clear) is a no-op —
// there is no CDP endpoint to attach to. Layer 1 and the policy stay real.
if (fs.existsSync(path.join(dir, "plainflags"))) {
  const signinFile = path.join(dir, "plainflags-signin.json");
  fs.writeFileSync(signinFile, JSON.stringify({ accounts: [] }));
  const realMode = require(path.join(SRC, "plainflags-mode.js"));
  stubModule(path.join(SRC, "plainflags-mode.js"), {
    ...realMode,
    testFixture: () => ({ accounts: [], signinFile, asksDir: path.join(dir, "no-asks") }),
  });
  const realGuard = require(path.join(SRC, "plainflags-signin-guard.js"));
  stubModule(path.join(SRC, "plainflags-signin-guard.js"), {
    ...realGuard,
    installSigninGuard: async ({ wsEndpoint }) => {
      log(`signin-guard-installed ${wsEndpoint}`);
      return { alive: () => true, close: () => {}, recentlyBlocked: () => false, clearAccounts: async () => [], sweep: async () => [], stats: {} };
    },
    installSigninWatchdog: () => {},
  });
}

stubModule(path.join(SCRIPTS, "patch-bdmcp-bundle.js"), { applyPatch: () => ({ patched: true }) });
// $HARNESS_DIR/a76-unpatched: the A76 patch reports "not applied".
stubModule(path.join(SCRIPTS, "patch-bdmcp-request-body.js"), {
  applyPatch: (opts = {}) => {
    log(`a76-patch ${opts.distDir}`);
    if (fs.existsSync(path.join(dir, "a76-unpatched"))) return { patched: false, reason: "harness: forced unpatched" };
    return { patched: true };
  },
});

stubModule(path.join(SCRIPTS, "patch-bdmcp-quiet-page.js"), {
  applyPatch: (opts = {}) => { log(`a1-patch ${opts.distDir}`); return { patched: true }; },
});
stubModule(path.join(SCRIPTS, "patch-bdmcp-repin.js"), {
  applyPatch: (opts = {}) => { log(`r1-patch ${opts.distDir}`); return { patched: true }; },
});

// $HARNESS_DIR/lsof-bin = /abs/path: the relay's CDP-client check runs that
// binary instead of lsof — everything else in cdp-clients.js stays real (the
// relay resolves /usr/sbin/lsof absolutely on darwin, so PATH cannot do this).
let lsofBin = null;
try { lsofBin = fs.readFileSync(path.join(dir, "lsof-bin"), "utf8").trim(); } catch {}
if (lsofBin) {
  const realCdpClients = require(path.join(SRC, "cdp-clients.js"));
  stubModule(path.join(SRC, "cdp-clients.js"), {
    ...realCdpClients,
    listExternalCdpClients: (opts) => realCdpClients.listExternalCdpClients({ ...opts, _lsofPath: lsofBin }),
  });
}

// $HARNESS_DIR/ps-overlap = text: the overlap reaper's `ps -axww` returns that
// text (re-read on every call) — the real parser in src/overlap-reap.js runs
// on it; when it does not list this relay's own Brave, selfPid is reported as
// 5151 (the fake Brave's pid) unless $HARNESS_DIR/self-unknown exists.
// $HARNESS_DIR/ps-overlap-fail: that ps fails. Neither file: the real ps runs
// (and finds nothing under $HARNESS_DIR/cache).
// $HARNESS_DIR/frontmost-pid = N: the presence sampler sees pid N in front
// (re-read on every sample); "fail": lsappinfo fails. Absent: pid 1 (another app).
{
  const realOverlap = require(path.join(SRC, "overlap-reap.js"));
  const psFile = path.join(dir, "ps-overlap");
  const failFile = path.join(dir, "ps-overlap-fail");
  stubModule(path.join(SRC, "overlap-reap.js"), {
    ...realOverlap,
    otherRelayBraves: (opts) => {
      fs.appendFileSync(path.join(dir, "ps-overlap-calls"), "1\n");
      if (fs.existsSync(failFile)) {
        return realOverlap.otherRelayBraves({ ...opts, _execFile: (c, a, o, cb) => cb(Object.assign(new Error("harness ps failed"), { code: "EHARNESS" }), "", "") });
      }
      if (!fs.existsSync(psFile)) return realOverlap.otherRelayBraves(opts);
      return realOverlap.otherRelayBraves({ ...opts, _execFile: (c, a, o, cb) => cb(null, fs.readFileSync(psFile, "utf8"), "") })
        .then((r) => (r.ok && r.selfPid === null && !fs.existsSync(path.join(dir, "self-unknown")) ? { ...r, selfPid: 5151 } : r));
    },
    frontmostPid: (opts) => {
      let v = "1";
      try { v = fs.readFileSync(path.join(dir, "frontmost-pid"), "utf8").trim(); } catch { /* default */ }
      // Real output shapes (see test/idle-reaper-overlap.test.js LIST): `front`, then `info -only pid`.
      const answer = { front: "ASN:0x0-1b01b:\n", info: `"pid"=${v}\n`, list: "" };
      return realOverlap.frontmostPid({ ...opts, _execFile: (c, a, o, cb) => (v === "fail"
        ? cb(Object.assign(new Error("harness lsappinfo failed"), { code: "EHARNESS" }), "", "")
        : cb(null, answer[a[0]], "")) });
    },
  });
}

// $HARNESS_DIR/brave-versions = {"installed":"2.0","running":{"brave-1":"1.0"}}:
// what the relay's Brave-version check sees (src/brave-version.js), re-read on
// every check — the installed version, and per fake Brave id the version it
// runs (default: the installed one, as for a fresh launch). Each check is
// logged to $HARNESS_DIR/version-checks. Absent: the real check, which reads
// nothing for /fake/brave (no .app).
// $HARNESS_DIR/exit-wait-ms = N: the relaunch's wait for an attached Brave's
// pid to exit is N ms instead of 10 s (the real, signal-free wait otherwise);
// each wait logs "HARNESS exit-wait <pid> <gone>".
// $HARNESS_DIR/stuck-backoff-ms = N: the version relaunch's backoff on a pid
// that ignored a close is N ms instead of 10 min (re-read on every check).
{
  const realVersion = require(path.join(SRC, "brave-version.js"));
  const file = path.join(dir, "brave-versions");
  stubModule(path.join(SRC, "brave-version.js"), {
    ...realVersion,
    waitForPidExit: async (pid, o = {}) => {
      let ms = null;
      try { ms = Number(fs.readFileSync(path.join(dir, "exit-wait-ms"), "utf8")); } catch { /* real bound */ }
      const gone = await realVersion.waitForPidExit(pid, { ...o, ...(ms > 0 ? { timeoutMs: ms } : {}) });
      log(`exit-wait ${pid} ${gone}`);
      return gone;
    },
    versionStuckBackoffMs: () => {
      let ms = null;
      try { ms = Number(fs.readFileSync(path.join(dir, "stuck-backoff-ms"), "utf8")); } catch { /* real window */ }
      return ms > 0 ? ms : realVersion.versionStuckBackoffMs();
    },
    createVersionCheck: (o) => {
      const real = realVersion.createVersionCheck(o);
      return {
        check: (args) => {
          let v;
          try { v = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return real.check(args); }
          const id = args.handle ? args.handle.id : null;
          fs.appendFileSync(path.join(dir, "version-checks"), `${id || "none"}\n`);
          const running = id ? ((v.running && v.running[id]) || v.installed) : null;
          return { installed: v.installed, running, mismatch: !!(v.installed && running && v.installed !== running), frameworkPresent: null };
        },
      };
    },
  });
}

// $HARNESS_DIR/ctl-minute-ms = N: a control-socket ensure's holdMinutes are
// N ms each instead of a minute (re-read on every ensure). The socket itself,
// its request checks and the relay's ensure path stay real.
{
  const realCtl = require(path.join(SRC, "ctl-socket.js"));
  stubModule(path.join(SRC, "ctl-socket.js"), {
    ...realCtl,
    holdMs: (m) => {
      let ms = null;
      try { ms = Number(fs.readFileSync(path.join(dir, "ctl-minute-ms"), "utf8")); } catch { /* a real minute */ }
      return ms > 0 ? m * ms : realCtl.holdMs(m);
    },
  });
}

// The default relay's secret-on-page lock (src/default-lock.js), re-read on
// every probe: $HARNESS_DIR/force-locked → the probe reports locked (reason
// "harness: forced"); $HARNESS_DIR/lock-delay-ms = N → each probe takes N ms
// longer (logs "HARNESS lock-probe-started"). Neither file: the real probe.
// The policy's own use of the probe (before / after a tool call) sees the same.
{
  const realDefaultLock = require(path.join(SRC, "default-lock.js"));
  stubModule(path.join(SRC, "default-lock.js"), {
    ...realDefaultLock,
    createDefaultLockPolicy: (o) => {
      const p = realDefaultLock.createDefaultLockPolicy(o);
      const realProbe = p.lock.probe;
      p.lock.probe = async (...args) => {
        let ms = 0;
        try { ms = Number(fs.readFileSync(path.join(dir, "lock-delay-ms"), "utf8")); } catch { /* no delay */ }
        if (ms > 0) { log("lock-probe-started"); await new Promise((r) => setTimeout(r, ms)); }
        if (fs.existsSync(path.join(dir, "force-locked"))) return { locked: true, reason: "harness: forced" };
        return realProbe(...args);
      };
      return p;
    },
  });
}

function killCurrentBrave() {
  const h = current;
  fs.writeFileSync(path.join(dir, "brave-alive"), "dead");
  if (h) h.context.emit("close");
  log(`brave-killed ${h ? h.id : "none"}`);
}
process.on("SIGUSR2", killCurrentBrave);

// Test-only own-tool with the shape of tabs_new / tabs_select: it passes
// ensureBrave(), does browser work during which Brave dies, THEN reaches the
// upstream via globalThis.__relayUpstream — so the upstream child is spawned
// while no Brave is live and its first call hits the dead one.
const ownIndex = require(path.join(SRC, "own-tools", "index.js"));
// An own-tool reaching upstream through __relayUpstream after its browser work
// (tabs_new / tabs_select re-pin upstream that way).
const { pinUpstream } = require(path.join(SRC, "own-tools", "_upstream-sync.js"));
ownIndex.tools.push({
  name: "harness_die_then_propagate",
  description: "test only",
  inputSchema: { type: "object" },
  handler: async () => {
    killCurrentBrave();
    await new Promise((r) => setTimeout(r, 20));
    const res = await pinUpstream("TARGET-OF-A-DEAD-BRAVE");
    return { content: [{ type: "text", text: JSON.stringify(res) }] };
  },
});

require(path.join(SRC, "index.js")).main().catch((e) => {
  log(`main failed: ${e.stack}`);
  process.exit(1);
});

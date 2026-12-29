#!/usr/bin/env node
/**
 * launch-project-isolated.js — per-project Brave profile wrapper for browser-mcp-relay.
 *
 * Problem it solves: the relay defaults to STANDALONE mode (one shared
 * `.browser-data` profile), so every project's Claude session drives the SAME
 * Brave window — tabs from different projects pile together.
 *
 * What this does: derives a STABLE {slot, dir} per project from CLAUDE_PROJECT_DIR
 * (fallback: cwd), persisted in a registry, and sets BROWSER_RELAY_POOL_DIR +
 * BROWSER_RELAY_POOL_SLOT before launching the relay. Result: each project gets
 * its own isolated Brave profile (own tabs + own logins/cookies), automatically,
 * with zero per-project config. New projects self-register on first launch.
 *
 * Wire-up: point the global MCP registration at this file instead of src/index.js:
 *   "browser-mcp-relay": { "command": "node",
 *     "args": ["/Users/trevor/Documents/browser-mcp-relay/launch-project-isolated.js"] }
 *
 * Notes:
 * - The slot is a LABEL (banner + registry) only. It no longer selects a CDP
 *   port: since spec v4 §1b the relay launches Brave with
 *   --remote-debugging-port=0 and reads the OS-assigned port back from
 *   <profile>/DevToolsActivePort (also published as `cdpPort` in
 *   <profile>/.mcp-relay-status.json). Pre-change relays still put their
 *   Braves on 9333..9349 (slot N → 9333+N-1).
 *   The 13th+ project wraps onto an existing slot label (logged as a warning).
 * - Registry: ~/Library/Caches/browser-mcp-relay/project-registry.json —
 *   written tmp+rename, and never after a failed parse (a mid-write read used
 *   to come back as {} and the write-back wiped every entry).
 * - Profiles: ~/Library/Caches/browser-mcp-relay/profiles/<project-slug>/
 * - Temp-path projects (a session started in /tmp, /private/var/folders, a
 *   Claude scratchpad) are NOT registered: they get a fresh ephemeral profile
 *   under session-clones/, removed at exit.
 * - Effect is per relay launch (next session per project). A project's first
 *   launch under this wrapper starts a FRESH Brave profile → one-time re-login.
 * - Plain-flags mode (spec v8 §5.6 (4); BROWSER_RELAY_PROFILE_MODE=plainflags in
 *   the PROCESS env — the `browser-mcp-relay-plainflags` MCP entry's env — never
 *   a local-config.json key, which is ignored and logged): the profile is
 *   ~/Library/Caches/browser-mcp-relay/profiles-plainflags/<project-slug>/ — a
 *   separate root, NEVER written into the registry and never seeded from a
 *   logged-in profile; a temp-path project gets an ephemeral dir under
 *   session-clones-plainflags/. The relay itself refuses any other pool dir in
 *   that mode (src/plainflags-mode.js folderRefusal).
 * - Lazy start (default mode; ask as-ops/ask-gnfh6o): this process becomes
 *   relay-stub.py (execve, same pid) and the relay starts at the first tool
 *   call — docs/REFERENCE.md "When the relay starts (lazy start)".
 *   BROWSER_RELAY_LAZY_START=0 (process env) starts it now, as before.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const RELAY_ENTRY = path.join(__dirname, "src", "index.js");
// 12 slot labels (pre-change relays mapped them to ports 9333..9344).
const MAX_SLOTS = 12;

const proj = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const slug = (path.basename(proj).replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase()) || "default";

const cacheRoot = path.join(os.homedir(), "Library", "Caches", "browser-mcp-relay");
const profilesRoot = path.join(cacheRoot, "profiles");
const regPath = path.join(cacheRoot, "project-registry.json");

// The profile mode, from the process env only (spec v8 §5.6 (13)).
const plainflagsMode = require(path.join(__dirname, "src", "plainflags-mode.js"));
{
  const problem = plainflagsMode.modeProblem(process.env);
  if (problem) { process.stderr.write(`${problem}\n`); process.exit(1); }
}
const profileMode = plainflagsMode.profileMode(process.env);

// The test hook is refused BEFORE this wrapper writes anything (Phase 1 review:
// with a real HOME it registered the project and created its profile dir, and
// only then did the relay refuse).
{
  const { testLaunchRequested, assertTestLaunchAllowed } = require(path.join(__dirname, "src", "cdp-bridge.js"));
  if (testLaunchRequested()) {
    try { assertTestLaunchAllowed(); } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(1); }
  }
}

// Lazy start (ask as-ops/ask-gnfh6o): the default relay replaces this process
// with relay-stub.py (same pid, same stdio), which answers the MCP handshake
// from default-tools.json and starts the real relay — this file again, with
// BROWSER_RELAY_LAZY_START=0 — on the session's first tool call. An idle session
// then holds a ~8 MB Python stub instead of a ~60 MB relay. After the mode and
// test-hook refusals above, before anything is written (registry, profile dir).
// Not for the plain-flags relay (plainflags-stub.py is its stand-in). Falls back
// to starting the relay now when any piece is missing, Python does not run, or execve fails.
{
  const v = String(process.env.BROWSER_RELAY_LAZY_START ?? "").trim().toLowerCase();
  const off = v === "0" || v === "false" || v === "off";
  const [major, minor] = process.versions.node.split(".").map(Number);
  // Before Node 26.1 a failed execve aborts the process instead of throwing.
  const execveSafe = typeof process.execve === "function" && (major > 26 || (major === 26 && minor >= 1));
  if (!off && profileMode !== plainflagsMode.PLAINFLAGS && execveSafe) {
    const PY = "/usr/bin/python3";
    const STUB = path.join(__dirname, "relay-stub.py");
    try {
      fs.accessSync(PY, fs.constants.X_OK);
      // /usr/bin/python3 is a shim that exists without the Command Line Tools: prove it runs (~30 ms), no stdio.
      const probe = require("node:child_process").spawnSync(PY, ["-c", ""], { stdio: "ignore", timeout: 10000 });
      if (probe.status !== 0) throw new Error(`${PY} -c '' did not run (status ${probe.status}${probe.error ? `, ${probe.error.code}` : ""})`);
      fs.accessSync(path.join(__dirname, "plainflags-stub.py"), fs.constants.R_OK);
      fs.accessSync(STUB, fs.constants.R_OK);
      const s = JSON.parse(fs.readFileSync(path.join(__dirname, "default-tools.json"), "utf8"));
      if (!s || !s.protocol || !Array.isArray(s.protocol.supported) || !s.initialize || !s.toolsList ||
          !Array.isArray(s.toolsList.tools) || !s.otherMethods) throw new Error("default-tools.json has the wrong shape");
      // fs.writeSync, not process.stderr: leave fd 2's flags as Node found them.
      process.execve(PY, [PY, STUB], { ...process.env, BROWSER_RELAY_STUB_NODE: process.execPath });
    } catch (e) {
      fs.writeSync(2, `[relay-wrapper] lazy start unavailable (${e.code || e.message}) — starting the relay now\n`);
    }
  }
}

/** {} when there is no registry yet; null when it exists but did not parse —
 *  the caller must then NOT write it back. */
function readRegistry() {
  let text;
  try { text = fs.readFileSync(regPath, "utf8"); } catch (e) {
    if (e.code === "ENOENT") return {};
    return null;
  }
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}
function writeRegistry(reg) {
  try {
    fs.mkdirSync(cacheRoot, { recursive: true });
    const tmp = `${regPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
    fs.renameSync(tmp, regPath);
  } catch (e) {
    process.stderr.write(`[relay-wrapper] WARN could not persist registry: ${e.message}\n`);
  }
}

/** A project rooted in a temp dir (a session started in /tmp, a scratchpad,
 *  a test's mkdtemp) — never registered, never given a persistent profile.
 *  Anything inside the home dir is a real project. */
function isTempProject(p) {
  const real = (q) => { try { return fs.realpathSync(q); } catch { return q; } };
  const r = real(p) + path.sep;
  if (r.startsWith(real(os.homedir()) + path.sep)) return false;
  const roots = ["/private/tmp/", "/tmp/", "/private/var/folders/", "/var/folders/", real(os.tmpdir()) + path.sep];
  return roots.some((root) => r.startsWith(root));
}

let slot;
let dir;
if (profileMode === plainflagsMode.PLAINFLAGS) {
  // Never the registered profile, never the registry (spec v8 §5.6 (4)).
  if (isTempProject(proj)) {
    dir = path.join(cacheRoot, plainflagsMode.CLONES_DIRNAME, `${slug}-p${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    process.env.BROWSER_RELAY_EPHEMERAL_POOL_DIR = "1";
    process.stderr.write(`[relay-wrapper] project=${slug} PLAIN-FLAGS, temp path — ephemeral unseeded profile dir=${dir}\n`);
  } else {
    dir = path.join(cacheRoot, plainflagsMode.PROFILES_DIRNAME, slug);
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    process.stderr.write(`[relay-wrapper] project=${slug} PLAIN-FLAGS — separate unseeded profile (not registered) dir=${dir}\n`);
  }
} else if (isTempProject(proj)) {
  // Unregistered ephemeral profile, named like a session clone so a crashed
  // relay's leftover is GC'd like one; the relay removes it at exit.
  dir = path.join(cacheRoot, "session-clones", `${slug}-p${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  process.env.BROWSER_RELAY_EPHEMERAL_POOL_DIR = "1";
  process.stderr.write(`[relay-wrapper] project=${slug} is a temp path — ephemeral unregistered profile dir=${dir}\n`);
} else {
  const reg = readRegistry();
  if (reg === null) {
    process.stderr.write(`[relay-wrapper] WARN ${regPath} did not parse — not writing it back; using the profile dir by slug\n`);
    slot = 1;
    dir = path.join(profilesRoot, slug);
  } else {
    if (!reg[proj]) {
      const used = new Set(Object.values(reg).map((r) => r.slot));
      let s = 1;
      while (used.has(s) && s <= MAX_SLOTS) s++;
      let wrapped = false;
      if (s > MAX_SLOTS) { s = (Object.keys(reg).length % MAX_SLOTS) + 1; wrapped = true; }
      reg[proj] = { slot: s, slug, dir: path.join(profilesRoot, slug), assignedAt: new Date().toISOString() };
      if (wrapped) process.stderr.write(`[relay-wrapper] WARN >${MAX_SLOTS} projects — slot label ${s} reused for ${slug}\n`);
      writeRegistry(reg);
    }
    ({ slot, dir } = reg[proj]);
  }
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  process.env.BROWSER_RELAY_POOL_SLOT = String(slot);
}

process.env.BROWSER_RELAY_POOL_DIR = dir;
// port=auto: Brave's CDP port is OS-assigned; the relay prints it on its
// "Brave ready (port=…)" line and writes it to <dir>/.mcp-relay-status.json.
process.stderr.write(`[relay-wrapper] project=${slug} slot=${slot ?? "-"} port=auto dir=${dir}\n`);

// env is set; invoke the real relay (it reads these on load)
require(RELAY_ENTRY).main().catch((e) => {
  process.stderr.write(`[relay-wrapper] fatal: ${e.stack || e.message}\n`);
  process.exit(1);
});

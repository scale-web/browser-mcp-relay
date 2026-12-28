// test/helpers/plainflags-live.js — what the REAL plain-flags relay answers to
// `initialize` and `tools/list`, in the shape of plainflags-tools.json (the
// file plainflags-stub.py answers the handshake from). Used by
// scripts/gen-plainflags-tools.js (writes the file) and
// test/plainflags-stub-drift.test.js (fails when the file is stale).
//
// Harness only (temp HOME). No Brave starts: neither request needs one — the
// relay asks only its upstream child for the catalog.

const fs = require("node:fs");
const path = require("node:path");
const types = require("@modelcontextprotocol/sdk/types.js");
const { REPO, homeTmp } = require("./isolation.js");
const { startRelay } = require("./mcp.js");

const TOOLS_FILE = path.join(REPO, "plainflags-tools.json");
// The default relay's file (relay-stub.py, ask as-ops/ask-gnfh6o): same shape.
const DEFAULT_TOOLS_FILE = path.join(REPO, "default-tools.json");
// Methods a client may send without meaning to use a tool (Claude Code 2.1.296
// opens every server with `server/discover`, before initialize). The relay's
// replies are recorded; the stub answers a "Method not found" one itself, so
// none of these starts the relay.
const PROBE_METHODS = Object.freeze([
  "server/discover", "resources/list", "resources/templates/list", "prompts/list", "logging/setLevel", "completion/complete",
]);
// Upstream puts the relay's os.tmpdir() into two schema defaults (screenshot
// outputPath). The file holds this token instead — the stub puts back its own
// env's value, computed as Node does — so the file is the same on every machine.
const TMPDIR_TOKEN = "${os.tmpdir()}";

function tokenizeTmpdir(v, tmp) {
  if (typeof v === "string") return v === tmp ? TMPDIR_TOKEN : v;
  if (Array.isArray(v)) return v.map((x) => tokenizeTmpdir(x, tmp));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, tokenizeTmpdir(x, tmp)]));
  return v;
}

/** The parts of the file that must equal the live relay (everything but the note). */
function comparable(file) {
  return { protocol: file.protocol, initialize: file.initialize, toolsList: file.toolsList, otherMethods: file.otherMethods };
}

/** The relay's raw reply ({error} or {result}) to each probe method. */
function probe(r) {
  return new Promise((resolve, reject) => {
    const want = new Map(PROBE_METHODS.map((m, i) => [`probe-${i}`, m]));
    const got = {};
    let buf = "";
    const t = setTimeout(() => { r.child.stdout.off("data", onData); reject(new Error(`no reply to ${[...want.values()].join(", ")}`)); }, 30000);
    function onData(c) {
      buf += c;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const m = want.get(msg.id);
        if (!m) continue;
        want.delete(msg.id);
        got[m] = "error" in msg ? { error: msg.error } : { result: msg.result };
      }
      if (want.size === 0) {
        clearTimeout(t);
        r.child.stdout.off("data", onData);
        resolve(Object.fromEntries(PROBE_METHODS.map((m) => [m, got[m]])));
      }
    }
    r.child.stdout.on("data", onData);
    for (const [id, method] of want) r.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }) + "\n");
  });
}

/** @param {"plainflags"|"default"} [relay="plainflags"] which relay to capture */
async function captureLive(relay = "plainflags") {
  const home = homeTmp("pf-tools-");
  const env = {
    HOME: home,
    CLAUDE_PROJECT_DIR: path.join(home, "proj-pf-tools"),
    BROWSER_RELAY_TEST_LAUNCH: "1",
    BROWSER_HEADLESS_ENABLE: "true",
    TELEMETRY_ENABLE: "false",
    BROWSER_RELAY_LAZY_START: "0", // the relay itself, never its stub
  };
  if (relay === "default") {
    env.BROWSER_RELAY_PROFILE_MODE = "default";
  } else {
    // The sign-in list and the ask store under the temp HOME (never the repo's
    // plainflags-signin.json); the known accounts stay the real list.
    const signin = path.join(home, "plainflags-signin.json");
    fs.writeFileSync(signin, JSON.stringify({ accounts: [] }));
    const fixture = path.join(home, "fixture.json");
    fs.writeFileSync(fixture, JSON.stringify({ signinFile: signin, asksDir: path.join(home, "no-asks") }));
    env.BROWSER_RELAY_PROFILE_MODE = "plainflags";
    env.BROWSER_RELAY_TEST_PLAINFLAGS_FIXTURE = fixture;
  }
  const r = await startRelay({ env, realUpstream: true });
  try {
    const toolsList = await r.request("tools/list", {}, 60000);
    const otherMethods = await probe(r);
    const { protocolVersion, ...initialize } = r.init; // negotiated per client: the stub does that itself
    return {
      // The relay's MCP SDK: an offered version it supports is echoed, any other gets `latest`.
      protocol: { latest: types.LATEST_PROTOCOL_VERSION, supported: [...types.SUPPORTED_PROTOCOL_VERSIONS] },
      initialize,
      // The relay inherits this process's TMPDIR, so its os.tmpdir() is ours.
      toolsList: tokenizeTmpdir(toolsList, require("node:os").tmpdir()),
      otherMethods,
    };
  } finally {
    await r.stop();
  }
}

module.exports = { captureLive, comparable, TOOLS_FILE, DEFAULT_TOOLS_FILE, TMPDIR_TOKEN, PROBE_METHODS };

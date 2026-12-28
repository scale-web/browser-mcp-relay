// relay-stub-drift.test.js — default-tools.json (what relay-stub.py answers the
// handshake with before the default relay starts) must equal what the REAL
// default relay answers now, so a relay or upstream change cannot leave the
// stub stale. Harness only (it starts the real relay and its upstream; no Brave).

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const { isolated, SKIP_MSG } = require("./helpers/isolation.js");
const { captureLive, comparable, DEFAULT_TOOLS_FILE } = require("./helpers/plainflags-live.js");

test("default-tools.json equals the live default relay's initialize + tools/list", { skip: !isolated() ? SKIP_MSG : false, timeout: 120000 }, async () => {
  const live = await captureLive("default");
  const file = JSON.parse(fs.readFileSync(DEFAULT_TOOLS_FILE, "utf8"));
  assert.deepStrictEqual(comparable(file), live,
    "default-tools.json is stale — regenerate it with `node scripts/gen-plainflags-tools.js --relay default` (from a copy, as the harness runs) and commit it");
});

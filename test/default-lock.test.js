// default-lock.test.js — the DEFAULT relay's lock (register A77; ruling
// as-ops/ask-a2ggu5 rev 2, "Lock, except session-filled values"): the lock
// module in mode "default" and src/default-lock.js through a real
// RelayServer, against a fake page model whose reader runs the REAL in-page
// probe (secretProbe) on a minimal fake DOM — so the exception is exercised
// from the tool's args to the probe's hash check. The real-Brave tests are
// the "A77" ones in test/isolated-plainflags.test.js.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { createLock, createSessionFills, secretProbe, DEFAULT_LOCK_TEXT, LOCK_TEXT, urlShape } = require("../src/plainflags-lock.js");
const { createDefaultLockPolicy, screenshotFiles, RECOVERY_HINT, RECOVERY_AFTER_MS } = require("../src/default-lock.js");
const { RelayServer } = require("../src/relay-server.js");
const requestBodyFilter = require("../src/request-body-filter.js");
const sync = require("../src/own-tools/_upstream-sync.js");

const PASSWORD = "Fixture-Pa55word-Zq9";
const TYPED = "Trevor-Typed-Secret-77";

// ── a fake DOM the real probe runs on ───────────────────────────────────────

function input(attrs, value = "") {
  const a = { ...attrs };
  return { tagName: "INPUT", type: (a.type || "text").toLowerCase(), value, maxLength: a.maxlength ? Number(a.maxlength) : -1,
    getAttribute: (k) => (k in a ? a[k] : null), previousElementSibling: null, nextElementSibling: null, shadowRoot: null, parentElement: { id: "root" } };
}
function docOf(els) { return { querySelectorAll: (sel) => (sel === "*" ? els.filter((e) => e.shadowRoot) : els.filter((e) => !e.host)) }; }
function runProbe(doc, allow) {
  const saved = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle, mem: globalThis.__relayLockSeen };
  globalThis.document = doc;
  globalThis.__relayLockSeen = undefined;
  globalThis.getComputedStyle = () => ({ webkitTextSecurity: "none", getPropertyValue: () => "none" });
  try { return secretProbe(allow); } finally { globalThis.document = saved.document; globalThis.getComputedStyle = saved.getComputedStyle; globalThis.__relayLockSeen = saved.mem; }
}

/** A browser of tabs, each a fake DOM; its reader runs the real probe with the lock's `allow`. */
function fakeBrowser() {
  const tabs = new Map(); // key → { url, els }
  const reads = [];
  return {
    tabs,
    reads,
    add(key, url, els) { tabs.set(key, { url, els }); return els; },
    readTabs: async (ctx, { allow } = {}) => {
      reads.push(allow);
      return { tabs: [...tabs].map(([key, t]) => ({ key, url: t.url, frames: [{ url: t.url, result: runProbe(docOf(t.els), allow) }] })) };
    },
  };
}

// ── the in-page hash ────────────────────────────────────────────────────────

test("A77: the probe's in-page SHA-256 equals Node's for ASCII, long (multi-block) and non-ASCII values — so an exact session value matches", () => {
  const salt = crypto.randomBytes(16).toString("hex");
  const values = ["a", "x".repeat(23), "y".repeat(24), "z".repeat(55 - 32), "w".repeat(64), "v".repeat(200), PASSWORD, "pässwörd-日本語-🔑", "\ud800lone"];
  for (const v of values) {
    const d = crypto.createHash("sha256").update(salt + v, "utf8").digest("hex");
    const el = input({ type: "password" }, v);
    assert.deepStrictEqual(runProbe(docOf([el]), { salt, digests: [d] }), { seen: 1, filled: 0, own: 1 }, JSON.stringify(v));
  }
});

test("A77 exception: a secret field holding EXACTLY a session-filled value is not counted as filled; a different, a longer and a shorter value are", () => {
  const fills = createSessionFills();
  fills.record(PASSWORD);
  const allow = fills.allow();
  assert.ok(!JSON.stringify(allow).includes(PASSWORD), "digests only");
  const count = (v) => runProbe(docOf([input({ type: "password" }, v)]), allow);
  assert.deepStrictEqual(count(PASSWORD), { seen: 1, filled: 0, own: 1 });
  assert.deepStrictEqual(count(TYPED), { seen: 1, filled: 1, own: 0 });
  assert.deepStrictEqual(count(PASSWORD + "x"), { seen: 1, filled: 1, own: 0 }, "a value that STARTS with the session's");
  assert.deepStrictEqual(count(PASSWORD.slice(0, 5)), { seen: 1, filled: 1, own: 0 }, "a prefix of the session's value");
  assert.deepStrictEqual(runProbe(docOf([input({ type: "password" }, PASSWORD)]), null), { seen: 1, filled: 1 }, "no allow (plain-flags): counted as before");
});

test("A77 session fills: the last 50 only, each forgotten 30 min after it was filled; a re-fill refreshes it; empty and short (< 6 characters) values are not recorded", () => {
  let t = 0;
  const fills = createSessionFills({ now: () => t });
  assert.strictEqual(fills.allow(), null);
  fills.record("");
  fills.record(undefined);
  fills.record("12345"); // fix 2: 5 characters
  fills.record("🔑🔑🔑🔑🔑"); // 5 characters (10 UTF-16 units)
  assert.strictEqual(fills.size(), 0);
  fills.record("first-value");
  for (let i = 0; i < 49; i++) fills.record(`value-${i}`);
  assert.strictEqual(fills.size(), 50);
  const has = (v) => { const a = fills.allow(); return !!a && a.digests.includes(crypto.createHash("sha256").update(a.salt + v, "utf8").digest("hex")); };
  assert.ok(has("first-value"));
  fills.record("value-50"); // the 51st
  assert.ok(!has("first-value"), "past 50, the oldest is forgotten");
  assert.ok(has("value-0") && has("value-50"));
  t = 29 * 60 * 1000;
  fills.record("value-0"); // refreshed
  t = 30 * 60 * 1000;
  assert.ok(!has("value-1"), "30 min after it was filled: forgotten");
  assert.ok(has("value-0"), "re-filled at 29 min: still remembered");
  t = 59 * 60 * 1000 + 1;
  assert.strictEqual(fills.allow(), null, "all forgotten");
  fills.record("123456");
  assert.ok(has("123456"), "6 characters: recorded");
});

// ── the lock in default mode ────────────────────────────────────────────────

function defaultLock(b, extra = {}) {
  const notices = [];
  const logs = [];
  const fills = createSessionFills(extra.fills || {});
  const lock = createLock({ getContext: () => ({}), accounts: extra.accounts, mode: "default", sessionFills: fills, readTabs: b.readTabs, notice: (n) => notices.push(n), log: (m) => logs.push(m) });
  return { lock, fills, notices, logs };
}

test("A77 default lock: a typed password locks, a session-filled one does not, past 30 min it does; the value never reaches status, notices or logs", async () => {
  let t = 0;
  const b = fakeBrowser();
  const [pw] = b.add("A", "https://bank.example/login", [input({ type: "password", id: "pw" })]);
  const { lock, fills, notices, logs } = defaultLock(b, { fills: { now: () => t } });
  assert.strictEqual((await lock.probe()).locked, false, "an empty field");
  fills.record(PASSWORD);
  pw.value = PASSWORD; // the session's fill
  const st = await lock.probe();
  assert.deepStrictEqual([st.locked, st.sessionFilled, st.filled], [false, 1, 0]);
  pw.value = TYPED; // Trevor types over it
  const st2 = await lock.probe();
  assert.strictEqual(st2.locked, true);
  assert.match(st2.reason, /this session did not fill/);
  pw.value = PASSWORD;
  assert.strictEqual((await lock.probe()).locked, false);
  t = 30 * 60 * 1000;
  assert.strictEqual((await lock.probe()).locked, true, "the session's value is forgotten after 30 min");
  pw.value = "";
  assert.strictEqual((await lock.probe()).locked, false, "clearing unlocks");
  const everything = JSON.stringify([notices, logs, lock.status(), st, st2]);
  for (const v of [PASSWORD, TYPED]) assert.ok(!everything.includes(v), `${v} leaked: ${everything}`);
  assert.ok(notices.some((n) => /^\[browser-mcp-relay\] LOCKED — /.test(n)) && notices.some((n) => /UNLOCKED — no typed password/.test(n)), notices.join(" | "));
  assert.strictEqual(lock.LOCK_TEXT, DEFAULT_LOCK_TEXT);
});

test("A77 default lock: NO sign-in-URL rule — a known account's sign-in page (top or frame) does not lock by URL; an empty password field or a checkbox named password never locks", async () => {
  const ACCOUNTS = [{ name: "fixturebank", loginMatchers: [{ host: "login.fixturebank.test", signInPage: true }], cookieOrigins: [], sessionCookies: [] }];
  const b = fakeBrowser();
  b.add("A", "https://login.fixturebank.test/signin", [input({ type: "password" }), input({ type: "checkbox", name: "remember_password" }, "on")]);
  const { lock } = defaultLock(b, { accounts: ACCOUNTS });
  assert.strictEqual((await lock.probe()).locked, false);
  // the plain-flags lock on the same browser still locks by URL (rule 2 unchanged)
  const plain = createLock({ getContext: () => ({}), accounts: ACCOUNTS, readTabs: b.readTabs });
  assert.strictEqual((await plain.probe()).locked, true);
  // rule 3's sign-in-FRAME clause is a URL rule too: off in default mode
  const frames = { tabs: [{ key: "F", url: "https://f.example/", frames: [{ url: "https://f.example/", result: { seen: 0, filled: 0 } }, { url: "https://login.fixturebank.test/embed", result: null }] }] };
  const d = createLock({ getContext: () => ({}), accounts: ACCOUNTS, mode: "default", readTabs: async () => frames });
  assert.strictEqual((await d.probe()).locked, false);
  const p = createLock({ getContext: () => ({}), accounts: ACCOUNTS, readTabs: async () => frames });
  assert.strictEqual((await p.probe()).locked, true, "plain-flags: an unreadable frame beside a sign-in frame still locks");
});

test("A77 plain-flags unchanged: its text, its PLAIN-FLAGS notices, no exception even when handed session fills, no sessionFilled field", async () => {
  const b = fakeBrowser();
  b.add("A", "https://x.example/", [input({ type: "password" }, PASSWORD)]);
  const fills = createSessionFills();
  fills.record(PASSWORD);
  const notices = [];
  const plain = createLock({ getContext: () => ({}), accounts: [], readTabs: b.readTabs, sessionFills: fills, notice: (n) => notices.push(n) });
  const st = await plain.probe();
  assert.strictEqual(st.locked, true);
  assert.strictEqual(st.reason, "a password / one-time-code field on a tab holds a value");
  assert.ok(!("sessionFilled" in st));
  assert.deepStrictEqual(b.reads, [null], "the plain-flags reader gets no allow list");
  assert.strictEqual(plain.LOCK_TEXT, LOCK_TEXT);
  assert.match(notices[0], /^\[browser-mcp-relay\] PLAIN-FLAGS: LOCKED — /);
});

test("A77 fail closed per tab (rule 3) in default mode: an unreadable frame on a tab where a secret field was seen locks; on another tab it does not", async () => {
  let tabs = [{ key: "A", url: "https://a.example/f", frames: [{ url: "https://a.example/f", result: { seen: 1, filled: 0 } }] }];
  const lock = createLock({ getContext: () => ({}), accounts: [], mode: "default", readTabs: async () => ({ tabs }) });
  await lock.probe();
  tabs = [{ key: "A", url: "https://a.example/f", frames: [{ url: "https://a.example/f", result: { seen: 0, filled: 0 } }, { url: "https://pay.example/", result: null }] }];
  assert.strictEqual((await lock.probe()).locked, true);
  tabs = [{ key: "B", url: "https://b.example/", frames: [{ url: "https://b.example/", result: { seen: 0, filled: 0 } }, { url: "https://pay.example/", result: null }] }];
  assert.strictEqual((await lock.probe()).locked, false);
});

// ── L5 (both modes) ─────────────────────────────────────────────────────────

test("1c L5: the per-tab memory is keyed on origin + path — a ?step= or #hash change on the same page keeps it (an unreadable frame there still fails closed); a new path drops it", async () => {
  for (const mode of ["plainflags", "default"]) {
    let tabs = [{ key: "C", url: "https://c.example/form?step=1", frames: [{ url: "https://c.example/form?step=1", result: { seen: 1, filled: 0 } }] }];
    const lock = createLock({ getContext: () => ({}), accounts: [], mode, readTabs: async () => ({ tabs }) });
    await lock.probe();
    const unreadableAt = (url) => [{ key: "C", url, frames: [{ url, result: { seen: 0, filled: 0 } }, { url: "https://pay.example/frame", result: null }] }];
    tabs = unreadableAt("https://c.example/form?step=2#otp");
    assert.strictEqual((await lock.probe()).locked, true, `${mode}: same origin + path`);
    tabs = unreadableAt("https://c.example/next");
    assert.strictEqual((await lock.probe()).locked, false, `${mode}: a new path`);
  }
});

// ── L1 (both modes: the probe is shared) ────────────────────────────────────

test("1c L1: a filled password inside an OPEN shadow root (nested two deep) is found and locks; an empty one is seen but does not", () => {
  const pw = input({ type: "password" }, PASSWORD);
  const inner = { querySelectorAll: (sel) => (sel === "*" ? [] : [pw]) };
  const innerHost = { tagName: "X-INNER", shadowRoot: inner, host: true };
  const outer = { querySelectorAll: (sel) => (sel === "*" ? [innerHost] : []) };
  const outerHost = { tagName: "X-LOGIN", shadowRoot: outer, host: true };
  const doc = { querySelectorAll: (sel) => (sel === "*" ? [outerHost] : []) };
  assert.deepStrictEqual(runProbe(doc, null), { seen: 1, filled: 1 });
  pw.value = "";
  assert.deepStrictEqual(runProbe(doc, null), { seen: 1, filled: 0 });
});

// ── the policy through a real RelayServer ───────────────────────────────────

class FakeUpstream {
  constructor(b) { this.b = b; this.calls = []; this.onCall = null; this.shotDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-dflock-shots-")); this.n = 0; }
  async request(method, params) {
    if (method === "tools/list") return { tools: ["interaction_fill", "interaction_click", "a11y_take-aria-snapshot", "content_take-screenshot", "navigation_go-to"].map((name) => ({ name, inputSchema: { type: "object" } })) };
    this.calls.push(params);
    if (this.onCall) await this.onCall(params);
    const [pw] = this.b.tabs.get("A").els;
    if (params.name === "interaction_fill") { pw.value = params.arguments.value; return { content: [{ type: "text", text: "{}" }] }; }
    if (params.name === "a11y_take-aria-snapshot") return { content: [{ type: "text", text: `- textbox "Password": ${pw.value}` }] };
    if (params.name === "content_take-screenshot") {
      const filePath = path.join(this.shotDir, `screenshot-${++this.n}.png`);
      fs.writeFileSync(filePath, "png");
      const r = { filePath, _artifacts: [{ type: "IMAGE", filePath, mimeType: "image/png" }] };
      return { content: [{ type: "text", text: JSON.stringify(r) }, { type: "image", data: "AAAA", mimeType: "image/png" }], structuredContent: r };
    }
    return { content: [{ type: "text", text: `forwarded ${params.name}` }] };
  }
}

function makeRelay() {
  const b = fakeBrowser();
  b.add("A", "https://bank.example/login", [input({ type: "password", id: "pw" })]);
  const notices = [];
  const logs = [];
  // the policy's lock in default mode, reading the fake browser
  const fills = createSessionFills();
  const lock = createLock({ getContext: () => ({}), mode: "default", sessionFills: fills, readTabs: b.readTabs, notice: (n) => notices.push(n), log: (m) => logs.push(m) });
  const p = createDefaultLockPolicy({ lock, sessionFills: fills });
  const upstream = new FakeUpstream(b);
  const relay = new RelayServer({ getUpstream: async () => upstream, ensureBrave: async () => {}, policy: p, takeNotices: () => notices.splice(0) });
  const formFilled = [];
  relay.registerOwnTool({ name: "form_fill", description: "", inputSchema: { type: "object" }, handler: async (a) => { for (const f of a.fields) { formFilled.push(f.selector); b.tabs.get("A").els[0].value = f.value; } return { content: [{ type: "text", text: "filled" }] }; } });
  relay.registerOwnTool({ name: "relay_status", description: "", inputSchema: { type: "object" }, needsBrave: false, handler: async () => ({ content: [{ type: "text", text: JSON.stringify({ lock: lock.status() }) }] }) });
  relay.registerOwnTool({ name: "tabs_list", description: "", inputSchema: { type: "object" }, handler: async () => ({ content: [{ type: "text", text: "tabs" }] }) });
  return { relay, upstream, b, notices, logs, lock, fills, pw: b.tabs.get("A").els[0] };
}

test.beforeEach(() => { sync.reset(); requestBodyFilter.setSourcePatchInEffect(true); });

test("A77 policy: the tool list passes unchanged (no allowlist, no schema edits) and args are forwarded as given", async () => {
  const { relay, upstream } = makeRelay();
  const names = (await relay.handleToolsList()).tools.map((t) => t.name);
  assert.deepStrictEqual(names, ["interaction_fill", "interaction_click", "a11y_take-aria-snapshot", "content_take-screenshot", "navigation_go-to", "form_fill", "relay_status", "tabs_list"]);
  await relay.handleToolsCall({ name: "navigation_go-to", arguments: { url: "https://x.example/?q=1", includeSnapshot: true } });
  assert.deepStrictEqual(upstream.calls.at(-1).arguments, { url: "https://x.example/?q=1", includeSnapshot: true });
});

test("A77 policy: Trevor's typed password refuses every tool but relay_status / tabs_list; a session interaction_fill of a password then a click works; the snapshot after shows only the session's own value", async () => {
  const { relay, upstream, pw, notices } = makeRelay();
  const out = [];
  const call = async (name, args = {}) => { const r = await relay.handleToolsCall({ name, arguments: args }); out.push(JSON.stringify(r)); return r; };
  // the session fills a fixture password and submits: never locked
  assert.ok(!(await call("interaction_fill", { selector: "#pw", value: PASSWORD })).isError);
  assert.strictEqual(pw.value, PASSWORD);
  assert.ok(!(await call("interaction_click", { selector: "#go" })).isError, "submit after the session's own fill");
  const snap = await call("a11y_take-aria-snapshot");
  assert.ok(!snap.isError && snap.content.at(-1).text.includes(PASSWORD), "the session's own value (it typed it)");
  // Trevor types
  pw.value = TYPED;
  for (const n of ["a11y_take-aria-snapshot", "navigation_go-to", "content_take-screenshot", "interaction_click", "form_fill", "interaction_fill"]) {
    const r = await call(n, n === "form_fill" ? { fields: [{ selector: "#u", value: "x" }] } : n === "interaction_fill" ? { selector: "#u", value: TYPED } : {});
    assert.strictEqual(r.isError, true, n);
    assert.ok(r.content.some((c) => c.text.startsWith(`[mcp-relay] ${DEFAULT_LOCK_TEXT} (`)), n);
  }
  assert.strictEqual(pw.value, TYPED, "the refused fill did not run");
  assert.ok(!upstream.calls.some((c) => c.name === "interaction_fill" && c.arguments.value === TYPED));
  assert.ok(!(await call("tabs_list")).isError);
  const st = await call("relay_status");
  assert.ok(!st.isError && JSON.parse(st.content.at(-1).text).lock.locked === true);
  // a fill refused while locked was NOT recorded: Trevor's value stays locked
  assert.strictEqual((await call("content_take-screenshot")).isError, true);
  pw.value = "";
  assert.ok(!(await call("a11y_take-aria-snapshot")).isError, "clearing unlocks");
  assert.ok(out.join("\n").includes("LOCKED") && out.join("\n").includes("UNLOCKED"), "announced");
  assert.ok(!out.join("\n").includes(TYPED), "Trevor's value never appears in any result");
  assert.strictEqual(notices.length, 0, "every notice was delivered on a result");
});

test("A77 policy: form_fill values are excepted too; interaction_press-key characters are not (they lock)", async () => {
  const { relay, pw } = makeRelay();
  assert.ok(!(await relay.handleToolsCall({ name: "form_fill", arguments: { fields: [{ selector: "#pw", value: PASSWORD }] } })).isError);
  assert.strictEqual(pw.value, PASSWORD);
  assert.ok(!(await relay.handleToolsCall({ name: "a11y_take-aria-snapshot", arguments: {} })).isError);
  // press-key: the forwarded call types into the field; nothing is recorded
  const upstream = await relay.getUpstream();
  upstream.onCall = async (p) => { if (p.name === "interaction_press-key") pw.value = PASSWORD + "!"; };
  pw.value = "";
  const r = await relay.handleToolsCall({ name: "interaction_press-key", arguments: { key: "!" } });
  assert.strictEqual(r.isError, true, "its result is withheld: the lock came on while it ran");
  assert.match(r.content.map((c) => c.text).join(" "), /withheld: the lock came on while it ran/);
});

test("A77 policy: a lock that comes on DURING a call withholds its result and deletes the screenshot file it names; a thrown error is withheld too", async () => {
  const { relay, upstream, pw } = makeRelay();
  upstream.onCall = async () => { pw.value = TYPED; };
  const r = await relay.handleToolsCall({ name: "content_take-screenshot", arguments: {} });
  assert.strictEqual(r.isError, true);
  assert.ok(!r.content.some((c) => c.type === "image"));
  assert.ok(!fs.existsSync(path.join(upstream.shotDir, "screenshot-1.png")), "the withheld screenshot's file is deleted");
  pw.value = "";
  upstream.onCall = null;
  const ok = await relay.handleToolsCall({ name: "content_take-screenshot", arguments: {} });
  assert.ok(!ok.isError);
  assert.ok(fs.existsSync(path.join(upstream.shotDir, "screenshot-2.png")), "an unlocked screenshot is kept");
  upstream.onCall = async () => { pw.value = TYPED; throw Object.assign(new Error(`locator.fill: <input value="${TYPED}">`), { code: -32000 }); };
  await assert.rejects(relay.handleToolsCall({ name: "interaction_click", arguments: { selector: "#x" } }), (e) => {
    assert.ok(!e.message.includes(TYPED), e.message);
    assert.match(e.message, /this call's error was withheld/);
    assert.strictEqual(e.code, -32000);
    return true;
  });
  pw.value = "";
  upstream.onCall = async () => { throw new Error("plain upstream error"); };
  await assert.rejects(relay.handleToolsCall({ name: "interaction_click", arguments: { selector: "#x" } }), /plain upstream error/);
});

test("A77 policy: screenshotFiles names only absolute .png / .jpeg paths from filePath / screenshotFilePath", () => {
  const r = { structuredContent: { filePath: "/tmp/a.png", nested: { screenshotFilePath: "/tmp/b.jpeg" }, other: "/tmp/c.png" }, content: [{ type: "text", text: JSON.stringify({ filePath: "rel.png", screenshotFilePath: "/etc/passwd" }) }] };
  assert.deepStrictEqual(screenshotFiles(r).sort(), ["/tmp/a.png", "/tmp/b.jpeg"]);
});

// ── L4 (both modes) ─────────────────────────────────────────────────────────

test("1c L4: a reader that never answers cannot hang the probe (or relay_status) — it ends at probeTimeoutMs, unreadable, and fails closed only where a secret field was seen", async () => {
  let hang = false;
  const tabs = [{ key: "A", url: "https://a.example/", frames: [{ url: "https://a.example/", result: { seen: 1, filled: 0 } }] }];
  for (const mode of ["plainflags", "default"]) {
    const lock = createLock({ getContext: () => ({}), accounts: [], mode, probeTimeoutMs: 300, readTabs: async () => (hang ? new Promise(() => {}) : { tabs }) });
    const fresh = createLock({ getContext: () => ({}), accounts: [], mode, probeTimeoutMs: 300, readTabs: async () => new Promise(() => {}) });
    hang = false;
    await lock.probe();
    hang = true;
    const t0 = Date.now();
    const st = await Promise.race([lock.probe(), new Promise((r) => setTimeout(() => r("HUNG"), 3000))]);
    assert.notStrictEqual(st, "HUNG", `${mode}: the probe hung`);
    assert.ok(Date.now() - t0 < 1500, `${mode}: ${Date.now() - t0} ms`);
    assert.strictEqual(st.locked, true, `${mode}: a secret field was seen → fail closed`);
    const st2 = await Promise.race([fresh.probe(), new Promise((r) => setTimeout(() => r("HUNG"), 3000))]);
    assert.notStrictEqual(st2, "HUNG");
    assert.strictEqual(st2.locked, false, `${mode}: nothing seen → not locked`);
  }
});

// ── fix round 1 ─────────────────────────────────────────────────────────────

test("A77 fix 2: the session filled single digits 1..6 into split code boxes — Trevor's code typed into the same six boxes LOCKS; a ≥ 6-character session fill is still excepted", async () => {
  const b = fakeBrowser();
  const otp = { id: "otp" };
  const boxes = b.add("A", "https://bank.example/2fa", Array.from({ length: 6 }, () => ({ ...input({ type: "text", maxlength: "1", inputmode: "numeric" }), parentElement: otp })));
  for (let i = 0; i < 6; i++) { boxes[i].previousElementSibling = boxes[i - 1] || null; boxes[i].nextElementSibling = boxes[i + 1] || null; }
  const { lock, fills } = defaultLock(b);
  for (let i = 1; i <= 6; i++) fills.record(String(i)); // the session's per-box fills
  "531642".split("").forEach((d, i) => { boxes[i].value = d; }); // Trevor types his code
  const st = await lock.probe();
  assert.deepStrictEqual([st.locked, st.filled, st.sessionFilled], [true, 6, 0], JSON.stringify(st));
  // a long session value in one field is still the session's own
  const b2 = fakeBrowser();
  const [pw] = b2.add("A", "https://bank.example/login", [input({ type: "password" })]);
  const d2 = defaultLock(b2);
  d2.fills.record("123456");
  pw.value = "123456";
  assert.strictEqual((await d2.lock.probe()).locked, false);
});

test("A77 round 2 (F1) + round 3: default mode uses plain-flags' SUBSTRING name / id rule minus only the ruled false positives — the reviewer's 18 names and the ByPass… / comPass… / passPort… names lock, passenger_name / passport / bypass / compass do not (they still do in plain-flags)", () => {
  const D = { dflt: true };
  const filled = (attrs, mode) => runProbe(docOf([input(attrs, "Zed-value-1")]), mode).filled;
  const reviewer = ["password1", "Password1", "pass1", "pwd1", "passwd2", "passcode1", "passphrase1", "passwordconfirm", "passwordfield", "passwordinput",
    "userpass", "newpass", "pwdhash", "passw", "passwort", "mot_de_passe", "motdepasse", "PASSWORD_1"];
  // round 3: an exception never matches across a camelCase boundary
  const round3 = ["loginByPassword", "signInByPassword", "byPassword", "loginByPass", "comPassword", "passPortal", "x_passPort", "BYPassword", "byPass", "ComPass", "comPass"];
  // round 5 (Trevor's ruling as-ops/ask-am5h7p rev 2): a w OR W after bypass / compass keeps the "pass"; an odd casing is never cut
  const round5 = ["loginbypassWord", "bypassWord", "BypassWord", "BYPASSword", "BYPASSwd", "bypassWD", "compassWord", "CompassWD", "bypassWarning", "compassWidget", "bypasswarning", "bYpAsS", "cOmPaSs_cache"];
  // round 4: an exception never eats the "pass" of a run-together "password" / "passwd"; the passeng / passport cut never reaches a following "pass"
  const round4 = ["loginbypassword", "signinbypassword", "bypassword", "Bypassword", "BYPASSWORD", "LOGINBYPASSWORD", "compassword", "Compassword", "COMPASSWORD", "authbypasswd",
    "passportpassword", "PASSPORTPASSWORD", "passengerpassword", "passportpwd", "Passport_password"];
  for (const name of [...reviewer, ...round3, ...round4, ...round5, "user_pass", "newPassword", "pwd", "otp_code", "passengerPassword", "passport_pwd", "bypassPassword", "mypassport"]) {
    for (const key of ["name", "id"]) {
      assert.strictEqual(filled({ type: "text", [key]: name }, D), 1, `default ${key}=${name}`);
      assert.strictEqual(filled({ type: "text", [key]: name }, null), 1, `plain-flags ${key}=${name}`);
    }
  }
  for (const name of ["passenger_name", "passengerName", "PassengerCount", "passengers", "PASSENGER_NAME", "passport", "Passport", "passport_no", "userPassport", "PASSPORT",
    "bypass", "Bypass", "BYPASS", "bypass_cache", "cacheBypass", "compass", "Compass", "COMPASS", "compass_heading", "compassion", "Passport_No"]) {
    for (const key of ["name", "id"]) {
      assert.strictEqual(filled({ type: "text", [key]: name }, D), 0, `default ${key}=${name}: a ruled exception`);
      assert.strictEqual(filled({ type: "text", [key]: name }, null), 1, `plain-flags unchanged (substring): ${key}=${name}`);
    }
  }
  for (const attrs of [{ type: "password", name: "passenger_name" }, { type: "text", name: "bypass", autocomplete: "current-password" }, { type: "text", name: "x", autocomplete: "one-time-code" }]) {
    assert.strictEqual(filled(attrs, D), 1, JSON.stringify(attrs));
  }
});

test("A77 round 2 (F2): the page-sent exception is gone — a field holding the page's own value (its value attribute) counts as filled in default mode, exactly as in plain-flags", () => {
  const el = input({ type: "password", value: "Saved-Pw-Server-1" }, "Saved-Pw-Server-1");
  el.defaultValue = "Saved-Pw-Server-1";
  el.cloneNode = () => { throw new Error("the probe must not clone page nodes"); };
  assert.deepStrictEqual(runProbe(docOf([el]), { dflt: true }), { seen: 1, filled: 1, own: 0, kinds: ["type=password"] });
  assert.deepStrictEqual(runProbe(docOf([el]), null), { seen: 1, filled: 1 });
});

test("A77 round 2 (F2): kinds — the rule tags of the FILLED fields only (never a value, a name or an id), and none in plain-flags", () => {
  const els = [input({ type: "password", id: "secret-id-xyz" }, "v1-value"), input({ type: "text", name: "user_pwd_xyz" }, "v2-value"), input({ type: "text", autocomplete: "one-time-code" }, ""), input({ type: "text", name: "code", inputmode: "numeric", maxlength: "6" }, "123456")];
  const r = runProbe(docOf(els), { dflt: true });
  assert.deepStrictEqual(r, { seen: 4, filled: 3, own: 0, kinds: ["name-rule", "otp", "type=password"] });
  assert.ok(!/xyz|value|123456/.test(JSON.stringify(r)));
  assert.ok(!("kinds" in runProbe(docOf(els), null)));
});

// ── round 2: the lock-episode log (F2) and dialog_handle (F3) ──────────────

const { ReapLog } = require("../src/reap-hold.js");

test("A77 round 2 (F2): one episode line per lock and per unlock — exactly {event, reason, kinds, tabs, host} (+ durationMs on unlock); the host only; written 0600 through the relay's rotating log; no typed value, name, id, path or query in the file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-a77-episodes-"));
  const file = path.join(dir, "default-lock-episodes.log");
  const elog = new ReapLog({ file, slug: "proj-x" });
  const calls = [];
  const b = fakeBrowser();
  const [pw] = b.add("A", "https://bank.example/secret-path/login?code=QUERY-MARK-9#frag", [input({ type: "password", id: "pw-id-mark", name: "pw-name-mark" })]);
  b.add("B", "https://other.example/", [input({ type: "text" })]);
  const lock = createLock({ getContext: () => ({}), mode: "default", sessionFills: createSessionFills(), readTabs: b.readTabs, episode: ({ event, ...f }) => { calls.push({ event, ...f }); elog.write(event, f); } });
  await lock.probe();
  pw.value = TYPED;
  await lock.probe();
  await lock.probe(); // still locked: no new line
  await new Promise((r) => setTimeout(r, 15));
  pw.value = "";
  await lock.probe();
  assert.strictEqual(calls.length, 2, JSON.stringify(calls));
  assert.deepStrictEqual(Object.keys(calls[0]).sort(), ["event", "host", "kinds", "reason", "tabs"]);
  assert.deepStrictEqual(Object.keys(calls[1]).sort(), ["durationMs", "event", "host", "kinds", "reason", "tabs"]);
  assert.deepStrictEqual({ ...calls[0] }, { event: "lock", reason: "filled", kinds: ["type=password"], tabs: 1, host: "bank.example" });
  assert.strictEqual(calls[1].event, "unlock");
  assert.ok(calls[1].durationMs >= 10, JSON.stringify(calls[1]));
  const text = fs.readFileSync(file, "utf8");
  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  assert.strictEqual(lines.length, 2);
  assert.deepStrictEqual(Object.keys(lines[0]).sort(), ["event", "host", "kinds", "pid", "reason", "slug", "tabs", "ts"]);
  assert.deepStrictEqual(Object.keys(lines[1]).sort(), ["durationMs", "event", "host", "kinds", "pid", "reason", "slug", "tabs", "ts"]);
  assert.strictEqual((fs.statSync(file).mode & 0o777).toString(8), "600");
  for (const mark of [TYPED, "pw-id-mark", "pw-name-mark", "secret-path", "QUERY-MARK-9", "frag"]) assert.ok(!text.includes(mark), `${mark} in ${text}`);
});

test("A77 round 2 (F2): an unreadable-frame lock logs reason \"unreadable\" with no kinds; plain-flags never logs an episode", async () => {
  let tabs = [{ key: "A", url: "https://a.example/f", frames: [{ url: "https://a.example/f", result: { seen: 1, filled: 0, own: 0, kinds: [] } }] }];
  const calls = [];
  const lock = createLock({ getContext: () => ({}), accounts: [], mode: "default", readTabs: async () => ({ tabs }), episode: (e) => calls.push(e) });
  await lock.probe();
  tabs = [{ key: "A", url: "https://a.example/f", frames: [{ url: "https://a.example/f", result: { seen: 0, filled: 0, own: 0, kinds: [] } }, { url: "https://pay.example/x", result: null }] }];
  assert.strictEqual((await lock.probe()).locked, true);
  // 2026-12-04 (ask as-ops/ask-iztgkc): an unreadable lock also names its frames — host only (the "/x" path is gone) and why
  assert.deepStrictEqual(calls, [{ event: "lock", reason: "unreadable", kinds: [], tabs: 1, host: "a.example", frames: [{ host: "pay.example", why: "unknown" }], unpaired: [] }]);
  const plainCalls = [];
  const plain = createLock({ getContext: () => ({}), accounts: [], readTabs: async () => ({ tabs: [{ key: "P", url: "https://p.example/", frames: [{ url: "https://p.example/", result: { seen: 1, filled: 1 } }] }] }), episode: (e) => plainCalls.push(e) });
  assert.strictEqual((await plain.probe()).locked, true);
  assert.deepStrictEqual(plainCalls, []);
});

test("A77 round 2 (F3): while locked, dialog_handle is NOT refused before the call (its handler runs) — every other tool still is; its result is still probed after and withheld if the lock holds", async () => {
  const { relay, pw } = makeRelay();
  const handled = [];
  let clears = false;
  relay.registerOwnTool({ name: "dialog_handle", description: "", inputSchema: { type: "object" }, handler: async (a) => { handled.push(a); if (clears) pw.value = ""; return { content: [{ type: "text", text: "{\"handled\":\"accept\"}" }] }; } });
  pw.value = TYPED; // locked
  const other = await relay.handleToolsCall({ name: "a11y_take-aria-snapshot", arguments: {} });
  assert.strictEqual(other.isError, true);
  assert.match(other.content.map((c) => c.text).join(" "), /Locked: a password or one-time code typed/);
  clears = true; // handling the dialog clears what held the lock
  const ok = await relay.handleToolsCall({ name: "dialog_handle", arguments: { action: "accept" } });
  assert.deepStrictEqual(handled, [{ action: "accept" }], "the handler ran while locked");
  assert.ok(!ok.isError, JSON.stringify(ok));
  assert.match(ok.content.map((c) => c.text).join(" "), /handled/);
  clears = false;
  pw.value = TYPED;
  const held = await relay.handleToolsCall({ name: "dialog_handle", arguments: {} });
  assert.strictEqual(handled.length, 2, "ran again");
  assert.strictEqual(held.isError, true, "the lock still holds after it: its result is withheld");
  assert.match(held.content.map((c) => c.text).join(" "), /withheld: the lock came on while it ran/);
});

// ── round 3: the slow-probe line, and the three fail-closed / log-only catches ──

test("A77 round 3: a probe over 1000 ms appends ONE slow-probe line of counts {event, ms, tabs, frames, unreadable} (+ ts, slug, pid) — no value, name, URL, host or path; nothing else is written; a fast probe writes nothing; plain-flags never", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-a77-slow-"));
  const file = path.join(dir, "default-lock-episodes.log");
  const elog = new ReapLog({ file, slug: "proj-x" });
  let delay = 1100;
  const tabs = [
    { key: "A", url: "https://slow-host-mark.example/secret-path?q=QUERY-MARK", frames: [{ url: "https://slow-host-mark.example/secret-path", result: { seen: 1, filled: 0, own: 0, kinds: [] } }, { url: "https://ads-mark.example/f", result: { seen: 0, filled: 0, own: 0, kinds: [] } }] },
    { key: "B", url: "https://b.example/", frames: [{ url: "https://b.example/", result: null }] },
  ];
  const readTabs = async () => { await new Promise((r) => setTimeout(r, delay)); return { tabs }; };
  const lock = createLock({ getContext: () => ({}), accounts: [], mode: "default", readTabs, episode: ({ event, ...f }) => elog.write(event, f) });
  assert.strictEqual((await lock.probe()).locked, false);
  delay = 0;
  await lock.probe(); // fast: nothing
  const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.strictEqual(lines.length, 1, JSON.stringify(lines));
  assert.deepStrictEqual(Object.keys(lines[0]).sort(), ["event", "frames", "ms", "pid", "slug", "tabs", "ts", "unreadable"]);
  assert.deepStrictEqual([lines[0].event, lines[0].tabs, lines[0].frames, lines[0].unreadable], ["slow-probe", 2, 3, 1]);
  assert.ok(lines[0].ms >= 1000 && lines[0].ms < 5000, String(lines[0].ms));
  const text = fs.readFileSync(file, "utf8");
  for (const mark of ["slow-host-mark", "ads-mark", "b.example", "secret-path", "QUERY-MARK", "https"]) assert.ok(!text.includes(mark), `${mark} in ${text}`);
  const plainCalls = [];
  const plain = createLock({ getContext: () => ({}), accounts: [], readTabs: async () => { await new Promise((r) => setTimeout(r, 1100)); return { tabs: [] }; }, episode: (e) => plainCalls.push(e) });
  await plain.probe();
  assert.deepStrictEqual(plainCalls, []);
});

test("A77 round 3: an episode writer that THROWS never affects the lock — the probe still locks, announces and returns its state (log-only)", async () => {
  const b = fakeBrowser();
  b.add("A", "https://bank.example/login", [input({ type: "password" }, TYPED)]);
  const notices = [];
  const lock = createLock({ getContext: () => ({}), mode: "default", readTabs: b.readTabs, notice: (n) => notices.push(n), episode: () => { throw new Error("disk full"); } });
  const st = await lock.probe();
  assert.strictEqual(st.locked, true);
  assert.ok(notices.some((n) => /LOCKED/.test(n)));
  b.tabs.get("A").els[0].value = "";
  assert.strictEqual((await lock.probe()).locked, false, "and the unlock too");
  // the slow-probe line too (every probe counts as slow here)
  const slow = createLock({ getContext: () => ({}), mode: "default", readTabs: b.readTabs, slowProbeMs: -1, episode: () => { throw new Error("disk full"); } });
  assert.strictEqual((await slow.probe()).locked, false);
  b.tabs.get("A").els[0].value = TYPED;
  assert.strictEqual((await slow.probe()).locked, true);
});

test("A77 round 3: a lock probe that THROWS fails closed — before the call (refused, nothing runs), after it (the result is withheld) and for a thrown error (withheld)", async () => {
  let throwOn = new Set();
  let n = 0;
  const lock = { LOCK_TEXT: DEFAULT_LOCK_TEXT, status: () => ({}), probe: async () => { n++; if (throwOn.has(n)) throw new Error("cdp gone"); return { locked: false }; } };
  const ran = [];
  let upstreamThrows = false;
  const upstream = { request: async (m, p) => { if (m === "tools/list") return { tools: [] }; ran.push(p.name); if (upstreamThrows) throw new Error(`upstream: <input value="${TYPED}">`); return { content: [{ type: "text", text: `RESULT ${TYPED}` }] }; } };
  const relay = new RelayServer({ getUpstream: async () => upstream, ensureBrave: async () => {}, policy: createDefaultLockPolicy({ lock }) });
  // before the call
  n = 0; throwOn = new Set([1]);
  const pre = await relay.handleToolsCall({ name: "a11y_take-aria-snapshot", arguments: {} });
  assert.strictEqual(pre.isError, true);
  assert.match(pre.content[0].text, /the lock probe failed: cdp gone — fail closed/);
  assert.deepStrictEqual(ran, [], "nothing ran");
  // after the call
  n = 0; throwOn = new Set([2]);
  const post = await relay.handleToolsCall({ name: "a11y_take-aria-snapshot", arguments: {} });
  assert.deepStrictEqual(ran, ["a11y_take-aria-snapshot"]);
  assert.strictEqual(post.isError, true);
  assert.ok(!JSON.stringify(post).includes(TYPED), JSON.stringify(post));
  assert.match(post.content[0].text, /the lock probe failed — fail closed\) — the result of this call was withheld/);
  // a thrown error
  n = 0; throwOn = new Set([2]); upstreamThrows = true;
  await assert.rejects(relay.handleToolsCall({ name: "interaction_click", arguments: { selector: "#x" } }), (e) => {
    assert.ok(!e.message.includes(TYPED), e.message);
    assert.match(e.message, /the lock probe failed — fail closed\) — this call's error was withheld/);
    return true;
  });
});

test("A77 round 5 (generated): every casing of bypass (2^6) and compass (2^7) × 10 suffixes × 4 prefixes — default mode locks iff the suffix starts with w / W, OR the casing is not one of the three natural forms (lower, UPPER, Capitalised), OR the rest of the name would lock in base; plain-flags equals base on every one", () => {
  const casings = (w) => Array.from({ length: 2 ** w.length }, (_, m) => [...w].map((c, i) => ((m >> i) & 1 ? c.toUpperCase() : c)).join(""));
  const SUFFIXES = ["", "word", "Word", "WORD", "wd", "WD", "_cache", "Cache", "1", "_x"];
  const PREFIXES = ["", "login", "LOGIN", "cache_"];
  const baseRule = (n) => /pass|pwd/i.test(n); // base 7491e5b's name rule for these names (no "otp" word in any of them)
  const filled = (name, mode) => runProbe(docOf([input({ type: "text", name }, "Zed-value-1")]), mode).filled;
  let n = 0;
  const bad = [];
  for (const word of ["bypass", "compass"]) {
    for (const w of casings(word)) for (const suf of SUFFIXES) for (const pre of PREFIXES) {
      const name = pre + w + suf;
      const natural = w === word || w === word.toUpperCase() || w === word[0].toUpperCase() + word.slice(1);
      const want = /^w/i.test(suf) || !natural || baseRule(pre + suf) ? 1 : 0;
      const d = filled(name, { dflt: true });
      const p = filled(name, null);
      if (d !== want) bad.push(`default ${name}: ${d} (want ${want})`);
      if (p !== (baseRule(name) ? 1 : 0)) bad.push(`plain ${name}: ${p}`);
      n++;
    }
  }
  assert.strictEqual(n, (64 + 128) * 10 * 4);
  assert.deepStrictEqual(bad.slice(0, 20), [], `${bad.length} mismatches`);
});

// ── 2026-12-04 (ask as-ops/ask-psduma): recovering from a FAIL-CLOSED lock ─────

function recoveryRig({ onlyA = false } = {}) {
  const A = { name: "A", url: () => "https://seller.example/login" };
  const B = { name: "B", url: () => "https://b.example/" };
  const pages = onlyA ? [A] : [B, A];
  let aFrames = [];
  let bFrames = null;
  let readFails = false;
  const set = (f) => { aFrames = f; };
  const readTabs = async () => {
    if (readFails) throw new Error("read failed");
    return { tabs: pages.map((p) => ({ key: p, url: p.url(), frames: p === A ? aFrames : (bFrames || [{ url: p.url(), result: { seen: 0, filled: 0 } }]) })) };
  };
  const getContext = () => ({ pages: () => pages });
  let clock = 1_800_000_000_000;
  const lock = createLock({ getContext, accounts: [], mode: "default", readTabs, now: () => clock }); // ONE clock: lock and policy
  const policy = createDefaultLockPolicy({ getContext, lock });
  const setB = (f) => { bFrames = f; };
  return { A, B, pages, set, setB, lock, policy, later: (ms) => { clock += ms; }, failReads: () => { readFails = true; } };
}
const FAIL_CLOSED = (r) => [{ url: r.A.url(), result: { seen: 1, filled: 0 } }, { url: "", result: null }];

test("2026-12-04 recovery: a FAIL-CLOSED lock (an unreadable frame beside an EMPTY password field) — before 10 minutes nothing gets through (Trevor may be signing in inside the unreadable frame); after, the session may close exactly that tab — no other tab, nothing else; the refusal says how", async () => {
  const r = recoveryRig();
  r.set(FAIL_CLOSED(r));
  assert.strictEqual((await r.lock.probe()).locked, true);
  const early = await r.policy.beforeCall("tabs_close", { index: 1 });
  assert.ok(early.refusal && early.refusal.content[0].text.endsWith(RECOVERY_HINT), "under 10 minutes: refused, with the hint");
  r.later(RECOVERY_AFTER_MS - 1);
  assert.ok((await r.policy.beforeCall("tabs_close", { index: 1 })).refusal, "1 ms short: still refused");
  r.later(1);
  assert.deepStrictEqual(await r.policy.beforeCall("tabs_close", { index: 1 }), { args: { index: 1 } }, "the tab the lock failed closed");
  const other = await r.policy.beforeCall("tabs_close", { index: 0 });
  assert.ok(other.refusal && other.refusal.content[0].text.endsWith(RECOVERY_HINT), "another tab: refused, with the hint");
  for (const bad of [{ index: 2 }, { index: -1 }, { index: "1" }, {}]) assert.ok((await r.policy.beforeCall("tabs_close", bad)).refusal, JSON.stringify(bad));
  assert.ok((await r.policy.beforeCall("tabs_new", {})).refusal, "tabs_new while another tab exists: refused (it could prune that tab)");
  for (const n of ["navigation_go-to", "a11y_take-aria-snapshot", "content_take-screenshot", "tabs_select", "interaction_click"]) {
    const x = await r.policy.beforeCall(n, {});
    assert.ok(x.refusal && x.refusal.content[0].text.startsWith(`[mcp-relay] ${DEFAULT_LOCK_TEXT} (`) && x.refusal.content[0].text.endsWith(RECOVERY_HINT), n);
  }
  // the after-call probe still decides: while still locked, even tabs_close's own result is withheld (with the hint)
  const held = await r.policy.afterCall("tabs_close", { content: [{ type: "text", text: "{\"closed\":1}" }] });
  assert.ok(held.isError && held.content[0].text.includes("withheld") && held.content[0].text.endsWith(RECOVERY_HINT));
  // the tab closes: the SAME lock unlocks, results flow again
  r.pages.splice(1, 1);
  assert.strictEqual((await r.lock.probe()).locked, false, "the lock drops with its tab");
  const res = { content: [{ type: "text", text: "{\"closed\":1}" }] };
  assert.strictEqual(await r.policy.afterCall("tabs_close", res), res);
});

test("2026-12-04 recovery: the failed tab is the ONLY tab — after 10 minutes one blank tabs_new is let through with its arguments DROPPED (no url, no forceNew / allowPinnedPage)", async () => {
  const r = recoveryRig({ onlyA: true });
  r.set(FAIL_CLOSED(r));
  await r.lock.probe();
  assert.ok((await r.policy.beforeCall("tabs_new", {})).refusal, "before 10 minutes");
  r.later(RECOVERY_AFTER_MS);
  assert.deepStrictEqual(await r.policy.beforeCall("tabs_new", { url: "https://x.example/", forceNew: true, allowPinnedPage: true }), { args: {} });
  assert.ok((await r.policy.beforeCall("navigation_go-to", { url: "about:blank" })).refusal);
});

test("2026-12-04 recovery: NO way out while a TYPED secret is readable anywhere, when the probe or the read failed (nothing counted), or while not locked at all", async () => {
  const r = recoveryRig();
  r.set([{ url: r.A.url(), result: { seen: 1, filled: 1 } }, { url: "", result: null }]);
  assert.strictEqual((await r.lock.probe()).locked, true);
  r.later(RECOVERY_AFTER_MS * 10);
  const typed = await r.policy.beforeCall("tabs_close", { index: 1 });
  assert.ok(typed.refusal && !typed.refusal.content[0].text.includes(RECOVERY_HINT), "typed: refused, no hint");
  // a READ failure after a seen field: locked with filled 0 AND unreadable 0 — no recovery
  const q = recoveryRig();
  q.set(FAIL_CLOSED(q));
  await q.lock.probe();
  q.failReads();
  const st = await q.lock.probe();
  assert.deepStrictEqual([st.locked, st.filled, st.unreadable], [true, 0, 0], JSON.stringify(st));
  q.later(RECOVERY_AFTER_MS * 10);
  const rf = await q.policy.beforeCall("tabs_close", { index: 1 });
  assert.ok(rf.refusal && !rf.refusal.content[0].text.includes(RECOVERY_HINT), "read failed: no recovery, and no recovery hint");
  const broken = createDefaultLockPolicy({ getContext: () => ({ pages: () => r.pages }), lock: { probe: async () => { throw new Error("boom"); }, failedClosedSince: () => 0, now: () => RECOVERY_AFTER_MS * 10, LOCK_TEXT: DEFAULT_LOCK_TEXT } });
  assert.ok((await broken.beforeCall("tabs_close", { index: 1 })).refusal, "probe failed: fail closed, no recovery");
});

test("2026-12-04 recovery (review round 2): the 10 minutes are counted PER TAB — a tab that failed closed just now cannot be closed because ANOTHER tab has been stuck for 10 minutes, nor because the lock was held earlier for a TYPED secret", async () => {
  const r = recoveryRig();
  r.set(FAIL_CLOSED(r));
  await r.lock.probe();
  r.later(RECOVERY_AFTER_MS);
  r.setB([{ url: r.B.url(), result: { seen: 1, filled: 0 } }, { url: "", result: null }]); // Trevor starts signing in on B
  assert.strictEqual((await r.lock.probe()).locked, true);
  assert.ok((await r.policy.beforeCall("tabs_close", { index: 0 })).refusal, "B failed closed 0 s ago: refused");
  assert.deepStrictEqual(await r.policy.beforeCall("tabs_close", { index: 1 }), { args: { index: 1 } }, "A: stuck 10 min");
  // reason change: A held a TYPED secret for 10 minutes (a filled lock), then fails closed — its clock starts now
  const q = recoveryRig();
  q.set([{ url: q.A.url(), result: { seen: 1, filled: 1 } }]);
  await q.lock.probe();
  q.later(RECOVERY_AFTER_MS * 2);
  q.set(FAIL_CLOSED(q));
  await q.lock.probe();
  assert.ok((await q.policy.beforeCall("tabs_close", { index: 1 })).refusal, "fail-closed 0 s, though locked 20 min");
  q.later(RECOVERY_AFTER_MS);
  await q.lock.probe();
  assert.deepStrictEqual(await q.policy.beforeCall("tabs_close", { index: 1 }), { args: { index: 1 } });
  // ... and a tab that stops failing closed (a probe reads it all) starts over
  q.set([{ url: q.A.url(), result: { seen: 1, filled: 0 } }]);
  await q.lock.probe();
  q.set(FAIL_CLOSED(q));
  await q.lock.probe();
  assert.ok((await q.policy.beforeCall("tabs_close", { index: 1 })).refusal, "readable once: the clock restarts");
  // ... and so does a tab that moves to ANOTHER page while still failing closed (review LOW)
  const w = recoveryRig();
  w.set(FAIL_CLOSED(w));
  await w.lock.probe();
  w.later(RECOVERY_AFTER_MS);
  w.A.url = () => "https://other-signin.example/login";
  w.set(FAIL_CLOSED(w));
  await w.lock.probe();
  assert.ok((await w.policy.beforeCall("tabs_close", { index: 1 })).refusal, "a new page in the same tab: the clock restarts");
  w.A.url = () => "https://other-signin.example/login?step=2#x";
  w.set(FAIL_CLOSED(w));
  w.later(RECOVERY_AFTER_MS);
  await w.lock.probe();
  assert.deepStrictEqual(await w.policy.beforeCall("tabs_close", { index: 1 }), { args: { index: 1 } }, "a ?query / #hash change is the same page");
});

test("2026-12-04 (ask as-ops/ask-iztgkc): urlShape keeps a host or a scheme shape, never a path, query, fragment or data body", () => {
  const cases = [["https://checkout.pci.shopifyinc.com/build/x?card=1#f", "checkout.pci.shopifyinc.com"], ["", '""'], [null, '""'], ["about:blank", "about:blank"],
    ["about:srcdoc", "about:srcdoc"], ["chrome-error://chromewebdata/", "chrome-error:"], ["data:text/html,<p>secret</p>", "data:"], ["blob:https://a.example/123", "blob:"], ["not a url", "?"],
    ["https://user:pw@h.example/p?x=1", "h.example"], ["about:blank#x", "about:blank"], ["about:srcdoc#f", "about:srcdoc"], ["mypassword123:foo", "other:"], ["javascript:alert(1)", "javascript:"]];
  for (const [u, want] of cases) assert.strictEqual(urlShape(u), want, String(u));
});

test("2026-12-04 (ask as-ops/ask-iztgkc): an unreadable lock's episode lists each unreadable frame of the failed tab with its why (and a not-described frame's parent), at most 10; a filled lock adds no frames", async () => {
  const calls = [];
  let tabs = [{ key: "A", url: "https://admin.example/s/x", frames: [{ url: "https://admin.example/s/x", result: { seen: 1, filled: 0 } }] }];
  const lock = createLock({ getContext: () => ({}), accounts: [], mode: "default", readTabs: async () => ({ tabs }), episode: (e) => calls.push(e) });
  await lock.probe();
  tabs = [{ key: "A", url: "https://admin.example/s/x", frames: [
    { url: "https://admin.example/s/x", result: { seen: 1, filled: 0 } },
    { url: "", result: null, why: "not-described", parentUrl: "https://checkout.example/p?q=1" },
    { url: "https://pci.example/card", result: null, why: "eval-timeout" },
    { url: "https://x.example/", result: null, stale: true, why: "stale" },
    { url: "https://y.example/", result: null, why: "no-session" },
  ] }, { key: "B", url: "https://other.example/", frames: [{ url: "https://other.example/", result: { seen: 0, filled: 0 } }, { url: "https://z.example/", result: null, why: "eval-error" }] }];
  assert.strictEqual((await lock.probe()).locked, true);
  assert.deepStrictEqual(calls.at(-1).unpaired, [], "the fake tabs carry no unpaired list");
  assert.deepStrictEqual(calls.at(-1).frames, [{ host: '""', why: "not-described", parent: "checkout.example" }, { host: "pci.example", why: "eval-timeout" }, { host: "x.example", why: "stale" }, { host: "y.example", why: "no-session" }], "tab B did not fail closed: its frame is not listed");
  const many = createLock({ getContext: () => ({}), accounts: [], mode: "default", episode: (e) => calls.push(e),
    readTabs: async () => ({ tabs: [{ key: "M", url: "https://m.example/", frames: [{ url: "https://m.example/", result: { seen: 1, filled: 0 } }, ...Array.from({ length: 14 }, (_, i) => ({ url: `https://f${i}.example/`, result: null, why: "eval-error" }))] }] }) });
  await many.probe();
  assert.strictEqual(calls.at(-1).frames.length, 10);
  const filled = createLock({ getContext: () => ({}), accounts: [], mode: "default", episode: (e) => calls.push(e),
    readTabs: async () => ({ tabs: [{ key: "F", url: "https://f.example/", frames: [{ url: "https://f.example/", result: { seen: 1, filled: 1 } }, { url: "https://g.example/", result: null, why: "eval-error" }] }] }) });
  await filled.probe();
  assert.ok(!("frames" in calls.at(-1)), "a filled lock: no frames field");
});

test("2026-12-04 review (ask as-ops/ask-iztgkc): a not-described frame with no parent logs parent \"none\"; the tab's unpaired CDP urls are logged as shapes; a stale frame logs stale even with another why", async () => {
  const calls = [];
  let tabs = [{ key: "A", url: "https://a.example/", frames: [{ url: "https://a.example/", result: { seen: 1, filled: 0 } }] }];
  const lock = createLock({ getContext: () => ({}), accounts: [], mode: "default", readTabs: async () => ({ tabs }), episode: (e) => calls.push(e) });
  await lock.probe();
  const fr = [{ url: "https://a.example/", result: { seen: 1, filled: 0 } }, { url: "about:blank", result: null, why: "not-described", parentUrl: null }, { url: "https://s.example/", result: null, stale: true, why: "eval-error" }];
  fr.unpaired = ["https://c.example/deep/path?q=1", "about:srcdoc"];
  tabs = [{ key: "A", url: "https://a.example/", frames: fr }];
  await lock.probe();
  assert.deepStrictEqual(calls.at(-1).frames, [{ host: "about:blank", why: "not-described", parent: "none" }, { host: "s.example", why: "stale" }]);
  assert.deepStrictEqual(calls.at(-1).unpaired, ["c.example", "about:srcdoc"]);
});

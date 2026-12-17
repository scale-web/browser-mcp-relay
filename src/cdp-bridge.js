// cdp-bridge.js — launches Brave for a slot via Playwright launchPersistentContext
// with --remote-debugging-port=0: the OS picks a free port, Brave reports it in
// <user-data-dir>/DevToolsActivePort, and the relay proves the 127.0.0.1
// listener is THIS Brave before anyone uses it (spec v4 §1b, cdp-identity.js).
// Playwright drives Brave over its own --remote-debugging-pipe; the TCP port is
// for the upstream child (via the exact ws endpoint), attach-first, the Meta
// guard and external scripts.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright-core");
const WebSocket = require("ws");
const { applyLocalConfigToEnv } = require("./local-config.js");
const cdpIdentity = require("./cdp-identity.js");
const plainflagsMode = require("./plainflags-mode.js");

// ── Test-only launch hook (spec v4 amendment 5) ─────────────────────────────
// BROWSER_RELAY_TEST_LAUNCH keeps Playwright's --use-mock-keychain (so a test
// Brave never touches the machine-global login keychain, which a fake HOME does
// not isolate) and appends a FIXED allowlist of harness args. It is refused —
// the relay throws and does not run — unless realpath(os.homedir()) is under
// realpath(os.tmpdir()) AND the profile dir is under that home: a leftover flag
// (local-config.json, a shell export) must fail loudly, never mock-key a real
// profile (Brave would then write cookies it can never decrypt again).
const TEST_LAUNCH_ARGS = Object.freeze(["--host-resolver-rules=MAP * 127.0.0.1"]);

function testLaunchRequested(env = applyLocalConfigToEnv(process.env)) {
  const v = env.BROWSER_RELAY_TEST_LAUNCH;
  return typeof v === "string" && v.length > 0;
}

function isUnderDir(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Throws unless the test hook may run here. `userDataDir` optional (the
 *  relay checks HOME first thing, and the claimed dir once it has one). */
function assertTestLaunchAllowed(userDataDir) {
  let home = null;
  try { home = fs.realpathSync(os.homedir()); } catch { /* unresolvable HOME is refused below */ }
  const tmp = fs.realpathSync(os.tmpdir());
  if (!home || !isUnderDir(home, tmp)) {
    throw new Error(`[mcp-relay] BROWSER_RELAY_TEST_LAUNCH is set but HOME (${home || os.homedir()}) is not under ${tmp} — refusing to run (unset it; it is for the isolated test harness only)`);
  }
  if (userDataDir !== undefined) {
    let real;
    try { real = fs.realpathSync(userDataDir); } catch (e) {
      throw new Error(`[mcp-relay] BROWSER_RELAY_TEST_LAUNCH: cannot resolve profile dir ${userDataDir}: ${e.message}`);
    }
    if (!isUnderDir(real, home)) {
      throw new Error(`[mcp-relay] BROWSER_RELAY_TEST_LAUNCH is set but the profile dir ${real} is not under the temp HOME ${home} — refusing to run`);
    }
  }
}

/** Env for processes the relay spawns: relay-internal knobs and the Claude
 *  Code messaging channel never reach Brave or the third-party upstream. */
function sanitizeChildEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith("BROWSER_RELAY_")) continue;
    if (k.startsWith("CLAUDE_CODE_MESSAGING_")) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Delete the profile's session store so Brave starts with one tab instead of
 * restoring the whole accumulated set.
 *
 * WHY: Brave persists every open tab to <profile>/Default/Sessions and restores
 * them on each relaunch. That made the idle reaper a temporary dip rather than a
 * bound — reap frees the RAM, the next tool call relaunches, and all 20-40 tabs
 * come back at once. Measured 2026-08-21: 18.4 GB across 3 profiles, 88 tabs.
 *
 * WHY NOT Preferences: setting `session.restore_on_startup` (and
 * `profile.exit_type`) in Default/Preferences DOES NOT WORK — measured on a
 * throwaway profile with production launch opts. The pref read back intact after
 * launch (so Playwright is not clobbering it) and Brave restored the tabs anyway:
 * control 3 tabs, Preferences 6, delete 0. Do not "simplify" this back to a pref.
 *
 * SCOPE IS LOAD-BEARING — exactly `Default/Sessions`, nothing wider. That
 * directory holds only Session_* / Tabs_* files and is a SIBLING of Cookies,
 * Local Storage and IndexedDB, which is where every login actually lives (GHL =
 * cookies + IndexedDB firebaseLocalStorageDb; iClosed = localStorage, no auth
 * cookie at all). Widening this to the profile root, or globbing "Session*",
 * would cost client-account re-logins that may not be self-serve recoverable.
 *
 * Escape hatch: BROWSER_RELAY_KEEP_TABS=1 restores the old restore-on-relaunch
 * behaviour for anyone who wants it back.
 *
 * Must run BEFORE launchPersistentContext, while no Brave holds the profile.
 */
function clearSessionRestore(userDataDir, env = applyLocalConfigToEnv(process.env)) {
  // Default to the relay's RESOLVED env (process.env overlaid with
  // local-config.json), never bare process.env. This opt-out is the documented
  // mitigation for an idle reap catching a human mid-flow, and it is now written
  // into two operator runbooks — if someone sets it in local-config.json (the
  // obvious place, since every other relay knob lives there) it MUST work.
  // Reading process.env directly is precisely the bug the sibling commit fixes
  // for BROWSER_RELAY_MAX_TABS; it was reintroduced here in the same branch.
  const keep = env.BROWSER_RELAY_KEEP_TABS;
  if (keep && keep !== "0" && keep !== "false") return { cleared: false, reason: "BROWSER_RELAY_KEEP_TABS" };
  try {
    // Inside the try: a nullish userDataDir would otherwise throw
    // ERR_INVALID_ARG_TYPE out of a function whose contract is "never fails a launch".
    // Absolute-only: path.join("", "Default", "Sessions") is RELATIVE and would
    // resolve against process.cwd(), so an empty userDataDir from a hand-written
    // or corrupt wrapper config would delete <cwd>/Default/Sessions. tryClaimDir("")
    // succeeds, so this is reachable rather than theoretical.
    if (typeof userDataDir !== "string" || !path.isAbsolute(userDataDir)) {
      return { cleared: false, reason: `refusing non-absolute userDataDir: ${JSON.stringify(userDataDir)}` };
    }
    const dir = path.join(userDataDir, "Default", "Sessions");
    if (!fs.existsSync(dir)) return { cleared: false, reason: "absent" };
    fs.rmSync(dir, { recursive: true, force: true });
    return { cleared: true, reason: null };
  } catch (e) {
    // Never fail a launch over this — worst case is the old restore behaviour.
    return { cleared: false, reason: e.message };
  }
}

/** One CDP call on the browser endpoint, over a short-lived socket. */
function cdpCall(wsEndpoint, method, params, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsEndpoint, { perMessageDeflate: false, handshakeTimeout: timeoutMs });
    const timer = setTimeout(() => finish(reject, new Error(`${method}: no answer within ${timeoutMs}ms`)), timeoutMs);
    function finish(settle, value) {
      clearTimeout(timer);
      try { ws.terminate(); } catch { /* already closed */ }
      settle(value);
    }
    ws.once("open", () => ws.send(JSON.stringify({ id: 1, method, params })));
    ws.on("message", (data) => {
      let msg;
      try { msg = JSON.parse(data.toString("utf8")); } catch { return; }
      if (msg.id !== 1) return;
      if (msg.error) finish(reject, new Error(`${method}: ${msg.error.message}`));
      else finish(resolve, msg.result || {});
    });
    ws.once("error", (e) => finish(reject, e));
    ws.once("close", () => finish(reject, new Error(`${method}: socket closed before an answer`)));
  });
}

/**
 * Open a headful Brave's FIRST window without activating Brave (2026-10-29).
 * Chromium's startup window runs [NSApp activateIgnoringOtherApps:YES], which
 * pulls a user out of a full-screen app's Space on every relaunch — `open -g`
 * cannot stop it. So Brave starts with --no-startup-window and this opens the
 * window as a BACKGROUND target (Chromium ShowInactive: no Space switch;
 * measured live 2026-10-29). Playwright's launchPersistentContext waits for
 * this first page, so it runs while that launch is pending.
 *
 * Talks only to a port proven to be THIS Brave (same check as below). If the
 * background window fails it opens a normal one (the old behaviour: one focus
 * jump) so the launch still completes. Never rejects; failures are logged.
 */
async function openFirstWindow(userDataDir, { stopped = () => false } = {}) {
  try {
    // Wait for THIS Brave's port and prove it, retrying until the launch
    // settles (Playwright's own launch timeout bounds that): a slow cold start
    // or one slow /json/version must not become a failed launch.
    let wsEndpoint = null;
    let problem = null;
    while (!wsEndpoint) {
      if (stopped()) {
        if (problem) process.stderr.write(`[mcp-relay] could not open Brave's first window: ${problem}\n`);
        return { error: `launch settled first${problem ? ` (${problem})` : ""}` };
      }
      let file;
      try { file = await cdpIdentity.waitForDevToolsActivePort(userDataDir, { timeoutMs: 500 }); }
      catch (e) {
        // Not written yet: that wait already slept. A read error (EACCES,
        // EMFILE, EIO) rejects at once: yield, or this loop would starve the
        // event loop and the launch could never settle.
        if (e.code) {
          problem = e.message;
          await new Promise((r) => setTimeout(r, 250));
        }
        continue;
      }
      wsEndpoint = await cdpIdentity.verifyPortIdentity(file.port, file.browserPath, { timeoutMs: 1000 });
      if (!wsEndpoint) {
        problem = `CDP identity check failed for 127.0.0.1:${file.port}`;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    // Playwright already has a first page (e.g. one an extension opened).
    if (stopped()) return { error: "launch settled first" };
    try {
      await cdpCall(wsEndpoint, "Target.createTarget", { url: "about:blank", newWindow: true, background: true });
      return { background: true };
    } catch (e) {
      // A slow answer may still have opened the window; a second, normal one
      // would steal focus and leave two windows.
      const { targetInfos = [] } = await cdpCall(wsEndpoint, "Target.getTargets", {}).catch(() => ({}));
      if (targetInfos.some((t) => t.type === "page")) return { background: true, late: true };
      process.stderr.write(`[mcp-relay] background first window failed (${e.message}) — opening a normal window\n`);
      await cdpCall(wsEndpoint, "Target.createTarget", { url: "about:blank", newWindow: true });
      return { background: false };
    }
  } catch (e) {
    process.stderr.write(`[mcp-relay] could not open Brave's first window: ${e.message} — the launch fails at Playwright's launch timeout\n`);
    return { error: e.message };
  }
}

// ── MacAppCodeSignClone off (macOS) ─────────────────────────────────────────
// With this Chromium feature on, Brave makes a copy of the whole app under
// /private/var/folders/.../X/com.brave.Browser.code_sign_clone/ at every launch,
// left behind on kill and, as measured, on a clean close too: 65 copies, 37 GB, from
// 2026-11-13 to 11-19 (issues.chromium.org/379125944,
// github.com/teamcapybara/capybara/issues/2795). Chromium honours only the LAST
// --disable-features on its command line, and Playwright passes its own list by
// default, so the feature is MERGED into that list: Playwright's own flag goes
// into ignoreDefaultArgs and the merged one into args (test/codesign-clone.test.js).
const CODESIGN_CLONE_FEATURE = "MacAppCodeSignClone";

/**
 * Playwright's default `--disable-features=...` switch, read from the installed
 * playwright-core (chromiumSwitches.js, not in its package exports, so loaded by
 * file path). The relay never sets assistantMode or a channel, so the call
 * matches what launchPersistentContext passes. null when it cannot be read.
 */
function readPlaywrightDisableFeatures() {
  try {
    const file = path.join(path.dirname(require.resolve("playwright-core/package.json")), "lib", "server", "chromium", "chromiumSwitches.js");
    const found = require(file).chromiumSwitches().filter((a) => a.startsWith("--disable-features="));
    return found.length === 1 ? found[0] : null;
  } catch {
    return null;
  }
}
const PLAYWRIGHT_DISABLE_FEATURES = readPlaywrightDisableFeatures();

/**
 * The swap as launch-option pieces: `args` gets the merged --disable-features,
 * `ignoreDefaultArgs` gets Playwright's own. Empty off macOS or when Playwright's
 * list cannot be read. buildLaunchArgs uses it; so do the tests that launch a
 * Brave directly, or every harness kill would leave a copy.
 */
function codesignCloneSwap({ platform = process.platform, playwrightDisableFeatures = PLAYWRIGHT_DISABLE_FEATURES } = {}) {
  if (platform !== "darwin" || !playwrightDisableFeatures) return { args: [], ignoreDefaultArgs: [] };
  const merged = playwrightDisableFeatures.slice("--disable-features=".length).split(",").filter(Boolean);
  if (!merged.includes(CODESIGN_CLONE_FEATURE)) merged.push(CODESIGN_CLONE_FEATURE);
  return { args: [`--disable-features=${merged.join(",")}`], ignoreDefaultArgs: [playwrightDisableFeatures] };
}

/** BROWSER_RELAY_INSECURE_TLS as launchBrave reads it (the process env). */
function insecureTlsForced(env = process.env) {
  const v = env.BROWSER_RELAY_INSECURE_TLS;
  return Boolean(v) && v !== "0" && v !== "false";
}

/**
 * The Brave command-line half of the launch options. Pure. The default mode's
 * output is exactly what launchBrave built before the plain-flags build
 * (test/plainflags-mode.test.js pins it); plain-flags (spec v8 §5.6 (1)–(3))
 * adds `--enable-automation` to ignoreDefaultArgs and
 * `--disable-blink-features=AutomationControlled` to args, after everything
 * else, and keeps `--remote-debugging-port=0` (D23). On macOS both modes swap
 * Playwright's --disable-features for one that also holds MacAppCodeSignClone
 * (see CODESIGN_CLONE_FEATURE); when Playwright's list cannot be read
 * (`playwrightDisableFeatures` null) nothing is swapped.
 */
function buildLaunchArgs({ headless = false, extensionPath = null, testLaunch = false, platform = process.platform, mode = plainflagsMode.DEFAULT, playwrightDisableFeatures = PLAYWRIGHT_DISABLE_FEATURES } = {}) {
  // Port 0: never a fixed port. Two Braves can no longer be handed the same
  // number, so neither can fall back to [::1] and be mistaken for the other.
  // No --remote-debugging-address: Brave binds 127.0.0.1.
  const args = ["--remote-debugging-port=0"];
  // Strip Playwright's default `--use-mock-keychain`. That flag tells Chromium
  // to bypass the OS keychain (DPAPI on Windows, Keychain on macOS, libsecret
  // on Linux), which prevents Brave from unwrapping `Local State.os_crypt
  // .encrypted_key` and decrypting the v10 encrypted_value blobs in Cookies /
  // Login Data SQLite. Result: cookies and DPAPI-protected password rows
  // copied from the snapshot source decrypt as garbage.
  //
  // Caveat: Brave 127+ App-Bound Encryption (ABE) wraps a separate
  // `app_bound_encrypted_key` validated by an elevated COM service that
  // checks the calling exe identity. Removing mock-keychain restores the
  // OS keychain fallback path, so v10 rows decrypt; v20 (ABE-only) rows may
  // still fail under Playwright-launched Brave.
  //
  // The test hook KEEPS the mock keychain (see TEST_LAUNCH_ARGS above).
  const ignoreDefaultArgs = testLaunch ? [] : ["--use-mock-keychain"];
  if (testLaunch) args.push(...TEST_LAUNCH_ARGS);
  const swap = codesignCloneSwap({ platform, playwrightDisableFeatures });
  ignoreDefaultArgs.push(...swap.ignoreDefaultArgs);
  args.push(...swap.args);
  // Headful: no startup window; openFirstWindow adds a background one (it
  // would otherwise activate Brave and steal a full-screen Space). Playwright
  // appends a positional about:blank for persistent contexts — drop it, or
  // Brave opens that as a normal, activating window.
  // macOS only: that is where the focus steal happens and was measured.
  const backgroundFirstWindow = !headless && platform === "darwin";
  if (backgroundFirstWindow) {
    args.push("--no-startup-window");
    ignoreDefaultArgs.push("about:blank");
  }
  if (extensionPath) {
    args.push(`--load-extension=${extensionPath}`);
    args.push(`--disable-extensions-except=${extensionPath}`);
    ignoreDefaultArgs.push("--disable-extensions");
  }
  if (mode === plainflagsMode.PLAINFLAGS) {
    ignoreDefaultArgs.push(...plainflagsMode.PLAINFLAGS_IGNORE_DEFAULT_ARGS);
    args.push(...plainflagsMode.PLAINFLAGS_ARGS);
  }
  return { args, ignoreDefaultArgs, backgroundFirstWindow };
}

/**
 * Launch Brave for the slot. Returns a handle the caller passes back to
 * closeBrave on shutdown. Call with the profile's flock held, AFTER the
 * attach-first check and the pre-launch reap (this deletes DevToolsActivePort,
 * so a live orphan must have been attached or reaped first).
 *
 * @param {object} opts
 * @param {string} opts.userDataDir — pool slot dir (absolute)
 * @param {boolean} [opts.headless]
 * @param {string|null} [opts.extensionPath] — passed via --load-extension
 * @param {string} [opts.executablePath] — overrides bundled chromium
 * @param {string|null} [opts.proxyUrl] — when set, Brave inherits HTTP_PROXY /
 *   HTTPS_PROXY env so its outbound traffic routes through an HTTP proxy you
 *   control (e.g. a local debug proxy like Charles, mitmproxy, powhttp). The
 *   user's system proxy stays untouched — only this launched Brave opts in.
 * @param {"default"|"plainflags"} [opts.profileMode] — spec v8 §5.6; the
 *   plain-flags mode refuses a proxy, insecure TLS or an extension, and
 *   prepares the profile (password saving off, Login Data* deleted) first.
 * @returns {Promise<{ context, port: number, wsEndpoint: string, cdpConnectUrl: string }>}
 */
async function launchBrave({
  userDataDir,
  headless = false,
  extensionPath = null,
  executablePath,
  proxyUrl = null,
  profileMode = plainflagsMode.DEFAULT,
}) {
  cdpIdentity.requireAbsoluteDir(userDataDir);
  const testLaunch = testLaunchRequested();
  if (testLaunch) assertTestLaunchAllowed(userDataDir);
  const { args, ignoreDefaultArgs, backgroundFirstWindow } = buildLaunchArgs({
    headless, extensionPath, testLaunch, platform: process.platform, mode: profileMode,
  });
  if (process.platform === "darwin" && !PLAYWRIGHT_DISABLE_FEATURES) {
    process.stderr.write(`[mcp-relay] could not read Playwright's default --disable-features — ${CODESIGN_CLONE_FEATURE} stays on: a code_sign_clone copy of Brave at every launch, left behind on kill and on a clean close too\n`);
  }
  // TLS-cert acceptance is opt-in: a configured proxy implies a MITM cert,
  // and BROWSER_RELAY_INSECURE_TLS is the explicit override for a transparent
  // corporate proxy. Anything else gets normal certificate validation.
  const insecureTlsForcedNow = insecureTlsForced(process.env);
  const allowInsecureTls = Boolean(proxyUrl) || insecureTlsForcedNow;
  if (profileMode === plainflagsMode.PLAINFLAGS) {
    // Spec v8 §5.6 (13): refuse on the values THIS launch would use.
    const refusal = plainflagsMode.launchRefusal({ proxyUrl, allowInsecureTls, extensionPath });
    if (refusal) throw new Error(refusal);
    // §5.6 (4): password saving off, Login Data* gone — in this relay's own dir.
    const prep = plainflagsMode.preparePlainflagsProfile(userDataDir);
    process.stderr.write(`[mcp-relay] plain-flags profile: password-manager prefs written; deleted ${prep.deleted.length} Login Data file(s)\n`);
  }
  if (insecureTlsForcedNow && !proxyUrl) {
    process.stderr.write(
      "[mcp-relay] BROWSER_RELAY_INSECURE_TLS set with no proxy — this Brave accepts ANY TLS cert; only do this on a network you trust\n",
    );
  }

  const launchOpts = {
    headless,
    args,
    ignoreDefaultArgs,
    // Accept any TLS cert — ONLY when the operator has opted in. Needed when
    // Brave is routed through a debug proxy (see proxyUrl below) that presents
    // its own MITM cert, or behind a corporate proxy with a private CA:
    // Chromium's cert verifier under Playwright doesn't reliably honor
    // user-installed roots, so navigation through a MITM cert can throw
    // ERR_CERT_AUTHORITY_INVALID even with the CA trusted at the OS level.
    //
    // 2026-08-25: this was previously `true` UNCONDITIONALLY, which meant every
    // relay browser silently accepted forged certificates even with no proxy
    // configured — while docs/REFERENCE.md claimed the relay "accepts any TLS
    // cert WHEN A PROXY IS SET". The code now matches that documented contract.
    // It matters because these contexts drive authenticated sessions; on a
    // hostile network an always-on bypass is a standing silent-MITM exposure.
    //
    // Escape hatch for a transparent corporate proxy (no proxyUrl set but a
    // private CA in play): BROWSER_RELAY_INSECURE_TLS=1.
    //
    // Scoped to this BrowserContext only — does not affect the user's main
    // browser. Preferred over `--ignore-certificate-errors` because that flag
    // requires `--test-type=webdriver`, which suppresses Brave's password-
    // manager UI.
    ignoreHTTPSErrors: allowInsecureTls,
    // Playwright adds --no-sandbox unless this is exactly true
    // (playwright-core lib/server/chromium/chromium.js: `if
    // (options.chromiumSandbox !== true) chromeArguments.push("--no-sandbox")`).
    // Brave's own launch is sandboxed; the relay's Brave holds real logins.
    chromiumSandbox: true,
    handleSIGINT: false,
    handleSIGTERM: false,
  };
  if (executablePath) launchOpts.executablePath = executablePath;

  // W0-7 (2026-05-09): unconditionally strip BROWSER_RELAY_* env vars from
  // the env passed to Brave. Previously the strip only happened when proxyUrl
  // was set — when proxyUrl was unset, no `env` was set on launchOpts at all,
  // so Playwright defaulted to passing process.env wholesale to Chromium.
  // BROWSER_RELAY_INSPECTOR_PORT, BROWSER_RELAY_VAULT_FILES, BROWSER_RELAY_*
  // are relay-internal and shouldn't be visible to Brave (which would try
  // to interpret them on a chrome:// extension page that loads Node-aware
  // code, etc.). Always sanitize.
  // Spec v4 §1e: CLAUDE_CODE_MESSAGING_* (the session's peer-messaging socket
  // and token) is stripped too.
  const sanitizedEnv = sanitizeChildEnv(process.env);

  // Per-process proxy whitelist: when proxyUrl is set, Brave inherits
  // HTTP_PROXY / HTTPS_PROXY env so outbound traffic routes through the
  // configured HTTP proxy. The user's system proxy stays off — only this
  // launched Brave opts in.
  if (proxyUrl) {
    sanitizedEnv.HTTP_PROXY = proxyUrl;
    sanitizedEnv.HTTPS_PROXY = proxyUrl;
    process.stderr.write(
      `[mcp-relay] proxy whitelist ACTIVE — Brave traffic routes through ${proxyUrl}\n`,
    );
  }
  if (profileMode === plainflagsMode.PLAINFLAGS) {
    for (const k of Object.keys(sanitizedEnv)) if (plainflagsMode.PROXY_ENV_RE.test(k)) delete sanitizedEnv[k];
  }
  launchOpts.env = sanitizedEnv;

  // Start clean: drop the restored tab set (see clearSessionRestore above).
  const sessionClear = clearSessionRestore(userDataDir);
  if (sessionClear.cleared) {
    process.stderr.write("[mcp-relay] cleared session restore — Brave starts with a fresh tab set\n");
  } else if (sessionClear.reason === "BROWSER_RELAY_KEEP_TABS") {
    process.stderr.write("[mcp-relay] BROWSER_RELAY_KEEP_TABS set — restoring previous tabs (RAM grows across relaunches)\n");
  } else if (sessionClear.reason && sessionClear.reason !== "absent") {
    // Never silent. The point of this change is a RAM bound; if the delete starts
    // failing, the whole tab set comes back with no other signal that it did.
    process.stderr.write(`[mcp-relay] could NOT clear session restore (${sessionClear.reason}) — Brave will restore its previous tabs\n`);
  }

  // A leftover file from an earlier port-0 Brave (Chromium never deletes it)
  // would hand us a dead port — or one a different Brave has since taken.
  cdpIdentity.removeDevToolsActivePort(userDataDir);

  const launching = chromium.launchPersistentContext(userDataDir, launchOpts);
  let launchSettled = false;
  launching.then(() => { launchSettled = true; }, () => { launchSettled = true; });
  if (backgroundFirstWindow) openFirstWindow(userDataDir, { stopped: () => launchSettled });
  const context = await launching;

  // Read the port back and PROVE the 127.0.0.1 listener is this Brave: its
  // /json/version must name the uuid Brave wrote into OUR profile dir. Fail
  // closed — close the context (it holds the user-data-dir lock) and throw.
  try {
    const file = await cdpIdentity.waitForDevToolsActivePort(userDataDir, { timeoutMs: 3000 });
    const wsEndpoint = await cdpIdentity.verifyPortIdentity(file.port, file.browserPath, { timeoutMs: 1000 });
    if (!wsEndpoint) {
      throw new Error(`[mcp-relay] CDP identity check failed: 127.0.0.1:${file.port}/json/version does not name ${file.browserPath} from ${userDataDir}/DevToolsActivePort`);
    }
    return {
      context,
      port: file.port,
      wsEndpoint,
      cdpConnectUrl: `http://127.0.0.1:${file.port}`,
    };
  } catch (e) {
    try { await context.close(); }
    catch (closeErr) {
      process.stderr.write(
        `[mcp-relay] cdp-bridge: context.close() failed during CDP identity cleanup: ${closeErr.message}\n`,
      );
    }
    throw e;
  }
}

/**
 * Attach to an ALREADY-RUNNING Brave instead of launching a new one. Used when
 * a previous relay died uncleanly and left its Brave orphaned on our profile
 * dir — attaching preserves the user's open tabs.
 *
 * Takes the VERIFIED ws endpoint from findAttachableBrave (cdp-identity.js),
 * never a bare port: re-resolving over HTTP would reopen the F9 hole.
 *
 * The returned handle is shaped like launchBrave's plus { attached: true,
 * browser } so closeBrave and the entrypoint's bridge-invalidation listeners
 * can tell the two apart.
 *
 * @param {object} opts
 * @param {string} opts.wsEndpoint — ws://127.0.0.1:<port>/devtools/browser/<uuid>
 * @param {number} opts.port
 * @param {number} [opts.timeoutMs=5000]
 */
async function attachBrave({ wsEndpoint, port, timeoutMs = 5000 }) {
  if (typeof wsEndpoint !== "string" || !wsEndpoint.startsWith("ws://127.0.0.1:")) {
    throw new Error(`[mcp-relay] attachBrave needs a verified ws://127.0.0.1 endpoint, got ${JSON.stringify(wsEndpoint)}`);
  }
  const browser = await chromium.connectOverCDP(wsEndpoint, { timeout: timeoutMs });
  // A persistent-context Brave always exposes its default context. A brand-
  // new context here would NOT see the profile's cookies/tabs, so only fall
  // back to creating one if contexts() is somehow empty.
  const context = browser.contexts()[0] || (await browser.newContext());
  return { context, port, wsEndpoint, cdpConnectUrl: `http://127.0.0.1:${port}`, attached: true, browser };
}

/**
 * HARD close — actually terminates the Brave process, including for
 * attached handles (where plain closeBrave only disconnects). Used by the
 * idle reaper, whose whole point is reclaiming the browser's RAM: an
 * idle-for-an-hour Brave's tabs are stale, its profile persists on disk,
 * and the next tool call relaunches it with logins intact.
 *
 * For attached browsers, Playwright's browser.close() only severs the CDP
 * connection — the real kill is the CDP `Browser.close` command sent over
 * a browser-level session. Falls back to disconnect if that fails.
 * Best-effort — never throws.
 */
async function closeBraveHard(handle) {
  if (!handle) return;
  if (handle.attached && handle.browser) {
    try {
      const cdp = await handle.browser.newBrowserCDPSession();
      await cdp.send("Browser.close");
      return;
    } catch (e) {
      process.stderr.write(`[mcp-relay] CDP Browser.close failed (${e.message}); disconnecting only\n`);
    }
    try { await handle.browser.close(); } catch { /* already gone */ }
    return;
  }
  try {
    await handle.context.close();
  } catch (e) {
    process.stderr.write(`[mcp-relay] cdp-bridge hard close failed: ${e.message}\n`);
  }
}

/**
 * Graceful close. Best-effort — never throws. The caller's relay shutdown
 * handler invokes this even on signal-driven exits, so it must be quiet.
 *
 * Attached handles (from attachBrave) are DISCONNECTED, not closed: we
 * didn't launch that Brave, and killing the user's window on relay exit is
 * the exact behavior the attach path exists to avoid. Playwright's
 * browser.close() on a connectOverCDP browser only severs the connection;
 * the browser process keeps running and the next relay re-attaches to it.
 */
async function closeBrave(handle) {
  if (!handle) return;
  try {
    if (handle.attached && handle.browser) {
      await handle.browser.close();
      return;
    }
    await handle.context.close();
  } catch (e) {
    process.stderr.write(`[mcp-relay] cdp-bridge close failed: ${e.message}\n`);
  }
}

module.exports = {
  launchBrave,
  buildLaunchArgs,
  insecureTlsForced,
  attachBrave,
  closeBrave,
  closeBraveHard,
  sanitizeChildEnv,
  testLaunchRequested,
  assertTestLaunchAllowed,
  TEST_LAUNCH_ARGS,
  PLAYWRIGHT_DISABLE_FEATURES,
  codesignCloneSwap,
  _clearSessionRestore: clearSessionRestore,
  _openFirstWindow: openFirstWindow,
  _cdpCall: cdpCall,
};

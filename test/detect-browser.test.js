const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const { detectBravePath, detectBraveProfileDir, standardLocations } = require("../src/detect-browser.js");

// Test seam helpers ─ keep the actual fs/spawn isolated from these unit tests
// so they don't depend on whether the host has Brave installed.

function fakeExists(allow) {
  // allow is a Set of paths considered "real"
  return (p) => allow.has(p);
}

function fakeSpawn(_cmd, _args) {
  // Default fake: command not found → status non-zero
  return { status: 1, stdout: "" };
}

// ───── BROWSER_RELAY_BRAVE_PATH override ─────

test("detectBravePath returns the env override when the file exists", () => {
  const result = detectBravePath({
    env: { BROWSER_RELAY_BRAVE_PATH: "/custom/brave" },
    platform: "linux",
    exists: fakeExists(new Set(["/custom/brave"])),
    spawnSync: fakeSpawn,
  });
  assert.strictEqual(result, "/custom/brave");
});

test("detectBravePath throws a clear error when env override points at a missing file", () => {
  assert.throws(
    () =>
      detectBravePath({
        env: { BROWSER_RELAY_BRAVE_PATH: "/missing/brave" },
        platform: "linux",
        exists: fakeExists(new Set()),
        spawnSync: fakeSpawn,
      }),
    /BROWSER_RELAY_BRAVE_PATH.*\/missing\/brave.*no file/i,
  );
});

// ───── Linux ─────

test("detectBravePath finds /usr/bin/brave-browser on Linux", () => {
  const result = detectBravePath({
    env: {},
    platform: "linux",
    exists: fakeExists(new Set(["/usr/bin/brave-browser"])),
    spawnSync: fakeSpawn,
  });
  assert.strictEqual(result, "/usr/bin/brave-browser");
});

test("detectBravePath falls through to `which brave-browser` on Linux when no standard path matches", () => {
  let calls = 0;
  const result = detectBravePath({
    env: {},
    platform: "linux",
    exists: fakeExists(new Set(["/opt/custom/brave-browser"])),
    spawnSync: (_cmd, args) => {
      calls++;
      if (args[0] === "brave-browser") {
        return { status: 0, stdout: "/opt/custom/brave-browser\n" };
      }
      return { status: 1, stdout: "" };
    },
  });
  assert.strictEqual(result, "/opt/custom/brave-browser");
  assert.ok(calls >= 1, "should have shelled out to which");
});

test("detectBravePath throws on Linux when nothing is found", () => {
  assert.throws(
    () =>
      detectBravePath({
        env: {},
        platform: "linux",
        exists: fakeExists(new Set()),
        spawnSync: fakeSpawn,
      }),
    /Brave not found.*linux/i,
  );
});

// ───── macOS ─────

test("detectBravePath finds the standard /Applications path on macOS", () => {
  const macStd = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
  const result = detectBravePath({
    env: {},
    platform: "darwin",
    exists: fakeExists(new Set([macStd])),
    spawnSync: fakeSpawn,
  });
  assert.strictEqual(result, macStd);
});

test("detectBravePath throws on macOS when nothing is found", () => {
  assert.throws(
    () =>
      detectBravePath({
        env: {},
        platform: "darwin",
        exists: fakeExists(new Set()),
        spawnSync: fakeSpawn,
      }),
    /Brave not found.*darwin/i,
  );
});

// ───── Windows ─────

test("detectBravePath finds the PROGRAMFILES path on Windows", () => {
  const env = {
    PROGRAMFILES: "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
    LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
  };
  const winStd = path.join(env.PROGRAMFILES, "BraveSoftware", "Brave-Browser", "Application", "brave.exe");
  const result = detectBravePath({
    env,
    platform: "win32",
    exists: fakeExists(new Set([winStd])),
    spawnSync: fakeSpawn,
  });
  assert.strictEqual(result, winStd);
});

test("detectBravePath falls through to LOCALAPPDATA on Windows", () => {
  const env = {
    PROGRAMFILES: "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
    LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
  };
  const localApp = path.join(env.LOCALAPPDATA, "BraveSoftware", "Brave-Browser", "Application", "brave.exe");
  const result = detectBravePath({
    env,
    platform: "win32",
    exists: fakeExists(new Set([localApp])),
    spawnSync: fakeSpawn,
  });
  assert.strictEqual(result, localApp);
});

test("detectBravePath probes the Windows registry as a last resort and reports it in the error", () => {
  assert.throws(
    () =>
      detectBravePath({
        env: { PROGRAMFILES: "C:\\Program Files" },
        platform: "win32",
        exists: fakeExists(new Set()),
        spawnSync: (_cmd, args) => {
          if (args.some((a) => typeof a === "string" && a.includes("BLBeacon"))) {
            return { status: 0, stdout: "1.83.117\r\n" };
          }
          return { status: 1, stdout: "" };
        },
      }),
    /registry.*1\.83\.117|registry indicates Brave 1\.83\.117/i,
  );
});

// ───── standardLocations pure helper ─────

test("standardLocations returns 12 paths on Windows (4 channels × 3 roots) in expected order", () => {
  const env = {
    PROGRAMFILES: "C:\\PF",
    "PROGRAMFILES(X86)": "C:\\PF86",
    LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
  };
  const locs = standardLocations("win32", env);
  // F1-8: 4 channels (Brave-Browser stable / Beta / Nightly / Dev) × 3 roots
  // (Program Files / Program Files (x86) / LOCALAPPDATA) = 12.
  assert.strictEqual(locs.length, 12);
  // Stable channel listed first so it wins on multi-channel installs.
  // The win32 branch joins with the HOST's path module (production only calls
  // it on Windows, where that is path.win32 and the result is all
  // backslashes). Expect what the host's path.join gives, so this passes on
  // the Windows CI exactly as before and is deterministic on macOS/Linux,
  // where the joins come out as "C:\PF/BraveSoftware/…".
  const exe = (root) => path.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe");
  assert.strictEqual(locs[0], exe("C:\\PF"));
  assert.strictEqual(locs[1], exe("C:\\PF86"));
  assert.strictEqual(locs[2], exe("C:\\Users\\u\\AppData\\Local"));
  // Beta after stable.
  assert.match(locs[3], /Brave-Browser-Beta/);
  // Pre-release channels included.
  assert.ok(locs.some((p) => /Brave-Browser-Beta/.test(p)));
  assert.ok(locs.some((p) => /Brave-Browser-Nightly/.test(p)));
  assert.ok(locs.some((p) => /Brave-Browser-Dev/.test(p)));
});

test("standardLocations covers all four Brave channels on darwin", () => {
  const locs = standardLocations("darwin", {});
  assert.ok(locs.length >= 8); // 4 channels × 2 install roots
  assert.ok(locs.some((p) => /\/Brave Browser\.app\//.test(p)));
  assert.ok(locs.some((p) => /\/Brave Browser Beta\.app\//.test(p)));
  assert.ok(locs.some((p) => /\/Brave Browser Nightly\.app\//.test(p)));
  assert.ok(locs.some((p) => /\/Brave Browser Dev\.app\//.test(p)));
});

test("standardLocations covers all four Brave channels on linux", () => {
  const locs = standardLocations("linux", {});
  assert.ok(locs.length >= 4);
  assert.ok(locs.some((p) => /brave-browser-beta/.test(p)));
  assert.ok(locs.some((p) => /brave-browser-nightly/.test(p)));
  assert.ok(locs.some((p) => /brave-browser-dev/.test(p)));
});

test("standardLocations returns [] for unknown platforms", () => {
  assert.deepStrictEqual(standardLocations("freebsd", {}), []);
});

// ───── detectBraveProfileDir ─────

test("detectBraveProfileDir returns the env override when set", () => {
  const result = detectBraveProfileDir({
    env: { BROWSER_RELAY_BRAVE_PROFILE_DIR: "/custom/profile" },
    platform: "linux",
    homedir: "/home/u",
  });
  assert.strictEqual(result, "/custom/profile");
});

test("detectBraveProfileDir on Win uses LOCALAPPDATA\\BraveSoftware\\Brave-Browser\\User Data", () => {
  const result = detectBraveProfileDir({
    env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
    platform: "win32",
    homedir: "C:\\Users\\u",
  });
  assert.strictEqual(
    result,
    path.join("C:\\Users\\u\\AppData\\Local", "BraveSoftware", "Brave-Browser", "User Data"),
  );
});

test("detectBraveProfileDir on Win falls back to homedir\\AppData\\Local when LOCALAPPDATA is unset", () => {
  const result = detectBraveProfileDir({
    env: {},
    platform: "win32",
    homedir: "C:\\Users\\fallback",
  });
  assert.match(result, /AppData[\\/]Local[\\/]BraveSoftware[\\/]Brave-Browser[\\/]User Data$/);
});

test("detectBraveProfileDir on darwin uses ~/Library/Application Support/BraveSoftware/Brave-Browser", () => {
  const result = detectBraveProfileDir({
    env: {},
    platform: "darwin",
    homedir: "/Users/u",
  });
  assert.strictEqual(
    result,
    path.join("/Users/u", "Library", "Application Support", "BraveSoftware", "Brave-Browser"),
  );
});

test("detectBraveProfileDir on linux uses ~/.config/BraveSoftware/Brave-Browser", () => {
  const result = detectBraveProfileDir({
    env: {},
    platform: "linux",
    homedir: "/home/u",
  });
  assert.strictEqual(
    result,
    path.join("/home/u", ".config", "BraveSoftware", "Brave-Browser"),
  );
});

test("detectBraveProfileDir on linux honors XDG_CONFIG_HOME when set", () => {
  const result = detectBraveProfileDir({
    env: { XDG_CONFIG_HOME: "/custom/config" },
    platform: "linux",
    homedir: "/home/u",
  });
  assert.strictEqual(
    result,
    path.join("/custom/config", "BraveSoftware", "Brave-Browser"),
  );
});

test("detectBraveProfileDir on linux ignores empty XDG_CONFIG_HOME", () => {
  const result = detectBraveProfileDir({
    env: { XDG_CONFIG_HOME: "" },
    platform: "linux",
    homedir: "/home/u",
  });
  assert.strictEqual(
    result,
    path.join("/home/u", ".config", "BraveSoftware", "Brave-Browser"),
  );
});

test("detectBraveProfileDir returns null on unknown platforms", () => {
  assert.strictEqual(
    detectBraveProfileDir({ env: {}, platform: "freebsd", homedir: "/home/u" }),
    null,
  );
});

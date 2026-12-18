// test/helpers/tmp-dirs.js — temp folders a test file creates, removed when the
// file's tests are done.
//
//   const test = require("node:test");
//   const mkTmp = require("./helpers/tmp-dirs.js").tmpDirs(test.after);
//   const dir = mkTmp("relay-x-");            // under os.tmpdir()
//   const out = mkTmp("relay-y-", "/private/var/tmp");
//
// Call tmpDirs() once, at the top level of the test file, so its after() hook
// belongs to the file. Each folder is removed by its own path, recursively;
// nothing else is touched.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function tmpDirs(after) {
  const made = [];
  after(() => {
    for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  return function mkTmp(prefix, base = os.tmpdir()) {
    const dir = fs.mkdtempSync(path.join(base, prefix));
    made.push(dir);
    return dir;
  };
}

module.exports = { tmpDirs };

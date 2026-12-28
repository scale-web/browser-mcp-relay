#!/usr/bin/python3
"""relay-stub.py — the default relay, started only when it is used (ask as-ops/ask-gnfh6o).

Claude Code's `browser-mcp-relay` entry stays `node launch-project-isolated.js`; the launcher replaces its own
process with this stub (process.execve, same pid) unless BROWSER_RELAY_LAZY_START is 0/false/off. The stub is
plainflags-stub.py's code with use_profile("default"): it answers the handshake from default-tools.json (written by
`node scripts/gen-plainflags-tools.js --relay default`, kept current by test/relay-stub-drift.test.js), and the first
other request after the client's initialize starts the real relay — the launcher again, with
BROWSER_RELAY_PROFILE_MODE=default and BROWSER_RELAY_LAZY_START=0 — replays that initialize to it and passes every
line through from then on. Everything else (failures, restarts, exit, the process-tree kill) is the plain-flags
stub's, docs/REFERENCE.md "The lazy stub"; the event log is ~/Library/Logs/relay-stub.log.

Python 3.9 stdlib only (/usr/bin/python3 on macOS).
"""
import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.realpath(__file__))


def load_core():
    sys.dont_write_bytecode = True  # no __pycache__ beside the stub
    spec = importlib.util.spec_from_file_location("plainflags_stub_core", os.path.join(HERE, "plainflags-stub.py"))
    core = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(core)
    return core


def main():
    # After the launcher's execve, Node may have left stdio non-blocking (it sets O_NONBLOCK on a pipe it has used,
    # stderr included): a full stdout pipe would then fail a write and stop the stub. A fresh Python expects blocking
    # stdio. The relay, once started, shares fd 2 and may set it non-blocking again; log() then drops a line rather
    # than block, as with the plain-flags stub.
    for fd in (0, 1, 2):
        try:
            os.set_blocking(fd, True)
        except OSError:
            pass
    core = load_core()
    node = os.environ.get("BROWSER_RELAY_STUB_NODE")
    core.use_profile("default", node=node if node and os.path.isabs(node) and os.access(node, os.X_OK) else None)
    core.Stub().run()


if __name__ == "__main__":
    main()

#!/usr/bin/python3
"""plainflags-stub.py — the plain-flags relay, started only when it is used.

Claude Code runs this in place of the plain-flags relay (docs/REFERENCE.md,
"The lazy stub"). Until a tool is called it answers the MCP handshake itself —
initialize, notifications/initialized, ping and tools/list — from
plainflags-tools.json, which scripts/gen-plainflags-tools.js writes from the
real relay and test/plainflags-stub-drift.test.js keeps equal to it. Methods the
relay does not implement (Claude Code's opening `server/discover`, resources/*,
prompts/*, …) get the relay's own recorded "Method not found" from the same file,
and nothing starts the relay before the client's initialize. The first other
request after it starts the real relay (launch-project-isolated.js beside this
file, BROWSER_RELAY_PROFILE_MODE=plainflags forced), replays the client's
initialize to it, and from then on every line is passed through unchanged, both
ways. Only the stub's own two requests (the replayed initialize, a tools/list
check) carry the stub's own ids, and their answers never reach the client.

stderr: method names, ids, sizes and the relay's lifecycle only — never a
message body (tool arguments can hold typed text). The relay writes to the
stub's stderr itself (inherited, not piped: a pipe to a SIGKILLed stub left the
relay and its Brave running).

relay-stub.py runs this same code for the default relay (use_profile("default"), ask as-ops/ask-gnfh6o).

Python 3.9 stdlib only (/usr/bin/python3 on macOS).
"""
import json
import os
import select
import signal
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
LAUNCHER = os.path.join(HERE, "launch-project-isolated.js")
TOOLS_FILE = os.path.join(HERE, "plainflags-tools.json")
TMPDIR_TOKEN = "${os.tmpdir()}"

# Tests only: a fake relay to start instead, and "init,restart,grace" seconds.
# Honoured only for a file under the temp dir the env names (TMPDIR), else the
# stub refuses to run — a guard against a leftover setting, not a boundary.
TEST_CHILD_ENV = "PLAINFLAGS_STUB_TEST_CHILD"
TEST_TIMINGS_ENV = "PLAINFLAGS_STUB_TEST_TIMINGS"

INIT_TIMEOUT_S = 30.0   # the relay must answer the replayed initialize in this
RESTART_EVERY_S = 30.0  # at most one start per this
EXIT_GRACE_S = 10.0     # after SIGTERM, before it and its process tree are SIGKILLed
TREE_EVERY_S = 1.0      # the relay's tree is re-read after its lines, at most this often
# Claude Code (2.1.296) ends a server with SIGINT, SIGTERM 100 ms later and SIGKILL
# ~400 ms after that, to its pid only. On the SECOND signal the stub SIGKILLs the
# relay — its pid only, as that SIGKILL ends a direct launch — and its Brave then
# closes gracefully on its own when the Playwright pipe closes (round 3 killed the
# whole tree here, which SIGKILLed Brave mid-close and lost its cookies).

INIT_ID = "plainflags-stub:initialize"
LIST_ID = "plainflags-stub:tools/list"
ERROR_CODE = -32000

# Which relay this stub stands in for. relay-stub.py (the default relay, ask as-ops/ask-gnfh6o) runs this same code
# after use_profile("default"); run directly, this file is the plain-flags stub, unchanged.
NAME = "plainflags-stub"           # log and error prefix, the stub's own request ids
RELAY = "the plain-flags relay"    # in error replies and log lines
LOG_FILE = "plainflags-stub.log"   # the event log under ~/Library/Logs
CHILD_ENV = {"BROWSER_RELAY_PROFILE_MODE": "plainflags"}  # forced in the relay's env
NODE = "node"                      # the node that runs the relay (relay-stub.py: the launcher's own, when given)
KILL_BRAVE = True                  # a process-tree kill takes the relay's Brave too
PROFILES = {
    "default": {"NAME": "relay-stub", "RELAY": "the relay", "LOG_FILE": "relay-stub.log",
                "TOOLS_FILE": os.path.join(HERE, "default-tools.json"),
                # A tree kill spares the default relay's Brave: a SIGKILL mid-close can lose its cookies and logins,
                # while a Brave left alone closes gracefully on its own when the relay's Playwright pipe closes. The
                # grace outlasts the relay's own worst-case shutdown (an 8 s launch wait, then an 8 s closeBrave).
                "KILL_BRAVE": False, "EXIT_GRACE_S": 20.0,
                # BROWSER_RELAY_LAZY_START=0: the launcher runs the relay itself instead of starting this stub again.
                "CHILD_ENV": {"BROWSER_RELAY_PROFILE_MODE": "default", "BROWSER_RELAY_LAZY_START": "0"}},
}


def use_profile(name, node=None):
    """Make this module the stub for the relay `name` (PROFILES); before Stub() only."""
    global NAME, RELAY, LOG_FILE, TOOLS_FILE, CHILD_ENV, INIT_ID, LIST_ID, NODE, KILL_BRAVE, EXIT_GRACE_S
    p = PROFILES[name]
    NAME, RELAY, LOG_FILE, TOOLS_FILE, CHILD_ENV = p["NAME"], p["RELAY"], p["LOG_FILE"], p["TOOLS_FILE"], p["CHILD_ENV"]
    KILL_BRAVE, EXIT_GRACE_S = p["KILL_BRAVE"], p["EXIT_GRACE_S"]
    INIT_ID, LIST_ID = NAME + ":initialize", NAME + ":tools/list"
    if node:
        NODE = node


def log(text):
    try:
        os.write(2, ("[%s] %s\n" % (NAME, text)).encode())
    except OSError:
        pass


# One line per stop and per kill in ~/Library/Logs/plainflags-stub.log (ask as-ops/ask-qdzhjt): measures how often a
# kill takes Brave with it (`others` = processes besides the relay that were SIGKILLed, the relay's upstream node child
# included; `brave` = how many of those were Brave, by executable name). Kinds, reasons and counts
# only, never a message body. Tests name their own file under the temp dir; a fake relay never writes the real log.
EVENT_LOG_ENV = "PLAINFLAGS_STUB_EVENT_LOG"


def event_log_path():
    p = os.environ.get(EVENT_LOG_ENV)
    if p:
        import tempfile
        tmp = os.path.realpath(tempfile.gettempdir())
        d = os.path.realpath(os.path.dirname(os.path.abspath(p)))
        return p if d == tmp or d.startswith(tmp + os.sep) else None
    if os.environ.get(TEST_CHILD_ENV):
        return None
    return os.path.join(os.path.expanduser("~"), "Library", "Logs", LOG_FILE)


def event(kind, **fields):
    """Append one event line; never raises (a log must not change what the stub does)."""
    try:
        p = event_log_path()
        if not p:
            return
        os.makedirs(os.path.dirname(p), exist_ok=True)
        line = "%s stub=%d %s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), os.getpid(), kind,
                                       " ".join("%s=%s" % (k, json.dumps(v)) for k, v in fields.items()))
        fd = os.open(p, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NONBLOCK, 0o600)  # a FIFO never blocks a stop
        try:
            os.write(fd, line.encode("utf-8"))
        finally:
            os.close(fd)
    except Exception:
        pass


def show_id(i):
    """An integer id as is; any other id by its type only."""
    return str(i) if isinstance(i, int) and not isinstance(i, bool) else "<%s>" % type(i).__name__


def key(i):
    return json.dumps(i, sort_keys=True)


def parse(line):
    try:
        msg = json.loads(line)
    except ValueError:
        return None
    return msg if isinstance(msg, dict) else None


def node_tmpdir():
    """os.tmpdir() as Node computes it on POSIX."""
    p = os.environ.get("TMPDIR") or os.environ.get("TMP") or os.environ.get("TEMP") or "/tmp"
    return p[:-1] if len(p) > 1 and p.endswith("/") else p


def untokenize(v, tmp):
    if isinstance(v, str):
        return tmp if v == TMPDIR_TOKEN else v
    if isinstance(v, list):
        return [untokenize(x, tmp) for x in v]
    if isinstance(v, dict):
        return {k: untokenize(x, tmp) for k, x in v.items()}
    return v


def ps_table():
    """{pid: (ppid, start time)} for every process — read only."""
    import subprocess
    try:
        out = subprocess.run(["/bin/ps", "-axo", "pid=,ppid=,lstart="], stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, universal_newlines=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return {}
    rows = {}
    for line in out.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and parts[0].isdigit() and parts[1].isdigit():
            rows[int(parts[0])] = (int(parts[1]), parts[2].strip())
    return rows


def descendants(root, rows):
    kids = {}
    for pid, (ppid, _) in rows.items():
        kids.setdefault(ppid, []).append(pid)
    out, todo = [], [root]
    while todo:
        for c in kids.get(todo.pop(), []):
            out.append(c)
            todo.append(c)
    return out


def kill_targets(relay, rows, remembered):
    """The relay's live descendants, plus remembered ones ({pid: start time})
    now orphaned: same start time (not a reused pid) and a parent that is pid 1
    or the relay's tree. Never the relay itself, pid 1 or the stub."""
    live = set(descendants(relay, rows))
    known = set(remembered) | live | {relay}
    left = {c for c, start in remembered.items()
            if c in rows and rows[c][1] == start and (rows[c][0] == 1 or rows[c][0] in known)}
    return (live | left) - {relay, 1, os.getpid()}


BRAVE_PS = "/bin/ps"  # brave_pids' ps (tests point it at a stand-in)
NAME_READS_S = 2.0    # one deadline for the default profile's per-pid name reads, all of them together


def brave_pids(pids, timeout=2.0):
    """The pids among `pids` that are Brave processes (browser or helper), by executable name, or None when ps
    cannot say: it failed to run, timed out, was killed by a signal, or exited non-zero without one parsable line
    (that includes ps's exit 1 for pids that have all exited: None then only spares processes already gone). A
    non-zero exit WITH lines (some of the pids had exited) is an answer. The event log counts them; the default profile's tree kill spares them, and on None reads each pid on
    its own (Stub.kill_tree). Never raises (any process can set its own name, bytes included): it runs before the
    kill and must never stop it."""
    try:
        import subprocess
        if not pids:
            return set()
        r = subprocess.run([BRAVE_PS, "-o", "pid=,comm=", "-p", ",".join(str(x) for x in pids)],
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)
        if r.returncode < 0:
            return None
        found, parsed = set(), 0
        for line in r.stdout.decode("utf-8", "replace").splitlines():
            parts = line.strip().split(None, 1)
            if len(parts) == 2 and parts[0].isdigit():
                parsed += 1
                if "brave" in os.path.basename(parts[1]).lower():
                    found.add(int(parts[0]))
        return None if r.returncode != 0 and parsed == 0 else found
    except Exception:
        return None


def load_tools_file():
    try:
        with open(TOOLS_FILE, "rb") as f:
            s = json.load(f)
        protocol, server, tools = s["protocol"], s["initialize"], s["toolsList"]
        if not (isinstance(protocol["supported"], list) and protocol["latest"] and isinstance(tools["tools"], list)):
            raise ValueError("shape")
        # Only "Method not found" replies are served: stateless, the relay's answer whatever its state.
        not_found = {m: r["error"] for m, r in s["otherMethods"].items()
                     if isinstance(r, dict) and isinstance(r.get("error"), dict) and r["error"].get("code") == -32601}
    except (OSError, ValueError, KeyError, TypeError) as e:
        log("%s is unreadable (%s) — cannot answer the handshake; regenerate it (scripts/gen-plainflags-tools.js)"
            % (TOOLS_FILE, type(e).__name__))
        sys.exit(2)
    return protocol, server, untokenize(tools, node_tmpdir()), not_found


def test_overrides():
    """(child script, timings) — the real launcher and 30/30/10 s unless a test asks."""
    script = os.environ.get(TEST_CHILD_ENV)
    if not script:
        return LAUNCHER, (INIT_TIMEOUT_S, RESTART_EVERY_S, EXIT_GRACE_S)
    import tempfile
    real = os.path.realpath(script)
    if not real.startswith(os.path.realpath(tempfile.gettempdir()) + os.sep) or not os.path.isfile(real):
        log("%s is set but is not a file under the temp dir — refusing to run" % TEST_CHILD_ENV)
        sys.exit(2)
    timings = (INIT_TIMEOUT_S, RESTART_EVERY_S, EXIT_GRACE_S)
    if os.environ.get(TEST_TIMINGS_ENV):
        timings = tuple(float(x) for x in os.environ[TEST_TIMINGS_ENV].split(","))
    return real, timings


class Stub:
    def __init__(self):
        self.protocol, self.server, self.tools, self.not_found = load_tools_file()
        self.script, (self.init_timeout, self.restart_every, self.exit_grace) = test_overrides()
        self.trace = self.script != LAUNCHER  # tests only: log each tree read
        self.client_init = None  # params of the client's initialize, replayed to the relay
        self.proc = None
        self.state = "idle"      # idle | starting | ready | failed
        self.why = None          # the last failure, for error replies
        self.last_start = None
        self.started_at = None
        self.queue = []          # (line, msg) that arrived while the relay was starting
        self.inflight = {}       # key(id) -> id: requests the relay has not answered
        self.deadline = None     # replayed-initialize timeout, or the exit grace
        self.stopping = False
        self.stdin_open = True
        self.bufs = {}
        self.signalled = None
        self.signals = 0         # termination signals received
        self.tree = {}           # the relay's descendants when last seen: {pid: start time}
        self.tree_at = 0.0
        self.tree_stale = False  # a relay line came after the last read: re-read (run loop)

    # ── output ────────────────────────────────────────────────────────────────

    def write(self, fd, data):
        while data:
            n = os.write(fd, data)
            data = data[n:]

    def to_client(self, line):
        try:
            self.write(1, line + b"\n")
        except OSError:
            self.begin_stop("stdout closed")

    def to_client_msg(self, msg):
        self.to_client(json.dumps(msg, separators=(",", ":")).encode())

    def to_child(self, line):
        try:
            self.write(self.proc.stdin.fileno(), line + b"\n")
        except (OSError, ValueError):
            pass  # the relay is gone: its stdout's EOF reports that

    def to_child_msg(self, msg):
        self.to_child(json.dumps(msg, separators=(",", ":")).encode())

    def reply_error(self, i, text):
        log("error reply id=%s" % show_id(i))
        self.to_client_msg({"jsonrpc": "2.0", "id": i, "error": {"code": ERROR_CODE, "message": "[%s] " % NAME + text}})

    # ── from the client ───────────────────────────────────────────────────────

    def from_client(self, line):
        msg = parse(line)
        method = msg.get("method") if msg and isinstance(msg.get("method"), str) else None  # logged: a name only
        is_request = method is not None and "id" in msg
        if method in ("initialize", "notifications/initialized") or (
                method in ("ping", "tools/list") and self.state != "ready"):
            return self.answer(msg, method) if is_request else None
        if is_request and method in self.not_found and self.state != "ready":
            log("%s id=%s answered by the stub (the relay's Method not found)" % (method, show_id(msg["id"])))
            return self.to_client_msg({"jsonrpc": "2.0", "id": msg["id"], "error": self.not_found[method]})
        if self.state == "ready":
            return self.forward(line, msg)
        if self.state == "starting":
            self.queue.append((line, msg))
            return None
        if not is_request:
            log("dropped %s (%d bytes): no relay running" % (method or "a non-request line", len(line)))
            return None
        if self.client_init is None:
            # Never start the relay on a made-up initialize: before the client's own, refuse.
            log("%s id=%s before initialize — refused, the relay is not started" % (method, show_id(msg["id"])))
            return self.to_client_msg({"jsonrpc": "2.0", "id": msg["id"], "error": {
                "code": -32600, "message": "[%s] %s before initialize: %s starts only "
                                           "after the client's initialize" % (NAME, method, RELAY)}})
        if self.state == "failed" and time.monotonic() - self.last_start < self.restart_every:
            left = self.restart_every - (time.monotonic() - self.last_start)
            return self.reply_error(msg["id"], "%s; it is started again at most once per %d s — retry in %d s."
                                    % (self.why, self.restart_every, left + 1))
        log("%s id=%s (%d bytes) — starting %s" % (method, show_id(msg["id"]), len(line), RELAY))
        self.queue.append((line, msg))
        self.start()
        return None

    def answer(self, msg, method):
        if method == "initialize":
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            self.client_init = params
            asked = params.get("protocolVersion")
            version = asked if asked in self.protocol["supported"] else self.protocol["latest"]
            caps = dict(self.server.get("capabilities") or {})
            # The relay advertises tools: {}; listChanged lets the client honour
            # the stub's notification when the relay's list differs from the file.
            caps["tools"] = dict(caps.get("tools") or {}, listChanged=True)
            result = dict({"protocolVersion": version}, **dict(self.server, capabilities=caps))
        elif method == "tools/list":
            result = self.tools
        else:  # ping
            result = {}
        self.to_client_msg({"jsonrpc": "2.0", "id": msg["id"], "result": result})

    def forward(self, line, msg):
        if msg and isinstance(msg.get("method"), str) and "id" in msg:
            self.inflight[key(msg["id"])] = msg["id"]
        elif msg and msg.get("method") == "notifications/cancelled" and isinstance(msg.get("params"), dict):
            self.inflight.pop(key(msg["params"].get("requestId")), None)
        self.to_child(line)

    # ── the relay ─────────────────────────────────────────────────────────────

    def node(self):
        """NODE while it is still executable, else `node` on PATH: a session can stay idle for days, and the
        launcher's resolved node (a versioned folder) may be gone by its first call."""
        if NODE == "node" or os.access(NODE, os.X_OK):
            return NODE
        log("%s is gone — starting the relay with node on PATH" % NODE)
        return "node"

    def start(self):
        import subprocess
        self.last_start = self.started_at = time.monotonic()
        env = dict(os.environ, **CHILD_ENV)
        env.pop("BROWSER_RELAY_STUB_NODE", None)  # relay-stub.py's, for this start only
        try:
            self.proc = subprocess.Popen(
                [self.node(), self.script], stdin=subprocess.PIPE, stdout=subprocess.PIPE,  # stderr: the stub's own
                env=env, bufsize=0)  # the caller's process group, as a direct launch: a group kill takes it too
        except OSError as e:
            self.proc = None
            return self.fail("could not be started (%s)" % (e.strerror or type(e).__name__))
        self.state = "starting"
        self.tree, self.tree_at, self.tree_stale = {}, 0.0, False
        self.deadline = time.monotonic() + self.init_timeout
        log("relay pid=%d starting" % self.proc.pid)
        self.to_child_msg({"jsonrpc": "2.0", "id": INIT_ID, "method": "initialize", "params": self.client_init})
        return None

    def from_child(self, line):
        # A Brave the relay launched for a call is up by the time its reply comes:
        # the run loop re-reads the relay's tree after this line is passed on (a
        # read is ~35 ms), at most once per TREE_EVERY_S.
        self.tree_stale = True
        msg = parse(line)
        if msg and "method" not in msg and "id" in msg:
            if msg["id"] == INIT_ID:
                return self.on_relay_init(msg)
            if msg["id"] == LIST_ID:
                return self.on_relay_list(msg)
            self.inflight.pop(key(msg["id"]), None)
        self.to_client(line)
        return None

    def on_relay_init(self, msg):
        if self.state != "starting":
            return
        if "result" not in msg:
            return self.end_relay("refused the replayed initialize")
        self.state, self.deadline = "ready", None
        self.note_tree()
        log("relay pid=%d ready in %d ms" % (self.proc.pid, (time.monotonic() - self.started_at) * 1000))
        self.to_child_msg({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.to_child_msg({"jsonrpc": "2.0", "id": LIST_ID, "method": "tools/list", "params": {}})
        queued, self.queue = self.queue, []
        for line, m in queued:
            self.forward(line, m)

    def on_relay_list(self, msg):
        result = msg.get("result")
        if not isinstance(result, dict):
            return log("WARN the relay's tools/list failed — still serving %s's list" % os.path.basename(TOOLS_FILE))
        if result != self.tools:
            log("WARN the relay's tools/list differs from %s (%d vs %d tools) — serving the "
                "relay's and sending notifications/tools/list_changed; regenerate the file"
                % (os.path.basename(TOOLS_FILE), len(result.get("tools") or []), len(self.tools.get("tools") or [])))
            self.tools = result
            self.to_client_msg({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})
        return None

    def note_tree(self):
        """Remember the relay's descendants (upstream, Brave, …): once the relay
        exits they are reparented to pid 1 and no walk from it finds them."""
        rows = ps_table()
        if self.trace:
            log("tree read")
        # Merge, never replace: a read against a relay that has just exited finds
        # no descendants, but the ones remembered are still its orphans.
        kept = {c: start for c, start in self.tree.items() if c in rows and rows[c][1] == start}
        kept.update({c: rows[c][1] for c in descendants(self.proc.pid, rows)})
        self.tree = kept
        self.tree_at, self.tree_stale = time.monotonic(), False

    def kill_tree(self):
        """SIGKILL the relay (not reaped yet, so its pid is still ours) and every
        process that is — or was, and is now orphaned — its descendant. A
        remembered pid counts only with the same start time, and only while its
        parent is pid 1 or the relay's tree: never anything that was not the relay's."""
        p = self.proc
        others = 0
        targets = sorted(kill_targets(p.pid, ps_table(), self.tree))
        brave = brave_pids(targets)
        unnamed = 0
        if not KILL_BRAVE:
            if brave is None:
                # The one ps read failed: read each pid on its own. Spare Brave by name and any pid whose name still
                # cannot be read (never risk SIGKILLing Brave); kill the rest (the upstream child, …) as usual.
                # One deadline for all of them: the stub's only thread waits here.
                keep = []
                deadline = time.monotonic() + NAME_READS_S
                for t in targets:
                    left = deadline - time.monotonic()
                    b = brave_pids([t], timeout=left) if left > 0 else None
                    if b is None:
                        unnamed += 1
                    elif not b:
                        keep.append(t)
                targets = keep
            else:
                targets = [t for t in targets if t not in brave]
        spared = "unknown" if brave is None else len(brave)
        brave = brave or set()
        braves = 0
        for pid in [p.pid] + targets:
            try:
                os.kill(pid, signal.SIGKILL)
                others += pid != p.pid
                braves += pid in brave        # counted only when the kill landed: brave <= others
            except OSError:
                pass
        return others, braves, (0 if KILL_BRAVE else spared), unnamed

    def end_relay(self, why=None, tree=True):
        """The relay is gone or must go: SIGKILL it (and, unless `tree` is false,
        its process tree), reap it, and answer everything that waited on it with
        an error."""
        p = self.proc
        others, braves, spared, unnamed = 0, 0, 0, 0
        if tree:
            others, braves, spared, unnamed = self.kill_tree()
        else:
            try:
                os.kill(p.pid, signal.SIGKILL)  # not reaped yet, so the pid is still ours
            except OSError:
                pass
        code = p.wait()
        for f in (p.stdout, p.stdin):
            try:
                f.close()
            except OSError:
                pass
        self.bufs.clear()
        self.proc, self.deadline, self.tree_stale = None, None, False
        if why is None:
            why = "exited (code %d)" % code if code >= 0 else "was killed (signal %d)" % -code
        fields = dict(why=why, others=others, brave=braves)
        if not KILL_BRAVE:
            fields["brave_spared"] = spared
            if unnamed:
                fields["unnamed_spared"] = unnamed
        event("tree-kill" if tree else "relay-kill", **fields)
        self.why, self.state = RELAY + " " + why, "failed"
        log("relay pid=%d %s" % (p.pid, why))
        waiting = list(self.inflight.values()) + [m["id"] for _, m in self.queue
                                                 if m and isinstance(m.get("method"), str) and "id" in m]
        self.inflight, self.queue = {}, []
        for i in waiting:
            self.reply_error(i, "%s — this request did not complete. The next request starts it again "
                                "(at most once per %d s)." % (self.why, self.restart_every))

    def fail(self, why):
        self.why, self.state = RELAY + " " + why, "failed"
        log(self.why)
        queued, self.queue = self.queue, []
        for _, m in queued:
            if m and isinstance(m.get("method"), str) and "id" in m:
                self.reply_error(m["id"], "%s. The next request tries again (at most once per %d s)."
                                 % (self.why, self.restart_every))

    # ── lifecycle ─────────────────────────────────────────────────────────────

    def begin_stop(self, why):
        if self.stopping:
            return
        self.stopping = True
        log("%s — stopping" % why)
        if self.proc is None:
            return
        event("stop", why=why)
        self.note_tree()  # while the tree is intact
        try:
            self.proc.stdin.close()  # the relay shuts itself down on stdin EOF…
        except OSError:
            pass
        try:
            os.kill(self.proc.pid, signal.SIGTERM)  # …and on SIGTERM; not reaped yet, so the pid is still ours
        except OSError:
            pass
        self.deadline = time.monotonic() + self.exit_grace

    def on_deadline(self):
        if self.stopping:
            log("relay pid=%d still running %d s after SIGTERM — killing its process tree"
                % (self.proc.pid, self.exit_grace))
            self.end_relay("was stopped")
        else:
            self.end_relay("did not answer initialize within %d s — its process tree was killed" % self.init_timeout)

    def on_signal(self, signum, _frame):
        self.signalled = signum
        self.signals += 1

    def lines(self, fd, data):
        parts = self.bufs.setdefault(fd, [])
        out = []
        while True:
            i = data.find(b"\n")
            if i < 0:
                break
            parts.append(data[:i])
            out.append(b"".join(parts))
            parts.clear()
            data = data[i + 1:]
        if data:
            parts.append(data)
        return [x for x in out if x.strip()]

    def run(self):
        wake_r, wake_w = os.pipe()
        os.set_blocking(wake_r, False)
        os.set_blocking(wake_w, False)
        signal.set_wakeup_fd(wake_w)
        for s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(s, self.on_signal)
        while not (self.stopping and self.proc is None):
            fds = [wake_r]
            if self.stdin_open and not self.stopping:
                fds.append(0)
            if self.proc is not None:
                fds.append(self.proc.stdout.fileno())
            stale_at = self.tree_at + TREE_EVERY_S if self.tree_stale and self.proc is not None else None
            wake_at = [t for t in (self.deadline, stale_at) if t is not None]
            timeout = max(0.0, min(wake_at) - time.monotonic()) if wake_at else None
            readable = select.select(fds, [], [], timeout)[0]
            relay = self.proc
            for fd in readable:
                if self.proc is not relay:
                    break  # the relay ended or was replaced: its fds (numbers may be reused) are re-selected
                if fd == wake_r:
                    try:
                        os.read(wake_r, 512)
                    except OSError:
                        pass
                    continue
                data = os.read(fd, 1 << 20)
                if fd == 0:
                    if not data:
                        self.stdin_open = False
                        self.begin_stop("stdin closed")
                    for line in self.lines(0, data):
                        self.from_client(line)
                elif not data:  # the relay's stdout: EOF = it exited
                    self.end_relay()
                else:
                    for line in self.lines(fd, data):
                        self.from_child(line)
                        if self.proc is None:
                            break
            if self.signalled is not None:
                self.begin_stop(signal.Signals(self.signalled).name)
                self.signalled = None
                if self.signals >= 2 and self.proc is not None:
                    # The relay only: its Brave closes gracefully on pipe close (cookies kept).
                    log("relay pid=%d: a second termination signal — killing the relay now" % self.proc.pid)
                    self.end_relay("was stopped (second termination signal)", tree=False)
            if self.tree_stale and self.proc is not None and time.monotonic() - self.tree_at >= TREE_EVERY_S:
                self.note_tree()
            if self.deadline is not None and time.monotonic() >= self.deadline and self.proc is not None:
                self.on_deadline()
        log("exit")


if __name__ == "__main__":
    Stub().run()

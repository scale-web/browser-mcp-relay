// relay-server.js — the MCP server that Cursor talks to. Forwards tools/call
// to upstream OR to our own-tool handlers based on the tool name. Merges
// upstream's tools/list with our own tool list.
//
// Two async dependencies (both injected by the entrypoint):
//   - getUpstream(): returns the upstream MCP client. Called by tools/list
//     AND tools/call. Cheap once cached. Spawning upstream is fast (~50MB
//     node process); upstream's tools/list returns its static catalog
//     without needing a browser.
//   - ensureBrave(): launches our Brave instance via Playwright. Slow
//     (~3-5s, ~250MB). Called ONLY by tools/call (own-tools need the
//     globalThis.__relayBridge handle; forwarded tools need Brave running
//     so upstream's lazy `chromium.connectOverCDP` succeeds when its tool
//     handler runs).
//
// Splitting these means tools/list (Cursor's first call at MCP connect)
// does NOT trigger Brave launch. Brave only spins up when something
// actually needs to drive a browser.
//
// W10: trafficEmitter — every handleToolsCall fires `request` and `response`
// events. The in-process Inspector subscribes to these for live traffic
// streaming. Standalone Inspector ignores it (no subscriber). The emitter
// also keeps a 200-event ring buffer so new WS subscribers can backfill
// without missing context.

const { EventEmitter } = require("node:events");
const metaGuard = require("./meta-guard.js");
const sync = require("./own-tools/_upstream-sync.js");
const { pinUpstreamToActivePage } = require("./own-tools/_propagate-active-page.js");
const pinLock = require("./own-tools/_pin-lock.js");
const requestBodyFilter = require("./request-body-filter.js");

// The own tools that move upstream's pin (_pin-lock.js: they run exclusive).
const PIN_MOVERS = new Set(["tabs_new", "tabs_select"]);
// How long a tabs_new / tabs_select waits for running calls before it
// is refused, naming them (review of 140cf47, L3): a hung upstream call holds
// its shared hold until upstream answers or 180 s pass.
const PIN_WAIT_MS = 15 * 1000;

// Cap each emitted event's response body at this size (in JSON-stringified
// chars). capture_xhr / lighthouse_audit can return MB-scale responses;
// streaming those over WS to N subscribers + holding them in the 200-event
// ring buffer would balloon memory. The full body is still returned to the
// MCP client — this cap only affects what the Inspector sees.
const MAX_TRAFFIC_BODY_CHARS = 10_000;
// Ring-buffer capacity. 200 events ~= 2-3 minutes of normal use.
const TRAFFIC_RING_CAPACITY = 200;
const TRUNCATED_MARKER = "[truncated]";

/** Truncate a JSON-serializable value's stringified form to MAX chars. We
 *  serialize, slice, then return either the original (if short) or a string
 *  with the truncation marker. The Inspector renders this verbatim — no
 *  re-parse. */
function truncateForEmit(value, max = MAX_TRAFFIC_BODY_CHARS) {
  if (value == null) return value;
  let s;
  try { s = JSON.stringify(value); }
  catch { return { error: "[unserializable]" }; }
  if (s.length <= max) return value;
  return s.slice(0, max - TRUNCATED_MARKER.length) + TRUNCATED_MARKER;
}

class TrafficEmitter extends EventEmitter {
  constructor({ capacity = TRAFFIC_RING_CAPACITY } = {}) {
    super();
    // Lift the default listener cap so multiple WS subscribers don't trip
    // Node's "MaxListenersExceededWarning". 50 is plenty for an inspector
    // that only ever has one or two browser tabs open.
    this.setMaxListeners(50);
    this.capacity = capacity;
    this._ring = []; // ordered oldest → newest
    this._nextId = 1;
  }
  nextId() { return this._nextId++; }
  push(evt) {
    this._ring.push(evt);
    if (this._ring.length > this.capacity) {
      this._ring.splice(0, this._ring.length - this.capacity);
    }
  }
  getRecent() { return this._ring.slice(); }
}

class RelayServer {
  constructor({ getUpstream, ensureBrave, trafficEmitter, takeNotices, policy, pinWaitMs = PIN_WAIT_MS } = {}) {
    if (typeof getUpstream !== "function") {
      throw new Error("RelayServer: constructor expects { getUpstream } async function");
    }
    if (ensureBrave != null && typeof ensureBrave !== "function") {
      throw new Error("RelayServer: ensureBrave, if provided, must be an async function");
    }
    this.getUpstream = getUpstream;
    this.ensureBrave = ensureBrave || null;
    // takeNotices(): string[] — texts to put in front of the next tool result
    // as separate leading `text` items (mode changes, Meta-guard blocks). Only
    // consumed when a result is actually returned, so a thrown call never
    // swallows one.
    this.takeNotices = typeof takeNotices === "function" ? takeNotices : () => [];
    // Plain-flags mode (src/plainflags-policy.js, spec v8 §5.6): the tool
    // allowlist, the sign-in guard's layer 1 and the typed-secret / body limits.
    // The default relay (A77) passes src/default-lock.js: the secret-on-page
    // lock only — tool list and args unchanged. No policy = every path below unchanged.
    this.policy = policy || null;
    this.pinWaitMs = pinWaitMs;
    this.ownTools = new Map(); // name → { name, description, inputSchema, handler, needsBrave }
    // Traffic emitter is always present so call sites don't need null-guards.
    // If the caller doesn't pass one, we make our own (no subscribers = no
    // visible behavior change).
    this.trafficEmitter = trafficEmitter || new TrafficEmitter();
  }

  registerOwnTool({ name, description, inputSchema, handler, needsBrave = true }) {
    if (this.ownTools.has(name)) {
      throw new Error(`relay: tool "${name}" already registered`);
    }
    if (typeof handler !== "function") {
      throw new Error(`relay: tool "${name}" handler must be a function`);
    }
    this.ownTools.set(name, { name, description, inputSchema, handler, needsBrave: needsBrave !== false });
  }

  async handleToolsList() {
    // tools/list does NOT need Brave. Upstream's catalog is static (registered
    // at upstream startup), and own-tool definitions are static. We only need
    // upstream spawned to ask it for its catalog — that's it.
    let upstreamResponse;
    try {
      upstreamResponse = await (await this.getUpstream()).request("tools/list", {});
    } catch (e) {
      // A Brave relaunch restarts the upstream child (index.js
      // restartUpstreamIfStale) and closes its client, which rejects a
      // tools/list still in flight with "client closed". tools/list is
      // idempotent and needs no Brave, so ask the replacement child once.
      // During shutdown getUpstream() refuses to spawn (index.js
      // relayShuttingDown), so this retry fails fast instead of starting a
      // child. Only "client closed" is retried: a timeout, a spawn failure or
      // "upstream closed" (the child died) must surface, not double.
      if (!e || e.message !== "client closed") throw e;
      upstreamResponse = await (await this.getUpstream()).request("tools/list", {});
    }
    // Guarded upstream tools (_upstream-sync.js rule B) take the relay-only
    // opt-in; advertise it so a caller can find it. The relay strips it before
    // forwarding.
    const upstreamTools = (upstreamResponse.tools || []).map((t) => {
      if (!sync.isGuarded(t.name)) return t;
      const schema = t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object" };
      return {
        ...t,
        inputSchema: {
          ...schema,
          properties: {
            ...(schema.properties || {}),
            [sync.OPT_IN]: {
              type: "boolean",
              description: "Relay-only. Run even though tabs_select / tabs_new could not point upstream's tab at the selected one (the relay then refuses this tool and says why). Acts on upstream's tab, not the selected one.",
            },
          },
        },
      };
    });
    const ownTools = Array.from(this.ownTools.values()).map(({ name, description, inputSchema }) => ({
      name, description, inputSchema,
    }));
    for (const ours of ownTools) {
      if (upstreamTools.some((u) => u.name === ours.name)) {
        throw new Error(
          `relay: tool name collision — upstream and relay both expose "${ours.name}". Rename the relay tool or remove the upstream one.`,
        );
      }
    }
    const all = [...upstreamTools, ...ownTools];
    return { tools: this.policy ? this.policy.filterToolsList(all) : all };
  }

  async handleToolsCall({ name, arguments: args }, extra) {
    const own = this.ownTools.get(name);
    const isOwn = !!own;
    const id = this.trafficEmitter.nextId();
    const startTime = Date.now();
    const startHr = process.hrtime.bigint();

    // Emit `request` BEFORE forwarding/handling. Inspector buffers this so
    // the activity feed can show "in-flight" until the response lands.
    const requestEvent = {
      id,
      time: new Date(startTime).toISOString(),
      method: "tools/call",
      name,
      args: truncateForEmit(args || {}),
      source: isOwn ? "own" : "upstream",
    };
    this.trafficEmitter.push(requestEvent);
    // emit() throws back to the caller if a listener throws — wrap in
    // try/catch so a busted Inspector subscriber can't take out a tool call.
    try { this.trafficEmitter.emit("request", requestEvent); }
    catch (emitErr) {
      // V1-5: don't drop subscriber errors silently — a broken Inspector
      // subscriber is a real bug we want to see in stderr, not invisible.
      try {
        process.stderr.write(`[mcp-relay] traffic-emitter "request" subscriber threw: ${emitErr.stack || emitErr.message}\n`);
      } catch { /* stderr itself is gone — give up */ }
    }

    let status = "ok";
    let response;
    let pinHold = null;
    // This call's own facts from ensureBrave(): launchNotice when THIS call
    // launched Brave (index.js). Not the shared takeNotices() queue, which the
    // next call to return would take (review of fc02bed, L1).
    const call = {};
    try {
      // Meta guard layer 1 (spec v4 §1d): refuse Meta URLs and Meta cookies
      // before any browser work — the agent gets the route, not a 403 page.
      const blocked = metaGuard.checkToolArgs(name, args);
      // Review r1 L2: a forwarded call holds the pin (shared) from its re-pin to
      // the end of its upstream call, so a tabs_new / tabs_select (exclusive)
      // cannot move it between the policy's check of upstream's page and the
      // call that check allowed. Both are taken when the call arrives, before
      // the policy and ensureBrave steps, so calls keep the order they were
      // sent in (review of 140cf47, L3). A tabs_* call waits at most
      // pinWaitMs, then is refused naming the running calls (tool names only;
      // the 180 s note only when one is a forwarded call — final review of
      // 5ec97f6, L1). Any call whose caller aborts while it waits is dropped:
      // a forwarded one is never forwarded, a tabs_* one never moves the pin
      // (L3).
      let lockRefusal = null;
      if (!blocked && (!isOwn || PIN_MOVERS.has(name))) {
        try {
          pinHold = isOwn
            ? await pinLock.exclusive({ label: name, waitMs: this.pinWaitMs, signal: extra && extra.signal })
            : await pinLock.shared({ label: name, signal: extra && extra.signal });
        } catch (e) {
          if (e.code !== "PIN_LOCK_TIMEOUT" && e.code !== "PIN_LOCK_ABORTED") throw e;
          let text;
          if (e.code === "PIN_LOCK_TIMEOUT") {
            text = `${name} REFUSED: waited ${Math.round(this.pinWaitMs / 1000)} s for running call(s) to finish: `
              + `${e.holders.join(", ") || "(none named)"}. Upstream's tab was not moved. `
              + (e.sharedHeld
                ? "A forwarded upstream call ends when upstream answers or after 180 s (cancelling it does not end it in upstream); try again then."
                : "Try again when it finishes.");
          } else if (isOwn) {
            text = `${name} REFUSED: the caller cancelled the request while it waited for running call(s) to finish — upstream's tab was not moved.`;
          } else {
            text = `${name} REFUSED: the caller cancelled the request while it waited for a tabs_new / tabs_select to finish — not sent to upstream.`;
          }
          lockRefusal = { content: [{ type: "text", text }], isError: true };
        }
      }
      let pre = null;
      if (!blocked && !lockRefusal && this.policy) {
        pre = await this.policy.beforeCall(name, args || {}, {
          ensureBrave: async () => {
            if (this.ensureBrave && (!isOwn || own.needsBrave)) await this.ensureBrave(call);
            // Review r1 L2: the policy checks upstream's page next (plain-flags'
            // field check): pin it to the selected tab first — a restarted
            // upstream is on a fresh blank of its own.
            if (!isOwn) {
              await this.getUpstream();
              if (!requestBodyFilter.refuseUnpatched(name)) await pinUpstreamToActivePage();
            }
          },
        });
        if (!pre.refusal) args = pre.args;
      }
      if (blocked) {
        response = blocked;
      } else if (lockRefusal) {
        response = lockRefusal;
      } else if (pre && pre.refusal) {
        response = pre.refusal;
      } else if (isOwn) {
        // Own-tool handlers read globalThis.__relayBridge. ensureBrave
        // populates that — except for tools that never touch the browser
        // (needsBrave: false, e.g. relay_status), which must not launch one.
        if (this.ensureBrave && own.needsBrave) await this.ensureBrave(call);
        try {
          // The MCP SDK's per-request abort signal (fires when the client cancels or
          // disconnects); download_capture uses it to give up a queued call unclicked.
          response = await own.handler(args || {}, { signal: extra && extra.signal });
        } catch (e) {
          response = {
            content: [{ type: "text", text: `[mcp-relay] tool "${name}" failed: ${e.message}` }],
            isError: true,
          };
        }
      } else {
        // Forwarded — upstream lazily attaches via CDP. Brave must be up first.
        // Rule B (_upstream-sync.js): while upstream's tab is not the selected
        // one, a tool that changes the page is refused unless opted in.
        // Checked after ensureBrave()/getUpstream(): a Brave relaunch respawns
        // upstream, which pins a fresh page and clears the old desync.
        const { args: fwdArgs, optIn } = sync.stripOptIn(args);
        const guarded = sync.isGuarded(name);
        if (this.ensureBrave) await this.ensureBrave(call);
        const upstream = await this.getUpstream();
        // A76: read the patch status only now — ensureBrave()/getUpstream()
        // may just have (re)spawned upstream, which re-runs the patch.
        const unpatched = requestBodyFilter.refuseUnpatched(name);
        // Upstream acts on the tab tabs_new / tabs_select made active: re-pin
        // it there when it is pinned elsewhere (a restarted upstream, or one
        // that re-created its page). A failed pin is a desync (rules A, B).
        // Again after a policy's pre-check pin: ensureBrave()/getUpstream()
        // above may have respawned upstream (one read when it is in place).
        if (!unpatched) await pinUpstreamToActivePage();
        if (unpatched) {
          response = unpatched;
        } else if (guarded && sync.isDesynced() && !optIn) {
          response = sync.refusal(name);
        } else {
          const before = guarded ? await sync.readUpstreamUrl() : null;
          response = await upstream.request("tools/call", { name, arguments: fwdArgs });
          // A76: request bodies (typed logins) never leave the relay.
          response = requestBodyFilter.filterToolResult(name, response);
          if (guarded) await sync.afterGuardedCall({ before, name, optIn });
          // Rule A: every upstream result says so while upstream's tab is not
          // the selected one.
          const warn = sync.warning();
          if (warn && response && Array.isArray(response.content)) {
            response = { ...response, content: [{ type: "text", text: warn }, ...response.content] };
          }
        }
      }
      if (this.policy && !blocked && !lockRefusal && !(pre && pre.refusal)) response = await this.policy.afterCall(name, response);
      if (response && response.isError) status = "error";
      const notices = response && Array.isArray(response.content) ? this.takeNotices() : [];
      if (call.launchNotice && response && Array.isArray(response.content)) notices.push(call.launchNotice);
      if (notices.length > 0) {
        response = { ...response, content: [...notices.map((text) => ({ type: "text", text })), ...response.content] };
      }
    } catch (e0) {
      // Forwarded-path failures bubble up as caller errors. Record + rethrow.
      // Plain-flags (review round 4 L8): the message is filtered first (call
      // log cut, lock withhold) — for the client AND the Inspector feed.
      let e = e0;
      if (this.policy && typeof this.policy.filterThrown === "function") {
        try { e = await this.policy.filterThrown(name, e0); } catch { e = new Error("[mcp-relay] the call failed (its error was withheld: the plain-flags filter failed)"); }
      }
      // This call launched Brave and then failed: the launch is still news.
      // A NEW error — the thrown one may be shared (a spawn promise other
      // calls also await), and must not carry this call's notice to them.
      // The MCP SDK answers a thrown error with its message, code and data
      // (shared/protocol.js _onrequest): the new one carries the code and data
      // over, or the client would get -32603 and lose the data.
      if (call.launchNotice) {
        const withNotice = Object.assign(new Error(`${e.message}\n${call.launchNotice}`), { cause: e });
        for (const k of ["code", "data"]) if (e[k] !== undefined) withNotice[k] = e[k];
        e = withNotice;
      }
      status = "error";
      const durationMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
      const responseEvent = {
        id,
        time: new Date().toISOString(),
        status,
        durationMs,
        response: truncateForEmit({ error: e.message }),
      };
      this.trafficEmitter.push(responseEvent);
      try { this.trafficEmitter.emit("response", responseEvent); }
    catch (emitErr) {
      // V1-5: surface subscriber errors instead of swallowing.
      try {
        process.stderr.write(`[mcp-relay] traffic-emitter "response" subscriber threw: ${emitErr.stack || emitErr.message}\n`);
      } catch { /* stderr itself is gone */ }
    }
      throw e;
    } finally {
      if (pinHold) pinHold();
    }

    const durationMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
    const responseEvent = {
      id,
      time: new Date().toISOString(),
      status,
      durationMs,
      response: truncateForEmit(response),
    };
    this.trafficEmitter.push(responseEvent);
    try { this.trafficEmitter.emit("response", responseEvent); }
    catch (emitErr) {
      // V1-5: surface subscriber errors instead of swallowing.
      try {
        process.stderr.write(`[mcp-relay] traffic-emitter "response" subscriber threw: ${emitErr.stack || emitErr.message}\n`);
      } catch { /* stderr itself is gone */ }
    }

    return response;
  }
}

module.exports = { RelayServer, TrafficEmitter, truncateForEmit, MAX_TRAFFIC_BODY_CHARS, TRAFFIC_RING_CAPACITY };

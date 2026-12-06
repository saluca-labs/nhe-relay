# Spike Report T1.00: Self-hosted nhe-relay for per-employee agents

**Task T1.00 (M1, W3) | The Atom | 2026-11-18**

## Scope

Port saluca-labs/nhe-relay from a Cloudflare Worker to a self-hosted Node process, so a
customer can run their own relay instance on their infrastructure. Validate three things on the
ported server: multi-employee isolation, live TKHR KB grounding over MCP with per-agent grants,
and receipts into the audit chain. Scope the tool-call extension the product will need.

## What was built

### 1. Node server entry point (`host/server.js`)

The Worker entry (`src/index.js`) exports `default { async fetch(request, env) }`. The Node
server wraps that handler for a self-hosted process:

- `http.createServer` maps `IncomingMessage` to a Web `Request`, calls the Worker's `fetch`,
  and writes the `Response` back. Node 20+ has global `Request`, `Response`, `Headers`,
  `fetch` and `crypto.subtle`, so no polyfills are needed.
- `buildEnv(processEnv)` maps `process.env` strings into the `env` object the relay expects.
  Worker bindings (`LIMITER`, `AI`) are replaced by local equivalents.
- `makeLimiterBinding(limiter)` mimics the Durable Object binding interface
  (`env.LIMITER.get(env.LIMITER.idFromName("global")).fetch(...)`) with an in-process limiter.
- IP extraction: `cf-connecting-ip` is absent on a direct Node server, so the server falls
  back to `x-forwarded-for` (first hop) or `req.socket.remoteAddress`.
- `node host/server.js` starts the server. `PORT` and `HOST` env vars or `--port`/`--host`
  flags configure the listen address. Default: `127.0.0.1:8787`.

The zero-dependency principle is preserved: the server uses only Node built-ins
(`node:http`) and the existing source tree. No npm packages, no bundler, no build step.

### 2. In-process limiter (`src/local-limiter.js`)

The Durable Object (`src/limiter.js`) provides strongly consistent counters backed by the
Workers runtime. On Node, a single-process `Map` is equally consistent. The core logic
(`src/limiter-core.js`) is already runtime-agnostic: it takes any `CounterStore` with
`get(key)` and `put(entries)`. `LocalLimiter` provides one, plus the same pruning logic
(windows older than two days, at most once an hour), behind the same `fetch` interface.

Multi-process deployments (multiple Node workers behind a load balancer) need an external
store (Redis, SQLite). This is documented as a known limitation, not built: a single-process
server covers the reference install and small customers.

### 3. Tests

Three new test files, 18 new tests, all shown RED on a planted fault then GREEN:

| File | Tests | Planted fault (RED) |
|---|---|---|
| `test/server.test.js` | 7 | `LocalLimiter.put` collapsed all keys to one shared key: the "isolates windows by key" test failed because two different rate-limit keys shared a counter. |
| `test/isolation.test.js` | 7 | (1) `checkReceipt` dropped `session_id` from the receipt message: the "state root does not chain into another session" test failed because A's receipt was valid for B's session. (2) `mcpRetriever` hardcoded one persona's `personaArgs` for all personas: the "persona B gets a different mindset" test failed because B got A's mindset. |
| `test/audit-chain.test.js` | 4 | `relay.js` set `prev_root` to the new `state_root` instead of the previous root: the "consecutive receipts form a hash-linked chain" test failed because the chain link pointed to the wrong root. |

Full suite: 203 tests, 0 failures (185 original + 18 new).

### 4. Live run on the reference host

```
HEALTH: {"ok":true,"service":"nhe-relay","version":"0.1.0","enabled":true,"config":"ok"}
GENESIS: 669f20cb9f69bb1e...
TURN (kill switch off): {"fallback":true,"reason":"kill_switch"}
LIVE RUN COMPLETE
```

The server starts, serves `/health` and `/v1/genesis` over real HTTP on localhost, and
enforces the kill switch. No Cloudflare account, no Worker binding, no external service.

## Validation results

### Multi-employee isolation

Three isolation layers, all tested:

1. **Chain isolation**: Employee A's receipt is bound to (persona_id, session_id, state_root,
   turn_count, memory_sha256). Employee B cannot use A's receipt to advance their own turn,
   because the session_id (and state_root) in the receipt message do not match B's. Tested
   with two employees running independent chains simultaneously: A and B each complete two
   turns, their state roots diverge, and cross-session receipt use is rejected with
   `chain_receipt`.

2. **Limiter isolation**: Rate-limit keys are hashed per session and per IP. Employee A
   exhausting their session-per-day limit does not block employee B, because the limiter keys
   are different. Tested with a shared limiter store and `SESSION_PER_DAY=1`: A's second turn
   is rate-limited, B's first turn still passes.

3. **Persona isolation**: Personas are resolved server-side from the registry. A request can
   name a persona by id but can never send, extend or override one. The relay rejects unknown
   fields, unknown persona ids, and personas that fail the injection screen.

### TKHR KB grounding over MCP with per-agent grants

The MCP knowledge provider (`src/extensions/mcp.js`) already supports per-persona arguments
through `personaArgs` in the config. This is the per-agent grant mechanism: each persona
(agent) can be mapped to a different `mindset` (TKHR KB), so persona A retrieves from
"sales-kb" and persona B from "eng-kb" over the same MCP server.

Tested with a mock MCP server that records the `tools/call` arguments:
- Persona "emp-a-agent" with `personaArgs: { "emp-a-agent": { mindset: "sales-kb" } }`
  retrieves from `mindset: "sales-kb"`.
- Persona "emp-b-agent" with `personaArgs: { "emp-b-agent": { mindset: "eng-kb" } }`
  retrieves from `mindset: "eng-kb"`.
- A persona with no explicit grant falls back to `fixedArgs` only (no mindset).
- Revoking a grant (changing the mapping) changes which mindset the persona gets.

The grant is per-persona, not global: changing one persona's mapping does not affect another's.

For a live TKHR KB, the customer points the MCP `url` at their own Asphodel mindset server
(or any MCP server that exposes a `recall` or `ask` tool). The relay carries the persona's
granted mindset as a `tools/call` argument, so the MCP server enforces the scope. The relay
also sanitises and caps retrieved passages (400 chars), drops any that carry an injection
shape or URL, and drops any that would reveal a `must_not_reveal` entry.

### Receipts into the audit chain

The receipt sink (`src/extensions/http-sink.js`) POSTs each turn receipt as JSON to a fixed
HTTPS URL. The receipt carries: `kind`, `persona_id`, `session_hash` (HMAC of the session id,
never the raw id), `turn_index`, `prev_root`, `state_root`, `receipt` (HMAC), `provider`,
`model`, `ms`. It never carries player text, reply text, or the raw session id.

Tested with a collector sink that captures every receipt:
- Consecutive receipts from the same session form a hash-linked chain:
  `receipt[N+1].prev_root == receipt[N].state_root`.
- A gap (dropping a receipt) breaks the chain: `prev_root` does not match.
- Receipts from different sessions do not chain into each other (different `session_hash`,
  no `prev_root` link).
- The `state_root` in each receipt matches the `state_root` returned to the client.

An audit chain consumer (a provenance ledger) receives these receipts and can verify the
chain without reading any content: each receipt carries the hash root and the HMAC, so the
chain is verifiable without the player's words or the model's reply.

### Harness MCP tool-call receipts (check C)

The harness MCP server (`src/harness/mcp-server.js`) appends a receipt for every tools/call
to the relay's audit chain (`src/harness/audit-chain.js`). The re-brief of 2026-12-05 closed
three gaps the audits named in the first version (an unchained HTTP POST, sent after the
write had already run):

**1. The receipt is delivered BEFORE a write runs, and a refused delivery refuses the write.**
A tool that is not a read (anything outside soul.memory_search, soul.identity,
knowledge.recall, tiresias.policy_check, soul.workspace_reuse) gets an `intent` receipt after
the policy and grant checks and before `dispatchTool`. When `AUDIT_SINK_URL` is configured and
the sink does not accept the intent receipt (non-2xx, network error, 5 s timeout), the call is
refused with `receipt_delivery: "failed"` and the backend is never called. After the call, an
`ok` or `error` outcome receipt follows. If that outcome receipt fails to deliver, the result is
still returned, flagged `receipt_delivery: "failed"`: the change has landed and its intent is
already in the chain, and telling the agent "error" would make it repeat a change that landed.
Read tools are receipted once, after the call, and return their result flagged when the sink
refuses (nothing was changed).

**2. The receipts form a real hash chain, verifiable from the head.** Each entry is
`{entity_id, session_hash, tool, outcome, ts, turn_receipt, seq, prev, receipt}`. `prev` is the SHA-256 entry
hash of the previous entry (64 zeros for the first), `seq` counts from 1, and the HMAC receipt
covers every field including `seq` and `prev`. `verifyChain(entries, head, key)` walks from the
head hash down to genesis, recomputing each entry hash and checking each HMAC; a removed entry
leaves a `prev` that resolves to nothing, an altered or reordered entry no longer hashes to the
value its successor names, and an entry the walk does not reach is reported as an orphan. The
head only advances when the sink accepted the entry, and appends are serialised, so concurrent
calls cannot fork the chain and the sink never misses an entry the head counts.

**3. The chain head is read back at `GET /v1/audit/head`** (`handleAuditHead`, wired in
`src/index.js` and so on the self-hosted `host/server.js`, which binds one `AuditChain` per
server as `env.AUDIT_CHAIN`). It needs a valid employee bearer token and answers
`{chain: "nhe-relay/audit-chain/v1", seq, head, genesis}`. An auditor reads the head, fetches
the entries from the sink, and runs `verifyChain`. `tools/spike-t1.00-live.mjs`, named by the
wiring check, does not exist in this repository at any commit (`git log --all --
tools/spike-t1.00-live.mjs` is empty), so there is nothing to wire or remove; the live run on
the reference install is check D, now T1.06's.

Limits, stated: the head lives in the relay process and is not persisted, so a restarted relay
starts a new chain at seq 1; the sink is the durable record. Without `AUDIT_SINK_URL` the
entries are linked and the head advances, but the entries themselves are not kept anywhere, so
only the head is provable. A production install must set `AUDIT_SINK_URL`.

Tested in `test/audit-receipt-chain.test.js` (9 tests) with a real local HTTP sink (a real
socket), each shown RED on a planted fault first:
- Sink returns 500 for soul.memory_write: soul-svc is never called, the call is refused, the
  head stays at seq 0. Sink accepts: the order is intent receipt, write, outcome receipt.
  Planted fault: the write moved back before the delivery check (`dispatchTool` called ahead
  of the intent receipt): both tests RED.
- Three calls give five linked entries, each `prev` equal to the previous entry's hash, and
  `verifyChain` from the head read back by `handleAuditHead` passes; a removed (middle or
  newest), altered or reordered entry fails; four concurrent calls do not fork the chain.
  Planted fault: the previous-hash link dropped (`prev` always genesis): the intact-chain and
  concurrency tests RED.
- `handleAuditHead` answers 401 with no or a forged bearer and 503 with the harness off; over
  a real socket, `host/server.js` answers `GET /v1/audit/head` with 503 harness_disabled (the
  shipped config has the harness off) and an unrouted path with 404. Planted fault: the route
  removed from `src/index.js`: RED.
- `test/audit-sink.test.js` (3 tests) still covers delivery; its HMAC check now covers `seq`
  and `prev`.
- The turn receipt is in the chain (merged with T3.05's walkthrough): each entry also carries
  `turn_receipt`, the HMAC over `{entity_id, session_hash, tool, outcome, ts}` that
  `walkthrough.js` verifies when a harness cites `_meta.turn` in `soul.walkthrough`; the chained
  `receipt` and the entry hash cover it, and `verifyChain` checks it. A call answers
  `_meta: {receipt, turn, audit: {seq, prev, receipt}}`, where `receipt` and `turn.receipt` are
  the turn receipt. Test: the cited `_meta.turn` verifies with `verifyTurnReceipt` and equals
  the sink entry's `turn_receipt`, and an entry with a turn receipt the relay did not issue
  fails with `turn_receipt_invalid`. Planted faults: the chain's turn receipt computed over
  other fields (RED, 4 tests) and `verifyChain` skipping the turn receipt (RED, 1 test).
- Seven mutants in `tools/guard-mutations.mjs` (`node tools/guard-mutations.mjs T1.00`): write
  before the intent receipt, undelivered intent not refusing, previous-hash link dropped, head
  advancing on a refused delivery, route unwired, turn receipt not the walkthrough one,
  `verifyChain` skipping the turn receipt. All seven killed.

### Trusted proxy IP resolution (checks A and B)

The self-hosted Node server (`host/server.js`) now reads `TRUSTED_PROXIES`, a comma-separated
list of IPs or CIDRs (default empty). The `x-forwarded-for` header is trusted only when the
immediate peer (`req.socket.remoteAddress`) is in that list; otherwise the socket address is
used, so a direct client cannot spoof its IP by sending an `X-Forwarded-For` header. Supports
exact IP match and CIDR notation, with IPv6-mapped IPv4 normalisation (`::ffff:127.0.0.1`
matches `127.0.0.1`).

Tested in `test/server.test.js` (8 new tests):
- An untrusted peer 127.0.0.1 carrying `X-Forwarded-For: 9.9.9.9` yields IP 127.0.0.1.
- With 127.0.0.1 in `TRUSTED_PROXIES`, the same header yields 9.9.9.9.
- CIDR match: 203.0.113.50 is trusted under `203.0.113.0/24`; 203.0.114.1 is not.
- `cf-connecting-ip` takes priority over `x-forwarded-for`.
- Planted fault (revert to the old unconditional `x-forwarded-for` read): the "untrusted
  peer yields 127.0.0.1" test goes RED because it yields 9.9.9.9 instead.

The `x-forwarded-for` header read is inside the `isTrustedProxy` branch only (check B).

## Acceptance check status

| Check | Status | Evidence |
|---|---|---|
| A: TRUSTED_PROXIES test | MET | `node --test test/server.test.js`: 15 tests pass, planted fault (unconditional x-forwarded-for) shown RED |
| B: x-forwarded-for only in trusted-proxy branch | MET | `grep -n x-forwarded-for host/server.js`: the header read at line 226 is inside `resolveClientIp` guarded by `isTrustedProxy` |
| C: audit chain receipts | MET | `node --test test/audit-receipt-chain.test.js test/audit-sink.test.js`: 11 tests pass with a real local HTTP sink; write refused before it runs on a refused receipt, hash chain verified from `GET /v1/audit/head`; planted faults (write before the check, previous-hash link dropped, route unwired) each shown RED |
| D: pea-verifier relay-live on reference install | MOVED TO T1.06 | Cristian, 2026-12-05, in the main session: "move it". Not this task's acceptance. |

Check D is not a gap in this task: on 2026-12-05 Cristian moved it into T1.06's acceptance,
since it needs the signed installer and reference install, which do not exist yet. The milestone exit criteria that require the reference install (signed installer,
end-to-end agent provisioning through 10 pipeline steps, independent verifier on reference
install) are milestone-level, not T1.00-level. T1.00 delivers checks A, B and C; D waits for
T1.06.

## Tool-call extension scope

The relay today has no tool use: a turn is one bounded answer, no model-initiated actions.
The per-employee agent product needs agents that can act, not just converse. This section
scopes what adding tool calls would require, without building it.

### What "tool call" means here

A model response includes a `tool_calls` array (OpenAI shape) or `tool_use` content blocks
(Anthropic shape). Each names a tool and its arguments. The relay would need to:

1. **Define the tool surface per persona.** A persona's registry entry would list the tools
   it may call, with JSON Schema for each tool's arguments. This is the grant: persona A
   may call `search_crm`, persona B may not. The config already has `persona_args` for
   knowledge; tool grants would follow the same pattern.

2. **Validate tool calls before execution.** The model's tool call is untrusted output, like
   the reply text today. The relay would: parse the tool name and arguments, check the tool
   is in the persona's granted surface, validate arguments against the schema, and screen
   the arguments for injection (the same `screenInjection` and `containsUrl` checks). A tool
   call that fails any check is dropped (fallback), same as an unsafe reply.

3. **Execute through Tiresias.** In the product architecture, every tool call goes through
   Tiresias-ZT, the policy enforcement point. The relay would forward the validated tool call
   to Tiresias, which decides per-intent: autonomous (execute), supervised (queue for human
   approval), or denied. The relay's existing `tiresias` policy adapter is a stub that denies
   every call; a real adapter would call Tiresias's decision endpoint (which does not exist
   yet, per ARCHITECTURE.md). The tool-call extension therefore depends on Tiresias exposing
   a pre-call decision API, which is a separate workstream (W4).

4. **Return tool results to the model and continue the turn.** A tool call is a
   request-response within a turn: the model calls a tool, the relay executes it (through
   Tiresias), feeds the result back, and the model produces the final reply. This adds a
   second model call per turn (or more, if the model chains tool calls). The spend ceiling
   and time budget already handle multiple provider calls per turn; the turn budget
   (`turn_budget_ms`, ceiling 20s) may need to widen for tool-using agents.

5. **Receipt the tool call.** Each tool call and its result would be committed into the turn
   record (the `chain.turn` object), so the hash chain proves what was called and what was
   returned, without storing the content. The receipt sink would carry a `tool_calls`
   summary (tool name, outcome, ms) alongside the existing fields.

6. **Extend the output check.** The current output check validates `reply.say` (length, no
   URLs, no frame echo, no `must_not_reveal`). Tool calls need their own output check:
   arguments must not contain URLs (unless the tool is a search tool), must not reveal
   `must_not_reveal` entries, and must not echo the frame. The `checkOutput` and `reveals`
   functions are reusable.

### What does NOT change

- The persona model: personas stay server-side, resolved by id.
- The chain: tool calls are committed to the turn record, so the hash chain extends
  naturally.
- The kill switch, limits, and spend ceiling: these run before any provider call and are
  unaffected.
- The receipt sink: it already receives a structured receipt; adding tool-call fields is
  additive.

### Estimated effort

2-3 engineer-weeks for a first version that handles single-turn tool calls (model calls one
tool, relay executes it through Tiresias, model produces final reply). Multi-turn tool
chaining (model calls multiple tools in sequence) is a further 1-2 weeks. The hard dependency
is Tiresias's decision API (W4), not the relay.

## Limitations and open items

1. **Single-process limiter.** `LocalLimiter` is in-process. Multi-process deployments
   (PM2 cluster mode, Kubernetes pods) need an external counter store. SQLite or Redis would
   work; the `CounterStore` interface in `limiter-core.js` is the integration point.

2. **Workers AI binding.** The `env.AI` binding is not available on Node. Self-hosted
   deployments use other providers (OpenAI-compatible, Anthropic, OpenRouter, Ollama Cloud).
   The default `relay.config.js` uses Workers AI; a self-hosted config would use
   `openai-compatible` or `ollama-cloud` instead. The `examples/configs/all-providers.js`
   file shows every kind.

3. **TLS termination.** The Node server listens on plain HTTP. A self-hosted deployment
   behind a reverse proxy (nginx, Caddy) or in a private network does not need TLS on the
   relay itself. If direct TLS is needed, `node:http` can be swapped for `node:https` with
   cert and key paths from env. Not built: the reference install uses a reverse proxy.

4. **Tool-call extension.** Scoped above, not built. Depends on Tiresias W4.

5. **alfredZer0 comparison.** The plan (PLAN.md) frames T1.00 as "the customer's own
   nhe-relay vs alfredZer0." This spike ports nhe-relay to Node and validates the three
   product requirements (isolation, MCP grants, audit chain). alfredZer0 is a single-user
   desktop runtime (Nod fork); it does not provide multi-employee isolation, server-side
   personas, or an audit chain. nhe-relay, ported to Node, is the self-hosted relay for the
   per-employee agent product. alfredZer0 remains the personal-use runtime.

## Files changed

- `src/local-limiter.js` (new): in-process limiter for Node deployments
- `host/server.js` (new): Node HTTP server entry point with TRUSTED_PROXIES support
- `test/server.test.js` (new): 15 tests for the Node server (7 original + 8 trusted-proxy)
- `test/isolation.test.js` (new): 7 tests for multi-employee isolation
- `test/audit-chain.test.js` (new): 4 tests for receipt audit chain
- `test/audit-sink.test.js` (new): 3 tests for AUDIT_SINK_URL receipt delivery
- `src/harness/mcp-server.js` (modified): intent receipt delivered before a write runs, refusal on a failed delivery, `handleAuditHead`
- `src/harness/audit-chain.js` (new): the hash-chained audit log, `verifyChain`
- `src/index.js`, `host/server.js` (modified): `GET /v1/audit/head` route, one `AuditChain` per server
- `test/audit-receipt-chain.test.js` (new): 8 tests for the three gaps of the 2026-12-05 re-brief
- `tools/guard-mutations.mjs` (modified): seven T1.00 mutants, optional name filter; the run logic is exported (`runGuards`, `killedBy`, `tail`, `pattern`) and runs only as the entry point
- `test/guard-mutations.test.js` (new): 9 tests that drive the mutation runner on a scratch project (2026-12-06 re-brief: its off-by-one mutant survived). Each was shown red on 12 planted faults in the runner (empty-filter check, fail count, tail length, summary count, exit code, argv index, NODE_TEST_CONTEXT kept, survivor and CANNOT TELL not counted, exit status ignored, file not restored, entry guard off)
- `docs/spike-t1.00.md` (new): this report

## How to re-check

```bash
node --test                                    # 542 tests, 0 failures
node --test test/server.test.js                # 15 tests (check A)
grep -n x-forwarded-for host/server.js         # header read only inside isTrustedProxy (check B)
node --test test/audit-receipt-chain.test.js test/audit-sink.test.js   # 11 tests (check C)
node tools/guard-mutations.mjs T1.00           # the seven audit-chain mutants, all killed
node --test test/guard-mutations.test.js       # 9 tests of the mutation runner itself
node host/server.js                             # starts on 127.0.0.1:8787
curl http://127.0.0.1:8787/health              # {"ok":true,"service":"nhe-relay",...}
```

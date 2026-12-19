# Harness Setup Guide (D20)

This guide shows how to connect an employee AI coding harness to the customer relay, which
brokers soul-svc (memory, identity, session), Asphodel knowledge, and Tiresias policy.

Every call a harness makes to a relay tool is decided by Tiresias and receipted (the relay issues a
chained HMAC receipt for each tool call). The harness's own model calls are outside this path: it
sends them straight to its model provider, so the relay does not see, decide or receipt them. The relay keeps no state of its own: the token is stateless, the
receipt is verifiable without storing content. The one write it makes is the task walkthrough
(`soul.walkthrough`, D21 item 1), which it stores in the configured soul-svc only when that soul-svc
is local (docs/walkthrough-t3.05.md).

## Prerequisites

1. The relay is running on the customer infrastructure (see DEPLOY.md).
2. The relay config has a `harness` section (see `examples/configs/harness-mode.js`).
3. The employee is registered in the config with an `id`, `entity_id`, and `credential` (the
   name of an env var holding their login secret).
4. The employee has their login credential (from the customer vault, not in any config file).

## Step 1: Log in and get a bearer token

The employee logs in once (the token lasts `token_ttl_sec`, default 1 hour):

```
curl -X POST https://relay.customer.internal/v1/login \
  -H "Content-Type: application/json" \
  -d '{"employee_id":"emp-001","credential":"their-secret-value"}'
```

Response:
```json
{"token":"<bearer-token>","entity_id":"agent-emp-001","exp":1700003600}
```

The token is a signed payload: `base64url({emp,ent,exp}) . hex(HMAC-SHA256(key,payload))`.
It carries no secret value. The relay verifies it on every MCP request.

## Step 2: Connect your harness

Each harness has its own config format. Templates are in `examples/harness/`.

### Claude Code

Place at `.claude/mcp.json` in the project root (or merge into `~/.claude/settings.json`):

```json
{
  "mcpServers": {
    "saluca-relay": {
      "type": "url",
      "url": "https://relay.customer.internal/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

Template: `examples/harness/claude-code.json`

### Cursor

Place at `.cursor/mcp.json` in the project root:

```json
{
  "mcpServers": {
    "saluca-relay": {
      "type": "streamableHttp",
      "url": "https://relay.customer.internal/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

Template: `examples/harness/cursor.json`

### OpenCode

Merge into the OpenCode config file:

```json
{
  "mcp": {
    "saluca-relay": {
      "type": "streamableHttp",
      "url": "https://relay.customer.internal/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

Template: `examples/harness/opencode.json` (plain JSON, so it can be validated and parsed; merge its `mcp` entry into your own `opencode.json`, replace the URL with the customer relay address and `REPLACE_WITH_LOGIN_TOKEN` with the bearer from `/v1/login`)

### Codex CLI

Merge into `~/.codex/config.toml`:

```toml
[mcp_servers.saluca-relay]
type = "streamable-http"
url = "https://relay.customer.internal/mcp"

[mcp_servers.saluca-relay.headers]
Authorization = "Bearer <token>"
```

Template: `examples/harness/codex.toml`

## Step 3: Available tools

The relay exposes these MCP tools (visible via `tools/list`):

| Tool | Backend | Description |
|---|---|---|
| `soul.session_init` | soul-svc `soul_session_init` | Initialize a soul session (`session_id` required) |
| `soul.memory_search` | soul-svc `soul_memory_search` | Search the agent memory (`k` is sent as `limit`) |
| `soul.memory_write` | soul-svc `soul_memory_write` | Write a memory (`session_id` and `content` required) |
| `soul.identity` | soul-svc `soul_identity` | Return the agent identity and anchor count |
| `knowledge.recall` | Asphodel | Retrieve passages from curated company knowledge sets |
| `tiresias.policy_check` | Tiresias | Check whether a proposed action is allowed |

Each call is:
- **Authenticated**: the bearer token resolves to the employee and entity identity.
- **Policy-checked**: Tiresias decides allow or deny before the backend is called.
- **Receipted**: the relay issues a chained HMAC receipt (in `_meta.receipt`), verifiable
  without storing content.

### Tiresias decision contract (fail closed)

`harness.tiresias` is required when the harness is enabled; a config without it refuses to load.
The relay speaks `tiresias.enterprise.decision/v2` to `POST /cp/enterprise/decision` with
`Authorization: Bearer <relay credential>`, body `{contract, agent, acting_as, method, path, site?,
tool: {name, arguments}}` with the employee id as `acting_as`. A call proceeds only on HTTP 200 with
`decision: "allow"`. `supervised` returns "Approval required" and does not run the call (see the
approval channel below); anything else, a missing or malformed credential and any transport failure
are refusals.

**The relay holds a relay credential, never the Tiresias admin key.** A Tiresias admin issues one
credential per relay with `POST /admin/relay-credentials` (`{tenant, site?, label?}`); it looks like
`tzr_<16 hex>_<64 hex>`, is shown once, opens only the decision endpoint, answers only for that
tenant's agents, and is revoked (`DELETE /admin/relay-credentials/{id}`) or rotated
(`POST /admin/relay-credentials/{id}/rotate`) without touching any other relay. Store it as a Worker
secret (`wrangler secret put TIRESIAS_RELAY_CREDENTIAL`) and name that variable in `secret`. The relay
refuses to send any value not shaped like a relay credential, and the config refuses a `secret` whose
variable name contains `ADMIN`. If the credential is bound to a site, set `site` to the same value.

Grants are explicit: each employee needs a `grants` list and a bare `"*"` is refused. The contract files
are vendored from tiresias-zt at the commit in `contracts/tiresias-enterprise-decision/PIN.json`; check
them with `node tools/check-contract-pin.mjs` (add `--fetch` to compare against the pinned source).

### Supervised calls and the approval channel (`harness.approval`, mandatory)

A call Tiresias grades `supervised` creates one proposal (the real tool name and arguments) at the
approval channel, `tiresias.enterprise.approval/v1` at `POST /cp/enterprise/approval`, and returns
"Approval required ... Pending approval id: apr_..."; the call does not run. It runs only when the
caller repeats it with the signed approval as `_approval`, and then only once: approve runs it once,
deny or expiry never runs it (a retry gets a new approval id), and an approval channel that cannot be
reached is a refusal. A timeout is never an approval.

Run once needs a durable journal on the Node host: set `NHE_RELAY_APPROVAL_JOURNAL` to a file path
on a persistent volume. Without it every approved call is refused (`approval_run_once_not_durable`).
The host keeps `<journal>.lock` (holder id and lease expiry) and `<journal>.id` beside it. A journal
that goes missing or is replaced after it existed is refused (`approval_run_once_store_unreadable`)
until an operator restores it; a lock file whose lease cannot be read is never taken over.

The lease only keeps two relays from fighting over the journal; it is wall-clock best effort and run
once does not rest on it. Each owner of the journal writes a fence marker (`{"fence": n}`, one above
the highest in the journal) when it takes the journal, and every redemption reads the journal before
and after it writes its record: a newer fence, or its own record missing, is a refusal and the call
does not run. A relay that stalled past its lease (a GC pause, a suspended VM, a slow clock) may still
append one record after it lost the journal, which only burns that approval id; it can never run a
call. If the host crashes in the middle of compacting the journal, the journal is left at
`<journal>.compacting` and every supervised call is refused until an operator renames that file back
to the journal path (it holds every record).

**Decided by Cristian 2026-12-16:** "The relay refuses supervised calls until POST
/cp/enterprise/approval exists (built by T1.32); harness.approval is mandatory (Cristian 2026-12-16,
'2 go')." Until that endpoint exists every supervised call is refused, and
`contracts/tiresias-enterprise-approval/PIN.json` keeps `verified: false`. An unverified pin never
lets a call through: the relay has no switch that skips the approval channel, and a channel that
does not answer is a refusal. T1.32 builds the endpoint, sets `verified: true` and adds a test
against the real endpoint.

**Migration (existing configs).** `harness.approval` is required whenever `harness.enabled` is true.
A config written before T1.16 has no such block and stops loading with:

```
HarnessConfigError: harness.approval: required when harness is enabled: a supervised call needs an approval channel to create a proposal at
```

Add the block (see `examples/configs/harness-mode.js`):

```js
"approval": {
  "url": "https://<tiresias>/cp/enterprise/approval",
  "secret": "TIRESIAS_RELAY_CREDENTIAL",   // env var name of the relay credential (tzr_...), never an ADMIN key
  "signing_key": "APPROVAL_SIGNING_KEY",   // env var name of the shared HMAC key (32+ characters, 10+ distinct)
  "agent": "<registry agent slug>",
  "timeout_ms": 1000
  // "site": "<site slug>" when the relay credential is bound to a site
}
```

and set the two variables it names (`wrangler secret put ...` on the Worker, the environment on the
Node host) plus `NHE_RELAY_APPROVAL_JOURNAL` on the Node host. There is no flag to turn the approval
channel off: a harness without one does not start.

### soul-svc MCP contract (one agent per instance)

The relay forwards `soul.session_init`, `soul.memory_search`, `soul.memory_write` and
`soul.identity` to the soul-svc MCP server under soul-svc's own tool names (the second column above).
The name map is explicit in `src/harness/tools.js` (`SOUL_FORWARD`); soul-svc answers
`unknown tool` to any other name. The other `soul.*` tools (walkthrough, plan, workspace) are handled
inside the relay and are never forwarded under their own name; `soul.walkthrough` then stores its
sealed artifact with soul-svc's `soul_memory_write` (a local soul-svc only). The soul-svc side is pinned in
`contracts/soul-mcp/tools.json` (from soul-svc `mcp_server.py`); `test/soul-contract.test.js` fails
when a forwarded tool maps to a name that file does not list.

- **Path and transport.** soul-svc mounts its MCP server at `/mcp/sse` with the MCP SSE transport
  (GET opens the event stream, messages are POSTed to the endpoint the stream names). Configure
  `harness.soul.url` as `https://<soul-svc>/mcp/sse` with `"transport": "sse"`. A url ending in `/sse`
  with the `http` transport is refused at config load. The relay posts only to an endpoint on the same
  origin as `url`.
- **Mounted only with `SOUL_MCP_EXPECTED_AGENT_ID`.** soul-svc mounts the MCP server only when it
  runs with `SOUL_MCP_EXPECTED_AGENT_ID` set; without it `/mcp/sse` does not exist.
- **One soul-svc instance serves one agent.** soul-svc checks that the bearer the relay sends
  (`harness.soul.secret`) resolves to `SOUL_MCP_EXPECTED_AGENT_ID` and refuses every call otherwise.
  The relay does not send `entity_id` or `employee_id` to soul-svc (soul-svc does not read them), so
  every employee whose grants reach the forwarded `soul.*` tools reads and writes that one agent's
  memory. Run one soul-svc instance (and one relay soul block) per employee agent.
- **Errors stay errors.** A soul-svc answer with `isError` (an unknown tool, a foreign identity) is
  returned to the harness as an error and receipted as `error`, never as a success.
- **Known soul-svc defect (2026-12-05).** At soul-svc `2e93e98` `mount_soul_mcp` gives its sub-app
  `Route(path)` under `app.mount(path, ...)`, so the SSE handler answers at `/mcp/sse/mcp/sse`, not
  `/mcp/sse`. The relay targets the intended `/mcp/sse`; soul-svc owns the fix (the inner route
  should be `/`). Until then a live relay to soul-svc call does not connect.

## Step 4: Verify the connection

After connecting, the harness should be able to list tools and call them. A quick test:

```bash
# Initialize the MCP session
curl -X POST https://relay.customer.internal/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}'

# List tools (requires bearer token)
curl -X POST https://relay.customer.internal/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
```

## Security notes

- The bearer token is short-lived (default 1 hour). The harness needs to re-login when it expires.
- The relay stores no sessions, no tokens, no transcripts. Every verification is stateless.
- The employee credential is a secret NAME in the config (e.g. `EMP_001_CREDENTIAL`); the value
  lives in the customer vault, never in a config file or a log.
- The relay proxies to soul-svc and Asphodel over HTTPS with its own backend secrets, so the
  harness never sees the backend credentials.
- Tiresias policy is checked before every backend call. A deny returns an error result with a
  reason, and a receipt for the denied call.

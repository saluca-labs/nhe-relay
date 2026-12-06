# Harness Setup Guide (D20)

This guide shows how to connect an employee AI coding harness to the customer relay, which
brokers soul-svc (memory, identity, session), Asphodel knowledge, and Tiresias policy.

Every model call is decided by Tiresias. Every turn is receipted (the relay issues a chained
HMAC receipt for each tool call). The relay keeps no state of its own: the token is stateless, the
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

### Audit chain (AUDIT_SINK_URL, GET /v1/audit/head)

Every receipt is an entry in one hash chain (`src/harness/audit-chain.js`): it carries `seq`
and `prev`, the hash of the entry before it, and the HMAC covers both. Set `AUDIT_SINK_URL`
(and optionally `AUDIT_SINK_SECRET`, sent as a bearer) and each entry is POSTed there as JSON;
the chain head only advances when the sink answers 2xx. A tool that is not a read is
receipted (`outcome: "intent"`) BEFORE it runs, and is refused without running when the sink
does not accept that receipt. `GET /v1/audit/head` (employee bearer required) returns
`{chain, seq, head, genesis}`; verify the sink's entries with `verifyChain(entries, head, key)`.
Without `AUDIT_SINK_URL` only the head is kept, in the relay process, and it restarts at seq 1
when the relay restarts: a production install must set the sink.

### Tiresias decision contract (fail closed)

`harness.tiresias` is required when the harness is enabled; a config without it refuses to load.
The relay speaks `tiresias.enterprise.decision/v2` to `POST /cp/enterprise/decision` with
`Authorization: Bearer <relay credential>`, body `{contract, agent, acting_as, method, path, site?,
tool: {name, arguments}}` with the employee id as `acting_as`. A call proceeds only on HTTP 200 with
`decision: "allow"`. `supervised` returns "Approval required" and does not run the call; anything else,
a missing or malformed credential and any transport failure are refusals.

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

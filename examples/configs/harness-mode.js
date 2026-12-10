// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

export default {
  "_note": "Example relay config for harness mode (D20). The relay acts as an MCP server that harnesses (Claude Code, OpenCode, Codex, Cursor) connect to. It brokers soul-svc (memory, identity, session), Asphodel knowledge, and Tiresias policy. Copy into relay.config.js and adjust URLs and secret names. soul: soul-svc serves its MCP server at /mcp/sse over the SSE transport, and mounts it only when it runs with SOUL_MCP_EXPECTED_AGENT_ID set. One soul-svc instance serves one agent: SOUL_RELAY_KEY must be a bearer that resolves to that agent, or soul-svc refuses every call. Every employee whose grants reach soul.* tools lands in that one agent's memory, so give each employee agent its own soul-svc instance and relay.",
  "llm": [
    {
      "id": "primary",
      "kind": "openai-compatible",
      "base_url": "https://tiresias-proxy.customer.internal/v1",
      "model": "gpt-4o",
      "timeout_ms": 8000,
      "price": { "flat": true }
    }
  ],
  "turn_budget_ms": 15000,
  "max_output_tokens": 2048,
  "spend": {
    "daily_usd_ceiling": 25
  },
  "cors": {
    "origins": [],
    "allow_localhost": false
  },
  "policy": {
    "kind": "tiresias",
    "url": "https://tiresias.customer.internal/api",
    "secret": "TIRESIAS_RELAY_KEY",
    "timeout_ms": 1000
  },
  "harness": {
    "enabled": true,
    "token_ttl_sec": 3600,
    "employees": [
      {
        "id": "emp-001",
        "entity_id": "agent-emp-001",
        "credential": "EMP_001_CREDENTIAL",
        "grants": ["soul.*", "knowledge.recall", "tiresias.policy_check"]
      }
    ],
    "soul": {
      "url": "https://soul-svc.customer.internal/mcp/sse",
      "transport": "sse",
      "secret": "SOUL_RELAY_KEY",
      "timeout_ms": 5000
    },
    "knowledge": {
      "url": "https://mindsets.asphodel.ai/mcp",
      "secret": "ASPHODEL_TOKEN",
      "timeout_ms": 5000,
      "k": 3
    },
    "tiresias": {
      "url": "https://tiresias.customer.internal/cp/enterprise/decision",
      "secret": "TIRESIAS_RELAY_CREDENTIAL",
      "agent": "customer-agent-slug",
      "path_prefix": "/mcp/tools",
      "timeout_ms": 1000
    },
    "approval": {
      "url": "https://tiresias.customer.internal/cp/enterprise/approval",
      "secret": "TIRESIAS_RELAY_CREDENTIAL",
      "signing_key": "APPROVAL_SIGNING_KEY",
      "agent": "customer-agent-slug",
      "timeout_ms": 1000
    }
  }
};

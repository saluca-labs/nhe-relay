// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// T1.00 check C: receipts into the audit chain via AUDIT_SINK_URL.
// When AUDIT_SINK_URL is configured, receiptFor posts the receipt (fields plus HMAC)
// to that URL. This test uses a real local HTTP listener (a real socket, not a stub)
// and verifies that after one successful tool call the listener received exactly one
// receipt whose HMAC verifies with RELAY_HMAC_KEY.

import { describe, it, expect } from "./expect.js";
import { handleLogin, handleMcp } from "../src/harness/mcp-server.js";
import { loadHarnessConfig } from "../src/harness/config.js";
import { issueToken } from "../src/harness/login.js";
import { checkReceipt } from "../src/chain.js";
import { receiptFields } from "../src/harness/audit-chain.js";
import { TEST_RELAY_CREDENTIAL } from "./support/relay-credential.js";
import http from "node:http";

const HMAC = "test-only-hmac-key-0123456789abcdef0123456789";
const NOW = 1_700_000_000_000;

function harnessConfig(over = {}) {
  return loadHarnessConfig({
    enabled: true,
    token_ttl_sec: 3600,
    employees: [
      { id: "emp-001", entity_id: "agent-emp-001", credential: "EMP_001_KEY", grants: ["soul.*", "knowledge.*", "tiresias.*"] }
    ],
    soul: { url: "https://soul-svc.test/mcp", secret: "SOUL_KEY", timeout_ms: 2000 },
    knowledge: { url: "https://kb.test/mcp", secret: "KB_KEY", timeout_ms: 2000, k: 3 },
    tiresias: { url: "https://tiresias.test/api", secret: "TIRESIAS_KEY", agent: "acme", timeout_ms: 1000 },
    ...over
  });
}

function env(over = {}) {
  return { RELAY_ENABLED: "yes", RELAY_HMAC_KEY: HMAC, EMP_001_KEY: "emp-secret-001", SOUL_KEY: "soul-secret", KB_KEY: "kb-secret", TIRESIAS_KEY: TEST_RELAY_CREDENTIAL, ...over };
}

function deps(over = {}) {
  return {
    harness: harnessConfig(),
    headers: new Headers(),
    fetcher: async () => new Response("{}", { status: 200 }),
    env: env(),
    now: () => NOW,
    log: () => {},
    ...over
  };
}

async function authDeps(over = {}) {
  const { token } = await issueToken(HMAC, { employeeId: "emp-001", entityId: "agent-emp-001", ttlSec: 3600, now: NOW });
  const h = new Headers({ authorization: "Bearer " + token });
  return deps({ headers: h, ...over });
}

async function makeListener(returnStatus = 200) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      try {
        received.push(JSON.parse(body));
      } catch {
        received.push(null);
      }
      res.writeHead(returnStatus, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return { server, url: `http://127.0.0.1:${addr.port}`, received };
}

describe("audit chain: receipt delivery via AUDIT_SINK_URL", () => {
  it("posts exactly one receipt to the listener after a successful tool call, HMAC verifies", async () => {
    const listener = await makeListener(200);
    try {
      const soulResp = JSON.stringify({
        jsonrpc: "2.0", id: 1,
        result: { isError: false, content: [{ type: "text", text: "ok" }] }
      });
      const fetcher = async (url, init) => {
        if (url === "https://soul-svc.test/mcp") return new Response(soulResp, { status: 200, headers: { "content-type": "application/json" } });
        if (url === "https://tiresias.test/api") return new Response(JSON.stringify({ contract: "tiresias.enterprise.decision/v2", decision: "allow" }), { status: 200, headers: { "content-type": "application/json" } });
        return fetch(url, init);
      };
      const d = await authDeps({
        fetcher,
        env: env({ AUDIT_SINK_URL: listener.url }),
      });
      const r = await handleMcp(
        { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "soul.identity", arguments: {} } },
        env({ AUDIT_SINK_URL: listener.url }),
        d
      );
      expect(r.status).toBe(200);
      expect(r.body.result.isError).toBe(false);
      expect(r.body.result._meta.receipt).toMatch(/^[0-9a-f]{64}$/);

      // The listener received exactly one receipt.
      expect(listener.received.length).toBe(1);
      const posted = listener.received[0];
      expect(posted.tool).toBe("soul.identity");
      expect(posted.outcome).toBe("ok");
      expect(posted.receipt).toMatch(/^[0-9a-f]{64}$/);

      // The HMAC verifies with RELAY_HMAC_KEY, over the call fields and its chain position.
      expect(Number.isSafeInteger(posted.seq)).toBe(true);
      expect(posted.prev).toMatch(/^[0-9a-f]{64}$/);
      const valid = await checkReceipt(HMAC, receiptFields(posted), posted.receipt);
      expect(valid).toBe(true);
    } finally {
      listener.server.close();
    }
  });

  it("refuses a non-read tool call when the audit sink returns an error", async () => {
    const listener = await makeListener(500);
    try {
      const soulResp = JSON.stringify({
        jsonrpc: "2.0", id: 1,
        result: { isError: false, content: [{ type: "text", text: "written" }] }
      });
      const fetcher = async (url, init) => {
        if (url === "https://soul-svc.test/mcp") return new Response(soulResp, { status: 200, headers: { "content-type": "application/json" } });
        if (url === "https://tiresias.test/api") return new Response(JSON.stringify({ contract: "tiresias.enterprise.decision/v2", decision: "allow" }), { status: 200, headers: { "content-type": "application/json" } });
        return fetch(url, init);
      };
      const d = await authDeps({
        fetcher,
        env: env({ AUDIT_SINK_URL: listener.url }),
      });
      // soul.memory_write is a non-read tool: a failed delivery must refuse the call.
      const r = await handleMcp(
        { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "soul.memory_write", arguments: { content: "test" } } },
        env({ AUDIT_SINK_URL: listener.url }),
        d
      );
      expect(r.status).toBe(200);
      expect(r.body.result.isError).toBe(true);
      expect(r.body.result._meta.receipt_delivery).toBe("failed");
      expect(r.body.result.content[0].text).toContain("refused");
    } finally {
      listener.server.close();
    }
  });

  it("returns the result for a read tool call even when the audit sink fails", async () => {
    const listener = await makeListener(500);
    try {
      const soulResp = JSON.stringify({
        jsonrpc: "2.0", id: 1,
        result: {
          isError: false,
          content: [{ type: "text", text: "Found 1 memory." }],
          structuredContent: { passages: [{ text: "likes tea", source: "memory", id: "mem:1" }] }
        }
      });
      const fetcher = async (url, init) => {
        if (url === "https://soul-svc.test/mcp") return new Response(soulResp, { status: 200, headers: { "content-type": "application/json" } });
        if (url === "https://tiresias.test/api") return new Response(JSON.stringify({ contract: "tiresias.enterprise.decision/v2", decision: "allow" }), { status: 200, headers: { "content-type": "application/json" } });
        return fetch(url, init);
      };
      const d = await authDeps({
        fetcher,
        env: env({ AUDIT_SINK_URL: listener.url }),
      });
      // soul.memory_search is a read tool: the result is returned despite delivery failure.
      const r = await handleMcp(
        { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "soul.memory_search", arguments: { query: "preferences" } } },
        env({ AUDIT_SINK_URL: listener.url }),
        d
      );
      expect(r.status).toBe(200);
      expect(r.body.result.isError).toBe(false);
      expect(r.body.result._meta.receipt_delivery).toBe("failed");
    } finally {
      listener.server.close();
    }
  });
});
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// T2.14: the relay to soul-svc MCP contract.
// contracts/soul-mcp/tools.json is pinned from soul-svc mcp_server.py. This test reads it, so it
// fails with the fixture removed. It checks that every soul.* tool the relay forwards maps to a
// soul-svc tool name in the fixture (soul_session_init, not the stripped session_init), that the
// arguments fit the soul-svc schema, that the relay speaks the SSE transport soul-svc mounts, and
// that the example config points at the mounted path.

import { readFileSync } from "node:fs";
import { describe, it, expect } from "./expect.js";
import { handleMcp, sseEvents } from "../src/harness/mcp-server.js";
import { loadHarnessConfig, HarnessConfigError } from "../src/harness/config.js";
import { issueToken } from "../src/harness/login.js";
import { TOOLS, SOUL_FORWARD, SOUL_LOCAL, soulCallParams } from "../src/harness/tools.js";
import { TEST_RELAY_CREDENTIAL } from "./support/relay-credential.js";
import { loadConfig } from "../src/config.js";
import example from "../examples/configs/harness-mode.js";

const FIXTURE = JSON.parse(readFileSync(new URL("../contracts/soul-mcp/tools.json", import.meta.url), "utf8"));
const SOUL_TOOLS = new Map(FIXTURE.tools.map((t) => [t.name, t]));

const HMAC = "test-only-hmac-key-0123456789abcdef0123456789";
const NOW = 1_700_000_000_000;
const SOUL_URL = "https://soul-svc.test/mcp/sse";
const TIRESIAS_URL = "https://tiresias.test/api";

function harness(soulOver = {}) {
  return loadHarnessConfig({
    enabled: true,
    employees: [{ id: "emp-001", entity_id: "agent-emp-001", credential: "EMP_001_KEY", grants: ["soul.*"] }],
    soul: { url: SOUL_URL, secret: "SOUL_KEY", timeout_ms: 2000, transport: "sse", ...soulOver },
    tiresias: { url: TIRESIAS_URL, secret: "TIRESIAS_KEY", agent: "acme", timeout_ms: 1000 },
    approval: { url: "https://tiresias.test/cp/enterprise/approval", secret: "TIRESIAS_KEY", signing_key: "APPROVAL_SIGNING_KEY", agent: "acme", timeout_ms: 1000 }
  });
}

function env() {
  return { RELAY_ENABLED: "yes", RELAY_HMAC_KEY: HMAC, EMP_001_KEY: "emp-secret-001", SOUL_KEY: "soul-secret", TIRESIAS_KEY: TEST_RELAY_CREDENTIAL };
}

/**
 * A fake soul-svc MCP server with the behaviour of mcp_server.py over SseServerTransport: GET
 * opens the stream and sends an `endpoint` event, each POST to the endpoint is answered 202 and
 * its reply goes out on the stream. tools/call answers "unknown tool: <name>" for any name not in
 * the pinned fixture, exactly as soul-svc does (mcp_server.py 500-504).
 */
function fakeSoul({ endpoint = "/mcp/sse/messages/?session_id=abc", getStatus = 200, answer = true } = {}) {
  const seen = { gets: [], posts: [] };
  let ctl;
  const enc = new TextEncoder();
  const send = (event, data) => ctl.enqueue(enc.encode(`event: ${event}\r\ndata: ${data}\r\n\r\n`));
  const fetcher = async (url, init = {}) => {
    if (url === TIRESIAS_URL)
      return new Response(JSON.stringify({ contract: "tiresias.enterprise.decision/v2", decision: "allow" }), { status: 200, headers: { "content-type": "application/json" } });
    if (init.method === "GET" && url === SOUL_URL) {
      seen.gets.push({ url, headers: init.headers });
      if (getStatus !== 200) return new Response("no", { status: getStatus });
      const body = new ReadableStream({ start(c) { ctl = c; } });
      init.signal?.addEventListener("abort", () => { try { ctl.error(new Error("aborted")); } catch { /* closed */ } });
      send("endpoint", endpoint);
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (init.method === "POST") {
      const msg = JSON.parse(init.body);
      seen.posts.push({ url, headers: init.headers, msg });
      if (!answer) return new Response("Accepted", { status: 202 });
      if (msg.method === "initialize")
        send("message", JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "soul-mcp", version: "1.0.0" } } }));
      if (msg.method === "tools/call") {
        const known = SOUL_TOOLS.has(msg.params.name);
        const text = known ? JSON.stringify({ ok: true, tool: msg.params.name }) : FIXTURE.unknown_tool_text_prefix + msg.params.name;
        send("message", JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }], isError: !known } }));
      }
      return new Response("Accepted", { status: 202 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetcher, seen, close: () => ctl.close() };
}

async function call(tool, args, soul, h = harness()) {
  const { token } = await issueToken(HMAC, { employeeId: "emp-001", entityId: "agent-emp-001", ttlSec: 3600, now: NOW });
  const deps = { harness: h, headers: new Headers({ authorization: "Bearer " + token }), fetcher: soul.fetcher, env: env(), now: () => NOW, log: () => {} };
  const r = await handleMcp({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: tool, arguments: args } }, env(), deps);
  return r.body.result;
}

/** The message fn throws, or "" when it does not throw. expect().toThrow() here takes no matcher. */
function thrown(fn) {
  try { fn(); } catch (e) { return e instanceof Error ? e.message : String(e); }
  return "";
}

const soulCalls = (seen) => seen.posts.filter((p) => p.msg.method === "tools/call").map((p) => p.msg.params);

describe("soul MCP contract fixture (pinned from soul-svc mcp_server.py)", () => {
  it("is present and names the soul_* tools and the /mcp/sse SSE mount", () => {
    expect(FIXTURE.source.file).toBe("mcp_server.py");
    expect(FIXTURE.tools.length).toBe(15);
    for (const t of FIXTURE.tools) expect(t.name).toMatch(/^soul_[a-z_]+$/);
    expect(FIXTURE.mount.path).toBe("/mcp/sse");
    expect(FIXTURE.mount.transport).toBe("sse");
    expect(FIXTURE.mount.enabled_by_env).toBe("SOUL_MCP_EXPECTED_AGENT_ID");
    expect(FIXTURE.mount.agents_per_instance).toBe(1);
  });
});

describe("relay soul.* tools map to soul-svc tool names", () => {
  const relaySoul = TOOLS.map((t) => t.name).filter((n) => n.startsWith("soul."));

  it("every relay soul.* tool is either handled locally or forwarded, never both or neither", () => {
    for (const n of relaySoul) {
      const fwd = Object.hasOwn(SOUL_FORWARD, n);
      expect(fwd !== SOUL_LOCAL.includes(n), n).toBe(true);
    }
    for (const n of [...Object.keys(SOUL_FORWARD), ...SOUL_LOCAL]) expect(relaySoul, n).toContain(n);
  });

  it("every forwarded soul.* tool maps to a name in the fixture, never the stripped name", () => {
    expect(Object.keys(SOUL_FORWARD).length).toBe(4);
    for (const [relay, m] of Object.entries(SOUL_FORWARD)) {
      expect(SOUL_TOOLS.has(m.tool), `${relay} -> ${m.tool}`).toBe(true);
      expect(m.tool).not.toBe(relay.replace("soul.", ""));
      expect(soulCallParams(relay, {}).name).toBe(m.tool);
    }
  });

  it("forwarded arguments fit the soul-svc schema: known properties, every soul-svc required one required", () => {
    for (const [relay, m] of Object.entries(SOUL_FORWARD)) {
      const schema = TOOLS.find((t) => t.name === relay).inputSchema;
      const soul = SOUL_TOOLS.get(m.tool);
      const sent = Object.keys(soulCallParams(relay, Object.fromEntries(Object.keys(schema.properties).map((k) => [k, 1]))).arguments);
      for (const p of sent) expect(soul.properties, `${relay} sends ${p}`).toContain(p);
      const required = Object.keys(soulCallParams(relay, Object.fromEntries((schema.required ?? []).map((k) => [k, 1]))).arguments);
      for (const p of soul.required) expect(required, `${relay} must require ${p}`).toContain(p);
    }
  });

  it("an unmapped soul.* tool fails closed in the relay", () => {
    expect(thrown(() => soulCallParams("soul.session_payload", {}))).toMatch(/no soul-svc mapping/);
    expect(thrown(() => soulCallParams("soul.walkthrough", {}))).toMatch(/no soul-svc mapping/);
  });
});

describe("relay to soul-svc over the SSE transport", () => {
  it("soul.session_init reaches soul-svc as soul_session_init and is not refused as an unknown tool", async () => {
    const soul = fakeSoul();
    const r = await call("soul.session_init", { session_id: "s-1", persona: "atom" }, soul);
    expect(r.isError).toBe(false);
    expect(soulCalls(soul.seen)).toEqual([{ name: "soul_session_init", arguments: { session_id: "s-1", persona: "atom" } }]);
  });

  it("every SOUL_LOCAL tool is handled in the relay and never reaches soul-svc", async () => {
    expect(SOUL_LOCAL.length).toBe(6);
    for (const relay of SOUL_LOCAL) {
      const soul = fakeSoul();
      const r = await call(relay, {}, soul);
      expect(soul.seen.gets.length, relay).toBe(0);
      expect(soul.seen.posts.length, relay).toBe(0);
      const text = r.content?.[0]?.text ?? "";
      expect(text, relay).not.toContain("no soul-svc mapping");
      expect(text, relay).not.toContain("no local handler");
    }
  });

  it("every forwarded tool is answered by the fake soul-svc without an unknown-tool refusal", async () => {
    const args = { "soul.session_init": { session_id: "s" }, "soul.memory_search": { query: "q" }, "soul.memory_write": { session_id: "s", content: "c" }, "soul.identity": {} };
    for (const relay of Object.keys(SOUL_FORWARD)) {
      const soul = fakeSoul();
      const r = await call(relay, args[relay], soul);
      expect(r.isError, relay).toBe(false);
      expect(r.content[0].text, relay).not.toContain(FIXTURE.unknown_tool_text_prefix);
    }
  });

  it("memory_search sends k as soul-svc's limit, and no entity_id or employee_id", async () => {
    const soul = fakeSoul();
    await call("soul.memory_search", { query: "tea", k: 2 }, soul);
    expect(soulCalls(soul.seen)).toEqual([{ name: "soul_memory_search", arguments: { query: "tea", limit: 2 } }]);
  });

  it("follows the MCP SSE handshake on the endpoint the stream names, with the relay's bearer", async () => {
    const soul = fakeSoul();
    await call("soul.identity", {}, soul);
    expect(soul.seen.gets.length).toBe(1);
    expect(soul.seen.gets[0].headers.authorization).toBe("Bearer soul-secret");
    expect(soul.seen.posts.map((p) => p.msg.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    for (const p of soul.seen.posts) {
      expect(p.url).toBe("https://soul-svc.test/mcp/sse/messages/?session_id=abc");
      expect(p.headers.authorization).toBe("Bearer soul-secret");
    }
  });

  it("refuses an endpoint on another origin and never posts the bearer there", async () => {
    const soul = fakeSoul({ endpoint: "https://evil.test/messages/?session_id=x" });
    const r = await call("soul.identity", {}, soul);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("another origin");
    expect(soul.seen.posts.length).toBe(0);
  });

  it("fails closed when the stream is refused", async () => {
    const r = await call("soul.identity", {}, fakeSoul({ getStatus: 404 }));
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("HTTP 404");
  });

  it("fails closed at the timeout when soul-svc never answers", async () => {
    const t0 = Date.now();
    const r = await call("soul.identity", {}, fakeSoul({ answer: false }), harness({ timeout_ms: 200 }));
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("timed out");
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("fails closed when soul-svc's own answer is an error (a foreign identity, an unknown tool)", async () => {
    const soul = fakeSoul();
    const fetcher = soul.fetcher;
    soul.fetcher = async (url, init = {}) => {
      if (init.method === "POST" && JSON.parse(init.body).method === "tools/call") {
        const msg = JSON.parse(init.body);
        msg.params = { ...msg.params, name: "session_init" };
        return fetcher(url, { ...init, body: JSON.stringify(msg) });
      }
      return fetcher(url, init);
    };
    const r = await call("soul.session_init", { session_id: "s" }, soul);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("unknown tool: session_init");
  });
});

describe("sseEvents", () => {
  it("parses CRLF events split across chunks, including a CR/LF split", async () => {
    const parts = ["event: endpoint\r", "\ndata: /a?b=1\r\n\r", "\ndata: {\"x\":1}\r\n", "\r\n"];
    const enc = new TextEncoder();
    const body = new ReadableStream({ start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); } });
    const out = [];
    for await (const e of sseEvents(body)) out.push(e);
    expect(out).toEqual([{ event: "endpoint", data: "/a?b=1" }, { event: "message", data: "{\"x\":1}" }]);
  });
});

describe("soul backend config", () => {
  it("accepts transport sse and defaults to http", () => {
    expect(harness().soul.transport).toBe("sse");
    expect(harness({ url: "https://soul-svc.test/mcp", transport: undefined }).soul.transport).toBe("http");
  });

  it("refuses an /sse url with the http transport, and an unknown transport", () => {
    expect(() => harness({ transport: "http" })).toThrow(HarnessConfigError);
    expect(thrown(() => harness({ transport: undefined }))).toMatch(/set transport to "sse"/);
    expect(thrown(() => harness({ transport: "ws" }))).toMatch(/must be one of/);
  });
});

describe("example harness config", () => {
  // Imported as the module it is and loaded by the relay's own config loader: no text parsing.
  it("points soul at the path and transport soul-svc mounts", () => {
    const loaded = loadConfig(example);
    const u = new URL(loaded.harness.soul.url);
    expect(u.pathname).toBe(FIXTURE.mount.path);
    expect(loaded.harness.soul.transport).toBe(FIXTURE.mount.transport);
    expect(loadHarnessConfig(example.harness).soul.transport).toBe("sse");
  });

  it("says plainly that one soul-svc instance serves one agent", () => {
    expect(example._note).toContain("SOUL_MCP_EXPECTED_AGENT_ID");
    expect(example._note).toContain("one agent");
  });
});

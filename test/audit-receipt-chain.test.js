// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// T1.00 re-brief, the three gaps:
//   1. A write is refused BEFORE it runs when its receipt cannot be delivered to the audit sink.
//   2. Receipts form a real hash chain (each carries the previous receipt's hash), verifiable
//      from the head: a removed or altered receipt breaks verification.
//   3. GET /v1/audit/head (handleAuditHead) is a wired route on the self-hosted server.
// The audit sink is a real local HTTP listener (a real socket), not a stub.

import { describe, it, expect } from "./expect.js";
import http from "node:http";
import { handleMcp, handleAuditHead } from "../src/harness/mcp-server.js";
import { loadHarnessConfig } from "../src/harness/config.js";
import { issueToken } from "../src/harness/login.js";
import { AuditChain, AUDIT_GENESIS, entryHash, verifyChain, receiptFields } from "../src/harness/audit-chain.js";
import { verifyTurnReceipt } from "../src/harness/walkthrough.js";
import { issueReceipt } from "../src/chain.js";
import { createServer } from "../host/server.js";
import { TEST_RELAY_CREDENTIAL } from "./support/relay-credential.js";

const HMAC = "test-only-hmac-key-0123456789abcdef0123456789";
const NOW = 1_700_000_000_000;
const SOUL_URL = "https://soul-svc.test/mcp";
const TIRESIAS_URL = "https://tiresias.test/api";

function harnessConfig() {
  return loadHarnessConfig({
    enabled: true,
    token_ttl_sec: 3600,
    employees: [
      { id: "emp-001", entity_id: "agent-emp-001", credential: "EMP_001_KEY", grants: ["soul.*", "knowledge.*", "tiresias.*"] }
    ],
    soul: { url: SOUL_URL, secret: "SOUL_KEY", timeout_ms: 2000 },
    knowledge: { url: "https://kb.test/mcp", secret: "KB_KEY", timeout_ms: 2000, k: 3 },
    tiresias: { url: TIRESIAS_URL, secret: "TIRESIAS_KEY", agent: "acme", timeout_ms: 1000 }
  });
}

function env(over = {}) {
  return { RELAY_ENABLED: "yes", RELAY_HMAC_KEY: HMAC, EMP_001_KEY: "emp-secret-001", SOUL_KEY: "soul-secret", KB_KEY: "kb-secret", TIRESIAS_KEY: TEST_RELAY_CREDENTIAL, ...over };
}

async function bearer() {
  const { token } = await issueToken(HMAC, { employeeId: "emp-001", entityId: "agent-emp-001", ttlSec: 3600, now: NOW });
  return new Headers({ authorization: "Bearer " + token });
}

/** A real HTTP audit sink. `status` may be changed between calls. Records every entry it is sent. */
async function makeSink(status = 200, events = []) {
  const sink = { status, received: [], events };
  sink.server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let entry = null;
      try { entry = JSON.parse(body); } catch { /* recorded as null */ }
      events.push(`sink:${entry?.outcome}:${sink.status}`);
      if (sink.status >= 200 && sink.status < 300) sink.received.push(entry);
      res.writeHead(sink.status, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((r) => sink.server.listen(0, "127.0.0.1", r));
  sink.url = `http://127.0.0.1:${sink.server.address().port}`;
  return sink;
}

/** soul-svc and Tiresias answered in process; every other URL (the sink) goes over the socket. */
function backendFetcher(events) {
  return async (url, init) => {
    if (url === SOUL_URL) {
      const name = JSON.parse(init.body).params.name;
      events.push(`soul:${name}`);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: false, content: [{ type: "text", text: "done" }] } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === TIRESIAS_URL)
      return new Response(JSON.stringify({ contract: "tiresias.enterprise.decision/v2", decision: "allow" }), { status: 200, headers: { "content-type": "application/json" } });
    return fetch(url, init);
  };
}

async function call(name, args, e, deps, id = 1) {
  return handleMcp({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, e, deps);
}

describe("gap 1: a write is refused before it runs when the audit sink refuses its receipt", () => {
  it("sink refuses: the write never reaches soul-svc, the call is refused, the head does not move", async () => {
    const events = [];
    const sink = await makeSink(500, events);
    try {
      const chain = new AuditChain();
      const e = env({ AUDIT_SINK_URL: sink.url });
      const deps = { harness: harnessConfig(), headers: await bearer(), fetcher: backendFetcher(events), env: e, now: () => NOW, log: () => {}, auditChain: chain };
      const r = await call("soul.memory_write", { content: "must not land" }, e, deps);
      expect(r.body.result.isError).toBe(true);
      expect(r.body.result._meta.receipt_delivery).toBe("failed");
      // The write did not happen: soul-svc was never called.
      expect(events.filter((x) => x.startsWith("soul:")).length).toBe(0);
      expect(events).toEqual(["sink:intent:500"]);
      expect(chain.head().seq).toBe(0);
    } finally {
      sink.server.close();
    }
  });

  it("sink accepts: the intent receipt is delivered before the write, the outcome after it", async () => {
    const events = [];
    const sink = await makeSink(200, events);
    try {
      const chain = new AuditChain();
      const e = env({ AUDIT_SINK_URL: sink.url });
      const deps = { harness: harnessConfig(), headers: await bearer(), fetcher: backendFetcher(events), env: e, now: () => NOW, log: () => {}, auditChain: chain };
      const r = await call("soul.memory_write", { content: "lands" }, e, deps);
      expect(r.body.result.isError).toBe(false);
      expect(events).toEqual(["sink:intent:200", "soul:soul_memory_write", "sink:ok:200"]);
      expect(chain.head().seq).toBe(2);
    } finally {
      sink.server.close();
    }
  });
});

describe("gap 2: receipts form a hash chain verifiable from the head", () => {
  async function runChain() {
    const events = [];
    const sink = await makeSink(200, events);
    try {
      const chain = new AuditChain();
      const e = env({ AUDIT_SINK_URL: sink.url });
      const deps = { harness: harnessConfig(), headers: await bearer(), fetcher: backendFetcher(events), env: e, now: () => NOW, log: () => {}, auditChain: chain };
      await call("soul.memory_write", { content: "one" }, e, deps, 1);
      await call("soul.memory_search", { query: "one" }, e, deps, 2);
      await call("soul.memory_write", { content: "two" }, e, deps, 3);
      const head = (await handleAuditHead(e, deps)).body;
      return { entries: sink.received, head };
    } finally {
      sink.server.close();
    }
  }

  it("each receipt carries the previous receipt's hash, and the intact chain verifies from the head", async () => {
    const { entries, head } = await runChain();
    // write: intent + ok, search: ok, write: intent + ok
    expect(entries.length).toBe(5);
    expect(entries[0].prev).toBe(AUDIT_GENESIS);
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i].prev).toBe(await entryHash(entries[i - 1]));
      expect(entries[i].seq).toBe(i + 1);
    }
    expect(head.seq).toBe(5);
    expect(head.head).toBe(await entryHash(entries[4]));
    expect(await verifyChain(entries, head, HMAC)).toEqual({ ok: true });
  });

  it("a removed receipt breaks verification", async () => {
    const { entries, head } = await runChain();
    const removed = entries.filter((_, i) => i !== 2);
    expect((await verifyChain(removed, head, HMAC)).ok).toBe(false);
    // Removing the newest one is caught too: the head names an entry that is gone.
    expect((await verifyChain(entries.slice(0, 4), head, HMAC)).ok).toBe(false);
  });

  it("an altered receipt breaks verification", async () => {
    const { entries, head } = await runChain();
    const altered = entries.map((x, i) => (i === 1 ? { ...x, outcome: "denied" } : x));
    expect((await verifyChain(altered, head, HMAC)).ok).toBe(false);
    const reordered = [entries[0], entries[2], entries[1], entries[3], entries[4]].map((x, i) => ({ ...x, seq: i + 1 }));
    expect((await verifyChain(reordered, head, HMAC)).ok).toBe(false);
  });

  it("the turn receipt a call hands back (_meta.turn) is in the chain and verifies as walkthrough evidence", async () => {
    const events = [];
    const sink = await makeSink(200, events);
    try {
      const chain = new AuditChain();
      const e = env({ AUDIT_SINK_URL: sink.url });
      const deps = { harness: harnessConfig(), headers: await bearer(), fetcher: backendFetcher(events), env: e, now: () => NOW, log: () => {}, auditChain: chain };
      const r = await call("soul.memory_write", { content: "cited" }, e, deps);
      const meta = r.body.result._meta;
      expect(meta.receipt).toBe(meta.turn.receipt);
      expect(await verifyTurnReceipt(HMAC, "agent-emp-001", meta.turn)).toBe(true);
      const last = sink.received[sink.received.length - 1];
      expect(last.turn_receipt).toBe(meta.turn.receipt);
      expect(meta.audit).toEqual({ seq: last.seq, prev: last.prev, receipt: last.receipt });
      // A chain entry carrying a turn receipt the relay did not issue fails verification, even
      // when its chained HMAC and hash were made over that bad value.
      const forged = new AuditChain();
      const bad = [];
      await forged.append(HMAC, { ...last, outcome: "ok" }, async (x) => { bad.push(x); return true; });
      expect(await verifyChain(bad, forged.head(), HMAC)).toEqual({ ok: true });
      const tampered = { ...bad[0], turn_receipt: "0".repeat(64) };
      tampered.receipt = await issueReceipt(HMAC, receiptFields(tampered));
      const head = { seq: 1, head: await entryHash(tampered) };
      expect((await verifyChain([tampered], head, HMAC)).reason).toBe("turn_receipt_invalid");
    } finally {
      sink.server.close();
    }
  });

  it("concurrent calls do not fork the chain", async () => {
    const events = [];
    const sink = await makeSink(200, events);
    try {
      const chain = new AuditChain();
      const e = env({ AUDIT_SINK_URL: sink.url });
      const deps = { harness: harnessConfig(), headers: await bearer(), fetcher: backendFetcher(events), env: e, now: () => NOW, log: () => {}, auditChain: chain };
      await Promise.all([1, 2, 3, 4].map((i) => call("soul.memory_search", { query: "q" + i }, e, deps, i)));
      const head = (await handleAuditHead(e, deps)).body;
      expect(head.seq).toBe(4);
      expect(await verifyChain(sink.received, head, HMAC)).toEqual({ ok: true });
    } finally {
      sink.server.close();
    }
  });
});

describe("gap 3: GET /v1/audit/head is wired", () => {
  it("handleAuditHead refuses without a valid bearer and when the harness is off", async () => {
    const e = env();
    const chain = new AuditChain();
    expect((await handleAuditHead(e, { harness: harnessConfig(), headers: new Headers(), now: () => NOW, auditChain: chain })).status).toBe(401);
    expect((await handleAuditHead(e, { harness: harnessConfig(), headers: new Headers({ authorization: "Bearer forged.token" }), now: () => NOW, auditChain: chain })).status).toBe(401);
    expect((await handleAuditHead(e, { harness: null, headers: await bearer(), now: () => NOW, auditChain: chain })).status).toBe(503);
    const ok = await handleAuditHead(e, { harness: harnessConfig(), headers: await bearer(), now: () => NOW, auditChain: chain });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ chain: "nhe-relay/audit-chain/v1", seq: 0, head: AUDIT_GENESIS, genesis: AUDIT_GENESIS });
  });

  it("the self-hosted server (host/server.js) routes GET /v1/audit/head to handleAuditHead", async () => {
    // The shipped relay.config.js has the harness off, so the route answers 503 harness_disabled.
    // An unrouted path answers 404 not_found; this proves the route is wired on the Node host.
    const { server } = createServer({ port: 0, host: "127.0.0.1", env: { RELAY_ENABLED: "yes", RELAY_HMAC_KEY: HMAC } });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const r = await fetch(base + "/v1/audit/head");
      expect(r.status).toBe(503);
      expect((await r.json()).error).toBe("harness_disabled");
      const miss = await fetch(base + "/v1/audit/nothing");
      expect(miss.status).toBe(404);
    } finally {
      server.close();
    }
  });
});

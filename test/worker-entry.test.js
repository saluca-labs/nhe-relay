// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16: the Worker entry, run as it is deployed. The entry is built over the shipped harness
// example config (examples/configs/harness-mode.js, imported, never read as text) and driven
// through fetch: /v1/login, then /mcp. A supervised call creates one proposal at the approval
// channel fixture and does not run; the signed approval runs it once through the Worker's own
// limiter binding (env.LIMITER, a LocalLimiter with a run-once journal here); a replay of the
// same approval is refused. With the entry not handing /mcp the limiter take, the approved
// call never runs, so this file goes red.

import { describe, it, expect } from "./expect.js";
import { createWorker } from "../src/index.js";
import example from "../examples/configs/harness-mode.js";
import { TEST_RELAY_CREDENTIAL } from "./support/relay-credential.js";
import { approvalChannel } from "./support/approval-channel-fixture.js";
import { durableLimiter } from "./support/durable-limiter.js";

const H = example.harness;
const SIGNING_KEY = "test-only-approval-signing-key-0123456789abcdef";
const EMP = H.employees[0];
const ARGS = { query: "quarterly plan" };

function env(limiter, takes) {
  return {
    RELAY_ENABLED: "yes",
    RELAY_HMAC_KEY: "test-only-hmac-key-0123456789abcdef0123456789",
    [EMP.credential]: "emp-secret-001",
    [H.soul.secret]: "soul-secret",
    [H.knowledge.secret]: "knowledge-secret",
    [H.tiresias.secret]: TEST_RELAY_CREDENTIAL,
    [H.approval.signing_key]: SIGNING_KEY,
    LIMITER: {
      idFromName: (n) => n,
      get: () => ({
        fetch: (u, init) => {
          takes.push(JSON.parse(init.body));
          return limiter.fetch(new Request(u, init));
        }
      })
    }
  };
}

/** Upstreams for the example's URLs: Tiresias grades every call supervised; the approval
 * channel is the contract fixture; the knowledge backend answers and counts its calls. */
function upstreams() {
  const channel = approvalChannel({ url: H.approval.url, signingKey: SIGNING_KEY, credential: TEST_RELAY_CREDENTIAL });
  const seen = [];
  const backend = [];
  const fetcher = async (url, init) => {
    const u = String(url);
    seen.push({ url: u, headers: init?.headers ?? {} });
    if (u === H.tiresias.url)
      return Response.json({ contract: "tiresias.enterprise.decision/v2", decision: "supervised", reason: "supervised" });
    if (u === H.approval.url) return channel.handle(init);
    if (u === H.knowledge.url) {
      backend.push(JSON.parse(init.body));
      return Response.json({ jsonrpc: "2.0", id: 1, result: { isError: false, content: [{ type: "text", text: "ok" }] } });
    }
    throw new TypeError("unexpected upstream " + u);
  };
  return { channel, seen, backend, fetcher };
}

async function withFetch(fetcher, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await fn(); } finally { globalThis.fetch = real; }
}

const post = (path, body, headers = {}) =>
  new Request("https://relay.test" + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

async function login(worker, e) {
  const r = await worker.fetch(post("/v1/login", { employee_id: EMP.id, credential: "emp-secret-001" }), e);
  expect(r.status).toBe(200);
  return (await r.json()).token;
}

async function call(worker, e, token, args, extraHeaders = {}) {
  const r = await worker.fetch(post("/mcp", { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "knowledge.recall", arguments: args } },
    { authorization: "Bearer " + token, ...extraHeaders }), e);
  expect(r.status).toBe(200);
  return (await r.json()).result;
}

describe("T1.16 Worker entry over the harness example config", () => {
  it("the example config loads through the entry: /health reports config ok", async () => {
    const worker = createWorker(example);
    const r = await worker.fetch(new Request("https://relay.test/health"), { RELAY_ENABLED: "yes" });
    const body = await r.json();
    expect(body.config).toBe("ok");
    expect(body.ok).toBe(true);
  });

  it("supervised -> one proposal, not run; approve -> runs once via env.LIMITER; replay -> refused", async () => {
    const worker = createWorker(example);
    const up = upstreams();
    const takes = [];
    const e = env(durableLimiter(), takes);
    await withFetch(up.fetcher, async () => {
      const token = await login(worker, e);

      const r1 = await call(worker, e, token, ARGS);
      expect(r1.isError).toBe(true);
      expect(r1.content[0].text).toContain("Approval required");
      expect(up.channel.proposals.length).toBe(1);
      expect(up.channel.proposals[0].tool).toEqual({ name: "knowledge.recall", arguments: ARGS });
      expect(up.backend.length).toBe(0);
      const id = r1._meta.approval_id;
      expect(id).toBe(up.channel.proposals[0].approval_id);

      const approval = up.channel.decide(id, "approve", Math.floor(Date.now() / 1000));
      const r2 = await call(worker, e, token, { ...ARGS, _approval: approval });
      expect(r2.isError).toBe(false);
      expect(up.backend.length).toBe(1);
      expect(takes.length > 0).toBe(true);
      expect(JSON.stringify(takes)).toContain(id);

      const r3 = await call(worker, e, token, { ...ARGS, _approval: approval });
      expect(r3.isError).toBe(true);
      expect(r3.content[0].text).toContain("approval_already_used");
      expect(up.backend.length).toBe(1);
    });
  });

  it("planted cookie, api key and forwarding headers on /mcp reach no upstream", async () => {
    const worker = createWorker(example);
    const up = upstreams();
    const e = env(durableLimiter(), []);
    await withFetch(up.fetcher, async () => {
      const token = await login(worker, e);
      await call(worker, e, token, ARGS, { cookie: "planted-cookie", "x-api-key": "planted-api-key", "x-forwarded-for": "203.0.113.9" });
      expect(up.seen.length > 0).toBe(true);
      for (const s of up.seen) {
        const all = JSON.stringify(s.headers).toLowerCase();
        expect(all.includes("planted-cookie")).toBe(false);
        expect(all.includes("planted-api-key")).toBe(false);
        expect(all.includes("203.0.113.9")).toBe(false);
        expect(all.includes(token.toLowerCase())).toBe(false);
      }
    });
  });
});

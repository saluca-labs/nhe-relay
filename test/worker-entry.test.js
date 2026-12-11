// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16: the production entries, run as an operator deploys them. The relay is staged into a
// temporary directory the way DEPLOY.md and the Dockerfile ship it (src/, host/, personas/,
// knowledge/, package.json) with relay.config.js replaced by the shipped harness example
// (examples/configs/harness-mode.js says "Copy into relay.config.js"). Then:
//   - the Worker entry: the staged src/index.js default export (wrangler.jsonc "main"), driven
//     through fetch;
//   - the Node entry: the staged host/server.js createServer (the Dockerfile CMD), driven over
//     real HTTP.
// Both go /v1/login, then /mcp. A supervised call creates one proposal at the approval channel
// fixture and does not run; the signed approval runs it once through the entry's limiter
// binding (a LocalLimiter with a run-once journal); a replay of the same approval is refused.
// With src/index.js not handing /mcp the limiter take, the approved call never runs, so this
// file goes red. No test seam: nothing here builds a worker over another config.

import { after } from "node:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, expect } from "./expect.js";
import example from "../examples/configs/harness-mode.js";
import { TEST_RELAY_CREDENTIAL } from "./support/relay-credential.js";
import { approvalChannel } from "./support/approval-channel-fixture.js";
import { durableLimiter } from "./support/durable-limiter.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const H = example.harness;
const SIGNING_KEY = "test-only-approval-signing-key-0123456789abcdef";
const EMP = H.employees[0];
const ARGS = { query: "quarterly plan" };

/** Stage the deployable relay with the harness example as its relay.config.js. */
function stage() {
  const dir = mkdtempSync(join(tmpdir(), "nhe-relay-entry-"));
  for (const d of ["src", "host", "personas", "knowledge"])
    cpSync(join(ROOT, d), join(dir, d), { recursive: true });
  cpSync(join(ROOT, "package.json"), join(dir, "package.json"));
  cpSync(join(ROOT, "examples", "configs", "harness-mode.js"), join(dir, "relay.config.js"));
  return dir;
}
const STAGED = stage();
after(() => rmSync(STAGED, { recursive: true, force: true }));
const workerEntry = async () => (await import(pathToFileURL(join(STAGED, "src", "index.js")).href)).default;
const hostEntry = async () => import(pathToFileURL(join(STAGED, "host", "server.js")).href);

/** Secrets the example names, by the names it gives them. */
function secrets() {
  return {
    RELAY_ENABLED: "yes",
    RELAY_HMAC_KEY: "test-only-hmac-key-0123456789abcdef0123456789",
    [EMP.credential]: "emp-secret-001",
    [H.soul.secret]: "soul-secret",
    [H.knowledge.secret]: "knowledge-secret",
    [H.tiresias.secret]: TEST_RELAY_CREDENTIAL,
    [H.approval.signing_key]: SIGNING_KEY
  };
}

/** A limiter that records every rule set it is asked to take, then takes it for real. */
function recording(limiter, takes) {
  return {
    fetch: async (req) => {
      takes.push(await req.clone().json());
      return limiter.fetch(req);
    }
  };
}

/** Upstreams for the example's URLs: Tiresias grades every call supervised; the approval
 * channel is the contract fixture; the knowledge backend answers and counts its calls. Any
 * other URL goes to the real fetch (the Node entry's own HTTP listener). */
function upstreams(realFetch) {
  const channel = approvalChannel({ url: H.approval.url, signingKey: SIGNING_KEY, credential: TEST_RELAY_CREDENTIAL });
  const seen = [];
  const backend = [];
  const fetcher = async (url, init) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u.startsWith("http://127.0.0.1:")) return realFetch(url, init);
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

async function withUpstreams(fn) {
  const real = globalThis.fetch;
  const up = upstreams(real);
  globalThis.fetch = up.fetcher;
  try { return await fn(up); } finally { globalThis.fetch = real; }
}

/** The Worker entry as Cloudflare calls it: fetch(request, env) with env.LIMITER a binding. */
async function workerSend(limiter, takes) {
  const worker = await workerEntry();
  const e = { ...secrets(), LIMITER: { idFromName: (n) => n, get: () => ({ fetch: (u, init) => recording(limiter, takes).fetch(new Request(u, init)) }) } };
  return (path, body, headers = {}) =>
    worker.fetch(new Request("https://relay.test" + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), e);
}

/** The Node entry as the container runs it: createServer over real HTTP on a free port. */
async function hostSend(limiter, takes) {
  const { createServer } = await hostEntry();
  const { server } = createServer({ port: 0, host: "127.0.0.1", env: secrets(), limiter: recording(limiter, takes) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  return (path, body, headers = {}) =>
    globalThis.fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

async function login(send) {
  const r = await send("/v1/login", { employee_id: EMP.id, credential: "emp-secret-001" });
  expect(r.status).toBe(200);
  return (await r.json()).token;
}

async function call(send, token, args, extraHeaders = {}) {
  const r = await send("/mcp", { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "knowledge.recall", arguments: args } },
    { authorization: "Bearer " + token, ...extraHeaders });
  expect(r.status).toBe(200);
  return (await r.json()).result;
}

/** supervised -> one proposal, not run; approve -> runs once via the limiter; replay -> refused. */
async function supervisedFlow(makeSend) {
  await withUpstreams(async (up) => {
    const takes = [];
    const send = await makeSend(durableLimiter(), takes);
    const token = await login(send);

    const r1 = await call(send, token, ARGS);
    expect(r1.isError).toBe(true);
    expect(r1.content[0].text).toContain("Approval required");
    expect(up.channel.proposals.length).toBe(1);
    expect(up.channel.proposals[0].tool).toEqual({ name: "knowledge.recall", arguments: ARGS });
    expect(up.backend.length).toBe(0);
    const id = r1._meta.approval_id;
    expect(id).toBe(up.channel.proposals[0].approval_id);

    const approval = up.channel.decide(id, "approve", Math.floor(Date.now() / 1000));
    const r2 = await call(send, token, { ...ARGS, _approval: approval });
    expect(r2.isError).toBe(false);
    expect(up.backend.length).toBe(1);
    expect(takes.length > 0).toBe(true);
    expect(JSON.stringify(takes)).toContain(id);

    const r3 = await call(send, token, { ...ARGS, _approval: approval });
    expect(r3.isError).toBe(true);
    expect(r3.content[0].text).toContain("approval_already_used");
    expect(up.backend.length).toBe(1);
    expect(up.channel.proposals.length).toBe(1);
  });
}

describe("T1.16 production entries over the harness example as relay.config.js", () => {
  it("Worker entry (src/index.js default export): /health reports the harness config ok", async () => {
    const worker = await workerEntry();
    const r = await worker.fetch(new Request("https://relay.test/health"), { RELAY_ENABLED: "yes" });
    const body = await r.json();
    expect(body.config).toBe("ok");
    expect(body.ok).toBe(true);
  });

  it("Worker entry: supervised -> one proposal, not run; approve -> runs once; replay -> refused", async () => {
    await supervisedFlow(workerSend);
  });

  it("Node entry (host/server.js createServer, real HTTP): the same supervised flow", async () => {
    await supervisedFlow(hostSend);
  });

  it("Worker entry: planted cookie, api key and forwarding headers on /mcp reach no upstream", async () => {
    await withUpstreams(async (up) => {
      const send = await workerSend(durableLimiter(), []);
      const token = await login(send);
      await call(send, token, ARGS, { cookie: "planted-cookie", "x-api-key": "planted-api-key", "x-forwarded-for": "203.0.113.9" });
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

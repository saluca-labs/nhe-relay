// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16 security review (PR #12 at 6a39dcdf8d69), the four gaps the reviewer named:
//   1. the signed approval did not bind the acting employee, so another employee of the same
//      entity holding the grant could redeem an approval issued for a colleague's identical call;
//   2. run once held only as long as the in-process counter Map: a restart or a second process
//      could replay a signed approval inside its TTL, and nothing failed closed;
//   3. the contract was proven only against the relay's own fixture, with no check a live
//      approval channel can be held to (signing input bytes, proposal_nonce idempotency);
//   4. a short or low-entropy signing key was accepted.

import { describe, it, expect } from "./expect.js";
import { spawnSync } from "node:child_process";
import { createServer as httpServer } from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { handleLogin, handleMcp } from "../src/harness/mcp-server.js";
import { loadHarnessConfig } from "../src/harness/config.js";
import {
  verifyApproval, redeemApproval, approvalMessage, signingKeyStrong,
  APPROVAL_SIGNING_KEY_MIN_LEN, APPROVAL_CONTRACT
} from "../src/harness/approval-channel.js";
import { LocalLimiter, LOCK_LEASE_MS } from "../host/local-limiter.js";
import { createServer as relayServer } from "../host/server.js";
import { TEST_RELAY_CREDENTIAL } from "./support/relay-credential.js";
import { approvalChannel, channelSign } from "./support/approval-channel-fixture.js";
import { durableLimiter, journalPath } from "./support/durable-limiter.js";
import { checkApprovalChannel, signingInput } from "../tools/approval-conformance.mjs";

const HMAC = "test-only-hmac-key-0123456789abcdef0123456789";
const SIGNING_KEY = "test-only-approval-signing-key-0123456789abcdef";
const NOW = 1_700_000_000_000;
const NOW_SEC = NOW / 1000;
const TURL = "https://tiresias.test/cp/enterprise/decision";
const AURL = "https://tiresias.test/cp/enterprise/approval";
const HELLO = { content: "hello" };
const DIR = new URL("../contracts/tiresias-enterprise-approval/", import.meta.url);
const GOLDEN = JSON.parse(readFileSync(new URL("v1/golden.json", DIR)));
const PIN = JSON.parse(readFileSync(new URL("PIN.json", DIR)));

// Two employees of the SAME entity, both holding the soul.* grant.
function cfg() {
  return loadHarnessConfig({
    enabled: true,
    employees: [
      { id: "agent-007", entity_id: "acme-ent", credential: "EMP_KEY", grants: ["soul.*"] },
      { id: "agent-008", entity_id: "acme-ent", credential: "EMP2_KEY", grants: ["soul.*"] }
    ],
    soul: { url: "https://soul.test/mcp", secret: "SOUL_KEY", timeout_ms: 2000 },
    tiresias: { url: TURL, secret: "TIRESIAS_RELAY_CREDENTIAL", agent: "acme", timeout_ms: 1000 },
    approval: { url: AURL, secret: "TIRESIAS_RELAY_CREDENTIAL", signing_key: "APPROVAL_SIGNING_KEY", agent: "acme", timeout_ms: 1000 }
  });
}
const envObj = (over = {}) => ({
  RELAY_ENABLED: "yes", RELAY_HMAC_KEY: HMAC, EMP_KEY: "emp-secret", EMP2_KEY: "emp2-secret",
  SOUL_KEY: "soul-secret", TIRESIAS_RELAY_CREDENTIAL: TEST_RELAY_CREDENTIAL,
  APPROVAL_SIGNING_KEY: SIGNING_KEY, ...over
});
const SECRETS = { "agent-007": "emp-secret", "agent-008": "emp2-secret" };
const supervised = { contract: "tiresias.enterprise.decision/v2", decision: "supervised", reason: "supervised" };
const soulOk = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: false, content: [{ type: "text", text: "ok" }] } });

/** A relay world: Tiresias says supervised, the approval channel is the stateful fixture. */
function world(limiter = durableLimiter()) {
  const channel = approvalChannel({ url: AURL, signingKey: SIGNING_KEY, credential: TEST_RELAY_CREDENTIAL });
  const backend = [];
  const fetcher = async (url, init) => {
    if (url === TURL) return Response.json(supervised);
    if (url === AURL) return channel.handle(init);
    backend.push(JSON.parse(init.body));
    return new Response(soulOk, { status: 200, headers: { "content-type": "application/json" } });
  };
  return { channel, backend, limiter, fetcher, harness: cfg(), env: envObj() };
}
async function callAs(w, employee, args) {
  const deps = { harness: w.harness, headers: new Headers(), fetcher: w.fetcher, take: r => w.limiter.take(r), env: w.env, now: () => NOW, log: () => {} };
  const login = await handleLogin({ employee_id: employee, credential: SECRETS[employee] }, w.env, deps);
  deps.headers = new Headers({ authorization: "Bearer " + login.body.token });
  return handleMcp({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "soul.memory_write", arguments: args } }, w.env, deps);
}
const text = r => r.body.result.content[0].text;
const pendingId = r => r.body.result._meta?.approval_id;

describe("T1.16 review gap 1: an approval binds the acting employee", () => {
  it("an approval issued for agent-007 cannot be redeemed by agent-008 of the same entity, for the identical call", async () => {
    const w = world();
    const id = pendingId(await callAs(w, "agent-007", HELLO));
    expect(w.channel.proposals[0].acting_as).toBe("agent-007");
    const approval = w.channel.decide(id, "approve", NOW_SEC);
    const stolen = await callAs(w, "agent-008", { ...HELLO, _approval: approval });
    expect(stolen.body.result.isError).toBe(true);
    expect(text(stolen)).toContain("approval_employee_mismatch");
    expect(text(stolen)).toContain("The call was not run");
    expect(w.backend.length).toBe(0);
    // The employee it was issued for still runs it, once.
    const own = await callAs(w, "agent-007", { ...HELLO, _approval: approval });
    expect(own.body.result.isError).toBe(false);
    expect(w.backend.length).toBe(1);
  });

  it("rewriting acting_as on the token to the presenter breaks the signature", async () => {
    const w = world();
    const id = pendingId(await callAs(w, "agent-007", HELLO));
    const approval = { ...w.channel.decide(id, "approve", NOW_SEC), acting_as: "agent-008" };
    const r = await callAs(w, "agent-008", { ...HELLO, _approval: approval });
    expect(text(r)).toContain("approval_bad_signature");
    expect(w.backend.length).toBe(0);
  });

  it("verifyApproval: acting_as missing or for another employee is refused; the signing input carries acting_as", async () => {
    const h = cfg();
    const env = envObj();
    const tool = { name: "soul.memory_write", arguments: HELLO };
    const a = channelSign(SIGNING_KEY, { approval_id: "apr_0123456789abcdef", decision: "approve", tool, entity_id: "acme-ent", acting_as: "agent-007", ts: NOW_SEC });
    expect(await verifyApproval(env, h, { employeeId: "agent-007", entityId: "acme-ent" }, tool.name, HELLO, a, NOW)).toEqual({ ok: true });
    expect(await verifyApproval(env, h, { employeeId: "agent-008", entityId: "acme-ent" }, tool.name, HELLO, a, NOW)).toEqual({ ok: false, reason: "approval_employee_mismatch" });
    const { acting_as: _drop, ...noActor } = a;
    expect(await verifyApproval(env, h, { employeeId: "agent-007", entityId: "acme-ent" }, tool.name, HELLO, noActor, NOW)).toEqual({ ok: false, reason: "approval_employee_mismatch" });
    const msg = new TextDecoder().decode(approvalMessage(a.approval_id, a.decision, tool.name, HELLO, "acme-ent", "agent-007", a.ts));
    expect(msg).toBe(signingInput(a));
    expect(msg).toContain("\"acting_as\":\"agent-007\"");
  });

  it("the golden contract has a wrong-employee case and pins the signing input of every signed case byte for byte", () => {
    const wrong = GOLDEN.cases.find(c => c.name === "signed_approval_wrong_employee");
    expect(wrong.caller_must).toBe("refuse");
    expect(wrong.expect_reason).toBe("approval_employee_mismatch");
    const signed = GOLDEN.cases.filter(c => c.signed_approval);
    for (const c of signed) {
      const s = c.signed_approval;
      const relayBytes = new TextDecoder().decode(approvalMessage(s.approval_id, s.decision, s.tool.name, s.tool.arguments, s.entity_id, s.acting_as, s.ts));
      expect([c.name, relayBytes]).toEqual([c.name, c.signed_message]);
    }
  });
});

describe("T1.16 review gap 2: run once survives a restart and a second process, or fails closed", () => {
  const approval = () => ({ approval_id: "apr_00112233445566ff", ts: Math.floor(Date.now() / 1000) });

  it("an in-memory limiter (no journal) refuses to redeem: not durable is not a pass", async () => {
    const lim = new LocalLimiter();
    expect(await redeemApproval({ take: r => lim.take(r) }, approval())).toEqual({ ok: false, reason: "approval_run_once_not_durable" });
    // Rate-limit counters are unaffected.
    expect(await lim.take([{ key: "ip:1.2.3.4", limit: 2, windowSec: 60 }])).toEqual({ ok: true });
  });

  it("an approved supervised call on a relay with no journal is refused and does not run", async () => {
    const w = world(new LocalLimiter());
    const id = pendingId(await callAs(w, "agent-007", HELLO));
    const r = await callAs(w, "agent-007", { ...HELLO, _approval: w.channel.decide(id, "approve", NOW_SEC) });
    expect(text(r)).toContain("approval_run_once_not_durable");
    expect(w.backend.length).toBe(0);
  });

  it("a restart (a new limiter on the same journal) still knows the redeemed id: the replay is refused", async () => {
    const path = journalPath();
    const a = approval();
    const before = durableLimiter(path);
    expect(await redeemApproval({ take: r => before.take(r) }, a)).toEqual({ ok: true });
    before.close();
    const after = durableLimiter(path);
    expect(await redeemApproval({ take: r => after.take(r) }, a)).toEqual({ ok: false, reason: "approval_already_used" });
    expect(await redeemApproval({ take: r => after.take(r) }, { ...a, approval_id: "apr_00112233445566fe" })).toEqual({ ok: true });
    after.close();
  });

  it("end to end across a restart: approve runs once, the same token after the restart never runs", async () => {
    const path = journalPath();
    const w = world(durableLimiter(path));
    const id = pendingId(await callAs(w, "agent-007", HELLO));
    const token = w.channel.decide(id, "approve", NOW_SEC);
    expect((await callAs(w, "agent-007", { ...HELLO, _approval: token })).body.result.isError).toBe(false);
    w.limiter.close();
    w.limiter = durableLimiter(path);
    const replay = await callAs(w, "agent-007", { ...HELLO, _approval: token });
    expect(text(replay)).toContain("approval_already_used");
    expect(w.backend.length).toBe(1);
    w.limiter.close();
  });

  it("a second limiter on a journal that is held (here, or by another live process) refuses to redeem", async () => {
    const path = journalPath();
    const first = durableLimiter(path);
    const second = durableLimiter(path);
    expect(await redeemApproval({ take: r => second.take(r) }, approval())).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
    first.close();
    // A lock owned by another live process (our parent) is not taken over.
    const other = journalPath();
    writeFileSync(other + ".lock", `${process.ppid} 0000000000000000`);
    const third = durableLimiter(other);
    expect(await redeemApproval({ take: r => third.take(r) }, approval())).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
  });

  it("a lock left by a process that is gone is taken over once its lease has lapsed", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const path = journalPath();
    // The lease is the expiry the lock records (never its mtime); this one lapsed a while ago.
    writeFileSync(path + ".lock", JSON.stringify({ id: "d".repeat(32), host: "gone", pid: dead, start: 1, expires: Date.now() - LOCK_LEASE_MS - 5_000 }));
    const lim = durableLimiter(path);
    expect(await redeemApproval({ take: r => lim.take(r) }, approval())).toEqual({ ok: true });
    lim.close();
  });

  it("an unreadable journal refuses to redeem", async () => {
    const path = journalPath();
    writeFileSync(path, "not json\n");
    const lim = durableLimiter(path);
    expect(await redeemApproval({ take: r => lim.take(r) }, approval())).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    lim.close();
  });

  it("the redemption is written to the journal before the call is allowed to run", async () => {
    const path = journalPath();
    const lim = durableLimiter(path);
    const a = approval();
    expect(await redeemApproval({ take: r => lim.take(r) }, a)).toEqual({ ok: true });
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toContain(`approval_once:${a.approval_id}|`);
    lim.close();
  });

  it("two concurrent redemptions of the same id: exactly one wins", async () => {
    const lim = durableLimiter();
    const a = approval();
    const deps = { take: r => lim.take(r) };
    const results = await Promise.all([redeemApproval(deps, a), redeemApproval(deps, a), redeemApproval(deps, a)]);
    expect(results.filter(r => r.ok).length).toBe(1);
    lim.close();
  });

  it("wiring: the Node host gives its limiter the journal named by NHE_RELAY_APPROVAL_JOURNAL, and none without it", () => {
    const path = journalPath();
    const withJ = relayServer({ port: 0, env: { NHE_RELAY_APPROVAL_JOURNAL: path } });
    expect(withJ.limiter.journalPath).toBe(path);
    expect(withJ.limiter.onceRefusal).toBe(null);
    withJ.limiter.close();
    const without = relayServer({ port: 0, env: {} });
    expect(without.limiter.journalPath).toBe(null);
    expect(without.limiter.onceRefusal).toBe("run_once_not_durable");
  });
});

describe("T1.16 review gap 3: a live approval channel can be held to the contract", () => {
  async function serve(handle) {
    const srv = httpServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const resp = await handle({ body: Buffer.concat(chunks).toString("utf8"), headers: { authorization: req.headers.authorization } });
      res.writeHead(resp.status, { "content-type": "application/json" });
      res.end(await resp.text());
    });
    await new Promise(r => srv.listen(0, "127.0.0.1", r));
    return { url: `http://127.0.0.1:${srv.address().port}/cp/enterprise/approval`, close: () => new Promise(r => srv.close(r)) };
  }

  it("the conformance tool passes every check against a conforming channel over real HTTP", async () => {
    const ch = approvalChannel({ url: AURL, signingKey: SIGNING_KEY, credential: TEST_RELAY_CREDENTIAL });
    const s = await serve(init => ch.handle(init));
    try {
      const results = await checkApprovalChannel({ url: s.url, credential: TEST_RELAY_CREDENTIAL });
      expect(results.length).toBe(4);
      expect(results.filter(r => !r.ok)).toEqual([]);
      const signed = ch.decide(ch.proposals[0].approval_id, "approve", NOW_SEC);
      const withSig = await checkApprovalChannel({ url: s.url, credential: TEST_RELAY_CREDENTIAL, signedApproval: signed, signingKey: SIGNING_KEY });
      expect(withSig.filter(r => !r.ok)).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("a channel that is not idempotent on proposal_nonce fails", async () => {
    const s = await serve(async () => Response.json({ contract: APPROVAL_CONTRACT, approval_id: "apr_" + Math.random().toString(16).slice(2, 10).padEnd(16, "0"), status: "pending" }));
    try {
      const results = await checkApprovalChannel({ url: s.url, credential: TEST_RELAY_CREDENTIAL });
      expect(results.find(r => r.check.startsWith("same proposal_nonce")).ok).toBe(false);
    } finally {
      await s.close();
    }
  });

  it("a channel that folds every proposal into one id, or accepts any credential, fails", async () => {
    const s = await serve(async () => Response.json({ contract: APPROVAL_CONTRACT, approval_id: "apr_0123456789abcdef", status: "pending" }));
    try {
      const results = await checkApprovalChannel({ url: s.url, credential: TEST_RELAY_CREDENTIAL });
      expect(results.find(r => r.check.startsWith("a new proposal_nonce")).ok).toBe(false);
      expect(results.find(r => r.check.startsWith("a wrong bearer")).ok).toBe(false);
    } finally {
      await s.close();
    }
  });

  it("a signature over a different input (acting_as left out) fails the signing-format check", async () => {
    const ch = approvalChannel({ url: AURL, signingKey: SIGNING_KEY, credential: TEST_RELAY_CREDENTIAL });
    const s = await serve(init => ch.handle(init));
    try {
      const good = channelSign(SIGNING_KEY, { approval_id: "apr_0123456789abcdef", decision: "approve", tool: { name: "soul.memory_write", arguments: HELLO }, entity_id: "acme-ent", acting_as: "agent-007", ts: NOW_SEC });
      const old = channelSign(SIGNING_KEY, { approval_id: good.approval_id, decision: good.decision, tool: good.tool, entity_id: good.entity_id, ts: good.ts });
      const forged = { ...good, signature: old.signature };
      const results = await checkApprovalChannel({ url: s.url, credential: TEST_RELAY_CREDENTIAL, signedApproval: forged, signingKey: SIGNING_KEY });
      expect(results.find(r => r.check.startsWith("the signature covers")).ok).toBe(false);
    } finally {
      await s.close();
    }
  });

  it("an unreachable channel fails every check (cannot tell is never a pass)", async () => {
    const results = await checkApprovalChannel({ url: "http://127.0.0.1:1/cp/enterprise/approval", credential: TEST_RELAY_CREDENTIAL });
    expect(results.every(r => !r.ok)).toBe(true);
  });

  it("PIN.json pins the contract to a real path and commit and says the server side is not yet proven", () => {
    expect(/^[0-9a-f]{40}$/.test(PIN.source_commit)).toBe(true);
    for (const [rel, meta] of Object.entries(PIN.files)) {
      expect(meta.source_path).toBe("contracts/tiresias-enterprise-approval/" + rel);
      expect(createHash("sha256").update(readFileSync(new URL(rel, DIR))).digest("hex")).toBe(meta.sha256);
    }
    expect(PIN.server_side.repo).toBe("salucallc/tiresias-app-proxy");
    expect(PIN.server_side.checked_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(PIN.server_side.verified).toBe(false);
    expect(PIN.server_side.check).toContain("tools/approval-conformance.mjs");
  });
});

describe("T1.16 review gap 4: a weak signing key verifies nothing", () => {
  const tool = { name: "soul.memory_write", arguments: HELLO };
  const id = { employeeId: "agent-007", entityId: "acme-ent" };

  it(`a key under ${APPROVAL_SIGNING_KEY_MIN_LEN} characters, or with too few distinct characters, is weak`, () => {
    expect(APPROVAL_SIGNING_KEY_MIN_LEN >= 32).toBe(true);
    expect(signingKeyStrong(SIGNING_KEY)).toBe(true);
    expect(signingKeyStrong("short-key")).toBe(false);
    expect(signingKeyStrong("x".repeat(APPROVAL_SIGNING_KEY_MIN_LEN - 1).replace(/^x{10}/, "0123456789"))).toBe(false);
    expect(signingKeyStrong("a".repeat(64))).toBe(false);
    expect(signingKeyStrong("01".repeat(32))).toBe(false);
    expect(signingKeyStrong(undefined)).toBe(false);
  });

  for (const weak of ["short-key", "a".repeat(64), "01".repeat(32)]) {
    it(`a correctly signed approval under a weak key (${weak.length} chars) is refused`, async () => {
      const a = channelSign(weak, { approval_id: "apr_0123456789abcdef", decision: "approve", tool, entity_id: "acme-ent", acting_as: "agent-007", ts: NOW_SEC });
      expect(await verifyApproval(envObj({ APPROVAL_SIGNING_KEY: weak }), cfg(), id, tool.name, HELLO, a, NOW)).toEqual({ ok: false, reason: "approval_signing_key_weak" });
    });
  }

  it("end to end: a relay configured with a weak key never runs an approved call", async () => {
    const weak = "a".repeat(64);
    const w = world();
    w.env = envObj({ APPROVAL_SIGNING_KEY: weak });
    const a = channelSign(weak, { approval_id: "apr_0123456789abcdef", decision: "approve", tool, entity_id: "acme-ent", acting_as: "agent-007", ts: NOW_SEC });
    const r = await callAs(w, "agent-007", { ...HELLO, _approval: a });
    expect(text(r)).toContain("approval_signing_key_weak");
    expect(w.backend.length).toBe(0);
  });
});

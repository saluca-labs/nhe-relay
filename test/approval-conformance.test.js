// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16a: tools/approval-conformance.mjs must fail a channel that breaks the contract in any one
// way, and its command line must exit 2 on bad usage, 1 on a failed check and 0 only when every
// check passes. Each test below names the fault in the tool it turns red on.

import { describe, it, expect } from "./expect.js";
import { createServer as httpServer } from "node:http";
import { createHmac } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TEST_RELAY_CREDENTIAL } from "./support/relay-credential.js";
import { approvalChannel, channelSign } from "./support/approval-channel-fixture.js";
import { checkApprovalChannel } from "../tools/approval-conformance.mjs";

const CONTRACT = "tiresias.enterprise.approval/v1";
const SIGNING_KEY = "test-only-approval-signing-key-0123456789abcdef";
const AURL = "https://tiresias.test/cp/enterprise/approval";
const NOW_SEC = 1_700_000_000;
const HELLO = { content: "hello" };
const TOOL = fileURLToPath(new URL("../tools/approval-conformance.mjs", import.meta.url));
const CRED_SHAPE = /^Bearer tzr_[0-9a-f]{16}_[0-9a-f]{64}$/;

/** A fetcher for a channel that is idempotent per nonce but answers with the given status/contract/id shape; `nth` changes only the answer to that call (1 is the first). */
function channelLike({ status = 200, contract = CONTRACT, idPrefix = "apr_", acceptAny = false, wrongStatus = 403, extra = {}, nth = 0 } = {}) {
  const byNonce = new Map();
  const auths = [];
  const fetcher = async (_url, init) => {
    auths.push(init.headers.authorization);
    if (!acceptAny && init.headers.authorization !== `Bearer ${TEST_RELAY_CREDENTIAL}`)
      return Response.json({ contract: CONTRACT, error: "invalid_credential" }, { status: wrongStatus });
    const n = JSON.parse(init.body).proposal_nonce;
    if (!byNonce.has(n)) byNonce.set(n, idPrefix + (byNonce.size + 1).toString(16).padStart(16, "0"));
    return Response.json({ contract, approval_id: byNonce.get(n), status: "pending", ...(nth === 0 || nth === auths.length ? extra : {}) }, { status });
  };
  return { fetcher, auths };
}

/** What a channel without a ts check would send: the fixture refuses to sign a bad ts, so sign the golden input here. */
function signedWithTs(ts, key = SIGNING_KEY) {
  const msg = `{"acting_as":"agent-007","approval_id":"apr_0123456789abcdef","decision":"approve","entity_id":"acme-ent","kind":"nhe-relay/approval","tool":{"arguments":{"content":"hi"},"name":"soul.memory_write"},"ts":${ts},"v":1}`;
  return { contract: CONTRACT, approval_id: "apr_0123456789abcdef", decision: "approve", tool: { name: "soul.memory_write", arguments: { content: "hi" } },
    entity_id: "acme-ent", acting_as: "agent-007", ts, signature: createHmac("sha256", key).update(msg, "utf8").digest("hex") };
}

/** The results for a conforming channel and an approval correctly signed with `signingKey`. */
const withKey = signingKey => checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher: channelLike().fetcher, signedApproval: signedWithTs(NOW_SEC, signingKey), signingKey });

const find = (results, prefix) => results.find(r => r.check.startsWith(prefix));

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

/** Runs fn(url) against the fixture channel over real HTTP. */
async function withChannel(fn) {
  const ch = approvalChannel({ url: AURL, signingKey: SIGNING_KEY, credential: TEST_RELAY_CREDENTIAL });
  const s = await serve(init => ch.handle(init));
  try { await fn(s.url); } finally { await s.close(); }
}

describe("T1.16a: the conformance tool fails each single contract break", () => {
  it("the conforming fetcher passes all four checks (control for the tests below)", async () => {
    const { fetcher } = channelLike();
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(results.map(r => r.ok)).toEqual([true, true, true, true]);
  });

  it("a non-200 answer with an otherwise valid body fails the proposal, idempotency and new-id checks", async () => {
    const { fetcher } = channelLike({ status: 202 });
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(find(results, "proposal answered").ok).toBe(false);
    expect(find(results, "proposal answered").detail).toBe("status 202");
    expect(find(results, "same proposal_nonce").ok).toBe(false);
    expect(find(results, "a new proposal_nonce").ok).toBe(false);
  });

  it("a wrong contract id fails the idempotency and new-id checks, not only the schema", async () => {
    const { fetcher } = channelLike({ contract: "tiresias.approval/v1" });
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(find(results, "same proposal_nonce").ok).toBe(false);
    expect(find(results, "a new proposal_nonce").ok).toBe(false);
  });

  it("an approval id that is not apr_<16 hex> fails the idempotency and new-id checks", async () => {
    const { fetcher } = channelLike({ idPrefix: "apx_" });
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(find(results, "same proposal_nonce").ok).toBe(false);
    expect(find(results, "a new proposal_nonce").ok).toBe(false);
  });

  it("the wrong credential it sends is well-formed, so a channel that only checks the shape fails", async () => {
    const { fetcher, auths } = channelLike({ acceptAny: true });
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(auths.length).toBe(4);
    for (const a of auths) expect(CRED_SHAPE.test(a), a).toBe(true);
    expect(auths[3] === `Bearer ${TEST_RELAY_CREDENTIAL}`).toBe(false);
    expect(find(results, "a wrong bearer").ok).toBe(false);
  });

  it("an unreachable channel says unreachable; a reachable failure says its status", async () => {
    const down = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher: async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); } });
    expect(find(down, "proposal answered").detail).toBe("unreachable: ECONNREFUSED");
    const slow = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher: async () => { throw new DOMException("late", "TimeoutError"); } });
    expect(find(slow, "proposal answered").detail).toBe("unreachable: timed out");
    const { fetcher } = channelLike({ status: 503 });
    const up = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(find(up, "proposal answered").detail).toBe("status 503");
  });

  it("a signed approval that is null (unreadable file) fails as 'not an object' and never throws", async () => {
    const { fetcher } = channelLike();
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher, signedApproval: null, signingKey: SIGNING_KEY });
    expect(find(results, "the signed approval is schema-valid").ok).toBe(false);
    expect(find(results, "the signed approval is schema-valid").detail).toBe("not an object");
    expect(find(results, "the signed approval ts").ok).toBe(false);
    expect(find(results, "the signature covers").ok).toBe(false);
  });

  it("a 200 answer that breaks the schema (an extra field) fails the proposal, idempotency and new-id checks", async () => {
    const { fetcher } = channelLike({ extra: { granted: true } });
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(results.map(r => r.ok)).toEqual([false, false, false, true]);
  });

  it("a repeat answered 'approved', or with an extra field, fails the idempotency check alone", async () => {
    for (const [extra, why] of [[{ status: "approved" }, "$.status: not in enum"], [{ granted: true }, "$: unexpected field"]]) {
      const { fetcher } = channelLike({ extra, nth: 2 });
      const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
      expect(results.map(r => r.ok)).toEqual([true, false, true, true]);
      expect(results[1].detail).toContain(`repeat status 200; ${why}`);
    }
  });

  it("a new nonce answered 'approved', or with an extra field, fails the new-id check alone", async () => {
    for (const [extra, why] of [[{ status: "approved" }, "$.status: not in enum"], [{ granted: true }, "$: unexpected field"]]) {
      const { fetcher } = channelLike({ extra, nth: 3 });
      const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
      expect(results.map(r => r.ok)).toEqual([true, true, false, true]);
      expect(results[2].detail).toContain(`new nonce status 200; ${why}`);
    }
  });

  it("a signing key under 32 characters fails even when the signature matches it", async () => {
    const key = Array.from({ length: 31 }, (_, i) => i.toString(36)).join(""); // 0 to 9, a to u: 31 characters, all distinct
    expect([key.length, new Set(key).size]).toEqual([31, 31]);
    const results = await withKey(key);
    expect(results.slice(4).map(r => r.ok)).toEqual([true, true, false]);
    expect(results[6].detail).toContain("weaker than the contract");
    expect((await withKey(key + "v")).slice(4).map(r => r.ok)).toEqual([true, true, true]);
  });

  it("a signing key under 10 distinct characters fails even when the signature matches it", async () => {
    const key = "012345678".repeat(4); // 36 characters, 9 distinct
    const results = await withKey(key);
    expect(results.slice(4).map(r => r.ok)).toEqual([true, true, false]);
    expect(results[6].detail).toContain("weaker than the contract");
    expect((await withKey(key + "9")).slice(4).map(r => r.ok)).toEqual([true, true, true]);
  });

  it("the credential is never sent over plain http except to loopback", async () => {
    const send = async url => {
      const { fetcher, auths } = channelLike();
      const results = await checkApprovalChannel({ url, credential: TEST_RELAY_CREDENTIAL, fetcher });
      return { sent: auths.length, ok: results.map(r => r.ok), detail: results[0].detail };
    };
    for (const url of ["http://tiresias.test/a", "http://192.0.2.5/a", "http://127.0.0.1.tiresias.test/a", "http://a.localhost.test/", "http://127.0.0.1@tiresias.test/a", "ftp://localhost/a", "tiresias.test/a"])
      expect(await send(url), url).toEqual({ sent: 0, ok: [false, false, false, false], detail: "not sent: the url must be https, or http to loopback" });
    for (const url of [AURL, "http://127.0.0.1:8080/a", "http://localhost:8080/a", "http://[::1]:8080/a"])
      expect(await send(url), url).toEqual({ sent: 4, ok: [true, true, true, true], detail: "status 200" });
  });

  it("a credential no header can carry is never repeated in a result", async () => {
    const results = await checkApprovalChannel({ url: "http://127.0.0.1:1/", credential: "tzr_first-half\nsecond-half" });
    expect(results[0].detail).toBe("unreachable: request failed");
    for (const part of ["first-half", "second-half"]) expect(JSON.stringify(results)).not.toContain(part);
  });

  it("a field named after a secret, in an answer or in the signed approval, is never repeated in a result", async () => {
    const { fetcher } = channelLike({ extra: { [TEST_RELAY_CREDENTIAL]: 1, ["x\n: unexpected " + TEST_RELAY_CREDENTIAL]: 1 } });
    const signedApproval = { ...signedWithTs(NOW_SEC), [SIGNING_KEY]: 1 };
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher, signedApproval, signingKey: SIGNING_KEY });
    expect(find(results, "proposal answered").detail).toBe("status 200; $: unexpected field; $: unexpected field");
    expect(find(results, "the signed approval is schema-valid").detail).toBe("$: unexpected field");
    for (const secret of [TEST_RELAY_CREDENTIAL, SIGNING_KEY]) expect(JSON.stringify(results)).not.toContain(secret);
  });

  it("a signing key without a signed approval, or a signed approval without a key, fails", async () => {
    const { fetcher } = channelLike();
    const noApproval = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher, signingKey: SIGNING_KEY });
    expect(noApproval.slice(4).map(r => r.ok)).toEqual([false, false, false]);
    const noKey = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher, signedApproval: signedWithTs(NOW_SEC) });
    expect(noKey.slice(4).map(r => r.ok)).toEqual([true, true, false]);
    expect(noKey[6].detail).toBe("no signing key given");
  });

  it("a wrong bearer answered 500 fails (a broken channel must not pass as 'refused')", async () => {
    const { fetcher } = channelLike({ wrongStatus: 500 });
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(find(results, "a wrong bearer").ok).toBe(false);
    expect(find(results, "a wrong bearer").detail).toBe("status 500");
  });

  it("a wrong bearer answered 404 fails (not found is not an auth refusal)", async () => {
    const { fetcher } = channelLike({ wrongStatus: 404 });
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(find(results, "a wrong bearer").ok).toBe(false);
  });

  it("a wrong bearer answered 302 fails (a redirect is not an auth refusal)", async () => {
    const { fetcher } = channelLike({ wrongStatus: 302 });
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(find(results, "a wrong bearer").ok).toBe(false);
  });

  it("a wrong bearer answered 401 passes the check (401 is a valid auth refusal)", async () => {
    const { fetcher } = channelLike({ wrongStatus: 401 });
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(find(results, "a wrong bearer").ok).toBe(true);
  });

  it("a signed approval with a fractional ts fails the safe-integer check", async () => {
    const { fetcher } = channelLike();
    const signed = signedWithTs(1700000000.5);
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher, signedApproval: signed, signingKey: SIGNING_KEY });
    expect(find(results, "the signed approval is schema-valid").ok).toBe(false);
    expect(find(results, "the signed approval ts").ok).toBe(false);
  });

  it("a signed approval with ts above 2^53 - 1 fails the safe-integer check", async () => {
    const { fetcher } = channelLike();
    const signed = signedWithTs(9007199254740992);
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher, signedApproval: signed, signingKey: SIGNING_KEY });
    expect(find(results, "the signed approval is schema-valid").ok).toBe(false);
    expect(find(results, "the signed approval ts").ok).toBe(false);
  });

  it("a signed approval with a valid safe-integer ts passes both checks", async () => {
    const { fetcher } = channelLike();
    const signed = channelSign(SIGNING_KEY, { approval_id: "apr_0123456789abcdef", decision: "approve", tool: { name: "soul.memory_write", arguments: { content: "hi" } }, entity_id: "acme-ent", acting_as: "agent-007", ts: 1700000000 });
    expect(signed).toEqual(signedWithTs(1700000000));
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher, signedApproval: signed, signingKey: SIGNING_KEY });
    expect(find(results, "the signed approval is schema-valid").ok).toBe(true);
    expect(find(results, "the signed approval ts").ok).toBe(true);
    expect(find(results, "the signature covers").ok).toBe(true);
  });
});

describe("T1.16a2: the signing input of a call whose arguments hold a list", () => {
  it("a list keeps its order and its brackets, with the keys inside it sorted", async () => {
    const args = { tags: ["b", "a", { z: 1, y: null }], none: [] };
    const msg = `{"acting_as":"agent-007","approval_id":"apr_0123456789abcdef","decision":"approve","entity_id":"acme-ent","kind":"nhe-relay/approval","tool":{"arguments":{"none":[],"tags":["b","a",{"y":null,"z":1}]},"name":"soul.memory_write"},"ts":${NOW_SEC},"v":1}`;
    const signed = { ...signedWithTs(NOW_SEC), tool: { name: "soul.memory_write", arguments: args }, signature: createHmac("sha256", SIGNING_KEY).update(msg, "utf8").digest("hex") };
    const { fetcher } = channelLike();
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher, signedApproval: signed, signingKey: SIGNING_KEY });
    expect(results.filter(r => !r.ok)).toEqual([]);
  });
});

describe("T1.16 review gap 3: a live approval channel can be held to the contract", () => {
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
    const s = await serve(async () => Response.json({ contract: CONTRACT, approval_id: "apr_" + Math.random().toString(16).slice(2, 10).padEnd(16, "0"), status: "pending" }));
    try {
      const results = await checkApprovalChannel({ url: s.url, credential: TEST_RELAY_CREDENTIAL });
      expect(results.find(r => r.check.startsWith("same proposal_nonce")).ok).toBe(false);
    } finally {
      await s.close();
    }
  });

  it("a channel that folds every proposal into one id, or accepts any credential, fails", async () => {
    const s = await serve(async () => Response.json({ contract: CONTRACT, approval_id: "apr_0123456789abcdef", status: "pending" }));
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

  it("a wrong bearer redirected to a page that answers 401 fails over real HTTP (the redirect is the answer)", async () => {
    const ch = approvalChannel({ url: AURL, signingKey: SIGNING_KEY, credential: TEST_RELAY_CREDENTIAL });
    const srv = httpServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      if (req.url === "/login") { res.writeHead(401); return res.end("{}"); }
      const resp = await ch.handle({ body: Buffer.concat(chunks).toString("utf8"), headers: { authorization: req.headers.authorization } });
      res.writeHead(resp.status === 403 ? 302 : resp.status, { "content-type": "application/json", location: "/login" });
      res.end(await resp.text());
    });
    await new Promise(r => srv.listen(0, "127.0.0.1", r));
    try {
      const results = await checkApprovalChannel({ url: `http://127.0.0.1:${srv.address().port}/`, credential: TEST_RELAY_CREDENTIAL });
      expect(results.map(r => r.ok)).toEqual([true, true, true, false]);
      expect(results[3].detail).toBe("status 302");
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  it("a channel that never answers times out after 10 seconds and fails every check", async () => {
    const real = AbortSignal.timeout, asked = [];
    // Without the tool's limit the server drops the request after 2 seconds, which is not a timeout.
    const srv = httpServer((_req, res) => { setTimeout(() => res.destroy(), 2_000).unref(); });
    await new Promise(r => srv.listen(0, "127.0.0.1", r));
    AbortSignal.timeout = ms => { asked.push(ms); return real.call(AbortSignal, 100); };
    try {
      const results = await checkApprovalChannel({ url: `http://127.0.0.1:${srv.address().port}/`, credential: TEST_RELAY_CREDENTIAL });
      expect(results.map(r => r.ok)).toEqual([false, false, false, false]);
      expect(results[0].detail).toBe("unreachable: timed out");
      expect(asked).toEqual([10_000, 10_000, 10_000, 10_000]);
    } finally {
      AbortSignal.timeout = real;
      srv.closeAllConnections();
      await new Promise(r => srv.close(r));
    }
  });

  it("an unreachable channel fails every check (cannot tell is never a pass)", async () => {
    const results = await checkApprovalChannel({ url: "http://127.0.0.1:1/cp/enterprise/approval", credential: TEST_RELAY_CREDENTIAL });
    expect(results.every(r => !r.ok)).toBe(true);
  });
});

function run(args, env) {
  return new Promise(resolve => {
    execFile(process.execPath, [TOOL, ...args], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, timeout: 30_000 },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}

describe("T1.16a: the conformance command line exit codes", () => {
  it("exits 2 with usage when the url or credential is missing", async () => {
    const noUrl = await run([], { APPROVAL_CONFORMANCE_CREDENTIAL: TEST_RELAY_CREDENTIAL });
    expect(noUrl.code).toBe(2);
    expect(noUrl.stderr).toContain("usage:");
    const noCred = await run(["--url", AURL], {});
    expect(noCred.code).toBe(2);
  });

  it("exits 1 when a check fails (unreachable channel) and 0 when every check passes", async () => {
    const failed = await run(["--url", "http://127.0.0.1:1/cp/enterprise/approval"], { APPROVAL_CONFORMANCE_CREDENTIAL: TEST_RELAY_CREDENTIAL });
    expect(failed.code).toBe(1);
    expect(failed.stdout).toContain("FAIL");

    await withChannel(async url => {
      const ok = await run(["--url", url], { APPROVAL_CONFORMANCE_CREDENTIAL: TEST_RELAY_CREDENTIAL });
      expect(ok.code, ok.stdout + ok.stderr).toBe(0);
      expect(ok.stdout).not.toContain("FAIL");
    });
  });

  it("exits 2 on an argument it does not know or that has no value, never skipping the signed checks", async () => {
    await withChannel(async url => {
      const bad = [["--signed"], ["--signed", ""], ["--sign", "a.json"], ["--signed=a.json"], ["a.json"], ["--url", url]];
      const got = await Promise.all(bad.map(extra => run(["--url", url, ...extra], { APPROVAL_CONFORMANCE_CREDENTIAL: TEST_RELAY_CREDENTIAL })));
      expect(got.map(r => r.code)).toEqual(bad.map(() => 2));
      for (const r of got) expect(r.stderr).toContain("usage:");
    });
  });

  it("exits 1 and prints no part of the credential when it is malformed or the channel echoes it as a field name", async () => {
    const malformed = await run(["--url", "http://127.0.0.1:1/"], { APPROVAL_CONFORMANCE_CREDENTIAL: "tzr_first-half\nsecond-half" });
    expect(malformed.code).toBe(1);
    for (const part of ["first-half", "second-half"]) expect(malformed.stdout + malformed.stderr).not.toContain(part);
    const s = await serve(async init => Response.json({ contract: CONTRACT, approval_id: "apr_0123456789abcdef", status: "pending", [init.headers.authorization.slice(7)]: 1 }));
    try {
      const echoed = await run(["--url", s.url], { APPROVAL_CONFORMANCE_CREDENTIAL: TEST_RELAY_CREDENTIAL });
      expect(echoed.code).toBe(1);
      expect(echoed.stdout).toContain("unexpected field");
      expect(echoed.stdout + echoed.stderr).not.toContain(TEST_RELAY_CREDENTIAL);
    } finally {
      await s.close();
    }
  });

  it("exits 1 for a signing key without --signed, never skipping the signature checks", async () => {
    await withChannel(async url => {
      const r = await run(["--url", url], { APPROVAL_CONFORMANCE_CREDENTIAL: TEST_RELAY_CREDENTIAL, APPROVAL_CONFORMANCE_SIGNING_KEY: SIGNING_KEY });
      expect(r.code, r.stdout).toBe(1);
      expect(r.stdout).toContain("FAIL  the signature covers");
      expect(r.stdout + r.stderr).not.toContain(SIGNING_KEY);
    });
  });

  it("--signed exits 1 for a signature made with a key weaker than the contract allows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "approval-weak-"));
    const file = join(dir, "signed.json");
    writeFileSync(file, JSON.stringify(signedWithTs(NOW_SEC, "short-key")), "utf8");
    try {
      await withChannel(async url => {
        const weak = await run(["--url", url, "--signed", file], { APPROVAL_CONFORMANCE_CREDENTIAL: TEST_RELAY_CREDENTIAL, APPROVAL_CONFORMANCE_SIGNING_KEY: "short-key" });
        expect(weak.code, weak.stdout).toBe(1);
        expect(weak.stdout).not.toContain("short-key");
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--signed exits 0 for a good signature, 1 for a wrong key, no key or an unreadable file, and prints no secret", async () => {
    const dir = mkdtempSync(join(tmpdir(), "approval-signed-"));
    const file = join(dir, "signed.json");
    writeFileSync(file, JSON.stringify(signedWithTs(NOW_SEC)), "utf8");
    const env = { APPROVAL_CONFORMANCE_CREDENTIAL: TEST_RELAY_CREDENTIAL };
    try {
      await withChannel(async url => {
        const got = await Promise.all([
          run(["--url", url, "--signed", file], { ...env, APPROVAL_CONFORMANCE_SIGNING_KEY: SIGNING_KEY }),
          run(["--url", url, "--signed", file], { ...env, APPROVAL_CONFORMANCE_SIGNING_KEY: SIGNING_KEY + "x" }),
          run(["--url", url, "--signed", file], env),
          run(["--url", url, "--signed", join(dir, "missing.json")], { ...env, APPROVAL_CONFORMANCE_SIGNING_KEY: SIGNING_KEY }),
        ]);
        expect(got.map(r => r.code), got.map(r => r.stdout + r.stderr).join("\n")).toEqual([0, 1, 1, 1]);
        for (const r of got) {
          expect(r.stdout + r.stderr).not.toContain(TEST_RELAY_CREDENTIAL);
          expect(r.stdout + r.stderr).not.toContain(SIGNING_KEY);
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

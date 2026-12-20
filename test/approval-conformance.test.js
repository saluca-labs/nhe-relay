// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16a: tools/approval-conformance.mjs must fail a channel that breaks the contract in any one
// way, and its command line must exit 2 on bad usage, 1 on a failed check and 0 only when every
// check passes. Each test below names the fault in the tool it turns red on.

import { describe, it, expect } from "./expect.js";
import { createServer as httpServer } from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TEST_RELAY_CREDENTIAL } from "./support/relay-credential.js";
import { approvalChannel } from "./support/approval-channel-fixture.js";
import { checkApprovalChannel } from "../tools/approval-conformance.mjs";

const CONTRACT = "tiresias.enterprise.approval/v1";
const SIGNING_KEY = "test-only-approval-signing-key-0123456789abcdef";
const AURL = "https://tiresias.test/cp/enterprise/approval";
const TOOL = fileURLToPath(new URL("../tools/approval-conformance.mjs", import.meta.url));
const CRED_SHAPE = /^Bearer tzr_[0-9a-f]{16}_[0-9a-f]{64}$/;

/** A fetcher for a channel that is idempotent per nonce but answers with the given status/contract/id shape. */
function channelLike({ status = 200, contract = CONTRACT, idPrefix = "apr_", acceptAny = false } = {}) {
  const byNonce = new Map();
  const auths = [];
  const fetcher = async (_url, init) => {
    auths.push(init.headers.authorization);
    if (!acceptAny && init.headers.authorization !== `Bearer ${TEST_RELAY_CREDENTIAL}`)
      return Response.json({ contract: CONTRACT, error: "invalid_credential" }, { status: 403 });
    const n = JSON.parse(init.body).proposal_nonce;
    if (!byNonce.has(n)) byNonce.set(n, idPrefix + (byNonce.size + 1).toString(16).padStart(16, "0"));
    return Response.json({ contract, approval_id: byNonce.get(n), status: "pending" }, { status });
  };
  return { fetcher, auths };
}

const find = (results, prefix) => results.find(r => r.check.startsWith(prefix));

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
    const down = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher: async () => { throw new TypeError("fetch failed"); } });
    expect(find(down, "proposal answered").detail).toBe("unreachable: fetch failed");
    const { fetcher } = channelLike({ status: 503 });
    const up = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher });
    expect(find(up, "proposal answered").detail).toBe("status 503");
  });

  it("a signed approval that is null (unreadable file) fails as 'not an object' and never throws", async () => {
    const { fetcher } = channelLike();
    const results = await checkApprovalChannel({ url: AURL, credential: TEST_RELAY_CREDENTIAL, fetcher, signedApproval: null, signingKey: SIGNING_KEY });
    expect(find(results, "the signed approval is schema-valid").ok).toBe(false);
    expect(find(results, "the signed approval is schema-valid").detail).toBe("not an object");
    expect(find(results, "the signature covers").ok).toBe(false);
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

    const ch = approvalChannel({ url: AURL, signingKey: SIGNING_KEY, credential: TEST_RELAY_CREDENTIAL });
    const srv = httpServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const resp = await ch.handle({ body: Buffer.concat(chunks).toString("utf8"), headers: { authorization: req.headers.authorization } });
      res.writeHead(resp.status, { "content-type": "application/json" });
      res.end(await resp.text());
    });
    await new Promise(r => srv.listen(0, "127.0.0.1", r));
    try {
      const ok = await run(["--url", `http://127.0.0.1:${srv.address().port}/cp/enterprise/approval`], { APPROVAL_CONFORMANCE_CREDENTIAL: TEST_RELAY_CREDENTIAL });
      expect(ok.code, ok.stdout + ok.stderr).toBe(0);
      expect(ok.stdout).not.toContain("FAIL");
    } finally {
      await new Promise(r => srv.close(r));
    }
  });
});

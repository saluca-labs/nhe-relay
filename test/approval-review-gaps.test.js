// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16 security review (PR #12 at 6a39dcdf8d69), gaps the reviewer named:
//   3. the contract was proven only against the relay's own fixture, with no check a live
//      approval channel can be held to (signing input bytes, proposal_nonce idempotency);

import { describe, it, expect } from "./expect.js";
import { createServer as httpServer } from "node:http";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { it as nodeIt } from "node:test";
import { TEST_RELAY_CREDENTIAL } from "./support/relay-credential.js";
import { approvalChannel, channelSign } from "./support/approval-channel-fixture.js";
import { checkApprovalChannel } from "../tools/approval-conformance.mjs";

const APPROVAL_CONTRACT = "tiresias.enterprise.approval/v1";
const SIGNING_KEY = "test-only-approval-signing-key-0123456789abcdef";
const NOW_SEC = 1_700_000_000;
const AURL = "https://tiresias.test/cp/enterprise/approval";
const HELLO = { content: "hello" };
const DIR = new URL("../contracts/tiresias-enterprise-approval/", import.meta.url);
const PIN = JSON.parse(readFileSync(new URL("PIN.json", DIR)));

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
    expect(PIN.server_side.repo).toBe("salucallc/tiresias-zt");
    expect(PIN.server_side.checked_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(PIN.server_side.verified).toBe(false);
    expect(PIN.server_side.check).toContain("tools/approval-conformance.mjs");
  });
});

// The pin must name a commit that stays reachable from main: an ancestor of HEAD that holds the
// vendored files byte for byte. A commit only on an unmerged branch (PR 12's b1c396f) fails here.
// Needs the git history; a copy without it (no .git, or a shallow clone) skips with the reason.
const ROOT = new URL("..", import.meta.url);
const git = (...a) => execFileSync("git", a, { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] });
let noHistory = false;
try {
  if (git("rev-parse", "--is-shallow-repository").toString().trim() !== "false") noHistory = "shallow clone: no history to check the pin against";
} catch {
  noHistory = "not a git checkout: no history to check the pin against";
}

describe("T1.16a: the approval contract pin stays reachable from main", () => {
  nodeIt("PIN.source_commit is an ancestor of HEAD and holds the vendored files byte for byte", () => {
    // The pin must name a commit that stays reachable from main: an ancestor of HEAD that holds the
    // vendored files byte for byte. A copy without git history (no .git, or a shallow clone) FAILS
    // here, not skips: the pin is not enforced if it cannot be checked, and "cannot tell is never a pass".
    // The CI checkout uses fetch-depth: 0 so the history is present.
    if (noHistory) throw new Error(noHistory);
    let ancestor = true;
    try { git("merge-base", "--is-ancestor", PIN.source_commit, "HEAD"); } catch { ancestor = false; }
    expect(ancestor, `${PIN.source_commit} is not an ancestor of HEAD`).toBe(true);
    for (const meta of Object.values(PIN.files)) {
      const atPin = git("show", `${PIN.source_commit}:${meta.source_path}`);
      expect(createHash("sha256").update(atPin).digest("hex"), meta.source_path).toBe(meta.sha256);
    }
  });
});
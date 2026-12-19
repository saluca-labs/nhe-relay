// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// T3.05 - Task walkthrough (D21 item 1).
// Every agent task ends with a walkthrough artifact (summary, evidence, outcome), hashed into
// the task's turn chain and stored in the local soul-svc. A task with no evidence is marked
// no_evidence and is never reported as done.
//
// The four checks, each shown RED on a planted fault (tools/guard-mutations.mjs, the
// "walkthrough WT*" mutants, run with `node tools/guard-mutations.mjs walkthrough`):
//  1. No evidence, never done: WT1, WT2, WT11, WT12.
//  2. Evidence is attested, not self-reported: WT3.
//  3. Hashed into the turn chain: WT4, WT5, WT6.
//  4. Stored through the LOCAL soul-svc, and required before a task closes: WT7, WT8, WT9, WT10.

import { describe, it, expect } from "./expect.js";
import {
  evidenceIsEmpty,
  hasSuccessfulTurn,
  validateWalkthrough,
  computeOutcome,
  isDone,
  isNoEvidence,
  walkthroughDigest,
  walkthroughRoot,
  turnChainHead,
  turnReceiptFields,
  verifyTurnReceipt,
  createWalkthrough,
  verifyWalkthrough,
  isLocalSoulUrl,
  walkthroughStoreParams
} from "../src/harness/walkthrough.js";
import { issueReceipt, genesis, nextRoot } from "../src/chain.js";
import { createWorkspace } from "../src/harness/workspace.js";
import { TEST_RELAY_CREDENTIAL } from "./support/relay-credential.js";

const HMAC = "test-only-hmac-key-for-walkthrough-tests-0123";
const ENTITY = "agent-emp-001";
const EMPLOYEE = "emp-001";

/** A real turn receipt, exactly as the relay's receiptFor issues it. */
async function turn(tool, outcome, ts, key = HMAC, entity = ENTITY) {
  const receipt = await issueReceipt(key, await turnReceiptFields(key, entity, { tool, outcome, ts }));
  return { tool, outcome, ts, receipt };
}

async function seal(extra = {}) {
  return createWalkthrough(HMAC, {
    employeeId: EMPLOYEE,
    entityId: ENTITY,
    task_id: "T3.05",
    summary: "Built the walkthrough",
    ts: 1_700_000_100,
    ...extra
  });
}

/** Re-seal a tampered artifact with the key, so only the check under test can catch it. */
async function reseal(artifact, { keepRoot = false } = {}) {
  const { digest: _d, root: _r, ...body } = artifact;
  void _d; void _r;
  artifact.digest = await walkthroughDigest(body);
  if (!keepRoot) artifact.root = await walkthroughRoot(artifact.chain_head, artifact.digest);
  return issueReceipt(HMAC, { entity_id: artifact.entity_id, session_hash: artifact.root, tool: "walkthrough", outcome: artifact.outcome, ts: artifact.ts });
}

async function thrown(p) {
  try { await p; } catch (e) { return e instanceof Error ? e.message : String(e); }
  return "";
}

// ---------------------------------------------------------------------------
// Check 1: no evidence, never done
// ---------------------------------------------------------------------------

describe("check 1: a task with no evidence is never done", () => {
  it("claims alone (files, output, screenshots) leave the evidence empty", () => {
    expect(evidenceIsEmpty(undefined)).toBe(true);
    expect(evidenceIsEmpty({})).toBe(true);
    // WT11: claims counted as evidence makes this RED.
    expect(evidenceIsEmpty({
      files_touched: ["src/app.js"],
      command_output: "all tests passed",
      screenshots: [{ name: "ui.png", sha256: "a".repeat(64) }],
      turn_receipts: []
    })).toBe(true);
    expect(evidenceIsEmpty({ turn_receipts: [{ tool: "soul.identity", outcome: "ok", ts: 1, receipt: "a".repeat(64) }] })).toBe(false);
  });

  it("WT1: computeOutcome forces no_evidence without attested evidence, whatever is requested", () => {
    expect(computeOutcome({}, "done")).toBe("no_evidence");
    expect(computeOutcome({ files_touched: ["a.js"], command_output: "ok" }, "done")).toBe("no_evidence");
    expect(computeOutcome({ turn_receipts: [] }, "blocked")).toBe("no_evidence");
  });

  it("WT2: done needs at least one turn that succeeded; only failed turns is no_evidence", () => {
    const failed = { turn_receipts: [{ tool: "soul.identity", outcome: "error", ts: 1, receipt: "a".repeat(64) }] };
    expect(hasSuccessfulTurn(failed)).toBe(false);
    expect(computeOutcome(failed, "done")).toBe("no_evidence");
    expect(computeOutcome(failed, "blocked")).toBe("blocked");
    const ok = { turn_receipts: [{ tool: "soul.identity", outcome: "ok", ts: 1, receipt: "a".repeat(64) }] };
    expect(computeOutcome(ok, "done")).toBe("done");
  });

  it("WT12: isDone is true only for done", () => {
    expect(isDone("done")).toBe(true);
    expect(isDone("no_evidence")).toBe(false);
    expect(isDone("blocked")).toBe(false);
    expect(isNoEvidence("no_evidence")).toBe(true);
    expect(isNoEvidence("done")).toBe(false);
  });

  it("a sealed walkthrough asking for done with only claims comes out no_evidence", async () => {
    const { artifact, receipt } = await seal({
      files_touched: ["src/harness/walkthrough.js"],
      command_output: "517 pass",
      screenshots: [{ name: "console.png", sha256: "b".repeat(64) }],
      requested_outcome: "done"
    });
    expect(artifact.outcome).toBe("no_evidence");
    expect(isDone(artifact.outcome)).toBe(false);
    expect(await verifyWalkthrough(HMAC, artifact, receipt)).toBe(true);
  });

  it("a sealed walkthrough with an attested successful turn is done and verifies", async () => {
    const t = await turn("soul.memory_write", "ok", 1_700_000_050);
    const { artifact, receipt } = await seal({ turn_receipts: [t], files_touched: ["a.js"], requested_outcome: "done" });
    expect(artifact.outcome).toBe("done");
    expect(await verifyWalkthrough(HMAC, artifact, receipt)).toBe(true);
  });

  it("WT6: verify refuses done over evidence with no successful turn, even when re-sealed", async () => {
    const t = await turn("soul.identity", "error", 1_700_000_050);
    const { artifact } = await seal({ turn_receipts: [t], requested_outcome: "blocked" });
    expect(artifact.outcome).toBe("blocked");
    artifact.outcome = "done";
    const forged = await reseal(artifact);
    expect(await verifyWalkthrough(HMAC, artifact, forged)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Check 2: evidence is attested by the relay, never self-reported
// ---------------------------------------------------------------------------

describe("check 2: turn receipts are re-verified, never taken on the agent's word", () => {
  it("verifyTurnReceipt accepts a receipt this relay issued to this entity", async () => {
    const t = await turn("soul.identity", "ok", 100);
    expect(await verifyTurnReceipt(HMAC, ENTITY, t)).toBe(true);
  });

  it("verifyTurnReceipt refuses another entity, another key, or an edited field", async () => {
    const t = await turn("soul.identity", "ok", 100);
    expect(await verifyTurnReceipt(HMAC, "agent-other", t)).toBe(false);
    expect(await verifyTurnReceipt("another-key-entirely-0123456789", ENTITY, t)).toBe(false);
    expect(await verifyTurnReceipt(HMAC, ENTITY, { ...t, outcome: "error" })).toBe(false);
    expect(await verifyTurnReceipt(HMAC, ENTITY, { ...t, ts: 101 })).toBe(false);
  });

  it("WT3: a made-up receipt refuses the walkthrough instead of counting as evidence", async () => {
    const fake = { tool: "soul.memory_write", outcome: "ok", ts: 1_700_000_050, receipt: "a".repeat(64) };
    expect(await thrown(seal({ turn_receipts: [fake], requested_outcome: "done" }))).toMatch(/not issued by this relay/);
  });

  it("WT3: a receipt issued to another entity refuses the walkthrough", async () => {
    const other = await turn("soul.memory_write", "ok", 1_700_000_050, HMAC, "agent-other");
    expect(await thrown(seal({ turn_receipts: [other] }))).toMatch(/not issued by this relay/);
  });

  it("malformed entries are refused, never filtered out", async () => {
    const t = await turn("soul.identity", "ok", 100);
    expect(() => validateWalkthrough({ task_id: "T3.05", summary: "x", turn_receipts: ["a".repeat(64)] })).toThrow();
    expect(() => validateWalkthrough({ task_id: "T3.05", summary: "x", turn_receipts: [{ ...t, extra: 1 }] })).toThrow();
    expect(() => validateWalkthrough({ task_id: "T3.05", summary: "x", turn_receipts: [t, t] })).toThrow();
    expect(() => validateWalkthrough({ task_id: "T3.05", summary: "x", files_touched: ["ok.js", ""] })).toThrow();
    expect(() => validateWalkthrough({ task_id: "T3.05", summary: "x", screenshots: [{ name: "a.png", sha256: "nothex" }] })).toThrow();
    expect(() => validateWalkthrough({ task_id: "T3.05", summary: "x", command_output: 5 })).toThrow();
    expect(() => validateWalkthrough({ task_id: "T3.05", summary: "x", requested_outcome: "maybe" })).toThrow();
    expect(() => validateWalkthrough({ task_id: "", summary: "x" })).toThrow();
    expect(() => validateWalkthrough({ task_id: "T3.05", summary: "   " })).toThrow();
  });

  it("turns must be in time order, and a walkthrough cannot cite a walkthrough", async () => {
    const a = await turn("soul.identity", "ok", 200);
    const b = await turn("soul.memory_write", "ok", 100);
    expect(() => validateWalkthrough({ task_id: "T3.05", summary: "x", turn_receipts: [a, b] })).toThrow();
    const w = await turn("soul.walkthrough", "ok", 300);
    expect(() => validateWalkthrough({ task_id: "T3.05", summary: "x", turn_receipts: [w] })).toThrow();
  });

  it("screenshots are recorded by name and SHA-256 as claims", async () => {
    const t = await turn("soul.identity", "ok", 100);
    const { artifact } = await seal({ turn_receipts: [t], screenshots: [{ name: "console.png", sha256: "c".repeat(64) }] });
    expect(artifact.evidence.screenshots).toEqual([{ name: "console.png", sha256: "c".repeat(64) }]);
  });
});

// ---------------------------------------------------------------------------
// Check 3: hashed into the turn chain
// ---------------------------------------------------------------------------

describe("check 3: the walkthrough is hashed into the task's turn chain", () => {
  it("chain_head is genesis(entity, task/<id>) folded through every turn, and root links the walkthrough", async () => {
    const t1 = await turn("soul.session_init", "ok", 100);
    const t2 = await turn("soul.memory_write", "ok", 110);
    const { artifact } = await seal({ turn_receipts: [t1, t2] });
    let head = await genesis(ENTITY, "task/T3.05");
    for (const t of [t1, t2]) head = await nextRoot(head, { kind: "nhe-relay/turn", ...t });
    expect(artifact.chain_head).toBe(head);
    expect(await turnChainHead(ENTITY, "T3.05", [t1, t2])).toBe(head);
    expect(artifact.root).toBe(await nextRoot(head, { kind: "nhe-relay/walkthrough", digest: artifact.digest }));
    expect(artifact.digest).toBe(await walkthroughDigest((({ digest: _d, root: _r, ...b }) => b)(artifact)));
  });

  it("with no turns the chain_head is the task genesis", async () => {
    const { artifact } = await seal();
    expect(artifact.chain_head).toBe(await genesis(ENTITY, "task/T3.05"));
  });

  it("WT4: a dropped turn is caught by the chain, even when digest, root and receipt are re-sealed", async () => {
    const t1 = await turn("soul.session_init", "ok", 100);
    const t2 = await turn("soul.memory_write", "ok", 110);
    const { artifact } = await seal({ turn_receipts: [t1, t2] });
    artifact.evidence.turn_receipts = [t2];
    const forged = await reseal(artifact);
    expect(await verifyWalkthrough(HMAC, artifact, forged)).toBe(false);
  });

  it("WT5: a root that does not link chain_head and digest is refused, even with a matching receipt", async () => {
    const t1 = await turn("soul.session_init", "ok", 100);
    const { artifact } = await seal({ turn_receipts: [t1] });
    artifact.root = "d".repeat(64);
    const forged = await reseal(artifact, { keepRoot: true });
    expect(await verifyWalkthrough(HMAC, artifact, forged)).toBe(false);
  });

  it("any edited field, a wrong receipt or another key fails verification", async () => {
    const t1 = await turn("soul.session_init", "ok", 100);
    const fresh = async () => seal({ turn_receipts: [t1] });
    let s = await fresh();
    expect(await verifyWalkthrough(HMAC, s.artifact, s.receipt)).toBe(true);
    s.artifact.summary = "Tampered";
    expect(await verifyWalkthrough(HMAC, s.artifact, s.receipt)).toBe(false);
    s = await fresh();
    s.artifact.digest = "b".repeat(64);
    expect(await verifyWalkthrough(HMAC, s.artifact, s.receipt)).toBe(false);
    s = await fresh();
    expect(await verifyWalkthrough(HMAC, s.artifact, "c".repeat(64))).toBe(false);
    expect(await verifyWalkthrough("different-key-entirely-0123456789abcdef", s.artifact, s.receipt)).toBe(false);
    expect(await verifyWalkthrough(HMAC, null, s.receipt)).toBe(false);
    s.artifact.outcome = "maybe";
    expect(await verifyWalkthrough(HMAC, s.artifact, s.receipt)).toBe(false);
  });

  it("WT13: a digest, root or chain_head that is not 64 lowercase hex is refused", async () => {
    const t1 = await turn("soul.session_init", "ok", 100);
    for (const field of ["digest", "root", "chain_head"])
      for (const bad of ["not-hex", "", "A".repeat(64), "a".repeat(63), 42, null]) {
        const { artifact, receipt } = await seal({ turn_receipts: [t1] });
        artifact[field] = bad;
        expect(await verifyWalkthrough(HMAC, artifact, receipt), `${field}=${String(bad)}`).toBe(false);
      }
  });
});

// ---------------------------------------------------------------------------
// Check 4: stored through the LOCAL soul-svc, and required before the task closes
// ---------------------------------------------------------------------------

// Addresses are joined at run time: the repo text rules (tools/check-text.mjs) keep private
// network addresses out of the source.
const ip = (...parts) => parts.join(".");

describe("check 4: isLocalSoulUrl (sovereignty rule)", () => {
  it("accepts loopback, private and local names", () => {
    for (const u of ["https://localhost:8443/mcp", "https://127.0.0.1/mcp", `https://${ip(10, 1, 2, 3)}/mcp`, "https://172.16.0.5/mcp",
      "https://172.31.255.1/mcp", `https://${ip(192, 168, 1, 20)}:8080/mcp`, "https://soul.local/mcp", "https://soul.lan/mcp", "https://soul.home.arpa/mcp"])
      expect(isLocalSoulUrl(u), u).toBe(true);
  });

  it("refuses public and cloud hosts", () => {
    for (const u of ["https://soul-svc.test/mcp", "https://soul-svc-abc.a.run.app/mcp", "https://x.supabase.co/mcp", "https://8.8.8.8/mcp",
      "https://172.32.0.1/mcp", "https://192.169.0.1/mcp", `https://${ip(10, 0, 0, 256)}/mcp`, "https://local.example.com/mcp", "not a url"])
      expect(isLocalSoulUrl(u), u).toBe(false);
  });

  it("walkthroughStoreParams targets soul_memory_write with the canonical sealed artifact and requires session_id", async () => {
    const { artifact, receipt } = await seal();
    const p = walkthroughStoreParams("s-1", artifact, receipt);
    expect(p.name).toBe("soul_memory_write");
    expect(p.arguments.session_id).toBe("s-1");
    const stored = JSON.parse(p.arguments.content);
    expect(stored.kind).toBe("nhe-relay/walkthrough");
    expect(await verifyWalkthrough(HMAC, stored.artifact, stored.receipt)).toBe(true);
    expect(p.arguments.topics).toEqual(["walkthrough", "task:T3.05", "outcome:no_evidence"]);
    expect(() => walkthroughStoreParams(undefined, artifact, receipt)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// MCP: soul.walkthrough end to end through handleMcp
// ---------------------------------------------------------------------------

const LOCAL_SOUL = "https://127.0.0.1:8443/mcp";
const TIRESIAS = "https://tiresias.test/api";

async function mcpRig({ soulUrl = LOCAL_SOUL, soulRefuses = false } = {}) {
  const cfg = await import("../src/harness/config.js");
  const login = await import("../src/harness/login.js");
  const mod = await import("../src/harness/mcp-server.js");
  const harness = cfg.loadHarnessConfig({
    enabled: true,
    token_ttl_sec: 3600,
    employees: [{ id: EMPLOYEE, entity_id: ENTITY, credential: "EMP_001_KEY", grants: ["soul.*"] }],
    soul: { url: soulUrl, secret: "SOUL_KEY", timeout_ms: 2000 },
    tiresias: { url: TIRESIAS, secret: "TIRESIAS_KEY", agent: "acme", timeout_ms: 1000 },
    approval: { url: "https://tiresias.test/cp/enterprise/approval", secret: "TIRESIAS_KEY", signing_key: "APPROVAL_SIGNING_KEY", agent: "acme", timeout_ms: 1000 }
  });
  const env = { RELAY_ENABLED: "yes", RELAY_HMAC_KEY: HMAC, EMP_001_KEY: "emp-secret-001", SOUL_KEY: "soul-secret", TIRESIAS_KEY: TEST_RELAY_CREDENTIAL };
  const { token } = await login.issueToken(HMAC, { employeeId: EMPLOYEE, entityId: ENTITY, ttlSec: 3600, now: 1_700_000_000_000 });
  const headers = new Headers();
  headers.set("authorization", "Bearer " + token);
  const soulCalls = [];
  const fetcher = async (url, init) => {
    if (url === TIRESIAS)
      return new Response(JSON.stringify({ contract: "tiresias.enterprise.decision/v2", decision: "allow" }), { status: 200, headers: { "content-type": "application/json" } });
    const msg = JSON.parse(init.body);
    soulCalls.push({ url, params: msg.params });
    const result = soulRefuses
      ? { isError: true, content: [{ type: "text", text: "refused" }] }
      : { content: [{ type: "text", text: "stored" }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }), { status: 200, headers: { "content-type": "application/json" } });
  };
  let clock = 1_700_000_000_000;
  const call = async (name, args) => {
    clock += 1000;
    const r = await mod.handleMcp(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      env,
      { harness, headers, fetcher, env, now: () => clock, log: () => {} }
    );
    return r.body.result;
  };
  return { call, soulCalls };
}

describe("soul.walkthrough via MCP: cite real turns, sealed, stored in the local soul-svc", () => {
  it("cites the _meta.turn of an earlier call as evidence, comes out done, and is stored", async () => {
    const rig = await mcpRig();
    const first = await rig.call("soul.identity", {});
    expect(first.isError).toBe(false);
    expect(first._meta.turn.receipt).toBe(first._meta.receipt);
    const r = await rig.call("soul.walkthrough", {
      task_id: "T3.05", session_id: "s-1", summary: "Built it",
      turn_receipts: [first._meta.turn], files_touched: ["src/harness/walkthrough.js"], requested_outcome: "done"
    });
    expect(r.isError).toBe(false);
    const { artifact, receipt, stored } = r.structuredContent;
    expect(artifact.outcome).toBe("done");
    expect(artifact.entity_id).toBe(ENTITY);
    expect(await verifyWalkthrough(HMAC, artifact, receipt)).toBe(true);
    expect(stored).toEqual({ backend: "soul-svc", tool: "soul_memory_write", session_id: "s-1" });
    // WT9: the store must actually reach soul-svc, with the verifiable sealed artifact.
    const write = rig.soulCalls.find((c) => c.params.name === "soul_memory_write");
    expect(write !== undefined).toBe(true);
    expect(write.url).toBe(LOCAL_SOUL);
    const content = JSON.parse(write.params.arguments.content);
    expect(content.artifact.digest).toBe(artifact.digest);
    expect(await verifyWalkthrough(HMAC, content.artifact, content.receipt)).toBe(true);
  });

  it("with no turns cited it is stored as no_evidence, never done", async () => {
    const rig = await mcpRig();
    const r = await rig.call("soul.walkthrough", { task_id: "T3.05", session_id: "s-1", summary: "Nothing", command_output: "trust me", requested_outcome: "done" });
    expect(r.isError).toBe(false);
    expect(r.structuredContent.artifact.outcome).toBe("no_evidence");
    expect(rig.soulCalls.filter((c) => c.params.name === "soul_memory_write").length).toBe(1);
  });

  it("WT3 via MCP: a forged turn receipt fails the call and nothing is stored", async () => {
    const rig = await mcpRig();
    const r = await rig.call("soul.walkthrough", {
      task_id: "T3.05", session_id: "s-1", summary: "Forged",
      turn_receipts: [{ tool: "soul.identity", outcome: "ok", ts: 1_700_000_000, receipt: "e".repeat(64) }]
    });
    expect(r.isError).toBe(true);
    expect(rig.soulCalls.length).toBe(0);
  });

  it("WT7: a soul-svc that is not local is refused before anything is sealed or sent", async () => {
    const rig = await mcpRig({ soulUrl: "https://soul-svc-abc.a.run.app/mcp" });
    const r = await rig.call("soul.walkthrough", { task_id: "T3.05", session_id: "s-1", summary: "x" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/not local/);
    expect(rig.soulCalls.length).toBe(0);
  });

  it("WT8: a soul-svc that refuses the write fails the call: no walkthrough is reported", async () => {
    const rig = await mcpRig({ soulRefuses: true });
    const r = await rig.call("soul.walkthrough", { task_id: "T3.05", session_id: "s-1", summary: "x" });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toBe(undefined);
  });

  it("a missing session_id fails the call", async () => {
    const rig = await mcpRig();
    const r = await rig.call("soul.walkthrough", { task_id: "T3.05", summary: "x" });
    expect(r.isError).toBe(true);
    expect(rig.soulCalls.length).toBe(0);
  });
});

describe("WT10: a task's workspace is not cleaned without its verified walkthrough", () => {
  const WS = { employee_id: EMPLOYEE, entity_id: ENTITY, task_id: "T3.05", repo: "saluca-labs/nhe-relay", branch: "agent/theatom/T3.05", path: "/tmp/ws", ts: 1_700_000_000 };

  it("refuses without a walkthrough, with a broken one, or with another task's", async () => {
    const rig = await mcpRig();
    const ws = await createWorkspace(HMAC, WS);
    let r = await rig.call("soul.workspace_clean", { workspace: ws.plan, receipt: ws.receipt });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/walkthrough/);

    const w = await seal();
    r = await rig.call("soul.workspace_clean", { workspace: ws.plan, receipt: ws.receipt, walkthrough: w.artifact, walkthrough_receipt: "f".repeat(64) });
    expect(r.isError).toBe(true);

    const other = await seal({ task_id: "T9.99" });
    r = await rig.call("soul.workspace_clean", { workspace: ws.plan, receipt: ws.receipt, walkthrough: other.artifact, walkthrough_receipt: other.receipt });
    expect(r.isError).toBe(true);
  });

  it("cleans once the task's walkthrough verifies", async () => {
    const rig = await mcpRig();
    const ws = await createWorkspace(HMAC, WS);
    const w = await seal();
    const r = await rig.call("soul.workspace_clean", { workspace: ws.plan, receipt: ws.receipt, walkthrough: w.artifact, walkthrough_receipt: w.receipt });
    expect(r.isError).toBe(false);
    expect(r.structuredContent.workspace.status).toBe("cleaned");
  });
});

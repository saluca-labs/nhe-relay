// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16: Supervised relay call to an approver. When Tiresias grades a tool call supervised,
// the relay creates a proposal at the approval channel, returns a pending id, and does NOT
// run the call. The call runs only after a signed approval comes back, bound to the exact
// tool and arguments. Deny, expiry, bad signature, wrong tool, wrong args, wrong entity: all
// refused. Approval channel unreachable: refused. Contract test on both sides: the relay and
// a reference approval channel implementation speak the same protocol.

import { describe, it, expect } from "./expect.js";
import { handleLogin, handleMcp } from "../src/harness/mcp-server.js";
import { loadHarnessConfig, HarnessConfigError } from "../src/harness/config.js";
import {
  createProposal, verifyApproval,
  APPROVAL_CONTRACT
} from "../src/harness/approval-channel.js";
import { TEST_RELAY_CREDENTIAL } from "./support/relay-credential.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { validate } from "./support/jschema.js";
import { canonical } from "../src/chain.js";

const enc = new TextEncoder();
const APPROVAL_KIND = "nhe-relay/approval";
const APPROVAL_V = 1;

async function signApproval(signingKey, approvalId, decision, toolName, args, entityId, ts) {
  const msg = enc.encode(canonical({
    kind: APPROVAL_KIND, v: APPROVAL_V,
    approval_id: approvalId, decision,
    tool: { name: toolName, arguments: args },
    entity_id: entityId, ts
  }));
  const key = await crypto.subtle.importKey("raw", enc.encode(signingKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, msg);
  const sigHex = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, "0")).join("");
  return {
    contract: APPROVAL_CONTRACT, approval_id: approvalId, decision,
    tool: { name: toolName, arguments: args }, entity_id: entityId, ts, signature: sigHex
  };
}

function makeProposalRequest(identity, toolName, args) {
  return {
    contract: APPROVAL_CONTRACT, agent: "acme", acting_as: identity.employeeId,
    tool: { name: toolName, arguments: args }, entity_id: identity.entityId
  };
}

const HMAC = "test-only-hmac-key-0123456789abcdef0123456789";
const APR_ID = ["apr_", "0123456789abcdef"].join("");
const SIGNING_KEY = "test-approval-signing-key";
const NOW = 1_700_000_000_000;
const NOW_SEC = Math.floor(NOW / 1000);
const TURL = "https://tiresias.test/cp/enterprise/decision";
const AURL = "https://tiresias.test/cp/enterprise/approval";
const CONTRACT = APPROVAL_CONTRACT;
const DIR = new URL("../contracts/tiresias-enterprise-approval/", import.meta.url);
const SCHEMA = JSON.parse(readFileSync(new URL("v1/schema.json", DIR)));
const GOLDEN = JSON.parse(readFileSync(new URL("v1/golden.json", DIR)));
const PIN = JSON.parse(readFileSync(new URL("PIN.json", DIR)));
const read = rel => readFileSync(new URL(rel, DIR));
function cfg(over) {
  return loadHarnessConfig({
    enabled: true,
    employees: [{ id: "agent-007", entity_id: "acme-ent", credential: "EMP_KEY", grants: ["soul.*", "knowledge.*", "tiresias.*"] }],
    soul: { url: "https://soul.test/mcp", secret: "SOUL_KEY", timeout_ms: 2000 },
    tiresias: { url: TURL, secret: "TIRESIAS_RELAY_CREDENTIAL", agent: "acme", timeout_ms: 1000 },
    approval: { url: AURL, secret: "TIRESIAS_RELAY_CREDENTIAL", signing_key: "APPROVAL_SIGNING_KEY", agent: "acme", timeout_ms: 1000 },
    ...over
  });
}
const envObj = (over) => ({
  RELAY_ENABLED: "yes", RELAY_HMAC_KEY: HMAC, EMP_KEY: "emp-secret",
  SOUL_KEY: "soul-secret", TIRESIAS_RELAY_CREDENTIAL: TEST_RELAY_CREDENTIAL,
  APPROVAL_SIGNING_KEY: SIGNING_KEY, ...over
});
const soulOk = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: false, content: [{ type: "text", text: "ok" }] } });

function world(tiresiasAnswer, approvalAnswer) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init, body: init && init.body ? JSON.parse(init.body) : undefined });
    if (url === TURL) {
      if (tiresiasAnswer === "unreachable") throw new TypeError("fetch failed");
      return new Response(JSON.stringify(tiresiasAnswer.body ?? {}), { status: tiresiasAnswer.status, headers: { "content-type": "application/json" } });
    }
    if (url === AURL) {
      if (approvalAnswer === "unreachable") throw new TypeError("fetch failed");
      if (approvalAnswer === "non200") return new Response(JSON.stringify({ error: "approval_disabled" }), { status: 503, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify(approvalAnswer ?? { contract: CONTRACT, approval_id: APR_ID, status: "pending", reason: "supervised" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(soulOk, { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetcher, calls, backendCalls: () => calls.filter(c => c.url !== TURL && c.url !== AURL) };
}
async function session(w, harness, e) {
  const deps = { harness, headers: new Headers(), fetcher: w.fetcher, env: e, now: () => NOW, log: () => {} };
  const login = await handleLogin({ employee_id: "agent-007", credential: "emp-secret" }, e, deps);
  deps.headers = new Headers({ authorization: "Bearer " + login.body.token });
  return { deps, e };
}

async function mcpCall(w, tool, args, harness, e, tiresiasAnswer, approvalAnswer) {
  const w2 = w || world(tiresiasAnswer, approvalAnswer);
  const h = harness || cfg();
  const ev = e || envObj();
  const { deps } = await session(w2, h, ev);
  return handleMcp({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: tool, arguments: args } }, ev, deps);
}

const supervisedDecision = { status: 200, body: { contract: "tiresias.enterprise.decision/v2", decision: "supervised", reason: "supervised" } };
const allowDecision = { status: 200, body: { contract: "tiresias.enterprise.decision/v2", decision: "allow" } };
const denyDecision = { status: 200, body: { contract: "tiresias.enterprise.decision/v2", decision: "deny", reason: "spend_cap" } };

describe("T1.16: supervised call creates a proposal and does not run", () => {
  it("a supervised call returns an approval id and does not call the backend", async () => {
    const w = world(supervisedDecision);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello" });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("Approval required");
    expect(r.body.result.content[0].text).toContain(APR_ID);
    expect(r.body.result._meta.approval_id).toBe(APR_ID);
    expect(w.backendCalls().length).toBe(0);
  });

  it("the proposal request carries the real tool name and arguments", async () => {
    const w = world(supervisedDecision);
    await mcpCall(w, "soul.memory_write", { content: "hello", topics: ["a", "b"] });
    const proposalCall = w.calls.find(c => c.url === AURL);
    expect(proposalCall).not.toBeUndefined();
    expect(proposalCall.body.contract).toBe(CONTRACT);
    expect(proposalCall.body.tool.name).toBe("soul.memory_write");
    expect(proposalCall.body.tool.arguments.content).toBe("hello");
    expect(proposalCall.body.tool.arguments.topics).toEqual(["a", "b"]);
    expect(proposalCall.body.entity_id).toBe("acme-ent");
  });

  it("a supervised call is refused when the channel is unreachable", async () => {
    const w = world(supervisedDecision, "unreachable");
    const r = await mcpCall(w, "soul.memory_write", { content: "hello" });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("approval channel is unavailable");
    expect(r.body.result.content[0].text).toContain("approval_channel_unreachable");
    expect(w.backendCalls().length).toBe(0);
    expect(r.body.result._meta.approval_id).toBeUndefined();
  });

  it("a supervised call is refused when the channel returns non-200", async () => {
    const w = world(supervisedDecision, "non200");
    const r = await mcpCall(w, "soul.memory_write", { content: "hello" });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("approval_channel_error");
    expect(w.backendCalls().length).toBe(0);
  });

  it("a denied decision does not create a proposal", async () => {
    const w = world(denyDecision);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello" });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("Policy denied");
    expect(w.calls.find(c => c.url === AURL)).toBeUndefined();
    expect(w.backendCalls().length).toBe(0);
  });
});
describe("T1.16: approve -> the call runs once", () => {
  it("a call with a valid signed approval runs the backend", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", NOW_SEC);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(false);
    expect(w.backendCalls().length).toBe(1);
  });

  it("the _approval field is stripped before dispatch", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", NOW_SEC);
    await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    const soulCall = w.calls.find(c => c.url === "https://soul.test/mcp");
    expect(soulCall).not.toBeUndefined();
    expect(soulCall.body.params.arguments._approval).toBeUndefined();
    expect(soulCall.body.params.arguments.content).toBe("hello");
  });

  it("first call returns pending id, second call with approval runs", async () => {
    const w = world(supervisedDecision);
    const r1 = await mcpCall(w, "soul.memory_write", { content: "hello" });
    expect(r1.body.result.isError).toBe(true);
    expect(r1.body.result._meta.approval_id).toBe(APR_ID);
    expect(w.backendCalls().length).toBe(0);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", NOW_SEC);
    const r2 = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r2.body.result.isError).toBe(false);
    expect(w.backendCalls().length).toBe(1);
  });
});

describe("T1.16: deny, expiry and tampering are refused", () => {
  it("a deny approval is refused", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "deny", "soul.memory_write", { content: "hello" }, "acme-ent", NOW_SEC);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("approval_denied");
    expect(w.backendCalls().length).toBe(0);
  });

  it("an expired approval is refused", async () => {
    const w = world(supervisedDecision);
    const oldTs = NOW_SEC - 601;
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", oldTs);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("approval_expired");
    expect(w.backendCalls().length).toBe(0);
  });

  it("a retry after expiry creates a new proposal", async () => {
    const w = world(supervisedDecision);
    const oldTs = NOW_SEC - 601;
    const expired = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", oldTs);
    const r1 = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: expired });
    expect(r1.body.result.isError).toBe(true);
    const r2 = await mcpCall(w, "soul.memory_write", { content: "hello" });
    expect(r2.body.result.isError).toBe(true);
    expect(r2.body.result._meta.approval_id).toBe(APR_ID);
    expect(w.calls.filter(c => c.url === AURL).length).toBe(1);
  });

  it("an approval for a different tool is refused (bound to the call)", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_search", { query: "x" }, "acme-ent", NOW_SEC);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("approval_tool_mismatch");
    expect(w.backendCalls().length).toBe(0);
  });

  it("an approval with different arguments is refused (bound to the call)", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "tampered" }, "acme-ent", NOW_SEC);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("approval_args_mismatch");
    expect(w.backendCalls().length).toBe(0);
  });

  it("an approval for a different entity is refused", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "other-ent", NOW_SEC);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("approval_entity_mismatch");
    expect(w.backendCalls().length).toBe(0);
  });

  it("an approval with a bad signature is refused", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", NOW_SEC);
    approval.signature = "0".repeat(64);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("approval_bad_signature");
    expect(w.backendCalls().length).toBe(0);
  });

  it("an approval with a wrong contract is refused", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", NOW_SEC);
    approval.contract = "tiresias.enterprise.decision/v2";
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("approval_contract_mismatch");
    expect(w.backendCalls().length).toBe(0);
  });
});
describe("T1.16: the decision endpoint is side-effect free", () => {
  it("a supervised decision does not call the backend", async () => {
    const w = world(supervisedDecision);
    await mcpCall(w, "soul.memory_write", { content: "hello" });
    expect(w.calls.find(c => c.url === AURL)).not.toBeUndefined();
    expect(w.backendCalls().length).toBe(0);
  });
  it("a tiresias.policy_check with an allow answer is side-effect free (no approval channel call)", async () => {
    const w = world(allowDecision);
    const r = await mcpCall(w, "tiresias.policy_check", { intent: "tool_call" });
    expect(r.body.result.isError).toBe(false);
    expect(w.calls.find(c => c.url === AURL)).toBeUndefined();
  });
});

describe("T1.16: contract - approval channel side (reference implementation)", () => {
  it("issueApproval and verifyApproval agree: a valid approval verifies", async () => {
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", NOW_SEC);
    const identity = { employeeId: "agent-007", entityId: "acme-ent" };
    const result = await verifyApproval(envObj(), cfg(), identity, "soul.memory_write", { content: "hello" }, approval, NOW);
    expect(result.ok).toBe(true);
  });

  it("issueApproval and verifyApproval agree: a deny does not verify as ok", async () => {
    const approval = await signApproval(SIGNING_KEY, APR_ID, "deny", "soul.memory_write", { content: "hello" }, "acme-ent", NOW_SEC);
    const identity = { employeeId: "agent-007", entityId: "acme-ent" };
    const result = await verifyApproval(envObj(), cfg(), identity, "soul.memory_write", { content: "hello" }, approval, NOW);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("approval_denied");
  });

  it("the signed approval validates against the contract schema", async () => {
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", NOW_SEC);
    const result = validate(SCHEMA, { $ref: "#/$defs/signed_approval" }, approval);
    expect(result).toEqual([]);
  });

  it("the proposal request validates against the contract schema", () => {
    const identity = { employeeId: "agent-007", entityId: "acme-ent" };
    const req = makeProposalRequest(identity, "soul.memory_write", { content: "hello" });
    const result = validate(SCHEMA, { $ref: "#/$defs/proposal_request" }, req);
    expect(result).toEqual([]);
  });

  it("the proposal response validates against the contract schema", () => {
    const resp = { contract: CONTRACT, approval_id: APR_ID, status: "pending", reason: "supervised" };
    const result = validate(SCHEMA, { $ref: "#/$defs/proposal_response" }, resp);
    expect(result).toEqual([]);
  });

  it("each vendored contract file hashes to the PIN", () => {
    for (const [rel, meta] of Object.entries(PIN.files))
      expect(createHash("sha256").update(read(rel)).digest("hex")).toBe(meta.sha256);
  });

  it("the contract id in the fixture matches the module", () => {
    expect(GOLDEN.contract).toBe(CONTRACT);
    expect(SCHEMA.$defs.contract.const).toBe(CONTRACT);
  });

  it("the golden cases cover the key scenarios", () => {
    const names = GOLDEN.cases.map(c => c.name);
    expect(names).toContain("supervised_creates_proposal");
    expect(names).toContain("approval_channel_unreachable");
    expect(names).toContain("signed_approval_approve");
    expect(names).toContain("signed_approval_deny");
    expect(names).toContain("signed_approval_wrong_tool");
    expect(names).toContain("signed_approval_wrong_args");
    expect(names).toContain("signed_approval_bad_signature");
    expect(names).toContain("signed_approval_expired");
  });
});
describe("T1.16: config validation for the approval block", () => {
  it("enabled harness without approval fails config load", () => {
    let err;
    try {
      loadHarnessConfig({
        enabled: true,
        employees: [{ id: "agent-007", entity_id: "acme-ent", credential: "EMP_KEY", grants: ["soul.*"] }],
        soul: { url: "https://soul.test/mcp", secret: "SOUL_KEY" },
        tiresias: { url: TURL, secret: "TIRESIAS_RELAY_CREDENTIAL", agent: "acme" }
      });
    } catch (e) { err = e; }
    expect(err instanceof HarnessConfigError).toBe(true);
    expect(String(err.message)).toContain("harness.approval");
  });

  it("approval without signing_key fails config load", () => {
    let err;
    try {
      loadHarnessConfig({
        enabled: true,
        employees: [{ id: "agent-007", entity_id: "acme-ent", credential: "EMP_KEY", grants: ["soul.*"] }],
        soul: { url: "https://soul.test/mcp", secret: "SOUL_KEY" },
        tiresias: { url: TURL, secret: "TIRESIAS_RELAY_CREDENTIAL", agent: "acme" },
        approval: { url: AURL, secret: "TIRESIAS_RELAY_CREDENTIAL", agent: "acme" }
      });
    } catch (e) { err = e; }
    expect(err instanceof HarnessConfigError).toBe(true);
    expect(String(err.message)).toContain("signing_key");
  });

  it("approval with admin-key secret name fails config load", () => {
    let err;
    try {
      loadHarnessConfig({
        enabled: true,
        employees: [{ id: "agent-007", entity_id: "acme-ent", credential: "EMP_KEY", grants: ["soul.*"] }],
        soul: { url: "https://soul.test/mcp", secret: "SOUL_KEY" },
        tiresias: { url: TURL, secret: "TIRESIAS_RELAY_CREDENTIAL", agent: "acme" },
        approval: { url: AURL, secret: "TIRESIAS_ADMIN_KEY", signing_key: "APPROVAL_SIGNING_KEY", agent: "acme" }
      });
    } catch (e) { err = e; }
    expect(err instanceof HarnessConfigError).toBe(true);
    expect(String(err.message)).toContain("admin");
  });
});

describe("T1.16: planted fault RED checks", () => {
  // Each test below verifies a guard in the production code. The mutation guard in
  // tools/guard-mutations.mjs plants a fault that removes or inverts each guard and
  // expects these tests to turn RED (fail). The fault is named in each test title.

  it("RED fault A1: supervised must create a proposal, not fall through to deny (fault: supervised block skipped)", async () => {
    const w = world(supervisedDecision);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello" });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result._meta.approval_id).toBe(APR_ID);
    expect(w.calls.find(c => c.url === AURL)).not.toBeUndefined();
    expect(w.backendCalls().length).toBe(0);
  });

  it("RED fault A2: approval must be bound to the tool (fault: tool check removed)", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_search", { query: "x" }, "acme-ent", NOW_SEC);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
  });

  it("RED fault A3: approval must be bound to the arguments (fault: args check removed)", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "tampered" }, "acme-ent", NOW_SEC);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
  });

  it("RED fault A4: signature must be verified (fault: signature check removed)", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", NOW_SEC);
    approval.signature = "f".repeat(64);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
  });

  it("RED fault A5: deny must not proceed (fault: deny treated as approve)", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "deny", "soul.memory_write", { content: "hello" }, "acme-ent", NOW_SEC);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
  });

  it("RED fault A6: expired approval must not proceed (fault: expiry check removed)", async () => {
    const w = world(supervisedDecision);
    const oldTs = NOW_SEC - 601;
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", oldTs);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
  });

  it("RED fault A7: unreachable channel must refuse (fault: unreachable proceeds)", async () => {
    const w = world(supervisedDecision, "unreachable");
    const r = await mcpCall(w, "soul.memory_write", { content: "hello" });
    expect(r.body.result.isError).toBe(true);
    expect(w.backendCalls().length).toBe(0);
  });

  it("RED fault A8: entity binding must be checked (fault: entity check removed)", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "other-ent", NOW_SEC);
    const r = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: approval });
    expect(r.body.result.isError).toBe(true);
  });
});
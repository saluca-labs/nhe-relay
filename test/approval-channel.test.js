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
import { LocalLimiter } from "../src/local-limiter.js";
import { durableLimiter, journalPath } from "./support/durable-limiter.js";
import { approvalChannel, channelSign } from "./support/approval-channel-fixture.js";
import {
  redeemApproval, approvalOnceRule, APPROVAL_TTL_SEC, APPROVAL_SKEW_SEC
} from "../src/harness/approval-channel.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { validate } from "./support/jschema.js";
import { canonical } from "../src/chain.js";

const enc = new TextEncoder();
const APPROVAL_KIND = "nhe-relay/approval";
const APPROVAL_V = 1;

async function signApproval(signingKey, approvalId, decision, toolName, args, entityId, ts, actingAs = "agent-007") {
  const msg = enc.encode(canonical({
    kind: APPROVAL_KIND, v: APPROVAL_V,
    approval_id: approvalId, decision,
    tool: { name: toolName, arguments: args },
    entity_id: entityId, acting_as: actingAs, ts
  }));
  const key = await crypto.subtle.importKey("raw", enc.encode(signingKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, msg);
  const sigHex = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, "0")).join("");
  return {
    contract: APPROVAL_CONTRACT, approval_id: approvalId, decision,
    tool: { name: toolName, arguments: args }, entity_id: entityId, acting_as: actingAs, ts, signature: sigHex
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
const SIGNING_KEY = "test-only-approval-signing-key-0123456789abcdef";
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
  const limiter = durableLimiter();
  return { fetcher, calls, limiter, take: rules => limiter.take(rules), backendCalls: () => calls.filter(c => c.url !== TURL && c.url !== AURL) };
}
async function session(w, harness, e) {
  const deps = { harness, headers: new Headers(), fetcher: w.fetcher, take: w.take, env: e, now: () => w.now ?? NOW, log: () => {} };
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

  it("a retry after expiry creates a new proposal (one channel call, no backend call)", async () => {
    const w = world(supervisedDecision);
    const oldTs = NOW_SEC - 601;
    const expired = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", { content: "hello" }, "acme-ent", oldTs);
    const r1 = await mcpCall(w, "soul.memory_write", { content: "hello", _approval: expired });
    expect(r1.body.result.isError).toBe(true);
    expect(w.calls.filter(c => c.url === AURL).length).toBe(0);
    const r2 = await mcpCall(w, "soul.memory_write", { content: "hello" });
    expect(r2.body.result.isError).toBe(true);
    expect(w.calls.filter(c => c.url === AURL).length).toBe(1);
    expect(w.backendCalls().length).toBe(0);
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

  it("the proposal request the relay actually sends validates against the contract schema", async () => {
    const w = world(supervisedDecision);
    await mcpCall(w, "soul.memory_write", { content: "hello" });
    const sent = w.calls.find(c => c.url === AURL).body;
    expect(validate(SCHEMA, { $ref: "#/$defs/proposal_request" }, sent)).toEqual([]);
    // A hand-built request without the nonce does not: the nonce is part of the contract.
    const bare = makeProposalRequest({ employeeId: "agent-007", entityId: "acme-ent" }, "soul.memory_write", { content: "hello" });
    expect(validate(SCHEMA, { $ref: "#/$defs/proposal_request" }, bare).length > 0).toBe(true);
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
// ---------------------------------------------------------------------------------------------
// Rework (2026-12-04): the three gaps the C2 audit named.
// ---------------------------------------------------------------------------------------------

const ID = { employeeId: "agent-007", entityId: "acme-ent" };
const HELLO = { content: "hello" };

/** A world whose approval channel is the stateful fixture (real ids, idempotent on nonce). */
function channelWorld(tiresiasAnswer = supervisedDecision) {
  const channel = approvalChannel({ url: AURL, signingKey: SIGNING_KEY, credential: TEST_RELAY_CREDENTIAL });
  const w = world(tiresiasAnswer);
  const base = w.fetcher;
  w.fetcher = async (url, init) => {
    if (url === AURL) {
      w.calls.push({ url, init, body: JSON.parse(init.body) });
      return channel.handle(init);
    }
    return base(url, init);
  };
  w.channel = channel;
  return w;
}
const pendingId = r => r.body.result._meta?.approval_id;
const text = r => r.body.result.content[0].text;

describe("T1.16 ADP-6: an approval runs the call once (rework gap 1: no replay inside the TTL)", () => {
  it("the same signed approval presented twice runs the call exactly once", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", HELLO, "acme-ent", NOW_SEC);
    const r1 = await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: approval });
    expect(r1.body.result.isError).toBe(false);
    const r2 = await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: approval });
    expect(r2.body.result.isError).toBe(true);
    expect(text(r2)).toContain("approval_already_used");
    expect(text(r2)).toContain("The call was not run");
    expect(w.backendCalls().length).toBe(1);
  });

  it("a replay late in the TTL (599 s after the decision) is still refused", async () => {
    const w = world(supervisedDecision);
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", HELLO, "acme-ent", NOW_SEC);
    const r1 = await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: approval });
    expect(r1.body.result.isError).toBe(false);
    w.now = NOW + 599_000;
    const r2 = await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: approval });
    expect(text(r2)).toContain("approval_already_used");
    expect(w.backendCalls().length).toBe(1);
  });

  it("a verified deny burns its approval id: an approve signed later for the same id never runs", async () => {
    const w = world(supervisedDecision);
    const deny = await signApproval(SIGNING_KEY, APR_ID, "deny", "soul.memory_write", HELLO, "acme-ent", NOW_SEC);
    const r1 = await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: deny });
    expect(text(r1)).toContain("approval_denied");
    const approve = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", HELLO, "acme-ent", NOW_SEC + 5);
    const r2 = await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: approve });
    expect(r2.body.result.isError).toBe(true);
    expect(text(r2)).toContain("approval_already_used");
    expect(w.backendCalls().length).toBe(0);
  });

  it("no run-once counter store: a valid approval is refused, not run", async () => {
    const w = world(supervisedDecision);
    w.take = undefined;
    const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", HELLO, "acme-ent", NOW_SEC);
    const r = await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: approval });
    expect(r.body.result.isError).toBe(true);
    expect(text(r)).toContain("approval_run_once_unavailable");
    expect(w.backendCalls().length).toBe(0);
  });

  it("counter store unreachable (throws) or unreadable: refused, not run", async () => {
    for (const take of [async () => { throw new TypeError("fetch failed"); }, async () => ({ ok: false, refused: "counter_unreadable" }), async () => null]) {
      const w = world(supervisedDecision);
      w.take = take;
      const approval = await signApproval(SIGNING_KEY, APR_ID, "approve", "soul.memory_write", HELLO, "acme-ent", NOW_SEC);
      const r = await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: approval });
      expect(text(r)).toContain("approval_run_once_unavailable");
      expect(w.backendCalls().length).toBe(0);
    }
  });

  it("redeemApproval: first redemption ok, every later one approval_already_used", async () => {
    const limiter = durableLimiter();
    const deps = { take: rules => limiter.take(rules) };
    const a = { approval_id: APR_ID, ts: Math.floor(Date.now() / 1000) };
    expect(await redeemApproval(deps, a)).toEqual({ ok: true });
    expect(await redeemApproval(deps, a)).toEqual({ ok: false, reason: "approval_already_used" });
    expect(await redeemApproval(deps, a)).toEqual({ ok: false, reason: "approval_already_used" });
    expect(await redeemApproval(deps, { approval_id: "apr_fedcba9876543210", ts: a.ts })).toEqual({ ok: true });
  });

  it("the run-once window covers the whole span an approval can verify in, and is never pruned while it can", () => {
    const PRUNE_SEC = 2 * 86_400;
    const day = 86_400 * 19_675;
    const tss = [];
    for (let t = day - 2_000; t <= day + 2_000; t++) tss.push(t);
    for (let i = 0; i < 2_000; i++) tss.push(1_700_000_000 + Math.floor(Math.random() * 400_000_000));
    for (const ts of tss) {
      const rule = approvalOnceRule(APR_ID, ts);
      if (!rule) throw new Error("no once rule for ts " + ts);
      const lo = ts - APPROVAL_SKEW_SEC, hi = ts + APPROVAL_TTL_SEC;
      if (Math.floor(lo / rule.windowSec) !== Math.floor(hi / rule.windowSec)) throw new Error("window splits the validity span at ts " + ts);
      if (rule.windowSec + APPROVAL_TTL_SEC + APPROVAL_SKEW_SEC >= PRUNE_SEC) throw new Error("window could be pruned while valid at ts " + ts);
      expect(rule.limit).toBe(1);
    }
  });

  it("wiring: the Worker entry gives /mcp the limiter take, so run once holds across isolates", () => {
    const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
    const mcp = src.slice(src.indexOf("await handleMcp("), src.indexOf("await handleMcp(") + 600);
    expect(mcp).toContain("take: deps.take");
  });
});

describe("T1.16 end to end against the approval channel fixture (rework gap 2: new id on retry, proven)", () => {
  it("supervised -> exactly one proposal with the real arguments; approve -> runs once", async () => {
    const w = channelWorld();
    const args = { content: "hello", topics: ["a", "b"] };
    const r1 = await mcpCall(w, "soul.memory_write", args);
    expect(text(r1)).toContain("Approval required");
    expect(w.channel.proposals.length).toBe(1);
    expect(w.channel.proposals[0].tool).toEqual({ name: "soul.memory_write", arguments: args });
    expect(w.channel.proposals[0].entity_id).toBe("acme-ent");
    expect(w.backendCalls().length).toBe(0);
    const id1 = pendingId(r1);
    expect(id1).toBe(w.channel.proposals[0].approval_id);
    const approval = w.channel.decide(id1, "approve", NOW_SEC);
    const r2 = await mcpCall(w, "soul.memory_write", { ...args, _approval: approval });
    expect(r2.body.result.isError).toBe(false);
    const r3 = await mcpCall(w, "soul.memory_write", { ...args, _approval: approval });
    expect(text(r3)).toContain("approval_already_used");
    expect(w.backendCalls().length).toBe(1);
    expect(w.channel.proposals.length).toBe(1);
  });

  it("deny -> never runs; the retry gets a NEW approval id, which then runs once", async () => {
    const w = channelWorld();
    const r1 = await mcpCall(w, "soul.memory_write", HELLO);
    const id1 = pendingId(r1);
    const deny = w.channel.decide(id1, "deny", NOW_SEC);
    const r2 = await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: deny });
    expect(text(r2)).toContain("approval_denied");
    expect(w.backendCalls().length).toBe(0);
    const r3 = await mcpCall(w, "soul.memory_write", HELLO);
    const id2 = pendingId(r3);
    expect(/^apr_[0-9a-f]{16}$/.test(id2)).toBe(true);
    expect(id2 === id1).toBe(false);
    expect(w.channel.proposals.length).toBe(2);
    const approve = w.channel.decide(id2, "approve", NOW_SEC);
    const r4 = await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: approve });
    expect(r4.body.result.isError).toBe(false);
    expect(w.backendCalls().length).toBe(1);
  });

  it("expiry -> never runs, nothing runs on the timeout; the retry gets a NEW approval id", async () => {
    const w = channelWorld();
    const id1 = pendingId(await mcpCall(w, "soul.memory_write", HELLO));
    const approval = w.channel.decide(id1, "approve", NOW_SEC);
    w.now = NOW + (APPROVAL_TTL_SEC + 1) * 1000;
    const r2 = await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: approval });
    expect(text(r2)).toContain("approval_expired");
    expect(w.backendCalls().length).toBe(0);
    const id2 = pendingId(await mcpCall(w, "soul.memory_write", HELLO));
    expect(id2 === id1).toBe(false);
    expect(w.backendCalls().length).toBe(0);
  });

  it("every proposal carries a fresh 32-hex nonce, so the channel can never fold a retry into the old id", async () => {
    const w = channelWorld();
    await mcpCall(w, "soul.memory_write", HELLO);
    await mcpCall(w, "soul.memory_write", HELLO);
    const nonces = w.channel.requests.map(b => b.proposal_nonce);
    expect(nonces.length).toBe(2);
    for (const n of nonces) expect(/^[0-9a-f]{32}$/.test(n)).toBe(true);
    expect(nonces[0] === nonces[1]).toBe(false);
  });

  it("approval channel unreachable -> refused, not run, no proposal, no pending id", async () => {
    const w = channelWorld();
    w.channel.setMode("unreachable");
    const r = await mcpCall(w, "soul.memory_write", HELLO);
    expect(text(r)).toContain("approval_channel_unreachable");
    expect(pendingId(r)).toBeUndefined();
    expect(w.channel.proposals.length).toBe(0);
    expect(w.backendCalls().length).toBe(0);
  });

  it("the signed token never leaves the relay: Tiresias and the backend see only the real arguments", async () => {
    const w = channelWorld();
    const id1 = pendingId(await mcpCall(w, "soul.memory_write", HELLO));
    const approval = w.channel.decide(id1, "approve", NOW_SEC);
    await mcpCall(w, "soul.memory_write", { ...HELLO, _approval: approval });
    for (const c of w.calls.filter(c => c.url === TURL)) expect(c.body.tool.arguments._approval).toBeUndefined();
    const backendArgs = w.backendCalls()[0].body.params.arguments;
    expect(backendArgs._approval).toBeUndefined();
    expect(backendArgs.content).toBe("hello");
    expect(w.channel.requests.every(b => b.tool.arguments._approval === undefined)).toBe(true);
  });
});

describe("T1.16 golden contract cases executed on both sides (rework gap 3)", () => {
  const signedCases = GOLDEN.cases.filter(c => c.signed_approval);
  const proposalCases = GOLDEN.cases.filter(c => c.request);
  const KEY = GOLDEN.setup.signing_key;

  it("no golden signature is a placeholder, and every case is one of the two kinds", () => {
    expect(signedCases.length + proposalCases.length).toBe(GOLDEN.cases.length);
    expect(signedCases.length >= 8).toBe(true);
    for (const c of signedCases) expect(/^[0-9a-f]{64}$/.test(c.signed_approval.signature)).toBe(true);
  });

  it("channel side: the fixture signer reproduces every golden signature byte for byte", () => {
    for (const c of signedCases) {
      const s = channelSign(KEY, c.signed_approval);
      if (c.tampered_signature) expect(s.signature === c.signed_approval.signature).toBe(false);
      else expect(s).toEqual(c.signed_approval);
    }
  });

  it("channel side: every golden signed approval and response matches the schema", () => {
    for (const c of signedCases) expect(validate(SCHEMA, { $ref: "#/$defs/signed_approval" }, c.signed_approval)).toEqual([]);
    for (const c of proposalCases) {
      if (c.caller_must === "create_proposal") expect(validate(SCHEMA, { $ref: "#/$defs/proposal_response" }, c.expect.body)).toEqual([]);
      if (c.expect.status && c.expect.status !== 200) expect(validate(SCHEMA, { $ref: "#/$defs/error" }, c.expect.body)).toEqual([]);
    }
  });

  it("relay side: verify and redeem reach caller_must and expect_reason for every signed case", async () => {
    const harness = cfg();
    const env = envObj({ APPROVAL_SIGNING_KEY: KEY });
    for (const c of signedCases) {
      const limiter = durableLimiter();
      const deps = { take: rules => limiter.take(rules) };
      const identity = { employeeId: c.call.acting_as, entityId: c.call.entity_id };
      const v = await verifyApproval(env, harness, identity, c.call.tool.name, c.call.tool.arguments, c.signed_approval, c.verify_at * 1000);
      if (c.caller_must === "refuse") {
        expect([c.name, v.ok, v.reason]).toEqual([c.name, false, c.expect_reason]);
        continue;
      }
      expect([c.name, v.ok]).toEqual([c.name, true]);
      expect([c.name, (await redeemApproval(deps, c.signed_approval)).ok]).toEqual([c.name, true]);
      if (c.caller_must === "proceed_once")
        expect([c.name, (await redeemApproval(deps, c.signed_approval)).reason]).toEqual([c.name, c.expect_reason]);
      else expect(c.caller_must).toBe("proceed");
    }
  });

  it("relay side: createProposal sends the golden request and acts on each golden answer as caller_must says", async () => {
    const harness = cfg();
    for (const c of proposalCases) {
      const seen = [];
      const fetcher = async (url, init) => {
        seen.push({ url, init, body: JSON.parse(init.body) });
        if (c.expect.transport_error) throw new TypeError("fetch failed");
        return Response.json(c.expect.body, { status: c.expect.status });
      };
      const deps = { fetcher, env: { TIRESIAS_RELAY_CREDENTIAL: TEST_RELAY_CREDENTIAL } };
      const want = c.request.body;
      const identity = { employeeId: want.acting_as, entityId: want.entity_id };
      const out = await createProposal(deps, harness, identity, want.tool.name, want.tool.arguments);
      expect(seen.length).toBe(1);
      expect(seen[0].url).toBe(AURL);
      expect(seen[0].init.headers.authorization).toBe("Bearer " + TEST_RELAY_CREDENTIAL);
      const sent = seen[0].body;
      expect(/^[0-9a-f]{32}$/.test(sent.proposal_nonce)).toBe(true);
      expect({ ...sent, proposal_nonce: "{nonce}" }).toEqual(want);
      expect(validate(SCHEMA, { $ref: "#/$defs/proposal_request" }, sent)).toEqual([]);
      if (c.caller_must === "create_proposal") expect([c.name, out.ok, out.approval_id]).toEqual([c.name, true, c.expect.body.approval_id]);
      else expect([c.name, out.ok, out.reason]).toEqual([c.name, false, c.expect_reason]);
    }
  });
});

describe("T1.16 security review: only a tzr_ relay credential ever leaves the relay for the approval channel", () => {
  // Values that are NOT relay credentials, built at run time (none is a real secret): an
  // admin-key-like value, a near-miss tzr_ value, a tzr_ value with uppercase hex, and padding.
  const hex16 = Array.from({ length: 16 }, (_, i) => i.toString(16)).join("");
  const notRelay = [
    ["adm", "in"].join("") + "-" + ["k", "ey"].join("") + "-" + hex16,
    "tzr_" + "0".repeat(15) + "_" + "0".repeat(64),
    "tzr_" + "A".repeat(16) + "_" + "0".repeat(64),
    " " + TEST_RELAY_CREDENTIAL,
    TEST_RELAY_CREDENTIAL + "\n"
  ];

  it("createProposal refuses a non-relay credential before any network call", async () => {
    for (const bad of notRelay) {
      const seen = [];
      const fetcher = async (url, init) => { seen.push({ url, init }); return Response.json({}, { status: 200 }); };
      const out = await createProposal({ fetcher, env: { TIRESIAS_RELAY_CREDENTIAL: bad } }, cfg(), { employeeId: "agent-007", entityId: "acme-ent" }, "soul.memory_write", HELLO);
      expect(out).toEqual({ ok: false, reason: "approval_relay_credential_malformed" });
      expect(seen.length).toBe(0);
    }
  });

  it("a supervised call whose approval secret holds a non-relay value is refused, not run, and the value is never sent", async () => {
    const harness = cfg({ approval: { url: AURL, secret: "APPROVAL_RELAY_CREDENTIAL", signing_key: "APPROVAL_SIGNING_KEY", agent: "acme", timeout_ms: 1000 } });
    const bad = notRelay[0];
    const w = world(supervisedDecision);
    const r = await mcpCall(w, "soul.memory_write", HELLO, harness, envObj({ APPROVAL_RELAY_CREDENTIAL: bad }));
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("approval_relay_credential_malformed");
    expect(r.body.result._meta.approval_id).toBeUndefined();
    expect(w.calls.find(c => c.url === AURL)).toBeUndefined();
    expect(w.calls.some(c => String(c.init?.headers?.authorization ?? "").includes(bad))).toBe(false);
    expect(w.backendCalls().length).toBe(0);
  });

  it("a well-formed relay credential is still sent as the bearer", async () => {
    const seen = [];
    const fetcher = async (url, init) => { seen.push(init); return Response.json({ contract: CONTRACT, approval_id: APR_ID, status: "pending" }, { status: 200 }); };
    const out = await createProposal({ fetcher, env: { TIRESIAS_RELAY_CREDENTIAL: TEST_RELAY_CREDENTIAL } }, cfg(), { employeeId: "agent-007", entityId: "acme-ent" }, "soul.memory_write", HELLO);
    expect(out.ok).toBe(true);
    expect(seen.length).toBe(1);
    expect(seen[0].headers.authorization).toBe("Bearer " + TEST_RELAY_CREDENTIAL);
  });
});
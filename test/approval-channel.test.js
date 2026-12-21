// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16: the contract between the relay and the approval channel (tiresias.enterprise.approval/v1):
// the vendored files match their pin, and the approval channel fixture reproduces every golden
// signature byte for byte. The relay's own side arrives with the code that speaks it.

import { describe, it, expect } from "./expect.js";
import { readFileSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { validate } from "./support/jschema.js";

const CONTRACT = "tiresias.enterprise.approval/v1";
const APR_ID = ["apr_", "0123456789abcdef"].join("");
// A copy with one planted pin fault when approval-channel-mutants.test.js runs this file.
const DIR = process.env.APPROVAL_CONTRACT_UNDER_TEST
  ? new URL(process.env.APPROVAL_CONTRACT_UNDER_TEST)
  : new URL("../contracts/tiresias-enterprise-approval/", import.meta.url);
const SCHEMA = JSON.parse(readFileSync(new URL("v1/schema.json", DIR)));
const GOLDEN = JSON.parse(readFileSync(new URL("v1/golden.json", DIR)));
const PIN = JSON.parse(readFileSync(new URL("PIN.json", DIR)));
const read = rel => readFileSync(new URL(rel, DIR));
// test/approval-channel-mutants.test.js points this at a copy of the fixture with one planted fault
// and needs this file to go red; unset, it is the fixture itself.
const FIXTURE = process.env.APPROVAL_FIXTURE_UNDER_TEST || "./support/approval-channel-fixture.js";
const { channelSign, approvalChannel } = await import(FIXTURE);

/** Contract canonical JSON (sorted keys, no whitespace), not shared with the fixture. */
function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
}

describe("T1.16: contract - approval channel side (reference implementation)", () => {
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

  it("every signed case pins its signing input: signed_message is canon({kind, v: 1, ...}) and the signature is HMAC over exactly those bytes", () => {
    for (const c of signedCases) {
      const { approval_id, decision, tool, entity_id, acting_as, ts } = c.signed_approval;
      expect(typeof c.signed_message, c.name).toBe("string");
      expect(c.signed_message, c.name).toBe(canonical({ kind: "nhe-relay/approval", v: 1, approval_id, decision, tool, entity_id, acting_as, ts }));
      const mac = createHmac("sha256", KEY).update(c.signed_message, "utf8").digest("hex");
      expect(mac === c.signed_approval.signature, c.name).toBe(!c.tampered_signature);
    }
  });

  it("channel side: every golden signed approval and response matches the schema", () => {
    for (const c of signedCases) expect(validate(SCHEMA, { $ref: "#/$defs/signed_approval" }, c.signed_approval)).toEqual([]);
    for (const c of proposalCases) {
      if (c.caller_must === "create_proposal") expect(validate(SCHEMA, { $ref: "#/$defs/proposal_response" }, c.expect.body)).toEqual([]);
      if (c.expect.status && c.expect.status !== 200) expect(validate(SCHEMA, { $ref: "#/$defs/error" }, c.expect.body)).toEqual([]);
    }
  });
});

describe("T1.16 signed approval ts is a safe integer (acceptance 5)", () => {
  const base = GOLDEN.cases.find(c => c.name === "signed_approval_approve").signed_approval;
  const withTs = ts => validate(SCHEMA, { $ref: "#/$defs/signed_approval" }, { ...base, ts });

  it("a fractional ts is rejected", () => {
    expect(withTs(base.ts + 0.5).length > 0).toBe(true);
    expect(withTs(1.25).length > 0).toBe(true);
  });

  it("a ts above 2^53-1 is rejected, and below -(2^53-1)", () => {
    expect(withTs(2 ** 53).length > 0).toBe(true);
    expect(withTs(2 ** 60).length > 0).toBe(true);
    expect(withTs(-(2 ** 53)).length > 0).toBe(true);
  });

  it("the safe-integer bounds themselves are accepted", () => {
    expect(withTs(Number.MAX_SAFE_INTEGER)).toEqual([]);
    expect(withTs(Number.MIN_SAFE_INTEGER)).toEqual([]);
    expect(withTs(0)).toEqual([]);
  });
});

describe("T1.16 the approval channel fixture serves the contract (handle and decide)", () => {
  const KEY = GOLDEN.setup.signing_key;
  const CRED = "test-only-relay-credential";
  const nonce = n => n.toString(16).padStart(32, "0");
  const body = (n, over = {}) => ({ contract: CONTRACT, agent: "acme", acting_as: "agent-007",
    tool: { name: "soul.memory_write", arguments: { content: "hello" } }, entity_id: "agent-emp-001",
    proposal_nonce: nonce(n), ...over });
  const channel = mode => approvalChannel({ url: "https://approval.test/cp/enterprise/approval", signingKey: KEY, credential: CRED, mode });
  const post = (ch, b, cred = CRED) =>
    ch.handle({ method: "POST", headers: cred === null ? {} : { authorization: `Bearer ${cred}` }, body: JSON.stringify(b) });
  const isError = async (res, status, error) => {
    expect(res.status).toBe(status);
    const j = await res.json();
    expect(j.error).toBe(error);
    expect(validate(SCHEMA, { $ref: "#/$defs/error" }, j)).toEqual([]);
  };

  it("a valid proposal with the right credential gets a pending approval id that matches the schema", async () => {
    const ch = channel();
    const res = await post(ch, body(1));
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(validate(SCHEMA, { $ref: "#/$defs/proposal_response" }, j)).toEqual([]);
    expect(ch.proposals.length).toBe(1);
    expect(ch.proposals[0].approval_id).toBe(j.approval_id);
  });

  it("a wrong or missing bearer credential is refused with 403 and records no proposal", async () => {
    const ch = channel();
    await isError(await post(ch, body(1), "not-the-credential"), 403, "invalid_credential");
    await isError(await post(ch, body(2), null), 403, "invalid_credential");
    expect(ch.proposals.length).toBe(0);
  });

  it("a proposal that breaks the schema is refused with 400 and records no proposal", async () => {
    const ch = channel();
    await isError(await post(ch, body(1, { extra: 1 })), 400, "invalid_tool");
    await isError(await post(ch, { ...body(2), proposal_nonce: "short" }), 400, "invalid_tool");
    const noTool = body(3); delete noTool.tool;
    await isError(await post(ch, noTool), 400, "invalid_tool");
    expect(ch.proposals.length).toBe(0);
  });

  it("the same nonce returns the same approval id, a new nonce always gets a new one", async () => {
    const ch = channel();
    const a = (await (await post(ch, body(1))).json()).approval_id;
    const again = (await (await post(ch, body(1))).json()).approval_id;
    const b = (await (await post(ch, body(2))).json()).approval_id;
    expect(again).toBe(a);
    expect(b === a).toBe(false);
    expect(ch.proposals.length).toBe(2);
    expect(ch.requests.length).toBe(3);
  });

  it("decide signs over the tool, entity and employee of the proposal it received", async () => {
    const ch = channel();
    const sent = body(1, { acting_as: "agent-042", tool: { name: "repo.push", arguments: { branch: "b", force: false } } });
    const id = (await (await post(ch, sent)).json()).approval_id;
    const ts = GOLDEN.setup.ts;
    for (const decision of ["approve", "deny"]) {
      const s = ch.decide(id, decision, ts);
      expect(validate(SCHEMA, { $ref: "#/$defs/signed_approval" }, s)).toEqual([]);
      expect(s).toEqual(channelSign(KEY, { approval_id: id, decision, tool: sent.tool, entity_id: sent.entity_id, acting_as: sent.acting_as, ts }));
      expect(s.tool).toEqual(sent.tool);
      expect(s.acting_as).toBe("agent-042");
      expect(s.entity_id).toBe("agent-emp-001");
    }
    let threw = false;
    try { ch.decide("apr_ffffffffffffffff", "approve", ts); } catch { threw = true; }
    expect(threw).toBe(true);
  });

  it("an unreachable channel fails the transport, a disabled one answers 503 approval_disabled", async () => {
    let threw = false;
    try { await post(channel("unreachable"), body(1)); } catch { threw = true; }
    expect(threw).toBe(true);
    const ch = channel("non200");
    await isError(await post(ch, body(1)), 503, "approval_disabled");
    expect(ch.proposals.length).toBe(0);
  });

  it("an error body with a field outside the contract fails the error schema", () => {
    const e = { contract: CONTRACT, error: "invalid_credential" };
    expect(validate(SCHEMA, { $ref: "#/$defs/error" }, e)).toEqual([]);
    expect(validate(SCHEMA, { $ref: "#/$defs/error" }, { ...e, detail: "why" })).toEqual([]);
    expect(validate(SCHEMA, { $ref: "#/$defs/error" }, { ...e, approval_id: APR_ID }).length > 0).toBe(true);
  });
});

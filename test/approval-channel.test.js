// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16: tiresias.enterprise.approval/v1 matches its pin; the channel fixture reproduces every golden case.

import { describe, it, expect } from "./expect.js";
import { readFileSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { validate } from "./support/jschema.js";

const CONTRACT = "tiresias.enterprise.approval/v1";
const APR_ID = ["apr_", "0123456789abcdef"].join("");
// approval-channel-mutants.test.js points these two at copies with one planted fault.
const DIR = process.env.APPROVAL_CONTRACT_UNDER_TEST
  ? new URL(process.env.APPROVAL_CONTRACT_UNDER_TEST)
  : new URL("../contracts/tiresias-enterprise-approval/", import.meta.url);
const SCHEMA = JSON.parse(readFileSync(new URL("v1/schema.json", DIR)));
const GOLDEN = JSON.parse(readFileSync(new URL("v1/golden.json", DIR)));
const PIN = JSON.parse(readFileSync(new URL("PIN.json", DIR)));
/** Schema errors of `v` against one contract definition. */
const check = (def, v) => validate(SCHEMA, { $ref: "#/$defs/" + def }, v);
const read = rel => readFileSync(new URL(rel, DIR));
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
    expect(check("proposal_response", resp)).toEqual([]);
  });

  it("each vendored contract file hashes to the PIN", () => {
    expect(Object.keys(PIN.files).sort()).toEqual(["v1/golden.json", "v1/schema.json"]);
    for (const [rel, meta] of Object.entries(PIN.files))
      expect(createHash("sha256").update(read(rel)).digest("hex")).toBe(meta.sha256);
  });

  it("the contract id in the fixture matches the module", () => {
    expect(GOLDEN.contract).toBe(CONTRACT);
    expect(SCHEMA.$defs.contract.const).toBe(CONTRACT);
  });

  it("the golden cases cover the key scenarios", () => {
    const names = GOLDEN.cases.map(c => c.name);
    for (const n of ["supervised_creates_proposal", "approval_channel_unreachable", "signed_approval_approve", "signed_approval_deny",
      "signed_approval_wrong_tool", "signed_approval_wrong_args", "signed_approval_bad_signature", "signed_approval_expired"])
      expect(names).toContain(n);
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
    for (const c of signedCases) expect(check("signed_approval", c.signed_approval)).toEqual([]);
    for (const c of proposalCases) {
      if (c.caller_must === "create_proposal") expect(check("proposal_response", c.expect.body)).toEqual([]);
      if (c.expect.status && c.expect.status !== 200) expect(check("error", c.expect.body)).toEqual([]);
    }
  });
});

describe("T1.16 signed approval ts is a safe integer (acceptance 5)", () => {
  const base = GOLDEN.cases.find(c => c.name === "signed_approval_approve").signed_approval;
  const withTs = ts => check("signed_approval", { ...base, ts });

  it("a fractional ts is rejected", () => {
    for (const ts of [base.ts + 0.5, 1.25]) expect(withTs(ts).length > 0, String(ts)).toBe(true);
  });

  it("a ts above 2^53-1 is rejected, and below -(2^53-1)", () => {
    for (const ts of [2 ** 53, 2 ** 60, -(2 ** 53)]) expect(withTs(ts).length > 0, String(ts)).toBe(true);
  });

  it("the safe-integer bounds themselves are accepted", () => {
    for (const ts of [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0]) expect(withTs(ts)).toEqual([]);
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
  const throws = async fn => { try { await fn(); return false; } catch { return true; } };
  const isError = async (res, status, error) => {
    expect(res.status).toBe(status);
    const j = await res.json();
    expect(j.error).toBe(error);
    expect(check("error", j)).toEqual([]);
  };
  const invalid = async (ch, b) => isError(await post(ch, b), 400, "invalid_tool");

  it("a valid proposal with the right credential gets a pending approval id that matches the schema", async () => {
    const ch = channel();
    const res = await post(ch, body(1));
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(check("proposal_response", j)).toEqual([]);
    expect(ch.proposals.length).toBe(1);
    expect(ch.proposals[0].approval_id).toBe(j.approval_id);
  });

  it("a wrong or missing bearer credential is refused with 403 and records no proposal", async () => {
    const ch = channel();
    for (const c of ["not-the-credential", "", "undefined", CRED + "x", CRED.slice(1), null])
      await isError(await post(ch, body(1), c), 403, "invalid_credential");
    expect(ch.proposals.length).toBe(0);
  });

  it("a channel with no credential configured refuses every bearer, Bearer undefined included", async () => {
    for (const credential of [undefined, null, ""]) {
      const ch = approvalChannel({ signingKey: KEY, credential });
      for (const c of [`${credential}`, CRED, null]) await isError(await post(ch, body(1), c), 403, "invalid_credential");
      expect(ch.proposals.length).toBe(0);
    }
  });

  it("the signer refuses a key under 32 characters or under 10 distinct characters", async () => {
    const { signed_approval } = GOLDEN.cases.find(c => c.signed_approval);
    const refuses = key => throws(() => channelSign(key, signed_approval));
    const ten = "0123456789".repeat(4);
    for (const key of [undefined, "", "k", ten.slice(0, 31), "123456789".repeat(4)]) expect(await refuses(key), String(key)).toBe(true);
    expect(await refuses(ten.slice(0, 32))).toBe(false);
  });

  it("a proposal that breaks the schema is refused with 400 and records no proposal", async () => {
    const ch = channel();
    await invalid(ch, body(1, { extra: 1 }));
    await invalid(ch, { ...body(2), proposal_nonce: "short" });
    await invalid(ch, body(3, { tool: undefined }));
    const noActor = body(4); delete noActor.acting_as;
    expect(check("proposal_request", noActor).length > 0).toBe(true);
    await invalid(ch, noActor);
    await invalid(ch, JSON.parse(`{${JSON.stringify(body(5)).slice(1, -1)},"constructor":1}`));
    await invalid(ch, JSON.parse(`{${JSON.stringify(body(6)).slice(1, -1)},"toString":1}`));
    expect(ch.proposals.length).toBe(0);
  });

  const raw = (ch, authorization, text) => ch.handle({ method: "POST", headers: authorization === null ? {} : { authorization }, body: text });

  it("the credential is checked before the body is parsed: 403 even when the body is not JSON", async () => {
    const ch = channel(), open = approvalChannel({ signingKey: KEY, credential: undefined });
    for (const auth of ["Bearer bad", "Bearer undefined", "", null]) {
      await isError(await raw(ch, auth, "{"), 403, "invalid_credential");
      await isError(await raw(open, auth, "{"), 403, "invalid_credential");
    }
    expect(ch.requests.length + open.requests.length).toBe(0);
  });

  it("a body that is not JSON is refused with 400 and a contract error, never thrown", async () => {
    const ch = channel();
    for (const text of ["{", "", "undefined", undefined]) await isError(await raw(ch, `Bearer ${CRED}`, text), 400, "invalid_tool");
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
      expect(check("signed_approval", s)).toEqual([]);
      expect(s).toEqual(channelSign(KEY, { approval_id: id, decision, tool: sent.tool, entity_id: sent.entity_id, acting_as: sent.acting_as, ts }));
    }
    expect(await throws(() => ch.decide("apr_ffffffffffffffff", "approve", ts))).toBe(true);
  });

  it("an invalid decision is never signed, by decide or by the signer", async () => {
    const ch = channel(), { signed_approval } = GOLDEN.cases.find(c => c.signed_approval);
    const id = (await (await post(ch, body(1))).json()).approval_id;
    for (const decision of ["maybe", "Approve", "", undefined, null, true, ["approve"]]) {
      expect(await throws(() => ch.decide(id, decision, GOLDEN.setup.ts)), String(decision)).toBe(true);
      expect(await throws(() => channelSign(KEY, { ...signed_approval, decision })), String(decision)).toBe(true);
    }
  });

  it("a fractional, unsafe or non-number ts is never signed, by decide or by the signer", async () => {
    const ch = channel(), { signed_approval } = GOLDEN.cases.find(c => c.signed_approval);
    const id = (await (await post(ch, body(1))).json()).approval_id;
    for (const ts of [GOLDEN.setup.ts + 0.5, 2 ** 53, -(2 ** 53), NaN, Infinity, String(GOLDEN.setup.ts), undefined, null]) {
      expect(await throws(() => ch.decide(id, "approve", ts)), String(ts)).toBe(true);
      expect(await throws(() => channelSign(KEY, { ...signed_approval, ts })), String(ts)).toBe(true);
    }
  });

  it("an unreachable channel fails the transport, a disabled one answers 503 approval_disabled", async () => {
    expect(await throws(() => post(channel("unreachable"), body(1)))).toBe(true);
    const ch = channel("non200");
    await isError(await post(ch, body(1)), 503, "approval_disabled");
    expect(ch.proposals.length).toBe(0);
  });

  it("an error body with a field outside the contract fails the error schema", () => {
    const e = { contract: CONTRACT, error: "invalid_credential" };
    expect(check("error", e)).toEqual([]);
    expect(check("error", { ...e, detail: "why" })).toEqual([]);
    expect(check("error", { ...e, approval_id: APR_ID }).length > 0).toBe(true);
  });
});

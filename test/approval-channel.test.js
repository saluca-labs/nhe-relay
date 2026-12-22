// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16: tiresias.enterprise.approval/v1 matches its pin (T1.16a1a). T1.16a1b adds the channel fixture
// and its tests here: the golden signatures reproduced, handle and decide.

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

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16: the contract between the relay and the approval channel (tiresias.enterprise.approval/v1):
// the vendored files match their pin, and the approval channel fixture reproduces every golden
// signature byte for byte. The relay's own side arrives with the code that speaks it.

import { describe, it, expect } from "./expect.js";
import { channelSign } from "./support/approval-channel-fixture.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { validate } from "./support/jschema.js";

const CONTRACT = "tiresias.enterprise.approval/v1";
const APR_ID = ["apr_", "0123456789abcdef"].join("");
const DIR = new URL("../contracts/tiresias-enterprise-approval/", import.meta.url);
const SCHEMA = JSON.parse(readFileSync(new URL("v1/schema.json", DIR)));
const GOLDEN = JSON.parse(readFileSync(new URL("v1/golden.json", DIR)));
const PIN = JSON.parse(readFileSync(new URL("PIN.json", DIR)));
const read = rel => readFileSync(new URL(rel, DIR));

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

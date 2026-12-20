// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// The approval channel's side of tiresias.enterprise.approval/v1, as a test fixture
// (T1.16). It plays tiresias-zt POST /cp/enterprise/approval (built by T1.32): it checks every
// proposal against the contract schema, is idempotent on proposal_nonce (the same nonce
// returns the same approval id, a new nonce always gets a NEW approval id) and, when the
// test plays the human, signs the decision over the tool and arguments of the proposal it
// actually received. It shares no code with the relay's verifier: the signer below is
// written from the contract text, so a relay that drifts from the contract fails here.

import { readFileSync } from "node:fs";
import { createHmac, randomBytes } from "node:crypto";
import { validate } from "./jschema.js";

const DIR = new URL("../../contracts/tiresias-enterprise-approval/", import.meta.url);
export const APPROVAL_SCHEMA = JSON.parse(readFileSync(new URL("v1/schema.json", DIR)));
export const APPROVAL_GOLDEN = JSON.parse(readFileSync(new URL("v1/golden.json", DIR)));
const CONTRACT = APPROVAL_SCHEMA.$defs.contract.const;

/** Canonical JSON as the contract defines it: sorted object keys, no whitespace. */
function canon(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
}

/**
 * Sign a decision as the approval channel does: HMAC-SHA-256 with the shared signing key over
 * canonical({kind: "nhe-relay/approval", v: 1, approval_id, decision, tool, entity_id, acting_as, ts}).
 * acting_as is the employee the proposal was made for, so only that employee can redeem it.
 */
export function channelSign(signingKey, { approval_id, decision, tool, entity_id, acting_as, ts }) {
  const msg = canon({ kind: "nhe-relay/approval", v: 1, approval_id, decision, tool, entity_id, acting_as, ts });
  const signature = createHmac("sha256", signingKey).update(msg, "utf8").digest("hex");
  return { contract: CONTRACT, approval_id, decision, tool, entity_id, acting_as, ts, signature };
}

/**
 * A live approval channel for one test.
 * @param {{url: string, signingKey: string, credential: string, mode?: "up"|"unreachable"|"non200"}} opts
 */
export function approvalChannel(opts) {
  const proposals = [];          // every distinct proposal received, in order
  const byNonce = new Map();     // proposal_nonce -> approval_id
  const byId = new Map();        // approval_id -> proposal
  const requests = [];           // every POST, including idempotent repeats
  let mode = opts.mode ?? "up";

  async function handle(init) {
    if (mode === "unreachable") throw new TypeError("fetch failed");
    const body = JSON.parse(init.body);
    requests.push(body);
    if (mode === "non200")
      return Response.json({ contract: CONTRACT, error: "approval_disabled" }, { status: 503 });
    if (init.headers?.authorization !== `Bearer ${opts.credential}`)
      return Response.json({ contract: CONTRACT, error: "invalid_credential" }, { status: 403 });
    const errs = validate(APPROVAL_SCHEMA, { $ref: "#/$defs/proposal_request" }, body);
    if (errs.length) return Response.json({ contract: CONTRACT, error: "invalid_tool", detail: errs.join("; ") }, { status: 400 });
    let approvalId = byNonce.get(body.proposal_nonce);
    if (!approvalId) {
      do approvalId = "apr_" + randomBytes(8).toString("hex"); while (byId.has(approvalId));
      byNonce.set(body.proposal_nonce, approvalId);
      const p = { approval_id: approvalId, ...body };
      byId.set(approvalId, p);
      proposals.push(p);
    }
    return Response.json({ contract: CONTRACT, approval_id: approvalId, status: "pending", reason: "supervised" });
  }

  return {
    url: opts.url,
    proposals,
    requests,
    setMode(m) { mode = m; },
    /** fetch-compatible handler for this channel's url. */
    handle,
    /** The human decides: the channel signs over the proposal it received, at ts (seconds). */
    decide(approvalId, decision, ts) {
      const p = byId.get(approvalId);
      if (!p) throw new Error("no such proposal: " + approvalId);
      return channelSign(opts.signingKey, { approval_id: approvalId, decision, tool: p.tool, entity_id: p.entity_id, acting_as: p.acting_as, ts });
    }
  };
}

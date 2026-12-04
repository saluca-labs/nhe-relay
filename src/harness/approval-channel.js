// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Supervised relay call to an approver (T1.16, workstream W9). When Tiresias grades a tool call
// supervised (decision "supervised"), the relay does NOT run the call. Instead it creates a
// proposal at the approval channel (tiresias-app-proxy, POST /cp/enterprise/approval) with the
// REAL tool name and arguments, and returns a pending approval id. The call runs only after a
// signed approval comes back from the approval channel, never on a timeout.
//
// The approval is BOUND to the call it approves: the signed approval carries the tool name and
// canonical arguments, and the relay verifies that they match the caller-supplied tool and args
// before it proceeds. A deny or an expired approval is refused; a retry (a new tools/call with no
// _approval) creates a fresh proposal with a new approval id. The approval channel unreachable is
// a refusal, never a pass (cannot tell is never a pass).
//
// The relay stores nothing. The caller holds the pending id and, after the human decides, the
// signed approval token. The relay verifies the signature with a shared HMAC key (configured as
// an env var, read at call time, never logged).

import { canonical, fromHex } from "../chain.js";

const enc = new TextEncoder();

export const APPROVAL_CONTRACT = "tiresias.enterprise.approval/v1";
const APPROVAL_KIND = "nhe-relay/approval";
const APPROVAL_V = 1;
const APPROVAL_ID_RE = /^apr_[0-9a-f]{16}$/;

/** Maximum age of a signed approval, in seconds. An older approval is expired and refused. */
const APPROVAL_TTL_SEC = 600;

/**
 * Build the request body for creating a proposal at the approval channel.
 * The REAL tool name and arguments are sent, so the approval is bound to the exact call.
 * @param {{agent: string, site?: string|null}} cfg
 * @param {{employeeId: string, entityId: string}} identity
 * @param {string} toolName
 * @param {object} args
 * @returns {object}
 */
function buildProposalRequest(cfg, identity, toolName, args) {
  const body = {
    contract: APPROVAL_CONTRACT,
    agent: cfg.agent,
    acting_as: identity.employeeId,
    tool: { name: toolName, arguments: args && typeof args === "object" && !Array.isArray(args) ? args : {} },
    entity_id: identity.entityId
  };
  if (typeof cfg.site === "string" && cfg.site) body.site = cfg.site;
  return body;
}

/**
 * Create a proposal at the approval channel. Never throws.
 * @param {{fetcher: function, env: object}} deps
 * @param {object} harness
 * @param {{employeeId: string, entityId: string}} identity
 * @param {string} toolName
 * @param {object} args
 * @returns {Promise<{ok: true, approval_id: string, reason: string} | {ok: false, reason: string}>}
 */
export async function createProposal(deps, harness, identity, toolName, args) {
  const cfg = harness?.approval;
  if (!cfg) return { ok: false, reason: "approval_channel_not_configured" };
  const credential = deps.env?.[cfg.secret];
  if (typeof credential !== "string" || credential.length === 0)
    return { ok: false, reason: "approval_credential_missing" };
  let resp;
  try {
    resp = await deps.fetcher(cfg.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
      body: JSON.stringify(buildProposalRequest(cfg, identity, toolName, args)),
      signal: AbortSignal.timeout(cfg.timeoutMs)
    });
  } catch {
    return { ok: false, reason: "approval_channel_unreachable" };
  }
  if (resp.status !== 200) return { ok: false, reason: "approval_channel_error" };
  let body;
  try {
    body = await resp.json();
  } catch {
    return { ok: false, reason: "approval_channel_bad_response" };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return { ok: false, reason: "approval_channel_bad_response" };
  if (body.contract !== APPROVAL_CONTRACT)
    return { ok: false, reason: "approval_contract_mismatch" };
  if (!APPROVAL_ID_RE.test(body.approval_id))
    return { ok: false, reason: "approval_bad_id" };
  return { ok: true, approval_id: body.approval_id, reason: typeof body.reason === "string" ? body.reason : "supervised" };
}

/**
 * The canonical message an approval signature covers. The tool name and arguments are inside,
 * so a signature that verifies proves the approval was issued for THIS exact call.
 */
function approvalMessage(approvalId, decision, toolName, args, entityId, ts) {
  return enc.encode(canonical({
    kind: APPROVAL_KIND,
    v: APPROVAL_V,
    approval_id: approvalId,
    decision,
    tool: { name: toolName, arguments: args },
    entity_id: entityId,
    ts
  }));
}

async function hmacVerify(secret, msg, sigHex) {
  if (typeof sigHex !== "string" || !/^[0-9a-f]{64}$/.test(sigHex)) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, fromHex(sigHex), msg);
}

/**
 * Verify a signed approval brought by the caller. The approval must:
 *   1. carry a valid HMAC signature over (approval_id, decision, tool, entity_id, ts)
 *   2. have decision "approve" (deny or anything else is a refusal)
 *   3. bind to the exact tool name and canonical arguments of this call
 *   4. bind to the caller entity_id
 *   5. not be expired (ts within APPROVAL_TTL_SEC of now)
 *
 * Returns {ok: true} only when every check passes. Any failure is {ok: false, reason}.
 * Never throws.
 */
export async function verifyApproval(env, harness, identity, toolName, args, approval, now) {
  const cfg = harness?.approval;
  if (!cfg) return { ok: false, reason: "approval_channel_not_configured" };
  const signingKey = env?.[cfg.signingKey];
  if (typeof signingKey !== "string" || signingKey.length === 0)
    return { ok: false, reason: "approval_signing_key_missing" };
  if (typeof approval !== "object" || approval === null || Array.isArray(approval))
    return { ok: false, reason: "approval_malformed" };
  const aid = approval.approval_id;
  const decision = approval.decision;
  const ts = approval.ts;
  const sig = approval.signature;
  if (!APPROVAL_ID_RE.test(aid))
    return { ok: false, reason: "approval_bad_id" };
  if (decision !== "approve" && decision !== "deny")
    return { ok: false, reason: "approval_bad_decision" };
  if (typeof ts !== "number" || !Number.isSafeInteger(ts))
    return { ok: false, reason: "approval_bad_ts" };
  const nowSec = Math.floor(now / 1000);
  if (ts < nowSec - APPROVAL_TTL_SEC)
    return { ok: false, reason: "approval_expired" };
  if (ts > nowSec + 60)
    return { ok: false, reason: "approval_future" };
  const apTool = approval.tool;
  if (typeof apTool !== "object" || apTool === null || apTool.name !== toolName)
    return { ok: false, reason: "approval_tool_mismatch" };
  let apArgsCanon;
  try {
    apArgsCanon = canonical(apTool.arguments ?? {});
  } catch {
    return { ok: false, reason: "approval_args_uncanonical" };
  }
  let callArgsCanon;
  try {
    callArgsCanon = canonical(args);
  } catch {
    return { ok: false, reason: "call_args_uncanonical" };
  }
  if (apArgsCanon !== callArgsCanon)
    return { ok: false, reason: "approval_args_mismatch" };
  if (approval.entity_id !== identity.entityId)
    return { ok: false, reason: "approval_entity_mismatch" };
  if (approval.contract !== APPROVAL_CONTRACT)
    return { ok: false, reason: "approval_contract_mismatch" };
  const msg = approvalMessage(aid, decision, toolName, args, identity.entityId, ts);
  const valid = await hmacVerify(signingKey, msg, sig);
  if (!valid)
    return { ok: false, reason: "approval_bad_signature" };
  if (decision !== "approve")
    return { ok: false, reason: "approval_denied" };
  return { ok: true };
}

/**
 * Issue a signed approval. This is the approval-channel side of the contract: the approval
 * channel (tiresias-app-proxy) signs a decision with the shared HMAC key. Exposed so the
 * contract test can prove both sides speak the same protocol.
 */
async function issueApproval(signingKey, approvalId, decision, toolName, args, entityId, ts) {
  const msg = approvalMessage(approvalId, decision, toolName, args, entityId, ts);
  const key = await crypto.subtle.importKey("raw", enc.encode(signingKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, msg);
  const sigHex = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, "0")).join("");
  return {
    contract: APPROVAL_CONTRACT,
    approval_id: approvalId,
    decision,
    tool: { name: toolName, arguments: args },
    entity_id: entityId,
    ts,
    signature: sigHex
  };
}

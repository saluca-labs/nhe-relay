// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Supervised relay call to an approver (T1.16, workstream W9). When Tiresias grades a tool call
// supervised (decision "supervised"), the relay does NOT run the call. Instead it creates a
// proposal at the approval channel (tiresias-app-proxy, POST /cp/enterprise/approval) with the
// REAL tool name and arguments, and returns a pending approval id. The call runs only after a
// signed approval comes back from the approval channel, never on a timeout.
//
// The approval is BOUND to the call it approves: the signed approval carries the tool name, the
// canonical arguments, the entity AND the acting employee (acting_as), and the relay verifies that
// they match this call and this caller before it proceeds. An approval issued for one employee's
// call can never be redeemed by another employee of the same entity, even for an identical call. A deny or an expired approval is refused; a retry (a new tools/call with no
// _approval) creates a fresh proposal with a new approval id. The approval channel unreachable is
// a refusal, never a pass (cannot tell is never a pass).
//
// The caller holds the pending id and, after the human decides, the signed approval token. The
// relay verifies the signature with a shared HMAC key (configured as an env var, read at call
// time, never logged). A signing key shorter than APPROVAL_SIGNING_KEY_MIN_LEN characters, or
// with fewer than APPROVAL_SIGNING_KEY_MIN_DISTINCT distinct characters, is refused: a weak key
// would let a guessed key forge approvals, so the relay runs nothing under it.
//
// Run once (ADP-6): a verified approval is REDEEMED before the call runs, in the relay's strongly
// consistent, durable counter store (the limiter Durable Object; on a self-hosted relay, the
// LocalLimiter only with a journal file it holds an exclusive lock on, see host/local-limiter.js),
// with a limit of 1 per approval id. A second presentation of the same signed approval inside its
// TTL finds the id already used and is refused, also after a restart. A verified deny burns the id
// the same way. The store unreachable, or not durable, is a refusal, never a run.
//
// New id on retry (ADP-6): every proposal carries a fresh random proposal_nonce. The approval
// channel is idempotent on that nonce (a network retry of the SAME proposal gets the same id) and
// issues a new approval id for every new nonce, so a retry after a deny or an expiry is a new
// proposal with a new approval id.

import { canonical, fromHex, toHex } from "../chain.js";
import { RELAY_CREDENTIAL_RE } from "./tiresias-decision.js";

const enc = new TextEncoder();

export const APPROVAL_CONTRACT = "tiresias.enterprise.approval/v1";
const APPROVAL_KIND = "nhe-relay/approval";
const APPROVAL_V = 1;
const APPROVAL_ID_RE = /^apr_[0-9a-f]{16}$/;

/** Maximum age of a signed approval, in seconds. An older approval is expired and refused. */
export const APPROVAL_TTL_SEC = 600;
/** Clock skew allowed for an approval ts in the future, in seconds. */
export const APPROVAL_SKEW_SEC = 60;
/** Minimum length, in characters, of the shared approval signing key. */
export const APPROVAL_SIGNING_KEY_MIN_LEN = 32;
/** Minimum number of distinct characters in the shared approval signing key. */
export const APPROVAL_SIGNING_KEY_MIN_DISTINCT = 10;

/**
 * Is this signing key strong enough to verify approvals with? At least
 * APPROVAL_SIGNING_KEY_MIN_LEN characters and APPROVAL_SIGNING_KEY_MIN_DISTINCT distinct
 * characters (so "aaaa..." or "0101..." is refused). The value is never logged or returned.
 * @param {unknown} key
 * @returns {boolean}
 */
export function signingKeyStrong(key) {
  if (typeof key !== "string" || key.length < APPROVAL_SIGNING_KEY_MIN_LEN) return false;
  return new Set(key).size >= APPROVAL_SIGNING_KEY_MIN_DISTINCT;
}

/** A fresh random nonce for one proposal: 16 random bytes as 32 lowercase hex. */
export function proposalNonce() {
  return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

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
    entity_id: identity.entityId,
    proposal_nonce: proposalNonce()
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
  // Never send anything but a relay credential (same guard as the decision endpoint): a platform
  // admin key or any other secret placed in the configured env var is refused before any network
  // call, so it can never leave the relay as a bearer token.
  if (!RELAY_CREDENTIAL_RE.test(credential))
    return { ok: false, reason: "approval_relay_credential_malformed" };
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
 * The canonical message an approval signature covers. The tool name, arguments, entity and
 * acting employee are inside, so a signature that verifies proves the approval was issued for
 * THIS exact call by THIS employee.
 */
export function approvalMessage(approvalId, decision, toolName, args, entityId, actingAs, ts) {
  return enc.encode(canonical({
    kind: APPROVAL_KIND,
    v: APPROVAL_V,
    approval_id: approvalId,
    decision,
    tool: { name: toolName, arguments: args },
    entity_id: entityId,
    acting_as: actingAs,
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
 *   1. carry a valid HMAC signature over (approval_id, decision, tool, entity_id, acting_as, ts)
 *   2. have decision "approve" (deny or anything else is a refusal)
 *   3. bind to the exact tool name and canonical arguments of this call
 *   4. bind to the caller entity_id
 *   5. bind to the calling employee (acting_as), so another employee cannot redeem it
 *   6. not be expired (ts within APPROVAL_TTL_SEC of now)
 * The signing key itself must be strong (signingKeyStrong), or nothing verifies.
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
  if (!signingKeyStrong(signingKey))
    return { ok: false, reason: "approval_signing_key_weak" };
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
  if (ts > nowSec + APPROVAL_SKEW_SEC)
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
  if (typeof identity.employeeId !== "string" || identity.employeeId.length === 0 || approval.acting_as !== identity.employeeId)
    return { ok: false, reason: "approval_employee_mismatch" };
  if (approval.contract !== APPROVAL_CONTRACT)
    return { ok: false, reason: "approval_contract_mismatch" };
  const msg = approvalMessage(aid, decision, toolName, args, identity.entityId, identity.employeeId, ts);
  const valid = await hmacVerify(signingKey, msg, sig);
  if (!valid)
    return { ok: false, reason: "approval_bad_signature" };
  if (decision !== "approve")
    return { ok: false, reason: "approval_denied" };
  return { ok: true };
}

const ONCE_BASE_WINDOW_SEC = 86_400;
const ONCE_WINDOW_STEP_SEC = 3_600;
const ONCE_WINDOW_STEPS = 24;

/**
 * The run-once counter rule for one approval. The counter store keeps fixed windows, so the
 * window is chosen from the approval ts such that ONE window covers the whole span in which the
 * approval can verify ([ts - skew, ts + TTL]): a replay can never land in a fresh window. The
 * window stays under two days so the store's pruning (windows older than two days) never drops
 * a counter while its approval can still verify. Deterministic in (approval_id, ts), so every
 * presentation of the same signed approval maps to the same counter.
 * @param {string} approvalId
 * @param {number} ts
 * @returns {{key: string, limit: number, windowSec: number} | null}
 */
export function approvalOnceRule(approvalId, ts) {
  const lo = ts - APPROVAL_SKEW_SEC;
  const hi = ts + APPROVAL_TTL_SEC;
  for (let k = 0; k < ONCE_WINDOW_STEPS; k++) {
    const w = ONCE_BASE_WINDOW_SEC + k * ONCE_WINDOW_STEP_SEC;
    if (Math.floor(lo / w) === Math.floor(hi / w))
      return { key: `approval_once:${approvalId}`, limit: 1, windowSec: w };
  }
  return null;
}

/**
 * Redeem a verified approval: count it once in the strongly consistent counter store. Only the
 * first redemption of an approval id succeeds; every later one is "approval_already_used". The
 * store missing, unreachable or unreadable is a refusal (cannot tell is never a pass). Never
 * throws.
 * @param {{take?: function}} deps
 * @param {{approval_id: string, ts: number}} approval - an approval that verifyApproval accepted
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>}
 */
export async function redeemApproval(deps, approval) {
  if (typeof deps?.take !== "function")
    return { ok: false, reason: "approval_run_once_unavailable" };
  const rule = approvalOnceRule(approval.approval_id, approval.ts);
  if (!rule) return { ok: false, reason: "approval_run_once_unavailable" };
  let taken;
  try {
    taken = await deps.take([rule]);
  } catch {
    return { ok: false, reason: "approval_run_once_unavailable" };
  }
  if (taken && taken.ok === true) return { ok: true };
  if (taken && taken.refused === "approval_once") return { ok: false, reason: "approval_already_used" };
  // A self-hosted store that is not durable or not the single owner of its journal says why
  // (host/local-limiter.js); still a refusal, with the precise reason.
  if (taken && typeof taken.refused === "string" && /^run_once_(not_durable|store_locked|store_unreadable)$/.test(taken.refused))
    return { ok: false, reason: "approval_" + taken.refused };
  return { ok: false, reason: "approval_run_once_unavailable" };
}

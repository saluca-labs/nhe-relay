// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Task walkthrough (D21 item 1). Every agent task ends with a walkthrough artifact: a
// summary, evidence and an outcome, hashed into the task's turn chain and stored.
//
// Evidence comes in two kinds, and only one of them counts:
//  - Attested: turn receipts. Each is the HMAC receipt the relay issued for a tools/call in
//    this task (mcp-server.js receiptFor). The relay re-verifies every one under its own key
//    and the caller's entity before it is accepted, so an agent cannot invent one. A receipt
//    that does not verify refuses the whole walkthrough; it is never silently dropped.
//  - Claimed: files touched, command output and screenshots (by name and SHA-256). They are
//    recorded so a person can check them, but they are the agent's own report, so they never
//    turn a walkthrough into "done" on their own.
//
// The core invariant: a task with no attested evidence is marked "no_evidence" and is never
// reported as done. "done" needs at least one verified turn receipt whose outcome is "ok".
// computeOutcome() forces "no_evidence" otherwise, whatever the caller asked for, and
// verifyWalkthrough() refuses any artifact that breaks the rule.
//
// The turn chain: the verified turn receipts, in time order, are hashed into a chain that
// starts at genesis(entity_id, "task/" + task_id), using the same nextRoot() as the turn log:
//   head_0 = genesis(entity_id, "task/" + task_id)
//   head_i = nextRoot(head_{i-1}, {kind: "nhe-relay/turn", tool, outcome, ts, receipt})
//   root   = nextRoot(head_n, {kind: "nhe-relay/walkthrough", digest})
// The digest covers the artifact body, chain_head included; the receipt covers the root. So
// dropping, reordering or editing a turn, or editing any field, changes the root and fails.
//
// Storage: the relay keeps no state, so mcp-server.js writes the sealed artifact to the
// configured soul-svc (soul_memory_write) before it answers, and only when that soul-svc is
// local (isLocalSoulUrl, the sovereignty rule: soul storage stays local). If the write fails
// or the soul-svc is not local, the tool call fails; the walkthrough is not reported as made.

import { sha256Hex, canonical, issueReceipt, checkReceipt, isRootHex, genesis, nextRoot, keyedId } from "../chain.js";

const enc = new TextEncoder();

export const WALKTHROUGH_KIND = "nhe-relay/walkthrough";
const TURN_KIND = "nhe-relay/turn";
const VALID_OUTCOMES = new Set(["done", "blocked", "no_evidence"]);
const TURN_OUTCOMES = new Set(["ok", "error", "denied", "supervised"]);
const TOOL_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export class WalkthroughError extends Error {}

function fail(msg) {
  throw new WalkthroughError(msg);
}

/**
 * The receipt fields of one harness turn, exactly as mcp-server.js receiptFor signs them.
 * Shared by the issuer and the verifier so the two can never drift apart.
 * @param {string} hmacKey
 * @param {string} entityId
 * @param {{tool: string, outcome: string, ts: number}} turn
 */
export async function turnReceiptFields(hmacKey, entityId, turn) {
  return {
    entity_id: entityId,
    session_hash: await keyedId(hmacKey, "harness", entityId),
    tool: turn.tool,
    outcome: turn.outcome,
    ts: turn.ts
  };
}

/**
 * Check that one turn receipt was issued by this relay, under this key, to this entity.
 * @returns {Promise<boolean>}
 */
export async function verifyTurnReceipt(hmacKey, entityId, turn) {
  if (typeof turn !== "object" || turn === null) return false;
  if (typeof turn.tool !== "string" || !TOOL_RE.test(turn.tool)) return false;
  if (!TURN_OUTCOMES.has(turn.outcome)) return false;
  if (!Number.isSafeInteger(turn.ts) || turn.ts < 0) return false;
  if (typeof turn.receipt !== "string" || !HEX64.test(turn.receipt)) return false;
  return checkReceipt(hmacKey, await turnReceiptFields(hmacKey, entityId, turn), turn.receipt);
}

/**
 * Evidence is empty when it holds no attested turn receipt. Files touched, command output and
 * screenshots are claims, not evidence: on their own they leave the evidence empty.
 * @param {object} evidence
 * @returns {boolean}
 */
export function evidenceIsEmpty(evidence) {
  if (!evidence || typeof evidence !== "object") return true;
  const receipts = Array.isArray(evidence.turn_receipts) ? evidence.turn_receipts : [];
  return receipts.length === 0;
}

/**
 * Whether the evidence holds at least one attested turn that succeeded.
 * @param {object} evidence
 */
export function hasSuccessfulTurn(evidence) {
  if (evidenceIsEmpty(evidence)) return false;
  return evidence.turn_receipts.some((t) => t && t.outcome === "ok");
}

function validateTurn(t, i) {
  if (typeof t !== "object" || t === null || Array.isArray(t)) fail(`turn_receipts[${i}] must be an object {tool, outcome, ts, receipt}`);
  for (const k of Object.keys(t))
    if (!["tool", "outcome", "ts", "receipt"].includes(k)) fail(`turn_receipts[${i}]: unknown field ${k}`);
  if (typeof t.tool !== "string" || !TOOL_RE.test(t.tool)) fail(`turn_receipts[${i}].tool is malformed`);
  if (t.tool === "soul.walkthrough") fail(`turn_receipts[${i}]: a walkthrough cannot cite a walkthrough as evidence`);
  if (!TURN_OUTCOMES.has(t.outcome)) fail(`turn_receipts[${i}].outcome must be one of: ${[...TURN_OUTCOMES].join(", ")}`);
  if (!Number.isSafeInteger(t.ts) || t.ts < 0) fail(`turn_receipts[${i}].ts must be a non-negative integer (seconds)`);
  if (typeof t.receipt !== "string" || !HEX64.test(t.receipt)) fail(`turn_receipts[${i}].receipt must be 64 lowercase hex`);
  return { tool: t.tool, outcome: t.outcome, ts: t.ts, receipt: t.receipt };
}

function validateScreenshot(s, i) {
  if (typeof s !== "object" || s === null || Array.isArray(s)) fail(`screenshots[${i}] must be an object {name, sha256}`);
  for (const k of Object.keys(s))
    if (!["name", "sha256"].includes(k)) fail(`screenshots[${i}]: unknown field ${k}`);
  if (typeof s.name !== "string" || s.name.length === 0 || s.name.length > 256) fail(`screenshots[${i}].name must be 1-256 characters`);
  if (typeof s.sha256 !== "string" || !HEX64.test(s.sha256)) fail(`screenshots[${i}].sha256 must be 64 lowercase hex`);
  return { name: s.name, sha256: s.sha256 };
}

/**
 * Validate the walkthrough input fields. Throws WalkthroughError on any failure. A malformed
 * entry is refused, never filtered out, so what the caller sent is what is sealed.
 * @param {object} fields - { task_id, summary, files_touched, command_output, screenshots, turn_receipts, requested_outcome }
 * @returns {object} normalised fields
 */
export function validateWalkthrough(fields) {
  if (typeof fields !== "object" || fields === null || Array.isArray(fields))
    fail("walkthrough fields must be an object");

  const taskId = fields.task_id;
  if (typeof taskId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(taskId))
    fail("task_id must be a non-empty string (alphanumeric, dot, hyphen, underscore)");

  const summary = fields.summary;
  if (typeof summary !== "string" || summary.trim().length === 0)
    fail("summary must be a non-empty string");
  if (summary.length > 4096)
    fail("summary must be at most 4096 characters");

  const filesIn = fields.files_touched ?? [];
  if (!Array.isArray(filesIn)) fail("files_touched must be an array of paths");
  if (filesIn.length > 200) fail("files_touched must have at most 200 entries");
  filesIn.forEach((f, i) => {
    if (typeof f !== "string" || f.length === 0 || f.length > 512) fail(`files_touched[${i}] must be a 1-512 character path`);
  });

  const commandOutput = fields.command_output ?? "";
  if (typeof commandOutput !== "string") fail("command_output must be a string");
  if (commandOutput.length > 16384) fail("command_output must be at most 16384 characters");

  const shotsIn = fields.screenshots ?? [];
  if (!Array.isArray(shotsIn)) fail("screenshots must be an array of {name, sha256}");
  if (shotsIn.length > 50) fail("screenshots must have at most 50 entries");
  const screenshots = shotsIn.map(validateScreenshot);

  const turnsIn = fields.turn_receipts ?? [];
  if (!Array.isArray(turnsIn)) fail("turn_receipts must be an array of {tool, outcome, ts, receipt}");
  if (turnsIn.length > 100) fail("turn_receipts must have at most 100 entries");
  const turnReceipts = turnsIn.map(validateTurn);
  const seen = new Set();
  for (let i = 0; i < turnReceipts.length; i++) {
    if (seen.has(turnReceipts[i].receipt)) fail(`turn_receipts[${i}] repeats an earlier receipt`);
    seen.add(turnReceipts[i].receipt);
    if (i > 0 && turnReceipts[i].ts < turnReceipts[i - 1].ts) fail(`turn_receipts[${i}] is out of time order`);
  }

  const requestedOutcome = fields.requested_outcome ?? "done";
  if (!VALID_OUTCOMES.has(requestedOutcome))
    fail("requested_outcome must be one of: done, blocked, no_evidence");

  return { taskId, summary, filesTouched: [...filesIn], commandOutput, screenshots, turnReceipts, requestedOutcome };
}

/**
 * Compute the outcome. With no attested evidence the outcome is always "no_evidence". "done"
 * additionally needs at least one attested turn that succeeded; a "done" request without one
 * becomes "no_evidence". This is the core invariant: no evidence, never done.
 * @param {object} evidence
 * @param {string} requestedOutcome
 * @returns {string} "done" | "blocked" | "no_evidence"
 */
export function computeOutcome(evidence, requestedOutcome) {
  if (evidenceIsEmpty(evidence)) return "no_evidence";
  if (requestedOutcome === "done" && !hasSuccessfulTurn(evidence)) return "no_evidence";
  return requestedOutcome;
}

/** True only for "done". */
export function isDone(outcome) {
  return outcome === "done";
}

/** True only for "no_evidence". */
export function isNoEvidence(outcome) {
  return outcome === "no_evidence";
}

/**
 * The digest of a walkthrough body (the artifact without digest and root).
 * @returns {Promise<string>} 64 lowercase hex
 */
export async function walkthroughDigest(body) {
  return sha256Hex(enc.encode(canonical({ kind: WALKTHROUGH_KIND, ...body })));
}

/**
 * Hash the turn receipts into the task's turn chain and return the head.
 * @param {string} entityId
 * @param {string} taskId
 * @param {Array<{tool: string, outcome: string, ts: number, receipt: string}>} turns
 */
export async function turnChainHead(entityId, taskId, turns) {
  let head = await genesis(entityId, "task/" + taskId);
  for (const t of turns)
    head = await nextRoot(head, { kind: TURN_KIND, tool: t.tool, outcome: t.outcome, ts: t.ts, receipt: t.receipt });
  return head;
}

/** The walkthrough's own link, appended after the last turn. */
export async function walkthroughRoot(chainHead, digest) {
  return nextRoot(chainHead, { kind: WALKTHROUGH_KIND, digest });
}

function walkthroughReceiptFields(artifact) {
  return { entity_id: artifact.entity_id, session_hash: artifact.root, tool: "walkthrough", outcome: artifact.outcome, ts: artifact.ts };
}

/**
 * Create a sealed walkthrough artifact. Every turn receipt is re-verified under hmacKey for
 * this entity first; one that does not verify refuses the walkthrough.
 *
 * @param {string} hmacKey - the relay HMAC key
 * @param {object} opts - { employeeId, entityId, task_id, summary, files_touched, command_output, screenshots, turn_receipts, requested_outcome, ts }
 * @returns {Promise<{artifact: object, receipt: string}>}
 */
export async function createWalkthrough(hmacKey, opts) {
  if (typeof hmacKey !== "string" || hmacKey.length === 0) fail("hmac key not configured");
  const v = validateWalkthrough(opts);
  if (typeof opts.entityId !== "string" || opts.entityId.length === 0) fail("entityId is required");
  if (typeof opts.employeeId !== "string" || opts.employeeId.length === 0) fail("employeeId is required");

  for (let i = 0; i < v.turnReceipts.length; i++) {
    if (!(await verifyTurnReceipt(hmacKey, opts.entityId, v.turnReceipts[i])))
      fail(`turn_receipts[${i}] was not issued by this relay to this entity`);
  }

  const evidence = {
    turn_receipts: v.turnReceipts,
    files_touched: v.filesTouched,
    command_output: v.commandOutput,
    screenshots: v.screenshots
  };
  const outcome = computeOutcome(evidence, v.requestedOutcome);

  const ts = Number.isSafeInteger(opts.ts) ? opts.ts : Math.floor(Date.now() / 1000);

  const body = {
    task_id: v.taskId,
    entity_id: opts.entityId,
    employee_id: opts.employeeId,
    summary: v.summary,
    evidence,
    outcome,
    ts,
    chain_head: await turnChainHead(opts.entityId, v.taskId, v.turnReceipts)
  };
  const digest = await walkthroughDigest(body);
  const root = await walkthroughRoot(body.chain_head, digest);
  const artifact = { ...body, digest, root };
  const receipt = await issueReceipt(hmacKey, walkthroughReceiptFields(artifact));
  return { artifact, receipt };
}

/**
 * Verify a sealed walkthrough artifact and its receipt.
 *
 * Checks, all of which must hold:
 *  1. Every turn receipt verifies under hmacKey for the artifact's entity, and the chain_head
 *     recomputes from genesis through those turns, in order.
 *  2. The digest recomputes over the body, and the root recomputes from chain_head and digest.
 *  3. The receipt verifies over the root.
 *  4. The outcome obeys the no-evidence invariant.
 *
 * @returns {Promise<boolean>}
 */
export async function verifyWalkthrough(hmacKey, artifact, receipt) {
  if (typeof artifact !== "object" || artifact === null) return false;
  if (!isRootHex(artifact.digest) || !isRootHex(artifact.root) || !isRootHex(artifact.chain_head)) return false;
  if (typeof artifact.outcome !== "string" || !VALID_OUTCOMES.has(artifact.outcome)) return false;
  const ev = artifact.evidence;
  if (typeof ev !== "object" || ev === null || !Array.isArray(ev.turn_receipts)) return false;

  // 1. Attested turns and the turn chain.
  for (const t of ev.turn_receipts)
    if (!(await verifyTurnReceipt(hmacKey, artifact.entity_id, t))) return false;
  let head;
  try {
    head = await turnChainHead(artifact.entity_id, artifact.task_id, ev.turn_receipts);
  } catch {
    return false;
  }
  if (head !== artifact.chain_head) return false;

  // 2. Digest and root.
  const { digest, root, ...body } = artifact;
  let expectedDigest;
  try {
    expectedDigest = await walkthroughDigest(body);
  } catch {
    return false;
  }
  if (digest !== expectedDigest) return false;
  if (root !== (await walkthroughRoot(artifact.chain_head, digest))) return false;

// 3. Receipt over the root.
  if (!(await checkReceipt(hmacKey, walkthroughReceiptFields(artifact), receipt))) return false;

  // 4. The no-evidence invariant.
  if (artifact.outcome !== computeOutcome(ev, artifact.outcome)) return false;

  return true;
}

/**
 * The sovereignty rule for walkthrough storage: soul storage stays local. A soul-svc url is
 * local when its host is localhost, a loopback or RFC 1918 private IPv4 address, or a name
 * under .local, .lan or .home.arpa. This is a check on the configured name only: it refuses
 * public and cloud hosts (run.app, supabase.co, any public name), but it cannot prove where
 * a private address physically is.
 * @param {string} url
 * @returns {boolean}
 */
export function isLocalSoulUrl(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/\.(local|lan|home\.arpa)$/.test(host)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  // No octet check here: new URL() already refuses a dotted IPv4 host with an octet over 255.
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * The soul-svc tools/call that stores a sealed walkthrough (soul_memory_write; pinned in
 * contracts/soul-mcp/tools.json). The content is the canonical JSON of the artifact and its
 * receipt, so the stored copy can be verified with verifyWalkthrough.
 * @param {string} sessionId
 * @param {object} artifact
 * @param {string} receipt
 */
export function walkthroughStoreParams(sessionId, artifact, receipt) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(sessionId))
    fail("session_id is required to store the walkthrough (1-128 of A-Z a-z 0-9 . _ : -)");
  return {
    name: "soul_memory_write",
    arguments: {
      session_id: sessionId,
      content: canonical({ kind: WALKTHROUGH_KIND, artifact, receipt }),
      topics: ["walkthrough", "task:" + artifact.task_id, "outcome:" + artifact.outcome]
    }
  };
}

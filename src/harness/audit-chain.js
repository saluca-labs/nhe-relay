// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// The relay's audit chain for harness tool calls (T1.00).
//
// Every tools/call receipt is an entry in one hash chain:
//
//   entry        = { entity_id, session_hash, tool, outcome, ts, turn_receipt, seq, prev, receipt }
//   turn_receipt = HMAC-SHA-256(RELAY_HMAC_KEY, canonical({kind: receipt, v, entity_id,
//                                                         session_hash, tool, outcome, ts}))
//                  (the turn receipt walkthrough.js verifies, cited in soul.walkthrough)
//   receipt      = HMAC-SHA-256(RELAY_HMAC_KEY, canonical({kind: receipt, v, entity_id, session_hash,
//                                                    tool, outcome, ts, turn_receipt, seq, prev}))
//   hash    = SHA-256( UTF-8(canonical({kind: "nhe-relay/audit-entry", v, ...entry})) )
//
// `prev` is the hash of the entry before it (AUDIT_GENESIS for the first), and `seq` counts from
// 1. So the chain is verifiable from its head: start at the head hash, recompute each entry's
// hash, follow `prev` down to genesis, and check the seq count matches. A removed entry leaves a
// `prev` that resolves to nothing; an altered entry no longer hashes to the value its successor
// (or the head) names.
//
// The head only advances after the entry was delivered to the audit sink (when one is
// configured), so the sink and the relay never disagree about which entries exist. Appends are
// serialised: two concurrent calls can never both claim the same `prev` and fork the chain.
//
// The chain head lives in the relay process (one AuditChain per process). It is not persisted:
// a restarted relay starts a new chain at genesis, and the sink sees seq 1 again. The sink, not
// the relay, is the durable record.

import { canonical, sha256Hex, issueReceipt, checkReceipt } from "../chain.js";

export const AUDIT_CHAIN_VERSION = 1;
export const AUDIT_CHAIN_ID = "nhe-relay/audit-chain/v1";
export const AUDIT_GENESIS = "0".repeat(64);
const ENTRY_KIND = "nhe-relay/audit-entry";

const enc = new TextEncoder();

/**
 * The fields the turn receipt HMAC covers: the turn alone, no chain position. These are the
 * fields walkthrough.js (turnReceiptFields) verifies a cited turn receipt against.
 */
export function turnFields(entry) {
  return {
    entity_id: entry.entity_id,
    session_hash: entry.session_hash,
    tool: entry.tool,
    outcome: entry.outcome,
    ts: entry.ts,
  };
}

/** The fields the receipt HMAC covers: everything in the entry except the receipt itself. */
export function receiptFields(entry) {
  return {
    ...turnFields(entry),
    turn_receipt: entry.turn_receipt,
    seq: entry.seq,
    prev: entry.prev,
  };
}

/** The hash an entry is known by in the chain. Covers every field, the receipt included. */
export async function entryHash(entry) {
  return sha256Hex(enc.encode(canonical({ kind: ENTRY_KIND, v: AUDIT_CHAIN_VERSION, ...receiptFields(entry), receipt: entry.receipt })));
}

export class AuditChain {
  constructor() {
    this.seq = 0;
    this.hash = AUDIT_GENESIS;
    this.queue = Promise.resolve();
  }

  /** The current head: the seq and hash of the last committed entry (genesis when empty). */
  head() {
    return { chain: AUDIT_CHAIN_ID, seq: this.seq, head: this.hash, genesis: AUDIT_GENESIS };
  }

  /**
   * Build the next entry on the current head, hand it to `deliver`, and advance the head only
   * when `deliver` resolves true. Serialised, so the head read and the head write are atomic.
   * @param {string} key RELAY_HMAC_KEY
   * @param {{entity_id: string, session_hash: string, tool: string, outcome: string, ts: number}} fields
   * @param {(entry: object) => Promise<boolean>} deliver
   * @returns {Promise<{entry: object, hash: string, delivered: boolean}>}
   */
  append(key, fields, deliver) {
    const run = async () => {
      const turn_receipt = await issueReceipt(key, turnFields(fields));
      const draft = { ...turnFields(fields), turn_receipt, seq: this.seq + 1, prev: this.hash };
      const receipt = await issueReceipt(key, receiptFields(draft));
      const entry = { ...draft, receipt };
      const hash = await entryHash(entry);
      let delivered = false;
      try {
        delivered = (await deliver(entry)) === true;
      } catch {
        delivered = false;
      }
      if (delivered) {
        this.seq = entry.seq;
        this.hash = hash;
      }
      return { entry, hash, delivered };
    };
    const p = this.queue.then(run, run);
    this.queue = p.then(() => {}, () => {});
    return p;
  }
}

/**
 * Verify a set of entries against a chain head, walking from the head down to genesis.
 * Every entry must be reached exactly once: an entry the walk does not reach is an orphan,
 * and an entry the walk needs but cannot find is a gap. With `key`, each receipt HMAC is
 * checked too.
 * @param {object[]} entries
 * @param {{seq: number, head: string}} head
 * @param {string} [key]
 * @returns {Promise<{ok: true} | {ok: false, reason: string, seq?: number}>}
 */
export async function verifyChain(entries, head, key) {
  if (!Array.isArray(entries) || !head || typeof head.head !== "string" || !Number.isSafeInteger(head.seq))
    return { ok: false, reason: "bad_input" };
  const byHash = new Map();
  for (const e of entries) byHash.set(await entryHash(e), e);

  let cur = head.head;
  let seq = head.seq;
  let reached = 0;
  while (cur !== AUDIT_GENESIS) {
    const e = byHash.get(cur);
    if (!e) return { ok: false, reason: "missing_or_altered", seq };
    if (e.seq !== seq) return { ok: false, reason: "seq_mismatch", seq };
    if (key !== undefined && !(await checkReceipt(key, receiptFields(e), e.receipt)))
      return { ok: false, reason: "receipt_invalid", seq };
    if (key !== undefined && !(await checkReceipt(key, turnFields(e), e.turn_receipt)))
      return { ok: false, reason: "turn_receipt_invalid", seq };
    cur = e.prev;
    seq -= 1;
    reached += 1;
    if (seq < 0) return { ok: false, reason: "seq_underflow" };
  }
  if (seq !== 0) return { ok: false, reason: "chain_short", seq };
  if (reached !== entries.length) return { ok: false, reason: "orphan_entries" };
  return { ok: true };
}

/** One chain per relay process (or Worker isolate) unless the host binds env.AUDIT_CHAIN. */
export const defaultAuditChain = new AuditChain();

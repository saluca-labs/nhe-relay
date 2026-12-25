// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Conformance check for an approval channel server (tiresias.enterprise.approval/v1, T1.16).
// The relay's own tests run the contract against a fixture; this tool runs the SAME contract
// against a live implementation (tiresias-zt POST /cp/enterprise/approval (built by T1.32)), so the server
// side is proven by the server, not by the fixture. It checks:
//   1. a proposal gets a 200 schema-valid pending response with an apr_ id (so do 2 and 3);
//   2. the same proposal_nonce again returns the SAME approval id (a network retry is idempotent);
//   3. a new proposal_nonce for the identical call returns a NEW approval id (ADP-6);
//   4. a wrong bearer credential is refused with 401 or 403;
//   5. with --signed <file>: a signed approval the channel issued is schema-valid and its
//      signature is HMAC-SHA-256 over exactly the golden signing input (signed_message format),
//      made with a key of the contract's minimum strength (32 characters, 10 distinct).
// Every check that cannot be done is a failure, never a pass.
//
// Usage:
//   APPROVAL_CONFORMANCE_CREDENTIAL=<relay credential> node tools/approval-conformance.mjs --url <url>
//   ... plus APPROVAL_CONFORMANCE_SIGNING_KEY=<key> and --signed <signed-approval.json> (one without the other fails)
// The url must be https, or http to loopback (127.0.0.1, localhost, [::1]): nothing is sent to any other.
// Secrets are read from env and never printed: a result carries no text from an exception, an answer
// or the signed file, because each of them can repeat a secret. Exit 0 only when every check passes.

import { readFileSync } from "node:fs";
import { createHmac, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { validate } from "../test/support/jschema.js";

const DIR = new URL("../contracts/tiresias-enterprise-approval/v1/", import.meta.url);
const SCHEMA = JSON.parse(readFileSync(new URL("schema.json", DIR), "utf8"));
const GOLDEN = JSON.parse(readFileSync(new URL("golden.json", DIR), "utf8"));

/** Canonical JSON as the contract defines it: sorted object keys, no whitespace. */
export function canon(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
}

/** The exact signing input of a signed approval (the golden signed_message). */
export function signingInput(a) {
  return canon({ kind: "nhe-relay/approval", v: 1, approval_id: a.approval_id, decision: a.decision, tool: a.tool, entity_id: a.entity_id, acting_as: a.acting_as, ts: a.ts });
}

/** Why a request got no answer, in this tool's own words: fetch's message quotes a malformed header, credential included. */
function noAnswer(e) {
  if (e?.name === "TimeoutError") return "timed out";
  const code = e?.cause?.code; // ECONNREFUSED, ENOTFOUND, UND_ERR_SOCKET
  return /^(E|UND_ERR_)[A-Z0-9_]+$/.test(code) ? code : "request failed";
}

/** Schema errors of `value`, without the names of unexpected fields: the sender chose those. */
const schemaErrors = (def, value) =>
  validate(SCHEMA, { $ref: `#/$defs/${def}` }, value).map(e => e.replace(/: unexpected [^]*$/, ": unexpected field"));

/** The contract's minimum for the shared signing key (schema.json, signed_approval.signature). */
const strongKey = key => key.length >= 32 && new Set(key).size >= 10;

/** True when the relay credential may be sent to `url`: https, or plain http that stays on this host. */
function safeToSend(url) {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" || (protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname));
}

const nonce = () => randomBytes(16).toString("hex");

/**
 * Run every conformance check against a live approval channel. Never throws.
 * @param {{url: string, credential: string, fetcher?: function, signingKey?: string, signedApproval?: object}} o
 * @returns {Promise<Array<{check: string, ok: boolean, detail: string}>>}
 */
export async function checkApprovalChannel(o) {
  const fetcher = o.fetcher ?? fetch;
  const out = [];
  const add = (check, ok, detail = "") => out.push({ check, ok, detail });
  const base = GOLDEN.cases.find(c => c.name === "supervised_creates_proposal").request.body;
  async function propose(n, credential = o.credential) {
    if (!safeToSend(o.url)) return { status: 0, body: null, error: "not sent: the url must be https, or http to loopback" };
    try {
      const resp = await fetcher(o.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
        body: JSON.stringify({ ...base, proposal_nonce: n }),
        redirect: "manual", // the redirect is the channel's answer; the page it points at is not
        signal: AbortSignal.timeout(10_000)
      });
      let body = null;
      try { body = await resp.json(); } catch { /* not JSON */ }
      return { status: resp.status, body };
    } catch (e) {
      return { status: 0, body: null, error: `unreachable: ${noAnswer(e)}` };
    }
  }
  // The schema holds the contract id, the apr_ id shape and the one status a proposal may have, "pending".
  const errsOf = r => (r.status === 200 ? schemaErrors("proposal_response", r.body) : []);
  const idOf = r => (r.status === 200 && errsOf(r).length === 0 ? r.body.approval_id : null);
  const say = r => (r.status === 0 ? r.error : [`status ${r.status}`, ...errsOf(r)].join("; "));

  const n1 = nonce();
  const r1 = await propose(n1);
  const id1 = idOf(r1);
  add("proposal answered 200 with a schema-valid pending apr_ id", id1 !== null, say(r1));

  const r2 = await propose(n1);
  const id2 = idOf(r2);
  add("same proposal_nonce returns the same approval id", id1 !== null && id2 === id1, `first ${id1}, repeat ${id2 ?? say(r2)}`);

  const r3 = await propose(nonce());
  const id3 = idOf(r3);
  add("a new proposal_nonce returns a new approval id", id1 !== null && id3 !== null && id3 !== id1, `first ${id1}, new nonce ${id3 ?? say(r3)}`);

  const r4 = await propose(nonce(), "tzr_" + "0".repeat(16) + "_" + "0".repeat(64));
  add("a wrong bearer credential is refused with 401 or 403", r4.status === 401 || r4.status === 403, `status ${r4.status}`);

  if (o.signedApproval !== undefined || o.signingKey !== undefined) {
    const a = o.signedApproval;
    const sErrs = a && typeof a === "object" ? schemaErrors("signed_approval", a) : ["not an object"];
    add("the signed approval is schema-valid", sErrs.length === 0, sErrs.join("; "));
    const tsOk = a && typeof a === "object" ? Number.isSafeInteger(a.ts) : false;
    add("the signed approval ts is a safe integer", tsOk, tsOk ? "" : a && typeof a === "object" ? "ts is not a safe integer" : "no signed approval");
    const key = o.signingKey;
    let sigOk = false;
    const hasKey = typeof key === "string" && key.length > 0;
    if (hasKey && strongKey(key) && sErrs.length === 0)
      sigOk = createHmac("sha256", key).update(signingInput(a), "utf8").digest("hex") === a.signature;
    add("the signature covers exactly the golden signing input", sigOk,
      !hasKey ? "no signing key given" : strongKey(key) ? "" : "the signing key is weaker than the contract allows (32 characters, 10 distinct)");
  }
  return out;
}

/** The options by name, or null when one is unknown, repeated or has no value: a mistyped --signed must not skip its checks. */
function parseArgs(argv) {
  const opts = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    if (!["--url", "--signed"].includes(argv[i]) || opts.has(argv[i]) || !argv[i + 1]) return null;
    opts.set(argv[i], argv[i + 1]);
  }
  return opts;
}

async function main(argv) {
  const opts = parseArgs(argv);
  const url = opts?.get("--url");
  const credential = process.env.APPROVAL_CONFORMANCE_CREDENTIAL;
  if (!url || !credential) {
    console.error("usage: APPROVAL_CONFORMANCE_CREDENTIAL=... node tools/approval-conformance.mjs --url <url> [--signed <file>]");
    return 2;
  }
  const signedFile = opts.get("--signed");
  let signedApproval;
  if (signedFile) {
    try { signedApproval = JSON.parse(readFileSync(signedFile, "utf8")); } catch { signedApproval = null; }
  }
  // A key without --signed still asks for the signature checks, which then fail: there is nothing to check.
  const signingKey = process.env.APPROVAL_CONFORMANCE_SIGNING_KEY ?? (signedFile ? "" : undefined);
  const results = await checkApprovalChannel({ url, credential, signedApproval, signingKey });
  for (const r of results) console.log(`${r.ok ? "pass" : "FAIL"}  ${r.check}${r.detail ? "  (" + r.detail + ")" : ""}`);
  return results.every(r => r.ok) ? 0 : 1;
}

// exitCode, not process.exit(): exiting while fetch's keep-alive sockets close aborts Node on Windows
// (libuv assertion, exit 0xC0000409) even when every check passed.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));

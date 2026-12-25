// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16a2 planted faults in tools/approval-conformance.mjs. Each is planted in a temporary copy of the
// tool, its contract and its tests, and must turn the named test red; an unmutated copy must pass.

import { describe, it, expect } from "./expect.js";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TOOL = "tools/approval-conformance.mjs", TESTS = "test/approval-conformance.test.js";
const SRC = readFileSync(join(ROOT, TOOL), "utf8");

const ANSWER = 'schemaErrors("proposal_response", r.body)';

// [name, test that must fail, anchor (exactly once in the tool), replacement]
const FAULTS = [
  ["a non-200 answer counts", "a non-200 answer", "r.status === 200 && errsOf(r)", "errsOf(r)"],
  ["the contract id is not read", "a wrong contract id", ANSWER, ANSWER + '.filter(e => !e.startsWith("$.contract:"))'],
  ["any approval id is accepted", "an approval id that is not", ANSWER, ANSWER + '.filter(e => !e.startsWith("$.approval_id:"))'],
  ["any status is accepted", "a repeat answered 'approved'", ANSWER, ANSWER + '.filter(e => !e.startsWith("$.status:"))'],
  ["the response schema is not checked", "a 200 answer that breaks the schema", " && errsOf(r).length === 0", ""],
  ["the repeat is not schema-checked", "a repeat answered 'approved'", "const id2 = idOf(r2)", "const id2 = r2.body?.approval_id"],
  ["the new nonce answer is not schema-checked", "a new nonce answered 'approved'", "const id3 = idOf(r3)", "const id3 = r3.body?.approval_id"],
  ["an unreachable channel gives no reason", "an unreachable channel says unreachable", "r.status === 0 ?", "false ?"],
  ["a timeout is not named", "an unreachable channel says unreachable", 'e?.name === "TimeoutError"', "false"],
  ["the exception message is printed", "a credential no header can carry", "${noAnswer(e)}", "${e.message}"],
  ["the exception message is printed by the command line", "exits 1 and prints no part of the credential", "${noAnswer(e)}", "${e.message}"],
  ["the credential is sent to any url", "never sent over plain http", "!safeToSend(o.url)", "false"],
  ["plain http to any host is allowed", "never sent over plain http", ' && ["127.0.0.1", "localhost", "[::1]"].includes(hostname)', ""],
  ["a host that starts like loopback is allowed", "never sent over plain http", '["127.0.0.1", "localhost", "[::1]"].includes(hostname)', "/^(127|localhost|.::1)/.test(hostname)"],
  ["any scheme to loopback is allowed", "never sent over plain http", 'protocol === "http:" && ', ""],
  ["a request has no time limit", "a channel that never answers", "signal: AbortSignal.timeout(10_000)", "signal: undefined"],
  ["the time limit is 100 seconds", "a channel that never answers", "timeout(10_000)", "timeout(100_000)"],
  ["a signing key without --signed is dropped", "exits 1 for a signing key without --signed", 'process.env.APPROVAL_CONFORMANCE_SIGNING_KEY ?? (signedFile ? "" : undefined)', 'signedFile ? process.env.APPROVAL_CONFORMANCE_SIGNING_KEY ?? "" : undefined'],
  ["the name of an unexpected field is printed", "a field named after a secret", '.replace(/: unexpected [^]*$/, ": unexpected field")', ""],
  ["a field name holding a newline is printed", "a field named after a secret", "[^]*$/", ".*$/"],
  ["a short signing key is accepted", "a signing key under 32 characters", "key.length >= 32 && ", ""],
  ["a signing key of 31 characters is accepted", "a signing key under 32 characters", "key.length >= 32", "key.length >= 31"],
  ["a signing key of few distinct characters is accepted", "a signing key under 10 distinct characters", " && new Set(key).size >= 10", ""],
  ["a signing key of 9 distinct characters is accepted", "a signing key under 10 distinct characters", "size >= 10", "size >= 9"],
  ["the key strength is not checked", "--signed exits 1 for a signature made with a key weaker", "hasKey && strongKey(key) &&", "hasKey &&"],
  ["a repeated nonce may get a new id", "not idempotent on proposal_nonce", "id2 === id1", "id2 !== null"],
  ["the repeat sends a new nonce", "the conforming fetcher passes", "const r2 = await propose(n1)", "const r2 = await propose(nonce())"],
  ["every proposal may share one id", "folds every proposal into one id", " && id3 !== id1", ""],
  ["any refusal of a wrong bearer passes", "a wrong bearer answered 500", "r4.status === 401 || r4.status === 403", "r4.status !== 200"],
  ["a 404 passes as a refusal", "a wrong bearer answered 404", "r4.status === 401 ||", "r4.status === 404 || r4.status === 401 ||"],
  ["a 302 passes as a refusal", "a wrong bearer answered 302", "r4.status === 401 ||", "r4.status === 302 || r4.status === 401 ||"],
  ["a 401 is not a refusal", "a wrong bearer answered 401", "r4.status === 401 ||", ""],
  ["the wrong bearer is malformed", "the wrong credential it sends is well-formed", '"0".repeat(64)', '"0".repeat(63)'],
  ["the wrong bearer is the right one", "the conforming fetcher passes", 'propose(nonce(), "tzr_" + "0".repeat(16) + "_" + "0".repeat(64))', "propose(nonce())"],
  ["a redirect is followed", "redirected to a page that answers 401", 'redirect: "manual"', 'redirect: "follow"'],
  ["any ts passes", "fractional ts", "Number.isSafeInteger(a.ts)", "true"],
  ["an unsafe integer ts passes", "ts above 2^53 - 1", "Number.isSafeInteger(a.ts)", "Number.isInteger(a.ts)"],
  ["the signed approval schema is not checked", "a signed approval that is null", "sErrs.length === 0, sErrs", "true, sErrs"],
  ["the signature is not compared", "a signature over a different input", '.digest("hex") === a.signature', '.digest("hex") !== ""'],
  ["acting_as is left out of the signing input", "passes every check against a conforming channel", "acting_as: a.acting_as, ", ""],
  ["a list in the arguments loses its brackets", "a list keeps its order", 'return "[" + v.map(canon).join(",") + "]"', 'return v.map(canon).join(",")'],
  ["a key without a signed approval is skipped", "a signing key without a signed approval", " || o.signingKey !== undefined", ""],
  ["an unknown argument is ignored", "exits 2 on an argument", '!["--url", "--signed"].includes(argv[i]) || ', ""],
  ["an option without a value is ignored", "exits 2 on an argument", " || !argv[i + 1]", ""],
  ["a repeated option is accepted", "exits 2 on an argument", "opts.has(argv[i]) || ", ""],
  ["bad usage exits 1", "exits 2 with usage", "return 2;", "return 1;"],
  ["a missing credential is not bad usage", "exits 2 with usage", "!url || !credential", "!url"],
  ["a failed check exits 0", "exits 1 when a check fails", "? 0 : 1;", "? 0 : 0;"],
  ["one passing check is enough", "--signed exits 0 for a good signature", "results.every(", "results.some("],
  ["an unreadable signed file is skipped", "--signed exits 0 for a good signature", "signedApproval = null;", "return 0;"],
].map(([name, red, from, to]) => ({ name, red, from, to }));

/** Runs the conformance tests (after `fault`, only the one it names) in a copy of the tool under `base`. */
function runCopy(base, fault) {
  const root = mkdtempSync(join(base, "copy-"));
  for (const d of ["tools", "test"]) mkdirSync(join(root, d));
  for (const p of ["package.json", TESTS, "test/expect.js", "test/support", "contracts/tiresias-enterprise-approval"])
    cpSync(join(ROOT, p), join(root, p), { recursive: true });
  writeFileSync(join(root, TOOL), fault ? SRC.replace(fault.from, () => fault.to) : SRC, "utf8");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const only = fault ? ["--test-name-pattern=" + fault.red.replace(/[.^]/g, "\\$&")] : [];
  return new Promise(resolve => {
    execFile(process.execPath, ["--test-reporter=tap", ...only, join(root, TESTS)], { cwd: root, env, encoding: "utf8", timeout: 240_000, maxBuffer: 1 << 24 },
      (err, out) => resolve({ status: err ? err.code : 0, pass: Number(out.match(/^# pass (\d+)$/m)?.[1] ?? NaN), out }));
  });
}

// Plain node, not node --test, and two at a time: one process a fault, so tests with short limits in other files keep their time.
describe("T1.16a2: planted faults in the conformance tool turn its tests red", { concurrency: 2 }, () => {
  const base = mkdtempSync(join(tmpdir(), "conformance-mutants-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  it("an unmutated copy passes", async () => {
    const r = await runCopy(base, null);
    expect(r.status === 0 && r.pass >= 1, r.out).toBe(true);
  }, 600_000);
  for (const f of FAULTS)
    it(`planted fault: ${f.name}`, async () => {
      expect(SRC.split(f.from).length - 1, f.name).toBe(1);
      const r = await runCopy(base, f);
      // The named test must report the failure: a copy that does not load never reports it.
      expect(r.status, r.out).toBe(1);
      expect(r.out.split("\n").some(l => /^\s*not ok /.test(l) && l.includes(f.red)), r.out).toBe(true);
    }, 600_000);
});

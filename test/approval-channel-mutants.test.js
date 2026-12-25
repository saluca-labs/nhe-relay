// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16a1 planted faults: the runner has nothing to mutate under test/, so this file plants them. Each
// must turn the named test red; an unmutated copy must pass it.

import { describe, it, expect } from "./expect.js";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const SUPPORT = new URL("./support/", import.meta.url);
const CONTRACT = new URL("../contracts/tiresias-enterprise-approval/", import.meta.url);
const SRC = readFileSync(new URL("approval-channel-fixture.js", SUPPORT), "utf8");
const TEST_FILE = fileURLToPath(new URL("approval-channel.test.js", import.meta.url));

const FAULTS = [
  ["credential check removed", "if (!opts.credential || init", "if (false && init"],
  ["a channel with no credential accepts Bearer undefined", "!opts.credential || ", ""],
  ["a short signing key signs", "signingKey?.length >= 32", "true"],
  ["a signing key of few distinct characters signs", "new Set(signingKey).size < 10", "false"],
  ["wrong credential answered 200", "{ status: 403 }", "{ status: 200 }"],
  ["schema validation skipped", "if (errs.length)", "if (false)"],
  ["a repeated nonce gets a new approval id", "byNonce.get(body.proposal_nonce)", "undefined"],
  ["every proposal folded into one approval id", "byNonce.get(body.proposal_nonce)", "byNonce.values().next().value"],
  ["decide signs a tool without its arguments", "tool: p.tool", "tool: { name: p.tool.name }"],
  ["decide signs for the entity, not the acting employee", "p.acting_as", "p.entity_id"],
  ["decide accepts an unknown approval id", "byId.get(approvalId);", "byId.get(approvalId) ?? proposals[0];"],
  ["signer leaves acting_as out of the signed input", "acting_as, ts });\n  const", "ts });\n  const"],
  ["non-200 mode records the proposal", 'mode === "non200"', 'mode === "non200" && requests.length > 1'],
].map(([name, from, to]) => ({ name, from, to }));

// T1.16a1b: one fault per fail-closed check. `red` is the test that must fail, by name. A fault in
// jschema.js reaches only the fixture's copy; the test file keeps the real checker.
const AUTH_LINE = "    if (!opts.credential || init", OWN = "Object.hasOwn(props, k)";
const AUTH_FIRST = "the credential is checked before the body is parsed", NOT_JSON = "a body that is not JSON is refused with 400";
const DECISION = "an invalid decision is never signed", TS = "ts is never signed", EXTRA = "a proposal that breaks the schema is refused with 400";
FAULTS.push(...[
  ["the body is parsed before the credential check", AUTH_FIRST, AUTH_LINE, "    JSON.parse(init.body);\n" + AUTH_LINE],
  ["invalid JSON is refused before the credential check", AUTH_FIRST, AUTH_LINE,
    '    try { JSON.parse(init.body); } catch { return Response.json({ contract: CONTRACT, error: "invalid_tool" }, { status: 400 }); }\n' + AUTH_LINE],
  ["invalid JSON throws", NOT_JSON, "catch { return Response.json(", "catch (e) { throw e; return Response.json("],
  ["invalid JSON answered 200", NOT_JSON, 'error: "invalid_tool" }, { status: 400 }', 'error: "invalid_tool" }, { status: 200 }'],
  ["an invalid decision is signed", DECISION, 'decision !== "approve" && decision !== "deny"', "false"],
  ["any ts is signed", TS, "!Number.isSafeInteger(ts)", "false"],
  ["an unsafe integer ts is signed", TS, "Number.isSafeInteger(ts)", "Number.isInteger(ts)"],
  ["an own constructor extra is accepted", EXTRA, OWN, `(${OWN} || k === "constructor")`, "jschema.js"],
  ["an own toString extra is accepted", EXTRA, OWN, `(${OWN} || k === "toString")`, "jschema.js"],
].map(([name, red, from, to, file]) => ({ name, red, from, to, file })));

/** `src` with `fault` planted at its one anchor. */
function plant(src, fault) {
  expect(src.split(fault.from).length - 1, fault.name).toBe(1);
  return src.replace(fault.from, () => fault.to);
}

/** A copy of the fixture, with its relative imports made absolute, after `fault` (or none). */
function copyWith(dir, fault) {
  let src = SRC, checker = new URL("jschema.js", SUPPORT).href;
  if (fault?.file) {
    const copy = join(dir, "jschema-" + Math.random().toString(16).slice(2) + ".mjs");
    writeFileSync(copy, plant(readFileSync(new URL(fault.file, SUPPORT), "utf8"), fault), "utf8");
    checker = pathToFileURL(copy).href;
  } else if (fault) src = plant(src, fault);
  const rel = [['"./jschema.js"', JSON.stringify(checker)],
    ['new URL("../../contracts/tiresias-enterprise-approval/", import.meta.url)',
      `new URL(${JSON.stringify(CONTRACT.href)})`]];
  for (const [a, b] of rel) {
    expect(src.split(a).length - 1, `fixture import ${a}`).toBe(1);
    src = src.replace(a, () => b);
  }
  const file = join(dir, Math.random().toString(16).slice(2) + ".mjs");
  writeFileSync(file, src, "utf8");
  return pathToFileURL(file).href;
}

/** Runs the tests of `file` matching `pattern` with `env` added: exit status (null on timeout), tap counts, output. */
function run(file, pattern, env) {
  env = { ...process.env, ...env };
  for (const k of ["NODE_TEST_CONTEXT", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=${pattern}`, file], { env, encoding: "utf8", timeout: 240_000 });
  const out = r.stdout || "", n = k => Number(out.match(new RegExp(`^# ${k} (\\d+)$`, "m"))?.[1] ?? NaN);
  return { status: r.status, pass: n("pass"), fail: n("fail"), out };
}
const fixtureRun = url => run(TEST_FILE, ".", { APPROVAL_FIXTURE_UNDER_TEST: url });

describe("T1.16a1: planted faults in the approval channel fixture turn its tests red", () => {
  const dir = mkdtempSync(join(tmpdir(), "approval-mutants-"));
  it("an unmutated copy passes", () => {
    expect(fixtureRun(copyWith(dir, null)).status).toBe(0);
  }, 90_000);
  for (const f of FAULTS)
    it(`planted fault: ${f.name}`, () => {
      const r = fixtureRun(copyWith(dir, f));
      // pass >= 1: a copy that does not load fails every test and would prove nothing.
      expect(r.status === 1 && r.pass >= 1, r.out).toBe(true);
      if (f.red) expect(r.out.split("\n").some(l => /^\s*not ok /.test(l) && l.includes(f.red)), r.out).toBe(true);
    }, 90_000);
  it("clean up", () => { rmSync(dir, { recursive: true, force: true }); });
});

// Faults in the pin (review at 6b3159662164). "rehash" (last field) re-pins the sha256.
const FILES = ["PIN.json", "v1/schema.json", "v1/golden.json"];
const CH = "approval-channel.test.js", GAPS = "approval-review-gaps.test.js", MSG = "every signed case pins its signing input";
const GOLD = "v1/golden.json", R = String.raw, ANC = "PIN.source_commit is an ancestor of HEAD";
const pinned = JSON.parse(readFileSync(new URL("PIN.json", CONTRACT))).source_commit;
const PIN_FAULTS = [
  ["a signed_message names another employee", GOLD, CH, MSG, R`"signed_message": "{\"acting_as\":\"agent-008\"`, R`"signed_message": "{\"acting_as\":\"agent-007\"`, true],
  ["a signed_message carries the wrong decision", GOLD, CH, MSG, R`\"decision\":\"deny\"`, R`\"decision\":\"approve\"`, true],
  ["a signed_message is not canonical", GOLD, CH, MSG, R`{\"arguments\":{\"query\":\"different\"},\"name\":\"soul.memory_search\"}`,
    R`{\"name\":\"soul.memory_search\",\"arguments\":{\"query\":\"different\"}}`, true],
  ["a tampered contract byte", "v1/schema.json", CH, "each vendored contract file hashes to the PIN", '"title": "tiresias.enterprise.approval/v1"', '"title": "tiresias.enterprise.approval/v2"'],
  ["a proposal may omit acting_as", "v1/schema.json", CH, "a proposal that breaks the schema", '"agent",\n        "acting_as",', '"agent",', true],
  ["server_side.verified set to true", "PIN.json", GAPS, "PIN.json pins the contract", '"verified": false', '"verified": true'],
  ["source_commit is not an ancestor of HEAD", "PIN.json", GAPS, ANC, pinned, "0123456789abcdef".repeat(2) + "01234567"],
  // 961acfa is on main, one commit before the contract files: only the `git show` of each file catches it.
  ["source_commit is an ancestor without the vendored bytes", "PIN.json", GAPS, ANC, pinned, "961acfa450914edbc5f147cd24c095652ec09410"],
  // Changed bytes with a new sha256 and the old source_commit: only the hash of the `git show` bytes catches it.
  ["contract bytes changed and rehashed, source_commit left behind", "v1/schema.json", GAPS, ANC, '"title": "tiresias.enterprise.approval/v1"', '"title": "tiresias.enterprise.approval/v2"', true],
].map(([name, file, test, pattern, from, to, rehash]) => ({ name, file, test, pattern, from, to, rehash }));
// A dropped PIN.files entry leaves the hash loops less to check, so only the exact key list in each
// of the three tests that read PIN.files can catch it: remove one list and its two faults here go red.
for (const [test, pattern] of [[CH, "each vendored contract file hashes to the PIN"], [GAPS, "PIN.json pins the contract"], [GAPS, ANC]])
  for (const drop of ["v1/schema.json", GOLD])
    PIN_FAULTS.push({ name: `PIN.files without ${drop}: ${pattern}`, test, pattern, drop });

/** URL of a copy of the contract files after `fault` (or none). */
function contractCopy(dir, fault) {
  const out = join(dir, "contract-" + Math.random().toString(16).slice(2));
  mkdirSync(join(out, "v1"), { recursive: true });
  const text = Object.fromEntries(FILES.map(f => [f, readFileSync(new URL(f, CONTRACT), "utf8")]));
  if (fault?.drop) {
    const pin = JSON.parse(text["PIN.json"]);
    expect(Object.hasOwn(pin.files, fault.drop), fault.name).toBe(true);
    delete pin.files[fault.drop];
    text["PIN.json"] = JSON.stringify(pin, null, 2);
  } else if (fault) {
    expect(text[fault.file].split(fault.from).length - 1, fault.name).toBe(1);
    text[fault.file] = text[fault.file].replace(fault.from, () => fault.to);
    if (fault.rehash) {
      const pin = JSON.parse(text["PIN.json"]);
      pin.files[fault.file].sha256 = createHash("sha256").update(text[fault.file], "utf8").digest("hex");
      text["PIN.json"] = JSON.stringify(pin, null, 2);
    }
  }
  for (const f of FILES) writeFileSync(join(out, f), text[f], "utf8");
  return pathToFileURL(out).href + "/";
}

const runPin = (file, pattern, url) => run(fileURLToPath(new URL(file, import.meta.url)), pattern, { APPROVAL_CONTRACT_UNDER_TEST: url });

describe("T1.16a1: planted faults in the contract pin turn its tests red", () => {
  const dir = mkdtempSync(join(tmpdir(), "approval-pin-mutants-"));
  for (const { test, pattern } of new Map(PIN_FAULTS.map(f => [f.pattern, f])).values())
    it(`an unmutated copy passes: ${test} "${pattern}"`, () => {
      const r = runPin(test, pattern, contractCopy(dir, null));
      expect(r.status === 0 && r.fail === 0 && r.pass >= 1, r.out).toBe(true);
    }, 300_000);
  for (const f of PIN_FAULTS)
    it(`planted pin fault: ${f.name}`, () => {
      const r = runPin(f.test, f.pattern, contractCopy(dir, f));
      expect(r.status === 1 && r.fail >= 1, r.out).toBe(true);
    }, 300_000);
  it("clean up", () => { rmSync(dir, { recursive: true, force: true }); });
});

// Review at 9ab87090b4c2: with no history the ancestry test must FAIL for that reason, never skip.
const GAPS_SRC = readFileSync(new URL(GAPS, import.meta.url), "utf8");
const THROW = "if (noHistory) throw new Error(noHistory);";
const NH_FAULTS = [
  ["a history-less checkout skips the test", "copy", THROW, "if (noHistory) return;"],
  ["the no-history throw removed", "copy", THROW, ""],
  ["a failed fetch of main is not detected", "copy", 'noHistory = "not', 'noHistory = false && "not'],
  ["a shallow checkout is not detected", "shallow", "if (isShallow()) noHistory =", "if (false) noHistory ="],
];

// GIT_ALLOW_PROTOCOL=file refuses the https fetch, so these run the same with and without a network.
/** True when the ancestry test of `src` fails for lack of history in a new `kind` checkout. */
function failsForNoHistory(base, kind, src) {
  const root = join(base, kind + Math.random().toString(16).slice(2)), t = join(root, "test");
  mkdirSync(t, { recursive: true });
  if (kind === "shallow") { // one commit cut off by .git/shallow, as `clone --depth 1` leaves it; no origin
    const g = (...a) => spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", timeout: 60_000 });
    g("init", "-q"); g("commit", "-q", "--allow-empty", "--no-verify", "-m", "d1");
    writeFileSync(join(root, ".git", "shallow"), g("rev-parse", "HEAD").stdout);
    expect(g("rev-parse", "--is-shallow-repository").stdout.trim()).toBe("true");
  }
  writeFileSync(join(t, GAPS), src);
  writeFileSync(join(t, "expect.js"), readFileSync(new URL("expect.js", import.meta.url)));
  const r = run(join(t, GAPS), ANC, { APPROVAL_CONTRACT_UNDER_TEST: contractCopy(base, null), GIT_CEILING_DIRECTORIES: base, GIT_ALLOW_PROTOCOL: "file" });
  return r.status === 1 && r.fail >= 1 && r.out.includes("no history to check the pin against");
}

describe("T1.16a1: a checkout without history fails the pin ancestry test, never skips it", () => {
  const base = mkdtempSync(join(tmpdir(), "approval-nohistory-"));
  for (const kind of ["copy", "shallow"])
    it(`the ancestry test fails in a ${kind} without history`, () => expect(failsForNoHistory(base, kind, GAPS_SRC)).toBe(true), 300_000);
  for (const [name, kind, from, to] of NH_FAULTS)
    it(`planted no-history fault: ${name}`, () => {
      expect(GAPS_SRC.split(from).length - 1, name).toBe(1);
      expect(failsForNoHistory(base, kind, GAPS_SRC.replace(from, () => to))).toBe(false);
    }, 300_000);
  it("clean up", () => { rmSync(base, { recursive: true, force: true }); });
});

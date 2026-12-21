// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16a1 planted faults (review of PR #23 at 170ceaed0a4e). The fixture lives under test/, so the
// runner's mutation check has nothing to mutate; this file plants faults itself. For each, a copy of
// the fixture with that fault (APPROVAL_FIXTURE_UNDER_TEST) must make approval-channel.test.js FAIL,
// after an unmutated copy PASSES.

import { describe, it, expect } from "./expect.js";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const SUPPORT = new URL("./support/", import.meta.url);
const SRC = readFileSync(new URL("approval-channel-fixture.js", SUPPORT), "utf8");
const TEST_FILE = fileURLToPath(new URL("approval-channel.test.js", import.meta.url));

const FAULTS = [
  { name: "credential check removed", from: "if (init.headers?.authorization !== `Bearer ${opts.credential}`)", to: "if (false)" },
  { name: "wrong credential answered 200", from: 'error: "invalid_credential" }, { status: 403 }', to: 'error: "invalid_credential" }, { status: 200 }' },
  { name: "schema validation skipped", from: 'const errs = validate(APPROVAL_SCHEMA, { $ref: "#/$defs/proposal_request" }, body);', to: "const errs = [];" },
  { name: "a repeated nonce gets a new approval id", from: "let approvalId = byNonce.get(body.proposal_nonce);", to: "let approvalId = undefined;" },
  { name: "every proposal folded into one approval id", from: "let approvalId = byNonce.get(body.proposal_nonce);", to: "let approvalId = byNonce.values().next().value;" },
  { name: "decide signs a tool without its arguments", from: "tool: p.tool, entity_id: p.entity_id", to: "tool: { name: p.tool.name }, entity_id: p.entity_id" },
  { name: "decide signs for the entity, not the acting employee", from: "acting_as: p.acting_as, ts", to: "acting_as: p.entity_id, ts" },
  { name: "decide accepts an unknown approval id", from: 'if (!p) throw new Error("no such proposal: " + approvalId);', to: 'if (!p) return channelSign(opts.signingKey, { approval_id: approvalId, decision, tool: { name: "x" }, entity_id: "x", acting_as: "x", ts });' },
  { name: "signer leaves acting_as out of the signed input", from: 'const msg = canon({ kind: "nhe-relay/approval", v: 1, approval_id, decision, tool, entity_id, acting_as, ts });', to: 'const msg = canon({ kind: "nhe-relay/approval", v: 1, approval_id, decision, tool, entity_id, ts });' },
  { name: "non-200 mode records the proposal", from: 'if (mode === "non200")', to: 'if (mode === "non200" && requests.length > 1)' },
];

/** A copy of the fixture, with its relative imports made absolute, after `fault` (or none). */
function copyWith(dir, fault) {
  let src = SRC;
  if (fault) {
    expect(src.split(fault.from).length - 1, `planted fault "${fault.name}" must match the fixture once`).toBe(1);
    src = src.replace(fault.from, () => fault.to);
  }
  const rel = [['"./jschema.js"', JSON.stringify(new URL("jschema.js", SUPPORT).href)],
    ['new URL("../../contracts/tiresias-enterprise-approval/", import.meta.url)',
      `new URL(${JSON.stringify(new URL("../contracts/tiresias-enterprise-approval/", import.meta.url).href)})`]];
  for (const [a, b] of rel) {
    expect(src.split(a).length - 1, `fixture import ${a}`).toBe(1);
    src = src.replace(a, () => b);
  }
  const file = join(dir, (fault ? "mutant" : "control") + "-" + Math.random().toString(16).slice(2) + ".mjs");
  writeFileSync(file, src, "utf8");
  return pathToFileURL(file).href;
}

/** Runs approval-channel.test.js against the fixture copy; returns the exit status (null when it timed out or did not start). */
function runAgainst(url) {
  const env = { ...process.env, APPROVAL_FIXTURE_UNDER_TEST: url };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=dot", TEST_FILE], { env, encoding: "utf8", timeout: 60_000 });
  return r.status;
}

describe("T1.16a1: planted faults in the approval channel fixture turn its tests red", () => {
  const dir = mkdtempSync(join(tmpdir(), "approval-mutants-"));
  it("an unmutated copy passes", () => {
    expect(runAgainst(copyWith(dir, null))).toBe(0);
  }, 90_000);
  for (const f of FAULTS)
    it(`planted fault: ${f.name}`, () => {
      // 1 is node --test's "a test failed"; a timeout or a run that could not start is not a kill.
      expect(runAgainst(copyWith(dir, f)), `approval-channel.test.js did not fail with "${f.name}"`).toBe(1);
    }, 90_000);
  it("clean up", () => { rmSync(dir, { recursive: true, force: true }); });
});

// Review of PR #23 at 6b3159662164: faults in the pin. The named test must PASS on a clean copy of
// the contract files and FAIL on a copy with the fault. "rehash" (last field) re-pins the sha256.
const CONTRACT = new URL("../contracts/tiresias-enterprise-approval/", import.meta.url);
const FILES = ["PIN.json", "v1/schema.json", "v1/golden.json"];
const CH = "approval-channel.test.js", GAPS = "approval-review-gaps.test.js", MSG = "every signed case pins its signing input";
const GOLD = "v1/golden.json", R = String.raw;
const pinned = JSON.parse(readFileSync(new URL("PIN.json", CONTRACT))).source_commit;
const PIN_FAULTS = [
  ["a signed_message names another employee", GOLD, CH, MSG, R`"signed_message": "{\"acting_as\":\"agent-008\"`, R`"signed_message": "{\"acting_as\":\"agent-007\"`, true],
  ["a signed_message carries the wrong decision", GOLD, CH, MSG, R`\"decision\":\"deny\"`, R`\"decision\":\"approve\"`, true],
  ["a signed_message is not canonical", GOLD, CH, MSG, R`{\"arguments\":{\"query\":\"different\"},\"name\":\"soul.memory_search\"}`,
    R`{\"name\":\"soul.memory_search\",\"arguments\":{\"query\":\"different\"}}`, true],
  ["a tampered contract byte", "v1/schema.json", CH, "each vendored contract file hashes to the PIN", '"title": "tiresias.enterprise.approval/v1"', '"title": "tiresias.enterprise.approval/v2"'],
  ["server_side.verified set to true", "PIN.json", GAPS, "PIN.json pins the contract", '"verified": false', '"verified": true'],
  ["source_commit is not an ancestor of HEAD", "PIN.json", GAPS, "PIN.source_commit is an ancestor of HEAD", pinned, "0123456789abcdef".repeat(2) + "01234567"],
  // 170ceae is an ancestor of HEAD, but its schema.json predates the stricter error schema: only the
  // `git show` byte comparison against source_commit can catch it.
  ["source_commit is an ancestor that does not hold the vendored bytes", "PIN.json", GAPS, "PIN.source_commit is an ancestor of HEAD", pinned, "170ceaed0a4e15b2470e46c32023eccb547ddfc0"],
].map(([name, file, test, pattern, from, to, rehash]) => ({ name, file, test, pattern, from, to, rehash }));

/** URL of a copy of the contract files after `fault` (or none). */
function contractCopy(dir, fault) {
  const out = join(dir, "contract-" + Math.random().toString(16).slice(2));
  mkdirSync(join(out, "v1"), { recursive: true });
  const text = Object.fromEntries(FILES.map(f => [f, readFileSync(new URL(f, CONTRACT), "utf8")]));
  if (fault) {
    expect(text[fault.file].split(fault.from).length - 1, `planted fault "${fault.name}" must match once`).toBe(1);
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

/** Runs the tests matching `pattern` in `file` against the copy. */
function runPin(file, pattern, url) {
  const env = { ...process.env, APPROVAL_CONTRACT_UNDER_TEST: url };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=${pattern}`,
    fileURLToPath(new URL(file, import.meta.url))], { env, encoding: "utf8", timeout: 240_000 });
  const n = k => Number((r.stdout || "").match(new RegExp(`^# ${k} (\\d+)$`, "m"))?.[1] ?? NaN);
  return { status: r.status, pass: n("pass"), fail: n("fail") };
}

describe("T1.16a1: planted faults in the contract pin turn its tests red", () => {
  const dir = mkdtempSync(join(tmpdir(), "approval-pin-mutants-"));
  for (const { test, pattern } of new Map(PIN_FAULTS.map(f => [f.pattern, f])).values())
    it(`an unmutated copy passes: ${test} "${pattern}"`, () => {
      const r = runPin(test, pattern, contractCopy(dir, null));
      expect(r.status === 0 && r.fail === 0 && r.pass >= 1, JSON.stringify(r)).toBe(true);
    }, 300_000);
  for (const f of PIN_FAULTS)
    it(`planted pin fault: ${f.name}`, () => {
      const r = runPin(f.test, f.pattern, contractCopy(dir, f));
      expect(r.status === 1 && r.fail >= 1, `${f.test} "${f.pattern}" did not fail: ${JSON.stringify(r)}`).toBe(true);
    }, 300_000);
  it("clean up", () => { rmSync(dir, { recursive: true, force: true }); });
});

// Review of PR #23 at 9ab87090b4c2: a checkout without history must FAIL the ancestry test, never skip
// it, and fail because it has no history. Two such checkouts: a copy outside git, and a depth-1 clone
// with no origin to fetch the rest from. Each planted fault in the test file must break that.
const GAPS_SRC = readFileSync(new URL(GAPS, import.meta.url), "utf8");
const EXPECT_SRC = readFileSync(new URL("expect.js", import.meta.url), "utf8");
const ANCESTRY = "PIN.source_commit is an ancestor of HEAD", NO_HISTORY = "no history to check the pin against";

/** A checkout root under `base` with no history to check the pin against: "copy" (no git) or "shallow". */
function historyless(base, kind) {
  const root = join(base, kind + "-" + Math.random().toString(16).slice(2));
  if (kind === "shallow") {
    // A depth-1 checkout with no origin, made without a transport: one commit whose parent history is
    // cut off by .git/shallow, the same marker `git clone --depth 1` leaves.
    const g = (...a) => spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", timeout: 120_000 });
    mkdirSync(root, { recursive: true });
    for (const a of [["init", "--quiet"], ["commit", "--quiet", "--allow-empty", "--no-verify", "-m", "depth 1"]])
      expect(g(...a).status, "git " + a[0]).toBe(0);
    writeFileSync(join(root, ".git", "shallow"), g("rev-parse", "HEAD").stdout, "utf8");
    expect(g("rev-parse", "--is-shallow-repository").stdout.trim()).toBe("true");
  }
  mkdirSync(join(root, "test"), { recursive: true });
  return root;
}

/** Runs the ancestry test of `src` (the gaps test, maybe with a fault) in `root`; true when it failed for lack of history. */
function failsForNoHistory(base, root, src) {
  writeFileSync(join(root, "test", GAPS), src, "utf8");
  writeFileSync(join(root, "test", "expect.js"), EXPECT_SRC, "utf8");
  // The ceiling keeps git from finding a repository above the temp dir.
  const env = { ...process.env, APPROVAL_CONTRACT_UNDER_TEST: contractCopy(base, null), GIT_CEILING_DIRECTORIES: base };
  for (const k of ["NODE_TEST_CONTEXT", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[k];
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=${ANCESTRY}`,
    join(root, "test", GAPS)], { env, encoding: "utf8", timeout: 240_000 });
  const fail = Number((r.stdout || "").match(/^# fail (\d+)$/m)?.[1] ?? NaN);
  return r.status === 1 && fail >= 1 && (r.stdout || "").includes(NO_HISTORY);
}

const NO_HISTORY_FAULTS = [
  ["a history-less checkout skips the test", "copy", "if (noHistory) throw new Error(noHistory);", "if (noHistory) return;"],
  ["the no-history throw removed", "copy", "if (noHistory) throw new Error(noHistory);", ""],
  ["a copy outside git is not detected", "copy", 'noHistory = "not a git checkout: no history to check the pin against";', "noHistory = false;"],
  ["an unfetchable shallow clone is not detected", "shallow", "if (isShallow()) noHistory =", "if (false) noHistory ="],
].map(([name, kind, from, to]) => ({ name, kind, from, to }));

describe("T1.16a1: a checkout without history fails the pin ancestry test, never skips it", () => {
  const base = mkdtempSync(join(tmpdir(), "approval-nohistory-"));
  for (const kind of ["copy", "shallow"])
    it(`the unmutated ancestry test fails in a ${kind} without history`, () => {
      expect(failsForNoHistory(base, historyless(base, kind), GAPS_SRC), `${kind}: ${ANCESTRY} did not fail for lack of history`).toBe(true);
    }, 300_000);
  for (const f of NO_HISTORY_FAULTS)
    it(`planted no-history fault: ${f.name}`, () => {
      expect(GAPS_SRC.split(f.from).length - 1, `planted fault "${f.name}" must match once`).toBe(1);
      const src = GAPS_SRC.replace(f.from, () => f.to);
      expect(failsForNoHistory(base, historyless(base, f.kind), src), `"${f.name}" still failed for lack of history`).toBe(false);
    }, 300_000);
  it("clean up", () => { rmSync(base, { recursive: true, force: true }); });
});

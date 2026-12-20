// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16a1 planted faults (review of PR #23 at 170ceaed0a4e): the approval channel fixture is the
// contract's reference implementation and lives under test/, so the runner's own mutation check
// has no non-test code to plant faults in. This file plants them itself: for each fault below it
// writes a copy of the fixture with that one fault, runs test/approval-channel.test.js against
// the copy (APPROVAL_FIXTURE_UNDER_TEST) and requires it to FAIL. An unmutated copy made the same
// way must PASS first, so a copy that is broken by the copying itself kills nothing.

import { describe, it, expect } from "./expect.js";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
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

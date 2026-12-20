// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16 security review (PR #12 at 6a39dcdf8d69), gaps the reviewer named:
//   3. the contract was proven only against the relay's own fixture, with no check a live
//      approval channel can be held to (signing input bytes, proposal_nonce idempotency);

import { describe, it, expect } from "./expect.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { it as nodeIt } from "node:test";

const DIR = new URL("../contracts/tiresias-enterprise-approval/", import.meta.url);
const PIN = JSON.parse(readFileSync(new URL("PIN.json", DIR)));

describe("T1.16a: the approval contract pin", () => {
  it("PIN.json pins the contract to a real path and commit and says the server side is not yet proven", () => {
    expect(/^[0-9a-f]{40}$/.test(PIN.source_commit)).toBe(true);
    for (const [rel, meta] of Object.entries(PIN.files)) {
      expect(meta.source_path).toBe("contracts/tiresias-enterprise-approval/" + rel);
      expect(createHash("sha256").update(readFileSync(new URL(rel, DIR))).digest("hex")).toBe(meta.sha256);
    }
    expect(PIN.server_side.repo).toBe("salucallc/tiresias-zt");
    expect(PIN.server_side.checked_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(PIN.server_side.verified).toBe(false);
    expect(PIN.server_side.check).toContain("tools/approval-conformance.mjs");
  });
});

// The pin must name a commit that stays reachable from main: an ancestor of HEAD that holds the
// vendored files byte for byte. A commit only on an unmerged branch (PR 12's b1c396f) fails here.
// Needs the git history. A shallow clone (the shared merge gate checks out with depth 1) first
// fetches the full history from origin; a copy where that cannot be done (no .git, no network,
// or the fetch leaves it shallow) fails with the reason.
const ROOT = new URL("..", import.meta.url);
const git = (...a) => execFileSync("git", a, { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"], timeout: 180_000 });
const isShallow = () => git("rev-parse", "--is-shallow-repository").toString().trim() !== "false";
let noHistory = false;
try {
  if (isShallow()) {
    try { git("fetch", "--quiet", "--no-tags", "--unshallow", "origin"); } catch { /* judged below */ }
    if (isShallow()) noHistory = "shallow clone and the full history could not be fetched from origin: no history to check the pin against";
  }
} catch {
  noHistory = "not a git checkout: no history to check the pin against";
}

describe("T1.16a: the approval contract pin stays reachable from main", () => {
  nodeIt("PIN.source_commit is an ancestor of HEAD and holds the vendored files byte for byte", () => {
    // The pin must name a commit that stays reachable from main: an ancestor of HEAD that holds the
    // vendored files byte for byte. A copy without git history (no .git, or a shallow clone whose
    // history cannot be fetched) FAILS here, not skips: the pin is not enforced if it cannot be
    // checked, and "cannot tell is never a pass". Worker CI checks out with fetch-depth: 0; the
    // shared merge gate checks out with depth 1, so the block above fetches the rest first.
    if (noHistory) throw new Error(noHistory);
    let ancestor = true;
    try { git("merge-base", "--is-ancestor", PIN.source_commit, "HEAD"); } catch { ancestor = false; }
    expect(ancestor, `${PIN.source_commit} is not an ancestor of HEAD`).toBe(true);
    for (const meta of Object.values(PIN.files)) {
      const atPin = git("show", `${PIN.source_commit}:${meta.source_path}`);
      expect(createHash("sha256").update(atPin).digest("hex"), meta.source_path).toBe(meta.sha256);
    }
  });
});
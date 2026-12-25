// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16: the approval contract pin is real and stays reachable from main.

import { describe, it, expect } from "./expect.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { it as nodeIt } from "node:test";

const DIR = process.env.APPROVAL_CONTRACT_UNDER_TEST
  ? new URL(process.env.APPROVAL_CONTRACT_UNDER_TEST)
  : new URL("../contracts/tiresias-enterprise-approval/", import.meta.url);
const PIN = JSON.parse(readFileSync(new URL("PIN.json", DIR)));

describe("T1.16a: the approval contract pin", () => {
  it("PIN.json pins the contract to a real path and commit and says the server side is not yet proven", () => {
    expect(/^[0-9a-f]{40}$/.test(PIN.source_commit)).toBe(true);
    expect(Object.keys(PIN.files).sort()).toEqual(["v1/golden.json", "v1/schema.json"]);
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
    // A copy without history FAILS, never skips: "cannot tell is never a pass". The merge gate checks
    // out with depth 1, so the block above fetches the rest first.
    if (noHistory) throw new Error(noHistory);
    let ancestor = true;
    try { git("merge-base", "--is-ancestor", PIN.source_commit, "HEAD"); } catch { ancestor = false; }
    expect(ancestor, `${PIN.source_commit} is not an ancestor of HEAD`).toBe(true);
    expect(Object.keys(PIN.files).sort()).toEqual(["v1/golden.json", "v1/schema.json"]);
    for (const meta of Object.values(PIN.files)) {
      const atPin = git("show", `${PIN.source_commit}:${meta.source_path}`);
      expect(createHash("sha256").update(atPin).digest("hex"), meta.source_path).toBe(meta.sha256);
    }
  });
});

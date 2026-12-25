// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16a2: a copy without .git is judged against main. A git bundle stands in for the public
// repository (url.insteadOf), so each case says exactly what main holds and needs no network and no shell.

import { describe, it, expect } from "./expect.js";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const GAPS = "approval-review-gaps.test.js", ANC = "PIN.source_commit is an ancestor of HEAD";
const CONTRACT = fileURLToPath(new URL("../contracts/tiresias-enterprise-approval/", import.meta.url));
const GAPS_SRC = readFileSync(new URL(GAPS, import.meta.url), "utf8");

/** Runs the ancestry test of `file` with `env` added: exit status, tap counts, output. */
function run(file, env) {
  env = { ...process.env, ...env };
  for (const k of ["NODE_TEST_CONTEXT", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
  const r = spawnSync(process.execPath, ["--test-reporter=tap", `--test-name-pattern=${ANC}`, file], { env, encoding: "utf8", timeout: 240_000 });
  const out = r.stdout || "", n = k => Number(out.match(new RegExp(`^# ${k} (\\d+)$`, "m"))?.[1] ?? NaN);
  return { status: r.status, pass: n("pass"), fail: n("fail"), out };
}

const MAIN_FAULTS = [
  ["the ancestor check is skipped", "side", "ancestor = false; }", "}"],
  ["every branch is fetched and any of them counts", "side", ["`+${tip}:${tip}`", '"+refs/heads/*:refs/heads/*"'], ["PIN.source_commit, tip)", 'PIN.source_commit, "refs/heads/side")']],
  ["the bytes at the pin are not compared", "bytes", 'expect(createHash("sha256").update(atPin).digest("hex"), meta.source_path).toBe(meta.sha256);', ""],
];

/** Runs the ancestry test of `src` in a copy without .git. main holds the pin ("main"), only another branch does ("side"), or main holds other bytes at the pin ("bytes"). */
function runAgainstMain(base, kind, src) {
  const root = mkdtempSync(join(base, "main-")), origin = join(root, "origin"), t = join(root, "copy", "test");
  const g = (...a) => {
    const r = spawnSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...a], { encoding: "utf8", timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };
  const contract = join(root, "contract"), held = join(origin, "contracts", "tiresias-enterprise-approval", "v1");
  mkdirSync(held, { recursive: true });
  g("init", "-q", "-b", "main");
  g("commit", "-q", "--allow-empty", "--no-verify", "-m", "base");
  if (kind === "side") g("checkout", "-q", "-b", "side");
  for (const f of ["schema.json", "golden.json"])
    writeFileSync(join(held, f), readFileSync(join(CONTRACT, "v1", f), "utf8") + (kind === "bytes" ? "\n" : ""));
  g("add", "."); g("commit", "-q", "--no-verify", "-m", "contract");
  cpSync(CONTRACT, contract, { recursive: true });
  const pin = JSON.parse(readFileSync(join(contract, "PIN.json"), "utf8"));
  pin.source_commit = g("rev-parse", "HEAD");
  writeFileSync(join(contract, "PIN.json"), JSON.stringify(pin));
  const bundle = join(root, "origin.bundle").replaceAll("\\", "/"), n = Number(process.env.GIT_CONFIG_COUNT || 0);
  g("bundle", "create", "-q", bundle, "--branches");
  mkdirSync(t, { recursive: true });
  writeFileSync(join(t, GAPS), src);
  writeFileSync(join(t, "expect.js"), readFileSync(new URL("expect.js", import.meta.url)));
  return run(join(t, GAPS), { APPROVAL_CONTRACT_UNDER_TEST: pathToFileURL(contract).href + "/", GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: `url.${bundle}.insteadOf`, [`GIT_CONFIG_VALUE_${n}`]: "https://github.com/saluca-labs/nhe-relay.git" });
}

describe("T1.16a2: a copy without .git checks the pin against main", () => {
  const base = mkdtempSync(join(tmpdir(), "approval-main-"));
  for (const [kind, ok] of [["main", true], ["side", false], ["bytes", false]])
    it(`the ancestry test ${ok ? "passes" : "fails"}: ${kind}`, () => {
      const r = runAgainstMain(base, kind, GAPS_SRC);
      expect(r.status === (ok ? 0 : 1) && (ok ? r.pass : r.fail) === 1 && !r.out.includes("no history to check"), r.out).toBe(true);
    }, 300_000);
  for (const [name, kind, from, to] of MAIN_FAULTS)
    it(`planted main fault: ${name}`, () => {
      const pairs = Array.isArray(from) ? [from, to] : [[from, to]];
      let src = GAPS_SRC;
      for (const [a, b] of pairs) {
        expect(src.split(a).length - 1, name).toBe(1);
        src = src.replace(a, () => b);
      }
      // The fault makes the test pass where it must fail, so the "fails" case above would go red.
      const r = runAgainstMain(base, kind, src);
      expect(r.status === 0 && r.pass === 1, r.out).toBe(true);
    }, 300_000);
  it("clean up", () => { rmSync(base, { recursive: true, force: true }); });
});

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// tools/guard-mutations.mjs is the C5 mutation guard: each MUTANTS entry removes one guard and
// expects the suite to fail. An entry whose `from` text no longer occurs (or occurs twice, so
// the wrong copy is mutated) silently stops guarding anything. These tests hold every entry to
// its shape, and run the guard itself over a tiny fixture to prove it reports a surviving
// mutant (non-zero) and does not report a killed one.

import { describe, it, expect } from "./expect.js";
import { readFileSync, writeFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MUTANTS, pattern, countMatches, applyMutant, runGuard } from "../tools/guard-mutations.mjs";

const ROOT = new URL("../", import.meta.url);

describe("guard-mutations: every MUTANTS entry still guards something", () => {
  it("has entries, including the T1.16 ones", () => {
    expect(MUTANTS.length > 0).toBe(true);
    expect(MUTANTS.filter((m) => m.name.startsWith("T1.16 ")).length >= 17).toBe(true);
  });

  it("names are unique", () => {
    const seen = new Set();
    const dup = MUTANTS.filter((m) => (seen.has(m.name) ? true : (seen.add(m.name), false))).map((m) => m.name);
    expect(dup).toEqual([]);
  });

  it("for every entry: the file exists, `from` occurs exactly once under the tool's matcher, `to` differs, and applying it changes the text", () => {
    const problems = [];
    for (const m of MUTANTS) {
      const url = new URL(m.file, ROOT);
      if (!existsSync(url)) {
        problems.push(`${m.name}: no file ${m.file}`);
        continue;
      }
      const text = readFileSync(url, "utf8");
      const n = countMatches(text, m.from);
      if (n !== 1) problems.push(`${m.name}: from occurs ${n} times in ${m.file}`);
      if (m.to === m.from) problems.push(`${m.name}: to equals from`);
      if (n > 0 && applyMutant(text, m) === text) problems.push(`${m.name}: applying it does not change ${m.file}`);
    }
    expect(problems).toEqual([]);
  });

  it("the matcher lets any whitespace run stand for any other, and nothing else", () => {
    const re = pattern("if (a)\n    return b;");
    expect(re.test("if (a) return b;")).toBe(true);
    expect(re.test("if (a)\n\treturn  b;")).toBe(true);
    expect(re.test("if (x) return b;")).toBe(false);
    expect(pattern("a.b").test("axb")).toBe(false);
  });
});

describe("guard-mutations: the guard reports survivors and only survivors", () => {
  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "nhe-relay-guard-"));
    writeFileSync(join(dir, "guard.mjs"), [
      "// note: untested text",
      "export function allow(x) {",
      "  if (x < 0) return false;",
      "  return true;",
      "}",
      ""
    ].join("\n"));
    writeFileSync(join(dir, "guard.test.mjs"), [
      'import { test } from "node:test";',
      'import assert from "node:assert";',
      'import { allow } from "./guard.mjs";',
      'test("negative is refused", () => { assert.strictEqual(allow(-1), false); });',
      ""
    ].join("\n"));
    return dir;
  }
  const killed = { name: "fixture: guard removed", file: "guard.mjs", from: "if (x < 0) return false;", to: "" };
  const survivor = { name: "fixture: comment changed", file: "guard.mjs", from: "// note: untested text", to: "// changed" };

  it("a killed mutant is not reported, a surviving one is (non-zero), and the file is restored", () => {
    const dir = fixture();
    const before = readFileSync(join(dir, "guard.mjs"), "utf8");
    const lines = [];
    expect(runGuard([killed], { cwd: dir, log: (l) => lines.push(l) })).toBe(0);
    expect(lines.join("\n")).toContain("killed       fixture: guard removed");
    lines.length = 0;
    expect(runGuard([survivor], { cwd: dir, log: (l) => lines.push(l) })).toBe(1);
    expect(lines.join("\n")).toContain("SURVIVED     fixture: comment changed");
    expect(runGuard([killed, survivor], { cwd: dir, log: () => {} })).toBe(1);
    expect(readFileSync(join(dir, "guard.mjs"), "utf8")).toBe(before);
  }, 60_000);

  it("a mutant whose guard text is not found is reported, not passed", () => {
    const dir = fixture();
    const lines = [];
    const gone = { name: "fixture: missing", file: "guard.mjs", from: "if (y > 9) return 0;", to: "" };
    expect(runGuard([gone], { cwd: dir, log: (l) => lines.push(l) })).toBe(1);
    expect(lines.join("\n")).toContain("CANNOT TELL  fixture: missing");
  });
});

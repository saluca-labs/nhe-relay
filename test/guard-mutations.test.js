// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// tools/guard-mutations.mjs is the check that the tests can fail. These tests drive its logic on a
// scratch project (one guarded function and one test of it) so a fault in the runner itself, such as
// an off-by-one in its verdict or its counts, makes a test here fail instead of passing silently.

import { describe, it, expect } from "./expect.js";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MUTANTS, pattern, killedBy, tail, runGuards } from "../tools/guard-mutations.mjs";

const TOOL = fileURLToPath(new URL("../tools/guard-mutations.mjs", import.meta.url));

const GUARDED = 'export function sign(x) {\n  // plain note\n  if (x < 0) return "neg";\n  return "pos";\n}\n';
const TEST = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { sign } from "./g.js";\ntest("negative", () => assert.equal(sign(-1), "neg"));\n';

const KILLED = { name: "scratch guard removed", file: "g.js", from: 'if (x < 0) return "neg";', to: "" };
const SURVIVES = { name: "scratch comment changed", file: "g.js", from: "// plain note", to: "// other note" };
const MISSING = { name: "scratch guard absent", file: "g.js", from: "if (x > 99) return 1;", to: "" };

function scratch() {
    const root = mkdtempSync(join(tmpdir(), "guard-mutations-"));
    writeFileSync(join(root, "package.json"), '{ "type": "module" }\n');
    writeFileSync(join(root, "g.js"), GUARDED);
    writeFileSync(join(root, "g.test.js"), TEST);
    return root;
}

function collect() {
    const lines = [];
    return { lines, log: (s) => lines.push(s) };
}

describe("guard-mutations run logic", () => {
    it("reports a killed mutant, all mutants killed, exit 0, and restores the file", () => {
        const root = scratch();
        try {
            const { lines, log } = collect();
            expect(runGuards([KILLED, SURVIVES, MISSING], "guard removed", root, log)).toBe(0);
            expect(lines).toEqual(["killed       scratch guard removed: 1 test(s) failed", "all 1 mutants killed"]);
            expect(readFileSync(join(root, "g.js"), "utf8")).toBe(GUARDED);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 60000);

    it("counts a survivor and a guard it cannot find, exit 1, and restores the file", () => {
        const root = scratch();
        try {
            const { lines, log } = collect();
            expect(runGuards([KILLED, SURVIVES, MISSING], undefined, root, log)).toBe(1);
            expect(lines[0]).toBe("killed       scratch guard removed: 1 test(s) failed");
            expect(lines[1]).toBe("SURVIVED     scratch comment changed (exit 0)");
            expect(lines[3]).toBe("CANNOT TELL  scratch guard absent: guard text not found in g.js");
            expect(lines[4]).toBe("2 mutant(s) not killed");
            expect(lines.length).toBe(5);
            expect(readFileSync(join(root, "g.js"), "utf8")).toBe(GUARDED);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 60000);

    it("exits 1 when a single mutant is not killed", () => {
        const root = scratch();
        try {
            const { lines, log } = collect();
            expect(runGuards([KILLED, MISSING], "guard absent", root, log)).toBe(1);
            expect(lines).toEqual(["CANNOT TELL  scratch guard absent: guard text not found in g.js", "1 mutant(s) not killed"]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("refuses a filter no mutant name contains, before reading any file", () => {
        const { lines, log } = collect();
        expect(runGuards([KILLED], "no-such-mutant", join(tmpdir(), "guard-mutations-absent"), log)).toBe(1);
        expect(lines).toEqual(["no mutant name contains no-such-mutant"]);
    });

    it("counts a mutant as killed only on a non-zero exit with at least one failed test", () => {
        expect(killedBy(1, "ok 1\n# fail 2\n")).toBe(2);
        expect(killedBy(1, "# pass 3\n# fail 1\n")).toBe(1);
        expect(killedBy(1, "# fail 0\n")).toBe(0);
        expect(killedBy(0, "# fail 1\n")).toBe(0);
        expect(killedBy(1, "no summary line\n")).toBe(0);
    });

    it("shows exactly the last 12 lines of a survivor's run", () => {
        const out = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
        const shown = tail(out).split("\n");
        expect(shown.length).toBe(12);
        expect(shown[0]).toBe("line 9");
        expect(shown[11]).toBe("line 20");
    });

    it("matches guard text across reflowed whitespace and takes regex characters literally", () => {
        expect(pattern("if (a) {\n  b();").test("if (a) {  b();")).toBe(true);
        expect(pattern("a.b(c)").test("a.b(c)")).toBe(true);
        expect(pattern("a.b(c)").test("axb(c)")).toBe(false);
    });

    // No test here reads the guarded modules' source text: such a test fails when a module is
    // re-printed with the same behaviour (another quote style, comments dropped), so the C5
    // mutation run cannot tell a kill from a re-print. A guard missing from its file is reported
    // by the tool itself (CANNOT TELL, exit 1, covered on the scratch project above).
    it("lists every mutant with a name, a file and a guard text that differs from its replacement", () => {
        const names = new Set();
        for (const m of MUTANTS) {
            expect(typeof m.name === "string" && m.name.length > 0).toBe(true);
            expect(typeof m.file === "string" && m.file.length > 0).toBe(true);
            expect(typeof m.from === "string" && m.from.length > 0).toBe(true);
            expect(m.from === m.to).toBe(false);
            names.add(m.name);
        }
        expect(names.size).toBe(MUTANTS.length);
    });

    it("runs as the entry point with the filter from argv[2] and exits 1 on an unmatched filter", () => {
        const empty = mkdtempSync(join(tmpdir(), "guard-mutations-cwd-"));
        try {
            const r = spawnSync(process.execPath, [TOOL, "no-such-mutant"], { cwd: empty, encoding: "utf8", timeout: 20000 });
            expect(r.status).toBe(1);
            expect(r.stdout.trim()).toBe("no mutant name contains no-such-mutant");
        } finally {
            rmSync(empty, { recursive: true, force: true });
        }
    });
});

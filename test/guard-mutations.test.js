// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// The guard-mutation runner (tools/guard-mutations.mjs) checked under `node --test`: the runner's
// mutation gate (C5, on PR #18) found that no test exercised its loop, so a broken runner (one
// that counts a survivor as killed, or leaves a file mutated) would have gone unseen. The runner
// takes its file and process access as arguments, so these tests drive it with fakes and never
// start a nested test run.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Inside a run the runner started, a guard is removed on purpose, so the "every guard is present"
// test below would fail for every mutant and hide survivors; it is skipped there (the runner
// reports a missing guard itself, as CANNOT TELL).
const underRunner = process.env.NHE_GUARD_MUTATIONS_CHILD === "1";
// Marked as a child run before the module is loaded: if its "run only as a script" check ever
// fires on import, main() refuses at once and this file fails, instead of starting a real run.
process.env.NHE_GUARD_MUTATIONS_CHILD = "1";
const G = await import("../tools/guard-mutations.mjs");

/** A fake io: files in a Map, a scripted test runner, every call recorded. */
function fakeIo(files, results) {
    const calls = [];
    const logs = [];
    let run = 0;
    return {
        calls,
        logs,
        files,
        io: {
            read: (f) => {
                calls.push(["read", f]);
                return files.get(f);
            },
            write: (f, t) => {
                calls.push(["write", f, t]);
                files.set(f, t);
            },
            runTests: () => {
                const r = results[run++];
                calls.push(["run", [...files.entries()].map(([k, v]) => `${k}=${v}`).join("|")]);
                if (r instanceof Error) throw r;
                return r;
            },
            log: (l) => logs.push(l),
        },
    };
}

describe("guard-mutations: pattern and applyMutant", () => {
    it("matches the guard with any run of whitespace for any other, and escapes regex characters", () => {
        assert.equal(G.pattern("if (a)  return b;").test("if (a)\n    return b;"), true);
        assert.equal(G.pattern("a.b").test("axb"), false);
        assert.equal(G.pattern("f(x) [y] {z} $ ^ * + ? |").test("f(x) [y] {z} $ ^ * + ? |"), true);
        assert.equal(G.pattern("a b").test("ab"), false);
    });

    it("replaces the first match only, takes `to` literally, and returns null when the guard is absent", () => {
        assert.equal(G.applyMutant("x; GUARD; y; GUARD;", { from: "GUARD;", to: "" }), "x;  y; GUARD;");
        assert.equal(G.applyMutant("keep GUARD", { from: "GUARD", to: "$& $1 $$" }), "keep $& $1 $$");
        assert.equal(G.applyMutant("nothing here", { from: "GUARD", to: "" }), null);
        assert.equal(G.applyMutant("", { from: "GUARD", to: "" }), null);
    });
});

describe("guard-mutations: failedCount", () => {
    it("counts failures only when the run exited non-zero and TAP reports at least one", () => {
        assert.equal(G.failedCount(1, "ok 1\n# fail 3\n"), 3);
        assert.equal(G.failedCount(1, "# fail 1"), 1);
        assert.equal(G.failedCount(null, "# fail 2\n"), 2);
        assert.equal(G.failedCount(0, "# fail 3\n"), 0);
        assert.equal(G.failedCount(1, "# fail 0\n"), 0);
        assert.equal(G.failedCount(1, "no tap summary at all"), 0);
        assert.equal(G.failedCount(1, "x # fail 4\n"), 0);
    });
});

describe("guard-mutations: runMutants", () => {
    const M = [
        { name: "m1", file: "a.js", from: "GUARD_A;", to: "" },
        { name: "m2", file: "b.js", from: "GUARD_B;", to: "if (false);" },
        { name: "m3", file: "a.js", from: "NOT_THERE;", to: "" },
    ];

    it("killed, survived and cannot-tell are told apart; the count is survivors plus cannot-tell", () => {
        const f = fakeIo(new Map([["a.js", "x GUARD_A; y"], ["b.js", "GUARD_B; z"]]), [
            { status: 1, out: "# fail 2\n" },
            { status: 0, out: "line1\n# fail 0\n" },
        ]);
        assert.equal(G.runMutants(M, f.io), 2);
        assert.equal(f.logs[0], "killed       m1: 2 test(s) failed");
        assert.equal(f.logs[1], "SURVIVED     m2 (exit 0)");
        assert.equal(f.logs[2], "line1\n# fail 0\n");
        assert.equal(f.logs[3], "CANNOT TELL  m3: guard text not found in a.js");
        assert.equal(f.logs[4], "2 mutant(s) not killed");
        assert.equal(f.logs.length, 5);
    });

    it("each run sees exactly its own mutation, and every file is restored afterwards", () => {
        const f = fakeIo(new Map([["a.js", "x GUARD_A; y"], ["b.js", "GUARD_B; z"]]), [
            { status: 1, out: "# fail 1\n" },
            { status: 1, out: "# fail 1\n" },
        ]);
        assert.equal(G.runMutants(M.slice(0, 2), f.io), 0);
        const runs = f.calls.filter((c) => c[0] === "run").map((c) => c[1]);
        assert.deepEqual(runs, ["a.js=x  y|b.js=GUARD_B; z", "a.js=x GUARD_A; y|b.js=if (false); z"]);
        assert.equal(f.files.get("a.js"), "x GUARD_A; y");
        assert.equal(f.files.get("b.js"), "GUARD_B; z");
        assert.deepEqual(f.logs.at(-1), "all 2 mutants killed");
    });

    it("restores the file even when the test run throws", () => {
        const f = fakeIo(new Map([["a.js", "x GUARD_A; y"]]), [new Error("spawn failed")]);
        assert.throws(() => G.runMutants(M.slice(0, 1), f.io), /spawn failed/);
        assert.equal(f.files.get("a.js"), "x GUARD_A; y");
        assert.deepEqual(f.calls.at(-1), ["write", "a.js", "x GUARD_A; y"]);
    });

    it("a survivor's log shows exactly the last 12 lines of the run's output", () => {
        const out = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n");
        const f = fakeIo(new Map([["a.js", "GUARD_A;"]]), [{ status: 0, out }]);
        assert.equal(G.runMutants(M.slice(0, 1), f.io), 1);
        assert.equal(f.logs[1], Array.from({ length: 12 }, (_, i) => `l${i + 9}`).join("\n"));
    });

    it("a run that exits non-zero without a TAP failure count is not killed", () => {
        const f = fakeIo(new Map([["a.js", "GUARD_A;"]]), [{ status: 1, out: "crashed before any test" }]);
        assert.equal(G.runMutants(M.slice(0, 1), f.io), 1);
        assert.equal(f.logs[0], "SURVIVED     m1 (exit 1)");
    });
});

describe("guard-mutations: main and the real list", () => {
    it("main returns 0 when every mutant is killed and 1 otherwise", () => {
        const one = [{ name: "m", file: "a.js", from: "G;", to: "" }];
        assert.strictEqual(G.main({}, one, fakeIo(new Map([["a.js", "G;"]]), [{ status: 1, out: "# fail 1" }]).io), 0);
        assert.strictEqual(G.main({}, one, fakeIo(new Map([["a.js", "G;"]]), [{ status: 0, out: "# fail 0" }]).io), 1);
        assert.strictEqual(G.main({}, one, fakeIo(new Map([["a.js", "nothing"]]), []).io), 1);
    });

    it("main refuses inside a test run the runner started (no recursion), before touching a file", () => {
        const f = fakeIo(new Map([["a.js", "G;"]]), []);
        assert.throws(() => G.main({ [G.CHILD_ENV]: "1" }, [{ name: "m", file: "a.js", from: "G;", to: "" }], f.io), /refuses to run inside a test run/);
        assert.deepEqual(f.calls, []);
        assert.equal(G.CHILD_ENV, "NHE_GUARD_MUTATIONS_CHILD");
    });

    it("nodeIo marks every test run it starts as a child run, and reads and writes real files", () => {
        const io = G.nodeIo({ PATH: process.env.PATH });
        assert.equal(typeof io.runTests, "function");
        assert.equal(io.read("package.json"), readFileSync("package.json", "utf8"));
        const src = readFileSync("tools/guard-mutations.mjs", "utf8");
        assert.match(src, /\[CHILD_ENV\]: "1"/);
    });

    it("every entry in the real list names a guard that is present in its file, and changes it", { skip: underRunner && "inside a guard-mutations run" }, () => {
        assert.ok(G.MUTANTS.length > 100, `only ${G.MUTANTS.length} mutants`);
        const names = new Set();
        for (const m of G.MUTANTS) {
            assert.equal(names.has(m.name), false, `duplicate mutant name ${m.name}`);
            names.add(m.name);
            const text = readFileSync(m.file, "utf8");
            const mutated = G.applyMutant(text, m);
            assert.notEqual(mutated, null, `${m.name}: guard text not found in ${m.file}`);
            assert.notEqual(mutated, text, `${m.name}: the mutation changes nothing`);
        }
    });
});

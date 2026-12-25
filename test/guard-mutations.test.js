// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// The guard-mutation runner (tools/guard-mutations.mjs) checked under `node --test`: the runner's
// mutation gate (C5, on PR #18) found that no test exercised its loop, so a broken runner (one
// that counts a survivor as killed, or leaves a file mutated) would have gone unseen. The runner
// takes its file and process access as arguments, so these tests drive it with fakes and never
// start a nested test run. Its time limits are tested the same way with a fake clock, and the
// one thing a fake cannot show (a real process tree killed at the limit) with a real, small tree.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

// Inside a run the runner started, a guard is removed on purpose, so the "every guard is present"
// test below would fail for every mutant and hide survivors; it is skipped there (the runner
// reports a missing guard itself, as CANNOT TELL).
const underRunner = process.env.NHE_GUARD_MUTATIONS_CHILD === "1";
// Marked as a child run before the module is loaded: if its "run only as a script" check ever
// fires on import, main() refuses at once and this file fails, instead of starting a real run.
process.env.NHE_GUARD_MUTATIONS_CHILD = "1";
const G = await import("../tools/guard-mutations.mjs");

const PASS = Object.freeze({ status: 0, out: "# pass 5\n# fail 0\n", timedOut: false, failedEarly: false, error: null });
const run = (r) => ({ timedOut: false, failedEarly: false, error: null, took: 1000, ...r });
const LIMITS = { perMutantMs: 60_000, overallMs: 600_000 };

/** A fake io: files in a Map, a scripted test runner (the first result is the run with no
 *  guard removed, a pass unless given), a clock each run advances by its `took`, every call
 *  recorded. */
function fakeIo(files, results, { baseline = PASS, first = () => [] } = {}) {
    const calls = [];
    const logs = [];
    const script = [baseline, ...results];
    let at = 0;
    let clock = 0;
    return {
        calls,
        logs,
        files,
        runs: () => calls.filter((c) => c[0] === "run"),
        io: {
            read: (f) => {
                calls.push(["read", f]);
                return files.get(f);
            },
            write: (f, t) => {
                calls.push(["write", f, t]);
                files.set(f, t);
            },
            now: () => clock,
            testsFor: first,
            runTests: async (o) => {
                const r = script[at++];
                calls.push(["run", [...files.entries()].map(([k, v]) => `${k}=${v}`).join("|"), o]);
                if (r instanceof Error) throw r;
                clock += r.took ?? 1000;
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

describe("guard-mutations: reading a test run", () => {
    it("failedCount counts failures only when the run exited non-zero and TAP reports at least one", () => {
        assert.equal(G.failedCount(1, "ok 1\n# fail 3\n"), 3);
        assert.equal(G.failedCount(1, "# fail 1"), 1);
        assert.equal(G.failedCount(null, "# fail 2\n"), 2);
        assert.equal(G.failedCount(0, "# fail 3\n"), 0);
        assert.equal(G.failedCount(1, "# fail 0\n"), 0);
        assert.equal(G.failedCount(1, "no tap summary at all"), 0);
        assert.equal(G.failedCount(1, "x # fail 4\n"), 0);
    });

    it("sawFailure: a not ok line at any depth is a failing test; ok, TODO and prose are not", () => {
        assert.equal(G.sawFailure("ok 1 - a\nnot ok 2 - b\n"), true);
        assert.equal(G.sawFailure("# Subtest: s\n    not ok 1 - nested\n"), true);
        assert.equal(G.sawFailure("ok 1 - a\nok 2 - b # SKIP\n"), false);
        assert.equal(G.sawFailure("not ok 1 - later # TODO not yet\n"), false);
        assert.equal(G.sawFailure("# this is not ok 1\nthe run was not ok\n"), false);
        assert.equal(G.sawFailure(""), false);
    });

    it("verdict: could not start is cannot-tell before anything else; a timeout is not a survivor", () => {
        assert.equal(G.verdict(run({ status: null, out: "", error: "spawn ENOENT" })), "cannot-tell");
        assert.equal(G.verdict(run({ status: null, out: "# fail 2\n", error: "spawn ENOENT", timedOut: true, failedEarly: true })), "cannot-tell");
        assert.equal(G.verdict(run({ status: null, out: "not ok 1\n", failedEarly: true })), "killed");
        assert.equal(G.verdict(run({ status: null, out: "", timedOut: true })), "timeout");
        assert.equal(G.verdict(run({ status: 1, out: "# fail 1\n" })), "killed");
        assert.equal(G.verdict(run({ status: 0, out: "# fail 0\n" })), "survived");
        assert.equal(G.verdict(run({ status: 1, out: "crashed" })), "survived");
    });

    it("baselineProblem: only a started, finished, zero-exit run with passing tests and no failure counts", () => {
        assert.equal(G.baselineProblem(PASS), null);
        assert.match(G.baselineProblem(run({ status: null, out: "", error: "spawn ENOENT" })), /could not start \(spawn ENOENT\)/);
        assert.match(G.baselineProblem(run({ status: null, out: "# pass 5\n# fail 0\n", timedOut: true })), /did not finish inside the per-mutant limit/);
        assert.match(G.baselineProblem(run({ status: 1, out: "# pass 5\n# fail 1\n" })), /exited 1/);
        assert.match(G.baselineProblem(run({ status: 0, out: "# pass 0\n# fail 0\n" })), /did not report passing tests/);
        assert.match(G.baselineProblem(run({ status: 0, out: "# pass 5\n" })), /did not report passing tests/);
        assert.match(G.baselineProblem(run({ status: 0, out: "# pass 5\n# fail 2\n" })), /did not report passing tests/);
        assert.match(G.baselineProblem(run({ status: 0, out: "" })), /did not report passing tests/);
    });
});

describe("guard-mutations: runMutants", () => {
    const M = [
        { name: "m1", file: "a.js", from: "GUARD_A;", to: "" },
        { name: "m2", file: "b.js", from: "GUARD_B;", to: "if (false);" },
        { name: "m3", file: "a.js", from: "NOT_THERE;", to: "" },
    ];
    const two = () => new Map([["a.js", "x GUARD_A; y"], ["b.js", "GUARD_B; z"]]);

    it("killed, survived and cannot-tell are told apart; the count is survivors plus cannot-tell", async () => {
        const f = fakeIo(two(), [run({ status: 1, out: "# fail 2\n" }), run({ status: 0, out: "line1\n# fail 0\n" })]);
        assert.equal(await G.runMutants(M, f.io, { limits: LIMITS }), 2);
        assert.deepEqual(f.logs, [
            "baseline     the tests pass with no guard removed (1 s)",
            "killed       m1: 2 test(s) failed",
            "SURVIVED     m2 (exit 0)",
            "line1\n# fail 0\n",
            "CANNOT TELL  m3: guard text not found in a.js",
            "time         3 s for 3 mutants, limit 600 s",
            "2 mutant(s) not killed",
        ]);
    });

    it("each run sees exactly its own mutation, the first run sees none, and every file is restored", async () => {
        const f = fakeIo(two(), [run({ status: 1, out: "# fail 1\n" }), run({ status: 1, out: "# fail 1\n" })]);
        assert.equal(await G.runMutants(M.slice(0, 2), f.io, { limits: LIMITS }), 0);
        assert.deepEqual(f.runs().map((c) => c[1]), ["a.js=x GUARD_A; y|b.js=GUARD_B; z", "a.js=x  y|b.js=GUARD_B; z", "a.js=x GUARD_A; y|b.js=if (false); z"]);
        assert.equal(f.files.get("a.js"), "x GUARD_A; y");
        assert.equal(f.files.get("b.js"), "GUARD_B; z");
        assert.equal(f.logs.at(-1), "all 2 mutants killed");
        // The untouched run is never stopped early and never narrowed; a mutant's run stops at the first failure.
        assert.deepEqual(f.runs()[0][2], { files: null, timeoutMs: 60_000, stopOnFail: false });
        assert.deepEqual(f.runs()[1][2], { files: null, timeoutMs: 60_000, stopOnFail: true });
    });

    it("restores the file even when the test run throws", async () => {
        const f = fakeIo(new Map([["a.js", "x GUARD_A; y"]]), [new Error("spawn failed")]);
        await assert.rejects(G.runMutants(M.slice(0, 1), f.io, { limits: LIMITS }), /spawn failed/);
        assert.equal(f.files.get("a.js"), "x GUARD_A; y");
        assert.deepEqual(f.calls.at(-1), ["write", "a.js", "x GUARD_A; y"]);
    });

    it("a survivor's log shows exactly the last 12 lines of the run's output", async () => {
        const out = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n");
        const f = fakeIo(new Map([["a.js", "GUARD_A;"]]), [run({ status: 0, out })]);
        assert.equal(await G.runMutants(M.slice(0, 1), f.io, { limits: LIMITS }), 1);
        assert.equal(f.logs[2], Array.from({ length: 12 }, (_, i) => `l${i + 9}`).join("\n"));
    });

    it("a run that exits non-zero without a TAP failure count is not killed", async () => {
        const f = fakeIo(new Map([["a.js", "GUARD_A;"]]), [run({ status: 1, out: "crashed before any test" })]);
        assert.equal(await G.runMutants(M.slice(0, 1), f.io, { limits: LIMITS }), 1);
        assert.equal(f.logs[1], "SURVIVED     m1 (exit 1)");
    });

    it("a run stopped at its first failing test is a kill, and says so", async () => {
        const f = fakeIo(new Map([["a.js", "GUARD_A;"]]), [run({ status: null, out: "ok 1\nnot ok 2 - x\n", failedEarly: true })]);
        assert.equal(await G.runMutants(M.slice(0, 1), f.io, { limits: LIMITS }), 0);
        assert.equal(f.logs[1], 'killed       m1: test "x" failed (run stopped at the first failure)');
        const g = fakeIo(new Map([["a.js", "GUARD_A;"]]), [run({ status: null, out: "not ok\n", failedEarly: true })]);
        assert.equal(await G.runMutants(M.slice(0, 1), g.io, { limits: LIMITS }), 0);
        assert.equal(g.logs[1], "killed       m1: a test failed (run stopped at the first failure)");
    });
});

describe("guard-mutations: every run is bounded", () => {
    const M = [
        { name: "m1", file: "a.js", from: "GUARD_A;", to: "" },
        { name: "m2", file: "b.js", from: "GUARD_B;", to: "" },
        { name: "m3", file: "a.js", from: "GUARD_A;", to: "" },
    ];
    const two = () => new Map([["a.js", "x GUARD_A; y"], ["b.js", "GUARD_B; z"]]);
    const kill = run({ status: 1, out: "# fail 1\n" });

    it("the tests failing with no guard removed is cannot tell: exit count non-zero, no mutant run, no file touched", async () => {
        const cases = [
            [run({ status: 1, out: "tail\n# pass 4\n# fail 1\n" }), /^CANNOT TELL  baseline: with no guard removed, the test run exited 1; no mutant was run$/],
            [run({ status: null, out: "", timedOut: true }), /^CANNOT TELL  baseline: with no guard removed, the test run did not finish inside the per-mutant limit; no mutant was run$/],
            [run({ status: null, out: "", error: "spawn ENOENT" }), /^CANNOT TELL  baseline: with no guard removed, the test run could not start \(spawn ENOENT\); no mutant was run$/],
            [run({ status: 0, out: "" }), /^CANNOT TELL  baseline: .* did not report passing tests and zero failures; no mutant was run$/],
        ];
        for (const [baseline, line] of cases) {
            const f = fakeIo(two(), [kill, kill, kill], { baseline });
            assert.equal(await G.runMutants(M, f.io, { limits: LIMITS }), 3);
            assert.match(f.logs[0], line);
            assert.equal(f.runs().length, 1);
            assert.equal(f.calls.some((c) => c[0] === "write" || c[0] === "read"), false);
            assert.equal(f.logs.some((l) => /killed/.test(l)), false);
        }
        const none = fakeIo(two(), [], { baseline: run({ status: 1, out: "# fail 1\n" }) });
        assert.equal(await G.runMutants([], none.io, { limits: LIMITS }), 1, "an empty list with failing tests is still a failure");
    });

    it("a mutant whose run reaches the per-mutant limit is killed (timeout); the runner restores the file and moves on", async () => {
        const f = fakeIo(two(), [run({ status: null, out: "ok 1\n", timedOut: true, took: 60_000 }), kill, kill]);
        assert.equal(await G.runMutants(M, f.io, { limits: LIMITS }), 0);
        assert.equal(f.logs[1], "killed (timeout)  m1: no result within 60 s, process tree killed");
        assert.equal(f.logs[2], "killed       m2: 1 test(s) failed");
        assert.equal(f.logs[3], "killed       m3: 1 test(s) failed");
        assert.equal(f.logs.at(-1), "all 3 mutants killed");
        assert.equal(f.runs().length, 4);
        assert.equal(f.files.get("a.js"), "x GUARD_A; y");
    });

    it("a test run that could not start is a failure, never a kill", async () => {
        const f = fakeIo(two(), [run({ status: null, out: "", error: "spawn EAGAIN" }), kill, kill]);
        assert.equal(await G.runMutants(M, f.io, { limits: LIMITS }), 1);
        assert.equal(f.logs[1], "CANNOT TELL  m1: the test run could not start (spawn EAGAIN)");
        assert.equal(f.logs.at(-1), "1 mutant(s) not killed");
        assert.equal(f.files.get("a.js"), "x GUARD_A; y");
    });

    it("the overall limit fails the step and names the mutant it was on; later mutants are not run and count as not killed", async () => {
        const slow = { ...kill, took: 250_000 };
        const f = fakeIo(two(), [slow, slow, kill], { baseline: { ...PASS, took: 100_000 } });
        assert.equal(await G.runMutants(M, f.io, { limits: LIMITS }), 1);
        assert.deepEqual(f.logs.slice(-2), ["FAILED       overall time limit of 600 s reached at mutant 3 of 3: m3", "1 mutant(s) not killed"]);
        assert.equal(f.runs().length, 3, "m3 was never run");
        assert.equal(f.logs.some((l) => /^all /.test(l)), false);
    });

    it("a run cut short by the overall limit is a failure naming the mutant, not a kill (timeout)", async () => {
        // 570 s gone after m1; m2 gets the 30 s that are left, not its 60 s, and uses them all.
        const f = fakeIo(two(), [{ ...kill, took: 470_000 }, run({ status: null, out: "", timedOut: true, took: 30_000 }), kill], { baseline: { ...PASS, took: 100_000 } });
        assert.equal(await G.runMutants(M, f.io, { limits: LIMITS }), 2);
        assert.equal(f.runs()[2][2].timeoutMs, 30_000);
        assert.deepEqual(f.logs.slice(-2), ["FAILED       overall time limit of 600 s reached at mutant 2 of 3: m2", "2 mutant(s) not killed"]);
        assert.equal(f.logs.some((l) => /killed \(timeout\)/.test(l)), false);
        assert.equal(f.files.get("b.js"), "GUARD_B; z");
    });

    it("the covering test files run first; the whole suite runs only when they pass, inside one per-mutant limit", async () => {
        const first = (file) => (file === "a.js" ? ["test/a.test.js"] : []);
        const quiet = run({ status: 0, out: "# pass 2\n# fail 0\n", took: 20_000 });
        // m1: first files pass, whole suite kills. m2: no first files, whole suite at once. m3: first files kill.
        const f = fakeIo(two(), [quiet, kill, kill, kill], { first });
        assert.equal(await G.runMutants(M, f.io, { limits: LIMITS }), 0);
        assert.deepEqual(f.runs().slice(1).map((c) => [c[2].files, c[2].timeoutMs, c[2].stopOnFail]), [
            [["test/a.test.js"], 60_000, true],
            [null, 40_000, true],
            [null, 60_000, true],
            [["test/a.test.js"], 60_000, true],
        ]);
        // A mutant is reported as survived only after the whole suite passed.
        const s = fakeIo(two(), [quiet, quiet], { first });
        assert.equal(await G.runMutants(M.slice(0, 1), s.io, { limits: LIMITS }), 1);
        assert.equal(s.runs().length, 3);
        assert.equal(s.runs()[2][2].files, null);
        assert.equal(s.logs[1], "SURVIVED     m1 (exit 0)");
    });

    it("first files that pass and leave no time for the whole suite are cannot tell, not a kill", async () => {
        const first = () => ["test/a.test.js"];
        const f = fakeIo(two(), [run({ status: 0, out: "# pass 2\n# fail 0\n", took: 60_000 })], { first });
        assert.equal(await G.runMutants(M.slice(0, 1), f.io, { limits: LIMITS }), 1);
        assert.equal(f.logs[1], "CANNOT TELL  m1: its first tests passed and no time is left inside the per-mutant limit for the whole suite");
        assert.equal(f.runs().length, 2);
    });

    it("the limits are fixed: five minutes a mutant, forty for the step, which CI must finish in under 45", () => {
        assert.deepEqual(G.LIMITS, { perMutantMs: 300_000, overallMs: 2_400_000 });
        assert.equal(Object.isFrozen(G.LIMITS), true);
    });
});

describe("guard-mutations: a real process tree", () => {
    const node = process.execPath;
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
    const alive = (pid) => {
        try {
            process.kill(pid, 0);
            return true;
        } catch {
            return false;
        }
    };
    const gone = async (pid) => {
        for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
        return !alive(pid);
    };
    // A child that starts a grandchild and then never answers. Both end on their own after 30 s,
    // so a runner that fails to kill them makes these tests fail on an assertion, not hang.
    const TREE = 'const g = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" });\nconsole.log("PIDS " + process.pid + " " + g.pid + (process.argv[1] ?? ""));\nsetTimeout(() => {}, 30000);\n';
    const pids = (out) => /PIDS (\d+) (\d+)/.exec(out).slice(1).map(Number);

    it("a run that finishes reports its exit status and output, and is not timed out", async () => {
        const r = await G.runBounded(node, ["-e", 'console.log("ok 1 - fine"); console.error("on stderr"); process.exitCode = 3;'], { env, timeoutMs: 20_000, stopOnFail: true });
        assert.deepEqual({ status: r.status, timedOut: r.timedOut, failedEarly: r.failedEarly, error: r.error }, { status: 3, timedOut: false, failedEarly: false, error: null });
        assert.match(r.out, /ok 1 - fine/);
        assert.match(r.out, /on stderr/);
    });

    it("at the time limit the whole tree is killed: the child and its grandchild are gone, within seconds", async () => {
        const t0 = Date.now();
        const r = await G.runBounded(node, ["-e", TREE], { env, timeoutMs: 2_000 });
        const took = Date.now() - t0;
        assert.equal(r.timedOut, true);
        assert.equal(r.failedEarly, false);
        assert.equal(r.error, null);
        assert.ok(took < 15_000, `returned after ${took} ms`);
        const [child, grandchild] = pids(r.out);
        assert.equal(await gone(child), true, "the child is still running");
        assert.equal(await gone(grandchild), true, "the grandchild is still running");
        assert.equal(G.verdict(r), "timeout");
    });

    it("with stopOnFail the tree is killed at the first failing test, long before the limit", async () => {
        const t0 = Date.now();
        const r = await G.runBounded(node, ["-e", TREE, "\nnot ok 1 - planted"], { env, timeoutMs: 25_000, stopOnFail: true });
        const took = Date.now() - t0;
        assert.equal(r.failedEarly, true);
        assert.equal(r.timedOut, false);
        assert.ok(took < 15_000, `returned after ${took} ms`);
        const [child, grandchild] = pids(r.out);
        assert.equal(await gone(child), true);
        assert.equal(await gone(grandchild), true);
        assert.equal(G.verdict(r), "killed");
    });

    it("a command that cannot start resolves with error set: cannot tell, never a kill and never a hang", async () => {
        const r = await G.runBounded("nhe-no-such-command-for-guard-mutations", [], { env, timeoutMs: 20_000, stopOnFail: true });
        assert.equal(typeof r.error, "string");
        assert.notEqual(r.error, "");
        assert.equal(r.status, null);
        assert.equal(G.verdict(r), "cannot-tell");
    });

    it("each run gets its own temporary directory, removed afterwards", async () => {
        const r = await G.runBounded(node, ["-e", 'console.log(JSON.stringify([require("node:os").tmpdir(), process.env.TMPDIR, process.env.TEMP, process.env.TMP]))'], { env, timeoutMs: 20_000 });
        const [dir, ...vars] = JSON.parse(r.out);
        assert.match(dir, /nhe-guard-run-/);
        assert.equal(new Set(vars).size, 1);
        assert.equal(existsSync(vars[0]), false);
    });
});

describe("guard-mutations: which tests run first, and slices", () => {
    const existing = ["test/a.test.js", "test/installer-imports.test.js", "test/installer.test.js", "test/module-loads.test.js", "test/workspace-driver.test.js", "test/z.test.js"];

    it("firstTests: the covering files for a named file, every fast file otherwise, and never a file that does not exist", () => {
        assert.deepEqual(G.firstTests("tools/verify-installer.mjs", existing), ["test/installer.test.js"]);
        assert.deepEqual(G.firstTests("tools/build-installer.mjs", existing), ["test/installer-imports.test.js", "test/installer.test.js"]);
        assert.deepEqual(G.firstTests("src/relay.js", existing), ["test/a.test.js", "test/installer-imports.test.js", "test/module-loads.test.js", "test/z.test.js"]);
        assert.deepEqual(G.firstTests("tools/verify-installer.mjs", ["test/a.test.js"]), []);
        assert.deepEqual(G.firstTests("host/workspace-driver.js", existing), ["test/workspace-driver.test.js"]);
        // A file the table does not name: the fast test files whose text names it come first
        // (a full run of 171 mutants did not fit the step's limit without this); when none
        // does, or the text cannot be read, every fast file as before.
        const text = (t) => (t === "test/z.test.js" ? 'import "../src/relay.js";' : t === "test/installer.test.js" ? "relay.js" : "");
        assert.deepEqual(G.firstTests("src/relay.js", existing, text), ["test/z.test.js"]);
        assert.deepEqual(G.firstTests("src/harness/relay.js", existing, text), ["test/z.test.js"]);
        assert.deepEqual(G.firstTests("src/other.js", existing, text), ["test/a.test.js", "test/installer-imports.test.js", "test/module-loads.test.js", "test/z.test.js"]);
        assert.deepEqual(G.firstTests("tools/verify-installer.mjs", existing, text), ["test/installer.test.js"]);
        const near = G.nodeIo({}).testsFor("src/cors.js");
        assert.ok(near.includes("test/units.test.js") && !near.includes("test/chain.test.js") && near.length < 6, near.join(" "));
        assert.deepEqual(G.SLOW_TESTS, ["test/installer.test.js", "test/workspace-driver.test.js"]);
        // Of the files the table names, those that exist so far (the installer's arrive with the installer).
        const real = G.nodeIo({}).testsFor;
        for (const [file, tests] of Object.entries(G.FIRST_TESTS)) assert.deepEqual(real(file), tests.filter((f) => existsSync(f)), file);
    });

    it("selectMutants: everything by default, one slice with --from and --count, a usage error otherwise", () => {
        const list = ["a", "b", "c", "d", "e"];
        assert.deepEqual(G.selectMutants([], list), { list, note: "" });
        assert.deepEqual(G.selectMutants(["--from", "2", "--count", "2"], list), { list: ["b", "c"], note: "slice 2 to 3 of 5, not the whole list" });
        assert.deepEqual(G.selectMutants(["--from", "4", "--count", "9"], list), { list: ["d", "e"], note: "slice 4 to 5 of 5, not the whole list" });
        for (const bad of [["--from", "0", "--count", "1"], ["--from", "6", "--count", "1"], ["--from", "1"], ["--count", "1", "--from", "1"], ["--from", "x", "--count", "1"], ["--from", "1", "--count", "0"], ["--all"], ["--from", "1", "--count", "1", "x"]]) {
            assert.throws(() => G.selectMutants(bad, list), /^Error: usage: /, bad.join(" "));
        }
    });

    it("selectMutants: a group name picks only mutants whose name starts with it", () => {
        const wt = G.selectMutants(["walkthrough"], G.MUTANTS);
        assert.ok(wt.list.length > 0, "no walkthrough mutants found");
        assert.ok(wt.list.every((m) => m.name.startsWith("walkthrough")), "a non-walkthrough mutant slipped in");
        assert.ok(wt.list.length < G.MUTANTS.length, "the group is the whole list");
        assert.match(wt.note, /^group "walkthrough"/);
        assert.throws(() => G.selectMutants(["nonexistent-group"], G.MUTANTS), /^Error: usage: /);
    });

    it("a slice says so on its last line, so it is never read as the whole list", async () => {
        const f = fakeIo(new Map([["a.js", "G;"]]), [run({ status: 1, out: "# fail 1" })]);
        assert.equal(await G.runMutants([{ name: "m", file: "a.js", from: "G;", to: "" }], f.io, { limits: LIMITS, note: "slice 2 to 2 of 5, not the whole list" }), 0);
        assert.equal(f.logs.at(-1), "all 1 mutants killed (slice 2 to 2 of 5, not the whole list)");
    });
});

describe("guard-mutations: main and the real list", () => {
    it("main returns 0 when every mutant is killed and 1 otherwise", async () => {
        const one = [{ name: "m", file: "a.js", from: "G;", to: "" }];
        const opts = { limits: LIMITS };
        assert.strictEqual(await G.main({}, one, fakeIo(new Map([["a.js", "G;"]]), [run({ status: 1, out: "# fail 1" })]).io, opts), 0);
        assert.strictEqual(await G.main({}, one, fakeIo(new Map([["a.js", "G;"]]), [run({ status: 0, out: "# fail 0" })]).io, opts), 1);
        assert.strictEqual(await G.main({}, one, fakeIo(new Map([["a.js", "nothing"]]), []).io, opts), 1);
        assert.strictEqual(await G.main({}, one, fakeIo(new Map([["a.js", "G;"]]), [run({ status: null, out: "", timedOut: true })]).io, opts), 0);
        assert.strictEqual(await G.main({}, one, fakeIo(new Map([["a.js", "G;"]]), [run({ status: null, out: "", error: "spawn ENOENT" })]).io, opts), 1);
        assert.strictEqual(await G.main({}, one, fakeIo(new Map([["a.js", "G;"]]), [], { baseline: run({ status: 1, out: "# fail 1" }) }).io, opts), 1);
    });

    it("main refuses inside a test run the runner started (no recursion), before touching a file", async () => {
        const f = fakeIo(new Map([["a.js", "G;"]]), []);
        await assert.rejects(G.main({ [G.CHILD_ENV]: "1" }, [{ name: "m", file: "a.js", from: "G;", to: "" }], f.io), /refuses to run inside a test run/);
        assert.deepEqual(f.calls, []);
        assert.equal(G.CHILD_ENV, "NHE_GUARD_MUTATIONS_CHILD");
    });

    it("nodeIo marks every test run it starts as a child run, reads and writes real files, and records what is mutated", () => {
        const io = G.nodeIo({ PATH: process.env.PATH });
        assert.equal(typeof io.runTests, "function");
        assert.equal(io.read("package.json"), readFileSync("package.json", "utf8"));
        const src = readFileSync("tools/guard-mutations.mjs", "utf8");
        assert.match(src, /\[CHILD_ENV\]: "1"/);
        assert.deepEqual(io.state, { held: null, live: { pid: null } });
        io.hold("a.js", "original");
        assert.deepEqual(io.state.held, { file: "a.js", text: "original" });
        io.release();
        assert.equal(io.state.held, null);
        assert.ok(io.now() > 1_700_000_000_000);
    });

    it("stopHandler kills the live test run and restores the held mutated file", () => {
        const killed = [];
        const writes = [];
        const live = { state: { live: { pid: 4242 }, held: { file: "a.js", text: "original" } } };
        G.stopHandler(live, { kill: (pid) => killed.push(pid), write: (f, txt) => writes.push([f, txt]) });
        assert.deepEqual(killed, [4242]);
        assert.deepEqual(writes, [["a.js", "original"]]);

        const idle = { state: { live: { pid: null }, held: null } };
        G.stopHandler(idle, { kill: (pid) => killed.push(pid), write: (f, txt) => writes.push([f, txt]) });
        assert.deepEqual(killed, [4242]);
        assert.deepEqual(writes, [["a.js", "original"]]);
    });

    it("onStopSignals registers SIGINT and SIGTERM, each runs stopHandler and exits with 1", () => {
        const handlers = new Map();
        const events = [];
        const io = { state: { live: { pid: 7 }, held: { file: "b.js", text: "kept" } } };
        G.onStopSignals(io, { on: (s, f) => handlers.set(s, f), exit: (c) => events.push(["exit", c]), stop: (x) => events.push(["stop", x]) });
        assert.deepEqual([...handlers.keys()].sort(), ["SIGINT", "SIGTERM"]);
        for (const signal of ["SIGINT", "SIGTERM"]) {
            events.length = 0;
            handlers.get(signal)();
            assert.deepEqual(events, [["stop", io], ["exit", 1]], `${signal}: stop then exit 1`);
        }
    });

    it("the script body registers the stop signals before the run starts", () => {
        const text = readFileSync("tools/guard-mutations.mjs", "utf8");
        const body = text.slice(text.lastIndexOf("if (process.argv[1]"));
        const io = body.indexOf("const io = nodeIo();");
        const registered = body.search(/\bonStopSignals\(io\);/);
        const run = body.indexOf("await main(");
        assert.ok(io >= 0 && run > io, "script body: no nodeIo() before main()");
        assert.ok(registered > io && registered < run, "script body: onStopSignals(io) is not called between nodeIo() and main()");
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
            // A mutant of the runner itself must change the runner, not its own entry in the list.
            if (m.file === "tools/guard-mutations.mjs") assert.ok(text.search(G.pattern(m.from)) > text.indexOf("export const LIMITS"), `${m.name}: the first match is inside the list`);
        }
    });
});

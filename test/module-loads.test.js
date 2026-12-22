// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// T1.00a: the token scan behind the installer build's "nothing from the network" rule
// (tools/module-loads.mjs), checked on its own: what the tokenizer makes of comments, strings,
// template literals and regular expressions, what the classifier returns, and the kind of each
// refusal. Nothing calls the scan yet: the build that uses it arrives in part 3 of T1.00a, and
// this file is the only test of it until then. Every installer mutant in
// tools/guard-mutations.mjs that edits tools/module-loads.mjs is killed by a test here.
// T1.00a2a: this part tests the tokenizer and cook; the scanLoads tests, and the tokenizer
// tests that prove a refusal through scanLoads, arrive with the classifier in T1.00a2b.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tokenize, cook, ScanRefusal } from "../tools/module-loads.mjs";

const kinds = (text) => tokenize(text).map((t) => `${t.t}:${t.v}`);

describe("module-loads: tokenize", () => {
    it("drops comments and white space, and tells the token kinds apart", () => {
        assert.deepEqual(kinds("// c\nconst a = 1; /* b\n */ a.b?.c(`t`, 'x', 0x1Fn, .5, 1_000.5e-3);"), [
            "id:const", "id:a", "punct:=", "num:1", "punct:;", "id:a", "punct:.", "id:b", "punct:?.", "id:c", "punct:(", "tpl:`t`", "punct:,", "str:'x'", "punct:,", "num:0x1Fn", "punct:,", "num:.5", "punct:,", "num:1_000.5e-3", "punct:)", "punct:;",
        ]);
        assert.deepEqual(kinds("a ? .5 : b?.5:c"), ["id:a", "punct:?", "num:.5", "punct::", "id:b", "punct:?", "num:.5", "punct::", "id:c"]);
        assert.deepEqual(kinds("a >>>= b ** c ??= d"), ["id:a", "punct:>>>=", "id:b", "punct:**", "id:c", "punct:??=", "id:d"]);
        assert.deepEqual(kinds("\u00e9t\u00e9 = $x + _y"), ["id:\u00e9t\u00e9", "punct:=", "id:$x", "punct:+", "id:_y"]);
    });

    it("reads a template literal chunk by chunk, with the code of each substitution as tokens", () => {
        assert.deepEqual(kinds("`a ${b + `c ${d} e`} f ${{ g: 1 }.g} h`"), [
            "tpl:`a ${", "id:b", "punct:+", "tpl:`c ${", "id:d", "tpl:} e`", "tpl:} f ${", "punct:{", "id:g", "punct::", "num:1", "punct:}", "punct:.", "id:g", "tpl:} h`",
        ]);
        assert.deepEqual(kinds("`\\` \\${x} $ {y}`"), ["tpl:`\\` \\${x} $ {y}`"]);
        assert.equal(tokenize("`a ${b}`")[0].open, true);
        assert.equal(tokenize("`a ${b}`")[2].open, false);
    });

    it("decides each slash from the token before it", () => {
        const regexes = (text) => tokenize(text).filter((t) => t.t === "regex").map((t) => t.v);
        assert.deepEqual(regexes("a = /x/g; b = c / d / e; f(/y/); [/z/]; g = h ? /i/ : /j/u;"), ["/x/g", "/y/", "/z/", "/i/", "/j/u"]);
        assert.deepEqual(regexes("return /a/; typeof /b/; x = (1) / 2; y = z[0] / 2; w = 'q' / 2; v = `t` / 2; u = this / 2;"), ["/a/", "/b/"]);
        assert.deepEqual(regexes("if (a) /b/.test(c); while (d) /e/.exec(f); for (;;) /g/.test(h); g(a) / b / c;"), ["/b/", "/e/", "/g/"]);
        assert.deepEqual(regexes("o.if(a) / b / c; o?.return / 2 / 3; x = /[/\\]]\\//; y = `${/in tpl/}`; a /= 2;"), ["/[/\\]]\\//", "/in tpl/"]);
        assert.deepEqual(regexes("/first/.test(x)"), ["/first/"]);
        // Review of PR #22 at 05a5811e8bc5: the parenthesis after `for await` is a control head too,
        // first in the file (the k >= 1 bound) and later in it; `o.await (x)` is a call.
        assert.deepEqual(regexes("for await (const x of y) /g/.test(x);"), ["/g/"]);
        assert.deepEqual(regexes("async function f() { for await (const x of y) /h/.test(x); }"), ["/h/"]);
        assert.deepEqual(regexes("a; await (x) / 2 / 3; o.for.await (x) / 2 / 3;"), []);
        assert.deepEqual(kinds("a /= b"), ["id:a", "punct:/=", "id:b"]);
    });

    it("refuses what it cannot read, as unclassified, naming the line", () => {
        const cases = [
            ['const a = "x', /unterminated string at line 1/],
            ["\n\nconst a = 'x\n';", /unterminated string at line 3/],
            ["const a = `x ${1} y", /unterminated template literal at line 1/],
            ["const a = `x ${1", /an unclosed "\$\{" at line 1/],
            ["/* x", /unterminated comment at line 1/],
            ["a = /x", /unterminated regular expression at line 1/],
            ["a = /x\\", /unterminated regular expression at line 1/],
            ["a\\u0062 = 1", /an identifier written with an escape at line 1/],
            ["\\u0061 = 1", /an identifier written with an escape at line 1/],
            ["a = 1 @ 2", /a character that is not JavaScript \(U\+0040\) at line 1/],
            ["a = (1", /an unclosed "\(" at line 1/],
            ["a = 1)", /an unbalanced "\)" at line 1/],
            ["a = [1)", /an unbalanced "\)" at line 1/],
            ["a = 1}", /an unbalanced "\}" at line 1/],
            ["a = 3in", /a number the build cannot read at line 1/],
            ["a++ / 2", /a slash after "\+\+" \(division or regular expression: not decided\) at line 1/],
            ["{} /x/", /a slash after "\}"/],
            ["let /x/", /a slash after "let"/],
            ["a = /import/", /a loader word inside a regular expression literal at line 1/],
            ["a = b /REQUIRE/i.c", null],
        ];
        for (const [text, why] of cases) {
            if (why === null) {
                assert.equal(tokenize(text).some((t) => t.t === "regex"), false, text);
                continue;
            }
            assert.throws(() => tokenize(text), (e) => e instanceof ScanRefusal && e.kind === "unclassified" && why.test(e.message), text);
        }
    });
});

describe("module-loads: cook", () => {
    it("reads the escapes a module may contain, and returns null for the rest", () => {
        assert.equal(cook("plain"), "plain");
        assert.equal(cook("req\\x75ire"), "require");
        assert.equal(cook("\\u0072equire"), "require");
        assert.equal(cook("\\u{72}equire"), "require");
        assert.equal(cook("a\\\nb\\\r\nc"), "abc");
        assert.equal(cook("\\n\\t\\\\\\'\\q\\0"), "\n\t\\'q\0");
        for (const bad of ["\\x7", "\\xzz", "\\u12", "\\u{}", "\\u{110000}", "\\u{12", "\\1", "\\08", "\\"]) assert.equal(cook(bad), null, bad);
    });
});

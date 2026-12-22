// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// T1.00a: the token scan behind the installer build's "nothing from the network" rule
// (tools/module-loads.mjs), checked on its own: what the tokenizer makes of comments, strings,
// template literals and regular expressions, what the classifier returns, and the kind of each
// refusal. Nothing calls the scan yet: the build that uses it arrives in part 3 of T1.00a, and
// this file is the only test of it until then. Every installer mutant in
// tools/guard-mutations.mjs that edits tools/module-loads.mjs is killed by a test here.
// T1.00a2a: this part tests the tokenizer and cook; the scanLoads tests, and the tokenizer
// tests that prove a refusal through scanLoads as well, arrive with the classifier in T1.00a2b.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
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

    it("reads a string with a line continuation, for each line end", () => {
        for (const end of ["\n", "\r", "\r\n"]) {
            assert.deepEqual(kinds(`'a\\${end}b';`), [`str:'a\\${end}b'`, "punct:;"]);
            assert.deepEqual(kinds(`'\\${end}';`), [`str:'\\${end}'`, "punct:;"]);
        }
    });

    it("refuses what it cannot read, as unclassified, naming the line", () => {
        const cases = [
            ['const a = "x', /unterminated string at line 1/],
            ["\n\nconst a = 'x\n';", /unterminated string at line 3/],
            ["const a = `x ${1} y", /unterminated template literal at line 1/],
            ["const a = `x ${1", /an unclosed "\$\{" at line 1/],
            ["/* x", /unterminated comment at line 1/],
            ["/*/ a", /unterminated comment at line 1/],
            ["a = /x", /unterminated regular expression at line 1/],
            ["a = /x\\", /unterminated regular expression at line 1/],
            ["a = /x\\\ny/", /unterminated regular expression at line 1/],
            ["a\\u0062 = 1", /an identifier written with an escape at line 1/],
            ["\\u0061 = 1", /an identifier written with an escape at line 1/],
            ["a = 1 @ 2", /a character that is not JavaScript \(U\+0040\) at line 1/],
            ["a = (1", /an unclosed "\(" at line 1/],
            ["a = 1)", /an unbalanced "\)" at line 1/],
            ["a = [1)", /an unbalanced "\)" at line 1/],
            ["a = 1}", /an unbalanced "\}" at line 1/],
            ["a = 3in", /a number the build cannot read at line 1/],
            ["a = 0b12", /a number the build cannot read at line 1/],
            ["a = 3\\u0061", /a number the build cannot read at line 1/],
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

    // The review of PR #22 at ac80d4f and the plan for T1.00a2a: each form below is read in one
    // way by a module and in another by a script, by CommonJS or by a reader of the text, so it is
    // refused with its reason. One test per refusal: removing the refusal turns that test red.
    const refuses = (text, why) => assert.throws(() => tokenize(text), (e) => e instanceof ScanRefusal && e.kind === "unclassified" && why.test(e.message), JSON.stringify(text));

    it("refuses a leading byte-order mark, which would hide a hashbang line", () => {
        refuses("\ufeffa;", /a byte-order mark at line 1/);
        refuses('\ufeff#!/usr/bin/env node /*\nawait import("node:https"); /* */', /a byte-order mark at line 1/);
        assert.deepEqual(kinds("a\ufeff;"), ["id:a", "punct:;"]);
    });

    it("refuses a hashbang line", () => {
        refuses("#!/usr/bin/env node\na;", /a hashbang line at line 1/);
        refuses("#!", /a hashbang line at line 1/);
        assert.deepEqual(kinds("o.#a"), ["id:o", "punct:.", "punct:#", "id:a"]);
    });

    it("refuses the HTML-like comment <!-- outside a string or a comment", () => {
        for (const text of ["<!-- x", "a;\n<!-- x", "a<!--b"]) refuses(text, /an HTML-like comment \(<!--\)/);
        assert.deepEqual(kinds("'<!--' // <!--\n/* <!-- */ `<!--`"), ["str:'<!--'", "tpl:`<!--`"]);
    });

    it("refuses the HTML-like comment --> wherever it stands outside a string or a comment", () => {
        for (const text of ["--> x", "a;\n--> x", "a; /*\n*/ --> x", "a --> b"]) refuses(text, /an HTML-like comment \(-->\)/);
        assert.deepEqual(kinds("'-->' // -->\n/* --> */ a-- > b"), ["str:'-->'", "id:a", "punct:--", "punct:>", "id:b"]);
    });

    it("refuses U+2028 and U+2029 in code and at the end of a line comment", () => {
        for (const [c, name] of [["\u2028", "2028"], ["\u2029", "2029"]]) {
            const why = new RegExp(`a line separator \\(U\\+${name}\\) outside a string`);
            refuses(`a;${c}b;`, why);
            refuses(`// c${c}import("node:https");`, why);
            assert.deepEqual(kinds(`'${c}'`), [`str:'${c}'`]);
        }
    });

    it("refuses U+2028 and U+2029 in a block comment", () => {
        refuses("/* \u2028 */ a", /a line separator \(U\+2028\) outside a string/);
        refuses("/* \u2029 */ a", /a line separator \(U\+2029\) outside a string/);
    });

    it("refuses U+2028 and U+2029 in the text of a template literal", () => {
        refuses("`\u2028`", /a line separator \(U\+2028\) outside a string/);
        refuses("`a ${b}\u2029`", /a line separator \(U\+2029\) outside a string/);
        refuses("`\\\u2028`", /a line separator \(U\+2028\) outside a string/);
    });

    it("refuses a slash that begins a line when the line before does not end its statement", () => {
        for (const text of ["let x\n/re/g", "a = 1\n/re/g.exec(b)", "f(a)\n/b/g", "a // c\n/b/g", "a /*\n*/ /b/g"]) {
            refuses(text, /a slash first on its line after a value/);
        }
        assert.deepEqual(kinds("a;\n/re/g"), ["id:a", "punct:;", "regex:/re/g"]);
        assert.deepEqual(kinds("a /\nb"), ["id:a", "punct:/", "id:b"]);
        assert.deepEqual(kinds("f(\n/re/g)"), ["id:f", "punct:(", "regex:/re/g", "punct:)"]);
    });

    it("refuses a slash after await or yield, an operator in some code and a name in other", () => {
        for (const word of ["await", "yield"]) {
            refuses(`${word} /a/g`, new RegExp(`a slash after "${word}"`));
            refuses(`${word}\n/a/g`, new RegExp(`a slash after "${word}"`));
            assert.deepEqual(kinds(`o.${word} / 2`), ["id:o", "punct:.", `id:${word}`, "punct:/", "num:2"]);
        }
    });

    it("refuses await or yield with no operand after it, which is a plain name", () => {
        for (const word of ["await", "yield"]) {
            const why = new RegExp(`"${word}" used as a name`);
            for (const after of ["", ";", " = 1", ")", ", a", ".a", " => a", "++", " in a", " instanceof a", " of a", " as a", "\nif (a) b;"]) {
                refuses(after === ")" ? `(${word})` : `${word}${after}`, why);
            }
        }
        refuses("await * 2", /"await" used as a name/);
    });

    it("refuses await or yield where a name is declared or an operator cannot stand", () => {
        for (const word of ["await", "yield"]) {
            const why = new RegExp(`"${word}" used as a name`);
            for (const before of ["function ", "function* ", "new "]) refuses(`${before}${word}(a)`, why);
            for (const text of [`class ${word} {}`, `class A extends ${word} {}`, `import ${word} from "./x.js"`, `import * as ${word} from "./x.js"`, `let ${word}\na`, `const ${word}\na`, `var ${word}\na`]) refuses(text, why);
        }
    });

    it("accepts await and yield as operators and as property names", () => {
        for (const text of ["await f()", "await (a)", "await [a]", "await import('./x.js')", "await new A()", "await this.a", "await `a`", "await 'a'", "await 1", "await { a }", "a * await (b)", "!await a", "await !a",
            "yield a", "yield* a", "yield { a }", "await await a", "o.await", "o?.await = 1", "o.await(a)", "o.#await", "#await in o", "o.as\nawait f()", "o.yield;", "for await (const a of b) c;"]) {
            assert.doesNotThrow(() => tokenize(text), text);
        }
    });

    // The audit of 2026-12-22 asked for a sign after await. The tokens are the same whether the word
    // is an operator or a name, so each of these signs is accepted; every other sign is refused.
    it("accepts await and yield before each sign that can open an operand, and no other sign", () => {
        for (const word of ["await", "yield"]) {
            for (const sign of ["+", "-", "!", "~"]) assert.deepEqual(kinds(`${word} ${sign} a`), [`id:${word}`, `punct:${sign}`, "id:a"]);
            for (const [open, close] of ["()", "[]", "{}"]) assert.deepEqual(kinds(`${word} ${open}a${close}`), [`id:${word}`, `punct:${open}`, "id:a", `punct:${close}`]);
            assert.deepEqual(kinds(`${word} +`), [`id:${word}`, "punct:+"]);
            for (const sign of ["%", "&&", "||", "??", "==", "===", "<", ">", "&", "|", "^", "**", "+=", "?", ":"]) refuses(`${word} ${sign} a`, new RegExp(`"${word}" used as a name`));
        }
    });

    it("reads every file of the relay's own source", () => {
        const files = ["src", "host"].flatMap((d) => readdirSync(new URL(`../${d}/`, import.meta.url), { recursive: true }).map((f) => `${d}/${f.replaceAll("\\", "/")}`)).filter((f) => f.endsWith(".js"));
        assert.ok(files.length > 20, `only ${files.length} files`);
        for (const f of files) assert.doesNotThrow(() => tokenize(readFileSync(new URL(`../${f}`, import.meta.url), "utf8")), f);
    });
});

describe("module-loads: cook", () => {
    it("reads the escapes a module may contain, and returns null for the rest", () => {
        assert.equal(cook("plain"), "plain");
        assert.equal(cook("req\\x75ire"), "require");
        assert.equal(cook("\\u0072equire"), "require");
        assert.equal(cook("\\u{72}equire"), "require");
        assert.equal(cook("\\u{10ffff}"), "\u{10ffff}");
        assert.equal(cook("a\\\nb\\\r\nc"), "abc");
        assert.equal(cook("a\\\u2028b\\\u2029c"), "abc");
        assert.equal(cook("\\n\\t\\\\\\'\\q\\0"), "\n\t\\'q\0");
        for (const bad of ["\\x7", "\\xzz", "\\u12", "\\u{}", "\\u{110000}", "\\u{12", "\\1", "\\08", "\\"]) assert.equal(cook(bad), null, bad);
    });
});

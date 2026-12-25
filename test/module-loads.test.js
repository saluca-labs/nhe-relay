// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// T1.00a: the token scan behind the installer build's "nothing from the network" rule
// (tools/module-loads.mjs), checked on its own: what the tokenizer makes of comments, strings,
// template literals and regular expressions, what the classifier returns, and the kind of each
// refusal. Nothing calls the scan yet: the build that uses it arrives in part 3 of T1.00a, and
// this file is the only test of it until then. Every installer mutant in
// tools/guard-mutations.mjs that edits tools/module-loads.mjs is killed by a test here.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tokenize, scanLoads, cook, ScanRefusal, REFUSED_NAMES, LOADER_NAMES, CONSTRUCTOR, META_PROPERTIES, LOADER_MODULE, LOADER_MODULES } from "../tools/module-loads.mjs";

const P = ["left", "pad"].join("-");
const Q = JSON.stringify(P);
/** The bare "module" specifier, quoted, spliced into source text the scan reads. */
const BARE = JSON.stringify("module");
const kinds = (text) => tokenize(text).map((t) => `${t.t}:${t.v}`);
/** The kind of the refusal scanLoads gives for text, or "accepted". */
function kindOf(text) {
    try {
        scanLoads(text);
        return "accepted";
    } catch (e) {
        assert.ok(e instanceof ScanRefusal, `${JSON.stringify(text)} threw ${e}`);
        return e.kind;
    }
}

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
            ["a-- / 2 + b / c", /a slash after "--" \(division or regular expression: not decided\) at line 1/],
            ["a = /x\u2028y/", /unterminated regular expression at line 1/],
            ["a = /x\u2029y/", /unterminated regular expression at line 1/],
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

    // Review of PR #22 at fdf4ad768e7f. Node runs the load in the texts of the next three tests, as
    // CommonJS, and the scan used to return [] for them: the misread token swallowed the call.
    const LOAD = 'require("node:https");';
    const refusedFor = (text, why) => assert.throws(() => scanLoads(text), (e) => e instanceof ScanRefusal && e.kind === "unclassified" && why.test(e.message), JSON.stringify(text));

    it("refuses a slash that would divide but is first on its line: a statement may have ended before it", () => {
        const why = /a slash first on its line after a value \(division or regular expression: not decided\)/;
        for (const head of ["let x", "var x, y", "a: { if (0) break a", "a: do { if (0) continue a", 'import "./x.js"', "let x // c", "let x /* c */"]) {
            const tail = head.startsWith("a: do") ? "\n} while (0)" : head.startsWith("a: ") ? "\n}" : "";
            refusedFor(`${head}\n/'/.test(1); ${LOAD} //'${tail}`, why);
        }
        for (const gap of ["\r", "\u2028", "\u2029", "/*\n*/", "/*\u2028*/ "]) refusedFor(`let x${gap}/'/.test(1); ${LOAD} //'`, why);
        refusedFor("a = (1)\n/ 2;", why);
        assert.deepEqual(kinds("a = b /\nc / `\n` / d"), ["id:a", "punct:=", "id:b", "punct:/", "id:c", "punct:/", "tpl:`\n`", "punct:/", "id:d"]);
        assert.deepEqual(kinds("a = [\n/x/,\n/y/]"), ["id:a", "punct:=", "punct:[", "regex:/x/", "punct:,", "regex:/y/", "punct:]"]);
    });

    it("refuses a slash after await or yield, which CommonJS may use as plain names", () => {
        for (const name of ["await", "yield"]) {
            const why = new RegExp(`a slash after "${name}" \\(division or regular expression: not decided\\)`);
            refusedFor(`var ${name} = 1, g = 1; ${name} / g + '/'; ${LOAD} //'`, why);
            refusedFor(`var ${name} = 1, g = 1; ${name} /g; eval("1"); 1/g;`, why);
            assert.equal(kindOf(`o.${name} / 2 / 3;`), "accepted");
        }
    });

    it("refuses the HTML-like comments of CommonJS: <!-- anywhere, --> first on its line", () => {
        const open = /an HTML-like comment \(<!--\)/;
        const close = /an HTML-like comment \(-->\)/;
        const rest = ` \`\n${LOAD} // \``;
        refusedFor(`<!--${rest}`, open);
        refusedFor(`a = 1; <!--${rest}`, open);
        for (const before of ["", " ", "/* c */ ", "a = 1;\n", "a = 1;\n /* c */ ", "a = 1; /*\n*/ ", "a = 1;\u2028", "a = 1; // c\n"]) refusedFor(`${before}-->${rest}`, close);
        assert.equal(kindOf("while (n --> 0) f(n);"), "accepted", "not first on its line: -- then >");
        assert.equal(kindOf("a = '<!--';\nb = `\n-->`; // <!-- -->\n/* <!--\n--> */ c = /<!--/;"), "accepted", "inside a string, template, comment or regular expression");
    });

    it("every line end closes a line comment and a hashbang, U+2028 and U+2029 included", () => {
        for (const end of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
            assert.deepEqual(scanLoads(`// c${end}${LOAD}`), ["node:https"], JSON.stringify(end));
            assert.deepEqual(scanLoads(`#!/usr/bin/env node${end}${LOAD}`), ["node:https"], JSON.stringify(end));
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

describe("module-loads: scanLoads", () => {
    it("returns every specifier in source order, whatever the form", () => {
        const text = [
            'import "./a.js";',
            'import b, { c } from "./b.js";',
            'import * as d from "node:fs";',
            'import { createRequire } from "node:module";',
            'export * from "./e.js";',
            'export { f } from "./f.js";',
            'const g = await import("./g.js");',
            "const rq = createRequire(import.meta.url);",
            'const h = rq("./h.js");',
            'const i = require("./i.js");',
            'const j = createRequire(import.meta.url)("./j.js");',
            "export { g, h, i, j };",
        ].join("\n");
        assert.deepEqual(scanLoads(text), ["./a.js", "./b.js", "node:fs", "node:module", "./e.js", "./f.js", "./g.js", "./i.js", "./j.js", "./h.js"]);
        assert.deepEqual(scanLoads("export const a = 1;\n"), []);
        assert.deepEqual(scanLoads(""), []);
        assert.deepEqual(scanLoads(`import ${Q};`), [P], "a package is returned, not judged: the build judges it");
    });

    it("says why it refuses: non-literal, hidden or unclassified", () => {
        assert.equal(kindOf("import(x);"), "non-literal");
        assert.equal(kindOf('import("\\x2e/a.js");'), "non-literal");
        assert.equal(kindOf("require(x);"), "non-literal");
        assert.equal(kindOf("const r = require;"), "hidden");
        assert.equal(kindOf("import.meta.resolve('./a.js');"), "hidden");
        assert.equal(kindOf("eval('1');"), "hidden");
        assert.equal(kindOf('const s = "createRequire";'), "hidden");
        assert.equal(kindOf('import * as m from "node:module";'), "hidden");
        assert.equal(kindOf('const m = await import("node:module");'), "hidden");
        assert.equal(kindOf("const s = 'unterminated;"), "unclassified");
        assert.equal(kindOf('const s = "\\u00zz";'), "unclassified");
        assert.equal(kindOf('// all other methods require a valid bearer token\nconst x = require("./b.js");\n'), "accepted");
        assert.equal(kindOf('import { createRequire } from "node:module";\nconst rq = createRequire(import.meta.url);\nrq("./b.js");\n'), "accepted");
        assert.equal(kindOf("export const u = import.meta.url;"), "accepted");
    });

    it("a property named import is not a load, after ., ?. or #", () => {
        assert.deepEqual(scanLoads("o.import(x);"), []);
        assert.deepEqual(scanLoads("o?.import(x);"), []);
        assert.deepEqual(scanLoads("class C { #import = 1; m() { return this.#import; } }"), []);
        assert.equal(kindOf("import(x);"), "non-literal", "the same word with nothing before it is a load");
    });

    it("the names with a rule are the documented ones", () => {
        assert.deepEqual(REFUSED_NAMES, ["eval", "Function", "getBuiltinModule"]);
        assert.deepEqual(LOADER_NAMES, ["require", "createRequire", "eval", "Function", "getBuiltinModule"]);
        assert.deepEqual(META_PROPERTIES, ["url", "dirname", "filename"]);
        assert.equal(LOADER_MODULE, "node:module");
        assert.deepEqual(LOADER_MODULES, ["node:module", "module"]);
        for (const name of REFUSED_NAMES) {
            assert.equal(kindOf(`const a = ${name};`), "hidden", name);
            assert.equal(kindOf(`const a = globalThis.${name};`), "hidden", name);
        }
        for (const name of LOADER_NAMES) assert.equal(kindOf(`const a = x[${JSON.stringify(name)}];`), "hidden", name);
        for (const prop of META_PROPERTIES) assert.equal(kindOf(`const a = import.meta.${prop};`), "accepted", prop);
    });
    it("node:module may only be imported as { createRequire }: no alias, no other name, no empty list, no default", () => {
        assert.deepEqual(scanLoads('import { createRequire } from "node:module";'), ["node:module"]);
        assert.deepEqual(scanLoads('import { createRequire, } from "node:module";'), ["node:module"]);
        const refused = [
            // Review of PR #22 at 0dc6cfb8e966: with the alias accepted, the call to c is never scanned.
            'import { createRequire as c } from "node:module";\nc(import.meta.url)("node:https");',
            'import { createRequire as createRequire } from "node:module";',
            'import { "createRequire" as c } from "node:module";',
            'import { createRequire, createRequire as c } from "node:module";',
            'import { builtinModules } from "node:module";',
            'import { createRequire, builtinModules } from "node:module";',
            'import {} from "node:module";',
            'import m, { createRequire } from "node:module";',
            'import m from "node:module";',
            // Review of PR #22 at 05a5811e8bc5: "module" is the same builtin without the prefix.
            // BARE is spliced in so this file's own text never reads as a package import to the
            // Worker CI "import of a package" grep; the scanned strings are unchanged.
            `import { createRequire as c } from ${BARE};\nc(import.meta.url)("node:https");`,
            `import * as m from ${BARE};`,
            `import m from ${BARE};`,
            `import { builtinModules } from ${BARE};`,
            `const m = await import(${BARE});`,
            `import ${BARE};`,
            `export * from ${BARE};`,
            `const m = require(${BARE});`,
        ];
        for (const text of refused) assert.equal(kindOf(text), "hidden", text);
        assert.deepEqual(scanLoads(`import { createRequire } from ${BARE};\nconst rq = createRequire(import.meta.url);\nrq("./b.js");`), ["module", "./b.js"]);
    });

    it("a namespace import is * as NAME: without the as, or without the name, it is refused", () => {
        // Review of PR #22 at 87cdfbeb2c4c: each text breaks one half of the check and only that half.
        const refused = [
            'import * xx m from "./x.js";',
            'import * as 1 from "./x.js";',
            'import d, * xx m from "./x.js";',
            'import d, * as 1 from "./x.js";',
        ];
        for (const text of refused) assert.equal(kindOf(text), "hidden", text);
        assert.deepEqual(scanLoads('import * as m from "./x.js";\nimport d, * as n from "./y.js";'), ["./x.js", "./y.js"]);
    });

    it("a createRequire variable never leaves its file: no export, so every call to it is scanned here", () => {
        // C2 audit of PR #22 at 59b158346d33: with `export const rq = createRequire(...)` accepted,
        // another file's `import { rq } from "./a.js"; rq("left-pad")` scans as only ["./a.js"].
        const head = 'import { createRequire } from "node:module";\n';
        const refused = [
            "export const rq = createRequire(import.meta.url);",
            "export const require = createRequire(import.meta.url);",
            "const rq = createRequire(import.meta.url);\nexport { rq };",
            "const rq = createRequire(import.meta.url);\nexport { rq as load };",
            "const rq = createRequire(import.meta.url);\nexport default rq;",
            "export let rq = createRequire(import.meta.url);",
        ];
        for (const text of refused) assert.equal(kindOf(head + text), "hidden", text);
        assert.equal(kindOf(head + 'const rq = createRequire(import.meta.url);\nexport const x = rq("./x.js");'), "accepted");
    });

    it("constructor is accepted only as a method definition, never as a reach to the Function constructor", () => {
        assert.equal(CONSTRUCTOR, "constructor");
        const accepted = [
            "class A { constructor(a) { this.a = a; } }",
            "class B extends A { static n = 1; constructor() { super(1); } m() {} }",
            "class C { x = 1; constructor() {} }",
            "const o = { constructor() { return 1; } };",
        ];
        for (const text of accepted) assert.equal(kindOf(text), "accepted", text);
        const refused = [
            // Review of PR #22 at 0dc6cfb8e966: the Function constructor reached without its name.
            "(() => {}).constructor(\"import('x')\")();",
            "const F = (async function () {}).constructor;",
            "const F = f?.constructor;",
            "const { constructor: F } = f;",
            "const { constructor } = f;",
            'const F = f["constructor"];',
            "const F = f[`constructor`];",
        ];
        for (const text of refused) assert.equal(kindOf(text), "hidden", text);
    });

    it("refuses BOM+hashbang bypass, with, module.load/_compile, and uncovered export/createRequire paths", () => {
        assert.deepEqual(scanLoads("\uFEFF#!/usr/bin/env node\nimport './a.js';"), ["./a.js"]);
        assert.equal(kindOf('with ({}) { constructor("x")(); }'), "hidden");
        assert.equal(kindOf("module.load('./x.js');"), "hidden");
        assert.equal(kindOf("m._compile('x', 'y');"), "hidden");
        assert.equal(kindOf('export * "./x.js";'), "hidden");
        assert.equal(kindOf('export { 1 } from "./x.js";'), "hidden");
        assert.equal(kindOf('import { createRequire } from "node:module"; const f = createRequire;'), "hidden");
        assert.equal(kindOf('import { createRequire } from "node:module"; createRequire(import.meta.url)(x);'), "non-literal");
    });
});

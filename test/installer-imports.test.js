// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// T1.00a: what the installer build accepts as a module load. Review of PR #18 at aee4736f98db
// showed the text scan signing a bare package import in six valid forms; the build now decides
// from the module's tokens (tools/module-loads.mjs). One case per form, each run through
// collectModules exactly as the build runs it, against a throwaway source tree.
//
// The Worker CI zero-dependency grep reads test sources, so the package name is built at run
// time and never written after the word from.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectModules } from "../tools/build-installer.mjs";

const work = mkdtempSync(join(tmpdir(), "nhe-installer-imports-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));

const P = ["left", "pad"].join("-");
const Q = JSON.stringify(P);
const ALL = ["host/a.js", "host/b.js", "host/server.js"];
const NO_B = ["host/a.js", "host/server.js"];

const BARE = /^host\/a\.js imports "left-pad", which is not a relative module or a node: builtin/;
const NON_LITERAL = /^host\/a\.js loads a module whose specifier is not a string literal/;
const HIDDEN = /^host\/a\.js uses a module loader in a form the build cannot follow/;
const UNCLASSIFIED = /^host\/a\.js cannot be fully classified/;
const NOT_PLAIN_PATH = /^host\/a\.js imports ".*", which is not a plain relative path to a \.js or \.mjs file/;

let n = 0;
/** What the build collects from a tree whose host/a.js is text (host/server.js imports it). */
function collect(text) {
    const root = join(work, `t${n++}`);
    mkdirSync(join(root, "host"), { recursive: true });
    writeFileSync(join(root, "host", "server.js"), 'import http from "node:http";\nimport { a } from "./a.js";\n');
    writeFileSync(join(root, "host", "b.js"), "export const b = 1;\nexport default 2;\n");
    writeFileSync(join(root, "host", "a.js"), text);
    return collectModules("host/server.js", root);
}
const refused = (text, why) => assert.throws(() => collect(text), (e) => why.test(e.message) || assert.fail(`${JSON.stringify(text)} was refused with: ${e.message}`), JSON.stringify(text));
const accepted = (text, list) => assert.deepEqual(collect(text), list, JSON.stringify(text));

describe("build-installer: the six forms review aee4736f98db found signed", () => {
    it("import with a space before its parenthesis", () => refused(`export const a = await import (${Q});\n`, BARE));
    it("a named import with no space around the braces", () => refused(`import{a}from${Q};\n`, BARE));
    it("a side-effect import with no space before the quote", () => refused(`import${Q};\nexport const a = 1;\n`, BARE));
    it("a namespace import with no space after import", () => refused(`import*as x from${Q};\nexport const a = x;\n`, BARE));
    it("an export from a package with no spaces", () => refused(`export{a}from${Q};\n`, BARE));
    it("import with its parenthesis on the next line", () => refused(`export const a = await import\n(${Q});\n`, BARE));
});

describe("build-installer: every static form is classified", () => {
    it("refuses each import and export form that names a package", () => {
        const forms = [
            `import d from ${Q};`,
            `import d,{a}from${Q};`,
            `import d,*as n from${Q};`,
            `import d, { a as b, c, } from ${Q};`,
            `import {\n    a,\n    b as c,\n} from\n${Q};`,
            `import { "odd name" as a } from ${Q};`,
            `import {} from ${Q};`,
            `const z = 1;import${Q};`,
            `export*from${Q};`,
            `export * as n from ${Q};`,
            `export * as "odd name" from ${Q};`,
            `export { a as b, c } from ${Q};`,
            `export { a }\nfrom\n${Q};`,
            `export {} from ${Q};`,
        ];
        for (const f of forms) refused(f + "\n", BARE);
    });

    it("follows each form when it names a relative module", () => {
        const forms = [
            'import d from "./b.js";',
            'import d,{b}from"./b.js";',
            'import d,*as n from"./b.js";',
            'import"./b.js";',
            'import*as n from"./b.js";',
            'import{b as c,}from"./b.js";',
            'export*from"./b.js";',
            'export * as n from "./b.js";',
            'export{b}from"./b.js";',
            'export const a = await import ("./b.js");',
            'export const a = await import\n(\n"./b.js"\n);',
            "export const a = await import('./b.js');",
        ];
        for (const f of forms) accepted(f + "\n", ALL);
    });

    it("an export with no from clause, and import and export as property names, load nothing", () => {
        accepted("const a = 1;\nexport { a };\nexport default a;\nexport const o = { v: 1 };\nexport const p = o.import ?? o.export;\n", NO_B);
    });

    it("refuses an import or export it cannot classify (a proposal form, a keyword as a key)", () => {
        for (const f of [`import defer * as x from ${Q};`, `import source x from ${Q};`, `import.source(${Q});`, "const o = { import: 1 };", `import a b from ${Q};`, `import { a b } from ${Q};`, `import * x from ${Q};`, `export * as from ${Q};`, `export { a + b } from ${Q};`, `import from ${Q};`]) {
            refused(f + "\n", HIDDEN);
        }
    });
});

describe("build-installer: comments between tokens", () => {
    it("a comment anywhere inside a load does not hide it", () => {
        const forms = [
            `export const a = await import/*c*/(/*c*/${Q}/*c*/);`,
            `export const a = await import // c\n(${Q});`,
            `import/**/{a}/**/from/**/${Q};`,
            `import/* from "./b.js" */${Q};`,
            `export/*c*/{a}/*c*/from/*c*/${Q};`,
            `export const a = require/*c*/(${Q});`,
            `export const a = require // (\n(${Q});`,
            `import { createRequire } from "node:module";\nexport const a = createRequire/*c*/(import.meta.url)/*c*/(${Q});`,
        ];
        for (const f of forms) refused(f + "\n", BARE);
    });

    it("the same forms with a relative module are followed", () => {
        accepted('export const a = await import/*c*/(/*c*/"./b.js"/*c*/);\n', ALL);
        accepted('import/**/{b}/**/from/**/"./b.js";\n', ALL);
        accepted('export const a = await import // c\n("./b.js");\n', ALL);
    });

    it("a load that is only written in a comment, a string or template text is not a load", () => {
        const text = [
            `// import ${Q}; require(${Q})`,
            `/* import x from ${Q};\n   import(${Q}) */`,
            `/** @type {import("./b.js").b} */`,
            `const s = 'import(${Q})';`,
            `const d = "require(${P}) // not a comment";`,
            "const t = `import(" + Q + ") ${1 + 1} from " + Q + " ${`nested ${2}`} require`;",
            "export const a = [s, d, t, 4 / 2, /[/\"'`]\\//g];",
        ].join("\n");
        accepted(text + "\n", NO_B);
    });
});

describe("build-installer: the specifier must be a plain string literal", () => {
    it("refuses an escape inside the specifier, whatever it decodes to", () => {
        const forms = [
            'export const a = await import("\\x6ceft-pad");',
            'import "\\u006ceft-pad";',
            'import d from "\\u{6c}eft-pad";',
            'export * from "\\154eft-pad";',
            'export const a = await import("./b\\u002ejs");',
            'export const a = await import("./b.js\\\n");',
            "export const a = require('\\x2e/b.js');",
        ];
        for (const f of forms) refused(f + "\n", NON_LITERAL);
    });

    it("refuses a template, an expression, a second argument or no argument", () => {
        const forms = [
            "export const a = await import(`" + P + "`);",
            "export const a = await import(`./b.js`);",
            'export const a = await import("./b" + ".js");',
            'export const a = await import("./b.js", { with: {} });',
            'export const a = await import("./b.js",);',
            "export const a = await import();",
            `export const a = await import((${Q}));`,
            "export const a = require(`./b.js`);",
            'export const a = require("./b.js", 1);',
            "import d from `./b.js`;",
            "export * from x;",
        ];
        for (const f of forms) refused(f + "\n", NON_LITERAL);
    });

    it("refuses a relative specifier that is not a plain path to a .js or .mjs file", () => {
        for (const spec of ["./b.json", "./b.js?v=1", "./b.js#x", "./%62.js", "./b", "./b.node", "./", "./b .js"]) {
            refused(`import ${JSON.stringify(spec)};\n`, NOT_PLAIN_PATH);
        }
        refused('import "../../outside.js";\n', /^host\/a\.js imports \.\.\/\.\.\/outside\.js, which leaves the repository/);
        for (const spec of ["file:///b.js", "data:text/javascript,1", "https://example.com/b.js", "#internal", ".", "..", "fs", "/b.js"]) {
            refused(`import ${JSON.stringify(spec)};\n`, /^host\/a\.js imports ".*", which is not a relative module or a node: builtin/);
        }
    });
});

describe("build-installer: require with odd spacing", () => {
    it("refuses a package however the call is spaced", () => {
        const forms = [
            `export const a = require (${Q});`,
            `export const a = require\n(\n    ${Q}\n);`,
            `export const a = require\t(\t${Q}\t);`,
            `export const a = module . require ( ${Q} );`,
            `export const a = module\n    .require(${Q});`,
            `export const a = process.mainModule.require(${Q});`,
            `export const a = require(${Q}).x;`,
        ];
        for (const f of forms) refused(f + "\n", BARE);
        accepted('export const a = require\n    ( "./b.js" );\n', ALL);
    });

    it("refuses require used in any way but a direct call", () => {
        const forms = [
            `export const a = require?.(${Q});`,
            `export const a = require.call(null, ${Q});`,
            `export const a = require.resolve(${Q});`,
            `export const a = (require)(${Q});`,
            `export const a = (0, require)(${Q});`,
            "const { require } = module;\nexport const a = 1;",
            `const r = require;\nexport const a = r(${Q});`,
            `export const a = [${Q}].map(require);`,
        ];
        for (const f of forms) refused(f + "\n", HIDDEN);
        refused("function require(x) {}\nexport const a = 1;\n", NON_LITERAL);
    });
});

describe("build-installer: createRequire", () => {
    const IMPORT = 'import { createRequire } from "node:module";\n';

    it("refuses a package through every accepted way of using createRequire", () => {
        const forms = [
            `${IMPORT}export const a = createRequire(import.meta.url)(${Q});`,
            `${IMPORT}export const a = createRequire (import.meta.url) (${Q});`,
            `${IMPORT}export const a = createRequire(new URL("./x.js", import.meta.url))(${Q});`,
            `${IMPORT}const rq = createRequire(import.meta.url);\nexport const a = rq(${Q});`,
            `${IMPORT}const rq = createRequire(import.meta.url);\nexport const a = rq\n(${Q});`,
            `${IMPORT}const require = createRequire(import.meta.url);\nexport const a = require(${Q});`,
            `${IMPORT}export const a = () => rq(${Q});\nconst rq = createRequire(import.meta.url);`,
            `export const a = process.binding.createRequire(import.meta.url)(${Q});`,
        ];
        for (const f of forms) refused(f + "\n", BARE);
    });

    it("follows a relative module through createRequire", () => {
        accepted(`${IMPORT}const rq = createRequire(import.meta.url);\nexport const a = rq("./b.js");\n`, ALL);
        accepted(`${IMPORT}const require = createRequire(import.meta.url);\nexport const a = require("./b.js");\n`, ALL);
        accepted(`${IMPORT}export const a = createRequire(import.meta.url)("./b.js");\n`, ALL);
    });

    it("refuses a non-literal call of createRequire or of the name bound to it", () => {
        const forms = [
            `${IMPORT}export const a = createRequire(import.meta.url)(process.env.X);`,
            `${IMPORT}const rq = createRequire(import.meta.url);\nexport const a = rq(process.env.X);`,
            `${IMPORT}const rq = createRequire(import.meta.url);\nexport const a = rq("./b" + ".js");`,
        ];
        for (const f of forms) refused(f + "\n", NON_LITERAL);
    });

    it("refuses createRequire renamed, passed on, re-exported or taken from anywhere but node:module", () => {
        const forms = [
            `import { createRequire as cr } from "node:module";\nexport const a = cr(import.meta.url)(${Q});`,
            `import * as m from "node:module";\nexport const a = 1;`,
            `import m from "node:module";\nexport const a = 1;`,
            `import m, { createRequire } from "node:module";\nexport const a = 1;`,
            `import { createRequire, register } from "node:module";\nexport const a = 1;`,
            `import "node:module";\nexport const a = 1;`,
            `export const a = await import("node:module");`,
            `export { createRequire } from "node:module";`,
            `export * from "node:module";`,
            `export const a = require("node:module");`,
            `import { createRequire } from "./b.js";\nexport const a = 1;`,
            `${IMPORT}const f = (g) => g(import.meta.url);\nexport const a = f(createRequire)(${Q});`,
            `${IMPORT}const { createRequire: c } = { createRequire };\nexport const a = 1;`,
            `${IMPORT}let rq = createRequire(import.meta.url);\nexport const a = 1;`,
            `${IMPORT}var rq = createRequire(import.meta.url);\nexport const a = 1;`,
            `${IMPORT}const rq = createRequire(import.meta.url)\nexport const a = 1;`,
            `${IMPORT}const [rq] = [createRequire(import.meta.url)];\nexport const a = 1;`,
            `${IMPORT}const rq = createRequire(import.meta.url);\nexport const a = rq.resolve(${Q});`,
            `${IMPORT}const rq = createRequire(import.meta.url);\nconst r2 = rq;\nexport const a = r2(${Q});`,
            `${IMPORT}const rq = createRequire(import.meta.url);\nexport const a = [${Q}].map(rq);`,
            `${IMPORT}export const a = createRequire(import.meta.url).resolve(${Q});`,
            `${IMPORT}export const a = createRequire;`,
        ];
        for (const f of forms) refused(f + "\n", HIDDEN);
    });

    it("refuses a string literal that spells a loader name, and the names with no accepted form", () => {
        const forms = [
            `export const a = module["require"](${Q});`,
            `export const a = module['req\\x75ire'](${Q});`,
            "export const a = module[`require`](" + Q + ");",
            `import m from "./b.js";\nexport const a = m["createRequire"];`,
            `import { "createRequire" as cr } from "./b.js";\nexport const a = cr;`,
            `export const a = process["getBuiltinModule"];`,
            `export const a = process.getBuiltinModule("node:fs");`,
            `export const a = eval('import(${Q})');`,
            `export const a = globalThis.eval;`,
            `export const a = (0, globalThis["eval"])("1");`,
            `export const a = new Function("return 1");`,
            `export const a = globalThis["Function"];`,
        ];
        for (const f of forms) refused(f + "\n", HIDDEN);
    });
});

describe("build-installer: import.meta", () => {
    it("accepts import.meta.url, .dirname and .filename, however spaced", () => {
        accepted("export const a = [import.meta.url, import.meta.dirname, import.meta.filename, import . meta\n    . url, import/*c*/.meta.url];\n", NO_B);
    });

    it("refuses every other use of import.meta, and a load computed from it", () => {
        for (const f of [`export const a = import.meta.resolve(${Q});`, "export const a = import.meta;", 'export const a = import.meta["url"];', "const { url } = import.meta;\nexport const a = url;", "export const a = import.meta.main;", `export const a = import.meta.require(${Q});`, "export const a = import.metb.url;", "export const a = import.meta?.url;"]) {
            refused(f + "\n", HIDDEN);
        }
        for (const f of [`export const a = await import(import.meta.resolve(${Q}));`, 'export const a = await import(new URL("./b.js", import.meta.url));', "export const a = await import(import.meta.url);"]) {
            refused(f + "\n", NON_LITERAL);
        }
    });
});

describe("build-installer: code the tokenizer must read as the language does", () => {
    it("a load inside a template substitution is a load", () => {
        refused("export const a = `x ${await import(" + Q + ")} y`;\n", BARE);
        refused("export const a = `x ${`inner ${require(" + Q + ")}`} y`;\n", BARE);
        accepted('export const a = `x ${await import("./b.js")} y ${{ k: 1 }.k} z`;\n', ALL);
    });

    it("a division is not the start of a regular expression, and a regular expression is not a division", () => {
        refused(`const x = 4 / 2; export const a = await import(${Q}); const y = 6 / 3;\n`, BARE);
        refused(`const x = (4) / 2; export const a = await import(${Q}); const y = [6][0] / 3;\n`, BARE);
        refused(`const r = /"/; export const a = await import(${Q}); const q = /"/;\n`, BARE);
        refused(`let s = "x"; if (s) /'/.test(s); export const a = await import(${Q}); const q = /'/;\n`, BARE);
        refused(`const f = (s) => /\`/.test(s); export const a = await import(${Q}); const q = /\`/;\n`, BARE);
        refused(`const r = /[/"]/; export const a = await import(${Q}); const q = "/";\n`, BARE);
        refused(`const o = { return: 2 }; const x = o.return / 2; export const a = await import(${Q}); const y = 1 / 1;\n`, BARE);
        accepted('const x = 4 / 2 / 1; const r = /\\//g; let y = x; y /= 2; export const a = await import("./b.js");\n', ALL);
    });

    it("refuses a file it cannot fully classify", () => {
        const forms = [
            `export const a = requ\\u0069re(${Q});`,
            `export const a = \\u0072equire(${Q});`,
            `\\u0069mport ${Q};`,
            'export const a = "unterminated;',
            "export const a = `unterminated ${1};",
            "export const a = 1; /* unterminated",
            "export const a = /unterminated;",
            "export const a = { b: 1 ;",
            "export const a = (1));",
            "export const a = [1};",
            "export const a = 1 @ 2;",
            "let i = 1; export const a = i++ / 2;",
            "function f() {} /x/.test(f); export const a = 1;",
            "class C { static /x/ }",
            'export const a = "\\u00zz";',
            "export const a = 1x;",
            `export const a = /x/.test("x") ? 1 : /import(${P})/;`,
            "export const a = /a require b/;",
        ];
        for (const f of forms) refused(f + "\n", UNCLASSIFIED);
    });

    it("a hashbang line and a byte-order mark are read past", () => {
        accepted('#!/usr/bin/env node\nexport const a = await import("./b.js");\n', ALL);
        accepted('\ufeffexport const a = await import("./b.js");\n', ALL);
        refused(`#!/usr/bin/env node\nexport const a = await import(${Q});\n`, BARE);
    });
});

describe("build-installer: the relay's own source", () => {
    it("every module host/server.js reaches is fully classified", () => {
        const modules = collectModules();
        assert.ok(modules.includes("host/server.js") && modules.includes("src/relay.js"), modules.join(" "));
        assert.ok(modules.length >= 40, `only ${modules.length} modules`);
    });
});

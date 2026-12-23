// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// What a JavaScript module loads, decided from its tokens and never from a pattern over its
// text. It is for the installer build (tools/build-installer.mjs, part 3 of T1.00a), which will
// use it to refuse a module that would need the network. Nothing calls it yet.
//
// Review of PR #18 at aee4736f98db: the earlier scan was a set of regular expressions over the
// source text, and it accepted an import with a space before its parenthesis, an import with no
// space before its brace, star or quote, a bare side-effect import, an export from a package and
// an import whose parenthesis is on the next line. Patterns over text keep missing forms, so
// this file reads the module the way the language does: a tokenizer that knows comments,
// strings, template literals (and the code inside their substitutions) and regular expression
// literals, then a classifier that must account for EVERY token that can load a module.
//
// The rule is an allowlist. A file is accepted only when each of these is in a listed form:
//   import            import "./x.js"; import <clause> from "./x.js"; import("./x.js"); import.meta.url,
//                     import.meta.dirname, import.meta.filename. Any other use is refused.
//   export            export * from "./x.js"; export * as n from "./x.js"; export { ... } from "./x.js".
//   require           any token named require, as a name or as a property, must be called at
//                     once with one string literal: require("x").
//   createRequire     imported by name from node:module, or called and the result either
//                     called at once with one string literal or bound by
//                     `const NAME = createRequire(...);`. Every later NAME must then be
//                     NAME("x"). NAME may not be exported (export const NAME = ..., or
//                     export { NAME } / export default NAME, which are uses not called),
//                     because its calls in another file would not be scanned.
//   eval, Function, getBuiltinModule      refused wherever the name appears.
//   constructor       accepted only as a method definition: the word not after ., ?. or #,
//                     followed by "(". Any other use (x.constructor, { constructor: F } = x)
//                     is refused, because (() => {}).constructor is the Function constructor
//                     reached without its name.
// A specifier must be a plain string literal: no escape, no template, no expression. A string
// literal that spells a loader name ("require", "createRequire", ...) or "constructor" is
// refused, because its use is a computed access such as module["require"]. node:module, and
// "module" (the same builtin without the prefix), may only be imported as { createRequire }:
// one or more named items, each createRequire under its own name, with no alias, no default
// and no namespace.
//
// Cannot tell is never a pass: a file the tokenizer cannot fully read (an unterminated string,
// template, comment or regular expression, an identifier written with an escape, a character
// that is not JavaScript, an unbalanced bracket, a slash it cannot decide between division and
// a regular expression, a loader word inside a regular expression literal, an HTML-like comment)
// is refused whole. The file may run as CommonJS, so what only CommonJS allows counts as well:
// await and yield as plain names, and the comments <!-- and -->.
//
// Limits, stated so nobody reads more into it: this is not a JavaScript parser and not a
// sandbox. It does not prove the file is valid JavaScript. A loader reached without naming it
// (a property name computed at run time, such as process["getBuiltin" + "Module"] or
// Reflect.get(f, "constr" + "uctor")) is not detected. It is a check of the repository's own reviewed source.

/** A refusal of the scan. kind: "non-literal" (a load whose specifier is not a plain string
 *  literal), "hidden" (a loader used in a form outside the allowlist) or "unclassified" (the
 *  tokenizer could not read the file). */
export class ScanRefusal extends Error {
    constructor(kind, detail) {
        super(detail);
        this.name = "ScanRefusal";
        this.kind = kind;
    }
}

function refuse(kind, detail) {
    throw new ScanRefusal(kind, detail);
}

const ID_START = /[\p{ID_Start}$_]/u;
const ID_PART = /[\p{ID_Continue}$\u200c\u200d]/u;
const SPACE = /[\s\ufeff]/u;
const LINE_END = /[\n\r\u2028\u2029]/;
const DIGIT = /[0-9]/;
const NUMBER = /(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)n?/y;
// Longest first, so ">>>=" is never read as ">" ">" ">=". The slash is handled on its own.
const PUNCTUATORS = [
    ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=",
    "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "%=", "&=", "|=", "^=", "<<", ">>", "**",
    "{", "}", "(", ")", "[", "]", ";", ",", "<", ">", "+", "-", "*", "%", "&", "|", "^", "!", "~", "?", ":", "=", ".", "#",
];

// What a slash means depends on the token before it. After a value it divides; after an
// operator or one of these keywords it opens a regular expression.
const REGEX_AFTER = new Set(["return", "typeof", "instanceof", "in", "new", "delete", "void", "throw", "case", "do", "else"]);
const VALUE_WORDS = new Set(["this", "super", "null", "true", "false"]);
// Words after which a slash is not decided here: the file is refused rather than guessed.
// await and yield are operators in some code and plain names in other (CommonJS) code.
const UNDECIDED_BEFORE_SLASH = new Set([
    "break", "catch", "class", "const", "continue", "debugger", "default", "enum", "export", "extends", "finally", "for", "function", "if",
    "import", "switch", "try", "var", "while", "with", "let", "static", "async", "of", "get", "set", "await", "yield",
    "implements", "interface", "package", "private", "protected", "public",
]);
const CONTROL_HEADS = new Set(["if", "while", "for", "with"]);

/**
 * The tokens of a module: { t, v, pos } with t one of "id" (an identifier or keyword), "str",
 * "num", "punct", "regex" and "tpl" (one chunk of a template literal; open is true when the
 * chunk ends at a substitution, whose code follows as ordinary tokens). Comments and white
 * space are dropped. Throws ScanRefusal("unclassified") for anything it cannot read.
 */
export function tokenize(text) {
    const T = [];
    const stack = [];
    const n = text.length;
    let i = 0;
    const where = (p) => `line ${text.slice(0, p).split("\n").length}`;
    const cannot = (p, what) => refuse("unclassified", `${what} at ${where(p)}`);
    const isProperty = (k) => k >= 0 && T[k].t === "punct" && (T[k].v === "." || T[k].v === "?." || T[k].v === "#");

    /** True when only white space and comments stand between the start of a line and this point.
     *  A line end inside a block comment counts, as it does in the language. */
    const firstOnLine = () => {
        const prev = T[T.length - 1];
        return prev === undefined || LINE_END.test(text.slice(prev.pos + prev.v.length, i));
    };

    /** One chunk of a template literal, from start (a backtick or the closing brace of a
     *  substitution) up to the closing backtick or the next substitution. */
    const template = (start) => {
        for (let j = i; ; j++) {
            if (j >= n) cannot(start, "unterminated template literal");
            const c = text[j];
            if (c === "\\") j++;
            else if (c === "`") {
                T.push({ t: "tpl", v: text.slice(start, j + 1), pos: start, open: false });
                i = j + 1;
                return;
            } else if (c === "$" && text[j + 1] === "{") {
                T.push({ t: "tpl", v: text.slice(start, j + 2), pos: start, open: true });
                stack.push({ ch: "${", pos: j });
                i = j + 2;
                return;
            }
        }
    };

    /** "regex" or "div" for a slash at this point, or a refusal when it cannot be decided. */
    const slash = () => {
        const prev = T[T.length - 1];
        if (prev === undefined) return "regex";
        if (prev.t === "num" || prev.t === "str" || prev.t === "regex") return "div";
        if (prev.t === "tpl") return prev.open ? "regex" : "div";
        if (prev.t === "id") {
            if (isProperty(T.length - 2)) return "div";
            if (REGEX_AFTER.has(prev.v)) return "regex";
            if (VALUE_WORDS.has(prev.v)) return "div";
            if (UNDECIDED_BEFORE_SLASH.has(prev.v)) cannot(i, `a slash after "${prev.v}" (division or regular expression: not decided)`);
            return "div";
        }
        if (prev.v === ")") return prev.ctl ? "regex" : "div";
        if (prev.v === "]") return "div";
        if (prev.v === "}" || prev.v === "++" || prev.v === "--") cannot(i, `a slash after "${prev.v}" (division or regular expression: not decided)`);
        return "regex";
    };

    if (text.startsWith("\uFEFF")) i = 1;
    if (text.startsWith("#!", i)) while (i < n && !LINE_END.test(text[i])) i++;
    while (i < n) {
        const c = text[i];
        if (SPACE.test(c)) {
            i++;
        } else if (c === "/" && text[i + 1] === "/") {
            while (i < n && !LINE_END.test(text[i])) i++;
        } else if (c === "/" && text[i + 1] === "*") {
            const end = text.indexOf("*/", i + 2);
            if (end < 0) cannot(i, "unterminated comment");
            i = end + 2;
        } else if (c === "/") {
            if (slash() === "div") {
                // The statement may have ended before the line did (let x, break a, import "./x.js"):
                // then this slash opens a regular expression.
                if (firstOnLine()) cannot(i, "a slash first on its line after a value (division or regular expression: not decided)");
                const v = text[i + 1] === "=" ? "/=" : "/";
                T.push({ t: "punct", v, pos: i });
                i += v.length;
                continue;
            }
            let j = i + 1;
            for (let cls = false; ; j++) {
                if (j >= n || LINE_END.test(text[j])) cannot(i, "unterminated regular expression");
                const ch = text[j];
                if (ch === "\\") {
                    j++;
                    if (j >= n || LINE_END.test(text[j])) cannot(i, "unterminated regular expression");
                } else if (cls) {
                    if (ch === "]") cls = false;
                } else if (ch === "[") cls = true;
                else if (ch === "/") break;
            }
            j++;
            while (j < n && ID_PART.test(text[j])) j++;
            const v = text.slice(i, j);
            // A tripwire for the one decision a tokenizer can get wrong: if a division were ever
            // read as a regular expression, the code it swallowed would sit in this token.
            if (/import|require/i.test(v)) cannot(i, "a loader word inside a regular expression literal");
            T.push({ t: "regex", v, pos: i });
            i = j;
        } else if (c === '"' || c === "'") {
            let j = i + 1;
            for (; ; j++) {
                if (j >= n || text[j] === "\n" || text[j] === "\r") cannot(i, "unterminated string");
                if (text[j] === "\\") {
                    if (text[j + 1] === "\r" && text[j + 2] === "\n") j++;
                    j++;
                } else if (text[j] === c) break;
            }
            T.push({ t: "str", v: text.slice(i, j + 1), pos: i });
            i = j + 1;
        } else if (c === "`") {
            const start = i;
            i++;
            template(start);
        } else if (DIGIT.test(c) || (c === "." && DIGIT.test(text[i + 1] ?? ""))) {
            NUMBER.lastIndex = i;
            const m = NUMBER.exec(text);
            const end = i + m[0].length;
            const after = end < n ? String.fromCodePoint(text.codePointAt(end)) : "";
            if (after !== "" && (ID_START.test(after) || DIGIT.test(after) || after === "\\")) cannot(i, "a number the build cannot read");
            T.push({ t: "num", v: m[0], pos: i });
            i = end;
        } else if (ID_START.test(String.fromCodePoint(text.codePointAt(i)))) {
            let j = i;
            while (j < n) {
                const ch = String.fromCodePoint(text.codePointAt(j));
                if (!ID_PART.test(ch)) break;
                j += ch.length;
            }
            T.push({ t: "id", v: text.slice(i, j), pos: i });
            i = j;
        } else if (c === "\\") {
            // requ\u0069re is a valid way to write require. No name written with an escape is read.
            cannot(i, "an identifier written with an escape");
        } else if (text.startsWith("<!--", i)) {
            // CommonJS code reads the rest of the line as a comment; a module does not.
            cannot(i, "an HTML-like comment (<!--)");
        } else if (text.startsWith("-->", i) && firstOnLine()) {
            cannot(i, "an HTML-like comment (-->)");
        } else {
            let v = PUNCTUATORS.find((p) => text.startsWith(p, i));
            if (v === undefined) cannot(i, `a character that is not JavaScript (U+${text.codePointAt(i).toString(16).toUpperCase().padStart(4, "0")})`);
            if (v === "?." && DIGIT.test(text[i + 2] ?? "")) v = "?";
            const tok = { t: "punct", v, pos: i };
            if (v === "(") {
                const k = T.length - 1;
                const head = k >= 0 && T[k].t === "id" && !isProperty(k - 1) ? T[k].v : null;
                const forAwait = head === "await" && k >= 1 && T[k - 1].t === "id" && T[k - 1].v === "for";
                stack.push({ ch: "(", pos: i, ctl: CONTROL_HEADS.has(head) || forAwait });
            } else if (v === "[" || v === "{") {
                stack.push({ ch: v, pos: i });
            } else if (v === ")" || v === "]" || v === "}") {
                const open = stack.pop();
                if (open === undefined) cannot(i, `an unbalanced "${v}"`);
                if (v === "}" && open.ch === "${") {
                    const start = i;
                    i++;
                    template(start);
                    continue;
                }
                if (open.ch !== { ")": "(", "]": "[", "}": "{" }[v]) cannot(i, `an unbalanced "${v}"`);
                if (v === ")") tok.ctl = open.ctl;
            }
            T.push(tok);
            i += v.length;
        }
    }
    if (stack.length) cannot(stack[stack.length - 1].pos, `an unclosed "${stack[stack.length - 1].ch}"`);
    return T;
}

/** The value of a string literal's body with its escapes read, or null when an escape is not
 *  one a module may contain (so the value cannot be told). */
export function cook(body) {
    if (!body.includes("\\")) return body;
    let out = "";
    for (let i = 0; i < body.length; i++) {
        if (body[i] !== "\\") {
            out += body[i];
            continue;
        }
        const e = body[++i];
        if (e === "x") {
            const h = body.slice(i + 1, i + 3);
            if (!/^[0-9a-fA-F]{2}$/.test(h)) return null;
            out += String.fromCharCode(parseInt(h, 16));
            i += 2;
        } else if (e === "u" && body[i + 1] === "{") {
            const end = body.indexOf("}", i);
            const h = end < 0 ? "" : body.slice(i + 2, end);
            if (!/^[0-9a-fA-F]+$/.test(h) || parseInt(h, 16) > 0x10ffff) return null;
            out += String.fromCodePoint(parseInt(h, 16));
            i = end;
        } else if (e === "u") {
            const h = body.slice(i + 1, i + 5);
            if (!/^[0-9a-fA-F]{4}$/.test(h)) return null;
            out += String.fromCharCode(parseInt(h, 16));
            i += 4;
        } else if (e === "\r") {
            if (body[i + 1] === "\n") i++;
        } else if (e === "\n" || e === "\u2028" || e === "\u2029") {
            // a line continuation adds nothing
        } else if (e === undefined) {
            return null;
        } else if (DIGIT.test(e)) {
            if (e !== "0" || DIGIT.test(body[i + 1] ?? "")) return null;
            out += "\0";
        } else {
            out += { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v" }[e] ?? e;
        }
    }
    return out;
}

/** Names that load code and have no accepted form at all. */
export const REFUSED_NAMES = ["eval", "Function", "getBuiltinModule"];
/** A string literal with one of these values is a computed access to a loader. */
export const LOADER_NAMES = ["require", "createRequire", ...REFUSED_NAMES];
/** The name through which any function reaches the Function constructor. A string literal with
 *  this value is refused too, and the name itself only as a method definition. */
export const CONSTRUCTOR = "constructor";
/** The only properties of import.meta a shipped module may read. */
export const META_PROPERTIES = ["url", "dirname", "filename"];
/** The module that hands out require functions. It may only be imported as { createRequire }. */
export const LOADER_MODULE = "node:module";
/** Every specifier that names that module: "module" is the same builtin without the prefix.
 *  Review of PR #22 at 05a5811e8bc5: the bare form skipped the rule, so an alias of
 *  createRequire imported under the bare name and its calls were never scanned. */
export const LOADER_MODULES = [LOADER_MODULE, "module"];

/**
 * Every module specifier a module loads, in source order. Throws ScanRefusal when the file
 * cannot be tokenized, when a load's specifier is not a plain string literal, or when a loader
 * is used in any form outside the allowlist at the top of this file.
 * @returns {string[]}
 */
export function scanLoads(text) {
    const T = tokenize(text);
    const specs = [];
    const accounted = new Set();
    const requireNames = new Set();
    const loaderModuleOk = new Set();
    const is = (k, t, v) => T[k] !== undefined && T[k].t === t && (v === undefined || T[k].v === v);
    const p = (k, v) => is(k, "punct", v);
    const id = (k, v) => is(k, "id", v);
    const line = (k) => `line ${text.slice(0, T[Math.min(k, T.length - 1)].pos).split("\n").length}`;
    const show = (k, count = 5) => `${T.slice(k, k + count).map((t) => (t.v.length > 24 ? t.v.slice(0, 24) + "..." : t.v)).join(" ")}, ${line(k)}`;
    const hidden = (k, what) => refuse("hidden", `${what}: ${show(k)}`);

    /** The specifier at k: one string literal with no escape in it. */
    const plain = (k, from) => {
        if (!is(k, "str")) refuse("non-literal", show(from));
        if (T[k].v.includes("\\")) refuse("non-literal", `an escape inside the specifier: ${show(from)}`);
        return T[k].v.slice(1, -1);
    };
    const add = (k, from) => {
        specs.push(plain(k, from));
        return specs.length - 1;
    };
    /** T[k] names a require function: it must be called at once with one string literal. */
    const literalCall = (k) => {
        if (!p(k + 1, "(")) hidden(k, `${T[k].v} is used but not called directly`);
        if (!is(k + 2, "str") || !p(k + 3, ")")) refuse("non-literal", show(k));
        add(k + 2, k);
    };

    /** import <clause> from "./x.js": default, namespace and named bindings, nothing else. */
    const importClause = (i) => {
        const fail = () => hidden(i, "an import the build cannot classify");
        let k = i + 1;
        const items = [];
        let onlyNamed = true;
        const namespace = () => {
            if (!id(k + 1, "as") || !is(k + 2, "id")) fail();
            onlyNamed = false;
            k += 3;
        };
        const named = () => {
            k++;
            while (!p(k, "}")) {
                if (!is(k, "id") && !is(k, "str")) fail();
                const item = { at: k, aliased: false };
                k++;
                if (id(k, "as")) {
                    if (!is(k + 1, "id")) fail();
                    item.aliased = true;
                    k += 2;
                }
                items.push(item);
                if (p(k, ",")) k++;
                else if (!p(k, "}")) fail();
            }
            k++;
        };
        if (p(k, "*")) namespace();
        else if (p(k, "{")) named();
        else if (is(k, "id") && !(id(k, "from") && is(k + 1, "str"))) {
            onlyNamed = false;
            k++;
            if (p(k, ",")) {
                k++;
                if (p(k, "*")) namespace();
                else if (p(k, "{")) named();
                else fail();
            }
        } else fail();
        if (!id(k, "from")) fail();
        const at = add(k + 1, i);
        if (!LOADER_MODULES.includes(specs[at])) return;
        // createRequire may be imported by its own name from node:module, and nothing else may.
        const justCreateRequire = onlyNamed && items.length > 0 && items.every((it) => id(it.at, "createRequire") && !it.aliased);
        if (!justCreateRequire) hidden(i, `${LOADER_MODULE} may only be imported as { createRequire }`);
        for (const it of items) accounted.add(it.at);
        loaderModuleOk.add(at);
    };

    /** export * from "./x.js", export * as n from "./x.js", export { ... } from "./x.js". */
    const exportFrom = (i) => {
        const fail = () => hidden(i, "an export the build cannot classify");
        if (p(i + 1, "*")) {
            let k = i + 2;
            if (id(k, "as")) {
                if (!is(k + 1, "id") && !is(k + 1, "str")) fail();
                k += 2;
            }
            if (!id(k, "from")) fail();
            add(k + 1, i);
        } else if (p(i + 1, "{")) {
            let k = i + 2;
            while (!p(k, "}")) {
                if (!is(k, "id") && !is(k, "str") && !p(k, ",")) fail();
                k++;
            }
            if (id(k + 1, "from")) add(k + 2, i);
        }
    };

    /** createRequire(...)("x"), or const NAME = createRequire(...); and nothing else. */
    const createRequireUse = (i) => {
        if (!p(i + 1, "(")) hidden(i, "createRequire is used but not called directly");
        let k = i + 1;
        for (let depth = 0; k < T.length; k++) {
            if (p(k, "(")) depth++;
            else if (p(k, ")") && --depth === 0) break;
        }
        if (p(k + 1, "(")) {
            if (!is(k + 2, "str") || !p(k + 3, ")")) refuse("non-literal", show(i));
            add(k + 2, i);
        } else if (id(i - 3, "const") && is(i - 2, "id") && p(i - 1, "=") && p(k + 1, ";")) {
            // An exported NAME is called in other files, where this scan never sees the call.
            if (id(i - 4, "export")) hidden(i, "a createRequire variable is exported, so its calls in other files are not scanned");
            requireNames.add(T[i - 2].v);
            accounted.add(i - 2);
        } else hidden(i, "the result of createRequire is neither called with a string literal nor bound by const NAME = createRequire(...);");
    };

    for (let i = 0; i < T.length; i++) {
        const t = T[i];
        if (t.t === "str" || (t.t === "tpl" && !t.open && t.v.startsWith("`"))) {
            const value = cook(t.v.slice(1, -1));
            if (value === null) refuse("unclassified", `a string escape the build cannot read: ${show(i, 1)}`);
            if (LOADER_NAMES.includes(value) || value === CONSTRUCTOR) hidden(i, "a string literal that spells a loader name (a computed access)");
            continue;
        }
        if (t.t !== "id") continue;
        const property = p(i - 1, ".") || p(i - 1, "?.") || p(i - 1, "#");
        if (t.v === "import" && !property) {
            if (is(i + 1, "str")) add(i + 1, i);
            else if (p(i + 1, "(")) {
                if (!is(i + 2, "str") || !p(i + 3, ")")) refuse("non-literal", show(i));
                add(i + 2, i);
            } else if (p(i + 1, ".")) {
                if (!id(i + 2, "meta") || !p(i + 3, ".") || !is(i + 4, "id") || !META_PROPERTIES.includes(T[i + 4].v)) hidden(i, `import.meta used other than as import.meta.${META_PROPERTIES.join(", .")}`);
            } else importClause(i);
        } else if (t.v === "export" && !property) {
            exportFrom(i);
        } else if (t.v === "require") {
            // const require = createRequire(...); is the usual spelling; the createRequire rule owns it.
            if (id(i - 1, "const") && p(i + 1, "=") && id(i + 2, "createRequire")) continue;
            literalCall(i);
        } else if (t.v === "createRequire") {
            if (!accounted.has(i)) createRequireUse(i);
        } else if (t.v === CONSTRUCTOR) {
            if (property || !p(i + 1, "(")) hidden(i, "constructor used other than as a method definition (it reaches the Function constructor)");
        } else if (REFUSED_NAMES.includes(t.v)) {
            hidden(i, `${t.v} can load code the build cannot see`);
        } else if ((t.v === "with" && !property) || t.v === "_compile" || (t.v === "load" && property && id(i - 2, "module"))) {
            hidden(i, `${t.v} can load code the build cannot see`);
        }
    }
    for (let i = 0; i < T.length; i++) {
        if (T[i].t === "id" && T[i].v !== "require" && requireNames.has(T[i].v) && !accounted.has(i)) literalCall(i);
    }
    specs.forEach((s, at) => {
        if (LOADER_MODULES.includes(s) && !loaderModuleOk.has(at)) refuse("hidden", `${LOADER_MODULE} may only be imported as { createRequire }`);
    });
    return specs;
}

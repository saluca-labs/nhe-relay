// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Builds the offline, signed installer artefact of the self-hosted relay (host/server.js), the
// artefact T1.02's install bundle (tiresias-zt) consumes as is.
//
// Usage: node tools/build-installer.mjs --key <ed25519-private.pem> --source-commit <40-hex commit> [--out <dir>] [--image-tar <file>]...
//
// The artefact is a directory:
//   host/, src/, relay.config.js, personas/, knowledge/   every module host/server.js reaches
//   package.json, LICENSE, NOTICE, Dockerfile              what running and rebuilding need
//   images/<name>.tar                                      each --image-tar (a docker save output)
//   manifest.json                                          name, version, key id, path + size + sha256 of EVERY file above
//   manifest.sig                                           detached Ed25519 signature over the exact bytes of manifest.json
//
// The relay has no dependencies, so there is nothing to vendor: installing is copying the
// directory and running `node host/server.js` (Node 20+). The build refuses a module that
// imports or requires anything but a relative path or a node: builtin (including require(),
// createRequire() and same-line imports), because that would need the network; any load call
// whose specifier is not a string literal (import(x)), because it cannot tell what it loads; and
// a loader it cannot follow (a comment between import and its argument, require or
// createRequire taken as a value). This is a text scan of the repository's own reviewed source,
// not a JavaScript parser and not a sandbox: a loader built at run time (eval, new Function, a
// computed name such as globalThis["req" + "uire"]) is not detected.
//
// Fail closed: no key, or a key that is not Ed25519, means no artefact. The files are copied
// first and hashed after the copy; the manifest is signed last; the finished artefact is then
// verified with tools/verify-installer.mjs before the build reports success. Any failure removes
// the output directory, so an unsigned or half-written artefact is never left behind.

import { createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, rmSync, lstatSync } from "node:fs";
import { basename, dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MANIFEST, SIGNATURE, SCHEMA, keyId, sha256File, verifyInstaller, isSafePath } from "./verify-installer.mjs";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ENTRY = "host/server.js";
export const EXTRA_FILES = ["package.json", "LICENSE", "NOTICE", "Dockerfile"];

const STATIC_IMPORT = /(?:^|[\n;])\s*(?:import|export)\s(?:[^;"']*?\sfrom\s+)?["']([^"']+)["']/g;
const DYNAMIC_IMPORT = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
const REQUIRE = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
const CREATE_REQUIRE_INLINE = /\bcreateRequire\s*\([^)]*\)\s*\(\s*["']([^"']+)["']\s*\)/g;
const CREATE_REQUIRE_ASSIGN = /\b(?:const|let|var)\s+(\w+)\s*=\s*createRequire\s*\(/g;
// A load call whose argument is not exactly one string literal: import(x), import(`./${n}`),
// require(name), createRequire(...)(x). The build cannot tell what such a call loads, so it
// refuses it (security review of PR #18 at a55821b38e2c: the literal-only scan missed import(x)).
const LITERAL_ARG = `(?!["'][^"'\\n]*["']\\s*\\))`;
const NON_LITERAL_LOAD = new RegExp(`(?:\\b(?:import|require)|\\bcreateRequire\\s*\\([^)]*\\))\\s*\\(\\s*${LITERAL_ARG}`);

/** The first load call in text whose specifier is not a string literal, or null when there is
 *  none. Covers import(), require(), createRequire() inline and a createRequire() variable. */
export function nonLiteralLoad(text) {
    const m = NON_LITERAL_LOAD.exec(text);
    if (m) return m[0];
    for (const a of text.matchAll(CREATE_REQUIRE_ASSIGN)) {
        const c = new RegExp(`\\b${a[1]}\\s*\\(\\s*${LITERAL_ARG}`).exec(text);
        if (c) return c[0];
    }
    return null;
}

// A loader the scan cannot follow (security review 72c958bb2784 of PR #18): a comment between a
// load keyword and its argument (import /*c*/ (x)), and require or createRequire used as a value
// rather than called (const r = require; r(x), const r = module.require, f(createRequire)). The
// names inside an import { ... } clause are cut first, so importing createRequire by name is fine.
const COMMENT_AFTER_LOAD = /\b(?:import|require|createRequire)\s*\/[*/]/;
const LOADER_AS_VALUE = /(?:[=(,:[?&|.{]|\breturn)\s*(?:require|createRequire)\b(?!\s*\()/;
const IMPORT_CLAUSE = /\bimport\s*\{[^}]*\}/g;

/** The first use of a loader in text that the scan cannot follow, or null when there is none:
 *  a comment between import/require/createRequire and its argument, or require/createRequire
 *  taken as a value (assigned, passed, returned, destructured, read as a property). */
export function hiddenLoad(text) {
    const c = COMMENT_AFTER_LOAD.exec(text);
    if (c) return c[0];
    const v = LOADER_AS_VALUE.exec(text.replace(IMPORT_CLAUSE, "import {}"));
    if (v) return v[0];
    return null;
}

/** Extract every module specifier from source text: static and dynamic imports, require() calls,
 *  and createRequire() results (inline or via a variable). Conservative: a false positive (flagging
 *  something that is not really a load) is safe; a false negative (missing one) is not.
 *  @returns {string[]} module specifiers found in the text */
function extractSpecifiers(text) {
    const specs = [];
    for (const m of text.matchAll(STATIC_IMPORT)) specs.push(m[1]);
    for (const m of text.matchAll(DYNAMIC_IMPORT)) specs.push(m[1]);
    for (const m of text.matchAll(REQUIRE)) specs.push(m[1]);
    for (const m of text.matchAll(CREATE_REQUIRE_INLINE)) specs.push(m[1]);
    // createRequire assigned to a variable: const V = createRequire(...); then V("...") is a load.
    for (const m of text.matchAll(CREATE_REQUIRE_ASSIGN)) {
        const varName = m[1];
        const esc = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const callRe = new RegExp(`\\b${esc}\\s*\\(\\s*["']([^"']+)["']\\s*\\)`, "g");
        for (const c of text.matchAll(callRe)) specs.push(c[1]);
    }
    return specs;
}

/**
 * Every module reachable from entry, following relative imports. Throws when a module imports a
 * bare specifier (a package that would have to be installed from the network) or leaves root.
 * @returns {string[]} repo-relative forward-slash paths, sorted
 */
export function collectModules(entry = ENTRY, root = ROOT) {
    const seen = new Set();
    const visit = (rel) => {
        if (seen.has(rel)) return;
        seen.add(rel);
        const text = readFileSync(join(root, rel), "utf8");
        const hidden = hiddenLoad(text);
        if (hidden !== null) throw new Error(`${rel} uses a module loader in a form the build cannot follow (${hidden.trim()}); call it directly with a string literal`);
        const loose = nonLiteralLoad(text);
        if (loose !== null) throw new Error(`${rel} loads a module whose specifier is not a string literal (${loose.trim()}); the build cannot tell what it would fetch`);
        const specs = extractSpecifiers(text);
        for (const spec of specs) {
            if (spec.startsWith("node:")) continue;
            if (!spec.startsWith("./") && !spec.startsWith("../")) {
                throw new Error(`${rel} imports "${spec}", which is not a relative module or a node: builtin; an offline install cannot fetch it`);
            }
            const next = normalize(join(dirname(rel), spec)).split("\\").join("/");
            if (next.startsWith("..")) throw new Error(`${rel} imports ${spec}, which leaves the repository`);
            visit(next);
        }
    };
    visit(entry);
    return [...seen].sort();
}

/** Load the signing key. Throws unless it is an Ed25519 private key. The key is never printed. */
export function loadPrivateKey(pem) {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "ed25519") throw new Error(`signing key is ${key.asymmetricKeyType}, not ed25519`);
    return key;
}

/** A full git commit id: exactly 40 lowercase hex characters (what `git rev-parse HEAD` prints). */
export const COMMIT_ID = /^[0-9a-f]{40}$/;

/** The source commit as given to the build, or a throw when it is missing, null or not a 40-hex
 *  commit id. The build never reads git itself: the commit is an explicit input, so the manifest
 *  records what the caller built from and the build behaves the same with or without a .git. */
export function checkSourceCommit(value) {
    if (typeof value !== "string" || !COMMIT_ID.test(value)) {
        throw new Error(`no valid source commit (${JSON.stringify(value ?? null)}): give --source-commit <40-hex commit id>; refusing to build an artefact without provenance`);
    }
    return value;
}

/**
 * Build the artefact into out (which must not exist yet).
 * @param {{ keyPem: string, sourceCommit: string, out: string, imageTars?: string[], root?: string }} opts
 * @returns {Promise<{ out: string, manifest: any }>}
 */
export async function buildInstaller({ keyPem, sourceCommit, out, imageTars = [], root = ROOT }) {
    if (typeof keyPem !== "string" || keyPem.length === 0) throw new Error("no signing key: refusing to build an unsigned artefact");
    const priv = loadPrivateKey(keyPem);
    const commit = checkSourceCommit(sourceCommit);
    const pub = createPublicKey(priv);
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const files = [...new Set([...collectModules(ENTRY, root), ...EXTRA_FILES])].sort();
    for (const f of files) if (!existsSync(join(root, f))) throw new Error(`source file missing: ${f}`);
    const images = imageTars.map((t) => {
        const name = `images/${basename(t)}`;
        if (!name.endsWith(".tar") || !isSafePath(name)) throw new Error(`image tar must be a plain *.tar file name: ${t}`);
        if (!existsSync(t) || !lstatSync(t).isFile()) throw new Error(`image tar missing: ${t}`);
        return { src: t, rel: name };
    });
    if (new Set(images.map((i) => i.rel)).size !== images.length) throw new Error("two image tars share a file name");
    if (existsSync(out)) throw new Error(`output already exists: ${out}`);

    mkdirSync(out, { recursive: true });
    try {
        const copies = [...files.map((f) => ({ src: join(root, f), rel: f })), ...images];
        for (const c of copies) {
            mkdirSync(dirname(join(out, c.rel)), { recursive: true });
            copyFileSync(c.src, join(out, c.rel));
        }
        // Hash what was written into the artefact, after the copy, never the source.
        const entries = [];
        for (const c of copies.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
            const p = join(out, c.rel);
            entries.push({ path: c.rel, bytes: lstatSync(p).size, sha256: await sha256File(p) });
        }
        const manifest = {
            schema: SCHEMA,
            name: pkg.name,
            version: pkg.version,
            source_commit: commit,
            entry: ENTRY,
            run: "node host/server.js",
            node: pkg.engines?.node ?? ">=20",
            signature: { alg: "ed25519", file: SIGNATURE, over: MANIFEST },
            key_id: keyId(pub),
            files: entries,
        };
        const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
        const sig = edSign(null, bytes, priv);
        writeFileSync(join(out, MANIFEST), bytes);
        writeFileSync(join(out, SIGNATURE), sig.toString("base64") + "\n");

        // Self-check of the fresh output with every check on: revocation with an empty list (the
        // builder holds the key, so nothing is revoked from its side) and the built version as the
        // floor. The consumer's own list and floor apply at install time.
        const check = await verifyInstaller(out, pub, { revocationList: "", versionFloor: manifest.version });
        if (!check.ok) throw new Error(`built artefact does not verify: ${check.problems.map((p) => `${p.path}: ${p.reason}`).join("; ")}`);
        return { out, manifest };
    } catch (e) {
        rmSync(out, { recursive: true, force: true });
        throw e;
    }
}

/** CLI. Returns the exit code. */
export async function main(argv, log = console.log) {
    const args = [...argv];
    let keyPath = null;
    let commit = null;
    let out = null;
    const imageTars = [];
    while (args.length) {
        const a = args.shift();
        if (a === "--key") keyPath = args.shift() ?? null;
        else if (a === "--source-commit") commit = args.shift() ?? null;
        else if (a === "--out") out = args.shift() ?? null;
        else if (a === "--image-tar") imageTars.push(args.shift() ?? "");
        else {
            log(`usage: unknown argument ${a}`);
            return 2;
        }
    }
    if (!keyPath) {
        log("usage: node tools/build-installer.mjs --key <ed25519-private.pem> --source-commit <40-hex commit> [--out <dir>] [--image-tar <file>]...  (no key: no artefact)");
        return 2;
    }
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const target = resolve(out ?? join(ROOT, "dist", `${pkg.name}-${pkg.version}`));
    try {
        const { manifest } = await buildInstaller({ keyPem: readFileSync(keyPath, "utf8"), sourceCommit: commit, out: target, imageTars });
        log(`BUILT ${manifest.name} ${manifest.version} at ${target}: ${manifest.files.length} files, signed by key ${manifest.key_id}`);
        return 0;
    } catch (e) {
        log(`FAILED: ${e.message} (nothing written)`);
        return 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    process.exitCode = await main(process.argv.slice(2));
}

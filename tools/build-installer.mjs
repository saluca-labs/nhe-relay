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
// loads anything but a relative .js/.mjs path or a node: builtin, because that would need the
// network. What a module loads is decided by tools/module-loads.mjs from the module's tokens
// (comments, strings, template literals and regular expressions read as the language reads
// them), never from a pattern over its text: every import, export ... from, import(), require
// and createRequire must be in a listed form with a plain string literal, and a file that
// cannot be fully classified is refused (review of PR #18 at aee4736f98db). It is not a
// JavaScript parser and not a sandbox: a loader reached through a name computed at run time
// is not detected. It checks the repository's own reviewed source.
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
import { scanLoads, ScanRefusal } from "./module-loads.mjs";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ENTRY = "host/server.js";
export const EXTRA_FILES = ["package.json", "LICENSE", "NOTICE", "Dockerfile"];

// A relative specifier the build follows: ./ or ../, plain path segments, a .js or .mjs file.
// Anything else that starts with a dot (a query, a percent escape, a .json or .node file) is
// refused, because the build would be guessing what the runtime resolves it to.
export const RELATIVE_MODULE = /^\.\.?\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.m?js$/;

const REFUSAL = {
    "non-literal": (rel, detail) => `${rel} loads a module whose specifier is not a string literal (${detail}); the build cannot tell what it would fetch`,
    hidden: (rel, detail) => `${rel} uses a module loader in a form the build cannot follow (${detail}); call it directly with a string literal`,
    unclassified: (rel, detail) => `${rel} cannot be fully classified (${detail}); the build refuses a file it cannot read token by token`,
};

/** The specifiers one module loads, with a scan refusal reworded to name the file. */
function loadsOf(rel, text) {
    try {
        return scanLoads(text);
    } catch (e) {
        if (!(e instanceof ScanRefusal)) throw e;
        throw new Error(REFUSAL[e.kind](rel, e.message));
    }
}

/**
 * Every module reachable from entry, following relative imports. Throws when a module loads
 * anything but a relative .js/.mjs path or a node: builtin (a package would have to be installed
 * from the network), leaves root, or cannot be fully classified by tools/module-loads.mjs.
 * @returns {string[]} repo-relative forward-slash paths, sorted
 */
export function collectModules(entry = ENTRY, root = ROOT) {
    const seen = new Set();
    const visit = (rel) => {
        if (seen.has(rel)) return;
        seen.add(rel);
        for (const spec of loadsOf(rel, readFileSync(join(root, rel), "utf8"))) {
            if (spec.startsWith("node:")) continue;
            if (!spec.startsWith("./") && !spec.startsWith("../")) {
                throw new Error(`${rel} imports "${spec}", which is not a relative module or a node: builtin; an offline install cannot fetch it`);
            }
            if (!RELATIVE_MODULE.test(spec)) throw new Error(`${rel} imports "${spec}", which is not a plain relative path to a .js or .mjs file; the build cannot tell what it resolves to`);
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

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Verifies an nhe-relay offline installer artefact (built by tools/build-installer.mjs) against a
// trusted Ed25519 public key. Fails closed: any doubt is a refusal, never a warning.
//
// Usage: node tools/verify-installer.mjs <artefact-dir> --pubkey <public-key.pem>
//        [--installed-version <ver>] [--revoked-keys <file>]
//   exit 0  every check holds
//   exit 1  refused; one line per problem, each naming the file
//   exit 2  usage error (no directory, no trusted key, a key that is not Ed25519)
//
// The trusted key always comes from the caller. The artefact never supplies its own key: a
// bundle that carries the key it was signed with proves nothing.
//
// Checks, in order: manifest.json and manifest.sig exist; the signature over the exact bytes of
// manifest.json verifies with the trusted key; the manifest is well formed and every path in it
// is a plain relative path; every file the manifest names exists with the listed size and
// sha256; no file, link or other entry exists that the manifest does not name. Optional checks
// when the caller supplies them: anti-rollback (a bundle whose version is lower than the version
// recorded as installed is refused) and key revocation (a bundle signed by a key whose id is in a
// revoked-keys list is refused; an unreadable or malformed list is itself a refusal). Optional
// means "enforced whenever supplied": either flag given with no value or an empty value is a
// usage refusal (exit 2), never a skipped check.

import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import { createReadStream, readFileSync, readdirSync, lstatSync, realpathSync, existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const MANIFEST = "manifest.json";
export const SIGNATURE = "manifest.sig";
export const SCHEMA = "nhe-relay.installer.manifest/v1";

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const HEX64 = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DIGITS = /^[0-9]+$/;

/** True for a plain relative path: forward slashes, no empty, "." or ".." segment, no drive, no
 *  Windows reserved name (CON, PRN, AUX, NUL, COM1-9, LPT1-9, any case, with or without
 *  extension), and no trailing dot (Windows strips trailing dots, so "file." is "file"). */
export function isSafePath(p) {
    if (typeof p !== "string" || p.length === 0 || p.length > 512) return false;
    return p.split("/").every((s) => {
        if (!SEGMENT.test(s) || s === "." || s === "..") return false;
        if (s.endsWith(".")) return false;
        if (RESERVED.test(s)) return false;
        return true;
    });
}

/** Lowercase hex sha256 of the SPKI DER encoding of a public key: the key id. */
export function keyId(publicKey) {
    return createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
}

/** Load a trusted Ed25519 public key from PEM text. Throws on anything else. */
export function loadPublicKey(pem) {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") throw new Error(`trusted key is ${key.asymmetricKeyType}, not ed25519`);
    return key;
}

/** Streamed sha256 of a file, so a large image tar is never read into memory whole. */
export function sha256File(path) {
    return new Promise((res, rej) => {
        const h = createHash("sha256");
        createReadStream(path)
            .on("error", rej)
            .on("data", (c) => h.update(c))
            .on("end", () => res(h.digest("hex")));
    });
}

/** Compare two dot-separated numeric version strings. Returns -1, 0, or 1. Throws when either is
 *  not a version: every segment must be one or more digits, so "", "1..2" and " " are refused
 *  rather than read as 0. */
export function compareVersions(a, b) {
    const pa = String(a).split(".");
    const pb = String(b).split(".");
    if (!pa.every((s) => DIGITS.test(s)) || !pb.every((s) => DIGITS.test(s))) throw new Error(`invalid version: ${a} or ${b}`);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const da = Number(pa[i] ?? 0);
        const db = Number(pb[i] ?? 0);
        if (da < db) return -1;
        if (da > db) return 1;
    }
    return 0;
}

/** Parse a revocation list: one 64-char lowercase hex key id per line, "#" for comments, blank
 *  lines ignored. Returns a Set of key ids, or null when the text is malformed or not a string. */
export function parseRevocationList(text) {
    if (typeof text !== "string") return null;
    const ids = new Set();
    for (const line of text.split("\n")) {
        const trimmed = line.split("#")[0].trim();
        if (trimmed === "") continue;
        if (!HEX64.test(trimmed)) return null;
        ids.add(trimmed);
    }
    return ids;
}

/**
 * True when an entry is any kind of link. No single test is enough on every host: on Windows a
 * directory junction can report neither lstat().isSymbolicLink() nor a readlink target, while the
 * directory entry type does say link. So any one of three signals counts: the entry type, lstat,
 * or a real path that is not where the parent's real path says the entry should be.
 */
function isLink(dirent, p, st, parentReal) {
    if (dirent.isSymbolicLink() || st.isSymbolicLink()) return true;
    try {
        return realpathSync(p) !== join(parentReal, dirent.name);
    } catch {
        return true;
    }
}

/** Every entry under dir as a relative forward-slash path, with its kind. Links are not followed. */
function walk(dir) {
    const out = [];
    const visit = (abs) => {
        const real = realpathSync(abs);
        for (const d of readdirSync(abs, { withFileTypes: true })) {
            const p = join(abs, d.name);
            const rel = relative(dir, p).split("\\").join("/");
            const st = lstatSync(p);
            if (isLink(d, p, st, real)) out.push({ rel, kind: "link" });
            else if (st.isDirectory()) visit(p);
            else if (st.isFile()) out.push({ rel, kind: "file", bytes: st.size });
            else out.push({ rel, kind: "other" });
        }
    };
    visit(dir);
    return out;
}

/** Decode manifest.sig: base64 text of exactly 64 bytes. Returns null when it is anything else. */
function parseSignature(text) {
    const t = text.trim();
    if (!BASE64.test(t)) return null;
    const sig = Buffer.from(t, "base64");
    return sig.length === 64 ? sig : null;
}

/** Structural checks on a parsed manifest. Returns a list of problems. */
function manifestProblems(m) {
    const p = [];
    if (m === null || typeof m !== "object" || Array.isArray(m)) return [{ path: MANIFEST, reason: "not a JSON object" }];
    if (m.schema !== SCHEMA) p.push({ path: MANIFEST, reason: `schema is not ${SCHEMA}` });
    if (!Array.isArray(m.files) || m.files.length === 0) {
        p.push({ path: MANIFEST, reason: "files is not a non-empty list" });
        return p;
    }
    const seen = new Set();
    for (const f of m.files) {
        const name = f && typeof f.path === "string" ? f.path : MANIFEST;
        if (!f || typeof f !== "object" || !isSafePath(f.path)) {
            p.push({ path: name, reason: "unsafe or malformed path in manifest" });
            continue;
        }
        if (f.path === MANIFEST || f.path === SIGNATURE) p.push({ path: f.path, reason: "manifest names its own control file" });
        const fold = f.path.toLowerCase();
        if (seen.has(fold)) p.push({ path: f.path, reason: "listed twice in manifest" });
        seen.add(fold);
        if (typeof f.sha256 !== "string" || !HEX64.test(f.sha256)) p.push({ path: f.path, reason: "sha256 is not 64 lowercase hex" });
        if (!Number.isSafeInteger(f.bytes) || f.bytes < 0) p.push({ path: f.path, reason: "bytes is not a non-negative integer" });
    }
    return p;
}

/**
 * Verify an artefact directory against a trusted public key.
 * @param {string} dir
 * @param {import("node:crypto").KeyObject} trustedKey
 * @param {{ installedVersion?: string|null, revocationList?: string|null }} [opts]
 *   installedVersion: when set, a bundle whose version is lower is refused (anti-rollback).
 *   revocationList: when set (a string), parsed as a list of revoked key ids; a key whose id is
 *     listed is refused. null or a malformed string is a refusal (cannot tell is never a pass).
 * @returns {Promise<{ ok: boolean, problems: { path: string, reason: string }[], manifest?: any }>}
 */
export async function verifyInstaller(dir, trustedKey, opts = {}) {
    if (!trustedKey || trustedKey.asymmetricKeyType !== "ed25519") {
        return { ok: false, problems: [{ path: "(trusted key)", reason: "no trusted ed25519 key given" }] };
    }
    const mPath = join(dir, MANIFEST);
    const sPath = join(dir, SIGNATURE);
    const missing = [];
    for (const [name, p] of [[MANIFEST, mPath], [SIGNATURE, sPath]]) {
        if (!existsSync(p) || !lstatSync(p).isFile()) missing.push({ path: name, reason: "missing" });
    }
    if (missing.length) return { ok: false, problems: missing };

    // 1. The signature, before anything in the manifest is believed.
    const mBytes = readFileSync(mPath);
    const sig = parseSignature(readFileSync(sPath, "latin1"));
    if (!sig) return { ok: false, problems: [{ path: SIGNATURE, reason: "not a base64 ed25519 signature" }] };
    if (!edVerify(null, mBytes, trustedKey, sig)) {
        return { ok: false, problems: [{ path: SIGNATURE, reason: "signature does not verify with the trusted key" }] };
    }

    // 2. The manifest's shape.
    let manifest;
    try {
        manifest = JSON.parse(mBytes.toString("utf8"));
    } catch {
        return { ok: false, problems: [{ path: MANIFEST, reason: "not valid JSON" }] };
    }
    const shape = manifestProblems(manifest);
    if (shape.length) return { ok: false, problems: shape };
    if (manifest.key_id !== keyId(trustedKey)) {
        return { ok: false, problems: [{ path: MANIFEST, reason: "key_id does not name the trusted key" }] };
    }

    // 3. Key revocation: a key whose id is in the revoked-keys list is refused. An unreadable or
    //    malformed list is itself a refusal (cannot tell is never a pass).
    if (opts.revocationList !== undefined) {
        const revoked = parseRevocationList(opts.revocationList);
        if (revoked === null) return { ok: false, problems: [{ path: "(revocation list)", reason: "revocation list is malformed or unreadable" }] };
        if (revoked.has(manifest.key_id)) return { ok: false, problems: [{ path: MANIFEST, reason: "key is revoked" }] };
    }

    // 4. Anti-rollback: a bundle whose version is lower than the installed one is refused. No
    //    installed version (null or undefined) means first install: allowed.
    if (opts.installedVersion !== undefined && opts.installedVersion !== null) {
        let cmp;
        try {
            cmp = compareVersions(manifest.version, opts.installedVersion);
        } catch {
            return { ok: false, problems: [{ path: MANIFEST, reason: "installed version is not a valid version string" }] };
        }
        if (cmp < 0) return { ok: false, problems: [{ path: MANIFEST, reason: `version ${manifest.version} is lower than installed ${opts.installedVersion}` }] };
    }

    // 5. What is on disk against what the manifest lists.
    const problems = [];
    const listed = new Map(manifest.files.map((f) => [f.path, f]));
    const present = new Map();
    for (const e of walk(dir)) {
        if (e.rel === MANIFEST || e.rel === SIGNATURE) continue;
        if (e.kind !== "file") {
            problems.push({ path: e.rel, reason: e.kind === "link" ? "is a link, not a file" : "is not a regular file" });
            continue;
        }
        present.set(e.rel, e);
        if (!listed.has(e.rel)) problems.push({ path: e.rel, reason: "not in manifest" });
    }
    for (const f of manifest.files) {
        const e = present.get(f.path);
        if (!e) {
            problems.push({ path: f.path, reason: "named in manifest but missing" });
            continue;
        }
        if (e.bytes !== f.bytes) {
            problems.push({ path: f.path, reason: `size ${e.bytes} differs from manifest ${f.bytes}` });
            continue;
        }
        if ((await sha256File(join(dir, f.path))) !== f.sha256) problems.push({ path: f.path, reason: "sha256 differs from manifest" });
    }
    return { ok: problems.length === 0, problems, manifest };
}

/** The value after a flag, or null when there is none: end of the arguments, an empty or
 *  blank string, or the next flag. A flag given with no value is never treated as not given. */
function flagValue(args) {
    const v = args[0];
    if (typeof v !== "string" || v.trim() === "" || v.startsWith("--")) return null;
    return args.shift();
}

/** CLI. Returns the exit code; prints one line per problem. */
export async function main(argv, log = console.log) {
    const args = [...argv];
    let dir = null;
    let pub = null;
    let installedVersion = undefined;
    let revokedKeysPath = undefined;
    while (args.length) {
        const a = args.shift();
        if (a === "--pubkey") pub = flagValue(args);
        else if (a === "--installed-version" || a === "--revoked-keys") {
            const v = flagValue(args);
            if (v === null) {
                log(`usage: ${a} needs a value; the check is enforced whenever the flag is given, never skipped`);
                return 2;
            }
            if (a === "--installed-version") installedVersion = v;
            else revokedKeysPath = v;
        } else if (dir === null && !a.startsWith("--")) dir = a;
        else {
            log(`usage: unknown argument ${a}`);
            return 2;
        }
    }
    if (!dir || !pub) {
        log("usage: node tools/verify-installer.mjs <artefact-dir> --pubkey <public-key.pem> [--installed-version <ver>] [--revoked-keys <file>]");
        return 2;
    }
    let key;
    try {
        key = loadPublicKey(readFileSync(pub, "utf8"));
    } catch (e) {
        log(`usage: cannot load trusted key ${pub}: ${e.message}`);
        return 2;
    }
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) {
        log(`REFUSED ${dir}: not a directory`);
        return 1;
    }
    const opts = {};
    if (installedVersion !== undefined) opts.installedVersion = installedVersion;
    if (revokedKeysPath !== undefined) {
        try {
            opts.revocationList = readFileSync(revokedKeysPath, "utf8");
        } catch (e) {
            log(`REFUSED (revocation list): revoked-keys list cannot be read: ${revokedKeysPath} (${e.code ?? e.message})`);
            return 1;
        }
    }
    const r = await verifyInstaller(resolve(dir), key, opts);
    if (!r.ok) {
        for (const p of r.problems) log(`REFUSED ${p.path}: ${p.reason}`);
        return 1;
    }
    log(`OK ${r.manifest.name} ${r.manifest.version}: ${r.manifest.files.length} files verified, signature by key ${r.manifest.key_id}`);
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    process.exitCode = await main(process.argv.slice(2));
}

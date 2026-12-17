// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Verifies an nhe-relay offline installer artefact (built by tools/build-installer.mjs) against a
// trusted Ed25519 public key. Fails closed: any doubt is a refusal, never a warning.
//
// Usage: node tools/verify-installer.mjs <artefact-dir> --pubkey <public-key.pem>
//        --revoked-keys <file> --version-floor <ver>
//   exit 0  every check holds
//   exit 1  refused; one line per problem, each naming the file
//   exit 2  usage error (no directory, no trusted key, a key that is not Ed25519, an unknown or
//           removed flag, or --pubkey / --revoked-keys / --version-floor given more than once)
//
// The trusted key always comes from the caller. The artefact never supplies its own key: a
// bundle that carries the key it was signed with proves nothing.
//
// Checks, in order: the policy inputs (revocation list, version floor) are present and well
// formed; manifest.json and manifest.sig exist; the signature over the exact bytes of
// manifest.json verifies with the trusted key; the manifest is well formed and every path in it
// is a plain relative path; the signing key is not revoked; the bundle version is not below the
// floor; every file the manifest names exists with the listed size and sha256; no file, link or
// other entry exists that the manifest does not name.
//
// Decided by Cristian 2026-12-16: "Security checks are mandatory and fail closed; no opt-out
// flags (Cristian 2026-12-16, '2 go')." This supersedes the 2026-12-10 "On by default
// (Recommended)" ruling, which allowed a logged opt-out. Key revocation and anti-rollback ALWAYS
// run; no flag, environment variable or option turns either off. A missing, unreadable or
// malformed revocation list, or a missing or malformed version floor, is a refusal (exit 1),
// never a pass. The removed --insecure-skip-revocation / --insecure-skip-rollback flags are a
// usage refusal (exit 2) naming the flag, never ignored; any other unknown flag, and any
// library option other than revocationList and versionFloor, is refused too. Cristian confirmed
// on 2026-12-16 ~21:45 PT ("go") that this "2 go" ruling is his; that confirmation answers the
// DESIGN-CHOICE raised on PR #18 (security review 72c958bb2784).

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

/** True for a dot-separated numeric version string: every segment one or more digits. */
export function isVersion(v) {
    return typeof v === "string" && v.split(".").every((s) => DIGITS.test(s));
}

/** Compare two dot-separated numeric version strings. Returns -1, 0, or 1. Throws when either is
 *  not a version: every segment must be one or more digits, so "", "1..2" and " " are refused
 *  rather than read as 0. Segments compare exactly as BigInt, never as Number: a segment above
 *  2^53 would round, so "0.9007199254740993" would read as equal to "0.9007199254740992" (security
 *  review 72c958bb2784 of PR #18). */
export function compareVersions(a, b) {
    if (!isVersion(a) || !isVersion(b)) throw new Error(`invalid version: ${a} or ${b}`);
    const pa = a.split(".");
    const pb = b.split(".");
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const da = BigInt(pa[i] ?? 0);
        const db = BigInt(pb[i] ?? 0);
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

/** The kind of a directory entry: "link" when any link signal holds, else "dir", "file" for a
 *  regular file, and "other" for anything else (a FIFO, a socket, a device), which the verifier
 *  refuses. Exported so the "other" case is tested on hosts that cannot make such an entry. */
export function entryKind(link, st) {
    if (link) return "link";
    if (st.isDirectory()) return "dir";
    if (st.isFile()) return "file";
    return "other";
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
            const kind = entryKind(isLink(d, p, st, real), st);
            if (kind === "dir") visit(p);
            else if (kind === "file") out.push({ rel, kind, bytes: st.size });
            else out.push({ rel, kind });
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

/** The only options verifyInstaller takes. Any other key is refused, so a leftover or misspelled
 *  option (such as the removed skipRevocation / skipRollback) can never switch a check off. */
export const OPTIONS = ["revocationList", "versionFloor"];

/**
 * Verify an artefact directory against a trusted public key.
 * @param {string} dir
 * @param {import("node:crypto").KeyObject} trustedKey
 * @param {{ revocationList: string, versionFloor: string }} [opts]
 *   revocationList: the text of the revoked-keys list (an empty string revokes nothing). Required:
 *     absent, not a string, or malformed is a refusal (cannot tell is never a pass).
 *   versionFloor: the lowest version this host accepts (the installed version, or the floor the
 *     consumer pins). Required: absent or not a version is a refusal; a bundle below it is refused.
 *   Any other option is refused: key revocation and anti-rollback are mandatory (Cristian
 *   2026-12-16, "2 go").
 * @returns {Promise<{ ok: boolean, problems: { path: string, reason: string }[], manifest?: any }>}
 */
export async function verifyInstaller(dir, trustedKey, opts = {}) {
    const refuse = (path, reason) => ({ ok: false, problems: [{ path, reason }] });
    if (!trustedKey || trustedKey.asymmetricKeyType !== "ed25519") return refuse("(trusted key)", "no trusted ed25519 key given");

    // 0. Policy inputs, mandatory and fail closed (Decided by Cristian 2026-12-16: "Security
    //    checks are mandatory and fail closed; no opt-out flags"). No option skips a check, an
    //    unknown option is a refusal, and anything missing or malformed is a refusal.
    if (opts === null || typeof opts !== "object") return refuse("(options)", "options is not an object");
    for (const k of Object.keys(opts)) {
        if (!OPTIONS.includes(k)) return refuse("(options)", `unknown option ${k}; key revocation and anti-rollback are mandatory and cannot be turned off`);
    }
    if (typeof opts.revocationList !== "string") return refuse("(revocation list)", "no revocation list given; revocation is mandatory");
    const revoked = parseRevocationList(opts.revocationList);
    if (revoked === null) return refuse("(revocation list)", "revocation list is malformed or unreadable");
    if (typeof opts.versionFloor !== "string") return refuse("(version floor)", "no version floor given; anti-rollback is mandatory");
    if (!isVersion(opts.versionFloor)) return refuse("(version floor)", "version floor is not a valid version string");
    const floor = opts.versionFloor;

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
    if (!sig) return refuse(SIGNATURE, "not a base64 ed25519 signature");
    if (!edVerify(null, mBytes, trustedKey, sig)) {
        return refuse(SIGNATURE, "signature does not verify with the trusted key");
    }

    // 2. The manifest's shape.
    let manifest;
    try {
        manifest = JSON.parse(mBytes.toString("utf8"));
    } catch {
        return refuse(MANIFEST, "not valid JSON");
    }
    const shape = manifestProblems(manifest);
    if (shape.length) return { ok: false, problems: shape };
    if (manifest.key_id !== keyId(trustedKey)) {
        return refuse(MANIFEST, "key_id does not name the trusted key");
    }

    // 3. Key revocation (always): a listed key is refused.
    if (revoked.has(manifest.key_id)) return refuse(MANIFEST, "key is revoked");

    // 4. Anti-rollback (always): a bundle below the floor is refused, and so is a bundle whose
    //    own version cannot be compared.
    if (!isVersion(manifest.version)) return refuse(MANIFEST, "manifest version is not a valid version string");
    if (compareVersions(manifest.version, floor) < 0) return refuse(MANIFEST, `version ${manifest.version} is lower than the floor ${floor}`);

    // 5. What is on disk against what the manifest lists.
    const { problems, toHash } = diskProblems(walk(dir), manifest.files);
    for (const f of toHash) {
        if ((await sha256File(join(dir, f.path))) !== f.sha256) problems.push({ path: f.path, reason: "sha256 differs from manifest" });
    }
    return { ok: problems.length === 0, problems, manifest };
}

/**
 * The on-disk entries (from the walk) against the manifest's file list, before any hashing.
 * A link or any entry that is not a regular file is refused even when the manifest names it (a
 * FIFO named in a signed manifest would otherwise be opened and read). Exported so that refusal
 * is tested with an "other" entry on hosts that cannot create one.
 * @returns {{ problems: { path: string, reason: string }[], toHash: any[] }} toHash: the listed
 *   files present with the listed size, still to be hashed.
 */
export function diskProblems(entries, files) {
    const problems = [];
    const toHash = [];
    const listed = new Map(files.map((f) => [f.path, f]));
    const present = new Map();
    for (const e of entries) {
        if (e.rel === MANIFEST || e.rel === SIGNATURE) continue;
        if (e.kind !== "file") {
            problems.push({ path: e.rel, reason: e.kind === "link" ? "is a link, not a file" : "is not a regular file" });
            continue;
        }
        present.set(e.rel, e);
        if (!listed.has(e.rel)) problems.push({ path: e.rel, reason: "not in manifest" });
    }
    for (const f of files) {
        const e = present.get(f.path);
        if (!e) {
            problems.push({ path: f.path, reason: "named in manifest but missing" });
            continue;
        }
        if (e.bytes !== f.bytes) {
            problems.push({ path: f.path, reason: `size ${e.bytes} differs from manifest ${f.bytes}` });
            continue;
        }
        toHash.push(f);
    }
    return { problems, toHash };
}

/** The value after a flag, or null when there is none: end of the arguments, an empty or
 *  blank string, or the next flag. A flag given with no value is never treated as not given. */
function flagValue(args) {
    const v = args[0];
    if (typeof v !== "string" || v.trim() === "" || v.startsWith("--")) return null;
    return args.shift();
}

/** The opt-out flags removed 2026-12-16 (Cristian, "2 go": security checks are mandatory and fail
 *  closed; no opt-out flags). Given, either is a usage refusal naming it, never ignored. */
export const REMOVED_FLAGS = ["--insecure-skip-revocation", "--insecure-skip-rollback"];

/** The flags that take a value. Each may be given once: a repeat is a usage refusal naming the
 *  flag, so a later value can never override an earlier one (security review 72c958bb2784). */
export const VALUE_FLAGS = ["--pubkey", "--revoked-keys", "--version-floor"];

/** CLI. Returns the exit code; prints one line per problem on log. */
export async function main(argv, log = console.log) {
    const args = [...argv];
    let dir = null;
    let pub = null;
    let versionFloor = undefined;
    let revokedKeysPath = undefined;
    const given = new Set();
    while (args.length) {
        const a = args.shift();
        if (VALUE_FLAGS.includes(a)) {
            if (given.has(a)) {
                log(`usage: ${a} given more than once; each flag is taken once and a later value never overrides an earlier one`);
                return 2;
            }
            given.add(a);
        }
        if (a === "--pubkey") pub = flagValue(args);
        else if (REMOVED_FLAGS.includes(a)) {
            log(`usage: ${a} was removed: key revocation and anti-rollback are mandatory and cannot be turned off`);
            return 2;
        } else if (a === "--version-floor" || a === "--revoked-keys") {
            const v = flagValue(args);
            if (v === null) {
                log(`usage: ${a} needs a value; the check always runs and a flag without a value is never a skip`);
                return 2;
            }
            if (a === "--version-floor") versionFloor = v;
            else revokedKeysPath = v;
        } else if (dir === null && !a.startsWith("--")) dir = a;
        else {
            log(`usage: unknown argument ${a}`);
            return 2;
        }
    }
    if (!dir || !pub) {
        log("usage: node tools/verify-installer.mjs <artefact-dir> --pubkey <public-key.pem> --revoked-keys <file> --version-floor <ver>");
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
    const opts = { versionFloor };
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

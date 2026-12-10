// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// T1.00a: the offline signed installer artefact of the self-hosted relay. Every refusal case of
// tools/verify-installer.mjs, the fail-closed build, and a relay started from a built artefact
// outside the repository. Keys are generated per run; no release key is read.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createServer as netServer } from "node:net";
import { buildInstaller, collectModules, main as buildMain } from "../tools/build-installer.mjs";
import { verifyInstaller, loadPublicKey, keyId, compareVersions, parseRevocationList } from "../tools/verify-installer.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERIFY = join(ROOT, "tools", "verify-installer.mjs");
const BUILD = join(ROOT, "tools", "build-installer.mjs");

function keys() {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    return {
        priv: privateKey.export({ type: "pkcs8", format: "pem" }),
        pub: publicKey.export({ type: "spki", format: "pem" }),
        privateKey,
        publicKey,
    };
}

const K = keys();
const work = mkdtempSync(join(tmpdir(), "nhe-installer-test-"));
const pubPath = join(work, "trusted.pub.pem");
writeFileSync(pubPath, K.pub);
process.on("exit", () => rmSync(work, { recursive: true, force: true }));

let n = 0;
/** A fresh artefact with one fake image tar, signed with K. */
async function fresh(opts = {}) {
    const dir = join(work, `a${n++}`);
    const tar = join(work, `nhe-relay-image-${n}.tar`);
    writeFileSync(tar, Buffer.from("not a real image, but hashed and signed like one\n".repeat(64)));
    await buildInstaller({ keyPem: opts.keyPem ?? K.priv, out: dir, imageTars: [tar], ...opts.extra });
    return dir;
}

function cli(dir, pub = pubPath) {
    const args = [VERIFY, dir];
    if (pub) args.push("--pubkey", pub);
    const r = spawnSync(process.execPath, args, { encoding: "utf8" });
    return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function flipByte(path, at = 10) {
    const b = readFileSync(path);
    b[at] = b[at] ^ 0x01;
    writeFileSync(path, b);
}

async function refusedNaming(dir, path) {
    const r = await verifyInstaller(dir, loadPublicKey(K.pub));
    assert.equal(r.ok, false, `expected a refusal naming ${path}`);
    assert.ok(r.problems.some((p) => p.path === path), `problems ${JSON.stringify(r.problems)} do not name ${path}`);
    const c = cli(dir);
    assert.notEqual(c.status, 0, c.out);
    assert.match(c.out, new RegExp(`REFUSED ${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`));
    return r;
}

describe("verify-installer: a built artefact", () => {
    it("verifies: exit 0, every file listed, image tar included, key id of the trusted key", async () => {
        const dir = await fresh();
        const c = cli(dir);
        assert.equal(c.status, 0, c.out);
        assert.match(c.out, /^OK nhe-relay /);
        const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
        const paths = m.files.map((f) => f.path);
        for (const p of ["host/server.js", "src/index.js", "relay.config.js", "package.json", "Dockerfile"]) assert.ok(paths.includes(p), p);
        assert.ok(paths.some((p) => /^images\/.+\.tar$/.test(p)), "image tar listed");
        assert.equal(m.key_id, keyId(loadPublicKey(K.pub)));
        assert.equal(m.version, JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version);
    });
});

describe("verify-installer: refusals, each naming the file", () => {
    it("one byte changed in a shipped source file", async () => {
        const dir = await fresh();
        flipByte(join(dir, "src", "relay.js"));
        await refusedNaming(dir, "src/relay.js");
    });

    it("one byte changed in an image tar", async () => {
        const dir = await fresh();
        const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
        const tar = m.files.find((f) => f.path.startsWith("images/")).path;
        flipByte(join(dir, tar), 100);
        await refusedNaming(dir, tar);
    });

    it("a file not in the manifest is present", async () => {
        const dir = await fresh();
        writeFileSync(join(dir, "src", "extra.js"), "export const x = 1;\n");
        await refusedNaming(dir, "src/extra.js");
    });

    it("a file the manifest names is missing", async () => {
        const dir = await fresh();
        unlinkSync(join(dir, "src", "safety.js"));
        await refusedNaming(dir, "src/safety.js");
    });

    it("the signature is corrupted", async () => {
        const dir = await fresh();
        const s = readFileSync(join(dir, "manifest.sig"), "utf8").trim();
        const b = Buffer.from(s, "base64");
        b[0] ^= 0x01;
        writeFileSync(join(dir, "manifest.sig"), b.toString("base64") + "\n");
        await refusedNaming(dir, "manifest.sig");
    });

    it("the manifest is edited to match a tampered file (old signature)", async () => {
        const dir = await fresh();
        writeFileSync(join(dir, "src", "relay.js"), "export {};\n");
        const mPath = join(dir, "manifest.json");
        const m = JSON.parse(readFileSync(mPath, "utf8"));
        const e = m.files.find((f) => f.path === "src/relay.js");
        const { createHash } = await import("node:crypto");
        e.sha256 = createHash("sha256").update("export {};\n").digest("hex");
        e.bytes = 11;
        writeFileSync(mPath, JSON.stringify(m, null, 2) + "\n");
        await refusedNaming(dir, "manifest.sig");
    });

    it("signed by a key that is not the trusted one", async () => {
        const other = keys();
        const dir = await fresh({ keyPem: other.priv });
        await refusedNaming(dir, "manifest.sig");
    });

    it("manifest.sig missing", async () => {
        const dir = await fresh();
        unlinkSync(join(dir, "manifest.sig"));
        await refusedNaming(dir, "manifest.sig");
    });

    it("a manifest path that climbs out of the artefact, even when signed by the trusted key", async () => {
        const dir = await fresh();
        const mPath = join(dir, "manifest.json");
        const m = JSON.parse(readFileSync(mPath, "utf8"));
        m.files.push({ path: "../outside.js", bytes: 0, sha256: "0".repeat(64) });
        const bytes = Buffer.from(JSON.stringify(m, null, 2) + "\n");
        writeFileSync(mPath, bytes);
        writeFileSync(join(dir, "manifest.sig"), edSign(null, bytes, K.privateKey).toString("base64") + "\n");
        const r = await refusedNaming(dir, "../outside.js");
        assert.ok(r.problems.some((p) => p.path === "../outside.js" && /unsafe/.test(p.reason)), JSON.stringify(r.problems));
    });

    it("a manifest signed by the trusted key whose key_id names another key", async () => {
        const dir = await fresh();
        const mPath = join(dir, "manifest.json");
        const m = JSON.parse(readFileSync(mPath, "utf8"));
        m.key_id = keyId(keys().publicKey);
        const bytes = Buffer.from(JSON.stringify(m, null, 2) + "\n");
        writeFileSync(mPath, bytes);
        writeFileSync(join(dir, "manifest.sig"), edSign(null, bytes, K.privateKey).toString("base64") + "\n");
        const r = await refusedNaming(dir, "manifest.json");
        assert.ok(r.problems.some((p) => /key_id/.test(p.reason)), JSON.stringify(r.problems));
    });

    it("a link inside the artefact (a directory link: a junction on Windows, a symlink elsewhere)", async () => {
        const dir = await fresh();
        symlinkSync(join(dir, "src"), join(dir, "linked"), "junction");
        await refusedNaming(dir, "linked");
    });

    it("no trusted key: usage error, never a fallback to a key the artefact carries", async () => {
        const dir = await fresh();
        writeFileSync(join(dir, "trusted.pub.pem"), K.pub);
        const c = cli(dir, null);
        assert.equal(c.status, 2, c.out);
        const r = await verifyInstaller(dir, null);
        assert.equal(r.ok, false);
    });

    it("manifest is not a JSON object (an array), even when signed by the trusted key", async () => {
        const dir = await fresh();
        const mPath = join(dir, "manifest.json");
        const bytes = Buffer.from("[]\n");
        writeFileSync(mPath, bytes);
        writeFileSync(join(dir, "manifest.sig"), edSign(null, bytes, K.privateKey).toString("base64") + "\n");
        const r = await verifyInstaller(dir, loadPublicKey(K.pub));
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => p.reason === "not a JSON object"), JSON.stringify(r.problems));
    });

    it("manifest.sig is not a base64 ed25519 signature (plain text)", async () => {
        const dir = await fresh();
        writeFileSync(join(dir, "manifest.sig"), "this is not a valid signature\n");
        const r = await verifyInstaller(dir, loadPublicKey(K.pub));
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => p.reason === "not a base64 ed25519 signature"), JSON.stringify(r.problems));
    });

    it("a file listed twice in the manifest, even when signed", async () => {
        const dir = await fresh();
        const mPath = join(dir, "manifest.json");
        const m = JSON.parse(readFileSync(mPath, "utf8"));
        m.files.push({ ...m.files[0] });
        const bytes = Buffer.from(JSON.stringify(m, null, 2) + "\n");
        writeFileSync(mPath, bytes);
        writeFileSync(join(dir, "manifest.sig"), edSign(null, bytes, K.privateKey).toString("base64") + "\n");
        const r = await verifyInstaller(dir, loadPublicKey(K.pub));
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => p.reason === "listed twice in manifest"), JSON.stringify(r.problems));
    });

    it("manifest names its own control file (manifest.json), even when signed", async () => {
        const dir = await fresh();
        const mPath = join(dir, "manifest.json");
        const m = JSON.parse(readFileSync(mPath, "utf8"));
        m.files.push({ path: "manifest.json", bytes: 0, sha256: "0".repeat(64) });
        const bytes = Buffer.from(JSON.stringify(m, null, 2) + "\n");
        writeFileSync(mPath, bytes);
        writeFileSync(join(dir, "manifest.sig"), edSign(null, bytes, K.privateKey).toString("base64") + "\n");
        const r = await verifyInstaller(dir, loadPublicKey(K.pub));
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => p.reason === "manifest names its own control file"), JSON.stringify(r.problems));
    });

    it("a trusted key that is not Ed25519 (RSA): refused, never a silent fallback", async () => {
        const dir = await fresh();
        const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
        const r = await verifyInstaller(dir, rsa);
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => /no trusted ed25519 key/.test(p.reason)), JSON.stringify(r.problems));
    });

    it("a manifest path with a Windows reserved name (CON.js), even when signed", async () => {
        const dir = await fresh();
        const mPath = join(dir, "manifest.json");
        const m = JSON.parse(readFileSync(mPath, "utf8"));
        m.files.push({ path: "CON.js", bytes: 0, sha256: "0".repeat(64) });
        const bytes = Buffer.from(JSON.stringify(m, null, 2) + "\n");
        writeFileSync(mPath, bytes);
        writeFileSync(join(dir, "manifest.sig"), edSign(null, bytes, K.privateKey).toString("base64") + "\n");
        const r = await refusedNaming(dir, "CON.js");
        assert.ok(r.problems.some((p) => /unsafe/.test(p.reason)), JSON.stringify(r.problems));
    });

    it("a manifest path with a trailing dot, even when signed", async () => {
        const dir = await fresh();
        const mPath = join(dir, "manifest.json");
        const m = JSON.parse(readFileSync(mPath, "utf8"));
        m.files.push({ path: "file.", bytes: 0, sha256: "0".repeat(64) });
        const bytes = Buffer.from(JSON.stringify(m, null, 2) + "\n");
        writeFileSync(mPath, bytes);
        writeFileSync(join(dir, "manifest.sig"), edSign(null, bytes, K.privateKey).toString("base64") + "\n");
        const r = await refusedNaming(dir, "file.");
        assert.ok(r.problems.some((p) => /unsafe/.test(p.reason)), JSON.stringify(r.problems));
    });
});

describe("build-installer and verify-installer: CLI exit codes and provenance", () => {
    it("build CLI with --key and --out: exit 0, BUILT line, the artefact verifies", async () => {
        const keyPath = join(work, "build-cli.key.pem");
        writeFileSync(keyPath, K.priv);
        const out = join(work, "build-cli-out");
        const lines = [];
        const code = await buildMain(["--key", keyPath, "--out", out], (l) => lines.push(l));
        assert.equal(code, 0, lines.join("\n"));
        assert.match(lines.join("\n"), /^BUILT nhe-relay /m);
        assert.equal(existsSync(join(out, "manifest.json")), true);
        assert.equal((await verifyInstaller(out, loadPublicKey(K.pub))).ok, true);
    });

    it("build CLI: an unknown argument is a usage refusal, exit 2, nothing written", async () => {
        const out = join(work, "build-cli-unknown");
        const lines = [];
        const code = await buildMain(["--bogus", "--out", out], (l) => lines.push(l));
        assert.equal(code, 2, lines.join("\n"));
        assert.match(lines.join("\n"), /unknown argument --bogus/);
        assert.equal(existsSync(out), false);
    });

    it("build CLI: a build that fails exits 1, not 0", async () => {
        const keyPath = join(work, "build-cli-exists.key.pem");
        writeFileSync(keyPath, K.priv);
        const out = join(work, "build-cli-exists");
        mkdirSync(out);
        const lines = [];
        const code = await buildMain(["--key", keyPath, "--out", out], (l) => lines.push(l));
        assert.equal(code, 1, lines.join("\n"));
        assert.match(lines.join("\n"), /^FAILED: output already exists/m);
    });

    it("manifest source_commit is the repository HEAD the artefact was built from", async () => {
        const dir = await fresh();
        const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
        const g = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
        const head = g.status === 0 ? g.stdout.trim() : null;
        assert.equal(m.source_commit, head);
        if (head !== null) assert.match(m.source_commit, /^[0-9a-f]{40,64}$/);
    });

    it("verify CLI: an unknown flag or a second directory is a usage refusal, exit 2", async () => {
        const dir = await fresh();
        for (const extra of [["--bogus"], [dir]]) {
            const c = spawnSync(process.execPath, [VERIFY, dir, "--pubkey", pubPath, ...extra], { encoding: "utf8" });
            assert.equal(c.status, 2, c.stdout);
            assert.match(c.stdout, /^usage: unknown argument /m);
            assert.doesNotMatch(c.stdout, /^OK /m);
        }
    });
});

describe("build-installer: fails closed", () => {
    it("no key: refuses and writes nothing", async () => {
        const out = join(work, "nokey");
        await assert.rejects(buildInstaller({ keyPem: "", out }), /no signing key/);
        assert.equal(existsSync(out), false);
        const r = spawnSync(process.execPath, [BUILD, "--out", out], { encoding: "utf8" });
        assert.notEqual(r.status, 0);
        assert.equal(existsSync(out), false);
    });

    it("a key that is not Ed25519: refuses and writes nothing", async () => {
        const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
        const out = join(work, "rsakey");
        await assert.rejects(buildInstaller({ keyPem: rsa, out }), /not ed25519/);
        assert.equal(existsSync(out), false);
    });

    it("a module that imports a package (would need the network): refuses", () => {
        const root = mkdtempSync(join(work, "src-"));
        mkdirSync(join(root, "host"));
        writeFileSync(join(root, "host", "server.js"), 'import http from "node:http";\nimport { a } from "./a.js";\n');
        writeFileSync(join(root, "host", "a.js"), 'import left from "left-pad";\nexport const a = 1;\n');
        assert.throws(() => collectModules("host/server.js", root), /host\/a\.js imports "left-pad"/);
        writeFileSync(join(root, "host", "a.js"), 'export const a = await import("left-pad");\n');
        assert.throws(() => collectModules("host/server.js", root), /left-pad/);
        writeFileSync(join(root, "host", "a.js"), "export const a = 1;\n");
        assert.deepEqual(collectModules("host/server.js", root), ["host/a.js", "host/server.js"]);
    });

    it("a module that uses require() for a package: refuses", () => {
        const root = mkdtempSync(join(work, "src-"));
        mkdirSync(join(root, "host"));
        writeFileSync(join(root, "host", "server.js"), 'import http from "node:http";\nimport { a } from "./a.js";\n');
        writeFileSync(join(root, "host", "a.js"), 'const fs = require("left-pad");\nexport const a = 1;\n');
        assert.throws(() => collectModules("host/server.js", root), /left-pad/);
    });

    it("a module that uses createRequire() inline for a package: refuses", () => {
        const root = mkdtempSync(join(work, "src-"));
        mkdirSync(join(root, "host"));
        writeFileSync(join(root, "host", "server.js"), 'import http from "node:http";\nimport { a } from "./a.js";\n');
        writeFileSync(join(root, "host", "a.js"), 'import { createRequire } from "node:module";\nconst x = createRequire(import.meta.url)("left-pad");\nexport const a = 1;\n');
        assert.throws(() => collectModules("host/server.js", root), /left-pad/);
    });

    it("a module that assigns createRequire to a variable and calls it for a package: refuses", () => {
        const root = mkdtempSync(join(work, "src-"));
        mkdirSync(join(root, "host"));
        writeFileSync(join(root, "host", "server.js"), 'import http from "node:http";\nimport { a } from "./a.js";\n');
        writeFileSync(join(root, "host", "a.js"), 'import { createRequire } from "node:module";\nconst rq = createRequire(import.meta.url);\nconst x = rq("left-pad");\nexport const a = 1;\n');
        assert.throws(() => collectModules("host/server.js", root), /left-pad/);
    });

    it("a same-line import of a package (after a semicolon): refuses", () => {
        const root = mkdtempSync(join(work, "src-"));
        mkdirSync(join(root, "host"));
        writeFileSync(join(root, "host", "server.js"), 'import http from "node:http";\nimport { a } from "./a.js";\n');
        writeFileSync(join(root, "host", "a.js"), 'const b = 1; import left from "left-pad";\nexport const a = 1;\n');
        assert.throws(() => collectModules("host/server.js", root), /left-pad/);
    });

    it("a failure after the output was created removes it: no half-written artefact", async () => {
        const root = mkdtempSync(join(work, "src-"));
        mkdirSync(join(root, "host"));
        writeFileSync(join(root, "host", "server.js"), 'import http from "node:http";\n');
        for (const f of ["package.json", "LICENSE", "NOTICE"]) writeFileSync(join(root, f), f === "package.json" ? '{"name":"x","version":"0"}' : "x\n");
        mkdirSync(join(root, "Dockerfile"));
        const out = join(work, "halfway");
        await assert.rejects(buildInstaller({ keyPem: K.priv, out, root }));
        assert.equal(existsSync(out), false);
    });

    it("refuses to overwrite an existing output", async () => {
        const dir = await fresh();
        await assert.rejects(buildInstaller({ keyPem: K.priv, out: dir }), /already exists/);
        assert.equal(cli(dir).status, 0);
    });
});

/** Run the verify CLI on dir with the trusted key and the extra arguments as given. */
function cliWith(dir, extra) {
    const r = spawnSync(process.execPath, [VERIFY, dir, "--pubkey", pubPath, ...extra], { encoding: "utf8" });
    return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

// The two optional inputs (anti-rollback, revocation) are enforced whenever they are supplied:
// a flag given with no value, an empty value, or a list that cannot be read is a refusal with
// the reason named, never a skipped check (review of PR #18 at c6dd11ac2bd3).
describe("verify-installer CLI: --installed-version and --revoked-keys fail closed", () => {
    it("--installed-version valid: lower is refused (exit 1), equal is allowed (exit 0)", async () => {
        const dir = await fresh();
        const lower = cliWith(dir, ["--installed-version", "0.2.0"]);
        assert.equal(lower.status, 1, lower.out);
        assert.match(lower.out, /REFUSED manifest\.json: version 0\.1\.0 is lower than installed 0\.2\.0/);
        const same = cliWith(dir, ["--installed-version", "0.1.0"]);
        assert.equal(same.status, 0, same.out);
        assert.match(same.out, /^OK nhe-relay 0\.1\.0/m);
    });

    it("--installed-version with no value (last argument): usage refusal naming the flag, exit 2", async () => {
        const dir = await fresh();
        const c = cliWith(dir, ["--installed-version"]);
        assert.equal(c.status, 2, c.out);
        assert.match(c.out, /--installed-version needs a value/);
        assert.doesNotMatch(c.out, /^OK /m);
    });

    it("--installed-version followed by another flag: the flag is not taken as the value, exit 2", async () => {
        const dir = await fresh();
        const c = spawnSync(process.execPath, [VERIFY, dir, "--installed-version", "--pubkey", pubPath], { encoding: "utf8" });
        assert.equal(c.status, 2, c.stdout);
        assert.match(c.stdout, /--installed-version needs a value/);
    });

    it("--installed-version empty string: usage refusal naming the flag, exit 2", async () => {
        const dir = await fresh();
        const c = cliWith(dir, ["--installed-version", ""]);
        assert.equal(c.status, 2, c.out);
        assert.match(c.out, /--installed-version needs a value/);
    });

    it("--installed-version unreadable (not a version): refused, exit 1, reason named", async () => {
        const dir = await fresh();
        for (const v of ["abc", "1..2", "0.1.x", " "]) {
            const c = cliWith(dir, ["--installed-version", v]);
            assert.equal(c.status, v === " " ? 2 : 1, `${JSON.stringify(v)}: ${c.out}`);
            if (v !== " ") assert.match(c.out, /REFUSED manifest\.json: installed version is not a valid version string/);
        }
    });

    it("--revoked-keys valid: a listed key is refused (exit 1), an unlisted key is allowed (exit 0)", async () => {
        const dir = await fresh();
        const listed = join(work, `revoked-listed-${n}.txt`);
        writeFileSync(listed, "# revoked\n" + keyId(loadPublicKey(K.pub)) + "\n");
        const r = cliWith(dir, ["--revoked-keys", listed]);
        assert.equal(r.status, 1, r.out);
        assert.match(r.out, /REFUSED manifest\.json: key is revoked/);
        const other = join(work, `revoked-other-${n}.txt`);
        writeFileSync(other, "a".repeat(64) + "\n");
        const ok = cliWith(dir, ["--revoked-keys", other]);
        assert.equal(ok.status, 0, ok.out);
    });

    it("--revoked-keys with no value (last argument): usage refusal naming the flag, exit 2", async () => {
        const dir = await fresh();
        const c = cliWith(dir, ["--revoked-keys"]);
        assert.equal(c.status, 2, c.out);
        assert.match(c.out, /--revoked-keys needs a value/);
        assert.doesNotMatch(c.out, /^OK /m);
    });

    it("--revoked-keys empty string: usage refusal naming the flag, exit 2", async () => {
        const dir = await fresh();
        const c = cliWith(dir, ["--revoked-keys", ""]);
        assert.equal(c.status, 2, c.out);
        assert.match(c.out, /--revoked-keys needs a value/);
    });

    it("--revoked-keys unreadable (no such file, or a directory): refused, exit 1, reason named", async () => {
        const dir = await fresh();
        for (const p of [join(work, "no-such-revocation-list.txt"), work]) {
            const c = cliWith(dir, ["--revoked-keys", p]);
            assert.equal(c.status, 1, `${p}: ${c.out}`);
            assert.match(c.out, /REFUSED \(revocation list\): revoked-keys list cannot be read/);
            assert.doesNotMatch(c.out, /^OK /m);
        }
    });

    it("--revoked-keys malformed: refused, exit 1, reason named", async () => {
        const dir = await fresh();
        const bad = join(work, `revoked-bad-${n}.txt`);
        writeFileSync(bad, "not-a-key-id\n");
        const c = cliWith(dir, ["--revoked-keys", bad]);
        assert.equal(c.status, 1, c.out);
        assert.match(c.out, /REFUSED \(revocation list\): revocation list is malformed or unreadable/);
    });
});

describe("verify-installer: anti-rollback and key revocation", () => {
    it("a bundle whose version is lower than the installed one is refused", async () => {
        const dir = await fresh();
        const r = await verifyInstaller(dir, loadPublicKey(K.pub), { installedVersion: "0.2.0" });
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => /lower than installed/.test(p.reason)), JSON.stringify(r.problems));
    });

    it("first install (no installed version) is allowed", async () => {
        const dir = await fresh();
        const r = await verifyInstaller(dir, loadPublicKey(K.pub), { installedVersion: null });
        assert.equal(r.ok, true, JSON.stringify(r.problems));
        const r2 = await verifyInstaller(dir, loadPublicKey(K.pub), {});
        assert.equal(r2.ok, true, JSON.stringify(r2.problems));
    });

    it("same version as installed is allowed", async () => {
        const dir = await fresh();
        const r = await verifyInstaller(dir, loadPublicKey(K.pub), { installedVersion: "0.1.0" });
        assert.equal(r.ok, true, JSON.stringify(r.problems));
    });

    it("a bundle signed by a revoked key is refused", async () => {
        const dir = await fresh();
        const kid = keyId(loadPublicKey(K.pub));
        const r = await verifyInstaller(dir, loadPublicKey(K.pub), { revocationList: kid });
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => p.reason === "key is revoked"), JSON.stringify(r.problems));
    });

    it("a revocation list that does not list the key is allowed", async () => {
        const dir = await fresh();
        const r = await verifyInstaller(dir, loadPublicKey(K.pub), { revocationList: "a".repeat(64) });
        assert.equal(r.ok, true, JSON.stringify(r.problems));
    });

    it("a malformed revocation list is refused (cannot tell is never a pass)", async () => {
        const dir = await fresh();
        const r = await verifyInstaller(dir, loadPublicKey(K.pub), { revocationList: "not-a-valid-key-id" });
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => /malformed or unreadable/.test(p.reason)), JSON.stringify(r.problems));
    });

    it("an unreadable revocation list (null) is refused", async () => {
        const dir = await fresh();
        const r = await verifyInstaller(dir, loadPublicKey(K.pub), { revocationList: null });
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => /malformed or unreadable/.test(p.reason)), JSON.stringify(r.problems));
    });

    it("compareVersions: ordering", () => {
        assert.equal(compareVersions("0.1.0", "0.2.0"), -1);
        assert.equal(compareVersions("0.1.0", "0.1.0"), 0);
        assert.equal(compareVersions("0.2.0", "0.1.0"), 1);
        assert.equal(compareVersions("1.0.0", "0.9.9"), 1);
        assert.equal(compareVersions("0.1", "0.1.0"), 0);
        assert.throws(() => compareVersions("a.b.c", "0.1.0"), /invalid version/);
        assert.throws(() => compareVersions("0.1.0", ""), /invalid version/);
        assert.throws(() => compareVersions("0.1.0", "1..2"), /invalid version/);
    });

    it("parseRevocationList: valid, empty and malformed", () => {
        assert.equal(parseRevocationList("not-a-string"), null);
        assert.equal(parseRevocationList("bad"), null);
        const a = parseRevocationList("a".repeat(64));
        assert.ok(a instanceof Set);
        assert.equal(a.size, 1);
        const b = parseRevocationList("# comment\n" + "b".repeat(64) + "\n\n");
        assert.equal(b.size, 1);
        const c = parseRevocationList("");
        assert.equal(c.size, 0);
    });
});

async function freePort() {
    const s = netServer();
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    const port = s.address().port;
    await new Promise((r) => s.close(r));
    return port;
}

describe("the artefact runs on its own", () => {
    it("node host/server.js from a verified artefact outside the repository answers /health on the configured port", async () => {
        const dir = await fresh();
        assert.equal(cli(dir).status, 0);
        const port = await freePort();
        const child = spawn(process.execPath, ["host/server.js"], {
            cwd: dir,
            env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", NHE_RELAY_PORT: String(port), HOST: "127.0.0.1", RELAY_ENABLED: "no" },
            stdio: "ignore",
        });
        try {
            let body = null;
            for (let i = 0; i < 100 && !body; i++) {
                try {
                    const r = await fetch(`http://127.0.0.1:${port}/health`);
                    if (r.status === 200) body = await r.json();
                } catch {
                    await new Promise((r) => setTimeout(r, 100));
                }
            }
            assert.ok(body, "health never answered");
            assert.equal(body.service, "nhe-relay");
            assert.equal(body.ok, true);
        } finally {
            child.kill();
        }
    });
});

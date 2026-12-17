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
import { buildInstaller, collectModules, nonLiteralLoad, hiddenLoad, checkSourceCommit, main as buildMain } from "../tools/build-installer.mjs";
import { verifyInstaller, loadPublicKey, keyId, compareVersions, parseRevocationList, isVersion, OPTIONS, VALUE_FLAGS, entryKind, diskProblems, main as verifyMain } from "../tools/verify-installer.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERIFY = join(ROOT, "tools", "verify-installer.mjs");
const BUILD = join(ROOT, "tools", "build-installer.mjs");
// A fixed source commit for every build in this file: the build takes it as an input and never
// reads git, so these tests pass the same in a copy of the tree with no .git.
const SC = "0123456789abcdef0123456789abcdef01234567";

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

// Revocation and anti-rollback always run (Decided by Cristian 2026-12-10, "On by default
// (Recommended)"), so every passing verify supplies both: an empty revoked-keys list (revokes
// nothing) and a floor of 0.0.0 (accepts any version).
const OPTS = Object.freeze({ revocationList: "", versionFloor: "0.0.0" });
const emptyList = join(work, "revoked-none.txt");
writeFileSync(emptyList, "# no key revoked\n");
const POLICY = ["--revoked-keys", emptyList, "--version-floor", "0.0.0"];

let n = 0;
/** A fresh artefact with one fake image tar, signed with K. */
async function fresh(opts = {}) {
    const dir = join(work, `a${n++}`);
    const tar = join(work, `nhe-relay-image-${n}.tar`);
    writeFileSync(tar, Buffer.from("not a real image, but hashed and signed like one\n".repeat(64)));
    await buildInstaller({ keyPem: opts.keyPem ?? K.priv, sourceCommit: SC, out: dir, imageTars: [tar], ...opts.extra });
    return dir;
}

function cli(dir, pub = pubPath) {
    const args = [VERIFY, dir, ...POLICY];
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
    const r = await verifyInstaller(dir, loadPublicKey(K.pub), OPTS);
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
        const r = await verifyInstaller(dir, loadPublicKey(K.pub), OPTS);
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => p.reason === "not a JSON object"), JSON.stringify(r.problems));
    });

    it("manifest.sig is not a base64 ed25519 signature (plain text)", async () => {
        const dir = await fresh();
        writeFileSync(join(dir, "manifest.sig"), "this is not a valid signature\n");
        const r = await verifyInstaller(dir, loadPublicKey(K.pub), OPTS);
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
        const r = await verifyInstaller(dir, loadPublicKey(K.pub), OPTS);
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
        const r = await verifyInstaller(dir, loadPublicKey(K.pub), OPTS);
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => p.reason === "manifest names its own control file"), JSON.stringify(r.problems));
    });

    it("a trusted key that is not Ed25519 (RSA): refused, never a silent fallback", async () => {
        const dir = await fresh();
        const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
        const r = await verifyInstaller(dir, rsa, OPTS);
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
        const code = await buildMain(["--key", keyPath, "--source-commit", SC, "--out", out], (l) => lines.push(l));
        assert.equal(code, 0, lines.join("\n"));
        assert.match(lines.join("\n"), /^BUILT nhe-relay /m);
        assert.equal(existsSync(join(out, "manifest.json")), true);
        assert.equal((await verifyInstaller(out, loadPublicKey(K.pub), OPTS)).ok, true);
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
        const code = await buildMain(["--key", keyPath, "--source-commit", SC, "--out", out], (l) => lines.push(l));
        assert.equal(code, 1, lines.join("\n"));
        assert.match(lines.join("\n"), /^FAILED: output already exists/m);
    });

    it("manifest source_commit is exactly the commit given to the build (no git read)", async () => {
        const dir = await fresh();
        const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
        assert.strictEqual(m.source_commit, SC);
        // The CLI flag carries it through the same way.
        const keyPath = join(work, "build-cli-sc.key.pem");
        writeFileSync(keyPath, K.priv);
        const out = join(work, "build-cli-sc");
        const other = "fedcba9876543210fedcba9876543210fedcba98";
        assert.equal(await buildMain(["--key", keyPath, "--source-commit", other, "--out", out], () => {}), 0);
        assert.strictEqual(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).source_commit, other);
    });

    it("build refuses with no source_commit, a null one, or one that is not a 40-hex commit id; nothing written", async () => {
        const bad = [undefined, null, "", "abc1234", SC.toUpperCase(), SC + "0", ` ${SC}`, SC.slice(0, 39) + "g", 1234];
        for (const v of bad) {
            const out = join(work, `nosc-${n++}`);
            await assert.rejects(buildInstaller({ keyPem: K.priv, sourceCommit: v, out }), /no valid source commit/, String(v));
            assert.equal(existsSync(out), false, String(v));
            assert.throws(() => checkSourceCommit(v), /no valid source commit/, String(v));
        }
        assert.strictEqual(checkSourceCommit(SC), SC);
        // The CLI without --source-commit (or with no value) exits 1 and writes nothing.
        const keyPath = join(work, "build-cli-nosc.key.pem");
        writeFileSync(keyPath, K.priv);
        for (const extra of [[], ["--source-commit"]]) {
            const out = join(work, `build-cli-nosc-${n++}`);
            const lines = [];
            assert.equal(await buildMain(["--key", keyPath, "--out", out, ...extra], (l) => lines.push(l)), 1, lines.join("\n"));
            assert.match(lines.join("\n"), /^FAILED: no valid source commit/m);
            assert.equal(existsSync(out), false);
        }
    });

    it("verify CLI in process: an unknown argument returns exactly 2, a refusal exactly 1, OK exactly 0", async () => {
        const dir = await fresh();
        const out = [];
        assert.strictEqual(await verifyMain([dir, "--pubkey", pubPath, ...POLICY, "--bogus"], (l) => out.push(l), () => {}), 2);
        assert.strictEqual(await verifyMain([dir, "--pubkey", pubPath, ...POLICY], (l) => out.push(l), () => {}), 0);
        assert.match(out.join("\n"), /^OK nhe-relay 0\.1\.0: \d+ files verified, signature by key [0-9a-f]{64}$/m);
        flipByte(join(dir, "src", "relay.js"));
        assert.strictEqual(await verifyMain([dir, "--pubkey", pubPath, ...POLICY], (l) => out.push(l), () => {}), 1);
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
        // The Worker CI zero-dependency grep reads test sources, so the package name is built at run time.
        const SPEC = JSON.stringify(["left", "pad"].join("-"));
        writeFileSync(join(root, "host", "a.js"), `import left from ${SPEC};\nexport const a = 1;\n`);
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
        // The Worker CI zero-dependency grep reads test sources, so the package name is built at run time.
        const SPEC = JSON.stringify(["left", "pad"].join("-"));
        writeFileSync(join(root, "host", "a.js"), `const b = 1; import left from ${SPEC};\nexport const a = 1;\n`);
        assert.throws(() => collectModules("host/server.js", root), /left-pad/);
    });

    // Security review of PR #18 at a55821b38e2c: the literal-only scan missed import(x).
    it("a load whose specifier is not a string literal (import(x), template, require(x), createRequire): refuses", () => {
        const root = mkdtempSync(join(work, "src-"));
        mkdirSync(join(root, "host"));
        writeFileSync(join(root, "host", "server.js"), 'import http from "node:http";\nimport { a } from "./a.js";\n');
        const loose = [
            'const name = "left-pad";\nexport const a = await import(name);\n',
            "export const a = await import(`./${process.env.X}.js`);\n",
            "const n = 'left-pad';\nexport const a = require(n);\n",
            'import { createRequire } from "node:module";\nconst n = "x";\nexport const a = createRequire(import.meta.url)(n);\n',
            'import { createRequire } from "node:module";\nconst rq = createRequire(import.meta.url);\nconst n = "x";\nexport const a = rq(n);\n',
        ];
        for (const text of loose) {
            writeFileSync(join(root, "host", "a.js"), text);
            assert.throws(() => collectModules("host/server.js", root), /host\/a\.js loads a module whose specifier is not a string literal/, text);
        }
        // Literal loads of relative modules still pass, including a JSDoc import() type.
        writeFileSync(join(root, "host", "b.js"), "export const b = 1;\n");
        writeFileSync(join(root, "host", "a.js"), '/** @type {import("./b.js").b} */\nexport const a = await import("./b.js");\n');
        assert.deepEqual(collectModules("host/server.js", root), ["host/a.js", "host/b.js", "host/server.js"]);
    });

    it("nonLiteralLoad: names the call for each non-literal form, null for literal ones", () => {
        assert.equal(nonLiteralLoad("import(x)"), "import(");
        assert.equal(nonLiteralLoad("const rq = createRequire(u);\nrq(p)"), "rq(");
        assert.equal(nonLiteralLoad('const rq = createRequire(u);\nrq("./b.js")'), null);
        assert.equal(nonLiteralLoad('import("./a.js"); require("./b.js")'), null);
        assert.equal(collectModules().includes("host/server.js"), true, "the relay's own modules have no non-literal load");
    });

    it("a failure after the output was created removes it: no half-written artefact", async () => {
        const root = mkdtempSync(join(work, "src-"));
        mkdirSync(join(root, "host"));
        writeFileSync(join(root, "host", "server.js"), 'import http from "node:http";\n');
        for (const f of ["package.json", "LICENSE", "NOTICE"]) writeFileSync(join(root, f), f === "package.json" ? '{"name":"x","version":"0"}' : "x\n");
        mkdirSync(join(root, "Dockerfile"));
        const out = join(work, "halfway");
        await assert.rejects(buildInstaller({ keyPem: K.priv, sourceCommit: SC, out, root }));
        assert.equal(existsSync(out), false);
    });

    it("refuses to overwrite an existing output", async () => {
        const dir = await fresh();
        await assert.rejects(buildInstaller({ keyPem: K.priv, sourceCommit: SC, out: dir }), /already exists/);
        assert.equal(cli(dir).status, 0);
    });
});

/** Run the verify CLI on dir with the trusted key and exactly the extra arguments given (no
 *  policy flags added). */
function cliWith(dir, extra) {
    const r = spawnSync(process.execPath, [VERIFY, dir, "--pubkey", pubPath, ...extra], { encoding: "utf8" });
    return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? ""), stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const FLOOR = ["--version-floor", "0.0.0"];
const LIST = ["--revoked-keys", emptyList];

// Decided by Cristian 2026-12-16: "Security checks are mandatory and fail closed; no opt-out
// flags (Cristian 2026-12-16, '2 go')." Supersedes the 2026-12-10 logged opt-out. Revocation and
// anti-rollback always run; a missing, unreadable or malformed list, or a missing floor, is a
// refusal; the removed --insecure-skip-* flags are a usage refusal, never ignored.
describe("verify-installer CLI: revocation and anti-rollback are mandatory", () => {
    it("no revocation list: refused, exit 1, never OK", async () => {
        const dir = await fresh();
        for (const extra of [[], FLOOR]) {
            const c = cliWith(dir, extra);
            assert.equal(c.status, 1, c.out);
            assert.match(c.out, /^REFUSED \(revocation list\): no revocation list given; revocation is mandatory$/m);
            assert.doesNotMatch(c.out, /^OK /m);
        }
    });

    it("no version floor: refused, exit 1, never OK", async () => {
        const dir = await fresh();
        const c = cliWith(dir, LIST);
        assert.equal(c.status, 1, c.out);
        assert.match(c.out, /^REFUSED \(version floor\): no version floor given; anti-rollback is mandatory$/m);
        assert.doesNotMatch(c.out, /^OK /m);
    });

    it("no flags + a revoked key: refused, exit 1; a list naming another key: exit 0", async () => {
        const dir = await fresh();
        const listed = join(work, `revoked-listed-${n}.txt`);
        writeFileSync(listed, "# revoked\n" + keyId(loadPublicKey(K.pub)) + "\n");
        const r = cliWith(dir, ["--revoked-keys", listed, ...FLOOR]);
        assert.equal(r.status, 1, r.out);
        assert.match(r.out, /^REFUSED manifest\.json: key is revoked$/m);
        const other = join(work, `revoked-other-${n}.txt`);
        writeFileSync(other, "a".repeat(64) + "\n");
        const ok = cliWith(dir, ["--revoked-keys", other, ...FLOOR]);
        assert.equal(ok.status, 0, ok.out);
        assert.doesNotMatch(ok.out, /INSECURE/);
    });

    it("no flags + a downgrade below the floor: refused, exit 1; the same version: exit 0", async () => {
        const dir = await fresh();
        const lower = cliWith(dir, [...LIST, "--version-floor", "0.2.0"]);
        assert.equal(lower.status, 1, lower.out);
        assert.match(lower.out, /^REFUSED manifest\.json: version 0\.1\.0 is lower than the floor 0\.2\.0$/m);
        const same = cliWith(dir, [...LIST, "--version-floor", "0.1.0"]);
        assert.equal(same.status, 0, same.out);
        assert.match(same.out, /^OK nhe-relay 0\.1\.0/m);
    });

    it("removed --insecure-skip-revocation / --insecure-skip-rollback: usage refusal naming the flag, exit 2, with or without the inputs", async () => {
        const dir = await fresh();
        for (const flag of ["--insecure-skip-revocation", "--insecure-skip-rollback"]) {
            for (const extra of [[flag], [flag, ...FLOOR], [flag, ...LIST], [...LIST, ...FLOOR, flag]]) {
                const c = cliWith(dir, extra);
                assert.equal(c.status, 2, `${extra.join(" ")}: ${c.out}`);
                assert.equal(c.stdout, `usage: ${flag} was removed: key revocation and anti-rollback are mandatory and cannot be turned off\n`);
                assert.doesNotMatch(c.out, /^OK /m);
            }
        }
    });

    it("both removed flags together: usage refusal, exit 2, never OK, even with a valid list and floor", async () => {
        const dir = await fresh();
        const c = cliWith(dir, ["--insecure-skip-rollback", "--insecure-skip-revocation", ...LIST, ...FLOOR]);
        assert.equal(c.status, 2, c.out);
        assert.match(c.stdout, /^usage: --insecure-skip-rollback was removed: /m);
        assert.doesNotMatch(c.out, /^OK /m);
    });

    it("in process: a removed flag returns exactly 2 and logs one usage line; a near-miss spelling is an unknown argument", async () => {
        const dir = await fresh();
        for (const flag of ["--insecure-skip-revocation", "--insecure-skip-rollback"]) {
            const log = [];
            assert.strictEqual(await verifyMain([dir, "--pubkey", pubPath, flag, ...LIST, ...FLOOR], (l) => log.push(l)), 2);
            assert.deepEqual(log, [`usage: ${flag} was removed: key revocation and anti-rollback are mandatory and cannot be turned off`]);
        }
        for (const flag of ["--insecure-skip-revocation=1", "--skip-revocation", "--no-rollback"]) {
            const log = [];
            assert.strictEqual(await verifyMain([dir, "--pubkey", pubPath, flag, ...LIST, ...FLOOR], (l) => log.push(l)), 2, flag);
            assert.deepEqual(log, [`usage: unknown argument ${flag}`]);
        }
    });

    it("no environment variable turns a check off: an INSECURE/SKIP environment still refuses a missing list and floor", async () => {
        const dir = await fresh();
        const env = { ...process.env, NHE_INSECURE_SKIP_REVOCATION: "1", NHE_INSECURE_SKIP_ROLLBACK: "1", INSECURE_SKIP_REVOCATION: "1", SKIP_REVOCATION: "1", SKIP_ROLLBACK: "1" };
        const r = spawnSync(process.execPath, [VERIFY, dir, "--pubkey", pubPath], { encoding: "utf8", env });
        assert.equal(r.status, 1, r.stdout);
        assert.match(r.stdout, /^REFUSED \(revocation list\): no revocation list given; revocation is mandatory$/m);
        assert.equal(readFileSync(VERIFY, "utf8").includes("process.env"), false, "the verifier reads no environment variable");
    });

    it("--version-floor with no value, a flag as value, or an empty value: usage refusal naming the flag, exit 2", async () => {
        const dir = await fresh();
        for (const args of [[...LIST, "--version-floor"], ["--version-floor", "--pubkey", pubPath, ...LIST], [...LIST, "--version-floor", ""]]) {
            const r = spawnSync(process.execPath, [VERIFY, dir, "--pubkey", pubPath, ...args], { encoding: "utf8" });
            assert.equal(r.status, 2, r.stdout);
            assert.match(r.stdout, /--version-floor needs a value/);
            assert.doesNotMatch(r.stdout, /^OK /m);
        }
    });

    it("--version-floor not a version: refused, exit 1, reason named (a blank value is usage, exit 2)", async () => {
        const dir = await fresh();
        for (const v of ["abc", "1..2", "0.1.x", " "]) {
            const c = cliWith(dir, [...LIST, "--version-floor", v]);
            assert.equal(c.status, v === " " ? 2 : 1, `${JSON.stringify(v)}: ${c.out}`);
            if (v !== " ") assert.match(c.out, /^REFUSED \(version floor\): version floor is not a valid version string$/m);
        }
    });

    it("--revoked-keys with no value or an empty value: usage refusal naming the flag, exit 2", async () => {
        const dir = await fresh();
        for (const args of [[...FLOOR, "--revoked-keys"], [...FLOOR, "--revoked-keys", ""]]) {
            const c = cliWith(dir, args);
            assert.equal(c.status, 2, c.out);
            assert.match(c.out, /--revoked-keys needs a value/);
            assert.doesNotMatch(c.out, /^OK /m);
        }
    });

    it("--revoked-keys unreadable (no such file, or a directory): refused, exit 1, reason named", async () => {
        const dir = await fresh();
        for (const p of [join(work, "no-such-revocation-list.txt"), work]) {
            const c = cliWith(dir, ["--revoked-keys", p, ...FLOOR]);
            assert.equal(c.status, 1, `${p}: ${c.out}`);
            assert.match(c.out, /REFUSED \(revocation list\): revoked-keys list cannot be read/);
            assert.doesNotMatch(c.out, /^OK /m);
        }
    });

    it("--revoked-keys malformed: refused, exit 1, reason named", async () => {
        const dir = await fresh();
        const bad = join(work, `revoked-bad-${n}.txt`);
        writeFileSync(bad, "not-a-key-id\n");
        const c = cliWith(dir, ["--revoked-keys", bad, ...FLOOR]);
        assert.equal(c.status, 1, c.out);
        assert.match(c.out, /^REFUSED \(revocation list\): revocation list is malformed or unreadable$/m);
    });
});

describe("verifyInstaller: revocation and anti-rollback are mandatory", () => {
    const key = () => loadPublicKey(K.pub);
    const reasons = (r) => r.problems.map((p) => `${p.path}: ${p.reason}`);

    it("no options at all: refused for the missing revocation list", async () => {
        const dir = await fresh();
        const r = await verifyInstaller(dir, key());
        assert.equal(r.ok, false);
        assert.deepEqual(reasons(r), ["(revocation list): no revocation list given; revocation is mandatory"]);
    });

    it("a revocation list that is not a string (null, undefined): refused as missing", async () => {
        const dir = await fresh();
        for (const revocationList of [null, undefined, 42]) {
            const r = await verifyInstaller(dir, key(), { revocationList, versionFloor: "0.0.0" });
            assert.deepEqual(reasons(r), ["(revocation list): no revocation list given; revocation is mandatory"], String(revocationList));
        }
    });

    it("a malformed revocation list: refused (cannot tell is never a pass)", async () => {
        const dir = await fresh();
        const r = await verifyInstaller(dir, key(), { revocationList: "not-a-valid-key-id", versionFloor: "0.0.0" });
        assert.deepEqual(reasons(r), ["(revocation list): revocation list is malformed or unreadable"]);
    });

    it("a list but no version floor (absent or null): refused for the missing floor", async () => {
        const dir = await fresh();
        for (const versionFloor of [undefined, null]) {
            const r = await verifyInstaller(dir, key(), { revocationList: "" , versionFloor });
            assert.deepEqual(reasons(r), ["(version floor): no version floor given; anti-rollback is mandatory"]);
        }
    });

    it("a version floor that is not a version: refused", async () => {
        const dir = await fresh();
        for (const versionFloor of ["abc", "1..2", "", " "]) {
            const r = await verifyInstaller(dir, key(), { revocationList: "", versionFloor });
            assert.deepEqual(reasons(r), ["(version floor): version floor is not a valid version string"], JSON.stringify(versionFloor));
        }
    });

    it("a bundle signed by a revoked key is refused; a list naming another key is allowed", async () => {
        const dir = await fresh();
        const kid = keyId(key());
        const r = await verifyInstaller(dir, key(), { revocationList: `# old\n${"a".repeat(64)}\n${kid}\n`, versionFloor: "0.0.0" });
        assert.deepEqual(reasons(r), ["manifest.json: key is revoked"]);
        const ok = await verifyInstaller(dir, key(), { revocationList: "a".repeat(64), versionFloor: "0.0.0" });
        assert.equal(ok.ok, true, JSON.stringify(ok.problems));
    });

    it("a bundle below the floor is refused; at or above the floor is allowed", async () => {
        const dir = await fresh();
        const low = await verifyInstaller(dir, key(), { revocationList: "", versionFloor: "0.1.1" });
        assert.deepEqual(reasons(low), ["manifest.json: version 0.1.0 is lower than the floor 0.1.1"]);
        for (const versionFloor of ["0.1.0", "0.0.9", "0"]) {
            const r = await verifyInstaller(dir, key(), { revocationList: "", versionFloor });
            assert.equal(r.ok, true, `${versionFloor}: ${JSON.stringify(r.problems)}`);
        }
    });

    it("a signed manifest whose own version is not a version: refused, not compared", async () => {
        const dir = await fresh();
        const mPath = join(dir, "manifest.json");
        const m = JSON.parse(readFileSync(mPath, "utf8"));
        m.version = "latest";
        const bytes = Buffer.from(JSON.stringify(m, null, 2) + "\n");
        writeFileSync(mPath, bytes);
        writeFileSync(join(dir, "manifest.sig"), edSign(null, bytes, K.privateKey).toString("base64") + "\n");
        const r = await verifyInstaller(dir, key(), OPTS);
        assert.deepEqual(reasons(r), ["manifest.json: manifest version is not a valid version string"]);
    });

    it("removed opt-outs skipRevocation / skipRollback (any value): refused, never a skip, even with a valid list and floor", async () => {
        const dir = await fresh();
        const kid = keyId(key());
        for (const name of ["skipRevocation", "skipRollback"]) {
            for (const value of [true, false, "yes", 1, undefined]) {
                const r = await verifyInstaller(dir, key(), { revocationList: "", versionFloor: "0.0.0", [name]: value });
                assert.equal(r.ok, false, `${name}=${String(value)}`);
                assert.deepEqual(reasons(r), [`(options): unknown option ${name}; key revocation and anti-rollback are mandatory and cannot be turned off`], `${name}=${String(value)}`);
            }
        }
        // The old opt-out shape (a revoked key and an impossible floor, both "skipped") is refused.
        const old = await verifyInstaller(dir, key(), { skipRevocation: true, revocationList: kid, skipRollback: true, versionFloor: "9.9.9" });
        assert.equal(old.ok, false);
        assert.match(reasons(old)[0], /^\(options\): unknown option skip/);
        assert.equal(Object.hasOwn(old, "skipped"), false);
    });

    it("any unknown option, or options that are not an object, is refused before the artefact is read", async () => {
        const dir = await fresh();
        for (const name of ["insecure", "skip", "revocationlist", "noRollback"]) {
            const r = await verifyInstaller(dir, key(), { revocationList: "", versionFloor: "0.0.0", [name]: true });
            assert.deepEqual(reasons(r), [`(options): unknown option ${name}; key revocation and anti-rollback are mandatory and cannot be turned off`], name);
        }
        for (const opts of [null, "x", 1]) {
            const r = await verifyInstaller(dir, key(), opts);
            assert.deepEqual(reasons(r), ["(options): options is not an object"], String(opts));
        }
        assert.deepEqual(OPTIONS, ["revocationList", "versionFloor"]);
    });

    it("the result carries no skipped list: nothing is ever skipped", async () => {
        const dir = await fresh();
        const ok = await verifyInstaller(dir, key(), OPTS);
        assert.equal(ok.ok, true, JSON.stringify(ok.problems));
        assert.deepEqual(Object.keys(ok).sort(), ["manifest", "ok", "problems"]);
        unlinkSync(join(dir, "manifest.sig"));
        const bad = await verifyInstaller(dir, key(), OPTS);
        assert.deepEqual(Object.keys(bad).sort(), ["ok", "problems"]);
    });

    it("compareVersions and isVersion", () => {
        assert.equal(compareVersions("0.1.0", "0.2.0"), -1);
        assert.equal(compareVersions("0.1.0", "0.1.0"), 0);
        assert.equal(compareVersions("0.2.0", "0.1.0"), 1);
        assert.equal(compareVersions("1.0.0", "0.9.9"), 1);
        assert.equal(compareVersions("0.10.0", "0.9.0"), 1);
        assert.equal(compareVersions("0.1", "0.1.0"), 0);
        assert.equal(compareVersions("0.1.0.1", "0.1.0"), 1);
        assert.throws(() => compareVersions("a.b.c", "0.1.0"), /invalid version/);
        assert.throws(() => compareVersions("0.1.0", ""), /invalid version/);
        assert.throws(() => compareVersions("0.1.0", "1..2"), /invalid version/);
        assert.throws(() => compareVersions(1, "1"), /invalid version/);
        for (const v of ["0", "0.1.0", "10.20.30"]) assert.equal(isVersion(v), true, v);
        for (const v of ["", " ", "1..2", "0.1.x", "v1", null, undefined, 1]) assert.equal(isVersion(v), false, String(v));
    });

    it("parseRevocationList: valid, empty and malformed", () => {
        assert.equal(parseRevocationList(42), null);
        assert.equal(parseRevocationList("bad"), null);
        assert.equal(parseRevocationList("A".repeat(64)), null);
        const a = parseRevocationList("a".repeat(64));
        assert.ok(a instanceof Set);
        assert.equal(a.size, 1);
        const b = parseRevocationList("# comment\n" + "b".repeat(64) + "  # trailing\n\n");
        assert.deepEqual([...b], ["b".repeat(64)]);
        const c = parseRevocationList("");
        assert.equal(c.size, 0);
    });
});

/** Rewrite dir's manifest with edit (on the parsed object, or raw bytes when edit returns a
 *  Buffer) and sign the result with the trusted key, so only the guard under test can refuse. */
function resign(dir, edit) {
    const mPath = join(dir, "manifest.json");
    const m = JSON.parse(readFileSync(mPath, "utf8"));
    const out = edit(m);
    const bytes = Buffer.isBuffer(out) ? out : Buffer.from(JSON.stringify(m, null, 2) + "\n");
    writeFileSync(mPath, bytes);
    writeFileSync(join(dir, "manifest.sig"), edSign(null, bytes, K.privateKey).toString("base64") + "\n");
}

// Security review 72c958bb2784 of PR #18: a test for each guard that had none, repeated flags
// refused, exact version compare, and the loader forms the import scan missed. Each is shown red
// with its guard removed by the installer I52-I63 entries of tools/guard-mutations.mjs.
describe("verify-installer: guards named by review 72c958bb2784", () => {
    const key = () => loadPublicKey(K.pub);
    const reasons = (r) => r.problems.map((p) => `${p.path}: ${p.reason}`);

    it("a signed manifest whose schema is not the v1 schema (other, absent): refused for the schema alone", async () => {
        for (const schema of ["nhe-relay.installer.manifest/v2", undefined]) {
            const dir = await fresh();
            resign(dir, (m) => {
                m.schema = schema;
            });
            const r = await verifyInstaller(dir, key(), OPTS);
            assert.deepEqual(reasons(r), ["manifest.json: schema is not nhe-relay.installer.manifest/v1"], String(schema));
        }
    });

    it("a signed manifest entry whose sha256 is not 64 lowercase hex: refused for the format, before any hashing", async () => {
        for (const bad of [(h) => h.toUpperCase(), (h) => h.slice(1), () => 42]) {
            const dir = await fresh();
            let path;
            resign(dir, (m) => {
                const f = m.files.find((x) => x.path === "src/relay.js");
                path = f.path;
                f.sha256 = bad(f.sha256);
            });
            const r = await verifyInstaller(dir, key(), OPTS);
            assert.deepEqual(reasons(r), [`${path}: sha256 is not 64 lowercase hex`]);
        }
    });

    it("a signed manifest entry whose bytes is not a non-negative integer: refused for the format", async () => {
        for (const bad of [-1, 1.5, "12", null]) {
            const dir = await fresh();
            resign(dir, (m) => {
                m.files.find((x) => x.path === "src/relay.js").bytes = bad;
            });
            const r = await verifyInstaller(dir, key(), OPTS);
            assert.deepEqual(reasons(r), ["src/relay.js: bytes is not a non-negative integer"], JSON.stringify(bad));
        }
    });

    it("a manifest that is not valid JSON, signed by the trusted key: refused, never a throw (library and CLI)", async () => {
        const dir = await fresh();
        resign(dir, () => Buffer.from('{"schema": "nhe-relay.installer.manifest/v1",\n'));
        const r = await verifyInstaller(dir, key(), OPTS);
        assert.deepEqual(reasons(r), ["manifest.json: not valid JSON"]);
        const c = cli(dir);
        assert.equal(c.status, 1, c.out);
        assert.equal(c.out, "REFUSED manifest.json: not valid JSON\n");
    });

    it("an entry that is not a regular file is refused even when the manifest names it, and is never hashed", () => {
        const st = (dir, file) => ({ isDirectory: () => dir, isFile: () => file });
        assert.equal(entryKind(false, st(false, false)), "other");
        assert.equal(entryKind(false, st(false, true)), "file");
        assert.equal(entryKind(false, st(true, false)), "dir");
        assert.equal(entryKind(true, st(false, true)), "link");
        const files = [{ path: "pipe", bytes: 0, sha256: "0".repeat(64) }, { path: "a.js", bytes: 3, sha256: "1".repeat(64) }];
        const d = diskProblems([{ rel: "pipe", kind: "other" }, { rel: "a.js", kind: "file", bytes: 3 }, { rel: "manifest.json", kind: "file", bytes: 9 }], files);
        assert.deepEqual(d.problems, [{ path: "pipe", reason: "is not a regular file" }, { path: "pipe", reason: "named in manifest but missing" }]);
        assert.deepEqual(d.toHash.map((f) => f.path), ["a.js"]);
    });

    it("a real FIFO inside the artefact, named in the signed manifest: refused, not opened (POSIX hosts)", { skip: process.platform === "win32" && "no FIFO on Windows; the case is covered above" }, async () => {
        const dir = await fresh();
        const made = spawnSync("mkfifo", [join(dir, "pipe")]);
        assert.equal(made.status, 0, "mkfifo");
        resign(dir, (m) => {
            m.files.push({ path: "pipe", bytes: 0, sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" });
            m.files.sort((a, b) => (a.path < b.path ? -1 : 1));
        });
        const r = await verifyInstaller(dir, key(), OPTS);
        assert.equal(r.ok, false);
        assert.ok(r.problems.some((p) => p.path === "pipe" && p.reason === "is not a regular file"), JSON.stringify(r.problems));
    });

    it("CLI: a --pubkey that is not Ed25519 (RSA) is a usage refusal, exit 2, naming the key type", async () => {
        const dir = await fresh();
        const rsaPath = join(work, "rsa.pub.pem");
        writeFileSync(rsaPath, generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }));
        const c = cli(dir, rsaPath);
        assert.equal(c.status, 2, c.out);
        assert.match(c.out, /^usage: cannot load trusted key .*: trusted key is rsa, not ed25519$/m);
        assert.doesNotMatch(c.out, /^(OK|REFUSED) /m);
        assert.throws(() => loadPublicKey(readFileSync(rsaPath, "utf8")), /trusted key is rsa, not ed25519/);
    });

    it("CLI: --pubkey, --revoked-keys or --version-floor given twice is a usage refusal naming the flag; a later value never overrides", async () => {
        const dir = await fresh();
        const revoked = join(work, `revoked-twice-${n}.txt`);
        writeFileSync(revoked, keyId(key()) + "\n");
        const other = keys();
        const otherPub = join(work, `other-${n}.pub.pem`);
        writeFileSync(otherPub, other.pub);
        // Each pair: the first value refuses on its own; the later value would pass if it won.
        const cases = [
            ["--pubkey", [dir, "--pubkey", otherPub, "--pubkey", pubPath, ...POLICY]],
            ["--revoked-keys", [dir, "--pubkey", pubPath, "--revoked-keys", revoked, "--revoked-keys", emptyList, ...FLOOR]],
            ["--version-floor", [dir, "--pubkey", pubPath, ...LIST, "--version-floor", "9.9.9", "--version-floor", "0.0.0"]],
            ["--version-floor", [dir, "--pubkey", pubPath, ...LIST, "--version-floor", "0.0.0", "--version-floor", "0.0.0"]],
        ];
        for (const [flag, argv] of cases) {
            const log = [];
            assert.strictEqual(await verifyMain(argv, (l) => log.push(l)), 2, argv.join(" "));
            assert.deepEqual(log, [`usage: ${flag} given more than once; each flag is taken once and a later value never overrides an earlier one`]);
        }
        assert.deepEqual(VALUE_FLAGS, ["--pubkey", "--revoked-keys", "--version-floor"]);
        const r = spawnSync(process.execPath, [VERIFY, dir, "--pubkey", pubPath, ...LIST, "--version-floor", "9.9.9", "--version-floor", "0.0.0"], { encoding: "utf8" });
        assert.equal(r.status, 2, r.stdout);
        assert.doesNotMatch(r.stdout, /^OK /m);
    });

    it("versions compare exactly: a segment above 2^53 is not rounded (compareVersions and the floor check)", async () => {
        assert.equal(compareVersions("0.9007199254740993", "0.9007199254740992"), 1);
        assert.equal(compareVersions("0.9007199254740992", "0.9007199254740993"), -1);
        assert.equal(compareVersions("18446744073709551617", "18446744073709551616"), 1);
        assert.equal(compareVersions("1.007", "1.7"), 0);
        const dir = await fresh();
        resign(dir, (m) => {
            m.version = "1.9007199254740992";
        });
        const low = await verifyInstaller(dir, key(), { revocationList: "", versionFloor: "1.9007199254740993" });
        assert.deepEqual(reasons(low), ["manifest.json: version 1.9007199254740992 is lower than the floor 1.9007199254740993"]);
        const same = await verifyInstaller(dir, key(), { revocationList: "", versionFloor: "1.9007199254740992" });
        assert.equal(same.ok, true, JSON.stringify(same.problems));
    });
});

describe("build-installer: loader forms the scan cannot follow (review 72c958bb2784)", () => {
    it("refuses require taken as a value, module.require, a comment before the argument, and createRequire passed on", () => {
        const root = mkdtempSync(join(work, "src-"));
        mkdirSync(join(root, "host"));
        writeFileSync(join(root, "host", "server.js"), 'import http from "node:http";\nimport { a } from "./a.js";\n');
        const forms = [
            "const r = require;\nexport const a = r(process.env.X);\n",
            "export const a = module.require(process.env.X);\n",
            "const r = module.require;\nexport const a = r(process.env.X);\n",
            "export const a = await import /*c*/ (process.env.X);\n",
            "export const a = await import // c\n(process.env.X);\n",
            "export const a = require /*c*/ (process.env.X);\n",
            'import { createRequire } from "node:module";\nconst f = (g) => g(import.meta.url);\nexport const a = f(createRequire)(process.env.X);\n',
            "const { require: r } = module;\nexport const a = r(process.env.X);\n",
        ];
        for (const text of forms) {
            writeFileSync(join(root, "host", "a.js"), text);
            assert.throws(() => collectModules("host/server.js", root), /host\/a\.js (uses a module loader in a form the build cannot follow|loads a module whose specifier is not a string literal)/, text);
        }
        for (const text of forms.filter((t) => !t.includes("module.require(process"))) assert.notEqual(hiddenLoad(text), null, text);
    });

    it("hiddenLoad: null for direct literal calls, createRequire imported by name, and prose that says require", () => {
        assert.equal(hiddenLoad('import { readFileSync, createRequire } from "node:module";\nconst rq = createRequire(import.meta.url);\nrq("./b.js");\n'), null);
        assert.equal(hiddenLoad('const x = require("./b.js");\n// all other methods require a valid bearer token\n'), null);
        assert.equal(hiddenLoad('export const a = await import("./b.js");\n'), null);
        assert.equal(hiddenLoad("const r = require;"), "= require");
        assert.equal(hiddenLoad("import /*c*/ (x)"), "import /*");
        assert.deepEqual(collectModules().length > 0, true, "the relay's own modules use no hidden loader");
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

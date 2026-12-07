# T1.00a: offline signed installer for the customer's own nhe-relay

**Task T1.00a (M1, W3) | The Atom | 2026-12-07 | Status: Current**
**Consumer: T1.02** (tiresias-zt install bundle, "bundles the customer's own nhe-relay instance").
**Next: T1.00b** (clean-host offline bring-up of this artefact).

## What it is

A versioned release artefact of the self-hosted relay (`host/server.js`) in the Node package
form: the relay has no dependencies, so there is nothing to vendor. The artefact is a directory:

| Path | What |
|---|---|
| `host/`, `src/`, `relay.config.js`, `personas/`, `knowledge/` | every module `host/server.js` reaches, followed through its imports |
| `package.json` | `"type": "module"`, which makes the modules load; the version |
| `LICENSE`, `NOTICE`, `Dockerfile` | licence, and the Dockerfile for a consumer that builds an image itself |
| `images/<name>.tar` | each `--image-tar` given to the build (a `docker save` output); none by default |
| `manifest.json` | schema, name, version, source commit, entry, key id, and path + bytes + sha256 of EVERY file above; the version drives anti-rollback |
| `manifest.sig` | detached Ed25519 signature (base64) over the exact bytes of `manifest.json` |

Installing is copying the directory and running `node host/server.js` (Node 20 or later) with
`NHE_RELAY_PORT`, `RELAY_HMAC_KEY` and `RELAY_ENABLED` set. Nothing is fetched: the build
refuses any module that imports or requires something other than a relative path or a `node:`
builtin (including `require()`, `createRequire()` and same-line imports).

## Build

```bash
node tools/build-installer.mjs --key <ed25519-private.pem> [--out <dir>] [--image-tar <file>]...
```

Default output: `dist/nhe-relay-<version>/` (ignored by git). Fail closed:

- no `--key`, or a key that is not Ed25519: exit non-zero, nothing written;
- an import that would need the network: exit non-zero, nothing written;
- an output that already exists: refused, the existing one untouched;
- any failure after the output was created (a copy, the signing, the self-check): the output
  is removed, so an unsigned or half-written artefact is never left behind.

Files are copied first and hashed after the copy (image tars included), the manifest is signed
last, and the finished artefact is verified with the public half of the key before the build
reports `BUILT`.

## Verify

```bash
node tools/verify-installer.mjs <artefact-dir> --pubkey <trusted-public.pem>
                        [--installed-version <ver>] [--revoked-keys <file>]
```

Exit 0: every check holds. Exit 1: refused, one `REFUSED <path>: <reason>` line per problem.
Exit 2: usage (no directory, no trusted key, a key that is not Ed25519).

`--installed-version <ver>`: anti-rollback. When the caller passes the version recorded as
installed, a bundle whose version is lower is refused. No version (or null) means first install:
allowed, and the caller records the version for next time.

`--revoked-keys <file>`: key revocation. The file is a list of 64-char lowercase hex key ids,
one per line, `#` for comments. A bundle signed by a key whose id is listed is refused. A file
that cannot be read or contains a malformed line is itself a refusal (cannot tell is never a pass).

The trusted key always comes from the caller. The verifier never uses a key the artefact
carries: a bundle that ships the key it was signed with proves nothing (the T1.02 audit finding
on the docs-bundle verifier).

Refused, each naming the file:

| Case | Reported as |
|---|---|
| one byte changed in any shipped file, image tars included | `<path>: sha256 differs from manifest` (or `size ... differs`) |
| signature does not verify (corrupted, other key, manifest edited after signing) | `manifest.sig: signature does not verify with the trusted key` |
| a file not in the manifest is present | `<path>: not in manifest` |
| the manifest names a file that is missing | `<path>: named in manifest but missing` |
| `manifest.json` or `manifest.sig` missing | `<name>: missing` |
| a manifest path that is absolute, has `..`, or is otherwise not plain | `<path>: unsafe or malformed path in manifest` |
| a link (symlink or Windows junction) anywhere in the artefact | `<path>: is a link, not a file` |
| a signed manifest whose `key_id` is not the trusted key's | `manifest.json: key_id does not name the trusted key` |
| a trusted key that is not Ed25519 (RSA, etc.) | `(trusted key): no trusted ed25519 key given` |
| the manifest is not a JSON object (an array, a string) | `manifest.json: not a JSON object` |
| `manifest.sig` is not a base64 ed25519 signature | `manifest.sig: not a base64 ed25519 signature` |
| a file listed twice in the manifest | `<path>: listed twice in manifest` |
| the manifest names its own `manifest.json` or `manifest.sig` | `<path>: manifest names its own control file` |
| a manifest path with a Windows reserved name (CON, PRN, AUX, NUL, COM1-9, LPT1-9) | `<path>: unsafe or malformed path in manifest` |
| a manifest path with a trailing dot (Windows strips it) | `<path>: unsafe or malformed path in manifest` |
| a bundle whose version is lower than the installed one | `manifest.json: version ... is lower than installed ...` |
| a bundle signed by a key listed in the revoked-keys file | `manifest.json: key is revoked` |
| a revoked-keys file that is unreadable or malformed | `(revocation list): revocation list is malformed or unreadable` |

## How T1.02 consumes it

1. Copy the artefact directory into the install bundle as is (for example under `relay/`).
   Optionally build with `--image-tar` so a `docker save` image of the relay ships inside the
   same signed manifest.
2. At install time, before anything starts, T1.02 runs `tools/verify-installer.mjs` from this
   repository (deliberately not shipped inside the artefact: a verifier carried by the thing it
   checks proves nothing), or an equivalent check of the same manifest format, with the release
   public key pinned in the bundle's own trust anchor. Exit non-zero: stop, start nothing.
3. Start with `node host/server.js` from the verified directory, or `docker load -i` the
   verified image tar.

The manifest format is `nhe-relay.installer.manifest/v1`; a change to it is a breaking change
for T1.02.

## Signing key: a human gate, not built here

The release signing key is not created by this task. Generating it, holding the private half
and publishing the public half (pinned in T1.02's bundle) is a decision for Cristian and Steel.
Every key in the tests and in the evidence below is generated for that run and thrown away.
A key pair can be made with OpenSSL:

```bash
openssl genpkey -algorithm ed25519 -out release.key.pem
openssl pkey -in release.key.pem -pubout -out release.pub.pem
```

## Tests and planted faults

`test/installer.test.js` (39 tests, run by `node --test`). Each guard below was removed in turn
(tools/guard-mutations.mjs, entries `installer I1` to `I28`) and the named tests went red, then
green again with the guard restored:

| Fault | Red test(s) |
|---|---|
| I1 file hash not compared | one byte changed in a shipped source file; one byte changed in an image tar |
| I2 image tars skipped at verify | one byte changed in an image tar |
| I3 file not in manifest accepted | a file not in the manifest is present |
| I4 missing file accepted | a file the manifest names is missing |
| I5 signature not checked | the signature is corrupted; the manifest is edited to match a tampered file; signed by a key that is not the trusted one |
| I6 missing manifest.sig accepted | manifest.sig missing |
| I7 unsafe manifest path accepted | a manifest path that climbs out of the artefact |
| I8 links followed | a link inside the artefact |
| I9 key_id not checked | a manifest signed by the trusted key whose key_id names another key |
| I10 verify runs with no trusted key | no trusted key: usage error, never a fallback |
| I11 build signs without a key check | no key: refuses and writes nothing |
| I12 build accepts a non-Ed25519 key | a key that is not Ed25519: refuses and writes nothing |
| I13 build accepts a package import | a module that imports a package (would need the network) |
| I14 failed build leaves its output | a failure after the output was created removes it |
| I15 build overwrites an existing output | refuses to overwrite an existing output |
| I16 package.json not shipped | verifies: exit 0, every file listed |
| I17 image tars left out of the build | verifies: exit 0 ...; one byte changed in an image tar |
| I18 manifest not-a-JSON-object guard removed | manifest is not a JSON object (an array) |
| I19 signature-format guard removed | manifest.sig is not a base64 ed25519 signature (plain text) |
| I20 duplicate-path guard removed | a file listed twice in the manifest |
| I21 self-named control file guard removed | manifest names its own control file (manifest.json) |
| I22 Windows reserved names and trailing dots accepted | a manifest path with a Windows reserved name (CON.js); a manifest path with a trailing dot |
| I23 require() not scanned | a module that uses require() for a package: refuses |
| I24 createRequire inline not scanned | a module that uses createRequire() inline for a package: refuses |
| I25 createRequire variable not scanned | a module that assigns createRequire to a variable and calls it for a package: refuses |
| I26 malformed revocation list not refused | a malformed revocation list is refused; an unreadable revocation list (null) is refused |
| I27 revoked key not refused | a bundle signed by a revoked key is refused |
| I28 anti-rollback check removed | a bundle whose version is lower than the installed one is refused |

The junction test found a real gap during the work: on Windows, `lstat` and `readlink` do not
report a directory junction as a link, so the first verifier walked into it. The walk now counts
an entry as a link if the directory entry type, `lstat`, or its real path says so.

The import scan now catches `require()`, `createRequire()` (inline and via a variable), and
same-line imports (after a semicolon), not just line-start `import`/`export`. Each form has its
own refusal test. Windows reserved names (CON, PRN, AUX, NUL, COM1-9, LPT1-9, any case, with or
without extension) and trailing dots are now refused in manifest paths, because Windows strips
trailing dots and maps reserved names to devices.

The last test starts `node host/server.js` from a verified artefact in a temporary directory
outside the repository and reads `GET /health` on the configured port.

## Evidence: a built artefact (2026-12-07)

Built from commit `342290f` with an ephemeral key (private half deleted after the build):
`docs/evidence/t1.00a-manifest.json` (56 files), `docs/evidence/t1.00a-manifest.sig`, and the
public half `docs/evidence/t1.00a-ephemeral.pub.pem`. No image tar in this build: the lane's user
cannot reach the Docker daemon (`permission denied ... npipe:////./pipe/docker_engine`), so the
image path is covered by the tests with a stand-in tar, not by a real `docker save`.

```
$ node tools/build-installer.mjs --key <work>/ephemeral.key.pem --out <work>/nhe-relay-0.1.0
BUILT nhe-relay 0.1.0 at <work>/nhe-relay-0.1.0: 56 files, signed by key 45ceff25cf7793bb4c2efad63ce53884f614d6813765629f2d0b2a293a252f40
$ node tools/verify-installer.mjs <work>/nhe-relay-0.1.0 --pubkey <work>/ephemeral.pub.pem
OK nhe-relay 0.1.0: 56 files verified, signature by key 45ceff25cf7793bb4c2efad63ce53884f614d6813765629f2d0b2a293a252f40
$ # a copy with one byte appended to src/relay.js, host/extra.txt added, src/safety.js removed
$ node tools/verify-installer.mjs <work>/tampered --pubkey <work>/ephemeral.pub.pem
REFUSED host/extra.txt: not in manifest
REFUSED src/relay.js: size 15501 differs from manifest 15500
REFUSED src/safety.js: named in manifest but missing
(exit 1)
$ node tools/verify-installer.mjs <work>/nhe-relay-0.1.0
usage: node tools/verify-installer.mjs <artefact-dir> --pubkey <public-key.pem>
(exit 2)
$ # node host/server.js from the verified artefact, NHE_RELAY_PORT=18787, RELAY_ENABLED=no
{"svc":"nhe-relay","evt":"server_start","host":"127.0.0.1","port":18787}
GET /health 200 {"ok":true,"service":"nhe-relay","version":"0.1.0","enabled":false,"config":"ok"}
```

## How to re-check

```bash
node --test test/installer.test.js        # 39 pass
node tools/guard-mutations.mjs            # every mutant killed, installer I1-I28 included
git worktree add ../relay-342290f 342290f # then build there with your own throwaway key:
node tools/build-installer.mjs --key <your.key.pem> --out <dir>
node tools/verify-installer.mjs <dir> --pubkey <your.pub.pem>
# every path, bytes and sha256 in <dir>/manifest.json equals docs/evidence/t1.00a-manifest.json
# (only key_id differs); the committed signature verifies over the committed manifest:
node -e "const c=require('crypto'),f=require('fs');console.log(c.verify(null,f.readFileSync('docs/evidence/t1.00a-manifest.json'),c.createPublicKey(f.readFileSync('docs/evidence/t1.00a-ephemeral.pub.pem')),Buffer.from(f.readFileSync('docs/evidence/t1.00a-manifest.sig','utf8').trim(),'base64')))"
```

## Limits (stated, not hidden)

- The target host needs Node 20 or later. The artefact does not carry a Node runtime; a
  consumer that cannot assume Node ships an image tar (`--image-tar`) and loads that instead.
- The `Dockerfile` is shipped for reference; building it needs the `node:24-alpine` base image,
  which an offline host only has if the consumer provides it.
- No release key exists yet (human gate above).
- The real clean-host, networking-off bring-up is T1.00b, not this task.

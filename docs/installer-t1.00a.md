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
`NHE_RELAY_PORT`, `RELAY_HMAC_KEY` and `RELAY_ENABLED` set. What the build enforces, exactly:
a text scan of every module `host/server.js` reaches refuses an import or require of anything
but a relative path or a `node:` builtin (static, same-line and dynamic `import`, `require()`,
`module.require()`, `createRequire()` inline or via a variable); a load whose specifier is not
one string literal (`import(x)`, `require(n)`, `rq(n)`); and a loader the scan cannot follow (a
comment between `import`/`require` and its argument, `require` or `createRequire` assigned,
passed, returned, destructured or read as a property). The scan is not a JavaScript parser and
not a sandbox: a loader built at run time (`eval`, `new Function`, a computed name such as
`globalThis["req" + "uire"]`) is not detected. It guards the repository's own reviewed source
against an accidental dependency; it does not prove that arbitrary code fetches nothing.

## Build

```bash
node tools/build-installer.mjs --key <ed25519-private.pem> --source-commit <40-hex commit> [--out <dir>] [--image-tar <file>]...
```

Default output: `dist/nhe-relay-<version>/` (ignored by git). Fail closed:

- no `--key`, or a key that is not Ed25519: exit non-zero, nothing written;
- no `--source-commit`, or one that is not a 40-character lowercase hex commit id: exit 1,
  nothing written. The build never reads git: the commit is an input (for example
  `--source-commit $(git rev-parse HEAD)`), stamped into `manifest.json` as `source_commit`,
  so the build and its tests behave the same in a tree with no `.git`;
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
                        --revoked-keys <file> --version-floor <ver>
```

Exit 0: every check holds. Exit 1: refused, one `REFUSED <path>: <reason>` line per problem.
Exit 2: usage (no directory, no trusted key, a key that is not Ed25519, `--revoked-keys` /
`--version-floor` given with no value, `--pubkey` / `--revoked-keys` / `--version-floor` given
more than once (a later value never overrides an earlier one), an unknown flag, or one of the
removed `--insecure-skip-*` flags).

**Decided by Cristian 2026-12-16: "Security checks are mandatory and fail closed; no opt-out
flags (Cristian 2026-12-16, '2 go')."** Cristian confirmed on 2026-12-16 ~21:45 PT ("go") that
this ruling is his; that confirmation answers the DESIGN-CHOICE raised on PR #18 (security
review 72c958bb2784). This supersedes the 2026-12-10 ruling "On by default
(Recommended)", which allowed a logged opt-out, and the 2026-12-09 coordinator rule before it
(optional inputs). Key revocation and anti-rollback ALWAYS run, and nothing turns them off: no
flag, no environment variable (the verifier reads none), no library option.

- A missing, unreadable or malformed revocation list, or a missing or malformed version floor,
  is a refusal (exit 1), never a pass.
- The former opt-out flags `--insecure-skip-revocation` and `--insecure-skip-rollback` are
  removed. Given, either is a usage refusal (exit 2) naming the flag
  (`usage: <flag> was removed: key revocation and anti-rollback are mandatory and cannot be
  turned off`), even together with a valid list and floor; never ignored. Any other unknown
  flag is a usage refusal too.
- In the library (`verifyInstaller`), `revocationList` and `versionFloor` are required and are
  the only options (`OPTIONS`). Any other option, including the former `skipRevocation` /
  `skipRollback` with any value, is refused as `(options): unknown option <name>; ...`, and
  options that are not an object as `(options): options is not an object`. The result no longer
  has a `skipped` list: nothing is ever skipped.

`--version-floor <ver>`: anti-rollback. The lowest version this host accepts: the version
recorded as installed, or, on a first install, the floor the consumer pins in its bundle. A
bundle whose version is lower is refused as `manifest.json: version <v> is lower than the floor
<floor>`. The value must be dot-separated digits (`0.1.0`); anything else (`abc`, `1..2`,
`0.1.x`) is refused as `(version floor): version floor is not a valid version string`, never
read as 0. A signed manifest whose own version is not a version is refused too.

`--revoked-keys <file>`: key revocation. The file is a list of 64-char lowercase hex key ids,
one per line, `#` for comments; an empty file (or one with only comments) is a list that
revokes nothing. A bundle signed by a key whose id is listed is refused. A file that cannot be
read (missing, a directory, no permission) is refused as
`(revocation list): revoked-keys list cannot be read: <file> (<code>)`, and a file with a
malformed line as `(revocation list): revocation list is malformed or unreadable` (cannot tell
is never a pass).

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
| no revoked-keys list | `(revocation list): no revocation list given; revocation is mandatory` |
| no version floor | `(version floor): no version floor given; anti-rollback is mandatory` |
| a bundle whose version is lower than the floor | `manifest.json: version ... is lower than the floor ...` |
| a bundle signed by a key listed in the revoked-keys file | `manifest.json: key is revoked` |
| a revoked-keys file that cannot be read (missing, a directory) | `(revocation list): revoked-keys list cannot be read: <file> (<code>)` |
| a revoked-keys file with a malformed line | `(revocation list): revocation list is malformed or unreadable` |
| a version floor that is not dot-separated digits | `(version floor): version floor is not a valid version string` |
| a signed manifest whose version is not dot-separated digits | `manifest.json: manifest version is not a valid version string` |
| `--version-floor` or `--revoked-keys` with no value, an empty value, or a flag as value | `usage: <flag> needs a value ...` (exit 2) |
| a removed `--insecure-skip-revocation` or `--insecure-skip-rollback` flag, with or without the inputs | `usage: <flag> was removed: key revocation and anti-rollback are mandatory and cannot be turned off` (exit 2) |
| a library option other than `revocationList` / `versionFloor` (`skipRevocation`, `skipRollback`, any other) | `(options): unknown option <name>; key revocation and anti-rollback are mandatory and cannot be turned off` |
| library options that are not an object (`null`, a string) | `(options): options is not an object` |
| a signed manifest whose `schema` is not `nhe-relay.installer.manifest/v1` (other, absent) | `manifest.json: schema is not nhe-relay.installer.manifest/v1` |
| a signed manifest entry whose `sha256` is not 64 lowercase hex | `<path>: sha256 is not 64 lowercase hex` |
| a signed manifest entry whose `bytes` is not a non-negative integer | `<path>: bytes is not a non-negative integer` |
| a manifest that is not valid JSON, even when signed | `manifest.json: not valid JSON` |
| an entry that is not a regular file (a FIFO, socket or device), even when the manifest names it | `<path>: is not a regular file` (never opened) |
| a version below the floor by a segment above 2^53 (`1.9007199254740992` under `1.9007199254740993`) | `manifest.json: version ... is lower than the floor ...` (segments compare as BigInt) |
| a `--pubkey` that is not Ed25519 (RSA, etc.) | `usage: cannot load trusted key <file>: trusted key is rsa, not ed25519` (exit 2) |
| `--pubkey`, `--revoked-keys` or `--version-floor` given twice | `usage: <flag> given more than once; each flag is taken once and a later value never overrides an earlier one` (exit 2) |

## How T1.02 consumes it

1. Copy the artefact directory into the install bundle as is (for example under `relay/`).
   Optionally build with `--image-tar` so a `docker save` image of the relay ships inside the
   same signed manifest.
2. At install time, before anything starts, T1.02 runs `tools/verify-installer.mjs` from this
   repository (deliberately not shipped inside the artefact: a verifier carried by the thing it
   checks proves nothing), or an equivalent check of the same manifest format, with the release
   public key pinned in the bundle's own trust anchor, the bundle's revoked-keys list
   (`--revoked-keys`), and the version floor (`--version-floor`: the installed version, or the
   floor pinned in the bundle on a first install). Both are mandatory: there is no opt-out
   (Cristian 2026-12-16). Exit non-zero: stop, start nothing.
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

`test/installer.test.js` (76 tests; the real-FIFO test runs on POSIX hosts only, the same guard
is tested on every host through `entryKind` and `diskProblems`) and `test/guard-mutations.test.js`
(12 tests), both run by `node --test`. Each guard below was removed in turn
(tools/guard-mutations.mjs, entries `installer I1` to `I63`; I41, I42 and I45 retired with the
opt-out on 2026-12-16) and the named tests went red, then green again with the guard restored:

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
| I26 malformed revocation list not refused | `--revoked-keys` malformed; a malformed revocation list (library) |
| I27 revoked key not refused | no flags + a revoked key (CLI and library) |
| I28 anti-rollback check removed | no flags + a downgrade below the floor (CLI and library) |
| I29 a value-less `--version-floor` or `--revoked-keys` is skipped | the no-value / flag-as-value / empty-value CLI tests for both flags |
| I30 an empty or flag-like value is taken as the value | the same tests, and a blank `--version-floor` |
| I31 an unreadable revoked-keys list is skipped | `--revoked-keys` unreadable (no such file, or a directory) |
| I32 a non-numeric version segment is read as 0 (`isVersion` always true) | `--version-floor` not a version; a version floor that is not a version; compareVersions and isVersion |
| I33 the source_commit check removed (missing, null or malformed accepted) | build refuses with no source_commit, a null one, or one that is not a 40-hex commit id |
| I37 a missing revocation list skips revocation | no revocation list (CLI); no options at all; a revocation list that is not a string; no environment variable turns a check off |
| I38 a missing version floor skips anti-rollback | no version floor (CLI); a list but no version floor |
| I39 a malformed version floor accepted | `--version-floor` not a version; a version floor that is not a version |
| I40 a manifest version that is not a version accepted | a signed manifest whose own version is not a version |
| I43 a non-literal `import()` or `require()` accepted by the build (the fix reverted) | a load whose specifier is not a string literal |
| I44 a non-literal call of a createRequire variable accepted | the same test; nonLiteralLoad names the call |
| I46 the removed `skipRevocation` option accepted again | removed opt-outs skipRevocation / skipRollback (any value): refused |
| I47 the removed `skipRollback` option accepted again | the same test |
| I48 the removed `--insecure-skip-*` flags silently ignored | removed flags: usage refusal naming the flag; both removed flags together; in process: a removed flag returns exactly 2 |
| I49 `--insecure-skip-rollback` no longer named as removed | the same three tests |
| I50 options that are not an object accepted | any unknown option, or options that are not an object, is refused |
| I51 source_commit given to the build not recorded | manifest source_commit is exactly the commit given to the build |
| I34 build CLI misreads `--key` | build CLI with --key and --out: exit 0; unknown argument: exit 2; a failing build exits 1 |
| I35 build CLI success not exit 0 | build CLI with --key and --out: exit 0, BUILT line, the artefact verifies |
| I36 verify CLI unknown argument not exit 2 | verify CLI: an unknown flag or a second directory is a usage refusal, exit 2 |
| I52 manifest schema not checked | a signed manifest whose schema is not the v1 schema |
| I53 sha256 format not checked | a signed manifest entry whose sha256 is not 64 lowercase hex |
| I54 bytes format not checked | a signed manifest entry whose bytes is not a non-negative integer |
| I55 signed invalid JSON not refused (the parse throws instead) | a manifest that is not valid JSON, signed by the trusted key |
| I56 a named non-regular file accepted (`e.kind === "link"` only) | an entry that is not a regular file is refused even when the manifest names it |
| I57 a non-regular entry read as a file (`entryKind`) | the same test |
| I58 a non-Ed25519 trusted key loaded (`loadPublicKey`) | CLI: a --pubkey that is not Ed25519 (RSA) is a usage refusal, exit 2 |
| I59 a repeated value flag accepted, later value wins | CLI: --pubkey, --revoked-keys or --version-floor given twice |
| I60 version segments compared as Number | versions compare exactly: a segment above 2^53 is not rounded |
| I61 a comment between a load keyword and its argument accepted | refuses require taken as a value, module.require, a comment before the argument ...; hiddenLoad: null for direct literal calls ... |
| I62 require or createRequire taken as a value accepted | the same two tests |
| I63 the hidden-loader check not applied by the build | refuses require taken as a value, module.require, a comment before the argument, and createRequire passed on |

The runner itself (`tools/guard-mutations.mjs`) is now a set of exported functions with its file
and process access passed in, tested by `test/guard-mutations.test.js` with fakes (no nested test
run). Faults planted in it, each red then green: G1 a run that exits 0 counted as killed; G2
`n >= 0` counted as killed; G3 a survivor not counted; G4 the file not restored; G5 a missing
guard not detected; G6 `main` exits 0 with survivors; G7 the recursion guard removed; G8 the
script check negated (runs on import); G9 the survivor tail off by one; G10 a cannot-tell not
counted; G11 `$` patterns in the replacement honoured. 11 of 11 red. The test that every real
entry's guard text is present is skipped only inside a guard-mutations run (where a guard is
removed on purpose; the runner reports a missing guard itself as CANNOT TELL).

The junction test found a real gap during the work: on Windows, `lstat` and `readlink` do not
report a directory junction as a link, so the first verifier walked into it. The walk now counts
an entry as a link if the directory entry type, `lstat`, or its real path says so.

The import scan now catches `require()`, `createRequire()` (inline and via a variable), and
same-line imports (after a semicolon), not just line-start `import`/`export`. Each form has its
own refusal test. Since 2026-12-10 it also refuses any load whose specifier is not one string
literal (`import(x)`, a template literal, `require(n)`, `createRequire(...)(n)`, `rq(n)` for a
createRequire variable): the build cannot tell what such a call loads. A JSDoc
`import("./x.js")` type and literal loads still pass. Windows reserved names (CON, PRN, AUX, NUL, COM1-9, LPT1-9, any case, with or
without extension) and trailing dots are now refused in manifest paths, because Windows strips
trailing dots and maps reserved names to devices.

The last test starts `node host/server.js` from a verified artefact in a temporary directory
outside the repository and reads `GET /health` on the configured port.

## Evidence: a built artefact (2026-12-07)

Built from commit `342290f` with an ephemeral key (private half deleted after the build). The
committed evidence files were replaced on 2026-12-10 by a rebuild (see the last evidence section
below); the 56 shipped files and their hashes are unchanged, only `source_commit` and `key_id`
differ. The verify commands below use the CLI of that date. No image tar in this build: the lane's user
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

## Evidence: the optional checks fail closed (2026-12-09, superseded)

Superseded on 2026-12-10 by Cristian's ruling (the checks are no longer optional and
`--installed-version` is now `--version-floor`); kept as the record of that run. A fresh artefact built from this branch with a throwaway key (private half deleted after the
build; key id `4579d019...1361`), then every value form of the two optional flags:

```
$ node tools/verify-installer.mjs <work>/nhe-relay-0.1.0 --pubkey <work>/p.pem
OK nhe-relay 0.1.0: 56 files verified, signature by key 4579d0192178380b97c997e3048af138f217503fbae208f5fcbc6954a8921361
(exit 0)
$ ... --installed-version 0.1.0
OK nhe-relay 0.1.0: 56 files verified, ...                                 (exit 0)
$ ... --installed-version 0.2.0
REFUSED manifest.json: version 0.1.0 is lower than installed 0.2.0         (exit 1)
$ ... --installed-version
usage: --installed-version needs a value; the check is enforced whenever the flag is given, never skipped   (exit 2)
$ ... --installed-version ""
usage: --installed-version needs a value; ...                              (exit 2)
$ ... --installed-version 1..2
REFUSED manifest.json: installed version is not a valid version string     (exit 1)
$ ... --revoked-keys <work>/other.txt        # lists another key id
OK nhe-relay 0.1.0: 56 files verified, ...                                 (exit 0)
$ ... --revoked-keys <work>/revoked.txt      # lists this key id
REFUSED manifest.json: key is revoked                                      (exit 1)
$ ... --revoked-keys
usage: --revoked-keys needs a value; ...                                   (exit 2)
$ ... --revoked-keys ""
usage: --revoked-keys needs a value; ...                                   (exit 2)
$ ... --revoked-keys <work>/missing.txt
REFUSED (revocation list): revoked-keys list cannot be read: <work>/missing.txt (ENOENT)   (exit 1)
```

Before the fix, the new CLI tests were run against the old verifier: 8 of 49 failed (the
value-less, empty, flag-as-value, unreadable-list and non-numeric-version cases, and
compareVersions on `""` and `1..2`), because the old CLI skipped the check and exited 0. With
the fix: 49 of 49 pass, the full `node --test` 562 of 562, and installer mutants I1-I32 are all
killed (I29: 5 tests red, I30: 4, I31: 1, I32: 2).

## Evidence: mutation gate survivors closed (2026-12-10)

The runner's mutation gate (C5) on 76e134e left survivors: build-installer.mjs `sourceCommit`
return (negated), the `--key` comparison, and the CLI success `return 0` (negated);
verify-installer.mjs the unknown-argument `return 2` (off by one); and every site in the name
filter added to tools/guard-mutations.mjs, which no test exercised. The filter is removed again
(as in T3.05), so that file now differs from main only by the installer mutant entries. Five new
tests close the rest; each was shown red with the fault planted, then green with it reverted:

```
build-installer.mjs:98  return !execFileSync(...)   -> red: manifest source_commit is the repository HEAD
build-installer.mjs:172 a !== "--key"               -> red: the three build CLI tests
build-installer.mjs:189 return !0                   -> red: build CLI with --key and --out: exit 0
verify-installer.mjs:296 return 3 (and return 1)    -> red: verify CLI: an unknown flag or a second directory, exit 2
```

With the faults reverted: `node --test test/installer.test.js` 54 of 54, the full `node --test`
567 of 567, and the guard runner on I33-I36 against the full suite: all four killed.

## Evidence: on by default, non-literal loads refused, runner tested (2026-12-10, opt-out superseded)

Superseded in part on 2026-12-16: the `--insecure-skip-*` opt-out shown below was removed by
Cristian's decision (see the next section); kept as the record of that run.

The gate run on a55821b still failed C5: every mutant it tried in `tools/guard-mutations.mjs`
survived, because no test ran the runner's loop (the file is in the change, so its loop is
mutated too). The runner is now tested (above, G1-G11). The security review's design choice was
ruled by Cristian ("On by default (Recommended)") and the import(x) finding is fixed (I37-I45).
Planted-fault runs: I1-I45 against `test/installer.test.js` + `test/guard-mutations.test.js`,
45 of 45 red; G1-G11 against `test/guard-mutations.test.js`, 11 of 11 red. The new tests were
also red against the reverted behaviour itself: I37/I38 restore the old "missing input skips
the check" rule and I43 the old literal-only scan.

Rebuilt with a new throwaway key (private half deleted right after the build) from `23c9e01`
(main merged; the shipped files are identical to the 2026-12-07 build). The committed
`docs/evidence/t1.00a-manifest.json`, `.sig` and `-ephemeral.pub.pem` are this build:

```
$ node tools/build-installer.mjs --key <work>/ephemeral.key.pem --out <work>/nhe-relay-0.1.0
BUILT nhe-relay 0.1.0 at <work>\nhe-relay-0.1.0: 56 files, signed by key d02974ee5b565c0a49dd3fdc9d834e6437d2ce6628e28196f310201af0805df3
$ node tools/verify-installer.mjs <work>/nhe-relay-0.1.0 --pubkey <work>/ephemeral.pub.pem --revoked-keys <work>/none.txt --version-floor 0.1.0
OK nhe-relay 0.1.0: 56 files verified, signature by key d02974ee5b565c0a49dd3fdc9d834e6437d2ce6628e28196f310201af0805df3   (exit 0)
$ ... (no --revoked-keys, no --version-floor, no opt-out)
REFUSED (revocation list): no revocation list given; revocation is checked by default   (exit 1)
$ ... --revoked-keys <work>/none.txt   (no --version-floor)
REFUSED (version floor): no version floor given; anti-rollback is checked by default    (exit 1)
$ ... --revoked-keys <work>/revoked.txt --version-floor 0.1.0   # lists this key id
REFUSED manifest.json: key is revoked                                                    (exit 1)
$ ... --revoked-keys <work>/none.txt --version-floor 0.2.0      # a downgrade
REFUSED manifest.json: version 0.1.0 is lower than the floor 0.2.0                       (exit 1)
$ ... --revoked-keys <work>/missing.txt --version-floor 0.1.0
REFUSED (revocation list): revoked-keys list cannot be read: <work>\missing.txt (ENOENT) (exit 1)
$ ... --revoked-keys <work>/bad.txt --version-floor 0.1.0
REFUSED (revocation list): revocation list is malformed or unreadable                   (exit 1)
$ ... --revoked-keys <work>/none.txt --version-floor 1..2
REFUSED (version floor): version floor is not a valid version string                    (exit 1)
$ ... --insecure-skip-revocation --version-floor 0.1.0
WARNING: INSECURE: --insecure-skip-revocation given: the revocation check is NOT run on this artefact
OK nhe-relay 0.1.0: 56 files verified, signature by key d029...5df3 [INSECURE: skipped by explicit opt-out: revocation]   (exit 0)
$ ... --insecure-skip-revocation --insecure-skip-rollback
WARNING: INSECURE: --insecure-skip-revocation given: the revocation check is NOT run on this artefact
WARNING: INSECURE: --insecure-skip-rollback given: the rollback check is NOT run on this artefact
OK nhe-relay 0.1.0: 56 files verified, signature by key d029...5df3 [INSECURE: skipped by explicit opt-out: revocation, rollback]   (exit 0)
$ ... --insecure-skip-revocation --revoked-keys <work>/revoked.txt --version-floor 0.1.0
usage: an --insecure-skip-* flag was given together with the input of the check it skips; give one or the other   (exit 2)
```

Full `node --test` (the task's test command) with the fixes: 616 tests, 616 pass, 0 fail, exit 0. `node --test test/installer.test.js`: 65 of 65; `node --test test/guard-mutations.test.js`: 12 of 12.

## Evidence: revocation and anti-rollback mandatory, no opt-out (2026-12-16)

Decided by Cristian 2026-12-16: "Security checks are mandatory and fail closed; no opt-out flags
(Cristian 2026-12-16, '2 go')." The security review of PR #18 at 813e3f4 raised the opt-out as a
DESIGN-CHOICE; this is the decision on it. Changes: `INSECURE_FLAGS`, `skipRevocation`,
`skipRollback`, the stderr warning and the `skipped` list are removed from
`tools/verify-installer.mjs`; the old flags are a usage refusal; the library refuses any option
but `revocationList` and `versionFloor`; the `source_commit` test fails on a missing or null
value.

Planted faults, each run against `test/installer.test.js` and shown red, then green with the
fault reverted (the opt-out re-added is the fault):

```
I37 a missing list skips revocation              red: 4 tests
I38 a missing floor skips anti-rollback          red: 2 tests
I46 skipRevocation option accepted again         red: removed opt-outs skipRevocation / skipRollback
I47 skipRollback option accepted again           red: the same test
I48 --insecure-skip-* silently ignored           red: 3 CLI tests
I49 --insecure-skip-rollback not named removed   red: 3 CLI tests
I50 options not an object accepted               red: any unknown option ... is refused
R1  skipRevocation: true re-added as a real skip red: removed opt-outs ... (library)
R2  skipRollback: true re-added as a real skip   red: the same test
C1  --insecure-skip-revocation re-added (empty list) red: 2 CLI tests
C2  --insecure-skip-rollback re-added (floor 0)  red: 3 CLI tests
S1  build records source_commit null             red: manifest source_commit is the repository HEAD; sourceCommit
I27, I33 (guard text updated)                    red: 2 tests each
```

A fresh build with a new throwaway key (private half deleted right after the build) from
813e3f4 plus this change; its 56 file entries (path, bytes, sha256) equal the committed
`docs/evidence/t1.00a-manifest.json` (`tools/` is not shipped, so the change does not alter the
artefact):

```
$ node tools/build-installer.mjs --key <work>/e.key.pem --out <work>/nhe-relay-0.1.0
BUILT nhe-relay 0.1.0 at <work>\nhe-relay-0.1.0: 56 files, signed by key 1ec7015ce29b54224739ccf3f321a4f96ba61b699647c47d5650e6fb07bffef4
$ node tools/verify-installer.mjs <work>/nhe-relay-0.1.0 --pubkey <work>/e.pub.pem --revoked-keys <work>/none.txt --version-floor 0.1.0
OK nhe-relay 0.1.0: 56 files verified, signature by key 1ec7015ce29b54224739ccf3f321a4f96ba61b699647c47d5650e6fb07bffef4   (exit 0)
$ ... (no --revoked-keys, no --version-floor)
REFUSED (revocation list): no revocation list given; revocation is mandatory   (exit 1)
$ ... --revoked-keys <work>/none.txt   (no --version-floor)
REFUSED (version floor): no version floor given; anti-rollback is mandatory    (exit 1)
$ ... --revoked-keys <work>/revoked.txt --version-floor 0.1.0   # lists this key id
REFUSED manifest.json: key is revoked                                          (exit 1)
$ ... --revoked-keys <work>/none.txt --version-floor 0.2.0      # a downgrade
REFUSED manifest.json: version 0.1.0 is lower than the floor 0.2.0             (exit 1)
$ ... --insecure-skip-revocation --version-floor 0.1.0
usage: --insecure-skip-revocation was removed: key revocation and anti-rollback are mandatory and cannot be turned off   (exit 2)
$ ... --insecure-skip-rollback --revoked-keys <work>/none.txt
usage: --insecure-skip-rollback was removed: key revocation and anti-rollback are mandatory and cannot be turned off     (exit 2)
$ ... --revoked-keys <work>/none.txt --version-floor 0.1.0 --insecure-skip-rollback
usage: --insecure-skip-rollback was removed: key revocation and anti-rollback are mandatory and cannot be turned off     (exit 2)
```

## Evidence: source_commit is a build input, not read from git (2026-12-16, later round)

Corrects the `source_commit` part of the section above (the S1 fault and its test): that test
read `git rev-parse HEAD` at test time, so in the runner's test copy, which has no `.git`, it
failed on unchanged code. Now the build takes the commit as an explicit input
(`--source-commit`, or `sourceCommit` in `buildInstaller`), stamps it into the manifest, and
refuses when it is missing, null or not a 40-character lowercase hex commit id. The git helper
`sourceCommit` is removed; nothing in the build or its tests runs git.

Tests (fixture value `0123456789abcdef0123456789abcdef01234567`), each red on a planted fault
against `test/installer.test.js`, then green with it reverted:

```
I33 the source_commit check removed (if (false))   red: build refuses with no source_commit, a null one, or one that is not a 40-hex commit id
I51 source_commit: null written instead of input   red: manifest source_commit is exactly the commit given to the build (no git read)
```

Full `node --test`: 616 of 616 in the worktree, and 616 of 616 in a copy of the tree with no
`.git` (where `git rev-parse HEAD` exits 128). A build with a throwaway key (private half deleted
right after; its 56 file entries equal the committed `docs/evidence/t1.00a-manifest.json`):

```
$ node tools/build-installer.mjs --key <work>/e.key.pem --out <work>/nosc
FAILED: no valid source commit (null): give --source-commit <40-hex commit id>; refusing to build an artefact without provenance (nothing written)   (exit 1)
$ node tools/build-installer.mjs --key <work>/e.key.pem --source-commit abc1234 --out <work>/short
FAILED: no valid source commit ("abc1234"): give --source-commit <40-hex commit id>; refusing to build an artefact without provenance (nothing written)   (exit 1)
$ node tools/build-installer.mjs --key <work>/e.key.pem --source-commit 28c6578a5c0a688b6bd3ee20577ec2f548c25e89 --out <work>/nhe-relay-0.1.0
BUILT nhe-relay 0.1.0 at <work>\nhe-relay-0.1.0: 56 files, signed by key 1521deb31fb43a7b064b0cb2ce0ce9ee94b1135d19e37adcb30e8eb260e8266a   (exit 0)
$ # manifest.json: "source_commit": "28c6578a5c0a688b6bd3ee20577ec2f548c25e89"
$ node tools/verify-installer.mjs <work>/nhe-relay-0.1.0 --pubkey <work>/e.pub.pem --revoked-keys <work>/none.txt --version-floor 0.1.0
OK nhe-relay 0.1.0: 56 files verified, signature by key 1521deb31fb43a7b064b0cb2ce0ce9ee94b1135d19e37adcb30e8eb260e8266a   (exit 0)
```
## Evidence: review 72c958bb2784 findings closed (2026-12-17)

Cristian confirmed on 2026-12-16 ~21:45 PT ("go") that the "2 go" ruling (security checks
mandatory and fail closed, no opt-out) is his; that answers the DESIGN-CHOICE on PR #18, and it
is cited in `tools/verify-installer.mjs` and above. The findings of review 72c958bb2784, each
closed:

1. A test for every guard that had none: the `schema` check, the `sha256` and `bytes` format
   checks, the signed-but-invalid-JSON refusal, the non-regular-file refusal, and the CLI
   refusal of a non-Ed25519 `--pubkey`. To test the non-regular-file refusal on a host that
   cannot make a FIFO (Windows), the walk's classification (`entryKind`) and the disk-versus-
   manifest step (`diskProblems`) are exported and tested directly; a real FIFO test also runs
   on POSIX hosts. Refactoring the walk moved the guard text of I2 and I8, so both entries
   follow the new text (both still red, below).
2. A repeated `--pubkey`, `--revoked-keys` or `--version-floor` is a usage refusal (exit 2)
   naming the flag; a later value never overrides an earlier one.
3. Version segments compare as BigInt, so a segment above 2^53 is not rounded.
4. The import scan is still a text scan, not a parser (the relay has no dependencies, so there
   is no parser to use offline). It now also refuses the forms the review named
   (`const r = require; r(x)`, `module.require(x)`, `import /*c*/ (x)`) and related ones
   (`require /*c*/ (x)`, `f(createRequire)`, `const { require: r } = module`); and the docs
   claim "Nothing is fetched" is narrowed to exactly what the build enforces (What it is,
   above), with the run-time loaders it does not detect named.
5. Runs, below.

Planted faults, run with `tools/guard-mutations.mjs`'s own `runMutants` (each mutant applied,
the tests run, the file restored), with the test selection limited to `test/installer.test.js`
and `test/guard-mutations.test.js`: a full `node --test` takes about 94 s here, so all 139
mutants against the full suite (about 3.5 hours) does not fit this run's time limit. Every one
of the 63 installer mutants was run; the other 76 guard code this change does not touch.
`node --test` checks that every one of the 139 entries still names guard text present in its
file (and that each mutation changes the file).

```
killed       installer I52: manifest schema not checked: 1 test(s) failed
killed       installer I53: sha256 format not checked: 1 test(s) failed
killed       installer I54: bytes format not checked: 1 test(s) failed
killed       installer I55: signed invalid JSON not refused (throws instead): 1 test(s) failed
killed       installer I56: a named non-regular file accepted: 1 test(s) failed
killed       installer I57: a non-regular entry read as a file: 1 test(s) failed
killed       installer I58: a non-Ed25519 trusted key loaded: 1 test(s) failed
killed       installer I59: a repeated value flag accepted (later value wins): 1 test(s) failed
killed       installer I60: version segments compared as Number: 1 test(s) failed
killed       installer I61: a comment between a load keyword and its argument accepted: 2 test(s) failed
killed       installer I62: require or createRequire taken as a value accepted: 2 test(s) failed
killed       installer I63: the hidden-loader check not applied by the build: 1 test(s) failed
all 12 mutants killed

killed       installer I1: file hash not compared: 3 test(s) failed
killed       installer I2: image tars skipped at verify: 1 test(s) failed
killed       installer I3: file not in manifest accepted: 1 test(s) failed
killed       installer I4: missing file accepted: 2 test(s) failed
killed       installer I5: signature not checked: 3 test(s) failed
killed       installer I6: missing manifest.sig accepted: 2 test(s) failed
killed       installer I7: unsafe manifest path accepted: 3 test(s) failed
killed       installer I8: links followed: 1 test(s) failed
killed       installer I9: key_id not checked: 1 test(s) failed
killed       installer I10: verify runs with no trusted key: 1 test(s) failed
killed       installer I11: build signs without a key check: 1 test(s) failed
killed       installer I12: build accepts a non-Ed25519 key: 1 test(s) failed
killed       installer I13: build accepts a package import: 1 test(s) failed
killed       installer I14: failed build leaves its output: 1 test(s) failed
all 14 mutants killed

killed       installer I15: build overwrites an existing output: 2 test(s) failed
killed       installer I16: package.json not shipped: 1 test(s) failed
killed       installer I17: image tars left out of the build: 2 test(s) failed
killed       installer I18: manifest not-a-JSON-object guard removed: 1 test(s) failed
killed       installer I19: signature-format guard removed: 1 test(s) failed
killed       installer I20: duplicate-path guard removed: 1 test(s) failed
killed       installer I21: self-named control file guard removed: 1 test(s) failed
killed       installer I22: Windows reserved names and trailing dots accepted: 2 test(s) failed
killed       installer I23: require() not scanned: 1 test(s) failed
killed       installer I24: createRequire inline not scanned: 1 test(s) failed
killed       installer I25: createRequire variable not scanned: 1 test(s) failed
killed       installer I26: malformed revocation list not refused: 2 test(s) failed
killed       installer I27: revoked key not refused: 2 test(s) failed
killed       installer I28: anti-rollback check removed: 3 test(s) failed
killed       installer I29: a value-less --version-floor or --revoked-keys is skipped: 2 test(s) failed
killed       installer I30: an empty or flag-like value is taken as the value: 3 test(s) failed
all 16 mutants killed

killed       installer I31: an unreadable revoked-keys list is skipped: 1 test(s) failed
killed       installer I32: a non-numeric version segment is read as 0: 4 test(s) failed
killed       installer I33: source_commit not checked before the build: 1 test(s) failed
killed       installer I51: source_commit given to the build not recorded: 1 test(s) failed
killed       installer I34: build CLI misreads --key: 5 test(s) failed
killed       installer I35: build CLI success not exit 0: 2 test(s) failed
killed       installer I36: verify CLI unknown argument not exit 2: 3 test(s) failed
killed       installer I37: no revocation list skips revocation (mandatory, Cristian 2026-12-16): 4 test(s) failed
killed       installer I38: no version floor skips anti-rollback (mandatory, Cristian 2026-12-16): 2 test(s) failed
killed       installer I39: a malformed version floor accepted: 2 test(s) failed
killed       installer I40: a manifest version that is not a version accepted: 1 test(s) failed
killed       installer I43: a non-literal import() or require() accepted by the build: 2 test(s) failed
killed       installer I44: a non-literal call of a createRequire variable accepted: 2 test(s) failed
killed       installer I46: the removed skipRevocation option accepted again: 1 test(s) failed
killed       installer I47: the removed skipRollback option accepted again: 1 test(s) failed
killed       installer I48: the removed --insecure-skip-* flags silently ignored: 3 test(s) failed
killed       installer I49: --insecure-skip-rollback no longer named as removed: 3 test(s) failed
killed       installer I50: options that are not an object accepted: 1 test(s) failed
all 18 mutants killed
```

Full `node --test` (the task's test command) at be00ae1: 627 tests, 626 pass, 0 fail, 1 skipped
(the real-FIFO test, POSIX only), exit 0. The same in a copy of the tree with no `.git`
(`git rev-parse HEAD` fails there): 627, 626 pass, 0 fail, 1 skipped, exit 0.

A fresh build with a new throwaway key (private half deleted right after the build) from
be00ae1. The committed `docs/evidence/t1.00a-manifest.json`, `.sig` and `-ephemeral.pub.pem`
are now this build (key ids in the earlier sections name earlier builds); its 56 file entries
(path, bytes, sha256) equal those of the build they replace, because `tools/` is not shipped:

```
$ node tools/build-installer.mjs --key <work>/e.key.pem --source-commit be00ae18b2c4c8ee43edc6704dd80a5faa952f76 --out <work>/nhe-relay-0.1.0
BUILT nhe-relay 0.1.0 at <work>\nhe-relay-0.1.0: 56 files, signed by key 78843fd9fd055394413405df923ac6cfa6e2a8c6b82c4c4a4c83ce0ad0f09881   (exit 0)
$ node tools/verify-installer.mjs <work>/nhe-relay-0.1.0 --pubkey <work>/e.pub.pem --revoked-keys <work>/none.txt --version-floor 0.1.0
OK nhe-relay 0.1.0: 56 files verified, signature by key 78843fd9fd055394413405df923ac6cfa6e2a8c6b82c4c4a4c83ce0ad0f09881   (exit 0)
$ ... --revoked-keys <work>/none.txt --version-floor 9.9.9 --version-floor 0.1.0
usage: --version-floor given more than once; each flag is taken once and a later value never overrides an earlier one   (exit 2)
$ ... --pubkey <work>/e.pub.pem --pubkey <work>/e.pub.pem ...
usage: --pubkey given more than once; each flag is taken once and a later value never overrides an earlier one   (exit 2)
$ ... --revoked-keys <work>/none.txt --revoked-keys <work>/none.txt ...
usage: --revoked-keys given more than once; each flag is taken once and a later value never overrides an earlier one   (exit 2)
$ ... --pubkey <work>/rsa.pub.pem --revoked-keys <work>/none.txt --version-floor 0.1.0
usage: cannot load trusted key <work>/rsa.pub.pem: trusted key is rsa, not ed25519   (exit 2)
$ ... --revoked-keys <work>/none.txt --version-floor 0.9007199254740993
REFUSED manifest.json: version 0.1.0 is lower than the floor 0.9007199254740993   (exit 1)
```

## How to re-check

```bash
node --test test/installer.test.js test/guard-mutations.test.js   # all pass
node --test                                                       # the task's test command
# the same in a copy of the tree without .git: it must also pass
node tools/guard-mutations.mjs            # every mutant killed, installer I1-I63 included
# on this branch, build with your own throwaway key:
node tools/build-installer.mjs --key <your.key.pem> --source-commit $(git rev-parse HEAD) --out <dir>
node tools/verify-installer.mjs <dir> --pubkey <your.pub.pem> --revoked-keys <empty-file> --version-floor 0.1.0
# every path, bytes and sha256 in <dir>/manifest.json equals docs/evidence/t1.00a-manifest.json
# (only key_id and source_commit differ); the committed signature verifies over the committed manifest:
node -e "const c=require('crypto'),f=require('fs');console.log(c.verify(null,f.readFileSync('docs/evidence/t1.00a-manifest.json'),c.createPublicKey(f.readFileSync('docs/evidence/t1.00a-ephemeral.pub.pem')),Buffer.from(f.readFileSync('docs/evidence/t1.00a-manifest.sig','utf8').trim(),'base64')))"
```

## Limits (stated, not hidden)

- The target host needs Node 20 or later. The artefact does not carry a Node runtime; a
  consumer that cannot assume Node ships an image tar (`--image-tar`) and loads that instead.
- The `Dockerfile` is shipped for reference; building it needs the `node:24-alpine` base image,
  which an offline host only has if the consumer provides it.
- No release key exists yet (human gate above).
- The real clean-host, networking-off bring-up is T1.00b, not this task.

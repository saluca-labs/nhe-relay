// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Confirms the tests can fail: removes one guard at a time, runs the tests under `node --test`
// and expects at least one of them to fail. Restores every file afterwards, even on error.
//
// Usage: node tools/guard-mutations.mjs [--from <n> --count <k>]
//   exit 0  every mutant was killed
//   exit 1  a mutant survived, a guard was not found, a run could not start, the tests do not
//           pass before any guard is removed, or the overall time limit was reached
//   exit 2  usage error
//
// Every run is bounded (Worker CI at aee4736f98db waited six hours on one planted fault that
// left a test blocked for ever):
//   - the tests are first run with no guard removed. They must pass, inside the per-mutant
//     limit, or nothing below would mean anything and the step fails;
//   - each mutant has a time limit. At the limit the whole process tree of its test run is
//     killed, the mutant is reported as "killed (timeout)" and the runner moves on: a guard
//     whose removal makes a test hang is a guard the tests notice;
//   - the whole step has a time limit. Reaching it FAILS the step and names the mutant it was
//     on;
//   - cannot tell is never a pass: a test run that could not start is a failure, not a kill.
//
// To stay inside the limit, a mutant's test run stops at the first failing test, and the test
// files that cover the mutated file are run first. Only when those do not fail is the whole
// suite run, so a mutant is reported as survived only after `node --test` as a whole passed.

import { readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MUTANTS = [
  { name: "kill switch removed", file: "src/relay.js", from: 'if (env.RELAY_ENABLED !== "yes") return "kill_switch";', to: "" },
  { name: "receipt check removed", file: "src/relay.js", from: 'if (!valid) return keep("chain_receipt", 400);', to: "" },
  { name: "injection screen removed", file: "src/relay.js", from: 'if (screenInjection(req.player_text) || containsUrl(req.player_text)) return keep("screened");', to: "" },
  { name: "must_not_reveal check removed", file: "src/relay.js", from: 'if (req.scene && reveals(verdict.text, req.scene.must_not_reveal)) return keep("output_reveals");', to: "" },
  { name: "digit-sequence reveal check removed", file: "src/scene.js", from: "if (d.length >= 3 && replyDigits.includes(d)) return true;", to: "" },
  { name: "output check removed", file: "src/relay.js", from: "if (!verdict.ok) return keep(verdict.reason);", to: "" },
  { name: "unknown-field refusal removed", file: "src/relay.js", from: 'for (const k of Object.keys(b)) if (!allowed.has(k)) return { ok: false, status: 400, reason: "unknown_field" };', to: "" },
  { name: "global ceiling ignored", file: "src/limiter-core.js", from: "if (c + w > rules[i].limit)", to: "if (false)" },
  { name: "narrowing allows widening", file: "src/limits.js", from: "v > ceiling", to: "false" },
  { name: "spend reservation skipped", file: "src/providers/run.js", from: "if (!admitted) {", to: "if (false) {" },
  { name: "spend env narrowing allows widening", file: "src/relay.js", from: "if (v <= 0 || v > cfg.spendCeilingMicros) return null;", to: "if (v <= 0) return null;" },
  { name: "policy deny ignored", file: "src/providers/run.js", from: "if (d.allow !== true) {", to: "if (false) {" },
  { name: "TTS ticket check removed", file: "src/speech.js", from: 'if (!(await checkTtsTicket(key, fields, b.ticket))) return refuse("ticket", 400);', to: "" },
  { name: "TTS ticket once-only removed", file: "src/speech.js", from: "const limited = await admit(env, deps, ip, b.session_id, [once]);", to: "const limited = await admit(env, deps, ip, b.session_id, []);" },
  { name: "TTS expiry check removed", file: "src/speech.js", from: 'if (b.exp < nowSec || b.exp > nowSec + LIMITS.ttsTicketTtlSec) return refuse("ticket_expired", 400);', to: "" },
  { name: "STT length cap removed", file: "src/speech.js", from: 'if (secs > LIMITS.maxSttSeconds) return refuse("audio_too_long", 413);', to: "" },
  { name: "retrieved text not screened", file: "src/extensions/index.js", from: "if (screenInjection(all) || containsUrl(all)) continue;", to: "" },
  { name: "retrieved text not filtered for secrets", file: "src/extensions/index.js", from: "if (mustNotReveal.length && reveals(all, mustNotReveal)) continue;", to: "" },
  { name: "judge evidence check removed", file: "src/judge.js", from: 'if (!transcript.some((l) => l.text.includes(ev))) return { ok: false, reason: "judge_evidence_not_in_transcript" };', to: "" },
  { name: "judge parse failure becomes a pass", file: "src/judge.js", from: 'if (a < 0 || b <= a) return { ok: false, reason: "judge_unparsable" };', to: 'if (a < 0 || b <= a) return { ok: true, landed: true, evidence: null, drift: 0 };' },
  { name: "unparsable reply no longer cascades", file: "src/relay.js", from: "(t) => parseReply(t) !== null)", to: "() => true)" },
  { name: "CORS admits any origin", file: "src/cors.js", from: "if (policy.origins.includes(origin)) return true;", to: "return true;" },
  { name: "config accepts a missing price", file: "src/config.js", from: 'const p = obj(o.price, `${where}.price`);', to: 'const p = (o.price ?? { flat: true });' },
  { name: "openrouter free-only check removed", file: "src/providers/llm/openrouter.js", from: 'if (e.freeOnly && !e.model.endsWith(":free")) throw new ProviderError("config", "not_free");', to: "" },
  { name: "plan P1: unmapped action defaults to ungated", file: "src/harness/plan.js", from: "throw new PlanError(`unmapped step action: ${action}`);", to: "return false;" },
  { name: "plan P2: agent may ungate a gated action", file: "src/harness/plan.js", from: "if (actionGated && s.gated === false) throw new PlanError(`step ${s.id}: a ${s.action} step is gated and cannot be marked ungated`);", to: "" },
  { name: "plan P3: Proceed releases gated steps", file: "src/harness/plan.js", from: "return plan.steps.filter((s) => s.gated === false).map((s) => s.id);", to: "return plan.steps.map((s) => s.id);" },
  { name: "plan P4: stale Proceed accepted", file: "src/harness/plan.js", from: 'if (event.seen_digest !== ctx.prevDigest) throw new PlanError("stale proceed: the plan changed after the revision you saw");', to: "" },
  { name: "plan P5: Proceed with unanswered comments", file: "src/harness/plan.js", from: "if (state.open_comments.length > 0) throw new PlanError(`cannot proceed: comments not yet answered by a revision: ${state.open_comments.join(\", \")}`);", to: "" },
  { name: "plan P6: event accepted from the wrong party", file: "src/harness/plan.js", from: 'if (event.by !== expectedBy) throw new PlanError(`${event.type} must come from ${fromEmployee ? "the plan\'s employee" : "the plan\'s agent"}`);', to: "" },
  { name: "plan P7: history root check removed", file: "src/harness/plan.js", from: "if (plan.root !== (await nextRoot(prevRoot, plan.event))) return { ok: false, reason: `revision_${i}_root` };", to: "" },
  { name: "plan P8: gated step left off the proposals", file: "src/harness/plan.js", from: "return steps.filter((s) => s.gated).map((s) => s.id);", to: "return steps.filter((s) => s.gated && s.action !== \"deploy\").map((s) => s.id);" },
  { name: "workspace W1: workspace_id derived from task_id only", file: "src/harness/workspace.js", from: 'return sha256Hex(enc.encode(entityId + "\\u0000" + taskId));', to: 'return sha256Hex(enc.encode(taskId));' },
  { name: "workspace W2: cleanWorkspace allows re-cleaning", file: "src/harness/workspace.js", from: 'if (plan.status !== STATUS_ACTIVE)\n    throw new WorkspaceError("workspace is already cleaned");', to: "" },
  { name: "workspace W3: reuseLeftover accepts unpushed_commits > 0", file: "src/harness/workspace.js", from: 'if (opts.unpushed_commits > 0)\n    throw new WorkspaceError("workspace has " + opts.unpushed_commits + " unpushed commits");', to: "" },
  { name: "workspace W4: reuseLeftover accepts uncommitted_changes === true", file: "src/harness/workspace.js", from: 'if (opts.uncommitted_changes !== false)\n    throw new WorkspaceError("workspace has uncommitted changes");', to: "" },
  { name: "workspace W5: reuseLeftover accepts undefined unpushed_commits", file: "src/harness/workspace.js", from: 'if (typeof opts.unpushed_commits !== "number" || !Number.isSafeInteger(opts.unpushed_commits) || opts.unpushed_commits < 0)\n    throw new WorkspaceError("unpushed_commits must be a non-negative integer");', to: "" },
  { name: "workspace W6: reuseLeftover accepts wrong entity_id", file: "src/harness/workspace.js", from: 'if (plan.entity_id !== opts.entity_id)\n    throw new WorkspaceError("workspace belongs to another entity");', to: "" },
  { name: "workspace W7: reuseLeftover accepts a cleaned workspace", file: "src/harness/workspace.js", from: 'if (plan.status !== STATUS_ACTIVE)\n    throw new WorkspaceError("workspace is not active: already cleaned");', to: "" },
  { name: "workspace driver D1: uncommitted changes ignored", file: "host/workspace-driver.js", from: 'if (facts.uncommitted) throw new WorkspaceRefusal("uncommitted_changes");', to: "" },
  { name: "workspace driver D2: unpushed commits ignored", file: "host/workspace-driver.js", from: 'if (facts.unpushed > 0) throw new WorkspaceRefusal("unpushed_commits", String(facts.unpushed));', to: "" },
  { name: "workspace driver D3: a junction or link accepted as the workspace", file: "host/workspace-driver.js", from: "const st = lstatOrNull(p);\n  return st !== null && st.isDirectory() && !st.isSymbolicLink() && lastComponentIsReal(p);", to: "const st = fs.statSync(p, { throwIfNoEntry: false }) ?? null;\n  return st !== null && st.isDirectory();" },
  { name: "workspace driver D4: create proceeds over a leftover", file: "host/workspace-driver.js", from: "if (lstatOrNull(wsPath) !== null)\n    throw new WorkspaceRefusal(\"leftover_exists\"", to: "if (false)\n    throw new WorkspaceRefusal(\"leftover_exists\"" },
  { name: "workspace driver D5: clean does not remove the worktree", file: "host/workspace-driver.js", from: 'git(o.repoDir, ["worktree", "remove", wsPath]);', to: "" },
  { name: "workspace driver D6: sealed history not verified", file: "host/workspace-driver.js", from: 'if (!verdict.ok) throw new WorkspaceRefusal("history_does_not_verify", verdict.reason);', to: "" },
  { name: "workspace driver D7: another task's workspace accepted", file: "host/workspace-driver.js", from: 'if (plan.task_id !== want.task_id) throw new WorkspaceRefusal("other_task");', to: "" },
  { name: "workspace driver D8: Worker entry imports the driver", file: "src/index.js", from: 'import { handleTurn } from "./relay.js";', to: 'import { handleTurn } from "./relay.js";\nimport "../host/workspace-driver.js";' },
  { name: "decision v2: admin-key-shaped secret sent", file: "src/harness/tiresias-decision.js", from: "if (!RELAY_CREDENTIAL_RE.test(credential))", to: "if (false)" },
  { name: "decision v2: credential sent as X-Admin-Key", file: "src/harness/tiresias-decision.js", from: 'authorization: `Bearer ${credential}`', to: '"X-Admin-Key": credential' },
  { name: "decision v2: a refusal status proceeds", file: "src/harness/tiresias-decision.js", from: 'if (resp.status !== 200) return { action: "refuse", reason: "tiresias_error" };', to: 'if (resp.status !== 200) return { action: "proceed", reason: "tiresias_error" };' },
  { name: "decision v2: a v1 answer accepted", file: "src/harness/tiresias-decision.js", from: 'if (body.contract !== CONTRACT) return { action: "refuse", reason: "tiresias_contract_mismatch" };', to: "" },
  { name: "decision v2: admin-key secret name accepted", file: "src/harness/config.js", from: "if (/ADMIN/i.test(base.secret))", to: "if (false)" },
  { name: "anthropic refusal becomes a reply", file: "src/providers/llm/anthropic.js", from: 'if (msg?.stop_reason === "refusal") throw new ProviderError("refused", msg.stop_details?.category ?? "");', to: "" },
  { name: "resolvePort defaults an unset port instead of refusing", file: "host/server.js", from: 'throw new Error("NHE_RELAY_PORT (or PORT) must be set to a port number");', to: "return 8787;" },
  { name: "resolvePort lets PORT win over NHE_RELAY_PORT", file: "host/server.js", from: "const raw = processEnv.NHE_RELAY_PORT ?? processEnv.PORT;", to: "const raw = processEnv.PORT ?? processEnv.NHE_RELAY_PORT;" },
  { name: "resolvePort accepts an out-of-range port", file: "host/server.js", from: "if (!Number.isInteger(port) || port < 1 || port > 65535) {", to: "if (!Number.isInteger(port)) {" },
  { name: "soul tool name stripped instead of mapped (T2.14)", file: "src/harness/tools.js", from: "return { name: m.tool, arguments: out };", to: 'return { name: toolName.replace("soul.", ""), arguments: out };' },
  { name: "soul argument rename dropped (T2.14)", file: "src/harness/tools.js", from: "out[Object.hasOwn(m.rename, k) ? m.rename[k] : k] = v;", to: "out[k] = v;" },
  { name: "soul SSE transport ignored (T2.14)", file: "src/harness/mcp-server.js", from: 'const msg = cfg.transport === "sse"', to: "const msg = false" },
  { name: "soul SSE endpoint origin check removed (T2.14)", file: "src/harness/mcp-server.js", from: 'if (endpoint.origin !== new URL(cfg.url).origin) throw new Error("soul MCP endpoint is on another origin");', to: "" },
  { name: "SOUL_LOCAL tools forwarded to soul-svc (T2.14)", file: "src/harness/mcp-server.js", from: "if (SOUL_LOCAL.includes(toolName)) {", to: "if (false) {" },
  { name: "backend isError reported as success (T2.14)", file: "src/harness/mcp-server.js", from: "if (result.isError === true) {", to: "if (false) {" },
  { name: "soul /sse url accepted with the http transport (T2.14)", file: "src/harness/config.js", from: 'if (transport !== "sse" && /\\/sse\\/?$/.test(new URL(base.url).pathname))', to: "if (false)" },
  { name: "walkthrough WT1: no attested evidence no longer forces no_evidence", file: "src/harness/walkthrough.js", from: 'if (evidenceIsEmpty(evidence)) return "no_evidence";', to: "" },
  { name: "walkthrough WT2: done without a successful turn", file: "src/harness/walkthrough.js", from: 'if (requestedOutcome === "done" && !hasSuccessfulTurn(evidence)) return "no_evidence";', to: "" },
  { name: "walkthrough WT3: turn receipts taken on the agent's word", file: "src/harness/walkthrough.js", from: "if (!(await verifyTurnReceipt(hmacKey, opts.entityId, v.turnReceipts[i])))", to: "if (false)" },
  { name: "walkthrough WT4: turn chain head not checked", file: "src/harness/walkthrough.js", from: "if (head !== artifact.chain_head) return false;", to: "" },
  { name: "walkthrough WT5: walkthrough root not checked", file: "src/harness/walkthrough.js", from: "if (root !== (await walkthroughRoot(artifact.chain_head, digest))) return false;", to: "" },
  { name: "walkthrough WT6: verify skips the no-evidence invariant", file: "src/harness/walkthrough.js", from: "if (artifact.outcome !== computeOutcome(ev, artifact.outcome)) return false;", to: "" },
  { name: "walkthrough WT7: stored in a soul-svc that is not local", file: "src/harness/mcp-server.js", from: 'if (!isLocalSoulUrl(cfg.url))\n    throw new Error("walkthrough not stored: soul-svc is not local (sovereignty rule)");', to: "" },
  { name: "walkthrough WT8: a refused store is reported as made", file: "src/harness/mcp-server.js", from: 'if (stored.isError === true)\n    throw new Error("walkthrough not stored: soul-svc refused the write");', to: "" },
  { name: "walkthrough WT9: the store is skipped", file: "src/harness/mcp-server.js", from: "const stored = await soulCall(cfg, env, params, deps.fetcher);", to: "const stored = {};" },
  { name: "walkthrough WT10: workspace cleaned without a verified walkthrough", file: "src/harness/mcp-server.js", from: "if (!(await verifyWalkthrough(hmacKey, w, args.walkthrough_receipt)))", to: "if (false)" },
  { name: "walkthrough WT11: claims count as evidence", file: "src/harness/walkthrough.js", from: "return receipts.length === 0;", to: "return receipts.length === 0 && !(evidence.files_touched ?? []).length;" },
  { name: "walkthrough WT12: isDone accepts no_evidence", file: "src/harness/walkthrough.js", from: 'return outcome === "done";', to: 'return outcome === "done" || outcome === "no_evidence";' },
  { name: "walkthrough WT13: malformed digest, root or chain_head accepted", file: "src/harness/walkthrough.js", from: "if (!isRootHex(artifact.digest) || !isRootHex(artifact.root) || !isRootHex(artifact.chain_head)) return false;", to: "if (!isRootHex(artifact.digest) || !isRootHex(artifact.root) || !isRootHex(artifact.chain_head)) return true;" },
  { name: "healthz probe alias removed", file: "src/index.js", from: 'if ((url.pathname === "/health" || url.pathname === "/healthz") && request.method === "GET") {', to: 'if (url.pathname === "/health" && request.method === "GET") {' },
  { name: "Dockerfile binds 127.0.0.1 in the container", file: "Dockerfile", from: "ENV HOST=0.0.0.0", to: "ENV HOST=127.0.0.1" },
  { name: "Dockerfile CMD does not start host/server.js", file: "Dockerfile", from: 'CMD ["node", "host/server.js"]', to: 'CMD ["node", "src/index.js"]' },
  { name: "installer I1: file hash not compared", file: "tools/verify-installer.mjs", from: "if ((await sha256File(join(dir, f.path))) !== f.sha256) problems.push({ path: f.path, reason: \"sha256 differs from manifest\" });", to: "" },
  { name: "installer I2: image tars skipped at verify", file: "tools/verify-installer.mjs", from: "for (const f of files) {", to: "for (const f of files.filter((x) => !x.path.startsWith(\"images/\"))) {" },
  { name: "installer I3: file not in manifest accepted", file: "tools/verify-installer.mjs", from: "if (!listed.has(e.rel)) problems.push({ path: e.rel, reason: \"not in manifest\" });", to: "" },
  { name: "installer I4: missing file accepted", file: "tools/verify-installer.mjs", from: "problems.push({ path: f.path, reason: \"named in manifest but missing\" });", to: "" },
  { name: "installer I5: signature not checked", file: "tools/verify-installer.mjs", from: "if (!edVerify(null, mBytes, trustedKey, sig)) {", to: "if (false) {" },
  { name: "installer I6: missing manifest.sig accepted", file: "tools/verify-installer.mjs", from: "if (!existsSync(p) || !lstatSync(p).isFile()) missing.push({ path: name, reason: \"missing\" });", to: "" },
  { name: "installer I7: unsafe manifest path accepted", file: "tools/verify-installer.mjs", from: "if (!f || typeof f !== \"object\" || !isSafePath(f.path)) {", to: "if (!f || typeof f !== \"object\") {" },
  { name: "installer I8: links followed", file: "tools/verify-installer.mjs", from: "const kind = entryKind(isLink(d, p, st, real), st);", to: "const kind = entryKind(false, st);" },
  { name: "installer I9: key_id not checked", file: "tools/verify-installer.mjs", from: "if (manifest.key_id !== keyId(trustedKey)) {", to: "if (false) {" },
  { name: "installer I10: verify runs with no trusted key", file: "tools/verify-installer.mjs", from: "if (!trustedKey || trustedKey.asymmetricKeyType !== \"ed25519\") return refuse(", to: "if (false) return refuse(" },
  { name: "installer I11: build signs without a key check", file: "tools/build-installer.mjs", from: "if (typeof keyPem !== \"string\" || keyPem.length === 0) throw new Error(\"no signing key: refusing to build an unsigned artefact\");", to: "" },
  { name: "installer I12: build accepts a non-Ed25519 key", file: "tools/build-installer.mjs", from: "if (key.asymmetricKeyType !== \"ed25519\") throw new Error(`signing key is ${key.asymmetricKeyType}, not ed25519`);", to: "" },
  { name: "installer I13: build accepts a package import", file: "tools/build-installer.mjs", from: "if (!spec.startsWith(\"./\") && !spec.startsWith(\"../\")) {", to: "if (false) {" },
  { name: "installer I14: failed build leaves its output", file: "tools/build-installer.mjs", from: "rmSync(out, { recursive: true, force: true });", to: "" },
  { name: "installer I15: build overwrites an existing output", file: "tools/build-installer.mjs", from: "if (existsSync(out)) throw new Error(`output already exists: ${out}`);", to: "" },
  { name: "installer I16: package.json not shipped", file: "tools/build-installer.mjs", from: "export const EXTRA_FILES = [\"package.json\", \"LICENSE\", \"NOTICE\", \"Dockerfile\"];", to: "export const EXTRA_FILES = [\"LICENSE\", \"NOTICE\", \"Dockerfile\"];" },
  { name: "installer I17: image tars left out of the build", file: "tools/build-installer.mjs", from: "const copies = [...files.map((f) => ({ src: join(root, f), rel: f })), ...images];", to: "const copies = [...files.map((f) => ({ src: join(root, f), rel: f }))];" },
  { name: "installer I18: manifest not-a-JSON-object guard removed", file: "tools/verify-installer.mjs", from: 'if (m === null || typeof m !== "object" || Array.isArray(m)) return [{ path: MANIFEST, reason: "not a JSON object" }];', to: "" },
  { name: "installer I19: signature-format guard removed", file: "tools/verify-installer.mjs", from: 'if (!sig) return refuse(SIGNATURE, "not a base64 ed25519 signature");', to: "" },
  { name: "installer I20: duplicate-path guard removed", file: "tools/verify-installer.mjs", from: 'if (seen.has(fold)) p.push({ path: f.path, reason: "listed twice in manifest" });', to: "" },
  { name: "installer I21: self-named control file guard removed", file: "tools/verify-installer.mjs", from: 'if (f.path === MANIFEST || f.path === SIGNATURE) p.push({ path: f.path, reason: "manifest names its own control file" });', to: "" },
  { name: "installer I22: Windows reserved names and trailing dots accepted", file: "tools/verify-installer.mjs", from: 'if (s.endsWith(".")) return false;\n        if (RESERVED.test(s)) return false;', to: "" },
  { name: "installer I26: malformed revocation list not refused", file: "tools/verify-installer.mjs", from: 'if (revoked === null) return refuse("(revocation list)", "revocation list is malformed or unreadable");', to: "" },
  { name: "installer I27: revoked key not refused", file: "tools/verify-installer.mjs", from: 'if (revoked.has(manifest.key_id)) return refuse(MANIFEST, "key is revoked");', to: "" },
  { name: "installer I28: anti-rollback check removed", file: "tools/verify-installer.mjs", from: "if (compareVersions(manifest.version, floor) < 0)", to: "if (false)" },
  { name: "installer I29: a value-less --version-floor or --revoked-keys is skipped", file: "tools/verify-installer.mjs", from: "if (v === null) {", to: "if (false) {" },
  { name: "installer I30: an empty or flag-like value is taken as the value", file: "tools/verify-installer.mjs", from: 'if (typeof v !== "string" || v.trim() === "" || v.startsWith("--")) return null;', to: 'if (typeof v !== "string") return null;' },
  { name: "installer I31: an unreadable revoked-keys list is skipped", file: "tools/verify-installer.mjs", from: "log(`REFUSED (revocation list): revoked-keys list cannot be read: ${revokedKeysPath} (${e.code ?? e.message})`);\n            return 1;", to: 'opts.revocationList = "";' },
  { name: "installer I32: a non-numeric version segment is read as 0", file: "tools/verify-installer.mjs", from: 'return typeof v === "string" && v.split(".").every((s) => DIGITS.test(s));', to: "return true;" },
  { name: "installer I33: source_commit not checked before the build", file: "tools/build-installer.mjs", from: 'if (typeof value !== "string" || !COMMIT_ID.test(value)) {', to: 'if (false) {' },
  { name: "installer I51: source_commit given to the build not recorded", file: "tools/build-installer.mjs", from: "source_commit: commit,", to: "source_commit: null," },
  { name: "installer I34: build CLI misreads --key", file: "tools/build-installer.mjs", from: 'if (a === "--key") keyPath = args.shift() ?? null;', to: 'if (a !== "--key") keyPath = args.shift() ?? null;' },
  { name: "installer I35: build CLI success not exit 0", file: "tools/build-installer.mjs", from: "log(`BUILT ${manifest.name} ${manifest.version} at ${target}: ${manifest.files.length} files, signed by key ${manifest.key_id}`);\n        return 0;", to: "log(`BUILT ${manifest.name} ${manifest.version} at ${target}: ${manifest.files.length} files, signed by key ${manifest.key_id}`);\n        return 1;" },
  { name: "installer I36: verify CLI unknown argument not exit 2", file: "tools/verify-installer.mjs", from: "log(`usage: unknown argument ${a}`);\n            return 2;", to: "log(`usage: unknown argument ${a}`);\n            return 1;" },
  { name: "installer I37: no revocation list skips revocation (mandatory, Cristian 2026-12-16)", file: "tools/verify-installer.mjs", from: 'if (typeof opts.revocationList !== "string") return refuse("(revocation list)", "no revocation list given; revocation is mandatory");', to: 'if (typeof opts.revocationList !== "string") opts = { ...opts, revocationList: "" };' },
  { name: "installer I38: no version floor skips anti-rollback (mandatory, Cristian 2026-12-16)", file: "tools/verify-installer.mjs", from: 'if (typeof opts.versionFloor !== "string") return refuse("(version floor)", "no version floor given; anti-rollback is mandatory");', to: 'if (typeof opts.versionFloor !== "string") opts = { ...opts, versionFloor: "0" };' },
  { name: "installer I39: a malformed version floor accepted", file: "tools/verify-installer.mjs", from: 'if (!isVersion(opts.versionFloor)) return refuse("(version floor)", "version floor is not a valid version string");', to: "" },
  { name: "installer I40: a manifest version that is not a version accepted", file: "tools/verify-installer.mjs", from: 'if (!isVersion(manifest.version)) return refuse(MANIFEST, "manifest version is not a valid version string");', to: "" },
  // I41, I42 and I45 guarded the logged opt-out, removed 2026-12-16 (Cristian, "2 go": security
  // checks are mandatory and fail closed; no opt-out flags). I46-I50 show the opt-out cannot return.
  { name: "installer I46: the removed skipRevocation option accepted again", file: "tools/verify-installer.mjs", from: "if (!OPTIONS.includes(k)) return refuse(", to: 'if (!OPTIONS.includes(k) && k !== "skipRevocation") return refuse(' },
  { name: "installer I47: the removed skipRollback option accepted again", file: "tools/verify-installer.mjs", from: "if (!OPTIONS.includes(k)) return refuse(", to: 'if (!OPTIONS.includes(k) && k !== "skipRollback") return refuse(' },
  { name: "installer I48: the removed --insecure-skip-* flags silently ignored", file: "tools/verify-installer.mjs", from: "log(`usage: ${a} was removed: key revocation and anti-rollback are mandatory and cannot be turned off`);\n            return 2;", to: "continue;" },
  { name: "installer I49: --insecure-skip-rollback no longer named as removed", file: "tools/verify-installer.mjs", from: 'export const REMOVED_FLAGS = ["--insecure-skip-revocation", "--insecure-skip-rollback"];', to: 'export const REMOVED_FLAGS = ["--insecure-skip-revocation"];' },
  { name: "installer I50: options that are not an object accepted", file: "tools/verify-installer.mjs", from: 'if (opts === null || typeof opts !== "object") return refuse("(options)", "options is not an object");', to: "" },
  // I52-I63: guards named by security review 72c958bb2784 of PR #18, each with its own test.
  { name: "installer I52: manifest schema not checked", file: "tools/verify-installer.mjs", from: "if (m.schema !== SCHEMA) p.push({ path: MANIFEST, reason: `schema is not ${SCHEMA}` });", to: "" },
  { name: "installer I53: sha256 format not checked", file: "tools/verify-installer.mjs", from: 'if (typeof f.sha256 !== "string" || !HEX64.test(f.sha256)) p.push({ path: f.path, reason: "sha256 is not 64 lowercase hex" });', to: "" },
  { name: "installer I54: bytes format not checked", file: "tools/verify-installer.mjs", from: 'if (!Number.isSafeInteger(f.bytes) || f.bytes < 0) p.push({ path: f.path, reason: "bytes is not a non-negative integer" });', to: "" },
  { name: "installer I55: signed invalid JSON not refused (throws instead)", file: "tools/verify-installer.mjs", from: '} catch {\n        return refuse(MANIFEST, "not valid JSON");\n    }', to: "} finally {\n    }" },
  { name: "installer I56: a named non-regular file accepted", file: "tools/verify-installer.mjs", from: 'if (e.kind !== "file") {', to: 'if (e.kind === "link") {' },
  { name: "installer I57: a non-regular entry read as a file", file: "tools/verify-installer.mjs", from: 'if (st.isFile()) return "file";\n    return "other";', to: 'return "file";' },
  { name: "installer I58: a non-Ed25519 trusted key loaded", file: "tools/verify-installer.mjs", from: 'if (key.asymmetricKeyType !== "ed25519") throw new Error(`trusted key is ${key.asymmetricKeyType}, not ed25519`);', to: "" },
  { name: "installer I59: a repeated value flag accepted (later value wins)", file: "tools/verify-installer.mjs", from: "if (given.has(a)) {", to: "if (false) {" },
  { name: "installer I60: version segments compared as Number", file: "tools/verify-installer.mjs", from: "const da = BigInt(pa[i] ?? 0);\n        const db = BigInt(pb[i] ?? 0);", to: "const da = Number(pa[i] ?? 0);\n        const db = Number(pb[i] ?? 0);" },
  // I23-I25, I43, I44 and I61-I63 guarded the text scan that the review of PR #18 at aee4736f98db
  // found signing a bare package import. They now remove the same guards from the token scan
  // (tools/module-loads.mjs). I64-I89: one mutant per rule of that scan, each with its own test
  // in test/installer-imports.test.js.
  { name: "installer I23: require() not scanned", file: "tools/module-loads.mjs", from: '} else if (t.v === "require") {', to: '} else if (t.v === "require" && false) {' },
  { name: "installer I24: createRequire inline not scanned", file: "tools/module-loads.mjs", from: 'add(k + 2, i);\n        } else if (id(i - 3, "const")', to: '} else if (id(i - 3, "const")' },
  { name: "installer I25: createRequire variable not scanned", file: "tools/module-loads.mjs", from: "requireNames.add(T[i - 2].v);", to: "" },
  { name: "installer I43: a non-literal import() accepted by the build", file: "tools/module-loads.mjs", from: 'if (!is(i + 2, "str") || !p(i + 3, ")")) refuse("non-literal", show(i));\n                add(i + 2, i);', to: 'if (is(i + 2, "str") && p(i + 3, ")")) add(i + 2, i);' },
  { name: "installer I44: a non-literal call of require or of a createRequire variable accepted", file: "tools/module-loads.mjs", from: 'if (!is(k + 2, "str") || !p(k + 3, ")")) refuse("non-literal", show(k));\n        add(k + 2, k);', to: 'if (is(k + 2, "str") && p(k + 3, ")")) add(k + 2, k);' },
  { name: "installer I61: block comments not skipped by the scan", file: "tools/module-loads.mjs", from: '} else if (c === "/" && text[i + 1] === "*") {', to: "} else if (false) {" },
  { name: "installer I62: a createRequire result bound any other way accepted", file: "tools/module-loads.mjs", from: '} else hidden(i, "the result of createRequire is neither called with a string literal nor bound by const NAME = createRequire(...);");', to: "}" },
  { name: "installer I63: a refused scan treated by the build as no loads", file: "tools/build-installer.mjs", from: "throw new Error(REFUSAL[e.kind](rel, e.message));", to: "return [];" },
  { name: "installer I64: a side-effect import not classified", file: "tools/module-loads.mjs", from: 'if (is(i + 1, "str")) add(i + 1, i);', to: 'if (is(i + 1, "str")) continue;' },
  { name: "installer I65: the specifier of an import clause not recorded", file: "tools/module-loads.mjs", from: "const at = add(k + 1, i);", to: "const at = specs.length;" },
  { name: "installer I66: export * from not recorded", file: "tools/module-loads.mjs", from: 'if (!id(k, "from")) fail();\n            add(k + 1, i);', to: 'if (!id(k, "from")) fail();' },
  { name: "installer I67: export { } from not recorded", file: "tools/module-loads.mjs", from: 'if (id(k + 1, "from")) add(k + 2, i);', to: "" },
  { name: "installer I68: any property of import.meta accepted", file: "tools/module-loads.mjs", from: '|| !is(i + 4, "id") || !META_PROPERTIES.includes(T[i + 4].v)) hidden(', to: ") hidden(" },
  { name: "installer I69: an escape inside a specifier accepted", file: "tools/module-loads.mjs", from: 'if (T[k].v.includes("\\\\")) refuse("non-literal", `an escape inside the specifier: ${show(from)}`);', to: "" },
  { name: "installer I70: a name written with an escape skipped, not refused", file: "tools/module-loads.mjs", from: 'cannot(i, "an identifier written with an escape");', to: "i++;" },
  { name: "installer I71: a loader word inside a regular expression literal accepted", file: "tools/module-loads.mjs", from: 'if (/import|require/i.test(v)) cannot(i, "a loader word inside a regular expression literal");', to: "" },
  { name: "installer I72: a slash after } or ++ guessed, not refused", file: "tools/module-loads.mjs", from: 'if (prev.v === "}" || prev.v === "++" || prev.v === "--") cannot(', to: "if (false) cannot(" },
  { name: "installer I73: a slash after a keyword guessed, not refused", file: "tools/module-loads.mjs", from: "if (UNDECIDED_BEFORE_SLASH.has(prev.v)) cannot(", to: "if (false) cannot(" },
  { name: "installer I74: a slash after a property name read as a regular expression", file: "tools/module-loads.mjs", from: 'if (isProperty(T.length - 2)) return "div";', to: "" },
  { name: "installer I75: a slash after a control statement read as a division", file: "tools/module-loads.mjs", from: 'if (prev.v === ")") return prev.ctl ? "regex" : "div";', to: 'if (prev.v === ")") return "div";' },
  { name: "installer I76: code inside a template substitution not read", file: "tools/module-loads.mjs", from: '} else if (c === "$" && text[j + 1] === "{") {', to: "} else if (false) {" },
  { name: "installer I77: a string literal that spells a loader name accepted", file: "tools/module-loads.mjs", from: 'if (LOADER_NAMES.includes(value)) hidden(i, "a string literal that spells a loader name (a computed access)");', to: "" },
  { name: "installer I78: eval, Function and getBuiltinModule accepted", file: "tools/module-loads.mjs", from: "} else if (REFUSED_NAMES.includes(t.v)) {", to: "} else if (false) {" },
  { name: "installer I79: node:module imported in any form accepted", file: "tools/module-loads.mjs", from: "if (!justCreateRequire) hidden(", to: "if (false) hidden(" },
  { name: "installer I80: node:module loaded outside an import clause accepted", file: "tools/module-loads.mjs", from: "if (s === LOADER_MODULE && !loaderModuleOk.has(at)) refuse(", to: "if (false) refuse(" },
  { name: "installer I81: createRequire imported under another name accepted", file: "tools/module-loads.mjs", from: 'items.every((it) => id(it.at, "createRequire") && !it.aliased)', to: 'items.every((it) => id(it.at, "createRequire"))' },
  { name: "installer I82: a relative specifier that is not a plain .js path followed", file: "tools/build-installer.mjs", from: "if (!RELATIVE_MODULE.test(spec)) throw new Error(", to: "if (false) throw new Error(" },
  { name: "installer I83: an unclosed bracket accepted", file: "tools/module-loads.mjs", from: "if (stack.length) cannot(", to: "if (false) cannot(" },
  { name: "installer I84: a mismatched closing bracket accepted", file: "tools/module-loads.mjs", from: 'if (open.ch !== { ")": "(", "]": "[", "}": "{" }[v]) cannot(', to: "if (false) cannot(" },
  { name: "installer I85: a string escape that cannot be read accepted", file: "tools/module-loads.mjs", from: 'if (value === null) refuse("unclassified", ', to: 'if (false) refuse("unclassified", ' },
  { name: "installer I86: an import clause with no from accepted", file: "tools/module-loads.mjs", from: 'if (!id(k, "from")) fail();\n        const at', to: 'if (!id(k, "from")) return;\n        const at' },
  { name: "installer I87: a character that is not JavaScript skipped, not refused", file: "tools/module-loads.mjs", from: "if (v === undefined) cannot(i, ", to: "if (v === undefined && ++i) continue;\n            if (false) cannot(i, " },
  { name: "installer I88: require as a property not checked", file: "tools/module-loads.mjs", from: '} else if (t.v === "require") {', to: '} else if (t.v === "require" && !property) {' },
  { name: "installer I89: a dynamic import's specifier not recorded", file: "tools/module-loads.mjs", from: 'add(i + 2, i);\n            } else if (p(i + 1, ".")) {', to: '} else if (p(i + 1, ".")) {' },
  // G1-G5: the runner's own limits (Worker CI at aee4736f98db waited six hours on I57). The
  // guard text is written in pieces so the first match in this file is the guard, not this list.
  { name: "runner G1: a test run that could not start counted like any other", file: "tools/guard-mutations.mjs", from: "if (r.error) " + 'return "cannot-tell";', to: "" },
  { name: "runner G2: mutants run although the tests fail with no guard removed", file: "tools/guard-mutations.mjs", from: "if (why " + "!== null) {", to: "if (false) {" },
  { name: "runner G3: the overall time limit not checked before a mutant", file: "tools/guard-mutations.mjs", from: "if (io.now() >= deadline) return overrun();\n    const orig", to: "const orig" },
  { name: "runner G4: the process tree left running at the time limit", file: "tools/guard-mutations.mjs", from: "timedOut = true;\n      stop();", to: "timedOut = true;" },
  { name: "runner G5: a run cut short by the overall limit reported as a kill", file: "tools/guard-mutations.mjs", from: "if (io.now() >= deadline) return overrun();\n      io.log(`killed (timeout)", to: "io.log(`killed (timeout)" },
  { name: "runner G6: a suite run with no time left reported as a kill", file: "tools/guard-mutations.mjs", from: "result = " + '"no-time";', to: 'result = "timeout";' },
];

// The runner below is split into small exported functions with its file and process access
// passed in, so test/guard-mutations.test.js checks the runner itself under `node --test`
// (the runner's mutation gate found that no test exercised this loop).

/** Time limits, in milliseconds. perMutantMs bounds one mutant (its first test files and, when
 *  those pass, the whole suite) and the run with no guard removed; overallMs bounds the step.
 *  Worker CI must finish this step in under 45 minutes, so the step fails itself at 40. */
export const LIMITS = Object.freeze({ perMutantMs: 5 * 60 * 1000, overallMs: 40 * 60 * 1000 });

// Guard text is matched with any run of whitespace standing for any other, so a reformatted
// line (a guard split over two lines) is still found.
export function pattern(from) {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(esc.replace(/\s+/g, "\\s+"));
}

/** The text with the mutant's guard replaced (first match, `to` taken literally), or null when
 *  the guard text is not in it. */
export function applyMutant(text, m) {
  const re = pattern(m.from);
  if (!re.test(text)) return null;
  return text.replace(re, () => m.to);
}

/** How many tests a mutated run failed: the TAP "# fail N" count, but only when the run also
 *  exited non-zero. 0 means the mutant survived (or the run cannot tell, which counts the same). */
export function failedCount(status, out) {
  const failed = /^# fail (\d+)/m.exec(out);
  if (status === 0 || failed === null) return 0;
  return Number(failed[1]);
}

/** True when TAP output holds a failing test: a "not ok" line that is not marked TODO. A run
 *  is stopped at the first one, because one failing test is all a kill needs. */
export function sawFailure(out) {
  return /^\s*not ok \d+(?!.*# TODO)/m.test(out);
}

/** What one test run says about a mutant: "cannot-tell" (the run could not start), "killed"
 *  (a test failed), "timeout" (no result inside the limit) or "survived". */
export function verdict(r) {
  if (r.error) return "cannot-tell";
  if (r.failedEarly) return "killed";
  if (r.timedOut) return "timeout";
  return failedCount(r.status, r.out) > 0 ? "killed" : "survived";
}

/** Why a run with no guard removed does not count as passing, or null when it does. */
export function baselineProblem(r) {
  if (r.error) return `the test run could not start (${r.error})`;
  if (r.timedOut) return "the test run did not finish inside the per-mutant limit";
  if (r.status !== 0) return `the test run exited ${r.status}`;
  if (!/^# pass [1-9]/m.test(r.out) || !/^# fail 0$/m.test(r.out)) return "the test run did not report passing tests and zero failures";
  return null;
}

const seconds = (ms) => Math.round(ms / 1000);

/**
 * Check the tests pass untouched, then apply each mutant in turn, run the tests, restore the
 * file (even when the run throws). Bounded: see LIMITS and the top of this file.
 * @param {{ name: string, file: string, from: string, to: string }[]} mutants
 * @param {{ read: (f: string) => string, write: (f: string, t: string) => void, now: () => number,
 *           testsFor: (f: string) => string[], log: (l: string) => void,
 *           hold?: (f: string, t: string) => void, release?: () => void,
 *           runTests: (o: { files: string[]|null, timeoutMs: number, stopOnFail: boolean }) =>
 *             Promise<{ status: number|null, out: string, timedOut: boolean, failedEarly: boolean, error: string|null }> }} io
 * @param {{ limits?: { perMutantMs: number, overallMs: number }, note?: string }} [opts]
 * @returns {Promise<number>} mutants not killed (survived, guard text not found, run could not
 *   start, or not reached before the overall limit); 0 only when every one was killed
 */
export async function runMutants(mutants, io, opts = {}) {
  const limits = opts.limits ?? LIMITS;
  const note = opts.note ? ` (${opts.note})` : "";
  const started = io.now();
  const deadline = started + limits.overallMs;

  const base = await io.runTests({ files: null, timeoutMs: Math.min(limits.perMutantMs, limits.overallMs), stopOnFail: false });
  const why = baselineProblem(base);
  if (why !== null) {
    io.log(`CANNOT TELL  baseline: with no guard removed, ${why}; no mutant was run`);
    io.log(base.out.split("\n").slice(-12).join("\n"));
    return Math.max(mutants.length, 1);
  }
  io.log(`baseline     the tests pass with no guard removed (${seconds(io.now() - started)} s)`);

  let bad = 0;
  for (const [i, m] of mutants.entries()) {
    const overrun = () => {
      io.log(`FAILED       overall time limit of ${seconds(limits.overallMs)} s reached at mutant ${i + 1} of ${mutants.length}: ${m.name}`);
      io.log(`${bad + mutants.length - i} mutant(s) not killed${note}`);
      return bad + mutants.length - i;
    };
    if (io.now() >= deadline) return overrun();
    const orig = io.read(m.file);
    const mutated = applyMutant(orig, m);
    if (mutated === null) {
      io.log(`CANNOT TELL  ${m.name}: guard text not found in ${m.file}`);
      bad++;
      continue;
    }
    const mutantDeadline = Math.min(io.now() + limits.perMutantMs, deadline);
    const first = io.testsFor(m.file);
    let result = "survived";
    let last = null;
    try {
      io.hold?.(m.file, orig);
      io.write(m.file, mutated);
      // The covering test files first; the whole suite only when they do not fail.
      for (const files of first.length > 0 ? [first, null] : [null]) {
        const budget = mutantDeadline - io.now();
        if (budget <= 0) {
          result = "no-time";
          break;
        }
        last = await io.runTests({ files, timeoutMs: budget, stopOnFail: true });
        result = verdict(last);
        if (result !== "survived") break;
      }
    } finally {
      io.write(m.file, orig);
      io.release?.();
    }
    if (result === "killed") {
      const count = failedCount(last.status, last.out);
      const named = /^\s*not ok \d+ - (.*)$/m.exec(last.out);
      const which = named === null ? "a test failed" : `test "${named[1].trim()}" failed`;
      io.log(`killed       ${m.name}: ${last.failedEarly ? `${which} (run stopped at the first failure)` : `${count} test(s) failed`}`);
    } else if (result === "timeout") {
      // Cut short by the step's own limit, the mutant was not given its time: that is not a kill.
      if (io.now() >= deadline) return overrun();
      io.log(`killed (timeout)  ${m.name}: no result within ${seconds(limits.perMutantMs)} s, process tree killed`);
    } else if (result === "no-time") {
      io.log(`CANNOT TELL  ${m.name}: its first tests passed and no time is left inside the per-mutant limit for the whole suite`);
      bad++;
    } else if (result === "cannot-tell") {
      io.log(`CANNOT TELL  ${m.name}: the test run could not start (${last.error})`);
      bad++;
    } else {
      io.log(`SURVIVED     ${m.name} (exit ${last.status})`);
      io.log(last.out.split("\n").slice(-12).join("\n"));
      bad++;
    }
  }
  io.log(`time         ${seconds(io.now() - started)} s for ${mutants.length} mutants, limit ${seconds(limits.overallMs)} s`);
  io.log(bad === 0 ? `all ${mutants.length} mutants killed${note}` : `${bad} mutant(s) not killed${note}`);
  return bad;
}

/** Set in every test run the runner starts, so a runner reached from inside one refuses. */
export const CHILD_ENV = "NHE_GUARD_MUTATIONS_CHILD";

/** Kill a process the runner started and everything under it. The run is started as the head
 *  of its own process group (POSIX), so the group is killed; on Windows the tree is. */
export function killTree(pid) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** How long to wait for a killed tree to close its pipes before reporting without it. */
const CLOSE_GRACE_MS = 10 * 1000;

/**
 * Run a command with a time limit. At the limit, or at the first failing test when stopOnFail
 * is set, the whole process tree is killed. Never rejects and never waits for ever: a command
 * that cannot start resolves with error set. The run gets its own temporary directory, removed
 * afterwards, so a killed test run leaves nothing behind.
 * @param {{ env: Record<string, string|undefined>, timeoutMs: number, stopOnFail?: boolean, live?: { pid: number|null } }} o
 * @returns {Promise<{ status: number|null, out: string, timedOut: boolean, failedEarly: boolean, error: string|null }>}
 */
export function runBounded(cmd, args, { env, timeoutMs, stopOnFail = false, live = { pid: null } }) {
  return new Promise((done) => {
    const scratch = mkdtempSync(join(tmpdir(), "nhe-guard-run-"));
    let out = "";
    let checked = 0;
    let timedOut = false;
    let failedEarly = false;
    let settled = false;
    let timer = null;
    let grace = null;
    const finish = (status, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      live.pid = null;
      try {
        rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // a leftover temporary directory does not change the result
      }
      done({ status, out, timedOut, failedEarly, error });
    };
    let child;
    try {
      child = spawn(cmd, args, { env: { ...env, TMPDIR: scratch, TEMP: scratch, TMP: scratch }, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      finish(null, e.message);
      return;
    }
    live.pid = child.pid ?? null;
    const stop = () => {
      if (grace !== null) return;
      if (child.pid !== undefined) killTree(child.pid);
      grace = setTimeout(() => finish(null, null), CLOSE_GRACE_MS);
    };
    timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const onData = (d) => {
      out += d;
      const end = out.lastIndexOf("\n");
      if (!stopOnFail || failedEarly || timedOut || end <= checked) return;
      if (sawFailure(out.slice(checked, end))) {
        failedEarly = true;
        clearTimeout(timer);
        stop();
      }
      checked = end;
    };
    child.stdout.setEncoding("utf8").on("data", onData);
    child.stderr.setEncoding("utf8").on("data", onData);
    child.on("error", (e) => finish(null, e.message));
    child.on("close", (status) => finish(status, null));
  });
}

/** Test files that take long enough to be left out of the default first run. */
export const SLOW_TESTS = ["test/installer.test.js", "test/workspace-driver.test.js"];

/** The test files that cover a mutated file, run before the whole suite. A file not named here
 *  gets the fast test files whose text names it ("/relay.js"), or every fast one when none
 *  does. This only orders the work: a mutant these do not kill still faces the whole suite. */
export const FIRST_TESTS = {
  "tools/verify-installer.mjs": ["test/installer.test.js"],
  "tools/build-installer.mjs": ["test/installer-imports.test.js", "test/installer.test.js"],
  "tools/module-loads.mjs": ["test/module-loads.test.js", "test/installer-imports.test.js"],
  "tools/guard-mutations.mjs": ["test/guard-mutations.test.js"],
  "host/workspace-driver.js": ["test/workspace-driver.test.js"],
};

/** The first test files for a mutated file, out of the test files that exist. A named file that
 *  is missing is dropped: asking node --test for it would fail and look like a kill. */
export function firstTests(file, existing, text = null) {
  if (FIRST_TESTS[file]) return FIRST_TESTS[file].filter((t) => existing.includes(t));
  const fast = existing.filter((t) => !SLOW_TESTS.includes(t));
  const base = file.includes("/") ? file.slice(file.lastIndexOf("/")) : file;
  const near = text === null ? [] : fast.filter((t) => text(t).includes(base));
  return near.length > 0 ? near : fast;
}

/** Real file and process access. Each test run is marked with CHILD_ENV. state records the
 *  file that is mutated right now and the running test process, for the signal handler. */
export function nodeIo(env = process.env, state = { held: null, live: { pid: null } }) {
  const existing = () => readdirSync("test").filter((f) => f.endsWith(".test.js")).sort().map((f) => `test/${f}`);
  return {
    state,
    read: (f) => readFileSync(f, "utf8"),
    write: (f, t) => writeFileSync(f, t),
    now: () => Date.now(),
    testsFor: (file) => firstTests(file, existing(), (t) => readFileSync(t, "utf8")),
    hold: (file, text) => {
      state.held = { file, text };
    },
    release: () => {
      state.held = null;
    },
    runTests: ({ files, timeoutMs, stopOnFail }) =>
      runBounded(process.execPath, ["--test", "--test-reporter=tap", ...(files ?? [])], { env: { ...env, FORCE_COLOR: "0", NO_COLOR: "1", [CHILD_ENV]: "1" }, timeoutMs, stopOnFail, live: state.live }),
    log: (l) => console.log(l),
  };
}

/** The mutants a command line asks for: all of them, or `--from <n> --count <k>` (n counted
 *  from 1) for one slice, which the last line of the run then says. Throws on anything else. */
export function selectMutants(argv, mutants) {
  if (argv.length === 0) return { list: mutants, note: "" };
  const number = (s) => (/^[1-9][0-9]*$/.test(s ?? "") ? Number(s) : null);
  const from = argv[0] === "--from" ? number(argv[1]) : null;
  const count = argv[2] === "--count" ? number(argv[3]) : null;
  if (argv.length !== 4 || from === null || count === null || from > mutants.length) throw new Error("usage: node tools/guard-mutations.mjs [--from <n> --count <k>]");
  const list = mutants.slice(from - 1, from - 1 + count);
  return { list, note: `slice ${from} to ${from - 1 + list.length} of ${mutants.length}, not the whole list` };
}

/** CLI body: refuses inside a test run the runner started (no recursion), else 0 or 1. */
export async function main(env, mutants, io, opts = {}) {
  if (env[CHILD_ENV] === "1") throw new Error("guard-mutations refuses to run inside a test run it started");
  return (await runMutants(mutants, io, opts)) === 0 ? 0 : 1;
}

export { MUTANTS };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let picked = null;
  try {
    picked = selectMutants(process.argv.slice(2), MUTANTS);
  } catch (e) {
    console.log(e.message);
    process.exitCode = 2;
  }
  if (picked !== null) {
    const io = nodeIo();
    // Stopped from outside (a cancelled CI job, Ctrl-C): kill the test run and put the mutated
    // file back before leaving, so a cancelled run never leaves a guard removed.
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.on(signal, () => {
        if (io.state.live.pid !== null) killTree(io.state.live.pid);
        if (io.state.held !== null) writeFileSync(io.state.held.file, io.state.held.text);
        process.exit(1);
      });
    }
    process.exitCode = await main(process.env, picked.list, io, { note: picked.note });
  }
}

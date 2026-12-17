// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Confirms the tests can fail: removes one guard at a time, runs vitest, and expects at least
// one failing test under `node --test`. Restores every file afterwards, even on error.
// Usage: node tools/guard-mutations.mjs   (exit 1 if any mutant survives or cannot be applied)

import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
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
  { name: "installer I23: require() not scanned", file: "tools/build-installer.mjs", from: "for (const m of text.matchAll(REQUIRE)) specs.push(m[1]);", to: "" },
  { name: "installer I24: createRequire inline not scanned", file: "tools/build-installer.mjs", from: "for (const m of text.matchAll(CREATE_REQUIRE_INLINE)) specs.push(m[1]);", to: "" },
  { name: "installer I25: createRequire variable not scanned", file: "tools/build-installer.mjs", from: "for (const m of text.matchAll(CREATE_REQUIRE_ASSIGN)) {", to: "for (const m of []) {" },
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
  { name: "installer I43: a non-literal import() or require() accepted by the build", file: "tools/build-installer.mjs", from: "if (loose !== null) throw", to: "if (false) throw" },
  { name: "installer I44: a non-literal call of a createRequire variable accepted", file: "tools/build-installer.mjs", from: "if (c) return c[0];", to: "" },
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
  { name: "installer I61: a comment between a load keyword and its argument accepted", file: "tools/build-installer.mjs", from: "const c = COMMENT_AFTER_LOAD.exec(text);\n    if (c) return c[0];", to: "const c = null;" },
  { name: "installer I62: require or createRequire taken as a value accepted", file: "tools/build-installer.mjs", from: "if (v) return v[0];", to: "" },
  { name: "installer I63: the hidden-loader check not applied by the build", file: "tools/build-installer.mjs", from: "if (hidden !== null) throw", to: "if (false) throw" },
];

// The runner below is split into small exported functions with its file and process access
// passed in, so test/guard-mutations.test.js checks the runner itself under `node --test`
// (the runner's mutation gate found that no test exercised this loop).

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

/**
 * Apply each mutant in turn, run the tests, restore the file (even when the run throws).
 * @param {{ name: string, file: string, from: string, to: string }[]} mutants
 * @param {{ read: (f: string) => string, write: (f: string, t: string) => void,
 *           runTests: () => { status: number|null, out: string }, log: (l: string) => void }} io
 * @returns {number} mutants not killed (survived or guard text not found)
 */
export function runMutants(mutants, io) {
  let bad = 0;
  for (const m of mutants) {
    const orig = io.read(m.file);
    const mutated = applyMutant(orig, m);
    if (mutated === null) {
      io.log(`CANNOT TELL  ${m.name}: guard text not found in ${m.file}`);
      bad++;
      continue;
    }
    try {
      io.write(m.file, mutated);
      const r = io.runTests();
      const n = failedCount(r.status, r.out);
      if (n > 0) io.log(`killed       ${m.name}: ${n} test(s) failed`);
      else {
        io.log(`SURVIVED     ${m.name} (exit ${r.status})`);
        io.log(r.out.split("\n").slice(-12).join("\n"));
        bad++;
      }
    } finally {
      io.write(m.file, orig);
    }
  }
  io.log(bad === 0 ? `all ${mutants.length} mutants killed` : `${bad} mutant(s) not killed`);
  return bad;
}

/** Set in every test run the runner starts, so a runner reached from inside one refuses. */
export const CHILD_ENV = "NHE_GUARD_MUTATIONS_CHILD";

/** Real file and process access. Each test run is marked with CHILD_ENV. */
export function nodeIo(env = process.env) {
  return {
    read: (f) => readFileSync(f, "utf8"),
    write: (f, t) => writeFileSync(f, t),
    runTests: () => {
      const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], { encoding: "utf8", env: { ...env, FORCE_COLOR: "0", NO_COLOR: "1", [CHILD_ENV]: "1" } });
      return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
    },
    log: (l) => console.log(l),
  };
}

/** CLI body: refuses inside a test run the runner started (no recursion), else 0 or 1. */
export function main(env, mutants, io) {
  if (env[CHILD_ENV] === "1") throw new Error("guard-mutations refuses to run inside a test run it started");
  return runMutants(mutants, io) === 0 ? 0 : 1;
}

export { MUTANTS };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.env, MUTANTS, nodeIo());
}

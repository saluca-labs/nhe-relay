// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Confirms the tests can fail: removes one guard at a time, runs vitest, and expects at least
// one failing test under `node --test`. Restores every file afterwards, even on error.
// Usage: node tools/guard-mutations.mjs [--only <text>]   (exit 1 if any mutant survives or cannot be applied)

import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const MUTANTS = [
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
  { name: "workspace W6: reuseLeftover accepts wrong entity_id", file: "src/harness/workspace.js", from: '// b. Provably the task own: entity_id matches.\n  if (plan.entity_id !== opts.entity_id)\n    throw new WorkspaceError("workspace belongs to another entity");', to: "// b. Provably the task own: entity_id matches." },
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
  { name: "decision v2: admin-key secret name accepted", file: "src/harness/config.js", from: "if (/ADMIN/i.test(base.secret))\n    fail(`${where}.secret`, \"names an admin-key variable; the relay holds only its relay credential (tzr_...), never the Tiresias admin key\");", to: "" },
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
  { name: "T1.16 A1: supervised call proceeds without approval", file: "src/harness/mcp-server.js", from: 'if (supervised) {', to: 'if (false) {' },
  { name: "T1.16 A2: approval tool binding removed", file: "src/harness/approval-channel.js", from: 'if (typeof apTool !== "object" || apTool === null || apTool.name !== toolName)', to: 'if (false)' },
  { name: "T1.16 A3: approval args binding removed", file: "src/harness/approval-channel.js", from: 'if (apArgsCanon !== callArgsCanon)', to: 'if (false)' },
  { name: "T1.16 A4: approval signature check removed", file: "src/harness/approval-channel.js", from: 'const valid = await hmacVerify(signingKey, msg, sig);', to: 'const valid = true;' },
  { name: "T1.16 A5: deny treated as approve", file: "src/harness/approval-channel.js", from: 'if (decision !== "approve")\n    return { ok: false, reason: "approval_denied" };', to: '' },
  { name: "T1.16 A6: expiry check removed", file: "src/harness/approval-channel.js", from: 'if (ts < nowSec - APPROVAL_TTL_SEC)\n    return { ok: false, reason: "approval_expired" };', to: '' },
  { name: "T1.16 A7: unreachable approval channel proceeds", file: "src/harness/approval-channel.js", from: 'return { ok: false, reason: "approval_channel_unreachable" };', to: 'return { ok: true, approval_id: "apr_deadbeefdeadbeef", reason: "supervised" };' },
  { name: "T1.16 A8: approval entity binding removed", file: "src/harness/approval-channel.js", from: 'if (approval.entity_id !== identity.entityId)\n    return { ok: false, reason: "approval_entity_mismatch" };', to: '' },
  { name: "T1.16 A9: approval not redeemed (replay inside the TTL runs again)", file: "src/harness/mcp-server.js", from: "const redeemed = await redeemApproval(deps, callerApproval);", to: "const redeemed = { ok: true };" },
  { name: "T1.16 A10: a verified deny does not burn its approval id", file: "src/harness/mcp-server.js", from: "const burned = await redeemApproval(deps, callerApproval);", to: "const burned = { ok: true };" },
  { name: "T1.16 A11: no run-once counter store proceeds", file: "src/harness/approval-channel.js", from: 'if (typeof deps?.take !== "function")\n    return { ok: false, reason: "approval_run_once_unavailable" };', to: 'if (typeof deps?.take !== "function")\n    return { ok: true };' },
  { name: "T1.16 A12: run-once counter store unreachable proceeds", file: "src/harness/approval-channel.js", from: '} catch {\n    return { ok: false, reason: "approval_run_once_unavailable" };\n  }\n  if (taken', to: '} catch {\n    return { ok: true };\n  }\n  if (taken' },
  { name: "T1.16 A13: run-once window may split the approval validity span", file: "src/harness/approval-channel.js", from: "if (Math.floor(lo / w) === Math.floor(hi / w))", to: "if (true)" },
  { name: "T1.16 A14: fixed proposal nonce (a retry folds into the old approval id)", file: "src/harness/approval-channel.js", from: "proposal_nonce: proposalNonce()", to: 'proposal_nonce: "0".repeat(32)' },
  { name: "T1.16 A15: Worker entry does not give /mcp the run-once store", file: "src/index.js", from: "take: deps.take,", to: "" },
  { name: "T1.16 A16: signed _approval token left in the forwarded arguments", file: "src/harness/mcp-server.js", from: "delete args._approval;", to: "" },
  { name: "T1.16 A17: relay signed-message format drifts from the golden contract", file: "src/harness/approval-channel.js", from: "kind: APPROVAL_KIND,", to: 'kind: "nhe-relay/approval2",' },
  { name: "T1.16 R1: acting employee binding check removed", file: "src/harness/approval-channel.js", from: 'if (typeof identity.employeeId !== "string" || identity.employeeId.length === 0 || approval.acting_as !== identity.employeeId)', to: "if (false)" },
  { name: "T1.16 R2: acting_as left out of the signed message", file: "src/harness/approval-channel.js", from: "acting_as: actingAs,", to: "" },
  { name: "T1.16 R3: in-memory limiter allowed to redeem approvals", file: "host/local-limiter.js", from: 'this.onceRefusal = this.journalPath ? null : "run_once_not_durable";', to: "this.onceRefusal = null;" },
  { name: "T1.16 R4: redemption not written to the journal", file: "host/local-limiter.js", from: "this.appendLines(lines);", to: "" },
  { name: "T1.16 R5: journal not read back at start", file: "host/local-limiter.js", from: "this.counts.set(rec.k, Math.max(rec.n, this.counts.get(rec.k) ?? 0));", to: "" },
  { name: "T1.16 R6: a second limiter in this process takes a held journal", file: "host/local-limiter.js", from: 'if (heldHere.has(lockPath)) return "run_once_store_locked";', to: "" },
  { name: "T1.16 R7: a lock held by another live process is taken over", file: "host/local-limiter.js", from: 'if (!(Date.now() > rec.expires)) return "run_once_store_locked";', to: "" },
  { name: "T1.16 R13: a lock naming our own pid counts as stale (two containers, both pid 1)", file: "host/local-limiter.js", from: 'if (!(Date.now() > rec.expires)) return "run_once_store_locked";', to: 'if (!(Date.now() > rec.expires) && !seen.includes(`"pid":${process.pid}`)) return "run_once_store_locked";' },
  { name: "T1.16 R14: stale takeover does not check the moved lock is the one judged stale", file: "host/local-limiter.js", from: "if (moved === staleText) {", to: "if (true) {" },
  { name: "T1.16 R15: no lock ownership check before a redemption", file: "host/local-limiter.js", from: 'if (!this.ownsLock()) {\n                this.dropLock();\n                return { ok: false, refused: "run_once_store_locked" };\n            }\n            // The journal is read again', to: "// The journal is read again" },
  { name: "T1.16 R16: journal not re-read (fence not checked) before a redemption", file: "host/local-limiter.js", from: "const before = this.checkFence();", to: "const before = null;" },
  { name: "T1.16 F1: no read-back of the journal after the redemption is written", file: "host/local-limiter.js", from: "const after = this.checkFence(lines);", to: "const after = null;" },
  { name: "T1.16 F2: a new owner's fence is not above the journal's highest", file: "host/local-limiter.js", from: "this.fence = this.journalFence + 1;", to: "this.fence = Math.max(1, this.journalFence);" },
  { name: "T1.16 F3: a journal whose own fence marker is gone is accepted", file: "host/local-limiter.js", from: 'if (this.journalFence !== this.fence) return "run_once_store_unreadable";', to: "" },
  { name: "T1.16 F4: the read-back does not require the record just written", file: "host/local-limiter.js", from: 'for (const line of mustHold) if (!this.journalLines.has(line)) return "run_once_store_unreadable";', to: "" },
  { name: "T1.16 F5: compaction does not check the claimed journal is the one judged", file: "host/local-limiter.js", from: "if (claimed !== judged) {", to: "if (false) {" },
  { name: "T1.16 F6: heartbeat renews a lock that is no longer ours", file: "host/local-limiter.js", from: 'ours = parseLock(readFileSync(claim, "utf8"))?.id === this.id;', to: "ours = true;" },
  { name: "T1.16 F7: a newer fence in the journal is not a refusal", file: "host/local-limiter.js", from: 'if (this.journalFence > this.fence) return "run_once_store_locked";', to: "" },
  { name: "T1.16 R17: heartbeat does not renew the lock lease", file: "host/local-limiter.js", from: "writeSync(fd, this.lockText(), 0);", to: "" },
  { name: "T1.16 D1: compaction temp file not fsynced before the rename", file: "host/local-limiter.js", from: "writeSync(fd, text);\n            this.io.fsync(fd, path);", to: "writeSync(fd, text);" },
  { name: "T1.16 D2: directory not fsynced after the compaction rename", file: "host/local-limiter.js", from: "this.io.fsyncDir(dirname(this.journalPath));\n        unlinkSync(claim);", to: "unlinkSync(claim);" },
  { name: "T1.16 D3: a failed compaction is not a refusal", file: "host/local-limiter.js", from: 'this.compactJournal(cutoff);\n            } catch {\n                this.onceRefusal = "run_once_store_unreadable";', to: "this.compactJournal(cutoff);\n            } catch {\n                void 0;" },
  { name: "T1.16 D4: journal compacted where the directory cannot be fsynced", file: "host/local-limiter.js", from: "&& this.canSyncDir && this.ownsLock()) {", to: "&& this.ownsLock()) {" },
  { name: "T1.16 L1: a lock whose lease cannot be read is taken over", file: "host/local-limiter.js", from: 'if (rec === null) return "run_once_store_locked";', to: 'if (rec === null) { if (!this.takeOverStale(lockPath, seen)) return "run_once_store_locked"; continue; }' },
  { name: "T1.16 L2: a holder whose own recorded lease lapsed still counts as owner", file: "host/local-limiter.js", from: "return rec !== null && rec.id === this.id && rec.expires > Date.now();", to: "return rec !== null && rec.id === this.id;" },
  { name: "T1.16 J1: an absent journal after one existed reads as empty", file: "host/local-limiter.js", from: "if (marker !== null || this.journalId !== null) return false;", to: "" },
  { name: "T1.16 J2: a journal with another id than its .id file is accepted", file: "host/local-limiter.js", from: "if (marker !== null && marker !== id) return false;", to: "" },
  { name: "T1.16 J3: a journal replaced under a running limiter is accepted", file: "host/local-limiter.js", from: "if (this.journalId !== null && this.journalId !== id) return false;", to: "" },
  { name: "T1.16 R18: close() removes a lock another owner holds", file: "host/local-limiter.js", from: "if (this.ownsLock()) {\n                try {\n                    unlinkSync(this.lockPath);", to: "if (true) {\n                try {\n                    unlinkSync(this.lockPath);" },
  { name: "T1.16 R19: a limiter that found the journal held never retries", file: "host/local-limiter.js", from: "this.openJournal();\n        if (once && this.onceRefusal !== null)", to: "void 0;\n        if (once && this.onceRefusal !== null)" },
  { name: "T1.16 R8: concurrent takes not serialized", file: "host/local-limiter.js", from: "const run = this.queue.then(() => this.takeNow(rules));", to: "const run = this.takeNow(rules);" },
  { name: "T1.16 R9: Node host gives the limiter no journal", file: "host/server.js", from: "new LocalLimiter({ journalPath: env.NHE_RELAY_APPROVAL_JOURNAL })", to: "new LocalLimiter()" },
  { name: "T1.16 R10: weak signing key accepted", file: "src/harness/approval-channel.js", from: "if (!signingKeyStrong(signingKey))", to: "if (false)" },
  { name: "T1.16 R11: conformance check accepts a non-idempotent channel", file: "tools/approval-conformance.mjs", from: "id1 !== null && id2 === id1", to: "id1 !== null" },
  { name: "T1.16 R12: conformance check accepts any signing input", file: "tools/approval-conformance.mjs", from: '.digest("hex") === a.signature;', to: '.digest("hex").length === 64;' },
];

// Guard text is matched with any run of whitespace standing for any other, so a reformatted
// line (a guard split over two lines) is still found.
export function pattern(from) {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(esc.replace(/\s+/g, "\\s+"));
}

/** How many times a mutant's `from` occurs in `text` under the tool's own matcher. */
export function countMatches(text, from) {
  return (text.match(new RegExp(pattern(from).source, "g")) ?? []).length;
}

/** The text with the mutant applied (its first match replaced), exactly as the tool writes it. */
export function applyMutant(text, m) {
  return text.replace(pattern(m.from), () => m.to);
}

/**
 * Apply each mutant in turn under `cwd`, run `node --test` there, and restore the file. Returns
 * the number of mutants not killed (a survivor, or a guard text that is not found).
 */
export function runGuard(mutants, { cwd = process.cwd(), log = console.log } = {}) {
  let bad = 0;
  for (const m of mutants) {
    const file = join(cwd, m.file);
    const orig = readFileSync(file, "utf8");
    const re = pattern(m.from);
    if (!re.test(orig)) {
      log(`CANNOT TELL  ${m.name}: guard text not found in ${m.file}`);
      bad++;
      continue;
    }
    try {
      writeFileSync(file, applyMutant(orig, m));
      const env = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" };
      // Run as a top-level test run even when the guard itself runs under node --test.
      delete env.NODE_TEST_CONTEXT;
      const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], { cwd, encoding: "utf8", env });
      const out = (r.stdout ?? "") + (r.stderr ?? "");
      const failed = /^# fail (\d+)/m.exec(out);
      if (r.status !== 0 && failed && Number(failed[1]) > 0) log(`killed       ${m.name}: ${failed[1]} test(s) failed`);
      else {
        log(`SURVIVED     ${m.name} (exit ${r.status})`);
        log(out.split("\n").slice(-12).join("\n"));
        bad++;
      }
    } finally {
      writeFileSync(file, orig);
    }
  }
  return bad;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // --only <text>: run only the mutants whose name contains <text> (e.g. --only "T1.16").
  const oi = process.argv.indexOf("--only");
  const only = oi >= 0 ? process.argv[oi + 1] ?? "" : null;
  const selected = only === null ? MUTANTS : MUTANTS.filter((m) => m.name.includes(only));
  let bad = runGuard(selected);
  if (selected.length === 0) {
    console.log(`no mutant matches --only ${only}`);
    bad++;
  }
  console.log(bad === 0 ? `all ${selected.length} mutants killed` : `${bad} mutant(s) not killed`);
  process.exit(bad === 0 ? 0 : 1);
}

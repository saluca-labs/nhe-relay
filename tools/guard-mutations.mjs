// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Confirms the tests can fail: removes one guard at a time, runs vitest, and expects at least
// one failing test under `node --test`. Restores every file afterwards, even on error.
// Usage: node tools/guard-mutations.mjs [name-filter]   (exit 1 if any mutant survives or cannot be applied)

// The run logic is exported so test/guard-mutations.test.js can drive it on a scratch project.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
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
  { name: "workspace W6: reuseLeftover accepts wrong entity_id", file: "src/harness/workspace.js", from: 'if (plan.entity_id !== opts.entity_id)\n    throw new WorkspaceError("workspace belongs to another entity");', to: "" },
  { name: "workspace W7: reuseLeftover accepts a cleaned workspace", file: "src/harness/workspace.js", from: 'if (plan.status !== STATUS_ACTIVE)\n    throw new WorkspaceError("workspace is not active: already cleaned");', to: "" },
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
  { name: "audit: write runs before its intent receipt is delivered (T1.00)", file: "src/harness/mcp-server.js", from: "if (!isReadTool(toolName)) {\n    const intent", to: "await dispatchTool(toolName, args, env, deps, identity, harness);\n  if (!isReadTool(toolName)) {\n    const intent" },
  { name: "audit: undelivered intent receipt does not refuse the write (T1.00)", file: "src/harness/mcp-server.js", from: 'if (intent.delivery === "failed") {', to: "if (false) {" },
  { name: "audit: previous-hash link dropped (T1.00)", file: "src/harness/audit-chain.js", from: "const draft = { ...turnFields(fields), turn_receipt, seq: this.seq + 1, prev: this.hash };", to: "const draft = { ...turnFields(fields), turn_receipt, seq: this.seq + 1, prev: AUDIT_GENESIS };" },
  { name: "audit: chain entry's turn receipt is not the walkthrough turn receipt (T1.00)", file: "src/harness/audit-chain.js", from: "const turn_receipt = await issueReceipt(key, turnFields(fields));", to: "const turn_receipt = await issueReceipt(key, { ...turnFields(fields), seq: this.seq + 1 });" },
  { name: "audit: verifyChain skips the turn receipt (T1.00)", file: "src/harness/audit-chain.js", from: "if (key !== undefined && !(await checkReceipt(key, turnFields(e), e.turn_receipt)))", to: "if (false)" },
  { name: "audit: head advances on a refused delivery (T1.00)", file: "src/harness/audit-chain.js", from: "if (delivered) {", to: "if (true) {" },
  { name: "audit: /v1/audit/head route unwired (T1.00)", file: "src/index.js", from: 'if (url.pathname === "/v1/audit/head" && request.method === "GET") {', to: "if (false) {" },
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
];

// Guard text is matched with any run of whitespace standing for any other, so a reformatted
// line (a guard split over two lines) is still found.
export function pattern(from) {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(esc.replace(/\s+/g, "\\s+"));
}

/** Runs `node --test` in `root`. NODE_TEST_CONTEXT is dropped so a run started from inside a test still reports TAP. */
export function runTests(root) {
  const env = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], { cwd: root, encoding: "utf8", env });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

/** The number of failed tests in a run that exited non-zero; 0 for a clean exit or no TAP summary. */
export function killedBy(status, out) {
  const failed = /^# fail (\d+)/m.exec(out);
  return status !== 0 && failed ? Number(failed[1]) : 0;
}

/** The last 12 lines of a run's output, shown under a survivor. */
export function tail(out) {
  return out.split("\n").slice(-12).join("\n");
}

/**
 * Applies each selected mutant to its file under `root`, runs the tests, and restores the file.
 * An optional `only` keeps the mutants whose name contains it (e.g. "T1.00").
 * Returns the exit code: 0 when every selected mutant was killed, 1 otherwise.
 */
export function runGuards(mutants, only, root, log = console.log) {
  const selected = only ? mutants.filter((m) => m.name.includes(only)) : mutants;
  if (selected.length === 0) {
    log(`no mutant name contains ${only}`);
    return 1;
  }
  let bad = 0;
  for (const m of selected) {
    const path = join(root, m.file);
    const orig = readFileSync(path, "utf8");
    const re = pattern(m.from);
    if (!re.test(orig)) {
      log(`CANNOT TELL  ${m.name}: guard text not found in ${m.file}`);
      bad++;
      continue;
    }
    try {
      writeFileSync(path, orig.replace(re, () => m.to));
      const r = runTests(root);
      const failed = killedBy(r.status, r.out);
      if (failed > 0) log(`killed       ${m.name}: ${failed} test(s) failed`);
      else {
        log(`SURVIVED     ${m.name} (exit ${r.status})`);
        log(tail(r.out));
        bad++;
      }
    } finally {
      writeFileSync(path, orig);
    }
  }
  log(bad === 0 ? `all ${selected.length} mutants killed` : `${bad} mutant(s) not killed`);
  return bad === 0 ? 0 : 1;
}

// Run only as the entry point, so the tests can import the logic. argv[1] is compared as a file
// URL (see host/server.js for why a string join fails on Windows).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(runGuards(MUTANTS, process.argv[2], process.cwd()));
}

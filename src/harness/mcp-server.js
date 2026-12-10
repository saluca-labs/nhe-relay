// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// The relay as an MCP server (Streamable HTTP transport, JSON-RPC 2.0 over POST).
// Harnesses (Claude Code, OpenCode, Codex, Cursor) connect here, authenticate with a bearer
// token from /v1/login, and call tools that broker soul-svc, Asphodel knowledge and Tiresias.
//
// Every tools/call is:
//   1. Authenticated: the bearer token resolves to an employee and entity identity.
//   2. Policy-checked: Tiresias decides allow or deny before the backend is called.
//   3. Grant-checked: the employee's grants must authorise the requested tool.
//   4. Receipted: the relay issues a chained receipt (HMAC over the call), per D20.
//
// Methods: initialize, notifications/initialized, tools/list, tools/call.

import { issueToken, verifyToken, extractBearer } from "./login.js";
import { TOOLS, findTool, PROTOCOL_VERSION, SOUL_LOCAL, soulCallParams } from "./tools.js";
import { findEmployee } from "./config.js";
import { hasGrant } from "./grants.js";
import { decide } from "./tiresias-decision.js";
import { issueReceipt } from "../chain.js";
import { createWalkthrough, verifyWalkthrough, turnReceiptFields, isLocalSoulUrl, walkthroughStoreParams } from "./walkthrough.js";
import { createPlan, revisePlan, proposalCards } from "./plan.js";
import { createWorkspace, reuseLeftover, cleanWorkspace } from "./workspace.js";
import { createProposal, verifyApproval, redeemApproval, APPROVAL_CONTRACT } from "./approval-channel.js";

const SERVER_INFO = { name: "nhe-relay", version: "0.1.0" };
const SERVER_CAPS = { tools: { listChanged: false } };

/**
 * The only incoming header the MCP route needs: the employee's bearer, read here to verify it
 * locally. It is returned as a plain object holding that one header and nothing else, so the
 * incoming request's Cookie, X-* credential headers and the like never travel further, and
 * the employee's bearer is never forwarded upstream (the relay authenticates upstream with its
 * own credential). An explicit allowlist of one, not a copy of the request's headers.
 * @param {Headers | undefined} incoming
 * @param {string} [name]
 */
export function authOnlyHeaders(incoming, name = "authorization") {
  const value = incoming?.get?.(name);
  return value ? { [name]: value } : {};
}

/**
 * Handle POST /v1/login.
 * Body: { employee_id, credential }
 * The credential is the value of the env var named in the employee config entry.
 * Returns: { token, entity_id, exp } or { error: reason }.
 */
export async function handleLogin(body, env, deps) {
  const harness = deps.harness;
  if (!harness || !harness.enabled)
    return { status: 503, body: { error: "harness_disabled" } };

  if (typeof body !== "object" || body === null)
    return { status: 400, body: { error: "body_type" } };

  const empId = body.employee_id;
  const credential = body.credential;
  if (typeof empId !== "string" || typeof credential !== "string")
    return { status: 400, body: { error: "credentials" } };

  const emp = findEmployee(harness, empId);
  if (!emp)
    return { status: 403, body: { error: "unknown_employee" } };

  const expected = env[emp.credential];
  if (typeof expected !== "string" || expected.length === 0)
    return { status: 503, body: { error: "credential_not_configured" } };

  if (credential !== expected)
    return { status: 403, body: { error: "invalid_credential" } };

  const { token, exp } = await issueToken(env.RELAY_HMAC_KEY, {
    employeeId: emp.id,
    entityId: emp.entityId,
    ttlSec: harness.tokenTtlSec,
    now: deps.now ? deps.now() : undefined
  });

  return { status: 200, body: { token, entity_id: emp.entityId, exp } };
}

/**
 * Handle POST /mcp (Streamable HTTP transport).
 * The request is a JSON-RPC 2.0 message. The Authorization header carries the bearer token
 * for all methods except initialize (which is unauthenticated, per the MCP spec).
 *
 * Returns a JSON-RPC response object, or a { status, body } error envelope.
 */
export async function handleMcp(request, env, deps) {
  const harness = deps.harness;
  if (!harness || !harness.enabled)
    return { status: 503, body: { jsonrpc: "2.0", error: { code: -32600, message: "harness_disabled" } } };

  let rpc;
  try {
    rpc = typeof request === "string" ? JSON.parse(request) : request;
  } catch {
    return { status: 400, body: { jsonrpc: "2.0", error: { code: -32700, message: "parse_error" } } };
  }

  if (typeof rpc !== "object" || rpc === null || rpc.jsonrpc !== "2.0")
    return { status: 400, body: { jsonrpc: "2.0", error: { code: -32600, message: "invalid_request" } } };

  const id = rpc.id;
  const method = rpc.method;

  // notifications have no id and get a 202
  if (id === undefined || id === null) {
    if (method === "notifications/initialized")
      return { status: 202, body: null };
    return { status: 400, body: { jsonrpc: "2.0", error: { code: -32600, message: "notifications must omit id" } } };
  }

  // initialize is unauthenticated (the client has no token yet)
  if (method === "initialize") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: SERVER_CAPS,
          serverInfo: SERVER_INFO
        }
      }
    };
  }

  // all other methods require a valid bearer token
  const authHeader = deps.authHeader ?? "authorization";
  const token = extractBearer(deps.headers?.get?.(authHeader) ?? deps.headers?.[authHeader] ?? "");
  const identity = token ? await verifyToken(env.RELAY_HMAC_KEY, token, deps.now ? deps.now() : undefined) : null;
  if (!identity)
    return { status: 401, body: { jsonrpc: "2.0", id, error: { code: -32001, message: "unauthorized" } } };

  if (method === "tools/list") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          tools: TOOLS.map(t => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema
          }))
        }
      }
    };
  }

  if (method === "tools/call") {
    return await handleToolCall(rpc, env, deps, identity, harness);
  }

  return { status: 200, body: { jsonrpc: "2.0", id, error: { code: -32601, message: "method_not_found" } } };
}

/**
 * Handle soul.workspace_create, soul.workspace_reuse and soul.workspace_clean locally
 * (D21 item 6). The workspace lifecycle is sealed into the relay own chain, like the
 * walkthrough and the plan. The relay stores nothing; the caller holds each sealed revision.
 * Cleaning needs a verified walkthrough for the same task (D21 item 1).
 */
async function handleWorkspace(toolName, args, env, identity) {
  const hmacKey = env.RELAY_HMAC_KEY;
  if (typeof hmacKey !== "string" || hmacKey.length === 0)
    throw new Error("RELAY_HMAC_KEY not configured");

  if (toolName === "soul.workspace_create") {
    const { plan, receipt } = await createWorkspace(hmacKey, {
      employee_id: identity.employeeId,
      entity_id: identity.entityId,
      task_id: args.task_id,
      repo: args.repo,
      branch: args.branch,
      path: args.path
    });
    return {
      structuredContent: { workspace: plan, receipt },
      content: [{ type: "text", text: JSON.stringify({ workspace: plan, receipt }) }]
    };
  }

  if (toolName === "soul.workspace_reuse") {
    if (args.workspace?.entity_id !== identity.entityId)
      throw new Error("workspace belongs to another entity");
    const { plan, receipt } = await reuseLeftover(hmacKey, args.workspace, args.receipt, {
      entity_id: identity.entityId,
      task_id: args.task_id,
      unpushed_commits: args.unpushed_commits,
      uncommitted_changes: args.uncommitted_changes
    });
    return {
      structuredContent: { workspace: plan, receipt },
      content: [{ type: "text", text: JSON.stringify({ workspace: plan, receipt }) }]
    };
  }

  if (toolName === "soul.workspace_clean") {
    if (args.workspace?.entity_id !== identity.entityId)
      throw new Error("workspace belongs to another entity");
    // Every task ends with a walkthrough (D21 item 1): the workspace of a task is not cleaned
    // (the task is not closed) until a sealed walkthrough for that same task and entity is
    // shown and verifies. Any outcome closes it, no_evidence included; only done means done.
    const w = args.walkthrough;
    if (typeof w !== "object" || w === null)
      throw new Error("a sealed walkthrough for this task is required to clean its workspace");
    if (w.entity_id !== identity.entityId || w.task_id !== args.workspace?.task_id)
      throw new Error("the walkthrough is for another task or entity");
    if (!(await verifyWalkthrough(hmacKey, w, args.walkthrough_receipt)))
      throw new Error("the walkthrough does not verify");
    const { plan, receipt } = await cleanWorkspace(hmacKey, args.workspace, args.receipt, {
      entity_id: identity.entityId
    });
    return {
      structuredContent: { workspace: plan, receipt },
      content: [{ type: "text", text: JSON.stringify({ workspace: plan, receipt }) }]
    };
  }

  throw new Error("unknown workspace tool: " + toolName);
}

/**
 * Dispatch a tools/call to the right backend, after a Tiresias policy check and with a receipt.
 */
async function handleToolCall(rpc, env, deps, identity, harness) {
  const id = rpc.id;
  const params = rpc.params;
  if (typeof params !== "object" || params === null) {
    return { status: 200, body: { jsonrpc: "2.0", id, error: { code: -32602, message: "invalid_params" } } };
  }
  const toolName = params.name;
  const rawArgs = params.arguments ?? {};
  // A caller may bring a signed _approval from an earlier proposal. It is taken out of the
  // arguments here, before anything else sees them: Tiresias, the approval channel and the
  // backend only ever see the real tool arguments, never the token.
  const hasApproval = typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs) && Object.hasOwn(rawArgs, "_approval");
  const callerApproval = hasApproval ? rawArgs._approval : undefined;
  let args = rawArgs;
  if (hasApproval) {
    args = { ...rawArgs };
    delete args._approval;
  }
  const tool = findTool(toolName);
  if (!tool) {
    return { status: 200, body: { jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool: ${toolName}` } } };
  }

  // 1. Policy check: Tiresias decides before the backend is called (tiresias.enterprise.decision/v2).
  const policyDecision = await decide(deps, harness, identity, toolName, args);
  if (policyDecision.action !== "proceed") {
    const supervised = policyDecision.action === "request_approval";

    if (supervised) {
      // The caller may bring a signed _approval from a previous proposal. If present, verify it
      // and proceed only when it is a valid approval for THIS exact tool and arguments, redeemed
      // here for the first time. If absent, create a proposal at the approval channel and return
      // the pending id; the call does not run.
      if (hasApproval) {
        const cleanArgs = args;
        let verified = await verifyApproval(env, harness, identity, toolName, cleanArgs, callerApproval, deps.now ? deps.now() : Date.now());
        if (!verified.ok && verified.reason === "approval_denied") {
          // A verified deny burns its approval id: nothing can later run under that id.
          const burned = await redeemApproval(deps, callerApproval);
          if (!burned.ok && burned.reason !== "approval_already_used") verified = { ok: false, reason: `approval_denied, ${burned.reason}` };
        }
        if (verified.ok) {
          // The approval is valid and bound to this call. Grant check, then redeem (run once),
          // then dispatch with the clean arguments, so the backend never sees _approval.
          const emp = findEmployee(harness, identity.employeeId);
          if (!emp || !hasGrant(emp.grants, toolName)) {
            const meta = await receiptFor(env, deps, identity, toolName, "denied");
            return {
              status: 200,
              body: {
                jsonrpc: "2.0", id,
                result: { isError: true, content: [{ type: "text", text: "Grant denied: employee lacks grant for " + toolName }], _meta: meta }
              }
            };
          }
          // Run once: the first redemption of this approval id wins; a replay of the same signed
          // approval, or a counter store that cannot answer, is refused and the call is not run.
          const redeemed = await redeemApproval(deps, callerApproval);
          if (!redeemed.ok) {
            const meta = await receiptFor(env, deps, identity, toolName, "denied");
            return {
              status: 200,
              body: {
                jsonrpc: "2.0", id,
                result: { isError: true, content: [{ type: "text", text: `Approval not valid: ${redeemed.reason}. The call was not run.` }], _meta: meta }
              }
            };
          }
          let approvedResult;
          try {
            approvedResult = await dispatchTool(toolName, cleanArgs, env, deps, identity, harness);
          } catch (e) {
            const meta = await receiptFor(env, deps, identity, toolName, "error");
            return {
              status: 200,
              body: {
                jsonrpc: "2.0", id,
                result: { isError: true, content: [{ type: "text", text: `Backend error: ${e instanceof Error ? e.message : "unknown"}` }], _meta: meta }
              }
            };
          }
          const okMeta = await receiptFor(env, deps, identity, toolName, "ok");
          if (approvedResult.structuredContent) {
            return {
              status: 200,
              body: { jsonrpc: "2.0", id, result: { isError: false, content: [{ type: "text", text: JSON.stringify(approvedResult.structuredContent) }], structuredContent: approvedResult.structuredContent, _meta: okMeta } }
            };
          }
          return {
            status: 200,
            body: { jsonrpc: "2.0", id, result: { isError: false, content: approvedResult.content ?? [{ type: "text", text: JSON.stringify(approvedResult) }], _meta: okMeta } }
          };
        }
        // The approval is invalid, denied or expired. Refuse; a retry with no _approval creates a
        // new proposal with a new approval id.
        const meta = await receiptFor(env, deps, identity, toolName, "denied");
        return {
          status: 200,
          body: {
            jsonrpc: "2.0", id,
            result: { isError: true, content: [{ type: "text", text: `Approval not valid: ${verified.reason}. The call was not run.` }], _meta: meta }
          }
        };
      }

      // No _approval: create a proposal at the approval channel. The call does not run.
      const proposal = await createProposal(deps, harness, identity, toolName, args);
      if (!proposal.ok) {
        const meta = await receiptFor(env, deps, identity, toolName, "denied");
        return {
          status: 200,
          body: {
            jsonrpc: "2.0", id,
            result: { isError: true, content: [{ type: "text", text: `Approval required but the approval channel is unavailable: ${proposal.reason}. The call was not run.` }], _meta: meta }
          }
        };
      }
      const pendingMeta = await receiptFor(env, deps, identity, toolName, "supervised");
      return {
        status: 200,
        body: {
          jsonrpc: "2.0", id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Approval required: ${policyDecision.reason}. The call was not run. Pending approval id: ${proposal.approval_id} (${APPROVAL_CONTRACT})` }],
            _meta: { ...pendingMeta, approval_id: proposal.approval_id }
          }
        }
      };
    }

    // Deny: the call does not run, no proposal is created.
    const meta = await receiptFor(env, deps, identity, toolName, "denied");
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Policy denied: ${policyDecision.reason}` }],
          _meta: meta
        }
      }
    };
  }

  // 1b. Grant check: the employee's grants must authorise this tool.
  const emp = findEmployee(harness, identity.employeeId);
  if (!emp || !hasGrant(emp.grants, toolName)) {
    const meta = await receiptFor(env, deps, identity, toolName, "denied");
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: "Grant denied: employee lacks grant for " + toolName }],
          _meta: meta
        }
      }
    };
  }

  // 2. Dispatch to the backend.
  let result;
  try {
    result = await dispatchTool(toolName, args, env, deps, identity, harness);
  } catch (e) {
    const meta = await receiptFor(env, deps, identity, toolName, "error");
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Backend error: ${e instanceof Error ? e.message : "unknown"}` }],
          _meta: meta
        }
      }
    };
  }

  // A backend that answers isError (soul-svc's "unknown tool", its foreign-identity refusal) is an
  // error turn, not a success: it is passed on as isError and receipted as "error".
  if (result.isError === true) {
    const meta = await receiptFor(env, deps, identity, toolName, "error");
    return {
      status: 200,
      body: { jsonrpc: "2.0", id, result: { isError: true, content: result.content ?? [], _meta: meta } }
    };
  }

  // 3. Receipt: every turn is receipted (D20).
  const meta = await receiptFor(env, deps, identity, toolName, "ok");

  if (result.structuredContent) {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          isError: false,
          content: [{ type: "text", text: JSON.stringify(result.structuredContent) }],
          structuredContent: result.structuredContent,
          _meta: meta
        }
      }
    };
  }

  return {
    status: 200,
    body: {
      jsonrpc: "2.0",
      id,
      result: {
        isError: false,
        content: result.content ?? [{ type: "text", text: JSON.stringify(result) }],
        _meta: meta
      }
    }
  };
}

/**
 * Issue a receipt for a tool call. The receipt is an HMAC over the tool name, the entity id,
 * the outcome and the time, so it is verifiable without storing content. Returns the _meta
 * block: { receipt, turn: { tool, outcome, ts, receipt } }.
 */
async function receiptFor(env, deps, identity, toolName, outcome) {
  const key = env.RELAY_HMAC_KEY;
  const ts = Math.floor((deps.now ? deps.now() : Date.now()) / 1000);
  // The same fields walkthrough.js verifies a turn receipt against (turnReceiptFields), so a
  // receipt handed back here can later be cited as attested evidence in a walkthrough.
  const receipt = await issueReceipt(key, await turnReceiptFields(key, identity.entityId, { tool: toolName, outcome, ts }));
  // `turn` is what a harness cites in soul.walkthrough turn_receipts, verbatim.
  return { receipt, turn: { tool: toolName, outcome, ts, receipt } };
}


/**
 * Handle soul.walkthrough (D21 item 1). The relay seals the artifact (walkthrough.js: every
 * turn receipt re-verified, hashed into the task's turn chain, digest and receipt), then
 * stores it in the configured soul-svc with soul_memory_write before it answers. The store
 * goes to a LOCAL soul-svc only (isLocalSoulUrl, the sovereignty rule); a soul-svc that is not
 * local, or a write that fails, fails the call, so no walkthrough is reported that was not
 * stored. Identity comes from the bearer token, never from the arguments.
 *
 * With no attested evidence the outcome is "no_evidence", which is never done.
 */
async function handleWalkthrough(args, env, deps, identity, harness) {
  const hmacKey = env.RELAY_HMAC_KEY;
  if (typeof hmacKey !== "string" || hmacKey.length === 0)
    throw new Error("RELAY_HMAC_KEY not configured");
  const cfg = harness.soul;
  if (!cfg) throw new Error("soul backend not configured");
  if (!isLocalSoulUrl(cfg.url))
    throw new Error("walkthrough not stored: soul-svc is not local (sovereignty rule)");

  const { artifact, receipt } = await createWalkthrough(hmacKey, {
    employeeId: identity.employeeId,
    entityId: identity.entityId,
    task_id: args.task_id,
    summary: args.summary,
    files_touched: args.files_touched,
    command_output: args.command_output,
    screenshots: args.screenshots,
    turn_receipts: args.turn_receipts,
    requested_outcome: args.requested_outcome,
    ts: Math.floor((deps.now ? deps.now() : Date.now()) / 1000)
  });

  const params = walkthroughStoreParams(args.session_id, artifact, receipt);
  const stored = await soulCall(cfg, env, params, deps.fetcher);
  if (stored.isError === true)
    throw new Error("walkthrough not stored: soul-svc refused the write");

  const out = { artifact, receipt, stored: { backend: "soul-svc", tool: params.name, session_id: params.arguments.session_id } };
  return {
    structuredContent: out,
    content: [{ type: "text", text: JSON.stringify(out) }]
  };
}

/**
 * Handle soul.plan_post and soul.plan_revise locally (D21 item 2). The agent identity comes
 * from the bearer token, never from the arguments, so an agent can only post or revise as
 * itself. The relay stores nothing; the caller keeps each sealed revision and receipt.
 */
async function handlePlan(toolName, args, env, identity) {
  const hmacKey = env.RELAY_HMAC_KEY;
  if (typeof hmacKey !== "string" || hmacKey.length === 0)
    throw new Error("RELAY_HMAC_KEY not configured");

  let sealed;
  if (toolName === "soul.plan_post") {
    sealed = await createPlan(hmacKey, {
      employeeId: identity.employeeId,
      entityId: identity.entityId,
      task_id: args.task_id,
      summary: args.summary,
      steps: args.steps
    });
  } else {
    if (args.plan?.entity_id !== identity.entityId)
      throw new Error("plan belongs to another entity");
    sealed = await revisePlan(hmacKey, args.plan, args.receipt, {
      entityId: identity.entityId,
      summary: args.summary,
      steps: args.steps,
      answers: args.answers
    });
  }

  const out = { plan: sealed.plan, receipt: sealed.receipt, proposals: proposalCards(sealed.plan) };
  return {
    structuredContent: out,
    content: [{ type: "text", text: JSON.stringify(out) }]
  };
}

/**
 * Dispatch a tool call to the configured backend. Each backend is reached over HTTP.
 * The relay proxies to soul-svc (its MCP endpoint) or Asphodel (its MCP endpoint).
 * For tiresias.policy_check, the relay calls the Tiresias policy API directly.
 */
async function dispatchTool(toolName, args, env, deps, identity, harness) {
  // The soul.* tools in SOUL_LOCAL (tools.js) are handled inside the relay and never
  // forwarded to soul-svc: soul-svc has no such tools (contracts/soul-mcp/tools.json).
  //  - soul.walkthrough: the relay seals the artifact into the task turn chain, then stores
  //    it in the local soul-svc through soul_memory_write (handleWalkthrough).
  //  - soul.plan_post, soul.plan_revise: the plan is sealed into the relay's own chain.
  //    Comment and Proceed are not harness tools.
  //  - soul.workspace_*: the workspace lifecycle is sealed into the relay's own chain.
  // A name in SOUL_LOCAL without a local handler fails closed; it is never forwarded.
  if (SOUL_LOCAL.includes(toolName)) {
    if (toolName === "soul.walkthrough") return await handleWalkthrough(args, env, deps, identity, harness);
    if (toolName === "soul.plan_post" || toolName === "soul.plan_revise") {
      return await handlePlan(toolName, args, env, identity);
    }
    if (toolName.startsWith("soul.workspace_")) return await handleWorkspace(toolName, args, env, identity);
    throw new Error(`no local handler for ${toolName}`);
  }
  if (toolName.startsWith("soul.")) {
    return await callSoulBackend(toolName, args, env, deps, identity, harness);
  }
  if (toolName.startsWith("knowledge.")) {
    return await callKnowledgeBackend(toolName, args, env, deps, identity, harness);
  }
  if (toolName === "tiresias.policy_check") {
    return await callTiresiasDirect(args, env, deps, identity, harness);
  }
  throw new Error(`no dispatcher for ${toolName}`);
}

// The soul-svc contract (pinned in contracts/soul-mcp/tools.json from soul-svc mcp_server.py):
//  - tool names are soul_session_init, soul_memory_search and so on; soulCallParams maps each
//    forwarded relay tool to one of them explicitly.
//  - the MCP server is mounted at /mcp/sse with the SSE transport, and only when soul-svc runs
//    with SOUL_MCP_EXPECTED_AGENT_ID set. One soul-svc instance serves exactly ONE agent: the
//    relay's bearer must resolve to that agent or soul-svc refuses every call. The relay does
//    not send entity_id or employee_id: soul-svc does not read them, and identity is fixed by
//    the instance, not by an argument.
async function callSoulBackend(toolName, args, env, deps, identity, harness) {
  const cfg = harness.soul;
  if (!cfg) throw new Error("soul backend not configured");
  return soulCall(cfg, env, soulCallParams(toolName, args), deps.fetcher);
}

/** One soul-svc tools/call with the relay credential, over the configured transport. */
async function soulCall(cfg, env, params, fetcher) {
  const auth = {};
  const key = env[cfg.secret];
  if (key) auth.authorization = `Bearer ${key}`;
  const msg = cfg.transport === "sse"
    ? await soulSseCall(cfg, auth, params, fetcher)
    : await soulHttpCall(cfg, auth, params, fetcher);
  return soulResult(msg);
}

/** MCP over a single JSON-RPC POST (streamable HTTP): the reply is JSON or one SSE data line. */
async function soulHttpCall(cfg, auth, params, fetcher) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...auth };
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params };
  const resp = await fetcher(cfg.url, {
    method: "POST",
    headers,
    body: JSON.stringify(rpc),
    signal: AbortSignal.timeout(cfg.timeoutMs)
  });
  const text = await resp.text();
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    // try SSE
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        try { msg = JSON.parse(line.slice(5).trim()); } catch { /* skip */ }
      }
    }
  }
  return msg;
}

/**
 * Parse a text/event-stream body into events. Yields { event, data } per blank-line-terminated
 * block; `event` defaults to "message" and multi-line data is joined with "\n".
 * @param {ReadableStream<Uint8Array>} body
 */
export async function* sseEvents(body) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      // Hold a trailing CR: it may be the first half of a CRLF split across chunks.
      const hold = buf.endsWith("\r") ? 1 : 0;
      const norm = buf.slice(0, buf.length - hold).replace(/\r\n?/g, "\n");
      const blocks = norm.split("\n\n");
      buf = blocks.pop() + buf.slice(buf.length - hold);
      for (const block of blocks) {
        let event = "message";
        const data = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        if (data.length) yield { event, data: data.join("\n") };
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * MCP over the SSE transport, which is what soul-svc mounts (mcp.server.sse.SseServerTransport):
 * open the event stream with GET, read the `endpoint` event, POST initialize, wait for its
 * answer on the stream, POST notifications/initialized, POST tools/call and wait for its answer.
 * The endpoint must be on the same origin as the configured url, so the relay's bearer never
 * goes to a host the configuration did not name. Any failure throws (fails closed).
 */
async function soulSseCall(cfg, auth, params, fetcher) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), cfg.timeoutMs);
  const aborted = new Promise((_, reject) => ctl.signal.addEventListener("abort", () => reject(new Error("soul MCP timed out"))));
  aborted.catch(() => {});
  let events;
  try {
    const stream = await Promise.race([
      fetcher(cfg.url, { method: "GET", headers: { accept: "text/event-stream", ...auth }, signal: ctl.signal }),
      aborted
    ]);
    if (!stream.ok || !stream.body) throw new Error(`soul MCP stream refused: HTTP ${stream.status}`);
    events = sseEvents(stream.body);
    const next = () => Promise.race([events.next(), aborted]);

    const first = await next();
    if (first.done || first.value.event !== "endpoint") throw new Error("soul MCP stream sent no endpoint");
    const endpoint = new URL(first.value.data, cfg.url);
    if (endpoint.origin !== new URL(cfg.url).origin) throw new Error("soul MCP endpoint is on another origin");

    const post = async (message) => {
      const r = await fetcher(endpoint.href, {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify(message),
        signal: ctl.signal
      });
      if (!r.ok) throw new Error(`soul MCP message refused: HTTP ${r.status}`);
    };
    const answer = async (id) => {
      for (;;) {
        const n = await next();
        if (n.done) throw new Error("soul MCP stream closed before the answer");
        if (n.value.event !== "message") continue;
        let m;
        try { m = JSON.parse(n.value.data); } catch { continue; }
        if (m && m.id === id) return m;
      }
    };

    await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: SERVER_INFO } });
    const init = await answer(1);
    if (init.error) throw new Error(init.error.message ?? "soul MCP initialize failed");
    await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params });
    return await answer(2);
  } finally {
    clearTimeout(timer);
    ctl.abort();
    // Not awaited: a read still pending on a stalled stream must not hold the call open.
    if (events) events.return(undefined).catch(() => {});
  }
}

function soulResult(msg) {
  if (!msg || msg.error)
    throw new Error(msg?.error?.message ?? "soul backend error");

  const r = msg.result;
  if (r?.isError === true)
    return { isError: true, content: r.content };

  // Extract structured content if present, otherwise pass through text content.
  if (r?.structuredContent)
    return { structuredContent: r.structuredContent, content: r.content };
  return { content: r?.content ?? [{ type: "text", text: JSON.stringify(r ?? {}) }] };
}

async function callKnowledgeBackend(toolName, args, env, deps, identity, harness) {
  const cfg = harness.knowledge;
  if (!cfg) throw new Error("knowledge backend not configured");
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const key = env[cfg.secret];
  if (key) headers.authorization = `Bearer ${key}`;

  // Map to the Asphodel MCP tool: recall or ask.
  const knowledgeTool = toolName.replace("knowledge.", "");
  const kArgs = { ...args, entity_id: identity.entityId };
  if (args.k === undefined) kArgs.k = cfg.k;

  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: knowledgeTool, arguments: kArgs } };
  const resp = await deps.fetcher(cfg.url, {
    method: "POST",
    headers,
    body: JSON.stringify(rpc),
    signal: AbortSignal.timeout(cfg.timeoutMs)
  });
  const text = await resp.text();
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        try { msg = JSON.parse(line.slice(5).trim()); } catch { /* skip */ }
      }
    }
  }
  if (!msg || msg.error)
    throw new Error(msg?.error?.message ?? "knowledge backend error");

  const r = msg.result;
  if (r?.structuredContent) {
    const passages = r.structuredContent.passages ?? r.structuredContent.results ?? [];
    return { structuredContent: { passages }, content: r.content };
  }
  return { content: r?.content ?? [{ type: "text", text: "No passages found." }] };
}

async function callTiresiasDirect(args, env, deps, identity, harness) {
  // A what-if check through the same contract call; nothing is executed. handleToolCall has
  // already refused when Tiresias is unconfigured, and decide() refuses again here.
  const d = await decide(deps, harness, identity, `policy_check.${String(args.intent ?? "unknown")}`, { intent: args.intent, ...(args.model !== undefined ? { model: args.model } : {}) });
  const out = { decision: d.action === "proceed" ? "allow" : d.action === "request_approval" ? "supervised" : "deny", reason: d.reason };
  return { structuredContent: out, content: [{ type: "text", text: JSON.stringify(out) }] };
}

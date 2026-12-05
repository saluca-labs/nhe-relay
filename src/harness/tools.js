// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// The MCP tool catalog the relay exposes to harnesses (Claude Code, OpenCode, Codex, Cursor).
// Each tool brokers one backend: soul-svc, Asphodel knowledge, or Tiresias policy.
// Every tool call is authenticated (bearer token from /v1/login), policy-checked by Tiresias,
// and receipted (the relay issues a chained receipt for every call, per D20).

/**
 * @typedef {object} McpTool
 * @property {string} name
 * @property {string} description
 * @property {object} inputSchema JSON Schema for the tool arguments
 * @property {(args: object, ctx: ToolContext) => Promise<McpToolResult>} call
 */

/**
 * @typedef {object} ToolContext
 * @property {string} employeeId
 * @property {string} entityId
 * @property {object} env
 * @property {function} fetcher
 * @property {function} log
 * @property {object} harnessConfig
 * @property {function} issueReceipt
 * @property {function} policyCheck
 */

/**
 * @typedef {object} McpToolResult
 * @property {boolean} isError
 * @property {Array<{type: string, text: string}>} content
 * @property {object} [structuredContent]
 */

export const PROTOCOL_VERSION = "2025-06-18";

/**
 * The tool catalog. Names are prefixed by backend: soul.*, knowledge.*, tiresias.*.
 * The harness sees these via tools/list and calls them via tools/call.
 */
export const TOOLS = [
  {
    name: "soul.session_init",
    description: "Initialize a soul session for the employee agent: loads memories, global state and summary into a session payload.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "The session id the harness chose for this session" },
        persona: { type: "string", description: "The persona id for this entity" }
      },
      required: ["session_id"]
    }
  },
  {
    name: "soul.memory_search",
    description: "Search the entity personal memory partition. Returns passages ranked by relevance.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural-language search query" },
        k: { type: "integer", description: "Max results (1-10)", minimum: 1, maximum: 10 },
        session_id: { type: "string", description: "Optional: restrict to one session" }
      },
      required: ["query"]
    }
  },
  {
    name: "soul.memory_write",
    description: "Write a memory to the entity personal partition. The content is encrypted at rest by soul-svc.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "The session id from soul.session_init" },
        content: { type: "string", description: "The memory content to persist" },
        topics: { type: "array", items: { type: "string" }, description: "Topic tags for routing" }
      },
      required: ["session_id", "content"]
    }
  },
  {
    name: "soul.identity",
    description: "Return the entity identity: id, label, scopes, and anchor count.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "soul.walkthrough",
    description: "End a task with a walkthrough artifact (D21 item 1). Evidence is the turn receipts of this task: cite each tools/call result's _meta.turn ({tool, outcome, ts, receipt}) verbatim; the relay re-verifies every one and refuses the walkthrough if any does not verify. Files touched, command output and screenshots (name and SHA-256) are recorded as claims but never count as evidence on their own. The relay hashes the turns into the task's turn chain, seals the artifact and stores it in the local soul-svc before answering. With no attested evidence the outcome is no_evidence, never done; done needs at least one turn with outcome ok. soul.workspace_clean needs this artifact.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "The task identifier, e.g. T3.05" },
        session_id: { type: "string", description: "The soul session the artifact is stored under (from soul.session_init)" },
        summary: { type: "string", description: "A summary of what was done" },
        turn_receipts: {
          type: "array",
          description: "The _meta.turn of each tools/call in this task, in time order",
          items: {
            type: "object",
            properties: {
              tool: { type: "string" },
              outcome: { type: "string" },
              ts: { type: "integer" },
              receipt: { type: "string" }
            },
            required: ["tool", "outcome", "ts", "receipt"]
          }
        },
        files_touched: { type: "array", items: { type: "string" }, description: "Claim: paths of files modified or created" },
        command_output: { type: "string", description: "Claim: test or build output" },
        screenshots: {
          type: "array",
          description: "Claim: screenshots by name and SHA-256 of the image bytes",
          items: { type: "object", properties: { name: { type: "string" }, sha256: { type: "string" } }, required: ["name", "sha256"] }
        },
        requested_outcome: { type: "string", description: "done, blocked or no_evidence. Forced to no_evidence without attested evidence." }
      },
      required: ["task_id", "session_id", "summary"]
    }
  },
  {
    name: "soul.plan_post",
    description: "Post a plan before work starts (D21 item 2). The employee comments on it inline and presses Proceed through the approval surface. Each step names an action; gated actions (send, publish, schedule, deploy, push, merge, delete, pay, file, submit, external_write, queued_action) become proposals, a decision card each, and are listed up front. An unmapped action is refused. Proceed releases only the ungated steps.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "The task identifier, e.g. T3.07" },
        summary: { type: "string", description: "What the plan sets out to do" },
        steps: {
          type: "array",
          description: "The planned steps, in order",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Step id, 1-32 of A-Z a-z 0-9 _ -" },
              text: { type: "string", description: "What the step does" },
              action: { type: "string", description: "read, search, analyze, edit, test, draft (ungated) or a gated action" },
              gated: { type: "boolean", description: "Mark an ungated step as gated. A gated action can never be marked ungated." }
            },
            required: ["id", "text", "action"]
          }
        }
      },
      required: ["task_id", "summary", "steps"]
    }
  },
  {
    name: "soul.plan_revise",
    description: "Revise a posted plan (D21 item 2), answering the employee's open comments. Pass the current sealed revision and its receipt; the relay verifies them and returns the next revision, chained to the last. Summary and steps default to the current ones.",
    inputSchema: {
      type: "object",
      properties: {
        plan: { type: "object", description: "The current sealed plan revision" },
        receipt: { type: "string", description: "The receipt of the current revision" },
        summary: { type: "string", description: "The revised summary" },
        steps: { type: "array", items: { type: "object" }, description: "The revised steps" },
        answers: { type: "array", items: { type: "string" }, description: "Ids of the open comments this revision answers, e.g. c1" }
      },
      required: ["plan", "receipt"]
    }
  },
  {
    name: "soul.workspace_create",
    description: "Create a fresh isolated workspace for a task (D21 item 6). The workspace_id is derived from (entity_id, task_id) and is unique per task, so two tasks never share a workspace. The relay seals the creation into its own hash chain with an HMAC receipt. The caller holds the sealed artifact.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "The task identifier, e.g. T3.11" },
        repo: { type: "string", description: "The repository full name or path" },
        branch: { type: "string", description: "The branch name for this task" },
        path: { type: "string", description: "The worktree or sandbox path" }
      },
      required: ["task_id", "repo", "branch", "path"]
    }
  },
  {
    name: "soul.workspace_reuse",
    description: "Reuse a leftover workspace (D21 item 6). Refuses unless the workspace is provably the task own (receipt verifies, entity_id and task_id match) and nothing is unpushed (unpushed_commits === 0 and uncommitted_changes === false). Unknown push state is a refusal, never a pass.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "object", description: "The current sealed workspace revision" },
        receipt: { type: "string", description: "The receipt for the current revision" },
        task_id: { type: "string", description: "The task identifier" },
        unpushed_commits: { type: "integer", description: "Number of unpushed commits (must be 0)" },
        uncommitted_changes: { type: "boolean", description: "Whether there are uncommitted changes (must be false)" }
      },
      required: ["workspace", "receipt", "task_id", "unpushed_commits", "uncommitted_changes"]
    }
  },
  {
    name: "soul.workspace_clean",
    description: "Clean a workspace on task completion (D21 item 6). Transitions the workspace from active to cleaned. A cleaned workspace cannot be reused or cleaned again. Requires a valid receipt and the requesting identity must match, and the sealed walkthrough of the same task (D21 item 1) with its receipt: every task ends with a walkthrough.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "object", description: "The current sealed workspace revision" },
        receipt: { type: "string", description: "The receipt for the current revision" },
        walkthrough: { type: "object", description: "The sealed walkthrough artifact of this task, from soul.walkthrough" },
        walkthrough_receipt: { type: "string", description: "The receipt of that walkthrough" }
      },
      required: ["workspace", "receipt", "walkthrough", "walkthrough_receipt"]
    }
  },
  {
    name: "knowledge.recall",
    description: "Retrieve passages from the curated company knowledge sets (Asphodel). Context-only or content+context depending on entity grants.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural-language search query" },
        k: { type: "integer", description: "Max results (1-5)", minimum: 1, maximum: 5 }
      },
      required: ["query"]
    }
  },
  {
    name: "tiresias.policy_check",
    description: "Check whether a proposed action is allowed by the Tiresias enterprise policy. Returns allow or deny with a reason.",
    inputSchema: {
      type: "object",
      properties: {
        intent: { type: "string", description: "The action intent, e.g. model_call, tool_call, data_read" },
        model: { type: "string", description: "The model id, if the intent is model_call" }
      },
      required: ["intent"]
    }
  }
];

/**
 * The relay soul.* tools that are forwarded to the soul-svc MCP server, and the soul-svc tool
 * each one calls. soul-svc names its tools soul_<name> (mcp_server.py _TOOL_CATALOG) and answers
 * "unknown tool" for anything else, so the name is mapped explicitly here, never derived by
 * stripping the "soul." prefix. `rename` maps a relay argument name to the soul-svc one where
 * the two differ. contracts/soul-mcp/tools.json pins the soul-svc side; the contract test fails
 * when a target here is missing from it.
 */
export const SOUL_FORWARD = Object.freeze({
  "soul.session_init": Object.freeze({ tool: "soul_session_init", rename: Object.freeze({}) }),
  "soul.memory_search": Object.freeze({ tool: "soul_memory_search", rename: Object.freeze({ k: "limit" }) }),
  "soul.memory_write": Object.freeze({ tool: "soul_memory_write", rename: Object.freeze({}) }),
  "soul.identity": Object.freeze({ tool: "soul_identity", rename: Object.freeze({}) })
});

/** The relay soul.* tools handled inside the relay (sealed into its own chain), never forwarded. */
export const SOUL_LOCAL = Object.freeze([
  "soul.walkthrough",
  "soul.plan_post",
  "soul.plan_revise",
  "soul.workspace_create",
  "soul.workspace_reuse",
  "soul.workspace_clean"
]);

/**
 * Build the soul-svc tools/call params for a forwarded relay tool. Throws for a soul.* tool that
 * has no mapping, so an unmapped tool fails closed in the relay instead of reaching soul-svc
 * under a name it does not know.
 * @param {string} toolName relay tool name, e.g. "soul.session_init"
 * @param {object} args the harness arguments
 * @returns {{ name: string, arguments: object }}
 */
export function soulCallParams(toolName, args) {
  const m = Object.hasOwn(SOUL_FORWARD, toolName) ? SOUL_FORWARD[toolName] : undefined;
  if (!m) throw new Error(`no soul-svc mapping for ${toolName}`);
  const out = {};
  for (const [k, v] of Object.entries(args ?? {})) out[Object.hasOwn(m.rename, k) ? m.rename[k] : k] = v;
  return { name: m.tool, arguments: out };
}

/** Return the tool names as an array. */
export function toolNames() {
  return TOOLS.map(t => t.name);
}

/** Find a tool by name. Returns undefined if not found. */
export function findTool(name) {
  return TOOLS.find(t => t.name === name);
}

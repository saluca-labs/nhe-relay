# T3.05 - Task walkthrough (D21 item 1)

Every agent task ends with a walkthrough artifact: a summary, evidence and an outcome. The relay
seals it into the task's turn chain, stores it in the local soul-svc, and a task's workspace is
not cleaned without it. A task with no evidence is marked `no_evidence` and is never reported as
done.

Code: `src/harness/walkthrough.js` (sealing and verification), `src/harness/mcp-server.js`
(`handleWalkthrough`, the `soul.workspace_clean` gate, `receiptFor`). Tests:
`test/walkthrough.test.js`.

This replaces the first version (PR #7), which the 2026-11-20 code reality audit marked PARTIAL:
the tool was optional, nothing was stored, nothing was hashed into a turn chain, and the evidence
was the agent's own report.

## Evidence: attested, not self-reported

| Kind | What | Counts toward done |
| --- | --- | --- |
| Attested | `turn_receipts`: the `_meta.turn` of each `tools/call` in the task, `{tool, outcome, ts, receipt}`, cited verbatim | Yes. The relay re-verifies every one under its key for the caller's entity. One that does not verify refuses the whole walkthrough. |
| Claimed | `files_touched`, `command_output`, `screenshots` (`{name, sha256}` of the image bytes) | No. Recorded for a person to check, never enough on their own. |

Every `tools/call` result now carries `_meta.turn` beside `_meta.receipt`, so a harness can cite
it without rebuilding it. `receiptFor` and the verifier build the receipt fields with the same
function (`turnReceiptFields`).

A walkthrough cannot cite a `soul.walkthrough` turn, a repeated receipt, or turns out of time
order. Malformed entries are refused, never silently filtered.

## Outcome rule

- No attested turn: `no_evidence`, whatever was requested.
- `done` requested and no attested turn with outcome `ok`: `no_evidence`.
- Otherwise the requested outcome (`done` or `blocked`).
- `isDone()` is true only for `done`. `verifyWalkthrough()` refuses an artifact that breaks the
  rule, even one re-sealed with the key.

## Turn chain

The same `nextRoot` as the turn log (`src/chain.js`):

```
head_0     = genesis(entity_id, "task/" + task_id)
head_i     = nextRoot(head_{i-1}, {kind: "nhe-relay/turn", tool, outcome, ts, receipt})
digest     = SHA-256(canonical({kind: "nhe-relay/walkthrough", ...body}))   body includes chain_head
root       = nextRoot(head_n, {kind: "nhe-relay/walkthrough", digest})
receipt    = HMAC(RELAY_HMAC_KEY, {entity_id, session_hash: root, tool: "walkthrough", outcome, ts})
```

Dropping, reordering or editing a turn changes `chain_head`; editing any field changes `digest`;
both change `root`, which the receipt covers.

## Storage: local soul-svc only

After sealing, the relay calls soul-svc `soul_memory_write` (pinned in
`contracts/soul-mcp/tools.json`) with the caller's `session_id`, `content` = canonical JSON of
`{kind, artifact, receipt}` (verifiable as stored), and topics `walkthrough`, `task:<id>`,
`outcome:<outcome>`. The call fails, and no walkthrough is returned, when:

- the configured `harness.soul.url` is not local (sovereignty rule: soul storage stays local),
- `session_id` is missing or malformed,
- soul-svc refuses the write or the call errors.

"Local" (`isLocalSoulUrl`) means the host is `localhost`, a loopback or RFC 1918 private IPv4
address, or a name under `.local`, `.lan` or `.home.arpa`. It is a check on the configured name:
it refuses public and cloud hosts, but it cannot prove where a private address physically is.

Known limit: soul-svc serves one agent per instance (see harness-setup.md), and its MCP mount has
a path defect at the pinned ref (`contracts/soul-mcp/tools.json`, `known_defect`). The store has
been tested against a fake soul-svc only, not a running one.

## Every task ends with one

`soul.workspace_clean` (T3.11) requires `walkthrough` and `walkthrough_receipt` for the same task
and entity, and refuses unless they verify. Any outcome closes the workspace, `no_evidence`
included; only `done` means done.

## How a person re-checks

```
node --test test/walkthrough.test.js
node tools/guard-mutations.mjs
```

The second command plants every guarded fault in the repo, the walkthrough faults below
included (their names start with `walkthrough WT`), runs `node --test` for each, and expects
failures:

| Check | Planted fault | Test that goes red |
| --- | --- | --- |
| 1 No evidence, never done | WT1 no-evidence forcing removed | WT1: computeOutcome forces no_evidence ... |
| | WT2 done without a successful turn | WT2 ..., WT6 ... |
| | WT11 claims count as evidence | claims alone ... leave the evidence empty |
| | WT12 isDone accepts no_evidence | WT12 ..., a sealed walkthrough asking for done with only claims ... |
| | WT6 verify skips the invariant | WT6: verify refuses done over evidence with no successful turn ... |
| 2 Attested evidence | WT3 turn receipts not re-verified | WT3 (three tests, one through MCP) |
| 3 Turn chain | WT4 chain head not checked | WT4: a dropped turn is caught by the chain ... |
| | WT5 root not checked | WT5: a root that does not link chain_head and digest ... |
| | WT13 malformed digest, root or chain_head accepted | WT13: a digest, root or chain_head that is not 64 lowercase hex is refused |
| 4 Stored locally, required | WT7 non-local soul-svc accepted | WT7: a soul-svc that is not local is refused ... |
| | WT8 refused store reported as made | WT8 ... |
| | WT9 store skipped | cites the _meta.turn ... is stored, and two more |
| | WT10 clean without a verified walkthrough | refuses without a walkthrough, with a broken one, or with another task's |

`isLocalSoulUrl` has no octet-over-255 check: `new URL()` already refuses such a dotted IPv4
host (`https://8.8.8.300/mcp` throws), so that check could never run and was removed.

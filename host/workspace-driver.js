// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Isolated workspace per task (D21 item 6), the Node host driver.
//
// src/harness/workspace.js seals the workspace lifecycle (create, reuse, clean) into an HMAC
// receipted hash chain, but it is Worker code: it touches no disk and no git, and its leftover
// rule trusts whatever unpushed and uncommitted counts the caller passes in. This driver is the
// part that acts on a real repository. It runs on the Node host only (host/server.js side) and
// the Worker bundle (src/index.js) never imports it.
//
// What it does, all with real git:
//   createTaskWorkspace   a fresh `git worktree add -b <branch>` at <root>/task-<task_id>. It
//                         refuses when anything already sits at that path or the branch already
//                         exists: a leftover never becomes a "fresh" workspace by accident. The
//                         sealed history is written to the worktree's own git admin directory
//                         (never into the working tree, so it is never committed).
//   reuseTaskWorkspace    the program runner leftover rule. Reuse only when the leftover is
//                         provably this task's own AND nothing is unpushed. The driver measures
//                         the push state itself with git; the caller supplies no counters.
//   cleanTaskWorkspace    on completion: refuses while anything is uncommitted or unpushed (the
//                         work would be lost), else `git worktree remove` (never --force), prune,
//                         and a compare-and-delete of the local task branch.
//
// "Provably the task's own" means every one of these holds (any unknown is a refusal):
//   - the path is a plain directory (not a symlink or junction) and its .git is a plain file
//   - git lists it as a worktree of this repository, and its admin directory is a plain
//     directory under <common git dir>/worktrees
//   - the admin directory holds a workspace history that verifies end to end under the relay
//     HMAC key (verifyWorkspaceHistory), whose last revision names this task, this entity,
//     this repo, this branch and this path, and is still active
//   - the checked out branch is the task branch
// "Nothing unpushed" means `git status --porcelain --untracked-files=all` is empty and
// `git rev-list --count HEAD --not --remotes` is 0 (every commit is on some remote ref).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  WorkspaceError,
  createWorkspace,
  reuseLeftover,
  cleanWorkspace,
  verifyWorkspaceHistory,
  validateWorkspaceFields
} from "../src/harness/workspace.js";

export { WorkspaceError };

export const MARKER_FILE = "nhe-workspace.json";
const GIT_TIMEOUT_MS = 60_000;

/** A refusal with a stable machine reason, so callers and tests do not parse messages. */
export class WorkspaceRefusal extends WorkspaceError {
  constructor(reason, detail) {
    super(reason + (detail ? ": " + detail : ""));
    this.reason = reason;
  }
}

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true
  }).replace(/\r?\n$/, "");
}

function gitTry(cwd, args) {
  try {
    return { ok: true, out: git(cwd, args) };
  } catch (e) {
    return { ok: false, out: "", err: String(e?.stderr ?? e?.message ?? e) };
  }
}

/** Canonical form of a path for comparison: real path when it exists, case folded on Windows. */
function canon(p) {
  let r = path.resolve(p);
  try {
    r = fs.realpathSync.native(r);
  } catch {
    // not on disk: compare the resolved form
  }
  r = path.normalize(r);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

function samePath(a, b) {
  return typeof a === "string" && typeof b === "string" && canon(a) === canon(b);
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/**
 * True when the last component of p is not a link of any kind. lstat alone is not enough: on
 * Windows Node reports a directory junction as a plain directory, so the real path of p must
 * also be its real parent plus its own name.
 */
function lastComponentIsReal(p) {
  try {
    const abs = path.resolve(p);
    const fold = (x) => (process.platform === "win32" ? path.normalize(x).toLowerCase() : path.normalize(x));
    const expected = path.join(fs.realpathSync.native(path.dirname(abs)), path.basename(abs));
    return fold(fs.realpathSync.native(abs)) === fold(expected);
  } catch {
    return false;
  }
}

function isPlainDir(p) {
  const st = lstatOrNull(p);
  return st !== null && st.isDirectory() && !st.isSymbolicLink() && lastComponentIsReal(p);
}

function isPlainFile(p) {
  const st = lstatOrNull(p);
  return st !== null && st.isFile() && !st.isSymbolicLink() && lastComponentIsReal(p);
}

/**
 * The workspace path for a task. One directory per task under the root, so two tasks never
 * share one. The task_id charset is validated by validateWorkspaceFields before use.
 * @param {string} root
 * @param {string} taskId
 * @returns {string}
 */
export function workspacePathFor(root, taskId) {
  return path.resolve(root, "task-" + taskId);
}

function commonDirOf(dir) {
  return git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

function registeredWorktrees(repoDir) {
  const out = git(repoDir, ["worktree", "list", "--porcelain"]);
  return out
    .split(/\r?\n/)
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length));
}

function readHistory(adminDir) {
  const file = path.join(adminDir, MARKER_FILE);
  if (!isPlainFile(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed?.history) ? parsed.history : null;
  } catch {
    return null;
  }
}

function writeHistory(adminDir, history) {
  const file = path.join(adminDir, MARKER_FILE);
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ kind: "nhe-relay/workspace-history", history }, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/**
 * Measure a workspace with git. Reports facts only; never throws for a missing or broken
 * workspace (those become facts the rule refuses on).
 * @param {string} repoDir - the main clone the worktrees belong to
 * @param {string} wsPath
 * @returns {object}
 */
export function inspectWorkspace(repoDir, wsPath) {
  const facts = {
    path: path.resolve(wsPath),
    exists: lstatOrNull(wsPath) !== null,
    plain_dir: isPlainDir(wsPath),
    dot_git_plain_file: false,
    registered: false,
    same_repo: false,
    admin_dir: null,
    admin_dir_plain: false,
    branch: null,
    head: null,
    uncommitted: null,
    unpushed: null,
    history: null
  };
  if (!facts.plain_dir) return facts;

  const dotGit = path.join(wsPath, ".git");
  facts.dot_git_plain_file = isPlainFile(dotGit);
  if (!facts.dot_git_plain_file) return facts;

  facts.registered = registeredWorktrees(repoDir).some((w) => samePath(w, wsPath));

  const common = gitTry(wsPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  facts.same_repo = common.ok && samePath(common.out, commonDirOf(repoDir));
  if (!facts.same_repo) return facts;

  const admin = gitTry(wsPath, ["rev-parse", "--absolute-git-dir"]);
  if (admin.ok) {
    facts.admin_dir = admin.out;
    const pointer = fs.readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+?)\s*$/m);
    facts.admin_dir_plain =
      isPlainDir(admin.out) &&
      samePath(path.dirname(admin.out), path.join(common.out, "worktrees")) &&
      pointer !== null &&
      samePath(path.resolve(wsPath, pointer[1]), admin.out);
    if (facts.admin_dir_plain) facts.history = readHistory(admin.out);
  }

  const branch = gitTry(wsPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  facts.branch = branch.ok ? branch.out : null;
  const head = gitTry(wsPath, ["rev-parse", "--verify", "HEAD"]);
  facts.head = head.ok ? head.out : null;

  const status = gitTry(wsPath, ["status", "--porcelain=v1", "--untracked-files=all"]);
  facts.uncommitted = status.ok ? status.out.length > 0 : null;

  const ahead = gitTry(wsPath, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
  const n = ahead.ok ? Number(ahead.out) : NaN;
  facts.unpushed = Number.isSafeInteger(n) && n >= 0 ? n : null;
  return facts;
}

/**
 * Prove a leftover is this task's own. Returns the last sealed revision or throws a refusal.
 */
async function proveOwn(hmacKey, facts, want) {
  if (!facts.exists) throw new WorkspaceRefusal("not_found", facts.path);
  if (!facts.plain_dir) throw new WorkspaceRefusal("not_plain_dir", "the workspace is a link, junction or file");
  if (!facts.dot_git_plain_file) throw new WorkspaceRefusal("dot_git_not_plain_file");
  if (!facts.registered) throw new WorkspaceRefusal("not_registered_worktree");
  if (!facts.same_repo) throw new WorkspaceRefusal("other_repository");
  if (!facts.admin_dir_plain) throw new WorkspaceRefusal("admin_dir_not_plain");
  if (!Array.isArray(facts.history) || facts.history.length === 0) throw new WorkspaceRefusal("no_history");

  const verdict = await verifyWorkspaceHistory(hmacKey, facts.history);
  if (!verdict.ok) throw new WorkspaceRefusal("history_does_not_verify", verdict.reason);

  const last = facts.history[facts.history.length - 1];
  const plan = last.plan;
  if (plan.task_id !== want.task_id) throw new WorkspaceRefusal("other_task");
  if (plan.entity_id !== want.entity_id) throw new WorkspaceRefusal("other_entity");
  if (want.repo !== undefined && plan.repo !== want.repo) throw new WorkspaceRefusal("other_repo_name");
  if (!samePath(plan.path, facts.path)) throw new WorkspaceRefusal("other_path");
  if (plan.status !== "active") throw new WorkspaceRefusal("cleaned");
  if (facts.branch === null || facts.branch !== plan.branch) throw new WorkspaceRefusal("other_branch");
  return last;
}

function requireNothingUnpushed(facts) {
  if (facts.uncommitted === null) throw new WorkspaceRefusal("status_unknown");
  if (facts.uncommitted) throw new WorkspaceRefusal("uncommitted_changes");
  if (facts.unpushed === null) throw new WorkspaceRefusal("push_state_unknown");
  if (facts.unpushed > 0) throw new WorkspaceRefusal("unpushed_commits", String(facts.unpushed));
}

/**
 * Create a fresh workspace for a task: a new branch in a new git worktree.
 * @param {object} o - { hmacKey, repoDir, root, repo, task_id, entity_id, employee_id, branch, base, ts }
 * @returns {Promise<{path: string, history: Array<{plan: object, receipt: string}>}>}
 */
export async function createTaskWorkspace(o) {
  const wsPath = workspacePathFor(o.root, validateWorkspaceFields({ ...o, path: "x" }).taskId);
  if (lstatOrNull(wsPath) !== null)
    throw new WorkspaceRefusal("leftover_exists", "a workspace already sits at the task path; use the leftover rule");
  if (registeredWorktrees(o.repoDir).some((w) => samePath(w, wsPath)))
    throw new WorkspaceRefusal("leftover_registered", "git still lists a worktree at the task path");
  if (gitTry(o.repoDir, ["show-ref", "--verify", "--quiet", "refs/heads/" + o.branch]).ok)
    throw new WorkspaceRefusal("branch_exists", "a fresh workspace needs a fresh branch");
  const base = typeof o.base === "string" && o.base.length > 0 ? o.base : "HEAD";

  const first = await createWorkspace(o.hmacKey, { ...o, path: wsPath });
  fs.mkdirSync(path.dirname(wsPath), { recursive: true });
  git(o.repoDir, ["worktree", "add", "-b", o.branch, wsPath, base]);
  const admin = git(wsPath, ["rev-parse", "--absolute-git-dir"]);
  const history = [first];
  writeHistory(admin, history);
  return { path: wsPath, history };
}

/**
 * The leftover rule: reuse a leftover workspace only when it is provably this task's own and
 * nothing is unpushed, both measured here with git.
 * @param {object} o - { hmacKey, repoDir, root, repo, task_id, entity_id, ts }
 * @returns {Promise<{path: string, history: Array<{plan: object, receipt: string}>, facts: object}>}
 */
export async function reuseTaskWorkspace(o) {
  const wsPath = workspacePathFor(o.root, o.task_id);
  const facts = inspectWorkspace(o.repoDir, wsPath);
  const last = await proveOwn(o.hmacKey, facts, o);
  requireNothingUnpushed(facts);
  const next = await reuseLeftover(o.hmacKey, last.plan, last.receipt, {
    entity_id: o.entity_id,
    task_id: o.task_id,
    unpushed_commits: facts.unpushed,
    uncommitted_changes: facts.uncommitted,
    ts: o.ts
  });
  const history = [...facts.history, next];
  writeHistory(facts.admin_dir, history);
  return { path: wsPath, history, facts };
}

/**
 * Clean a workspace on completion. Refuses while anything is uncommitted or unpushed. Removes
 * the worktree (never forced), prunes git's record of it, and deletes the local task branch only
 * if it still points at the commit that was verified as pushed.
 * @param {object} o - { hmacKey, repoDir, root, repo, task_id, entity_id, ts }
 * @returns {Promise<{path: string, history: Array<{plan: object, receipt: string}>}>}
 */
export async function cleanTaskWorkspace(o) {
  const wsPath = workspacePathFor(o.root, o.task_id);
  const facts = inspectWorkspace(o.repoDir, wsPath);
  const last = await proveOwn(o.hmacKey, facts, o);
  requireNothingUnpushed(facts);
  const next = await cleanWorkspace(o.hmacKey, last.plan, last.receipt, { entity_id: o.entity_id, ts: o.ts });

  git(o.repoDir, ["worktree", "remove", wsPath]);
  git(o.repoDir, ["worktree", "prune"]);
  if (lstatOrNull(wsPath) !== null || registeredWorktrees(o.repoDir).some((w) => samePath(w, wsPath)))
    throw new WorkspaceRefusal("clean_incomplete", "the worktree is still on disk or still registered");
  git(o.repoDir, ["update-ref", "-d", "refs/heads/" + last.plan.branch, facts.head]);
  return { path: wsPath, history: [...facts.history, next] };
}

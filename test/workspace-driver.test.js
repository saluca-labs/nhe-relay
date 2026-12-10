// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// T3.11 - Isolated workspace per task (D21 item 6), the host driver against real git.
//
// Every test here builds a throwaway repository in the OS temp directory (one commit on main and
// an "origin" remote that is never contacted, with refs/remotes/origin/main set as a clone would
// leave it) and drives host/workspace-driver.js
// against it: real `git worktree add`, real `git status`, real `git rev-list`, real
// `git worktree remove`. Nothing is pushed anywhere: where a test needs "this commit is pushed",
// it sets the remote-tracking ref with `git update-ref refs/remotes/origin/<branch>`, which is
// exactly the state a push leaves behind and is what the driver's push check reads.
//
// Validate checks (2026-11-21 plan, re-planned 2026-12-02):
//   1. fresh worktree per task, never shared between tasks
//   2. cleaned on completion (gone from disk and from git), refused while work is unpushed
//   3. a leftover is reused only when provably the task's own with nothing unpushed, measured
//      by the driver with git, never from caller-supplied counters
//   4. the sealed lifecycle history verifies end to end
//   + static: the Worker entry (src/index.js) never reaches the driver or a Node-only module.

import { describe, it, expect } from "./expect.js";
import { before, after } from "node:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createTaskWorkspace,
  reuseTaskWorkspace,
  cleanTaskWorkspace,
  inspectWorkspace,
  workspacePathFor,
  WorkspaceRefusal,
  MARKER_FILE
} from "../host/workspace-driver.js";
import { verifyWorkspaceHistory } from "../src/harness/workspace.js";

const HMAC = "test-only-hmac-key-for-workspace-driver-0123";
const OTHER_HMAC = "test-only-other-hmac-key-for-driver-tests-99";
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let TMP;

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
}

before(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nhe-ws-driver-"));
  // Isolate from the host's git config (hooks, signing, autocrlf): a throwaway global config.
  const cfg = path.join(TMP, "gitconfig");
  fs.writeFileSync(
    cfg,
    "[user]\n\tname = workspace test\n\temail = workspace-test@example.invalid\n" +
      "[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n",
    "utf8"
  );
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

after(() => {
  if (TMP) fs.rmSync(TMP, { recursive: true, force: true });
});

let fixtureN = 0;
/** A fresh repo with an origin, one commit on main, and a root for workspaces. */
function fixture() {
  const dir = path.join(TMP, "f" + fixtureN++);
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repoDir, "README.md"), "seed\n");
  git(repoDir, "add", "README.md");
  git(repoDir, "commit", "-q", "-m", "seed");
  // An origin that is never contacted: the driver only reads remote-tracking refs, so the
  // fixture sets refs/remotes/origin/main to the state a clone or fetch would leave.
  git(repoDir, "remote", "add", "origin", "https://example.invalid/nhe-relay.git");
  git(repoDir, "update-ref", "refs/remotes/origin/main", "HEAD");
  const root = path.join(dir, "worktrees");
  return { repoDir, root, base: git(repoDir, "rev-parse", "origin/main") };
}

function opts(fx, task_id, extra = {}) {
  return {
    hmacKey: HMAC,
    repoDir: fx.repoDir,
    root: fx.root,
    repo: "saluca-labs/nhe-relay",
    task_id,
    entity_id: "agent-emp-001",
    employee_id: "emp-001",
    branch: "agent/theatom/" + task_id,
    base: "origin/main",
    ts: 1_700_000_000,
    ...extra
  };
}

async function refusal(promise) {
  try {
    await promise;
  } catch (e) {
    if (e instanceof WorkspaceRefusal) return e.reason;
    throw e;
  }
  return "accepted";
}

function commitIn(ws, name) {
  fs.writeFileSync(path.join(ws, name), name + "\n");
  git(ws, "add", name);
  git(ws, "commit", "-q", "-m", name);
}

/** Stands in for a push: the remote-tracking ref a push would leave behind. */
function markPushed(fx, branch, ws) {
  git(fx.repoDir, "update-ref", "refs/remotes/origin/" + branch, git(ws, "rev-parse", "HEAD"));
}

// ---------------------------------------------------------------------------
// Check 1: a fresh worktree per task, never shared between tasks
// ---------------------------------------------------------------------------

describe("createTaskWorkspace: a real, fresh worktree per task", () => {
  it("creates a git worktree on a new task branch at the base commit", async () => {
    const fx = fixture();
    const { path: ws, history } = await createTaskWorkspace(opts(fx, "T3.11"));
    expect(ws).toBe(workspacePathFor(fx.root, "T3.11"));
    expect(fs.existsSync(path.join(ws, "README.md"))).toBe(true);
    expect(git(ws, "symbolic-ref", "--short", "HEAD")).toBe("agent/theatom/T3.11");
    expect(git(ws, "rev-parse", "HEAD")).toBe(fx.base);
    const listed = git(fx.repoDir, "worktree", "list", "--porcelain");
    expect(listed).toContain("branch refs/heads/agent/theatom/T3.11");
    expect(history.length).toBe(1);
    expect(history[0].plan.status).toBe("active");
    expect((await verifyWorkspaceHistory(HMAC, history)).ok).toBe(true);
  });

  it("keeps the sealed history in the git admin dir, never in the working tree", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.11"));
    expect(fs.existsSync(path.join(ws, MARKER_FILE))).toBe(false);
    expect(git(ws, "status", "--porcelain", "--untracked-files=all")).toBe("");
    const admin = git(ws, "rev-parse", "--absolute-git-dir");
    expect(fs.existsSync(path.join(admin, MARKER_FILE))).toBe(true);
  });

  it("gives two tasks two different directories and branches", async () => {
    const fx = fixture();
    const a = await createTaskWorkspace(opts(fx, "T3.11"));
    const b = await createTaskWorkspace(opts(fx, "T3.12"));
    expect(a.path).not.toBe(b.path);
    expect(git(a.path, "symbolic-ref", "--short", "HEAD")).not.toBe(git(b.path, "symbolic-ref", "--short", "HEAD"));
    fs.writeFileSync(path.join(a.path, "only-a.txt"), "a\n");
    expect(fs.existsSync(path.join(b.path, "only-a.txt"))).toBe(false);
  });

  it("refuses to create over a leftover worktree of the same task, and leaves it untouched", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.11"));
    fs.writeFileSync(path.join(ws, "work.txt"), "in progress\n");
    expect(await refusal(createTaskWorkspace(opts(fx, "T3.11")))).toBe("leftover_exists");
    expect(fs.readFileSync(path.join(ws, "work.txt"), "utf8")).toBe("in progress\n");
  });

  it("refuses to create over a stray directory at the task path", async () => {
    const fx = fixture();
    fs.mkdirSync(workspacePathFor(fx.root, "T3.11"), { recursive: true });
    expect(await refusal(createTaskWorkspace(opts(fx, "T3.11")))).toBe("leftover_exists");
  });

  it("refuses when the task branch already exists (a fresh workspace needs a fresh branch)", async () => {
    const fx = fixture();
    git(fx.repoDir, "branch", "agent/theatom/T3.11", "origin/main");
    expect(await refusal(createTaskWorkspace(opts(fx, "T3.11")))).toBe("branch_exists");
    expect(fs.existsSync(workspacePathFor(fx.root, "T3.11"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Check 2: cleaned on completion, never while work would be lost
// ---------------------------------------------------------------------------

describe("cleanTaskWorkspace: removes the worktree on completion", () => {
  it("removes the directory, git's record of it and the local branch; history verifies", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.11"));
    commitIn(ws, "done.txt");
    markPushed(fx, "agent/theatom/T3.11", ws);
    const { history } = await cleanTaskWorkspace(opts(fx, "T3.11", { ts: 1_700_000_100 }));
    expect(fs.existsSync(ws)).toBe(false);
    expect(git(fx.repoDir, "worktree", "list", "--porcelain")).not.toContain("agent/theatom/T3.11");
    expect(git(fx.repoDir, "branch", "--list", "agent/theatom/T3.11")).toBe("");
    expect(history.map((r) => r.plan.status)).toEqual(["active", "cleaned"]);
    expect((await verifyWorkspaceHistory(HMAC, history)).ok).toBe(true);
  });

  it("after cleaning, the same task path is free for a fresh workspace on a new branch", async () => {
    const fx = fixture();
    await createTaskWorkspace(opts(fx, "T3.11"));
    await cleanTaskWorkspace(opts(fx, "T3.11"));
    const again = await createTaskWorkspace(opts(fx, "T3.11", { branch: "agent/theatom/T3.11-r2" }));
    expect(again.history.length).toBe(1);
  });

  it("refuses to clean with an uncommitted change, and leaves the worktree", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.11"));
    fs.writeFileSync(path.join(ws, "README.md"), "edited\n");
    expect(await refusal(cleanTaskWorkspace(opts(fx, "T3.11")))).toBe("uncommitted_changes");
    expect(fs.readFileSync(path.join(ws, "README.md"), "utf8")).toBe("edited\n");
  });

  it("refuses to clean with an unpushed commit, then cleans once it is pushed", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.11"));
    commitIn(ws, "work.txt");
    expect(await refusal(cleanTaskWorkspace(opts(fx, "T3.11")))).toBe("unpushed_commits");
    expect(fs.existsSync(path.join(ws, "work.txt"))).toBe(true);
    markPushed(fx, "agent/theatom/T3.11", ws);
    await cleanTaskWorkspace(opts(fx, "T3.11"));
    expect(fs.existsSync(ws)).toBe(false);
  });

  it("refuses to clean another task's workspace", async () => {
    const fx = fixture();
    await createTaskWorkspace(opts(fx, "T3.11"));
    // T3.12 has no workspace at its own path, and cannot name T3.11's.
    expect(await refusal(cleanTaskWorkspace(opts(fx, "T3.12")))).toBe("not_found");
  });
});

// ---------------------------------------------------------------------------
// Check 3: the leftover rule, measured with git
// ---------------------------------------------------------------------------

describe("reuseTaskWorkspace: the leftover rule", () => {
  it("reuses its own leftover with nothing unpushed; the driver measured the counts", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.11"));
    commitIn(ws, "a.txt");
    markPushed(fx, "agent/theatom/T3.11", ws);
    const r = await reuseTaskWorkspace(opts(fx, "T3.11", { unpushed_commits: 0, uncommitted_changes: false }));
    expect(r.path).toBe(ws);
    const ev = r.history[r.history.length - 1].plan.event;
    expect(ev).toMatchObject({ type: "reused", unpushed_commits: 0, uncommitted_changes: false });
    expect((await verifyWorkspaceHistory(HMAC, r.history)).ok).toBe(true);
    // The reuse is recorded in the worktree, so the next check sees it.
    expect(inspectWorkspace(fx.repoDir, ws).history.length).toBe(2);
  });

  it("refuses an unpushed commit even when the caller claims zero", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.11"));
    commitIn(ws, "a.txt");
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11", { unpushed_commits: 0, uncommitted_changes: false })))).toBe(
      "unpushed_commits"
    );
  });

  it("refuses a modified tracked file", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.11"));
    fs.writeFileSync(path.join(ws, "README.md"), "edited\n");
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11")))).toBe("uncommitted_changes");
  });

  it("refuses an untracked file", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.11"));
    fs.writeFileSync(path.join(ws, "new.txt"), "new\n");
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11")))).toBe("uncommitted_changes");
  });

  it("refuses a leftover owned by another entity", async () => {
    const fx = fixture();
    await createTaskWorkspace(opts(fx, "T3.11"));
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11", { entity_id: "agent-emp-002" })))).toBe("other_entity");
  });

  it("refuses a worktree git made at the task path without the driver (no sealed history)", async () => {
    const fx = fixture();
    const ws = workspacePathFor(fx.root, "T3.11");
    fs.mkdirSync(fx.root, { recursive: true });
    git(fx.repoDir, "worktree", "add", "-q", "-b", "agent/theatom/T3.11", ws, "origin/main");
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11")))).toBe("no_history");
  });

  it("refuses a history sealed under another key", async () => {
    const fx = fixture();
    await createTaskWorkspace(opts(fx, "T3.11", { hmacKey: OTHER_HMAC }));
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11")))).toBe("history_does_not_verify");
  });

  it("refuses a history edited to name this task", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.12"));
    const target = workspacePathFor(fx.root, "T3.11");
    git(fx.repoDir, "worktree", "move", ws, target);
    const admin = git(target, "rev-parse", "--absolute-git-dir");
    const file = path.join(admin, MARKER_FILE);
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    doc.history[0].plan.task_id = "T3.11";
    fs.writeFileSync(file, JSON.stringify(doc));
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11")))).toBe("history_does_not_verify");
  });

  it("refuses another task's sealed worktree moved onto this task's path", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.12"));
    git(fx.repoDir, "worktree", "move", ws, workspacePathFor(fx.root, "T3.11"));
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11")))).toBe("other_task");
  });

  it("refuses when the leftover has another branch checked out", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.11"));
    git(ws, "checkout", "-q", "-b", "agent/theatom/other");
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11")))).toBe("other_branch");
  });

  it("refuses when the task path is a link or junction to its own worktree", async () => {
    const fx = fixture();
    const { path: ws } = await createTaskWorkspace(opts(fx, "T3.11"));
    const real = ws + "-real";
    git(fx.repoDir, "worktree", "move", ws, real);
    fs.symlinkSync(real, ws, process.platform === "win32" ? "junction" : "dir");
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11")))).toBe("not_plain_dir");
  });

  it("refuses a plain directory that is not a git worktree", async () => {
    const fx = fixture();
    fs.mkdirSync(workspacePathFor(fx.root, "T3.11"), { recursive: true });
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11")))).toBe("dot_git_not_plain_file");
  });

  it("refuses a worktree of a different repository", async () => {
    const fx = fixture();
    const other = fixture();
    const { path: ws } = await createTaskWorkspace(opts(other, "T3.11"));
    fs.mkdirSync(fx.root, { recursive: true });
    git(other.repoDir, "worktree", "move", ws, workspacePathFor(fx.root, "T3.11"));
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11")))).toBe("not_registered_worktree");
  });

  it("refuses after the workspace was cleaned", async () => {
    const fx = fixture();
    await createTaskWorkspace(opts(fx, "T3.11"));
    await cleanTaskWorkspace(opts(fx, "T3.11"));
    expect(await refusal(reuseTaskWorkspace(opts(fx, "T3.11")))).toBe("not_found");
  });
});

// ---------------------------------------------------------------------------
// Static check: the Worker bundle never reaches the driver
// ---------------------------------------------------------------------------

describe("Worker bundle boundary", () => {
  it("src/index.js does not import host/workspace-driver.js or any node: module, directly or transitively", () => {
    const seen = new Set();
    const nodeImports = [];
    const queue = [path.join(ROOT_DIR, "src", "index.js")];
    const spec = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g;
    while (queue.length) {
      const file = queue.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(spec)) {
        const s = m[1];
        if (s.startsWith("node:")) nodeImports.push(path.relative(ROOT_DIR, file) + " -> " + s);
        else if (s.startsWith(".")) queue.push(path.resolve(path.dirname(file), s));
      }
    }
    const reached = [...seen].map((f) => path.relative(ROOT_DIR, f).split(path.sep).join("/"));
    expect(reached).toContain("src/harness/workspace.js");
    expect(reached.some((f) => f.startsWith("host/"))).toBe(false);
    expect(nodeImports).toEqual([]);
  });
});

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16 review round of 2026-12-16 (PR #12 at 4ee89ed), host/local-limiter.js:
//   (1) prune() compacted the run-once journal with writeFileSync + rename and no fsync, so a
//       crash could leave an empty or missing journal and a redeemed approval id could run again
//       inside its TTL. Compaction now writes a temp file, fsyncs it, renames it over the
//       journal and fsyncs the directory; a step that fails is a refusal, never a pass.
//   (2) the lock lease compared the lock file's mtime (set by another host's clock and file
//       system) with Date.now(). The lock file now records its holder id and lease expiry, and a
//       lock whose lease cannot be read is refused, never taken over.
//   (3) an absent or replaced journal, after one existed, read as empty. The journal now starts
//       with a header naming its id, the id is also kept beside it (<journal>.id), and a journal
//       that is missing, emptied or carries another id is a refusal (cannot tell is never a pass).

import { describe, it, expect } from "./expect.js";
import { readFileSync, writeFileSync, appendFileSync, utimesSync, unlinkSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { hostname } from "node:os";
import { LocalLimiter, LOCK_LEASE_MS } from "../host/local-limiter.js";
import { windowKey } from "../src/limiter-core.js";
import { redeemApproval, approvalOnceRule } from "../src/harness/approval-channel.js";
import { durableLimiter, journalPath } from "./support/durable-limiter.js";

const approval = (id = "apr_00112233445566c0") => ({ approval_id: id, ts: Math.floor(Date.now() / 1000) });
const redeem = (lim, a = approval()) => redeemApproval({ take: (r) => lim.take(r) }, a);
const lockOf = (path) => JSON.parse(readFileSync(path + ".lock", "utf8"));

/** A lock record held by another owner; its lease ends `expiresInMs` from now (negative: lapsed). */
const otherLock = (expiresInMs) => ({ id: "f".repeat(32), host: hostname(), pid: process.pid, start: 1, expires: Date.now() + expiresInMs });

/** Set a file's mtime `ageMs` in the past (positive) or future (negative). */
function age(path, ageMs) {
  const t = new Date(Date.now() - ageMs);
  utimesSync(path, t, t);
}

/** A journal record for an approval redeemed three days ago (old enough to be pruned). */
function oldRecord() {
  const old = Date.now() - 3 * 86_400_000;
  const rule = approvalOnceRule("apr_00112233445566c9", Math.floor(old / 1000));
  return { k: windowKey(rule, old), n: 1 };
}

/** An io override that records every durable step, so a test can check their order. */
function recordingIo(log, overrides = {}) {
  return {
    fsync: (fd, path) => {
      log.push(`fsync:${path}`);
      if (overrides.fsync) overrides.fsync(fd, path);
    },
    rename: (from, to) => {
      log.push(`rename:${from}->${to}`);
      if (overrides.rename) overrides.rename(from, to);
    },
    fsyncDir: (dir) => {
      log.push(`fsyncDir:${dir}`);
      if (overrides.fsyncDir) overrides.fsyncDir(dir);
    },
  };
}

describe("T1.16 durability finding 1: prune() compaction is crash safe", () => {
  it("compaction writes a temp file, fsyncs it, renames it over the journal, then fsyncs the directory", async () => {
    const path = journalPath();
    const log = [];
    const lim = new LocalLimiter({ journalPath: path, io: recordingIo(log) });
    expect(lim.onceRefusal).toBe(null);
    appendFileSync(path, JSON.stringify(oldRecord()) + "\n");
    const a = approval();
    log.length = 0;
    expect(await redeem(lim, a)).toEqual({ ok: true });
    const tmp = path + ".tmp";
    const iFsync = log.lastIndexOf(`fsync:${tmp}`);
    const iRename = log.indexOf(`rename:${tmp}->${path}`);
    const iDir = log.lastIndexOf(`fsyncDir:${dirname(path)}`);
    expect(iFsync >= 0).toBe(true);
    expect(iRename > iFsync).toBe(true);
    expect(iDir > iRename).toBe(true);
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("apr_00112233445566c9");
    expect(text).toContain(`approval_once:${a.approval_id}|`);
    expect(existsSync(tmp)).toBe(false);
    expect(lim.onceRefusal).toBe(null);
    lim.close();
    // A restart still knows the id redeemed before the compaction.
    const after = durableLimiter(path);
    expect(await redeem(after, a)).toEqual({ ok: false, reason: "approval_already_used" });
    after.close();
  });

  it("a crash before the temp file is durable (its fsync fails) leaves the journal whole and refuses further redemptions", async () => {
    const path = journalPath();
    const tmp = path + ".tmp";
    const lim = new LocalLimiter({
      journalPath: path,
      io: recordingIo([], { fsync: (_fd, p) => { if (p === tmp) throw Object.assign(new Error("EIO"), { code: "EIO" }); } }),
    });
    appendFileSync(path, JSON.stringify(oldRecord()) + "\n");
    const a = approval();
    // The redemption itself was journalled and fsynced before take() said ok.
    expect(await redeem(lim, a)).toEqual({ ok: true });
    const text = readFileSync(path, "utf8");
    expect(text).toContain("apr_00112233445566c9");
    expect(text).toContain(`approval_once:${a.approval_id}|`);
    expect(lim.onceRefusal).toBe("run_once_store_unreadable");
    expect(await redeem(lim, approval("apr_00112233445566c1"))).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    lim.close();
  });

  it("a directory fsync that fails after the rename is a refusal, never a pass", async () => {
    const path = journalPath();
    let renamed = false;
    const lim = new LocalLimiter({
      journalPath: path,
      io: recordingIo([], {
        rename: () => { renamed = true; },
        fsyncDir: () => { if (renamed) throw Object.assign(new Error("EIO"), { code: "EIO" }); },
      }),
    });
    expect(lim.onceRefusal).toBe(null);
    appendFileSync(path, JSON.stringify(oldRecord()) + "\n");
    expect(await redeem(lim)).toEqual({ ok: true });
    expect(renamed).toBe(true);
    expect(lim.onceRefusal).toBe("run_once_store_unreadable");
    expect(await redeem(lim, approval("apr_00112233445566c2"))).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    lim.close();
  });

  it("where the directory cannot be fsynced at all, the journal is never compacted (kept whole, not replaced)", async () => {
    const path = journalPath();
    const log = [];
    const lim = new LocalLimiter({
      journalPath: path,
      io: recordingIo(log, { fsyncDir: () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } }),
    });
    expect(lim.onceRefusal).toBe(null);
    appendFileSync(path, JSON.stringify(oldRecord()) + "\n");
    expect(await redeem(lim)).toEqual({ ok: true });
    expect(log.some((l) => l.startsWith("rename:"))).toBe(false);
    expect(readFileSync(path, "utf8")).toContain("apr_00112233445566c9");
    expect(lim.onceRefusal).toBe(null);
    lim.close();
  });
});

describe("T1.16 durability finding 2: the lock lease is recorded in the lock file, not read from its mtime", () => {
  it("the lock records the holder id and a lease expiry", () => {
    const path = journalPath();
    const before = Date.now();
    const lim = durableLimiter(path);
    const rec = lockOf(path);
    expect(rec.id).toBe(lim.id);
    expect(rec.id).toMatch(/^[0-9a-f]{32}$/);
    expect(rec.expires >= before + LOCK_LEASE_MS).toBe(true);
    lim.close();
  });

  it("a lock whose recorded lease is live is held, even when its mtime is old (another host's clock or file system)", async () => {
    const path = journalPath();
    const rec = otherLock(LOCK_LEASE_MS);
    writeFileSync(path + ".lock", JSON.stringify(rec));
    age(path + ".lock", 10 * LOCK_LEASE_MS);
    const lim = durableLimiter(path);
    expect(lim.onceRefusal).toBe("run_once_store_locked");
    expect(await redeem(lim)).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
    expect(lockOf(path)).toEqual(rec);
    lim.close();
  });

  it("a lock whose recorded lease has lapsed is taken over, even when its mtime is fresh", async () => {
    const path = journalPath();
    writeFileSync(path + ".lock", JSON.stringify(otherLock(-5_000)));
    age(path + ".lock", -60_000);
    const lim = durableLimiter(path);
    expect(lim.onceRefusal).toBe(null);
    expect(lockOf(path).id).toBe(lim.id);
    expect(await redeem(lim)).toEqual({ ok: true });
    lim.close();
  });

  for (const [label, text] of [
    ["empty", ""],
    ["not JSON", "12345 0000000000000000"],
    ["no expiry", JSON.stringify({ id: "f".repeat(32), host: "h", pid: 1, start: 1 })],
    ["a non-numeric expiry", JSON.stringify({ id: "f".repeat(32), host: "h", pid: 1, start: 1, expires: "soon" })],
    ["no holder id", JSON.stringify({ host: "h", pid: 1, start: 1, expires: 1 })],
  ]) {
    it(`a lock whose lease cannot be read (${label}) is refused and left alone, even with an old mtime`, async () => {
      const path = journalPath();
      writeFileSync(path + ".lock", text);
      age(path + ".lock", 10 * LOCK_LEASE_MS);
      const lim = durableLimiter(path);
      expect(lim.onceRefusal).toBe("run_once_store_locked");
      expect(await redeem(lim)).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
      expect(readFileSync(path + ".lock", "utf8")).toBe(text);
      lim.close();
    });
  }

  it("the heartbeat renews the recorded lease and keeps the holder id", () => {
    const path = journalPath();
    const lim = durableLimiter(path);
    const rec = lockOf(path);
    writeFileSync(path + ".lock", JSON.stringify({ ...rec, expires: Date.now() + 1_000 }));
    lim.heartbeat();
    const renewed = lockOf(path);
    expect(renewed.id).toBe(lim.id);
    expect(renewed.expires >= Date.now() + LOCK_LEASE_MS - 1_000).toBe(true);
    expect(lim.ownsLock()).toBe(true);
    lim.close();
  });

  it("a second limiter in this process never takes a journal held here, even after the holder's recorded lease lapsed", async () => {
    const path = journalPath();
    // A lease long enough that a slow fsync under a loaded test run cannot lapse it during the
    // first limiter's own acquisition (50 ms did, and made this test flaky).
    const first = new LocalLimiter({ journalPath: path, leaseMs: 600 });
    expect(first.onceRefusal).toBe(null);
    // The holder's heartbeat stalls; its recorded lease lapses.
    clearInterval(first.timer);
    await new Promise((r) => setTimeout(r, 800));
    expect(JSON.parse(readFileSync(path + ".lock", "utf8")).expires < Date.now()).toBe(true);
    const second = new LocalLimiter({ journalPath: path, leaseMs: 600 });
    expect(second.onceRefusal).toBe("run_once_store_locked");
    expect(lockOf(path).id).toBe(first.id);
    second.close();
    first.close();
  });

  it("a holder whose own recorded lease has lapsed refuses the redemption (another owner may take the journal)", async () => {
    const path = journalPath();
    const lim = durableLimiter(path);
    if (lim.timer) clearInterval(lim.timer);
    writeFileSync(path + ".lock", JSON.stringify({ ...lockOf(path), expires: Date.now() - 1_000 }));
    expect(lim.ownsLock()).toBe(false);
    // ownsLock is false, so this redemption does not run.
    const a = approval("apr_00112233445566c3");
    expect(await redeem(lim, a)).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
    expect(readFileSync(path, "utf8")).not.toContain(a.approval_id);
    lim.close();
  });
});

describe("T1.16 durability finding 3: an absent or replaced journal is never read as empty", () => {
  it("a fresh journal is created with a header naming its id, and the id is kept beside it", async () => {
    const path = journalPath();
    const lim = durableLimiter(path);
    expect(lim.onceRefusal).toBe(null);
    const header = JSON.parse(readFileSync(path, "utf8").split("\n")[0]);
    expect(header.journal).toMatch(/^[0-9a-f]{32}$/);
    expect(readFileSync(path + ".id", "utf8")).toBe(header.journal);
    expect(await redeem(lim)).toEqual({ ok: true });
    lim.close();
  });

  it("a journal deleted after a redemption: this limiter and a restarted one both refuse, and the id never runs again", async () => {
    const path = journalPath();
    const a = approval("apr_00112233445566c4");
    const lim = durableLimiter(path);
    expect(await redeem(lim, a)).toEqual({ ok: true });
    lim.close();
    unlinkSync(path);
    const after = durableLimiter(path);
    expect(after.onceRefusal).toBe("run_once_store_unreadable");
    expect(await redeem(after, a)).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    expect(existsSync(path)).toBe(false);
    after.close();
  });

  it("a journal deleted under a running limiter is refused at the next redemption", async () => {
    const path = journalPath();
    const a = approval("apr_00112233445566c5");
    const lim = durableLimiter(path);
    expect(await redeem(lim, a)).toEqual({ ok: true });
    unlinkSync(path);
    unlinkSync(path + ".id");
    expect(await redeem(lim, approval("apr_00112233445566c6"))).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    lim.close();
  });

  it("a journal emptied (truncated) after it existed is refused", async () => {
    const path = journalPath();
    const a = approval("apr_00112233445566c7");
    const lim = durableLimiter(path);
    expect(await redeem(lim, a)).toEqual({ ok: true });
    lim.close();
    writeFileSync(path, "");
    const after = durableLimiter(path);
    expect(await redeem(after, a)).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    after.close();
  });

  it("a journal replaced by another journal (another id) is refused", async () => {
    const path = journalPath();
    const a = approval("apr_00112233445566c8");
    const lim = durableLimiter(path);
    expect(await redeem(lim, a)).toEqual({ ok: true });
    lim.close();
    writeFileSync(path, JSON.stringify({ journal: "0".repeat(32) }) + "\n");
    const after = durableLimiter(path);
    expect(await redeem(after, a)).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    after.close();
  });

  it("a journal swapped together with its id file under a running limiter is refused (it has seen the old id)", async () => {
    const path = journalPath();
    const a = approval("apr_00112233445566cb");
    const lim = durableLimiter(path);
    expect(await redeem(lim, a)).toEqual({ ok: true });
    writeFileSync(path, JSON.stringify({ journal: "1".repeat(32) }) + "\n");
    writeFileSync(path + ".id", "1".repeat(32));
    expect(await redeem(lim, approval("apr_00112233445566cc"))).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    lim.close();
  });

  it("a journal whose id file is missing (a crash right after creating it) is adopted, and its records still count", async () => {
    const path = journalPath();
    const a = approval("apr_00112233445566ca");
    const lim = durableLimiter(path);
    expect(await redeem(lim, a)).toEqual({ ok: true });
    lim.close();
    const id = readFileSync(path + ".id", "utf8");
    unlinkSync(path + ".id");
    const after = durableLimiter(path);
    expect(after.onceRefusal).toBe(null);
    expect(readFileSync(path + ".id", "utf8")).toBe(id);
    expect(await redeem(after, a)).toEqual({ ok: false, reason: "approval_already_used" });
    after.close();
  });
});

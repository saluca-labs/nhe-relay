// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16 review of PR #12 at 85107f1, host/local-limiter.js: the journal lock lease (ownsLock,
// takeNow) is wall-clock best effort, so a holder that stalls past its lease (a GC pause, a
// suspended VM, a clock running slow against the other host's) still believes it owns the
// journal, and a stalled holder is refused only after the fact. The fix is a fence token kept in
// the journal: each owner appends {"fence": n} one above the highest marker, and every redemption
// reads the journal before and after its write; a newer fence in it is a refusal and the call
// does not run. These tests make the stall explicit: a second process takes the journal over in
// the middle of the first holder's work, and then the first holder's lock record is put back
// as live (its own clock, or a stalled heartbeat, says the lease is still its own), so only the
// fence can stop it.

import { describe, it, expect } from "./expect.js";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { LocalLimiter, LOCK_LEASE_MS } from "../host/local-limiter.js";
import { windowKey } from "../src/limiter-core.js";
import { redeemApproval, approvalOnceRule } from "../src/harness/approval-channel.js";
import { durableLimiter, journalPath } from "./support/durable-limiter.js";

const LIMITER_URL = new URL("../host/local-limiter.js", import.meta.url).href;
const CHANNEL_URL = new URL("../src/harness/approval-channel.js", import.meta.url).href;

const approval = (id) => ({ approval_id: id, ts: Math.floor(Date.now() / 1000) });
const redeem = (lim, a) => redeemApproval({ take: (r) => lim.take(r) }, a);
const lockText = (path) => readFileSync(path + ".lock", "utf8");
const fences = (path) =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.startsWith('{"fence":'))
    .map((l) => JSON.parse(l).fence);

/** Make the holder's recorded lease look lapsed to everyone else (the holder has stalled). */
function lapse(path) {
  const rec = JSON.parse(lockText(path));
  writeFileSync(path + ".lock", JSON.stringify({ ...rec, expires: Date.now() - 1_000 }));
}

/** Put the stalled holder's lock record back with a live lease: its own clock says it still owns. */
function liveAgain(path, text) {
  writeFileSync(path + ".lock", JSON.stringify({ ...JSON.parse(text), expires: Date.now() + LOCK_LEASE_MS }));
}

/**
 * A separate node process takes the (lapsed) journal over and, if `id` is given, redeems that
 * approval id; it exits WITHOUT releasing. Returns {refusal, redeemed}.
 */
function newerOwner(path, id = null, ts = Math.floor(Date.now() / 1000)) {
  const code = `import { LocalLimiter } from ${JSON.stringify(LIMITER_URL)};
import { redeemApproval } from ${JSON.stringify(CHANNEL_URL)};
const l = new LocalLimiter({ journalPath: process.env.JP });
let redeemed = null;
if (process.env.ID) redeemed = await redeemApproval({ take: (x) => l.take(x) }, { approval_id: process.env.ID, ts: Number(process.env.TS) });
process.stdout.write(JSON.stringify({ refusal: l.onceRefusal, redeemed }));
process.exit(0);`;
  const env = { ...process.env, JP: path, TS: String(ts) };
  if (id) env.ID = id;
  else delete env.ID;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8" });
  return JSON.parse(r.stdout);
}

describe("T1.16 fence: every owner of the journal takes a higher fence token", () => {
  it("the first owner writes fence 1, a later owner one above the highest, across restarts", () => {
    const path = journalPath();
    const first = durableLimiter(path);
    expect(first.fence).toBe(1);
    first.close();
    const second = durableLimiter(path);
    expect(second.fence).toBe(2);
    second.close();
    expect(fences(path)).toEqual([1, 2]);
  });

  it("a journal marker that is not a positive integer makes the journal unreadable (refused)", async () => {
    const path = journalPath();
    durableLimiter(path).close();
    appendFileSync(path, JSON.stringify({ fence: "9" }) + "\n");
    const lim = durableLimiter(path);
    expect(lim.onceRefusal).toBe("run_once_store_unreadable");
    expect(await redeem(lim, approval("apr_00112233445566f0"))).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    lim.close();
  });
});

describe("T1.16 fence: a stalled holder never runs a call after losing the journal", () => {
  it("stalled before a redemption: a newer owner took the journal, the stalled holder's lease looks live again, its redemption is refused", async () => {
    const path = journalPath();
    const stalled = durableLimiter(path);
    if (stalled.timer) clearInterval(stalled.timer);
    const mine = lockText(path);
    lapse(path);
    expect(newerOwner(path).refusal).toBe(null);
    // The stalled holder wakes up; its clock (or a stalled heartbeat) says the lease is its own.
    liveAgain(path, mine);
    expect(stalled.ownsLock()).toBe(true);
    const a = approval("apr_00112233445566f1");
    expect(await redeem(stalled, a)).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
    stalled.close();
  });

  it("stalled between its checks and its write: the newer owner redeems the same id, the stalled holder's write lands, its read-back refuses; the id runs once", async () => {
    const path = journalPath();
    const a = approval("apr_00112233445566f2");
    let newer = null;
    let mine = null;
    const stalled = new LocalLimiter({
      journalPath: path,
      beforeAppend: () => {
        // The stall: the lease lapses, another process takes the journal and redeems `a`.
        lapse(path);
        newer = newerOwner(path, a.approval_id, a.ts);
        liveAgain(path, mine);
      },
    });
    if (stalled.timer) clearInterval(stalled.timer);
    mine = lockText(path);
    const result = await redeem(stalled, a);
    expect(newer.redeemed).toEqual({ ok: true });
    expect(result).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
    // Exactly one of the two ran the call.
    expect([newer.redeemed, result].filter((r) => r.ok === true).length).toBe(1);
    stalled.close();
  });

  it("the newer owner's marker lands after the stalled holder's record: the newer owner sees the record and refuses the id", async () => {
    const path = journalPath();
    const a = approval("apr_00112233445566f3");
    const first = durableLimiter(path);
    expect(await redeem(first, a)).toEqual({ ok: true });
    if (first.timer) clearInterval(first.timer);
    lapse(path);
    expect(newerOwner(path, a.approval_id, a.ts).redeemed).toEqual({ ok: false, reason: "approval_already_used" });
    first.close();
  });

  it("a stalled holder's compaction never erases a newer owner's redemption (the journal changed after it was judged: put back, refused)", async () => {
    const path = journalPath();
    const old = Date.now() - 3 * 86_400_000;
    const b = approval("apr_00112233445566f5");
    let newer = null;
    let mine = null;
    const stalled = new LocalLimiter({
      journalPath: path,
      io: {
        // Pretend the directory can be fsynced (Node on Windows cannot), so compaction runs.
        fsyncDir: () => {},
        // The stall: after the compacted copy is written and before the journal is replaced.
        fsync: (_fd, p) => {
          if (!p.endsWith(".tmp") || newer !== null) return;
          lapse(path);
          newer = newerOwner(path, b.approval_id, b.ts);
          liveAgain(path, mine);
        },
      },
    });
    if (stalled.timer) clearInterval(stalled.timer);
    mine = lockText(path);
    appendFileSync(path, JSON.stringify({ k: windowKey(approvalOnceRule("apr_00112233445566f9", Math.floor(old / 1000)), old), n: 1 }) + "\n");
    // This redemption is journalled and read back before prune() compacts, so it runs.
    expect(await redeem(stalled, approval("apr_00112233445566f4"))).toEqual({ ok: true });
    expect(newer.redeemed).toEqual({ ok: true });
    // The newer owner's record and fence are still in the journal; the stalled holder refuses.
    expect(readFileSync(path, "utf8")).toContain(`approval_once:${b.approval_id}|`);
    expect(Math.max(...fences(path))).toBe(2);
    expect(stalled.onceRefusal === null).toBe(false);
    stalled.close();
    // A later owner still finds `b` used.
    expect(newerOwner(path, b.approval_id, b.ts).redeemed).toEqual({ ok: false, reason: "approval_already_used" });
  });

  it("a stalled heartbeat never overwrites the newer owner's lock, and gives the journal up", () => {
    const path = journalPath();
    let newerLock = null;
    const stalled = new LocalLimiter({
      journalPath: path,
      beforeRenew: () => {
        lapse(path);
        expect(newerOwner(path).refusal).toBe(null);
        newerLock = lockText(path);
      },
    });
    if (stalled.timer) clearInterval(stalled.timer);
    stalled.heartbeat();
    expect(lockText(path)).toBe(newerLock);
    expect(stalled.lockPath).toBe(null);
    expect(stalled.onceRefusal).toBe("run_once_store_locked");
    stalled.close();
    expect(lockText(path)).toBe(newerLock);
  });

  it("a redemption record that is not in the journal at read-back (rolled back after the write) is refused", async () => {
    const path = journalPath();
    let snapshot = null;
    const lim = new LocalLimiter({
      journalPath: path,
      beforeAppend: () => {
        snapshot = readFileSync(path, "utf8");
      },
      io: {
        // Between the write and its fsync, the journal goes back to what it held before the write.
        fsync: (_fd, p) => {
          if (p === path && snapshot !== null) writeFileSync(path, snapshot);
        },
      },
    });
    const a = approval("apr_00112233445566f7");
    expect(await redeem(lim, a)).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    expect(readFileSync(path, "utf8")).not.toContain(a.approval_id);
    lim.close();
  });

  it("a journal swapped with its id file under a holder is refused even when it copies the holder's fence marker (another journal id)", async () => {
    const path = journalPath();
    const lim = durableLimiter(path);
    expect(await redeem(lim, approval("apr_00112233445566f8"))).toEqual({ ok: true });
    writeFileSync(path, JSON.stringify({ journal: "2".repeat(32) }) + "\n" + JSON.stringify({ fence: lim.fence }) + "\n");
    writeFileSync(path + ".id", "2".repeat(32));
    expect(await redeem(lim, approval("apr_00112233445566fa"))).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    lim.close();
  });

  it("the journal rolled back under a holder (its own fence marker gone) is refused, never read as ours", async () => {
    const path = journalPath();
    const lim = durableLimiter(path);
    const text = readFileSync(path, "utf8");
    writeFileSync(path, text.split("\n").filter((l) => !l.startsWith('{"fence":')).join("\n"));
    expect(await redeem(lim, approval("apr_00112233445566f6"))).toEqual({ ok: false, reason: "approval_run_once_store_unreadable" });
    lim.close();
  });
});

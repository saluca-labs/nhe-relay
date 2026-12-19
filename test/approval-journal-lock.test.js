// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16 review round of 2026-12-09 (PR #12 at 7681a34), host/local-limiter.js journal lock:
//   (1) the lock owner was the pid alone, and a lock naming our own pid was taken over. Two relay
//       containers sharing the journal volume both run as pid 1, so the second one took over the
//       live lock and both could redeem the same approval id (ADP-6 run once broken);
//   (2) the stale-lock takeover (read pid, unlink, O_EXCL) was not atomic: a racer's fresh lock
//       could be unlinked by a process that had judged the OLD lock stale, and both held the
//       journal.
// The lock now holds an owner token (random id, host, pid, process start time), staleness is a
// lapsed lease (the expiry the lock file records, not its mtime: review round of 2026-12-16), the takeover renames the lock to a private claim and checks it is the
// stale lock that was judged, and ownership is re-checked after O_EXCL and around every
// redemption.

import { describe, it, expect } from "./expect.js";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { hostname } from "node:os";
import { LocalLimiter, ownerToken, LOCK_LEASE_MS } from "../host/local-limiter.js";
import { windowKey } from "../src/limiter-core.js";
import { redeemApproval, approvalOnceRule } from "../src/harness/approval-channel.js";
import { durableLimiter, journalPath } from "./support/durable-limiter.js";

const LIMITER_URL = new URL("../host/local-limiter.js", import.meta.url).href;
const CHANNEL_URL = new URL("../src/harness/approval-channel.js", import.meta.url).href;

const approval = (id = "apr_00112233445566aa") => ({ approval_id: id, ts: Math.floor(Date.now() / 1000) });
const redeem = (lim, a = approval()) => redeemApproval({ take: (r) => lim.take(r) }, a);

/**
 * A lock file written by "another owner" (an owner token), with a recorded lease that is live
 * unless `ageMs` puts its expiry that far in the past (the lease is the recorded expiry, never
 * the file's mtime; see approval-journal-durability.test.js). Returns the text written.
 */
function plantLock(path, token, ageMs = 0) {
  const text = JSON.stringify({ ...JSON.parse(token), expires: ageMs > 0 ? Date.now() - ageMs : Date.now() + LOCK_LEASE_MS });
  writeFileSync(path + ".lock", text);
  return text;
}

/** A sibling's lock record with a live lease (the text written to the lock file). */
const liveLock = () => JSON.stringify({ ...JSON.parse(siblingToken()), expires: Date.now() + LOCK_LEASE_MS });

/** The holder id the lock file records. */
const lockId = (path) => JSON.parse(readFileSync(path + ".lock", "utf8")).id;

/** Another process's token that shares our host AND our pid (a sibling container, both pid 1). */
const siblingToken = () => JSON.stringify({ id: "f".repeat(32), host: hostname(), pid: process.pid, start: 1 });

/** Run a separate node process that opens a limiter on `path` and exits WITHOUT releasing it. */
function racerTakes(path) {
  const code = `import { LocalLimiter } from ${JSON.stringify(LIMITER_URL)};
const l = new LocalLimiter({ journalPath: process.env.JP });
process.stdout.write(JSON.stringify({ refusal: l.onceRefusal, token: l.token, id: l.id }));
process.exit(0);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, JP: path }, encoding: "utf8" });
  return JSON.parse(r.stdout);
}

describe("T1.16 lock finding 1: the lock owner is a token, never the pid alone", () => {
  it("the lock holds an owner token with a random id, the host, the pid and the process start time", () => {
    const path = journalPath();
    const lim = durableLimiter(path);
    const tok = JSON.parse(readFileSync(path + ".lock", "utf8"));
    expect(tok.id).toMatch(/^[0-9a-f]{32}$/);
    expect(tok.host).toBe(hostname());
    expect(tok.pid).toBe(process.pid);
    expect(Number.isSafeInteger(tok.start) && tok.start > 0).toBe(true);
    expect(JSON.parse(ownerToken()).id === tok.id).toBe(false);
    lim.close();
  });

  it("a live lock that names OUR pid and host (a sibling container, both pid 1) is not taken over", async () => {
    const path = journalPath();
    const sibling = plantLock(path, siblingToken());
    const lim = durableLimiter(path);
    expect(lim.onceRefusal).toBe("run_once_store_locked");
    expect(await redeem(lim)).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
    expect(readFileSync(path + ".lock", "utf8")).toBe(sibling);
    lim.close();
    // close() never removes a lock it does not own.
    expect(readFileSync(path + ".lock", "utf8")).toBe(sibling);
  });

  it("a fresh lock naming a pid that is not alive HERE is still held (another pid namespace may run it)", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const path = journalPath();
    plantLock(path, JSON.stringify({ id: "e".repeat(32), host: hostname(), pid: dead, start: 1 }));
    const lim = durableLimiter(path);
    expect(await redeem(lim)).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
    lim.close();
  });

  it("a lock whose lease has lapsed (no heartbeat) is taken over, and the journal it guarded is kept", async () => {
    const path = journalPath();
    const used = approval("apr_00112233445566ab");
    const before = durableLimiter(path);
    expect(await redeem(before, used)).toEqual({ ok: true });
    before.close();
    plantLock(path, siblingToken(), LOCK_LEASE_MS + 5_000);
    const lim = durableLimiter(path);
    expect(lim.onceRefusal).toBe(null);
    expect(lockId(path)).toBe(lim.id);
    expect(await redeem(lim, used)).toEqual({ ok: false, reason: "approval_already_used" });
    expect(await redeem(lim)).toEqual({ ok: true });
    lim.close();
  });

  it("the heartbeat renews the lease, so a held lock never looks stale to another limiter", () => {
    const path = journalPath();
    const lim = durableLimiter(path);
    // Our recorded lease is about to end; the heartbeat moves its expiry a full lease ahead.
    writeFileSync(path + ".lock", JSON.stringify({ ...JSON.parse(readFileSync(path + ".lock", "utf8")), expires: Date.now() + 1_000 }));
    lim.heartbeat();
    expect(JSON.parse(readFileSync(path + ".lock", "utf8")).expires > Date.now() + LOCK_LEASE_MS - 1_000).toBe(true);
    const racer = racerTakes(path);
    expect(racer.refusal).toBe("run_once_store_locked");
    expect(lim.ownsLock()).toBe(true);
    lim.close();
  });

  it("a limiter that found the journal held takes it at its next redemption once the owner has released it", async () => {
    const path = journalPath();
    const first = durableLimiter(path);
    const second = durableLimiter(path);
    expect(await redeem(second)).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
    expect(await redeem(first)).toEqual({ ok: true });
    first.close();
    // The id the first owner redeemed is still used for the second.
    expect(await redeem(second)).toEqual({ ok: false, reason: "approval_already_used" });
    expect(await redeem(second, approval("apr_00112233445566ac"))).toEqual({ ok: true });
    second.close();
  });
});

describe("T1.16 lock finding 2: the stale-lock takeover is atomic", () => {
  it("race: a racer takes the stale lock between our stale check and our takeover; we do not take the journal and its lock stays", async () => {
    const path = journalPath();
    plantLock(path, siblingToken(), LOCK_LEASE_MS + 5_000);
    let racer = null;
    const lim = new LocalLimiter({ journalPath: path, beforeTakeover: () => { racer = racerTakes(path); } });
    expect(racer.refusal).toBe(null);
    expect(lim.onceRefusal).toBe("run_once_store_locked");
    expect(existsSync(path + ".lock")).toBe(true);
    expect(lockId(path)).toBe(racer.id);
    expect(await redeem(lim)).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
    lim.close();
    expect(lockId(path)).toBe(racer.id);
  });

  it("race: the lock moves to another owner after we hold it; the next redemption is refused and does not run", async () => {
    const path = journalPath();
    const lim = durableLimiter(path);
    expect(await redeem(lim)).toEqual({ ok: true });
    const other = liveLock();
    writeFileSync(path + ".lock", other);
    expect(await redeem(lim, approval("apr_00112233445566ad"))).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
    expect(readFileSync(path, "utf8")).not.toContain("apr_00112233445566ad");
    lim.close();
    expect(readFileSync(path + ".lock", "utf8")).toBe(other);
  });

  it("race: another owner's token replaces ours right after our O_EXCL create; we do not take the journal", async () => {
    const path = journalPath();
    const other = liveLock();
    const lim = new LocalLimiter({ journalPath: path, afterLockWrite: (lp) => writeFileSync(lp, other) });
    expect(lim.onceRefusal).toBe("run_once_store_locked");
    expect(lim.lockPath).toBe(null);
    expect(await redeem(lim)).toEqual({ ok: false, reason: "approval_run_once_store_locked" });
    lim.close();
    expect(readFileSync(path + ".lock", "utf8")).toBe(other);
  });

  it("close() never removes a lock that another owner holds by then", () => {
    const path = journalPath();
    const lim = durableLimiter(path);
    const other = liveLock();
    writeFileSync(path + ".lock", other);
    lim.close();
    expect(readFileSync(path + ".lock", "utf8")).toBe(other);
  });

  it("a redemption another owner wrote to the journal is seen before the next redemption", async () => {
    const path = journalPath();
    const lim = durableLimiter(path);
    const a = approval("apr_00112233445566ae");
    // Another owner (an earlier holder of this journal) redeemed `a`: its record is in the file.
    appendFileSync(path, JSON.stringify({ k: windowKey(approvalOnceRule(a.approval_id, a.ts), Date.now()), n: 1 }) + "\n");
    expect(await redeem(lim, a)).toEqual({ ok: false, reason: "approval_already_used" });
    lim.close();
  });

  it("many processes racing for one stale lock: at most one redeems the approval id", async () => {
    const path = journalPath();
    plantLock(path, siblingToken(), LOCK_LEASE_MS + 5_000);
    const code = `import { LocalLimiter } from ${JSON.stringify(LIMITER_URL)};
import { redeemApproval } from ${JSON.stringify(CHANNEL_URL)};
const l = new LocalLimiter({ journalPath: process.env.JP });
const r = await redeemApproval({ take: (x) => l.take(x) }, { approval_id: "apr_0011223344556699", ts: Number(process.env.TS) });
process.stdout.write(JSON.stringify(r));
process.exit(0);`;
    const ts = String(Math.floor(Date.now() / 1000));
    const run = () => new Promise((resolve) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, JP: path, TS: ts } });
      let out = "";
      p.stdout.on("data", (d) => { out += d; });
      p.on("close", () => resolve(out));
    });
    const outs = await Promise.all(Array.from({ length: 6 }, run));
    const results = outs.map((o) => JSON.parse(o));
    expect(results.filter((r) => r.ok === true).length <= 1).toBe(true);
    for (const r of results) if (r.ok !== true) expect(["approval_run_once_store_locked", "approval_already_used"]).toContain(r.reason);
  }, 60_000);
});

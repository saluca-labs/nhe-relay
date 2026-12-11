// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// In-process limiter for self-hosted (Node) deployments. The Cloudflare Worker uses a Durable
// Object for strongly consistent counters; on Node, a single-process Map is equally consistent
// and needs no external store. The core logic (limiter-core.js) is runtime-agnostic: it takes
// any CounterStore. This module provides one, plus pruning, behind the same fetch-style
// interface the Worker entry expects (POST /take with rules as JSON).
//
// It lives under host/, not src/: it imports node:fs, node:crypto and node:os, and src/ runs in
// the Cloudflare Worker, which has no Node modules (worker-ci "Zero dependencies"). The Worker
// code never imports it; host/server.js builds one and injects it as env.LIMITER, the same
// fetch-style binding the Worker gets from its Durable Object.
//
// Run-once approvals (T1.16, ADP-6) need more than an in-process Map: a restart would forget
// which approval ids were already redeemed, and a second process would keep its own Map, so a
// signed approval could run again inside its TTL. The approval_once counters are therefore
// refused (fail closed, "run_once_not_durable") unless the limiter is given a journal file
// (the Node host passes NHE_RELAY_APPROVAL_JOURNAL; with it unset, every supervised call is
// refused, run once is never assumed):
//   - every approval_once counter is appended to the journal and fsynced BEFORE take() says ok,
//     and the journal is read back at start and again before every redemption, so a restart
//     or a later owner still knows every redeemed id;
//   - the journal is held under an exclusive lock file (<journal>.lock), created with O_EXCL and
//     holding an owner token: a random id plus host, pid and process start time. The pid is
//     never the owner on its own: two relay containers sharing the journal volume both run as
//     pid 1, so "the lock names my pid" says nothing about who holds it.
//   - the owner keeps a lease on the lock by touching its mtime every leaseMs / 3. A lock is
//     stale only when its lease has lapsed (mtime older than leaseMs); a live owner, on any
//     host or in any container, is never taken over. A limiter that finds the lock held keeps
//     refusing approval_once rules ("run_once_store_locked") and tries again at its next
//     redemption, so a restarted container takes the journal back once the old lease lapses.
//   - the takeover of a stale lock is atomic: the lock is renamed to a private claim name
//     (only one racer can move a given file), and the claimed file must still hold the stale
//     token that was judged; if it holds anything else (a racer's fresh lock) it is put back
//     and the journal is not taken. After O_EXCL the token is read back, and before and after
//     every redemption the lock must still hold this owner's token, else the redemption is
//     refused and the call does not run.
//   - a journal that cannot be read or written is a refusal ("run_once_store_unreadable"),
//     never a pass.
// Other counters (rate limits, spend) stay in memory, as before.

import { openSync, closeSync, writeSync, fsyncSync, readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, statSync, utimesSync, linkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { takeAll, windowKey } from "../src/limiter-core.js";

const DAY = 86_400;
/** Counter key prefix of the run-once approval rules (approval-channel.js approvalOnceRule). */
const ONCE_PREFIX = "approval_once:";
/** Default lease on the journal lock: a lock untouched for this long is stale. */
export const LOCK_LEASE_MS = 30_000;
/** When this process started (ms since the epoch), part of the owner token. */
const PROCESS_START_MS = Math.round(Date.now() - process.uptime() * 1000);

/** Journal paths locked by a limiter in THIS process (a second one on the same path is refused). */
const heldHere = new Set();

/** A fresh owner token: random id, host, pid and process start time (never the pid alone). */
export function ownerToken() {
    return JSON.stringify({ id: randomBytes(16).toString("hex"), host: hostname(), pid: process.pid, start: PROCESS_START_MS });
}

/** The lock file's text and mtime, or null when there is no lock file. Throws on other errors. */
function readLock(lockPath) {
    try {
        const text = readFileSync(lockPath, "utf8");
        return { text, mtimeMs: statSync(lockPath).mtimeMs };
    } catch (e) {
        if (e?.code === "ENOENT") return null;
        throw e;
    }
}

/**
 * A Map-backed counter store with the pruning the Durable Object does.
 * One instance per server process. Run-once approval counters need a journal (see above).
 */
export class LocalLimiter {
    /**
     * @param {{journalPath?: string, leaseMs?: number, beforeTakeover?: (lockPath: string) => void, afterLockWrite?: (lockPath: string) => void}} [opts]
     *   journalPath: file that makes approval_once counters durable and single-owner. Without
     *   it, approval_once rules are refused. leaseMs: lock lease (default LOCK_LEASE_MS).
     *   beforeTakeover: test hook, called after a lock is judged stale and before it is taken
     *   over (lets a test put a racer in that window). afterLockWrite: test hook, called after
     *   our token is written to a freshly created lock and before ownership is re-checked.
     */
    constructor(opts = {}) {
        this.counts = new Map();
        this.lastPruned = 0;
        this.queue = Promise.resolve();
        this.journalPath = typeof opts.journalPath === "string" && opts.journalPath ? opts.journalPath : null;
        this.leaseMs = Number.isSafeInteger(opts.leaseMs) && opts.leaseMs > 0 ? opts.leaseMs : LOCK_LEASE_MS;
        this.beforeTakeover = typeof opts.beforeTakeover === "function" ? opts.beforeTakeover : null;
        this.afterLockWrite = typeof opts.afterLockWrite === "function" ? opts.afterLockWrite : null;
        this.token = ownerToken();
        this.closed = false;
        this.timer = null;
        /** Why approval_once rules are refused, or null when the journal is usable. */
        this.onceRefusal = this.journalPath ? null : "run_once_not_durable";
        this.lockPath = null;
        if (this.journalPath) this.openJournal();
    }

    /** Take the journal lock and load the journal. Sets onceRefusal. */
    openJournal() {
        const refusal = this.acquireLock();
        if (refusal !== null) {
            this.onceRefusal = refusal;
            return;
        }
        this.onceRefusal = this.loadJournal() ? null : "run_once_store_unreadable";
    }

    /** True when the lock file holds this limiter's owner token. */
    ownsLock() {
        try {
            return readFileSync(this.journalPath + ".lock", "utf8") === this.token;
        } catch {
            return false;
        }
    }

    /** Take the lock with O_EXCL, taking over a stale one atomically. Returns a refusal or null. */
    acquireLock() {
        const lockPath = this.journalPath + ".lock";
        if (heldHere.has(lockPath)) return "run_once_store_locked";
        for (let attempt = 0; attempt < 3; attempt++) {
            let fd;
            try {
                fd = openSync(lockPath, "wx");
            } catch (e) {
                if (e?.code !== "EEXIST") return "run_once_store_unreadable";
                let seen;
                try {
                    seen = readLock(lockPath);
                } catch {
                    return "run_once_store_locked";
                }
                if (seen === null) continue; // released meanwhile: try O_EXCL again
                const age = Date.now() - seen.mtimeMs;
                if (!(age > this.leaseMs)) return "run_once_store_locked";
                if (this.beforeTakeover) this.beforeTakeover(lockPath);
                if (!this.takeOverStale(lockPath, seen.text)) return "run_once_store_locked";
                continue;
            }
            try {
                writeSync(fd, this.token);
                fsyncSync(fd);
            } catch {
                return "run_once_store_unreadable";
            } finally {
                closeSync(fd);
            }
            if (this.afterLockWrite) this.afterLockWrite(lockPath);
            // Re-check after O_EXCL: the lock must still hold our token (a racer cannot have
            // moved it away and put its own in).
            if (!this.ownsLock()) return "run_once_store_locked";
            this.lockPath = lockPath;
            heldHere.add(lockPath);
            this.timer = setInterval(() => this.heartbeat(), Math.max(1, Math.floor(this.leaseMs / 3)));
            this.timer.unref?.();
            return null;
        }
        return "run_once_store_locked";
    }

    /**
     * Remove a stale lock, atomically: rename it to a private claim name, then check the claimed
     * file is the stale lock that was judged. Returns true when the slot is free to O_EXCL again.
     */
    takeOverStale(lockPath, staleText) {
        const claim = `${lockPath}.claim-${randomBytes(8).toString("hex")}`;
        try {
            renameSync(lockPath, claim);
        } catch (e) {
            // ENOENT: another racer moved it first; go back to O_EXCL. Anything else: refuse.
            return e?.code === "ENOENT";
        }
        let moved = null;
        try {
            moved = readFileSync(claim, "utf8");
        } catch {
            // unreadable claim: treat as not the stale lock
        }
        if (moved === staleText) {
            try {
                unlinkSync(claim);
            } catch {
                // a leftover claim file holds no lock
            }
            return true;
        }
        // We moved a lock that is not the one judged stale (a racer's fresh lock). Put it back
        // (link fails if a lock already stands there again) and do not take the journal.
        try {
            linkSync(claim, lockPath);
        } catch {
            // the slot is taken again; its owner keeps it, the moved owner loses at its next check
        }
        try {
            unlinkSync(claim);
        } catch {
            // nothing to clean
        }
        return false;
    }

    /** Renew the lease (touch the lock) while this limiter still owns it; else give it up. */
    heartbeat() {
        if (!this.lockPath) return;
        if (!this.ownsLock()) {
            this.dropLock();
            return;
        }
        try {
            const now = new Date();
            utimesSync(this.lockPath, now, now);
        } catch {
            this.dropLock();
        }
    }

    /** Forget the lock without touching the file (it is not ours any more). */
    dropLock() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        if (this.lockPath) heldHere.delete(this.lockPath);
        this.lockPath = null;
        this.onceRefusal = "run_once_store_locked";
    }

    /** Read the journal into the counters (max per key). Returns false when it is unreadable. */
    loadJournal() {
        try {
            if (existsSync(this.journalPath)) {
                for (const line of readFileSync(this.journalPath, "utf8").split("\n")) {
                    if (line === "") continue;
                    const rec = JSON.parse(line);
                    if (typeof rec?.k !== "string" || !rec.k.startsWith(ONCE_PREFIX) || !Number.isSafeInteger(rec.n) || rec.n < 0)
                        throw new Error("bad journal record");
                    this.counts.set(rec.k, Math.max(rec.n, this.counts.get(rec.k) ?? 0));
                }
            }
            return true;
        } catch {
            return false;
        }
    }

    /** Release the journal lock (tests, clean shutdown). Run-once rules are refused afterwards. */
    close() {
        this.closed = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        if (this.lockPath) {
            // Remove the lock only while it is still ours: never another owner's.
            if (this.ownsLock()) {
                try {
                    unlinkSync(this.lockPath);
                } catch {
                    // already gone
                }
            }
            heldHere.delete(this.lockPath);
            this.lockPath = null;
        }
        if (this.journalPath) this.onceRefusal = "run_once_store_locked";
    }

    get(k) {
        return Promise.resolve(this.counts.get(k));
    }

    put(entries) {
        for (const [k, v] of Object.entries(entries)) this.counts.set(k, v);
        return Promise.resolve();
    }

    list(limit) {
        const out = new Map();
        for (const [k, v] of this.counts) {
            if (out.size >= limit) break;
            out.set(k, v);
        }
        return Promise.resolve(out);
    }

    delete(keys) {
        for (const k of keys) this.counts.delete(k);
        return Promise.resolve();
    }

    /** Append approval_once counters to the journal and fsync. Throws on any I/O error. */
    appendJournal(entries) {
        const fd = openSync(this.journalPath, "a");
        try {
            writeSync(fd, entries.map(([k, n]) => JSON.stringify({ k, n }) + "\n").join(""));
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
    }

    /** Prune windows older than two days, at most once an hour. */
    prune(now) {
        if (now - this.lastPruned <= 3_600_000) return;
        const cutoff = Math.floor(now / 1000) - 2 * DAY;
        let prunedOnce = false;
        for (const k of this.counts.keys()) {
            const start = Number(k.split("|")[2]);
            if (Number.isFinite(start) && start < cutoff) {
                this.counts.delete(k);
                if (k.startsWith(ONCE_PREFIX)) prunedOnce = true;
            }
        }
        this.lastPruned = now;
        // Compact the journal to the counters still live (write a new file, then rename over).
        if (prunedOnce && this.journalPath && this.onceRefusal === null) {
            try {
                const tmp = this.journalPath + ".tmp";
                const live = [...this.counts].filter(([k]) => k.startsWith(ONCE_PREFIX));
                writeFileSync(tmp, live.map(([k, n]) => JSON.stringify({ k, n }) + "\n").join(""));
                renameSync(tmp, this.journalPath);
            } catch {
                this.onceRefusal = "run_once_store_unreadable";
            }
        }
    }

    /**
     * Take every rule or none. Calls are serialized, so two concurrent takes of the same counter
     * can never both read it before either writes it.
     */
    take(rules) {
        const run = this.queue.then(() => this.takeNow(rules));
        this.queue = run.catch(() => {});
        return run;
    }

    async takeNow(rules) {
        const now = Date.now();
        const once = Array.isArray(rules) && rules.some((r) => typeof r?.key === "string" && r.key.startsWith(ONCE_PREFIX));
        // A limiter that found the journal held tries again (the old owner's lease may have lapsed).
        if (once && this.onceRefusal === "run_once_store_locked" && this.journalPath && !this.closed && !this.lockPath)
            this.openJournal();
        if (once && this.onceRefusal !== null) return { ok: false, refused: this.onceRefusal };
        if (once) {
            // The lock must still be ours, and the journal is read again, so a redemption made
            // by an earlier owner of this journal is always seen.
            if (!this.ownsLock()) {
                this.dropLock();
                return { ok: false, refused: "run_once_store_locked" };
            }
            if (!this.loadJournal()) {
                this.onceRefusal = "run_once_store_unreadable";
                return { ok: false, refused: "run_once_store_unreadable" };
            }
        }
        const result = await takeAll(this, rules, now);
        if (once && result.ok === true) {
            const entries = rules
                .filter((r) => r.key.startsWith(ONCE_PREFIX))
                .map((r) => {
                    const k = windowKey(r, now);
                    return [k, this.counts.get(k)];
                });
            try {
                this.appendJournal(entries);
            } catch {
                // Not written down, so not durable: refuse. The in-memory counter stays taken,
                // so this id cannot run in this process either (fail closed both ways).
                this.onceRefusal = "run_once_store_unreadable";
                return { ok: false, refused: "run_once_store_unreadable" };
            }
            // Still ours after the write? If the lock moved meanwhile, refuse: the id is burned,
            // the call does not run (fail closed).
            if (!this.ownsLock()) {
                this.dropLock();
                return { ok: false, refused: "run_once_store_locked" };
            }
        }
        this.prune(now);
        return result;
    }

    /** fetch-style interface, so the Worker entry can use it as a drop-in stub. */
    async fetch(request) {
        const url = new URL(request.url);
        if (request.method !== "POST" || url.pathname !== "/take")
            return new Response("not found", { status: 404 });
        let rules;
        try {
            rules = await request.json();
        } catch {
            return Response.json({ ok: false, refused: "rules_unreadable" });
        }
        if (!Array.isArray(rules))
            return Response.json({ ok: false, refused: "rules_unreadable" });
        return Response.json(await this.take(rules));
    }
}

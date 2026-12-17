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
//   - the journal's first line is a header naming a random journal id, and the same id is kept
//     beside it in <journal>.id. A journal that is missing, emptied, or carries another id
//     after one existed is a refusal ("run_once_store_unreadable"): an absent or replaced
//     journal never reads as empty (cannot tell is never a pass). A journal whose .id file is
//     missing (a crash right after the journal was created) is adopted from its own header;
//   - the journal is held under an exclusive lock file (<journal>.lock), created with O_EXCL. The
//     lock file records its holder (a random id plus host, pid and process start time) and the
//     lease expiry (ms since the epoch). The pid is never the owner on its own: two relay
//     containers sharing the journal volume both run as pid 1.
//   - the lease is the expiry the lock file records, never the file's mtime (an mtime is set by
//     another host's clock or file system and says nothing reliable about the holder). The
//     holder renews it every leaseMs / 3. A lock is stale only when its recorded lease has
//     lapsed; a lock whose lease cannot be read (empty, not JSON, no holder id, no numeric
//     expiry) is refused and left alone, never taken over. A holder whose own recorded lease has
//     lapsed no longer owns the journal (another owner may be taking it) and refuses until it
//     takes the lock again. A limiter that finds the lock held keeps refusing approval_once
//     rules ("run_once_store_locked") and tries again at its next redemption.
//   - the takeover of a stale lock is atomic: the lock is renamed to a private claim name
//     (only one racer can move a given file), and the claimed file must still hold the stale
//     record that was judged; if it holds anything else (a racer's fresh lock, or a renewal) it
//     is put back and the journal is not taken. After O_EXCL the record is read back, and
//     before and after every redemption the lock must still hold this owner's live lease, else
//     the redemption is refused and the call does not run.
//   - compaction (prune) writes the live records to a temp file, fsyncs it, renames it over the
//     journal and fsyncs the directory, so a crash leaves either the old journal or the new
//     one, never an empty one. A step that fails is a refusal. Where the directory cannot be
//     fsynced at all (Node on Windows returns EPERM), the journal is never compacted: it is
//     kept whole, which costs only its size.
//   - a journal that cannot be read or written is a refusal ("run_once_store_unreadable"),
//     never a pass.
// Other counters (rate limits, spend) stay in memory, as before.

import { openSync, closeSync, writeSync, fsyncSync, ftruncateSync, readFileSync, renameSync, unlinkSync, linkSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { takeAll, windowKey } from "../src/limiter-core.js";

const DAY = 86_400;
/** Counter key prefix of the run-once approval rules (approval-channel.js approvalOnceRule). */
const ONCE_PREFIX = "approval_once:";
/** Default lease on the journal lock: a lock whose recorded expiry has passed is stale. */
export const LOCK_LEASE_MS = 30_000;
/** When this process started (ms since the epoch), part of the owner record. */
const PROCESS_START_MS = Math.round(Date.now() - process.uptime() * 1000);
const ID_RE = /^[0-9a-f]{32}$/;

/** Journal paths locked by a limiter in THIS process (a second one on the same path is refused). */
const heldHere = new Set();

/** A fresh owner identity, as JSON: random id, host, pid and process start time (never the pid alone). */
export function ownerToken() {
    return JSON.stringify({ id: randomBytes(16).toString("hex"), host: hostname(), pid: process.pid, start: PROCESS_START_MS });
}

/** The lock record in `text` ({id, expires, ...}), or null when its holder or lease cannot be read. */
export function parseLock(text) {
    let rec;
    try {
        rec = JSON.parse(text);
    } catch {
        return null;
    }
    if (rec === null || typeof rec !== "object" || typeof rec.id !== "string" || !ID_RE.test(rec.id)) return null;
    if (!Number.isSafeInteger(rec.expires) || rec.expires <= 0) return null;
    return rec;
}

/** The lock file's text, or null when there is no lock file. Throws on other errors. */
function readLock(lockPath) {
    try {
        return readFileSync(lockPath, "utf8");
    } catch (e) {
        if (e?.code === "ENOENT") return null;
        throw e;
    }
}

/** A file's text, or null when it does not exist. Throws on other errors. */
function readIfExists(path) {
    try {
        return readFileSync(path, "utf8");
    } catch (e) {
        if (e?.code === "ENOENT") return null;
        throw e;
    }
}

/** fsync a directory, so a rename or create in it survives a crash. Throws where unsupported. */
function fsyncDirectory(dir) {
    const fd = openSync(dir, "r");
    try {
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
}

/**
 * A Map-backed counter store with the pruning the Durable Object does.
 * One instance per server process. Run-once approval counters need a journal (see above).
 */
export class LocalLimiter {
    /**
     * @param {{journalPath?: string, leaseMs?: number, beforeTakeover?: (lockPath: string) => void, afterLockWrite?: (lockPath: string) => void, io?: {fsync?: (fd: number, path: string) => void, rename?: (from: string, to: string) => void, fsyncDir?: (dir: string) => void}}} [opts]
     *   journalPath: file that makes approval_once counters durable and single-owner. Without
     *   it, approval_once rules are refused. leaseMs: lock lease (default LOCK_LEASE_MS).
     *   beforeTakeover: test hook, called after a lock is judged stale and before it is taken
     *   over (lets a test put a racer in that window). afterLockWrite: test hook, called after
     *   our record is written to a freshly created lock and before ownership is re-checked.
     *   io: test hook on the durable steps of journal writes, so a test can check their order or
     *   make one fail: fsync(fd, path) and rename(from, to) run before the real step (a throw
     *   stops it), fsyncDir(dir) stands in for the directory fsync.
     */
    constructor(opts = {}) {
        this.counts = new Map();
        this.lastPruned = 0;
        this.queue = Promise.resolve();
        this.journalPath = typeof opts.journalPath === "string" && opts.journalPath ? opts.journalPath : null;
        this.leaseMs = Number.isSafeInteger(opts.leaseMs) && opts.leaseMs > 0 ? opts.leaseMs : LOCK_LEASE_MS;
        this.beforeTakeover = typeof opts.beforeTakeover === "function" ? opts.beforeTakeover : null;
        this.afterLockWrite = typeof opts.afterLockWrite === "function" ? opts.afterLockWrite : null;
        const io = opts.io ?? {};
        this.io = {
            fsync: typeof io.fsync === "function" ? (fd, path) => { io.fsync(fd, path); fsyncSync(fd); } : (fd) => fsyncSync(fd),
            rename: typeof io.rename === "function" ? (from, to) => { io.rename(from, to); renameSync(from, to); } : renameSync,
            // The fsyncDir hook replaces the directory fsync outright (Node on Windows cannot fsync
            // a directory, so a test there could otherwise never reach compaction).
            fsyncDir: typeof io.fsyncDir === "function" ? io.fsyncDir : fsyncDirectory,
        };
        this.token = ownerToken();
        this.id = JSON.parse(this.token).id;
        this.closed = false;
        this.timer = null;
        /** The journal id this limiter has seen (header and .id file); null until the journal is open. */
        this.journalId = null;
        /** Whether the journal's directory can be fsynced here (compaction needs it). */
        this.canSyncDir = false;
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
        try {
            this.io.fsyncDir(dirname(this.journalPath));
            this.canSyncDir = true;
        } catch {
            this.canSyncDir = false;
        }
        this.onceRefusal = this.loadJournal() ? null : "run_once_store_unreadable";
    }

    /** The lock record this limiter writes: its identity and a lease ending leaseMs from now. */
    lockText() {
        return JSON.stringify({ ...JSON.parse(this.token), expires: Date.now() + this.leaseMs });
    }

    /** True when the lock file names this limiter as holder AND its recorded lease is live. */
    ownsLock() {
        let rec;
        try {
            rec = parseLock(readFileSync(this.journalPath + ".lock", "utf8"));
        } catch {
            return false;
        }
        return rec !== null && rec.id === this.id && rec.expires > Date.now();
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
                const rec = parseLock(seen);
                // A lease that cannot be read is refused, never taken over (cannot tell is not stale).
                if (rec === null) return "run_once_store_locked";
                if (!(Date.now() > rec.expires)) return "run_once_store_locked";
                if (this.beforeTakeover) this.beforeTakeover(lockPath);
                if (!this.takeOverStale(lockPath, seen)) return "run_once_store_locked";
                continue;
            }
            try {
                writeSync(fd, this.lockText());
                fsyncSync(fd);
            } catch {
                return "run_once_store_unreadable";
            } finally {
                closeSync(fd);
            }
            if (this.afterLockWrite) this.afterLockWrite(lockPath);
            // Re-check after O_EXCL: the lock must still hold our record (a racer cannot have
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
        // We moved a lock that is not the one judged stale (a racer's fresh lock, or a renewal).
        // Put it back (link fails if a lock already stands there again) and do not take the journal.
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

    /** Renew the recorded lease while this limiter still owns a live lease; else give it up. */
    heartbeat() {
        if (!this.lockPath) return;
        if (!this.ownsLock()) {
            this.dropLock();
            return;
        }
        let fd;
        try {
            fd = openSync(this.lockPath, "r+");
            ftruncateSync(fd, 0);
            writeSync(fd, this.lockText(), 0);
            fsyncSync(fd);
        } catch {
            this.dropLock();
        } finally {
            if (fd !== undefined) closeSync(fd);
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

    /** Write `text` to a new file (O_EXCL) and fsync it, through the io hooks. */
    writeNewFile(path, text) {
        const fd = openSync(path, "wx");
        try {
            writeSync(fd, text);
            this.io.fsync(fd, path);
        } finally {
            closeSync(fd);
        }
    }

    /** Create a fresh journal (header line) and its .id file. Throws on any I/O error. */
    createJournal() {
        const id = randomBytes(16).toString("hex");
        this.writeNewFile(this.journalPath, JSON.stringify({ journal: id }) + "\n");
        if (this.canSyncDir) this.io.fsyncDir(dirname(this.journalPath));
        this.writeNewFile(this.journalPath + ".id", id);
        if (this.canSyncDir) this.io.fsyncDir(dirname(this.journalPath));
        return id;
    }

    /**
     * Read the journal into the counters (max per key). Creates it on first use. Returns false
     * when it is unreadable, missing or replaced after one existed (never read as empty).
     */
    loadJournal() {
        try {
            const marker = readIfExists(this.journalPath + ".id");
            if (marker !== null && !ID_RE.test(marker)) return false;
            const text = readIfExists(this.journalPath);
            if (text === null) {
                // Absent: only a first use may create it. One existed (its id is kept beside it,
                // or this limiter has seen it): refuse.
                if (marker !== null || this.journalId !== null) return false;
                this.journalId = this.createJournal();
                return true;
            }
            const lines = text.split("\n");
            const header = JSON.parse(lines[0]);
            const id = header?.journal;
            if (typeof id !== "string" || !ID_RE.test(id)) throw new Error("journal header missing");
            if (marker !== null && marker !== id) return false;
            if (this.journalId !== null && this.journalId !== id) return false;
            for (const line of lines.slice(1)) {
                if (line === "") continue;
                const rec = JSON.parse(line);
                if (typeof rec?.k !== "string" || !rec.k.startsWith(ONCE_PREFIX) || !Number.isSafeInteger(rec.n) || rec.n < 0)
                    throw new Error("bad journal record");
                this.counts.set(rec.k, Math.max(rec.n, this.counts.get(rec.k) ?? 0));
            }
            if (marker === null) {
                // A crash between creating the journal and its .id file: adopt the journal's own id.
                this.writeNewFile(this.journalPath + ".id", id);
                if (this.canSyncDir) this.io.fsyncDir(dirname(this.journalPath));
            }
            this.journalId = id;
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
            this.io.fsync(fd, this.journalPath);
        } finally {
            closeSync(fd);
        }
    }

    /**
     * Rewrite the journal to its header and the live counters: temp file, fsync, rename over the
     * journal, fsync the directory. Throws on any I/O error (the caller refuses).
     */
    compactJournal() {
        const tmp = this.journalPath + ".tmp";
        try {
            unlinkSync(tmp); // a temp file a crash left behind holds nothing we need
        } catch (e) {
            if (e?.code !== "ENOENT") throw e;
        }
        const live = [...this.counts].filter(([k]) => k.startsWith(ONCE_PREFIX));
        this.writeNewFile(tmp, JSON.stringify({ journal: this.journalId }) + "\n" + live.map(([k, n]) => JSON.stringify({ k, n }) + "\n").join(""));
        this.io.rename(tmp, this.journalPath);
        this.io.fsyncDir(dirname(this.journalPath));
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
        // Compact the journal to the counters still live, crash safe (see compactJournal). Only
        // where the directory can be fsynced, and only while the lock is still ours; otherwise the
        // journal is kept whole (it stays correct, it only stays larger).
        if (prunedOnce && this.journalPath && this.onceRefusal === null && this.journalId !== null && this.canSyncDir && this.ownsLock()) {
            try {
                this.compactJournal();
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

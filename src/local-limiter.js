// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// In-process limiter for self-hosted (Node) deployments. The Cloudflare Worker uses a Durable
// Object for strongly consistent counters; on Node, a single-process Map is equally consistent
// and needs no external store. The core logic (limiter-core.js) is runtime-agnostic: it takes
// any CounterStore. This module provides one, plus pruning, behind the same fetch-style
// interface the Worker entry expects (POST /take with rules as JSON).
//
// Run-once approvals (T1.16, ADP-6) need more than an in-process Map: a restart would forget
// which approval ids were already redeemed, and a second process would keep its own Map, so a
// signed approval could run again inside its TTL. The approval_once counters are therefore
// refused (fail closed, "run_once_not_durable") unless the limiter is given a journal file:
//   - every approval_once counter is appended to the journal and fsynced BEFORE take() says ok,
//     and the journal is read back at start, so a restart still knows every redeemed id;
//   - the journal is held under an exclusive lock file (<journal>.lock, created with O_EXCL and
//     holding the owner pid). A second limiter on the same journal, in this process or in
//     another live process, cannot take the lock and refuses every approval_once rule
//     ("run_once_store_locked"), so two processes can never both redeem the same id. A lock
//     left by a process that is no longer alive is taken over.
//   - a journal that cannot be read or written is a refusal ("run_once_store_unreadable"),
//     never a pass.
// Other counters (rate limits, spend) stay in memory, as before.

import { openSync, closeSync, writeSync, fsyncSync, readFileSync, writeFileSync, renameSync, unlinkSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { takeAll, windowKey } from "./limiter-core.js";

const DAY = 86_400;
/** Counter key prefix of the run-once approval rules (approval-channel.js approvalOnceRule). */
const ONCE_PREFIX = "approval_once:";

/** Journal paths locked by a limiter in THIS process (a second one on the same path is refused). */
const heldHere = new Set();

function pidAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e?.code === "EPERM";
    }
}

/**
 * A Map-backed counter store with the pruning the Durable Object does.
 * One instance per server process. Run-once approval counters need a journal (see above).
 */
export class LocalLimiter {
    /**
     * @param {{journalPath?: string}} [opts] - journalPath: file that makes approval_once
     *   counters durable and single-owner. Without it, approval_once rules are refused.
     */
    constructor(opts = {}) {
        this.counts = new Map();
        this.lastPruned = 0;
        this.queue = Promise.resolve();
        this.journalPath = typeof opts.journalPath === "string" && opts.journalPath ? opts.journalPath : null;
        /** Why approval_once rules are refused, or null when the journal is usable. */
        this.onceRefusal = this.journalPath ? null : "run_once_not_durable";
        this.lockPath = null;
        if (this.journalPath) this.openJournal();
    }

    openJournal() {
        const lockPath = this.journalPath + ".lock";
        if (heldHere.has(lockPath)) {
            this.onceRefusal = "run_once_store_locked";
            return;
        }
        const token = `${process.pid} ${randomBytes(8).toString("hex")}`;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const fd = openSync(lockPath, "wx");
                writeSync(fd, token);
                fsyncSync(fd);
                closeSync(fd);
                this.lockPath = lockPath;
                heldHere.add(lockPath);
                break;
            } catch (e) {
                if (e?.code !== "EEXIST") {
                    this.onceRefusal = "run_once_store_unreadable";
                    return;
                }
                let owner = NaN;
                try {
                    owner = Number(readFileSync(lockPath, "utf8").split(" ")[0]);
                } catch {
                    // unreadable lock: treat as held, fail closed below
                }
                // Our own pid but not in heldHere: a lock left by an earlier process that had
                // the same pid (a container restart). Any other live pid holds it.
                const stale = owner === process.pid || !pidAlive(owner);
                if (!stale || attempt > 0) {
                    this.onceRefusal = "run_once_store_locked";
                    return;
                }
                try {
                    unlinkSync(lockPath);
                } catch {
                    this.onceRefusal = "run_once_store_locked";
                    return;
                }
            }
        }
        if (!this.lockPath) {
            this.onceRefusal = "run_once_store_locked";
            return;
        }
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
        } catch {
            this.onceRefusal = "run_once_store_unreadable";
        }
    }

    /** Release the journal lock (tests, clean shutdown). Run-once rules are refused afterwards. */
    close() {
        if (this.lockPath) {
            try {
                unlinkSync(this.lockPath);
            } catch {
                // already gone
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
        if (once && this.onceRefusal !== null) return { ok: false, refused: this.onceRefusal };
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

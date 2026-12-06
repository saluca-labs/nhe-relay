// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

// Node entry point: runs the relay as a self-hosted HTTP server.
//
// The Worker entry (src/index.js) exports a fetch(request, env) handler. This module wraps it
// for Node: an http.Server that converts IncomingMessage to a Request, maps process.env to the
// env object, and provides a LocalLimiter in place of the Durable Object binding.
//
// Usage:
//   node host/server.js [--port 8787] [--host 127.0.0.1]
//
// Required environment:
//   RELAY_HMAC_KEY  - 32+ character HMAC key (secret, never printed)
//   RELAY_ENABLED   - "yes" to accept traffic (ships off)
//   NHE_RELAY_PORT  - TCP port to listen on (falls back to PORT, then errors out)
//   TRUSTED_PROXIES - comma list of IPs/CIDRs whose x-forwarded-for is trusted (default: none)
//   AUDIT_SINK_URL  - where each audit chain entry is POSTed (harness mode; see docs/harness-setup.md)
//
// Provider secrets (e.g. LLM_KEY) are read from process.env at call time, same as Worker secrets.
// The config file (relay.config.js) names which secret each provider needs.

import http from "node:http";
import { pathToFileURL } from "node:url";
import workerDefault from "../src/index.js";
import { LocalLimiter } from "../src/local-limiter.js";
import { AuditChain } from "../src/harness/audit-chain.js";

/**
 * Build the env object from process.env. Worker bindings (LIMITER, AI) are replaced by
 * local equivalents. All other env vars pass through by name.
 */
export function buildEnv(processEnv) {
    const env = {};
    for (const [k, v] of Object.entries(processEnv)) {
        if (typeof v === "string") env[k] = v;
    }
    return env;
}

/**
 * Create a limiter stub that mimics the Durable Object binding interface.
 * The Worker entry calls env.LIMITER.get(env.LIMITER.idFromName("global")).fetch(...).
 * We provide a stub with get() that returns the limiter itself.
 */
export function makeLimiterBinding(limiter) {
    const stub = {
        fetch: (url, init) => limiter.fetch(new Request(url, init)),
    };
    return {
        get() { return stub; },
        idFromName() { return "global"; },
    };
}

/**
 * Convert a Node IncomingMessage to a Web Request.
 * Node 20+ has global Request, Response, fetch, crypto.subtle.
 */
export function toRequest(req, body) {
    const protocol = req.headers["x-forwarded-proto"] || "http";
    const host = req.headers.host || "localhost";
    const url = `${protocol}://${host}${req.url}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
    }
    const method = req.method || "GET";
    const init = { method, headers };
    if (method !== "GET" && method !== "HEAD" && body.length > 0) {
        init.body = body;
    }
    return new Request(url, init);
}

/**
 * Convert a Web Response to a Node ServerResponse.
 */
export async function writeResponse(webResp, res) {
    const headers = {};
    webResp.headers.forEach((v, k) => { headers[k] = v; });
    res.writeHead(webResp.status, headers);
    if (webResp.headers.get("content-type")?.includes("text/event-stream") || webResp.body) {
        const buf = new Uint8Array(await webResp.arrayBuffer());
        res.end(buf);
    } else {
        res.end();
    }
}

/**
 * Read the full request body into a Uint8Array, respecting a max size.
 */
export function readBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on("data", (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                req.destroy();
                reject(new Error("body_too_large"));
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            const buf = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
                buf.set(c, offset);
                offset += c.length;
            }
            resolve(buf);
        });
        req.on("error", reject);
    });
}

/**
 * Resolve the listen port from the environment. NHE_RELAY_PORT takes priority, then PORT. An
 * unset, empty, non-numeric or out-of-range port throws instead of producing NaN and letting
 * http.Server listen fail with ERR_SOCKET_BAD_PORT. The caller prints the message and exits
 * non-zero, so a misconfigured container stops loudly instead of silently binding nothing.
 * @param {Record<string, string | undefined>} processEnv
 * @returns {number}
 */
export function resolvePort(processEnv) {
    const raw = processEnv.NHE_RELAY_PORT ?? processEnv.PORT;
    if (raw === undefined || raw === "") {
        throw new Error("NHE_RELAY_PORT (or PORT) must be set to a port number");
    }
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`invalid port: ${raw} (expected an integer in 1..65535)`);
    }
    return port;
}

/**
 * Parse a comma-separated list of IPs or CIDRs into an array. Empty or unset yields an empty
 * array, which means no peer is trusted and x-forwarded-for is never read.
 * @param {string | undefined} raw
 * @returns {string[]}
 */
export function parseTrustedProxies(raw) {
    if (typeof raw !== "string" || raw.length === 0) return [];
    return raw.split(",").map(s => s.trim()).filter(Boolean);
}

/**
 * Normalise an IP address: strip the IPv6-mapped IPv4 prefix so ::ffff:127.0.0.1 matches
 * 127.0.0.1.
 * @param {string} addr
 * @returns {string}
 */
function normalizeIp(addr) {
    if (addr.startsWith("::ffff:")) return addr.slice(7);
    return addr;
}

/**
 * Convert an IPv4 dotted-quad to an unsigned 32-bit integer. Returns null for non-IPv4.
 * @param {string} ip
 * @returns {number | null}
 */
function ipv4ToInt(ip) {
    const parts = ip.split(".");
    if (parts.length !== 4) return null;
    let n = 0;
    for (const p of parts) {
        const v = Number(p);
        if (!Number.isInteger(v) || v < 0 || v > 255) return null;
        n = (n << 8) | v;
    }
    return n >>> 0;
}

/**
 * Test whether a single address matches one trusted-proxy entry (exact IP or CIDR).
 * @param {string} addr
 * @param {string} entry
 * @returns {boolean}
 */
function ipInEntry(addr, entry) {
    const norm = normalizeIp(addr);
    if (entry.includes("/")) {
        const slash = entry.indexOf("/");
        const net = entry.slice(0, slash);
        const prefixLen = Number(entry.slice(slash + 1));
        if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > 32) return false;
        const netInt = ipv4ToInt(net);
        const addrInt = ipv4ToInt(norm);
        if (netInt === null || addrInt === null) return false;
        const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
        return (addrInt & mask) === (netInt & mask);
    }
    return norm === entry || addr === entry;
}

/**
 * Test whether a peer address is in the trusted-proxy list.
 * @param {string | undefined} addr
 * @param {string[]} trustedProxies
 * @returns {boolean}
 */
export function isTrustedProxy(addr, trustedProxies) {
    if (!addr || trustedProxies.length === 0) return false;
    return trustedProxies.some(entry => ipInEntry(addr, entry));
}

/**
 * Resolve the client IP for rate-limiting and logging. On Cloudflare, cf-connecting-ip is
 * set directly. On a self-hosted Node server, x-forwarded-for is trusted only when the
 * immediate peer (socket address) is in TRUSTED_PROXIES; otherwise the socket address is
 * used, so a direct client cannot spoof its IP by sending an X-Forwarded-For header.
 * @param {import("node:http").IncomingMessage} req
 * @param {string[]} trustedProxies
 * @returns {string}
 */
export function resolveClientIp(req, trustedProxies) {
    if (req.headers["cf-connecting-ip"]) {
        return req.headers["cf-connecting-ip"];
    }
    const socketAddr = req.socket?.remoteAddress ?? "";
    if (isTrustedProxy(socketAddr, trustedProxies)) {
        const xff = req.headers["x-forwarded-for"];
        if (typeof xff === "string") {
            return xff.split(",")[0].trim();
        }
    }
    return socketAddr;
}

/**
 * Create the HTTP server. Returns the server instance.
 * @param {object} opts - { port, host, env, limiter }
 */
export function createServer(opts = {}) {
    const port = opts.port ?? resolvePort(process.env);
    const host = opts.host ?? process.env.HOST ?? "127.0.0.1";
    const env = opts.env ?? buildEnv(process.env);
    const limiter = opts.limiter ?? new LocalLimiter();

    if (!env.LIMITER) env.LIMITER = makeLimiterBinding(limiter);
    // One audit chain per server: every tools/call receipt is linked into it, and
    // GET /v1/audit/head reads its head back (src/harness/audit-chain.js).
    if (!env.AUDIT_CHAIN) env.AUDIT_CHAIN = opts.auditChain ?? new AuditChain();

    // Trusted proxies: only peers in this list may set the client IP via x-forwarded-for.
    const trustedProxies = parseTrustedProxies(env.TRUSTED_PROXIES);

    // IP extraction: on Cloudflare, cf-connecting-ip is set. On a self-hosted Node server,
    // x-forwarded-for is trusted only from a configured trusted proxy; otherwise the socket
    // address is used, so a direct client cannot spoof its IP.
    const server = http.createServer(async (req, res) => {
        try {
            const body = await readBody(req, 1_048_576);
            let request = toRequest(req, body);

            // If there is no cf-connecting-ip, resolve the client IP through the trusted-proxy
            // logic and set it so the Worker entry sees a uniform header.
            if (!request.headers.get("cf-connecting-ip")) {
                const ip = resolveClientIp(req, trustedProxies);
                // Mutate the Request's headers by constructing a new one.
                const newHeaders = new Headers(request.headers);
                newHeaders.set("cf-connecting-ip", ip);
                request = new Request(request.url, {
                    method: request.method,
                    headers: newHeaders,
                    body: request.body,
                    duplex: "half",
                });
            }

            const webResp = await workerDefault.fetch(request, env);
            await writeResponse(webResp, res);
        } catch (e) {
            if (!res.headersSent) {
                res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
                res.end(JSON.stringify({ fallback: true, reason: "server_error" }));
            }
        }
    });

    return { server, port, host, env, limiter };
}

/**
 * Start the server. Called when this module is the entry point.
 */
export function startServer(opts = {}) {
    const { server, port, host } = createServer(opts);
    server.listen(port, host, () => {
        console.log(JSON.stringify({ svc: "nhe-relay", evt: "server_start", host, port }));
    });
    return server;
}

// When run directly (node host/server.js), start the server. A bad or missing port prints a
// message and exits non-zero instead of letting http.Server emit ERR_SOCKET_BAD_PORT.
// import.meta.url check for dual ESM/test compatibility. argv[1] is a file system path; compare it as a
// file URL: "file://" plus a Windows drive path never equals import.meta.url, which uses forward slashes.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        startServer();
    } catch (e) {
        console.error(`nhe-relay: ${e instanceof Error ? e.message : e}`);
        process.exit(2);
    }
}


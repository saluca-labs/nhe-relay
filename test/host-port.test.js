// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

import { describe, it, expect } from "./expect.js";
import { resolvePort, createServer } from "../host/server.js";
import { LocalLimiter } from "../host/local-limiter.js";
import { env as testEnv } from "./helpers.js";

describe("resolvePort", () => {
    it("reads NHE_RELAY_PORT when set", () => {
        expect(resolvePort({ NHE_RELAY_PORT: "9001" })).toBe(9001);
    });
    it("falls back to PORT when NHE_RELAY_PORT is unset", () => {
        expect(resolvePort({ PORT: "8787" })).toBe(8787);
    });
    it("NHE_RELAY_PORT wins over PORT when both are set", () => {
        expect(resolvePort({ NHE_RELAY_PORT: "9001", PORT: "8787" })).toBe(9001);
    });
    it("throws on an unset port (no ERR_SOCKET_BAD_PORT at listen time)", () => {
        expect(() => resolvePort({})).toThrow();
    });
    it("throws on an empty string port", () => {
        expect(() => resolvePort({ NHE_RELAY_PORT: "" })).toThrow();
    });
    it("throws on a non-numeric port", () => {
        expect(() => resolvePort({ NHE_RELAY_PORT: "abc" })).toThrow();
    });
    it("throws on an out-of-range port", () => {
        expect(() => resolvePort({ NHE_RELAY_PORT: "70000" })).toThrow();
    });
    it("throws on a zero port (reserved for the OS only via opts, not env)", () => {
        expect(() => resolvePort({ NHE_RELAY_PORT: "0" })).toThrow();
    });
});

describe("health probes", () => {
    async function withServer(over = {}) {
        const lim = new LocalLimiter();
        const { server } = createServer({
            port: 0,
            host: "127.0.0.1",
            env: testEnv(over),
            limiter: lim,
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${server.address().port}`;
        const close = () => server.close();
        return { base, close };
    }

    it("GET /health returns 200 with the service name", async () => {
        const { base, close } = await withServer();
        try {
            const resp = await fetch(`${base}/health`);
            expect(resp.status).toBe(200);
            const body = await resp.json();
            expect(body.service).toBe("nhe-relay");
        } finally {
            close();
        }
    });

    it("GET /healthz returns 200 with the service name (probe alias)", async () => {
        const { base, close } = await withServer();
        try {
            const resp = await fetch(`${base}/healthz`);
            expect(resp.status).toBe(200);
            const body = await resp.json();
            expect(body.service).toBe("nhe-relay");
        } finally {
            close();
        }
    });
});

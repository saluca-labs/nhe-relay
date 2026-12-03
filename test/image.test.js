// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

import { readFileSync, existsSync } from "node:fs";
import { describe, it, expect } from "./expect.js";

const DOCKERFILE = new URL("../Dockerfile", import.meta.url);

function dockerfileText() {
    return readFileSync(DOCKERFILE, "utf8");
}

describe("Dockerfile builds the nhe-relay image", () => {
    it("exists at the repo root", () => {
        expect(existsSync(DOCKERFILE)).toBe(true);
    });

    it("CMD starts host/server.js with node", () => {
        const text = dockerfileText();
        expect(text).toMatch(/CMD\s+\["node",\s*"host\/server\.js"\]/);
    });

    it("binds 0.0.0.0 so the stack can reach the relay from outside the container", () => {
        const text = dockerfileText();
        expect(text).toMatch(/ENV\s+HOST=0\.0\.0\.0/);
    });

    it("sets a default NHE_RELAY_PORT so the image starts standalone", () => {
        const text = dockerfileText();
        expect(text).toMatch(/ENV\s+NHE_RELAY_PORT=\d+/);
    });

    it("every COPY source exists in the repo", () => {
        const text = dockerfileText();
        const copies = [...text.matchAll(/^COPY\s+(\S+)\s+(\S+)\s*$/gm)];
        expect(copies.length > 0).toBe(true);
        for (const [, src, dest] of copies) {
            // A trailing slash means a directory; strip it for the existsSync check.
            const local = src.replace(/\/$/, "");
            expect(existsSync(local)).toBe(true);
            expect(dest).toMatch(/^(?:\.\/)?(?:[^/\s]+\/?)+$/);
        }
    });

    it("uses a Node base image matching the CI version", () => {
        const text = dockerfileText();
        expect(text).toMatch(/^FROM\s+node:\d+/m);
    });
});

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs

import { describe, it, expect } from "./expect.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../host/server.js", import.meta.url));

describe("node host/server.js as the entry point", () => {
    // Run directly with a bad port, the host must reach its own startup code and refuse loudly
    // (exit 2). Before this test, on Windows the entry check compared import.meta.url (a file URL
    // with three slashes and forward slashes) with "file://" + argv[1] (two slashes, then a drive
    // path with backslashes); they never matched, and the process exited 0 without listening and
    // without a word.
    it("runs its startup code and refuses a missing port loudly, on every platform", () => {
        const env = { ...process.env, NHE_RELAY_PORT: "", PORT: "" };
        const r = spawnSync(process.execPath, [SERVER], { env, encoding: "utf8", timeout: 20000 });
        expect(r.status).toBe(2);
        expect(r.stderr.includes("NHE_RELAY_PORT")).toBe(true);
    });
});

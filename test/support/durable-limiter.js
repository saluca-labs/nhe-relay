// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// A LocalLimiter with a run-once journal in a fresh temporary directory (T1.16). Without a
// journal the LocalLimiter refuses every approval_once rule, so tests that redeem approvals use
// this. Each call gets its own directory, so no two limiters share a journal by accident.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalLimiter } from "../../host/local-limiter.js";

/** A fresh journal path in its own temporary directory. */
export function journalPath() {
  return join(mkdtempSync(join(tmpdir(), "nhe-relay-once-")), "approval-once.journal");
}

/** A LocalLimiter that can redeem approvals (durable, single-owner journal). */
export function durableLimiter(path = journalPath()) {
  return new LocalLimiter({ journalPath: path });
}

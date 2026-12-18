/**
 * Every test gets an audit log folder of its own, in the system's temporary
 * folder: a signing tool writes one entry per decision (policy/audit.ts), and a
 * test must neither write into ~/.avakit nor count another test's spending
 * against the day's limit.
 */

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach } from "vitest";

const made: string[] = [];

beforeEach(() => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "avakit-audit-test-"));
  made.push(dir);
  process.env.AVAKIT_AUDIT_DIR = dir;
});

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

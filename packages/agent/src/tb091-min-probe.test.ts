// TB-091 (ADR 0077): claude-sandbox stays refused fail-closed. Its minProbe is above PROBE_REVISION, so no recorded pass
// verifies it, while every other provider still verifies from a pass at the current revision.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getMeta, openDb, prepareDataDir, setMeta } from "@test-bench/core";
import { detectProviders, PROBE_REVISION } from "./index.ts";

test("a pass at the current revision verifies every provider except claude-sandbox", { skip: process.platform === "win32" }, async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "tb091-min-probe-")));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const bin = join(base, "bin");
    await mkdir(bin);
    for (const name of ["claude", "codex"]) await writeFile(join(bin, name), `#!/bin/sh\necho "9.9.9 (fake)"\n`, { mode: 0o755 });
    const ids = (await detectProviders(db, bin, "darwin")).map((item) => item.id);
    assert.ok(ids.includes("claude-sandbox"));
    for (const id of ids) setMeta(db, "isolation." + id, JSON.stringify({ version: "9.9.9 (fake)", probe: PROBE_REVISION, at: new Date().toISOString() }));
    assert.ok(getMeta(db, "isolation.claude-sandbox"));
    for (const provider of await detectProviders(db, bin, "darwin")) {
      assert.equal(provider.verified, provider.id !== "claude-sandbox", provider.id);
    }
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

// TB-069 D2: a locked account answers as any failed sign-in, with the same one password hash as an unknown name; the lock
// itself stays, is not extended by tries while it holds, and ends 15 minutes after the fifth failure.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createUser, type Db, InputError, openDb, prepareDataDir, signIn } from "./index.ts";

const PASSWORD = "correct horse battery";
const WRONG = "wrong password!!";
const MINUTE = 60_000;

/** The code a sign-in fails with, and how many scrypt hashes it cost. */
function attempt(db: Db, name: string, secret: string, hashes: unknown[][]): string {
  hashes.length = 0;
  try {
    signIn(db, name, secret);
    return "signed-in";
  } catch (error) {
    assert.ok(error instanceof InputError, String(error));
    return `${error.field}:${error.code}`;
  }
}

test("sign-in while locked: invalid-credentials, one hash like an unknown name, the lock neither moved nor lifted early", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "tb-069-lock-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const hashes: unknown[][] = [];
  const original = crypto.scryptSync;
  t.mock.method(crypto, "scryptSync", (...args: unknown[]) => (hashes.push(args), (original as (...a: unknown[]) => unknown)(...args)));
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-26T08:00:00Z") });
  const lockState = () => ({ ...(db.prepare("SELECT failed_logins, locked_until FROM users WHERE username = 'person'").get() as { failed_logins: number; locked_until: string | null }) });
  try {
    createUser(db, { username: "person", password: PASSWORD });
    // The first unknown name also makes the stand-in hash it compares with.
    attempt(db, "nobody", WRONG, hashes);
    assert.equal(attempt(db, "nobody", WRONG, hashes), "credentials:invalid-credentials");
    const unknown = hashes.splice(0);
    assert.equal(unknown.length, 1);

    for (let i = 0; i < 5; i++) assert.equal(attempt(db, "person", WRONG, hashes), "credentials:invalid-credentials");
    const locked = lockState();
    assert.equal(locked.locked_until, "2026-11-26T08:15:00.000Z", "five failures lock for 15 minutes");

    for (const secret of [PASSWORD, WRONG]) {
      assert.equal(attempt(db, "person", secret, hashes), "credentials:invalid-credentials", "locked, with the " + (secret === PASSWORD ? "right" : "wrong") + " password");
      assert.equal(hashes.length, 1, "one hash, as for an unknown name");
      // Same cost: the key length and scrypt parameters (the arguments after the salt).
      assert.deepEqual([hashes[0]![2], hashes[0]![3]], [unknown[0]![2], unknown[0]![3]]);
    }
    assert.deepEqual(lockState(), locked, "tries while locked neither count nor extend the lock");

    t.mock.timers.tick(15 * MINUTE - 1);
    assert.equal(attempt(db, "person", PASSWORD, hashes), "credentials:invalid-credentials", "still locked one millisecond before the end");
    t.mock.timers.tick(1);
    assert.equal(attempt(db, "person", PASSWORD, hashes), "signed-in", "unlocked 15 minutes after the fifth failure");
    assert.deepEqual(lockState(), { failed_logins: 0, locked_until: null });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

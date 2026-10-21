import { createHash, randomBytes, scryptSync } from "node:crypto";
import { Entry } from "@napi-rs/keyring";

/** Holds the 32-byte master key that wraps the vault's data key. */
export interface KeyProvider {
  readonly kind: "keyring" | "passphrase" | "memory";
  /** The existing master key, or null when none was stored yet. */
  load(): Buffer | null;
  /** Creates, stores and returns a new master key. */
  create(): Buffer;
}

const SERVICE = "test-bench";

/**
 * OS keystore: Windows Credential Manager, macOS Keychain, Linux Secret Service. One entry per data
 * directory, so two data directories never share a key. Only the 32-byte key is stored there.
 */
export class KeyringProvider implements KeyProvider {
  readonly kind = "keyring";
  private readonly entry: Entry;

  constructor(dataDir: string) {
    const account = "master:" + createHash("sha256").update(dataDir.toLowerCase()).digest("hex").slice(0, 32);
    this.entry = new Entry(SERVICE, account);
  }

  load() {
    const stored = this.entry.getPassword();
    if (!stored) return null;
    const key = Buffer.from(stored, "base64");
    if (key.length !== 32) throw new Error("VAULT_KEY_INVALID");
    return key;
  }

  create() {
    const key = randomBytes(32);
    this.entry.setPassword(key.toString("base64"));
    return key;
  }

  /** True when the OS keystore can store and read an entry on this machine. */
  static available(): boolean {
    try {
      const probe = new Entry(SERVICE, "probe:" + randomBytes(8).toString("hex"));
      probe.setPassword("probe");
      const ok = probe.getPassword() === "probe";
      probe.deletePassword();
      return ok;
    } catch {
      return false;
    }
  }
}

/**
 * Fallback where no OS keystore exists: the master key is derived from a passphrase the user
 * supplies at every start. The salt is not secret and lives in the database.
 */
export class PassphraseProvider implements KeyProvider {
  readonly kind = "passphrase";
  private readonly passphrase: string;
  private readonly salt: Buffer;

  constructor(passphrase: string, salt: Buffer) {
    if (passphrase.length < 12) throw new Error("VAULT_PASSPHRASE_SHORT");
    this.passphrase = passphrase;
    this.salt = salt;
  }

  load() {
    return scryptSync(this.passphrase, this.salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  }

  create() {
    return this.load();
  }
}

/** Tests only: the key disappears with the process. */
export class MemoryProvider implements KeyProvider {
  readonly kind = "memory";
  private key: Buffer | null = null;

  load() {
    return this.key;
  }

  create() {
    this.key = randomBytes(32);
    return this.key;
  }
}

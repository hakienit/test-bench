import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import {
  audit,
  type Db,
  getEnvironment,
  getMeta,
  getProject,
  InputError,
  NotFoundError,
  secretName,
  setMeta,
  transaction,
} from "@test-bench/core";
import type { KeyProvider } from "./keys.ts";

const ALGORITHM = "aes-256-gcm";
const DEK_AAD = "test-bench:dek:v1";
export const MAX_SECRET_BYTES = 64 * 1024;

export type SecretKind = "env" | "file";

/** Everything the API may show about a secret. The value never leaves the vault through this type. */
export interface SecretInfo {
  id: string;
  projectId: string;
  environmentId: string | null;
  name: string;
  kind: SecretKind;
  version: number;
  updatedAt: string;
}

export class VaultError extends Error {}

/** AES-256-GCM: nonce (12) | tag (16) | ciphertext. */
export function seal(key: Buffer, plaintext: Buffer, aad: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]);
}

export function unseal(key: Buffer, sealed: Uint8Array, aad: string): Buffer {
  const bytes = Buffer.from(sealed);
  const decipher = createDecipheriv(ALGORITHM, key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
}

// Binds a ciphertext to its row: copying it to another project, environment, name or version fails to decrypt.
function aad(projectId: string, environmentId: string | null, name: string, version: number) {
  return ["secret", projectId, environmentId ?? "*", name, String(version)].join("|");
}

/** A GitLab token and the user name it is sent with (`oauth2` for access tokens). */
export interface GitCredential {
  token: string;
  username: string;
}

const repositoryAad = (repositoryId: string, version: number) => ["repository-token", repositoryId, String(version)].join("|");

type Row = {
  id: string;
  project_id: string;
  environment_id: string | null;
  name: string;
  kind: SecretKind;
  version: number;
  sealed: Uint8Array;
  updated_at: string;
};

const info = (row: Row): SecretInfo => ({
  id: row.id,
  projectId: row.project_id,
  environmentId: row.environment_id,
  name: row.name,
  kind: row.kind,
  version: row.version,
  updatedAt: row.updated_at,
});

/** Salt for `PassphraseProvider`; created once per database. Not secret. */
export function passphraseSalt(db: Db): Buffer {
  const stored = getMeta(db, "vault.salt");
  if (stored) return Buffer.from(stored, "base64");
  const salt = randomBytes(16);
  setMeta(db, "vault.salt", salt.toString("base64"));
  return salt;
}

export class Vault {
  private readonly db: Db;
  private readonly dek: Buffer;
  readonly provider: KeyProvider["kind"];

  private constructor(db: Db, dek: Buffer, provider: KeyProvider["kind"]) {
    this.db = db;
    this.dek = dek;
    this.provider = provider;
  }

  /** Opens the vault, creating the data key on first use. Fails if the stored key cannot unwrap it. */
  static open(db: Db, keys: KeyProvider): Vault {
    const wrapped = getMeta(db, "vault.dek");
    if (wrapped) {
      const master = keys.load();
      if (!master) throw new VaultError("VAULT_KEY_MISSING");
      try {
        return new Vault(db, unseal(master, Buffer.from(wrapped, "base64"), DEK_AAD), keys.kind);
      } catch {
        throw new VaultError("VAULT_KEY_WRONG");
      }
    }
    const master = keys.load() ?? keys.create();
    const dek = randomBytes(32);
    setMeta(db, "vault.dek", seal(master, dek, DEK_AAD).toString("base64"));
    setMeta(db, "vault.provider", keys.kind);
    return new Vault(db, dek, keys.kind);
  }

  list(projectId: string): SecretInfo[] {
    getProject(this.db, projectId);
    return (
      this.db
        .prepare("SELECT * FROM secrets WHERE project_id = ? ORDER BY name, environment_id")
        .all(projectId) as unknown as Row[]
    ).map(info);
  }

  /** Creates or replaces a secret. The value is accepted once and can never be read back through the API. */
  set(input: { projectId: string; environmentId?: string | null; name: unknown; kind?: unknown; value: unknown }): SecretInfo {
    getProject(this.db, input.projectId);
    const environmentId = input.environmentId ?? null;
    if (environmentId && getEnvironment(this.db, environmentId).projectId !== input.projectId)
      throw new InputError("environmentId", "invalid");
    const name = secretName(input.name);
    const kind = input.kind ?? "env";
    if (kind !== "env" && kind !== "file") throw new InputError("kind", "invalid");
    if (typeof input.value !== "string" || !input.value) throw new InputError("value", "required");
    const value = Buffer.from(input.value, "utf8");
    if (value.length > MAX_SECRET_BYTES) throw new InputError("value", "too-long");
    return transaction(this.db, () => {
      const existing = this.db
        .prepare("SELECT * FROM secrets WHERE project_id = ? AND IFNULL(environment_id, '') = ? AND name = ?")
        .get(input.projectId, environmentId ?? "", name) as Row | undefined;
      const id = existing?.id ?? randomUUID();
      const version = (existing?.version ?? 0) + 1;
      const sealed = seal(this.dek, value, aad(input.projectId, environmentId, name, version));
      value.fill(0);
      const now = new Date().toISOString();
      this.db
        .prepare(
          "INSERT INTO secrets (id, project_id, environment_id, name, kind, version, sealed, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, version = excluded.version, sealed = excluded.sealed, updated_at = excluded.updated_at",
        )
        .run(id, input.projectId, environmentId, name, kind, version, sealed, now);
      audit(this.db, existing ? "secret.rotate" : "secret.create", id, {
        projectId: input.projectId,
        environmentId,
        name,
        version,
      });
      return info(this.db.prepare("SELECT * FROM secrets WHERE id = ?").get(id) as Row);
    });
  }

  delete(id: string) {
    const row = this.db.prepare("SELECT * FROM secrets WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new NotFoundError("secret");
    this.db.prepare("DELETE FROM secrets WHERE id = ?").run(id);
    audit(this.db, "secret.delete", id, { projectId: row.project_id, environmentId: row.environment_id, name: row.name });
  }

  /**
   * Seals a hosted repository's GitLab credential (TB-003, ADR 0007): the token and its user name together, bound to
   * the repository and version like secrets are to their row. It never enters `secrets`, so no suite can name it.
   */
  sealRepositoryToken(repositoryId: string, version: number, credential: GitCredential): Buffer {
    const plain = Buffer.from(JSON.stringify({ token: credential.token, username: credential.username }), "utf8");
    try {
      return seal(this.dek, plain, repositoryAad(repositoryId, version));
    } finally {
      plain.fill(0);
    }
  }

  /** Opens it for one fetch only. */
  openRepositoryToken(repositoryId: string, version: number, sealed: Uint8Array): GitCredential {
    const plain = unseal(this.dek, sealed, repositoryAad(repositoryId, version));
    try {
      const { token, username } = JSON.parse(plain.toString("utf8")) as GitCredential;
      // The project sets the entry's project_id (ADR 0056); null only if the repository went meanwhile.
      const owner = this.db.prepare("SELECT project_id FROM repositories WHERE id = ?").get(repositoryId) as { project_id: string } | undefined;
      audit(this.db, "repository.token-resolve", repositoryId, { projectId: owner?.project_id ?? null, repositoryId });
      return { token, username };
    } finally {
      plain.fill(0);
    }
  }

  /**
   * Decrypts the secrets a run needs: project-wide values, overridden by the environment's own.
   * Only the runner process calls this, right before it starts the test process.
   */
  resolve(projectId: string, environmentId: string | null, names: string[]): Map<string, { kind: SecretKind; value: string }> {
    const rows = this.db
      .prepare("SELECT * FROM secrets WHERE project_id = ? AND (environment_id IS NULL OR environment_id = ?)")
      .all(projectId, environmentId ?? "") as unknown as Row[];
    const wanted = new Set(names);
    const result = new Map<string, { kind: SecretKind; value: string }>();
    for (const row of rows.sort((a, b) => Number(a.environment_id !== null) - Number(b.environment_id !== null))) {
      if (!wanted.has(row.name)) continue;
      const value = unseal(this.dek, row.sealed, aad(row.project_id, row.environment_id, row.name, row.version));
      result.set(row.name, { kind: row.kind, value: value.toString("utf8") });
      value.fill(0);
    }
    audit(this.db, "secret.resolve", projectId, { environmentId, names: [...result.keys()].join(",") });
    return result;
  }
}

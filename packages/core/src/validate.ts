import { isAbsolute } from "node:path";

/** A rejected input; `field` and `code` go back to the client, never the value. */
export class InputError extends Error {
  readonly field: string;
  readonly code: string;
  constructor(field: string, code: string) {
    super(field + ": " + code);
    this.field = field;
    this.code = code;
  }
}

// Disallows C0/C1 control characters, which break logs and exports.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export function text(value: unknown, field: string, max: number, required = true): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string") throw new InputError(field, "required");
  const trimmed = value.trim();
  if (required && !trimmed) throw new InputError(field, "required");
  if (trimmed.length > max) throw new InputError(field, "too-long");
  if (CONTROL.test(trimmed)) throw new InputError(field, "invalid");
  return trimmed;
}

/** Like text(), for descriptions, notes and messages: keeps line breaks and tabs, normalises CRLF. */
export function multilineText(value: unknown, field: string, max: number, required = true): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string") throw new InputError(field, "required");
  const normalized = value.replace(/\r\n?/g, "\n").trim();
  if (required && !normalized) throw new InputError(field, "required");
  if (normalized.length > max) throw new InputError(field, "too-long");
  if (CONTROL.test(normalized.replace(/[\n\t]/g, ""))) throw new InputError(field, "invalid");
  return normalized;
}

function parseUrl(value: unknown, field: string): URL {
  let url: URL;
  try {
    url = new URL(text(value, field, 2048));
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(field, "invalid-url");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new InputError(field, "invalid-url");
  // Credentials in a URL end up in logs and exports; they belong in the vault.
  if (url.username || url.password) throw new InputError(field, "credentials-in-url");
  return url;
}

export function httpUrl(value: unknown, field: string): string {
  return parseUrl(value, field).href;
}

export function origins(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > 20) throw new InputError(field, "invalid");
  return [
    ...new Set(
      value.map((item) => {
        const url = parseUrl(item, field);
        if (url.origin + "/" !== url.href && url.origin !== url.href) throw new InputError(field, "origin-only");
        return url.origin;
      }),
    ),
  ];
}

const BRANCH = /^(?!\/|.*\/\/|.*\.\.|.*@\{|.*\.lock$|.*\/$)[A-Za-z0-9._\/-]{1,200}$/;

export function branch(value: unknown, field: string): string {
  const name = text(value, field, 200);
  if (!BRANCH.test(name)) throw new InputError(field, "invalid-branch");
  return name;
}

export function branches(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > 50) throw new InputError(field, "invalid");
  return [...new Set(value.map((item) => branch(item, field)))];
}

/** A local absolute path, an https URL or an scp-style ssh remote; never with credentials. */
export function repositoryLocation(value: unknown, field: string): string {
  const location = text(value, field, 1024);
  if (/^https:\/\//i.test(location)) return parseUrl(location, field).href;
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._\/-]+$/.test(location)) return location;
  if (isAbsolute(location)) return location;
  throw new InputError(field, "invalid-location");
}

// Hosted GitLab repositories (TB-003, ADR 0007). Each value ends up in a git call or a Basic header, so the rules are
// allowlists: anything they do not name is refused.

const BLANK_OR_CONTROL = /[\s\u0000-\u001f\u007f-\u009f]/;

/** A GitLab `https` address without user info, query or fragment; stored as `URL.href`. */
export function gitUrl(value: unknown, field = "url"): string {
  if (typeof value !== "string" || value.length > 1024 || BLANK_OR_CONTROL.test(value) || !value.startsWith("https://") || !URL.canParse(value))
    throw new InputError(field, "invalid-address");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || /[?#]/.test(value) || url.pathname.length < 2) throw new InputError(field, "invalid-address");
  return url.href;
}

/** A read-only GitLab token: 8 to 512 printable ASCII characters without spaces. */
export function gitToken(value: unknown, field = "token"): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{8,512}$/.test(value)) throw new InputError(field, "invalid-token");
  return value;
}

/** The token's user name for the Basic header: a deploy token's (`gitlab+deploy-token-12`), or `oauth2` when empty. Never holds `:`. */
export function gitUsername(value: unknown, field = "tokenUsername"): string {
  if (value === undefined || value === null || value === "") return "oauth2";
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,254}$/.test(value)) throw new InputError(field, "invalid-username");
  return value;
}

/** A folder directly under /data/repos (the launcher's repository name rule). */
export function folderName(value: unknown, field = "folder"): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value)) throw new InputError(field, "invalid-name");
  return value;
}

/** A branch to clone; empty means the GitLab default branch (null). */
export function gitBranch(value: unknown, field = "branch"): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (
    typeof value !== "string" ||
    value.length > 255 ||
    BLANK_OR_CONTROL.test(value) ||
    /^[-/]|[/.]$|\.lock$|\.\.|\/\/|@\{|[~^:?*[\\]/.test(value)
  )
    throw new InputError(field, "invalid-branch");
  return value;
}

export function secretName(value: unknown, field = "name"): string {
  if (typeof value !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(value))
    throw new InputError(field, "invalid-secret-name");
  return value;
}

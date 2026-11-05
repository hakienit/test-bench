// Pure decisions of the update check (TB-033, ADR 0020): versions, file names, the release choice, progress.
// No Electron and no I/O, so that they can be tested alone (updater.ts does the requests and the files).

export interface Version {
  major: number;
  minor: number;
  patch: number;
  /** N of `-rc.N`; absent for a final release. */
  rc?: number;
}

const TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/;

/** A release tag (`v1.2.3`, `v1.2.3-rc.4`), or undefined for any other tag. */
export function parseTag(tag: unknown): Version | undefined {
  const m = typeof tag === "string" ? TAG.exec(tag) : null;
  if (!m) return undefined;
  const version: Version = { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
  if (m[4] !== undefined) version.rc = Number(m[4]);
  return version;
}

/** The installed `X.Y.Z` (app.getVersion()); an rc build reports its X.Y.Z only (ADR 0019). */
export function parseInstalled(version: string): Version {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : { major: 0, minor: 0, patch: 0 };
}

/** Numbers per part; a final beats an rc of the same X.Y.Z; rcs by N. */
export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || (a.rc ?? Infinity) - (b.rc ?? Infinity) || 0;
}

/** The end of the installer name for this computer, or null when no installer is built for it (AC17). */
export function installerSuffix(platform: string, arch: string, translated: boolean): string | null {
  if (translated) return null;
  if (platform === "darwin" && arch === "arm64") return "macos-arm64.dmg";
  if (platform === "win32" && arch === "x64") return "windows-x64-setup.exe";
  if (platform === "linux" && arch === "x64") return "linux-x64.deb";
  return null;
}

export const installerName = (label: string, suffix: string) => `test-bench-${label}-${suffix}`;

/**
 * The release source when it is acceptable: https, no query, fragment or credentials, the path ending
 * `/api/v4/projects/<one segment>`. An unpackaged shell also takes `http://127.0.0.1:<port>` (the test host).
 */
export function validateReleaseSource(url: unknown, packaged: boolean): string | undefined {
  if (typeof url !== "string" || url.includes("?") || url.includes("#") || !URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  const local = !packaged && parsed.protocol === "http:" && parsed.hostname === "127.0.0.1" && parsed.port !== "";
  if (parsed.protocol !== "https:" && !local) return undefined;
  if (parsed.username || parsed.password || !/\/api\/v4\/projects\/[^/]+$/.test(parsed.pathname)) return undefined;
  return parsed.href;
}

export const NOTES_LIMIT = 4000;

/** Release notes as plain text, cut at 4000 characters (AC18). */
export function plainNotes(description: unknown): { notes: string; notesCut: boolean } {
  const text = typeof description === "string" ? description.replace(/\r\n?/g, "\n") : "";
  return text.length > NOTES_LIMIT ? { notes: text.slice(0, NOTES_LIMIT), notesCut: true } : { notes: text, notesCut: false };
}

export type Pick =
  | { kind: "up-to-date" }
  | {
      kind: "found";
      /** Tag without `v`. */
      label: string;
      prerelease: boolean;
      notes: string;
      notesCut: boolean;
      /** The release page, only when https on the source's host. */
      releasePage?: string;
      /** The expected installer name for this computer; absent when none is built for it. */
      name?: string;
      /** The expected name is among the release's asset links. */
      listed: boolean;
    };

interface Release {
  tag_name?: unknown;
  upcoming_release?: unknown;
  description?: unknown;
  assets?: { links?: unknown };
  _links?: { self?: unknown };
}

/**
 * The highest eligible release of a GitLab `releases` answer (contract B), or undefined when the answer is not a
 * list. Finals are eligible; an rc only with `includePrerelease` and a higher X.Y.Z than the installed one.
 */
export function pickRelease(releases: unknown, installed: string, options: { includePrerelease: boolean; suffix: string | null; source: string }): Pick | undefined {
  if (!Array.isArray(releases)) return undefined;
  const current = parseInstalled(installed);
  let best: { version: Version; release: Release } | undefined;
  for (const item of releases as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const release = item as Release;
    const version = parseTag(release.tag_name);
    if (!version || release.upcoming_release === true) continue;
    if (version.rc !== undefined && (!options.includePrerelease || compareVersions({ ...version, rc: undefined }, current) <= 0)) continue;
    if (!best || compareVersions(version, best.version) > 0) best = { version, release };
  }
  if (!best || compareVersions(best.version, current) <= 0) return { kind: "up-to-date" };
  const label = (best.release.tag_name as string).slice(1);
  const name = options.suffix === null ? undefined : installerName(label, options.suffix);
  const links = Array.isArray(best.release.assets?.links) ? (best.release.assets.links as unknown[]) : [];
  const listed = name !== undefined && links.some((link) => typeof link === "object" && link !== null && (link as { name?: unknown }).name === name);
  return { kind: "found", label, prerelease: best.version.rc !== undefined, ...plainNotes(best.release.description), releasePage: releasePage(best.release._links?.self, options.source), name, listed };
}

function releasePage(page: unknown, source: string): string | undefined {
  if (typeof page !== "string" || !URL.canParse(page)) return undefined;
  const parsed = new URL(page);
  return parsed.protocol === "https:" && parsed.host === new URL(source).host && !parsed.username && !parsed.password ? parsed.href : undefined;
}

/** The lower-case SHA-256 for `name` in a SHA256SUMS text (`<hex>  <name>` or `<hex> *<name>`). */
export function sumsLine(text: string, name: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
    if (m && m[2] === name) return m[1]!.toLowerCase();
  }
  return undefined;
}

export const DAY_MS = 24 * 60 * 60 * 1000;

/** An automatic check is due 24 hours after the last attempt (a clock set back makes it due too). */
export const due = (lastAttempt: number | undefined, now: number) => lastAttempt === undefined || now - lastAttempt >= DAY_MS || lastAttempt > now;

/** The token the Updates window may store: 1-512 printable ASCII characters, no space. */
export const validToken = (value: unknown): value is string => typeof value === "string" && /^[\x21-\x7e]{1,512}$/.test(value);

/** What the Updates page shows (static/updates.html, contract D of TB-033). */
export interface UpdatesState {
  installed: string;
  configured: boolean;
  os: "windows" | "macos" | "linux";
  options: { autoCheck: boolean; includePrerelease: boolean };
  /** Never the value (AC54). */
  token: "none" | "stored" | "unavailable";
  tokenError?: "invalid";
  view: View;
}

export type View =
  | { screen: "idle" }
  | { screen: "not-configured" }
  | { screen: "checking" }
  | { screen: "up-to-date" }
  | { screen: "available"; version: string; prerelease: boolean; notes: string; notesCut: boolean; releasePage: boolean; installable: boolean; notice?: "cancelled" }
  | { screen: "no-installer"; version: string; releasePage: boolean }
  | ({ screen: "downloading"; version: string } & Progress)
  | { screen: "verifying"; version: string }
  | { screen: "ready"; version: string }
  | { screen: "installer-opened"; version: string; command: string }
  | {
      screen: "failed";
      step: "check" | "download" | "verify";
      version?: string;
      reason: "offline" | "timeout" | "sign-in" | "unexpected" | "interrupted" | "stalled" | "disk-full" | "not-writable" | "mismatch" | "unchecked";
    };

export interface Progress {
  received: number;
  total: number | null;
  bytesPerSecond: number;
  secondsLeft: number | null;
}

/** Download speed over the last few seconds, and the time left when the size is known. */
export class Meter {
  private samples: { at: number; received: number }[] = [];
  private readonly windowMs: number;

  constructor(windowMs = 3000) {
    this.windowMs = windowMs;
  }

  update(now: number, received: number, total: number | null): Progress {
    this.samples.push({ at: now, received });
    // Keep one sample at or before the window start, so the span covers the whole window.
    while (this.samples.length > 2 && this.samples[1]!.at <= now - this.windowMs) this.samples.shift();
    const first = this.samples[0]!;
    const seconds = (now - first.at) / 1000;
    const bytesPerSecond = seconds > 0 ? Math.round((received - first.received) / seconds) : 0;
    const secondsLeft = total !== null && bytesPerSecond > 0 ? Math.ceil(Math.max(0, total - received) / bytesPerSecond) : null;
    return { received, total, bytesPerSecond, secondsLeft };
  }
}

/** Percent done, or null without a size (the menu then says `Downloading…`). */
export const percent = (received: number, total: number | null) => (total ? Math.min(100, Math.floor((received * 100) / total)) : null);

/** The command a Linux tester runs to finish the install; the path is single-quoted for the shell. */
export const aptCommand = (path: string) => `sudo apt install '${path.replaceAll("'", `'\\''`)}'`;

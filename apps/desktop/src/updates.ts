// Pure decisions of the update check (TB-033, ADR 0020, ADR 0080): versions, file names, the release choice, progress.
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

/**
 * The installed version: the build's `release.json` label (`X.Y.Z` or `X.Y.Z-rc.N`) when its X.Y.Z is the app's
 * version, else the final of the app's version (ADR 0080). A missing or bad label never throws.
 */
export function installedVersion(appVersion: string, label: unknown): Version {
  const app = parseInstalled(appVersion);
  const labelled = typeof label === "string" ? parseTag(`v${label}`) : undefined;
  return labelled && labelled.major === app.major && labelled.minor === app.minor && labelled.patch === app.patch ? labelled : app;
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

const SOURCE = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/;
const TEST_SOURCE = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/repos\/([^/]+)\/([^/]+)$/;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * The release source when it is exactly `https://api.github.com/repos/<owner>/<repo>`: no port, query, fragment,
 * credentials or trailing slash (ADR 0080). An unpackaged shell also takes `http://127.0.0.1:<port>/repos/<owner>/<repo>`
 * (the test host). The text is checked as written, so a port or slash that URL parsing would drop is refused.
 */
export function validateReleaseSource(url: unknown, packaged: boolean): string | undefined {
  if (typeof url !== "string") return undefined;
  const real = SOURCE.exec(url);
  const local = packaged ? null : TEST_SOURCE.exec(url);
  const [owner, repo] = real ? [real[1]!, real[2]!] : local && Number(local[1]) <= 65535 ? [local[2]!, local[3]!] : [];
  if (owner === undefined || repo === undefined || !OWNER.test(owner) || !REPO.test(repo) || repo === "." || repo === "..") return undefined;
  return url;
}

/**
 * The address of a release file, built from the source only (never from the answer): `https://github.com/<owner>/<repo>/releases/download/v<label>/<file>`,
 * or the same path on the loopback test host.
 */
export function downloadUrl(source: string, label: string, file: string): string {
  const parsed = new URL(source);
  const base = parsed.protocol === "http:" ? parsed.origin : "https://github.com";
  return `${base}${parsed.pathname.slice("/repos".length)}/releases/download/v${encodeURIComponent(label)}/${encodeURIComponent(file)}`;
}

/**
 * The install command of docs/install.md for the source's repository (ADR 0080), built from the source only: the
 * manual way when the app cannot replace itself (ADR 0081). The loopback test source names its repository the same way.
 */
export function installCommand(source: string): string {
  const [, , owner, repo] = new URL(source).pathname.split("/");
  return `curl -fsSL https://raw.githubusercontent.com/${owner}/${repo}/main/install.sh | bash`;
}

/** The release page, only when https on exactly `github.com` with no port or credentials. */
export function releasePage(page: unknown): string | undefined {
  if (typeof page !== "string" || !URL.canParse(page)) return undefined;
  const parsed = new URL(page);
  return parsed.protocol === "https:" && parsed.hostname === "github.com" && parsed.port === "" && !parsed.username && !parsed.password ? parsed.href : undefined;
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
      /** The release page, only when https on `github.com` (releasePage). */
      releasePage?: string;
      /** The expected installer name for this computer; absent when none is built for it. */
      name?: string;
      /** The expected name and `SHA256SUMS` are both among the release's asset names. */
      listed: boolean;
    };

interface Release {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  body?: unknown;
  html_url?: unknown;
  assets?: unknown;
}

/**
 * The highest eligible release of a GitHub `releases` answer (ADR 0080), or undefined when the answer is not a list.
 * Drafts and other tags are skipped; an rc tag or `prerelease: true` is eligible only with `includePrerelease`.
 * `found` only when it is above the installed version.
 */
export function pickRelease(releases: unknown, installed: Version, options: { includePrerelease: boolean; suffix: string | null }): Pick | undefined {
  if (!Array.isArray(releases)) return undefined;
  let best: { version: Version; release: Release; prerelease: boolean } | undefined;
  for (const item of releases as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const release = item as Release;
    const version = parseTag(release.tag_name);
    if (!version || release.draft === true) continue;
    const prerelease = version.rc !== undefined || release.prerelease === true;
    if (prerelease && !options.includePrerelease) continue;
    if (!best || compareVersions(version, best.version) > 0) best = { version, release, prerelease };
  }
  if (!best || compareVersions(best.version, installed) <= 0) return { kind: "up-to-date" };
  const label = (best.release.tag_name as string).slice(1);
  const name = options.suffix === null ? undefined : installerName(label, options.suffix);
  const assets = Array.isArray(best.release.assets) ? (best.release.assets as unknown[]) : [];
  const names = new Set(assets.map((asset) => (typeof asset === "object" && asset !== null ? (asset as { name?: unknown }).name : undefined)));
  const listed = name !== undefined && names.has(name) && names.has("SHA256SUMS");
  return { kind: "found", label, prerelease: best.prerelease, ...plainNotes(best.release.body), releasePage: releasePage(best.release.html_url), name, listed };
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

export type CheckReason = "offline" | "timeout" | "rate-limited" | "unexpected";

/** Automatic checks that keep failing are named once after this long (ADR 0080). */
export const NOTICE_AFTER_MS = 7 * DAY_MS;

export interface FailureState {
  /** When the first automatic check of the current failing stretch failed, epoch ms. */
  failingSince?: number;
  /** The notice of this stretch was shown. */
  failureNotified?: boolean;
}

/**
 * The failure state after a check (ADR 0080): success clears it; an automatic `unexpected` or `rate-limited` starts it
 * (again, when the clock was set back); anything else keeps it. `notify` asks the caller to show the notice and set the flag.
 */
export function nextFailureState(state: FailureState, outcome: "ok" | CheckReason, automatic: boolean, now: number): FailureState & { notify: boolean } {
  if (outcome === "ok") return { notify: false };
  const next: FailureState = {};
  if (state.failingSince !== undefined) next.failingSince = state.failingSince;
  if (state.failureNotified !== undefined) next.failureNotified = state.failureNotified;
  if (!automatic || (outcome !== "unexpected" && outcome !== "rate-limited")) return { ...next, notify: false };
  if (next.failingSince === undefined || next.failingSince > now) next.failingSince = now;
  return { ...next, notify: !next.failureNotified && now - next.failingSince >= NOTICE_AFTER_MS };
}

/** What the Updates page shows (static/updates.html, contract D of TB-033). */
export interface UpdatesState {
  /** The installed label (`0.1.0-rc.7`) when the build names a valid one, else the app's version. */
  installed: string;
  configured: boolean;
  os: "windows" | "macos" | "linux";
  options: { autoCheck: boolean; includePrerelease: boolean };
  view: View;
  /** The shell replaces itself (macOS, ADR 0081) instead of opening the installer. */
  selfInstall: boolean;
  /** This user can write the app and its folder, so Update may run; computed at each send. */
  replaceable: boolean;
  /** `installCommand(source)`, or "" without a source. */
  installCommand: string;
}

/** What the update banner in the dashboard window shows (static/banner.html, ADR 0081). */
export interface BannerState {
  installed: string;
  replaceable: boolean;
  installCommand: string;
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
  | { screen: "installing"; version: string }
  | {
      screen: "failed";
      step: "check" | "download" | "verify" | "install";
      version?: string;
      reason:
        | "offline" | "timeout" | "rate-limited" | "unexpected" | "interrupted" | "stalled" | "disk-full" | "not-writable" | "mismatch" | "unchecked"
        | "mount" | "copy" | "check" | "swap" | "launch" | "stuck" | "helper";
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

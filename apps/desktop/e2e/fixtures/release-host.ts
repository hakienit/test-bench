import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// A loopback stand-in for the GitLab release host (TB-033, ADR 0020): serves the releases list, SHA256SUMS and the
// installer under `/api/v4/projects/1`, records every request, and misbehaves on demand. Tests change `host.cfg` and
// `host.releases` between steps; `hold` / `open` stop and release an answer at a point the test chooses, so no test sleeps.

/** The end of the installer name for this computer, or undefined where no installer is built (Intel Mac, Windows on ARM, Linux arm64). */
export const SUFFIX =
  process.platform === "darwin" && process.arch === "arm64"
    ? "macos-arm64.dmg"
    : process.platform === "win32" && process.arch === "x64"
      ? "windows-x64-setup.exe"
      : process.platform === "linux" && process.arch === "x64"
        ? "linux-x64.deb"
        : undefined;
export const HAS_INSTALLER = SUFFIX !== undefined;
export const OS_NAME = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";

/** `label` is the tag without `v`. */
export const installerName = (label: string, suffix = SUFFIX ?? "none") => `test-bench-${label}-${suffix}`;

const ROOT = "/api/v4/projects/1";
const PACKAGE = ROOT + "/packages/generic/test-bench-desktop/";
export const MB = 1024 * 1024;

export interface Release {
  /** With the `v`. */
  tag: string;
  /** The GitLab description; default none. */
  notes?: string;
  upcoming?: boolean;
  /** Names of the asset links; default the installer for this computer. */
  links?: string[];
  /** `_links.self`; default an https address on another host. */
  self?: string;
}

export interface Recorded {
  method: string;
  /** Without the query. */
  path: string;
  /** Without the `?`. */
  query: string;
  headers: IncomingHttpHeaders;
  /** The header names as the client wrote them. */
  rawHeaders: string[];
  bodyLength: number;
  at: number;
  /** The client closed the connection before the answer ended (a timeout or a cancel on its side). */
  aborted: boolean;
  /** The answer ended. */
  done: boolean;
}

export type Gate = "releases" | "sums" | "installer";

export interface Config {
  releasesStatus: number;
  /** Sent as the body instead of the list (bad JSON, not a list). */
  releasesBody?: string;
  /** A valid list whose answer is over 1 MB. */
  releasesOversize: boolean;
  /** Redirects of the releases request before it is served; each is a 302 to the same origin. */
  releasesRedirects: number;
  /** One 302 to this absolute address instead of the list. */
  releasesRedirectTo?: string;
  sumsStatus: number;
  sumsMode: "ok" | "star" | "upper" | "missing-line" | "wrong-hash" | "empty";
  sumsRedirectTo?: string;
  installerStatus: number;
  installerSize: number;
  installerChunk: number;
  /** A pause after each chunk, in ms (the host paces the body; the test never sleeps). */
  installerEveryMs: number;
  /** After this many bytes the answer waits for `open("installer")` (`hold` first). */
  installerHoldAt?: number;
  /** After this many bytes the host destroys the connection. */
  installerDropAt?: number;
  /** After this many bytes the host sends nothing more and keeps the connection open. */
  installerStallAt?: number;
  /** Chunked answer without `Content-Length`. */
  installerNoLength: boolean;
  installerRedirectTo?: string;
  /** The file name the host suggests in `Content-Disposition`; the app must not use it. */
  installerSuggests: string;
}

const defaults = (): Config => ({
  releasesStatus: 200,
  releasesOversize: false,
  releasesRedirects: 0,
  sumsStatus: 200,
  sumsMode: "ok",
  installerStatus: 200,
  installerSize: 2 * MB,
  installerChunk: 64 * 1024,
  installerEveryMs: 0,
  installerNoLength: false,
  installerSuggests: "evil-name.exe",
});

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** The installer's bytes for a label: the same bytes on every request, different for each label and size. */
export function payload(label: string, size: number): Buffer {
  return Buffer.alloc(size, `installer-of-${label}-`);
}

export const checksumOf = (label: string, size: number) => sha256(payload(label, size));

export class ReleaseHost {
  readonly requests: Recorded[] = [];
  releases: Release[] = [];
  /** Where the asset links of every release point (a second host a test watches); default a path on this host. */
  trap?: string;
  cfg: Config = defaults();
  /** Called for every request before it is answered (after it is recorded); awaited. */
  onRequest?: (request: Recorded) => Promise<void> | void;
  private readonly server: Server;
  private readonly gates = new Map<Gate, { closed: boolean; waiting: Array<() => void> }>();
  readonly port: number;

  private constructor(server: Server) {
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  static async start(): Promise<ReleaseHost> {
    let host: ReleaseHost | undefined;
    const server = createServer((req, res) => void host!.handle(req, res));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    host = new ReleaseHost(server);
    return host;
  }

  get origin() {
    return `http://127.0.0.1:${this.port}`;
  }

  /** The value of `--release-source`. */
  get source() {
    return this.origin + ROOT;
  }

  async close() {
    for (const gate of this.gates.values()) for (const waiting of gate.waiting.splice(0)) waiting();
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }

  /** Requests whose path (without query) matches. */
  seen(path: RegExp | string): Recorded[] {
    return this.requests.filter((request) => (typeof path === "string" ? request.path === path : path.test(request.path)));
  }

  releasesRequests = () => this.seen(ROOT + "/releases");
  sumsRequests = () => this.seen(/\/SHA256SUMS$/);
  installerRequests = () => this.requests.filter((request) => request.path.startsWith(PACKAGE) && !request.path.endsWith("/SHA256SUMS"));

  /** Stops answers of this kind until `open`. */
  hold(gate: Gate) {
    this.gates.set(gate, { closed: true, waiting: this.gates.get(gate)?.waiting ?? [] });
  }

  open(gate: Gate) {
    const entry = this.gates.get(gate);
    if (!entry) return;
    entry.closed = false;
    for (const waiting of entry.waiting.splice(0)) waiting();
  }

  /** How many answers wait at the gate now. */
  held(gate: Gate) {
    return this.gates.get(gate)?.waiting.length ?? 0;
  }

  reset() {
    this.cfg = defaults();
    this.releases = [];
    this.trap = undefined;
    this.requests.length = 0;
    for (const gate of this.gates.keys()) this.open(gate);
  }

  private passGate(gate: Gate): Promise<void> {
    const entry = this.gates.get(gate);
    if (!entry?.closed) return Promise.resolve();
    return new Promise((done) => entry.waiting.push(done));
  }

  /** The release list as GitLab words it. */
  private list(other: string): string {
    const rows = this.releases.map((release) => {
      const label = release.tag.replace(/^v/, "");
      const links = (release.links ?? [installerName(label)]).map((name, index) => ({ id: index + 1, name, url: `${other}/${name}`, link_type: "package" }));
      return {
        tag_name: release.tag,
        name: release.tag,
        description: release.notes ?? "",
        upcoming_release: release.upcoming === true,
        released_at: "2026-11-01T00:00:00Z",
        assets: { count: links.length, sources: [], links },
        _links: { self: release.self ?? `https://gitlab.example.test/team/test-bench/-/releases/${release.tag}` },
      };
    });
    return JSON.stringify(rows);
  }

  /** The SHA256SUMS text for a label, as the mode says. */
  sums(label: string): string {
    const name = installerName(label);
    const hash = checksumOf(label, this.cfg.installerSize);
    const other = `${sha256(Buffer.from("other-file"))}  test-bench-${label}-other.bin\n`;
    switch (this.cfg.sumsMode) {
      case "star":
        return `${other}${hash} *${name}\n`;
      case "upper":
        return `${hash.toUpperCase()}  ${name}\n${other}`;
      case "missing-line":
        return other;
      case "wrong-hash":
        return `${sha256(Buffer.from("not the installer"))}  ${name}\n`;
      case "empty":
        return "";
      default:
        return `${other}${hash}  ${name}\n`;
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", this.origin);
    const record: Recorded = {
      method: req.method ?? "",
      path: decodeURIComponent(url.pathname),
      query: url.search.replace(/^\?/, ""),
      headers: req.headers,
      rawHeaders: req.rawHeaders.filter((_value, index) => index % 2 === 0),
      bodyLength: 0,
      at: Date.now(),
      aborted: false,
      done: false,
    };
    this.requests.push(record);
    req.on("data", (chunk: Buffer) => (record.bodyLength += chunk.length));
    res.on("finish", () => (record.done = true));
    const closed = new Promise<void>((done) =>
      res.on("close", () => {
        if (!res.writableFinished) record.aborted = true;
        done();
      }),
    );
    try {
      await this.onRequest?.(record);
      await this.route(record, url, res, closed);
    } catch {
      res.destroy();
    }
  }

  private send(res: ServerResponse, status: number, body: string | Buffer, type = "application/json") {
    res.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body) });
    res.end(body);
  }

  private redirect(res: ServerResponse, to: string) {
    res.writeHead(302, { location: to, "content-length": 0 });
    res.end();
  }

  private async route(record: Recorded, url: URL, res: ServerResponse, closed: Promise<void>) {
    const { cfg } = this;
    const path = record.path;
    // Same-origin redirect hops of the releases request.
    const hop = /^\/api\/v4\/projects\/1\/hop\/(\d+)$/.exec(path);
    if (hop) {
      const left = Number(hop[1]);
      return left > 0 ? this.redirect(res, `${this.origin}${ROOT}/hop/${left - 1}`) : this.serveReleases(res);
    }
    if (path === ROOT + "/releases") {
      if (cfg.releasesRedirectTo) return this.redirect(res, cfg.releasesRedirectTo);
      if (cfg.releasesRedirects > 0) return this.redirect(res, `${this.origin}${ROOT}/hop/${cfg.releasesRedirects - 1}`);
      return this.serveReleases(res);
    }
    if (path.startsWith(PACKAGE)) {
      const [label, file] = path.slice(PACKAGE.length).split("/");
      if (!label || !file) return this.send(res, 404, "{}");
      if (file === "SHA256SUMS") {
        await this.passGate("sums");
        if (cfg.sumsRedirectTo) return this.redirect(res, cfg.sumsRedirectTo);
        if (cfg.sumsStatus !== 200) return this.send(res, cfg.sumsStatus, "{}");
        return this.send(res, 200, this.sums(label), "text/plain");
      }
      if (file === installerName(label)) return this.serveInstaller(label, res, closed);
    }
    return this.send(res, 404, "{}");
  }

  private async serveReleases(res: ServerResponse) {
    const { cfg } = this;
    await this.passGate("releases");
    if (cfg.releasesStatus !== 200) return this.send(res, cfg.releasesStatus, "{}");
    if (cfg.releasesBody !== undefined) return this.send(res, 200, cfg.releasesBody);
    if (cfg.releasesOversize) {
      const rows = JSON.parse(this.list(this.trap ?? this.origin + "/elsewhere")) as unknown[];
      rows.push({ tag_name: "v0.0.0", description: "x".repeat(MB + 4096) });
      return this.send(res, 200, JSON.stringify(rows));
    }
    return this.send(res, 200, this.list(this.trap ?? this.origin + "/elsewhere"));
  }

  private async serveInstaller(label: string, res: ServerResponse, closed: Promise<void>) {
    const { cfg } = this;
    if (cfg.installerRedirectTo) return this.redirect(res, cfg.installerRedirectTo);
    if (cfg.installerStatus !== 200) return this.send(res, cfg.installerStatus, "{}");
    const bytes = payload(label, cfg.installerSize);
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${cfg.installerSuggests}"`,
      ...(cfg.installerNoLength ? {} : { "content-length": bytes.length }),
    });
    let sent = 0;
    let held = false;
    while (sent < bytes.length) {
      if (res.destroyed) return;
      if (cfg.installerDropAt !== undefined && sent >= cfg.installerDropAt) return void res.destroy();
      if (cfg.installerStallAt !== undefined && sent >= cfg.installerStallAt) return void (await closed);
      if (cfg.installerHoldAt !== undefined && sent >= cfg.installerHoldAt && !held) {
        held = true;
        await this.passGate("installer");
        continue;
      }
      const stops = [cfg.installerDropAt, cfg.installerStallAt, held ? undefined : cfg.installerHoldAt].filter((at): at is number => at !== undefined && at > sent);
      const end = Math.min(bytes.length, sent + cfg.installerChunk, ...stops);
      // `closed` is the one close listener of the response; a `once("close")` per write piled up past the limit of ten.
      if (!res.write(bytes.subarray(sent, end))) await Promise.race([new Promise<void>((done) => res.once("drain", done)), closed]);
      sent = end;
      if (cfg.installerEveryMs > 0) await new Promise((done) => setTimeout(done, cfg.installerEveryMs));
    }
    res.end();
  }
}

/** A version one minor above `installed`: `0.1.0` gives `0.2.0`. */
export const minorAbove = (installed: string, steps = 1) => {
  const [major, minor] = installed.split(".").map(Number);
  return `${major}.${minor! + steps}.0`;
};

// Container PDF check: node scripts/check-image-pdf.mjs <image>   (for example test-bench:local)
// Prints a small report to PDF the way a hosted environment does (ADR 0002): starts the image's `pdf` service
// with the settings of deploy/compose.yaml and the seccomp profile the image ships in
// /app/deploy/pdf-seccomp.json (Docker's default when an older image has none), then prints from a second
// container like `app`: uid 1000, Docker's default seccomp, no network, the shared socket volume read-only. The
// volume is a tmpfs owned by uid 1000 with mode 700, as compose.yaml defines it. Last line on
// success: "PDF bytes <n> %PDF-", exit 0; anything else exits non-zero. Both containers and the volume are
// always removed.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const PROFILE = "/app/deploy/pdf-seccomp.json";
const SOCKET = "/run/pdf/print.sock";
/** docker volume create options of compose.yaml's pdf-socket volume. */
export const VOLUME_OPTS = ["--opt", "type=tmpfs", "--opt", "device=tmpfs", "--opt", "o=size=64k,uid=1000,gid=1000,mode=0700"];
/** compose.yaml's pdf healthcheck command. */
export const HEALTH = ["node", "-e", "require('node:http').get({socketPath:'/run/pdf/print.sock',path:'/healthz'},(r)=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"];
const SNIPPET = `
import { htmlToPdf, REPORT_HEAD } from "/app/packages/reports/src/index.ts";
const pdf = await htmlToPdf(REPORT_HEAD + "<title>check</title></head><body><p>Test Bench PDF check</p></body></html>", "/tmp/pdf-check", process.env, { socket: "${SOCKET}" });
console.log("PDF bytes " + pdf.length + " " + pdf.subarray(0, 5).toString("latin1"));
`;

/** docker run arguments for the pdf service, as compose.yaml runs it; profile null means Docker's default seccomp. */
export function pdfArgs(image, profile, volume) {
  const seccomp = profile ? ["--security-opt", "seccomp=" + profile] : [];
  return [
    "run", "-d", "--network", "none", "--read-only", "--tmpfs", "/tmp:size=256m", "--env", "HOME=/tmp",
    "--cap-drop", "ALL", "--cap-add", "SYS_CHROOT", "--security-opt", "no-new-privileges:true", ...seccomp,
    "--pids-limit", "512", "--memory", "2g", "--volume", volume + ":/run/pdf",
    "--entrypoint", "tini", image, "--", "node", "/app/packages/reports/src/print-server.ts", SOCKET,
  ];
}

/** docker run arguments for the printing client, as `app` runs: Docker's default seccomp, uid 1000, no network. */
export function clientArgs(image, volume) {
  return ["run", "--rm", "--network", "none", "--user", "1000:1000", "--volume", volume + ":/run/pdf:ro", "--entrypoint", "node", image, "--input-type=module", "-e", SNIPPET];
}

/** The success line of the snippet's output, or null. */
export function pdfLine(stdout) {
  return stdout.match(/^PDF bytes [1-9]\d* %PDF-$/m)?.[0] ?? null;
}

const docker = (args, options = {}) => spawnSync("docker", args, { encoding: "utf8", ...options });
const why = (result) => (result.stderr || result.error?.message || "").trim();

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const image = process.argv[2];
  if (!image || process.argv.length > 3) throw new Error("Usage: node scripts/check-image-pdf.mjs <image>");
  if (image.startsWith("-")) throw new Error("The image must not start with '-': " + image);
  const dir = mkdtempSync(join(tmpdir(), "tb-pdf-check-"));
  const volume = "tb-pdf-check-" + randomBytes(6).toString("hex");
  let created = null;
  let pdf = null;
  let volumeMade = false;
  try {
    const made = docker(["create", image]);
    if (made.status !== 0) throw new Error("docker create failed: " + why(made));
    created = made.stdout.trim();
    const profile = join(dir, "pdf-seccomp.json");
    const copy = docker(["cp", created + ":" + PROFILE, profile]);
    if (copy.status !== 0) console.log("docker cp: " + why(copy));
    console.log(copy.status === 0 ? "seccomp " + PROFILE + " from the image" : "seccomp Docker default (no " + PROFILE + " in the image)");

    const vol = docker(["volume", "create", ...VOLUME_OPTS, volume]);
    if (vol.status !== 0) throw new Error("docker volume create failed: " + why(vol));
    volumeMade = true;
    const started = docker(pdfArgs(image, copy.status === 0 ? profile : null, volume));
    if (started.status !== 0) throw new Error("starting the pdf service failed: " + why(started));
    pdf = started.stdout.trim();

    let healthy = false;
    for (const end = Date.now() + 30_000; !healthy && Date.now() < end; ) {
      healthy = docker(["exec", pdf, ...HEALTH], { timeout: 5_000 }).status === 0;
      if (!healthy) {
        if (docker(["inspect", "--format", "{{.State.Running}}", pdf]).stdout.trim() !== "true") break;
        await sleep(1_000);
      }
    }
    let line = null;
    if (healthy) {
      console.log("pdf service healthy");
      const run = docker(clientArgs(image, volume), { stdio: ["ignore", "pipe", "inherit"], timeout: 180_000 });
      line = run.status === 0 ? pdfLine(run.stdout) : null;
      if (!line) console.log("PDF FAILED (exit " + (run.status ?? run.error?.code ?? run.signal) + ")");
    } else console.log("PDF FAILED (the pdf service stopped or was not healthy within 30 s)");
    if (!line) {
      const logs = docker(["logs", "--tail", "50", pdf]);
      process.stderr.write(logs.stdout + logs.stderr);
    }
    if (line) console.log(line);
    process.exitCode = line ? 0 : 1;
  } finally {
    for (const id of [pdf, created]) if (id) docker(["rm", "-f", id]);
    if (volumeMade) docker(["volume", "rm", volume]);
    rmSync(dir, { recursive: true, force: true });
  }
}

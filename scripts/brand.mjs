// pnpm brand: draws brand/logo.svg into the icns, ico and PNG files the installers, windows and web tab use (ADR 0021).
// Plain Node: a strict parser for the few SVG shapes the mark uses and a small anti-aliased renderer. Anything else
// in the SVG is an error, not a silent mis-render.
import { realpathSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";

export const SOURCE = "brand/logo.svg";
export const PALETTE = ["#087f83", "#ffffff", "#e5f5f3"];
export const MAC_SCALE = 824 / (0.92 * 1024); // teal shape 824 of 1024 px (Big Sur grid), centred, transparent border
export const TOLERANCE = 2; // max per-channel difference, decoded file vs fresh render
export const OUTPUTS = [
  { file: "apps/desktop/build/icon.icns", kind: "icns", sizes: [16, 32, 64, 128, 256, 512, 1024], scale: MAC_SCALE },
  { file: "apps/desktop/build/icon.ico", kind: "ico", sizes: [16, 32, 48, 256], scale: 1 },
  { file: "apps/desktop/static/icon.png", kind: "png", sizes: [512], scale: 1 }, // window + Linux
  { file: "apps/web/public/favicon.ico", kind: "ico", sizes: [16, 32, 48], scale: 1 },
];

const fail = (reason) => {
  throw new Error(`${SOURCE}: ${reason}`);
};
const ICNS_TYPES = { 16: "icp4", 32: "icp5", 64: "icp6", 128: "ic07", 256: "ic08", 512: "ic09", 1024: "ic10" };
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// ---- parse ----

const ATTRS = {
  svg: ["xmlns", "viewBox"],
  rect: ["x", "y", "width", "height", "rx", "fill"],
  path: ["d", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "transform"],
};

function colour(value, what) {
  const hex = String(value).toLowerCase();
  if (!PALETTE.includes(hex)) fail(`${what} ${value} is not a palette colour`);
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

const num = (value, what) => (/^-?\d+(\.\d+)?$/.test(value ?? "") ? Number(value) : fail(`${what} must be a number`));

const ARGS = { m: 2, l: 2, h: 1, v: 1, a: 7 };

// Flattens M L H V A (absolute and relative) into line segments [x0, y0, x1, y1]; arcs must be circular.
function pathSegments(d, [tx, ty]) {
  const tokens = d.match(/[MmLlHhVvAa]|-?\d*\.?\d+/g) ?? [];
  if (tokens.join("").length !== d.replace(/[\s,]/g, "").length) fail("path d has an unsupported command");
  const segments = [];
  let x = 0, y = 0, sx = 0, sy = 0, cmd = "";
  const line = (nx, ny) => {
    segments.push([x + tx, y + ty, nx + tx, ny + ty]);
    x = nx;
    y = ny;
  };
  for (let i = 0; i < tokens.length; ) {
    if (/[A-Za-z]/.test(tokens[i])) cmd = tokens[i++];
    else if (!cmd) fail("path d must start with M");
    const lower = cmd.toLowerCase();
    const a = tokens.slice(i, i + ARGS[lower]).map(Number);
    if (a.length < ARGS[lower] || a.some(Number.isNaN)) fail("path d has missing numbers");
    i += ARGS[lower];
    const rel = cmd === lower;
    const [bx, by] = rel ? [x, y] : [0, 0];
    if (lower === "m") {
      x = sx = bx + a[0];
      y = sy = by + a[1];
      cmd = rel ? "l" : "L"; // extra pairs after M are lines
    } else if (lower === "l") line(bx + a[0], by + a[1]);
    else if (lower === "h") line(rel ? x + a[0] : a[0], y);
    else if (lower === "v") line(x, rel ? y + a[0] : a[0]);
    else arc(a, bx, by);
  }
  return segments;

  function arc([r, ry, rot, large, sweep, ex, ey], bx, by) {
    if (r !== ry || rot !== 0) fail("only circular arcs without rotation are supported");
    const nx = bx + ex, ny = by + ey;
    const half = Math.hypot(nx - x, ny - y) / 2;
    if (!half) return;
    r = Math.max(r, half);
    // Centre lies on the chord's perpendicular bisector.
    const off = Math.sqrt(Math.max(0, r * r - half * half)) * (large !== sweep ? -1 : 1);
    const mx = (x + nx) / 2, my = (y + ny) / 2;
    const cx = mx + (off * (ny - y)) / (2 * half), cy = my - (off * (nx - x)) / (2 * half);
    const a0 = Math.atan2(y - cy, x - cx);
    let delta = Math.atan2(ny - cy, nx - cx) - a0;
    if (sweep && delta < 0) delta += 2 * Math.PI;
    if (!sweep && delta > 0) delta -= 2 * Math.PI;
    const steps = Math.ceil(Math.abs(delta) / (Math.PI / 64));
    for (let s = 1; s < steps; s++) line(cx + r * Math.cos(a0 + (delta * s) / steps), cy + r * Math.sin(a0 + (delta * s) / steps));
    line(nx, ny);
  }
}

/** Shapes of the logo, in paint order. Throws Error("brand/logo.svg: <reason>") outside the subset or palette. */
export function parseLogo(svgText) {
  for (const [re, what] of [[/<script|<text|<style|<defs|Gradient|<image|<use|<foreignObject/i, "unsupported element"], [/url\(|href/i, "external reference"], [/\son\w+\s*=/i, "event attribute"]])
    if (re.test(svgText)) fail(what);
  const tags = [...svgText.matchAll(/<(\/?)([\w:-]+)([^>]*)>/g)];
  if (svgText.replace(/<[^>]*>/g, "").trim() || /<[!?]/.test(svgText)) fail("only elements are allowed (no text, comments or declarations)");
  const shapes = [];
  let root = false;
  for (const [, closing, name, rest] of tags) {
    if (closing) {
      if (name !== "svg") fail(`unexpected </${name}>`);
      continue;
    }
    if (!ATTRS[name]) fail(`element <${name}> is not supported`);
    const attrs = {};
    const left = rest.replace(/([\w:-]+)="([^"]*)"/g, (_, k, v) => {
      if (!ATTRS[name].includes(k)) fail(`attribute ${k} is not supported on <${name}>`);
      attrs[k] = v;
      return "";
    });
    if (left.replace("/", "").trim()) fail(`<${name}> has malformed attributes`);
    if (name === "svg") {
      if (attrs.viewBox !== "0 0 100 100" || !attrs.xmlns) fail('svg needs viewBox="0 0 100 100" and xmlns');
      root = true;
    } else if (!root) fail("svg must be the root element");
    else if (name === "rect") {
      const [x, y, w, h, rx] = ["x", "y", "width", "height", "rx"].map((k) => num(attrs[k], k));
      shapes.push({ type: "rect", x, y, w, h, rx, color: colour(attrs.fill, "fill") });
    } else {
      if (attrs.fill !== "none") fail('path needs fill="none"');
      if (attrs["stroke-linecap"] !== "round" || attrs["stroke-linejoin"] !== "round") fail("path needs round caps and joins");
      const t = attrs.transform === undefined ? [0, 0] : /^translate\((-?[\d.]+),\s*(-?[\d.]+)\)$/.exec(attrs.transform)?.slice(1).map(Number) ?? fail("transform must be translate(x,y)");
      shapes.push({ type: "path", width: num(attrs["stroke-width"], "stroke-width"), color: colour(attrs.stroke, "stroke"), segments: pathSegments(attrs.d ?? fail("path needs d"), t) });
    }
  }
  return root ? shapes : fail("no svg element");
}

// ---- render ----

function distToSegment(px, py, [x0, y0, x1, y1]) {
  const dx = x1 - x0, dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.min(1, Math.max(0, ((px - x0) * dx + (py - y0) * dy) / len2)) : 0;
  return Math.hypot(px - x0 - t * dx, py - y0 - t * dy);
}

// Signed distance (user units, negative inside) of a shape at a point.
function signedDistance(shape, px, py) {
  if (shape.type === "path") {
    let d = Infinity;
    for (const s of shape.segments) d = Math.min(d, distToSegment(px, py, s));
    return d - shape.width / 2;
  }
  const qx = Math.abs(px - shape.x - shape.w / 2) - (shape.w / 2 - shape.rx);
  const qy = Math.abs(py - shape.y - shape.h / 2) - (shape.h / 2 - shape.rx);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - shape.rx;
}

function bounds(shape) {
  if (shape.type === "rect") return [shape.x, shape.y, shape.x + shape.w, shape.y + shape.h];
  const xs = shape.segments.flatMap((s) => [s[0], s[2]]), ys = shape.segments.flatMap((s) => [s[1], s[3]]);
  const r = shape.width / 2;
  return [Math.min(...xs) - r, Math.min(...ys) - r, Math.max(...xs) + r, Math.max(...ys) + r];
}

/** RGBA (straight alpha) of the logo at size x size px; scale < 1 shrinks it about the centre. */
export function render(svgText, size, scale = 1) {
  const shapes = parseLogo(svgText);
  const k = (size / 100) * scale; // px per user unit
  const toPx = (u) => ((u - 50) * scale + 50) * (size / 100) - 0.5;
  const buf = new Float64Array(size * size * 4); // colour 0-255, alpha 0-1
  for (const shape of shapes) {
    const [x0, y0, x1, y1] = bounds(shape).map(toPx);
    for (let py = Math.max(0, Math.floor(y0) - 1); py <= Math.min(size - 1, Math.ceil(y1) + 1); py++)
      for (let px = Math.max(0, Math.floor(x0) - 1); px <= Math.min(size - 1, Math.ceil(x1) + 1); px++) {
        const ux = ((px + 0.5) / size * 100 - 50) / scale + 50, uy = ((py + 0.5) / size * 100 - 50) / scale + 50;
        const cover = Math.min(1, Math.max(0, 0.5 - signedDistance(shape, ux, uy) * k));
        if (!cover) continue;
        const i = (py * size + px) * 4;
        const alpha = cover + buf[i + 3] * (1 - cover);
        for (let c = 0; c < 3; c++) buf[i + c] = (shape.color[c] * cover + buf[i + c] * buf[i + 3] * (1 - cover)) / alpha;
        buf[i + 3] = alpha;
      }
  }
  const out = new Uint8Array(buf.length);
  for (let i = 0; i < buf.length; i += 4) {
    for (let c = 0; c < 3; c++) out[i + c] = Math.round(buf[i + c]);
    out[i + 3] = Math.round(buf[i + 3] * 255);
  }
  return out;
}

// ---- encode ----

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
}

function encodePng(rgba, size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1)); // filter byte 0 per row
  for (let y = 0; y < size; y++) rows.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), y * (size * 4 + 1) + 1);
  return Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(rows, { level: 9 })), pngChunk("IEND", Buffer.alloc(0))]);
}

// 32-bit BMP for an ico entry: BITMAPINFOHEADER with double height, BGRA bottom-up, then a zero AND mask.
function encodeBmp(rgba, size) {
  const head = Buffer.alloc(40);
  head.writeUInt32LE(40, 0);
  head.writeInt32LE(size, 4);
  head.writeInt32LE(size * 2, 8);
  head.writeUInt16LE(1, 12);
  head.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const s = (y * size + x) * 4, d = ((size - 1 - y) * size + x) * 4;
      pixels.set([rgba[s + 2], rgba[s + 1], rgba[s], rgba[s + 3]], d);
    }
  return Buffer.concat([head, pixels, Buffer.alloc((Math.ceil(size / 32) * 4) * size)]);
}

/** File bytes for one OUTPUTS entry. */
export function encode(output, svgText) {
  const images = output.sizes.map((size) => ({ size, rgba: render(svgText, size, output.scale) }));
  if (output.kind === "png") return encodePng(images[0].rgba, images[0].size);
  if (output.kind === "icns") {
    const entries = images.map(({ size, rgba }) => {
      const png = encodePng(rgba, size);
      const head = Buffer.alloc(8);
      head.write(ICNS_TYPES[size], "latin1");
      head.writeUInt32BE(png.length + 8, 4);
      return Buffer.concat([head, png]);
    });
    const body = Buffer.concat(entries);
    const head = Buffer.alloc(8);
    head.write("icns", "latin1");
    head.writeUInt32BE(body.length + 8, 4);
    return Buffer.concat([head, body]);
  }
  const data = images.map(({ size, rgba }) => (size >= 256 ? encodePng(rgba, size) : encodeBmp(rgba, size)));
  const dir = Buffer.alloc(6 + 16 * images.length);
  dir.writeUInt16LE(1, 2);
  dir.writeUInt16LE(images.length, 4);
  let offset = dir.length;
  images.forEach(({ size }, i) => {
    dir.set([size % 256, size % 256, 0, 0], 6 + 16 * i); // 0 means 256
    dir.writeUInt16LE(1, 10 + 16 * i);
    dir.writeUInt16LE(32, 12 + 16 * i);
    dir.writeUInt32LE(data[i].length, 14 + 16 * i);
    dir.writeUInt32LE(offset, 18 + 16 * i);
    offset += data[i].length;
  });
  return Buffer.concat([dir, ...data]);
}

// ---- decode ----

function decodePng(bytes) {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("not a PNG");
  let size = 0;
  const idat = [];
  for (let at = 8; at < bytes.length; ) {
    const length = bytes.readUInt32BE(at), type = bytes.toString("latin1", at + 4, at + 8);
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) throw new Error("only 8-bit RGBA PNG is supported");
      size = data.readUInt32BE(0);
    } else if (type === "IDAT") idat.push(data);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    if (raw[y * (size * 4 + 1)] !== 0) throw new Error("only PNG filter 0 is supported");
    rgba.set(raw.subarray(y * (size * 4 + 1) + 1, (y + 1) * (size * 4 + 1)), y * size * 4);
  }
  return { size, rgba };
}

function decodeBmp(bytes, size) {
  const rgba = new Uint8Array(size * size * 4);
  const header = bytes.readUInt32LE(0);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const s = header + ((size - 1 - y) * size + x) * 4, d = (y * size + x) * 4;
      rgba.set([bytes[s + 2], bytes[s + 1], bytes[s], bytes[s + 3]], d);
    }
  return { size, rgba };
}

/** Images inside a file of kind "png", "ico" or "icns", as [{ size, rgba }]. */
export function decode(kind, bytes) {
  if (kind === "png") return [decodePng(bytes)];
  if (kind === "icns") {
    if (bytes.toString("latin1", 0, 4) !== "icns") throw new Error("not an icns");
    const images = [];
    for (let at = 8; at < bytes.length; ) {
      const length = bytes.readUInt32BE(at + 4);
      images.push(decodePng(bytes.subarray(at + 8, at + length)));
      at += length;
    }
    return images;
  }
  if (bytes.readUInt16LE(0) !== 0 || bytes.readUInt16LE(2) !== 1) throw new Error("not an ico");
  return Array.from({ length: bytes.readUInt16LE(4) }, (_, i) => {
    const entry = 6 + 16 * i;
    const data = bytes.subarray(bytes.readUInt32LE(entry + 12), bytes.readUInt32LE(entry + 12) + bytes.readUInt32LE(entry + 8));
    return data.subarray(0, 8).equals(PNG_SIGNATURE) ? decodePng(data) : decodeBmp(data, bytes[entry] || 256);
  });
}

// ---- commands ----

const here = fileURLToPath(new URL("..", import.meta.url));

/** Repo-relative OUTPUTS paths that are missing or differ from a fresh render by more than TOLERANCE. */
export function stale(root = here) {
  const svg = readFileSync(join(root, SOURCE), "utf8");
  return OUTPUTS.filter((output) => {
    const path = join(root, output.file);
    if (!existsSync(path)) return true;
    try {
      const images = decode(output.kind, readFileSync(path));
      if (images.map((i) => i.size).join() !== output.sizes.join()) return true;
      return images.some(({ size, rgba }) => {
        const fresh = render(svg, size, output.scale);
        return rgba.some((v, i) => Math.abs(v - fresh[i]) > TOLERANCE);
      });
    } catch {
      return true;
    }
  }).map((output) => output.file);
}

/** Writes every OUTPUTS file from the SVG. */
export function main(root = here) {
  const svg = readFileSync(join(root, SOURCE), "utf8");
  for (const output of OUTPUTS) {
    const path = join(root, output.file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, encode(output, svg));
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();

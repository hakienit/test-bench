// TB-037: the app icon is drawn once (brand/logo.svg) and every generated file must match it.
// Written against the contract in the plan; criteria 3, 6 and 10 to 13 are in apps/desktop/e2e/RELEASE-CHECKLIST.md.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { decode, main, OUTPUTS, PALETTE, parseLogo, render, SOURCE, stale, TOLERANCE } from "./brand.mjs";
import { findCoupling, GENERIC_PATTERNS, loadDenylist } from "./coupling-guard.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFileSync(join(ROOT, file));
const svg = () => read(SOURCE).toString("utf8");
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEAL = "#087f83";
const WHITE = "#ffffff";
const MINT = "#e5f5f3";

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const distance = (pixel, hex) => Math.hypot(...rgb(hex).map((channel, i) => pixel[i] - channel));
const px = (rgba, size, x, y) => Array.from(rgba.subarray((y * size + x) * 4, (y * size + x) * 4 + 4));

// WCAG 2.x relative luminance and contrast ratio.
function luminance(hex) {
  const [r, g, b] = rgb(hex).map((value) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

/** Bounding box of pixels with alpha above half: where the shape starts and ends. */
function shapeBox(rgba, size) {
  let left = size;
  let right = -1;
  let top = size;
  let bottom = -1;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++)
      if (rgba[(y * size + x) * 4 + 3] > 127) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
  return { left, right, top, bottom, width: right - left + 1, height: bottom - top + 1 };
}

/** First pixel beyond the tolerance, or null. Colour is ignored where the expected pixel is fully transparent. */
function firstMismatch(actual, expected, tolerance = TOLERANCE) {
  assert.equal(actual.length, expected.length, "rgba length");
  for (let i = 0; i < expected.length; i += 4) {
    const clear = expected[i + 3] === 0 && actual[i + 3] === 0;
    for (let c = clear ? 3 : 0; c < 4; c++) if (Math.abs(actual[i + c] - expected[i + c]) > tolerance) return { pixel: i / 4, channel: c, actual: actual[i + c], expected: expected[i + c] };
  }
  return null;
}

// A PNG reader of our own (RGBA 8-bit, not interlaced), so the file Electron loads is not judged by brand.mjs alone.
function readPng(bytes) {
  assert.ok(bytes.subarray(0, 8).equals(PNG_SIGNATURE), "png signature");
  let offset = 8;
  let width = 0;
  let height = 0;
  const data = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      assert.equal(body[8], 8, "bit depth");
      assert.equal(body[9], 6, "colour type RGBA");
      assert.equal(body[12], 0, "not interlaced");
    }
    if (type === "IDAT") data.push(body);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 4;
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const value = raw[y * (stride + 1) + 1 + i];
      const left = i >= 4 ? out[y * stride + i - 4] : 0;
      const up = y ? out[(y - 1) * stride + i] : 0;
      const upLeft = y && i >= 4 ? out[(y - 1) * stride + i - 4] : 0;
      const paeth = () => {
        const p = left + up - upLeft;
        const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        return pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      };
      out[y * stride + i] = (value + [0, left, up, (left + up) >> 1, paeth()][filter]) & 255;
    }
  }
  return { width, height, rgba: out };
}

/** A temporary checkout holding only the source, the script and the generated files (no git needed). */
async function scratchRoot(withOutputs) {
  const root = await mkdtemp(join(tmpdir(), "brand-"));
  await mkdir(join(root, "scripts"));
  await mkdir(join(root, "brand"));
  await cp(join(ROOT, "scripts", "brand.mjs"), join(root, "scripts", "brand.mjs"));
  await cp(join(ROOT, SOURCE), join(root, SOURCE));
  for (const { file } of OUTPUTS) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    if (withOutputs) await cp(join(ROOT, file), join(root, file));
  }
  return root;
}

test("AC1: brand/logo.svg is the only SVG that draws the mark and has viewBox 0 0 100 100", () => {
  const text = svg();
  assert.match(text, /<svg\b[^>]*\bviewBox="0 0 100 100"/);
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.svg"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  assert.ok(files.includes(SOURCE), "brand/logo.svg is listed by git (tracked or not yet added)");
  const drawing = /#087f83|#e5f5f3|M24 28h34/i;
  const others = files.filter((file) => file !== SOURCE && drawing.test(readFileSync(join(ROOT, file), "utf8")));
  assert.deepEqual(others, [], "no other SVG draws the mark");
});

test("AC2: the source uses only the three palette colours and nothing active or external", () => {
  assert.deepEqual([...PALETTE].sort(), [MINT, TEAL, WHITE].sort());
  const text = svg();
  const colours = new Set((text.match(/#[0-9a-f]{3,8}\b/gi) ?? []).map((colour) => colour.toLowerCase()));
  assert.deepEqual([...colours].sort(), [MINT, TEAL, WHITE].sort(), "exactly the palette");
  assert.doesNotMatch(text, /<\s*(?:linearGradient|radialGradient|text|script|image|use|style|foreignObject)\b/i);
  assert.doesNotMatch(text, /url\(|href\s*=|\bon\w+\s*=|<!ENTITY|<!DOCTYPE|javascript:/i);
  assert.doesNotThrow(() => parseLogo(text));
});

test("AC2: the parser refuses anything outside the subset or palette, naming brand/logo.svg", () => {
  const text = svg();
  const bad = {
    gradient: text.replace("</svg>", '<defs><linearGradient id="g"/></defs></svg>'),
    text: text.replace("</svg>", "<text>T</text></svg>"),
    script: text.replace("</svg>", "<script>alert(1)</script></svg>"),
    external: text.replace("</svg>", '<image href="https://example.test/a.png"/></svg>'),
    url: text.replace(TEAL, "url(#g)"),
    colour: text.replace(TEAL, "#ff0000"),
    handler: text.replace("<svg ", '<svg onload="alert(1)" '),
    style: text.replace("<rect ", '<rect style="fill:red" '),
    viewBox: text.replace('viewBox="0 0 100 100"', 'viewBox="0 0 24 24"'),
  };
  for (const [name, mutated] of Object.entries(bad)) assert.throws(() => parseLogo(mutated), /brand\/logo\.svg/, name);
});

test("AC4: white and mint each contrast with the teal fill at least 3:1", () => {
  const text = svg();
  const fill = text.match(/<rect\b[^>]*\bfill="(#[0-9a-f]{6})"/i)?.[1].toLowerCase();
  const strokes = [...text.matchAll(/\bstroke="(#[0-9a-f]{6})"/gi)].map((match) => match[1].toLowerCase());
  assert.equal(fill, TEAL, "the rounded square is teal");
  assert.deepEqual(strokes, [WHITE, MINT], "T is white, B is mint");
  assert.ok(contrast(WHITE, fill) >= 3, "white " + contrast(WHITE, fill).toFixed(2));
  assert.ok(contrast(MINT, fill) >= 3, "mint " + contrast(MINT, fill).toFixed(2));
});

test("AC5: at 16x16 both white and mint letter pixels are present", () => {
  const size = 16;
  const rgba = render(svg(), size);
  assert.equal(rgba.length, size * size * 4);
  // A letter pixel is opaque and within 12 of the pure colour (white and mint are 31 apart; teal is far from both).
  const count = (hex) => {
    let n = 0;
    for (let i = 0; i < rgba.length; i += 4) if (rgba[i + 3] === 255 && distance([rgba[i], rgba[i + 1], rgba[i + 2]], hex) <= 12) n++;
    return n;
  };
  const [white, mint] = [count(WHITE), count(MINT)];
  assert.ok(white >= 2, "white letter pixels: " + white);
  assert.ok(mint >= 2, "mint letter pixels: " + mint);
});

test("AC7: every committed icon file holds the sizes asked for and matches a fresh render", () => {
  const source = svg();
  for (const output of OUTPUTS) {
    const bytes = read(output.file);
    const images = decode(output.kind, bytes);
    assert.deepEqual(images.map((image) => image.size).sort((a, b) => a - b), [...output.sizes].sort((a, b) => a - b), output.file + " sizes");
    for (const { size, rgba } of images) {
      assert.equal(rgba.length, size * size * 4, output.file + " " + size);
      const bad = firstMismatch(rgba, render(source, size, output.scale));
      assert.equal(bad, null, output.file + " at " + size + " px differs from a fresh render: " + JSON.stringify(bad));
    }
  }
  assert.deepEqual(stale(ROOT), [], "stale() finds nothing");
});

test("AC7: the file structures are valid, read without brand.mjs", () => {
  const find = (file) => OUTPUTS.find((output) => output.file === file);
  // Window and Linux PNG.
  const png = readPng(read("apps/desktop/static/icon.png"));
  assert.deepEqual([png.width, png.height], [512, 512]);
  assert.equal(firstMismatch(png.rgba, render(svg(), 512, 1)), null, "icon.png pixels");
  // Windows ico: 16, 32, 48 as BMP, 256 as PNG, all 32-bit.
  for (const file of ["apps/desktop/build/icon.ico", "apps/web/public/favicon.ico"]) {
    const ico = read(file);
    assert.deepEqual([ico.readUInt16LE(0), ico.readUInt16LE(2)], [0, 1], file + " header");
    const count = ico.readUInt16LE(4);
    const sizes = [];
    for (let i = 0; i < count; i++) {
      const at = 6 + i * 16;
      const size = ico[at] || 256;
      const [bits, length, offset] = [ico.readUInt16LE(at + 6), ico.readUInt32LE(at + 8), ico.readUInt32LE(at + 12)];
      assert.equal(bits, 32, file + " " + size + " bit depth");
      assert.ok(offset + length <= ico.length, file + " " + size + " inside the file");
      const image = ico.subarray(offset, offset + length);
      if (size === 256) assert.ok(image.subarray(0, 8).equals(PNG_SIGNATURE), file + " 256 is PNG");
      else {
        assert.equal(image.readUInt32LE(0), 40, file + " BITMAPINFOHEADER");
        assert.equal(image.readInt32LE(8), size * 2, file + " double height");
      }
      sizes.push(size);
    }
    assert.deepEqual(sizes.sort((a, b) => a - b), [...find(file).sizes].sort((a, b) => a - b), file + " entries");
  }
  // macOS icns: one PNG per size under the seven types.
  const icns = read("apps/desktop/build/icon.icns");
  assert.equal(icns.toString("latin1", 0, 4), "icns");
  assert.equal(icns.readUInt32BE(4), icns.length, "icns length field");
  const types = [];
  for (let at = 8; at < icns.length; ) {
    const length = icns.readUInt32BE(at + 4);
    types.push(icns.toString("latin1", at, at + 4));
    assert.ok(icns.subarray(at + 8, at + 16).equals(PNG_SIGNATURE), types.at(-1) + " is PNG");
    at += length;
  }
  assert.deepEqual(types.sort(), ["ic07", "ic08", "ic09", "ic10", "icp4", "icp5", "icp6"].sort());
});

test("AC8: a logo edit without pnpm brand makes stale() name every outdated file; a missing file is named too", async () => {
  const root = await scratchRoot(true);
  try {
    assert.deepEqual(stale(root), [], "in sync copy");
    const logo = join(root, SOURCE);
    await writeFile(logo, svg().replace("translate(4,-4)", "translate(4,-8)"));
    assert.deepEqual(stale(root).sort(), OUTPUTS.map((output) => output.file).sort(), "every file depends on the B");
    await writeFile(logo, svg());
    await rm(join(root, "apps/desktop/static/icon.png"));
    assert.deepEqual(stale(root), ["apps/desktop/static/icon.png"], "missing file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("AC2: a short arc (large-arc 0, sweep 1) draws the 60-degree bulge, not the long way round", () => {
  // M40 50 a10 10 0 0 1 10 0: centre (45, 58.66), so the stroke's top is y 48.66; the long arc would reach y 31.34.
  const arc = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M40 50a10 10 0 0 1 10 0" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const rgba = render(arc, 100);
  const { top, bottom, left, right } = shapeBox(rgba, 100);
  assert.ok(top >= 47 && top <= 49, "topmost covered row " + top + ", expected about 48");
  assert.ok(bottom <= 51 && left >= 38 && right <= 51, "box " + [left, top, right, bottom]);
});

test("AC8: pnpm test runs scripts/*.test.mjs, so the sync test is part of pnpm check; pnpm brand exists", () => {
  const { scripts } = JSON.parse(read("package.json").toString("utf8"));
  assert.match(scripts.test, /node --test "scripts\/\*\.test\.mjs"/);
  assert.match(scripts.check, /\bpnpm test\b/);
  assert.equal(scripts.brand, "node scripts/brand.mjs");
});

test("AC9: electron-builder.yml points mac, win and linux at generated icons that exist", () => {
  const text = readFileSync(join(ROOT, "apps/desktop/electron-builder.yml"), "utf8");
  const section = (name) => {
    const body = text.split(/^(?=\S)/m).find((block) => block.startsWith(name + ":")) ?? "";
    return body.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  };
  const expected = { mac: ".icns", win: ".ico", linux: ".png" };
  const generated = OUTPUTS.map((output) => output.file);
  for (const [name, extension] of Object.entries(expected)) {
    const icon = section(name).match(/^ {2}icon:\s*(\S+)\s*$/m)?.[1];
    assert.ok(icon, name + " has an icon");
    assert.ok(icon.endsWith(extension), name + " icon " + icon + " is " + extension);
    const file = ["apps/desktop/" + icon, "apps/desktop/build/" + icon].find((candidate) => existsSync(join(ROOT, candidate)));
    assert.ok(file, name + " icon " + icon + " exists");
    assert.ok(generated.includes(file), name + " icon is one pnpm brand generates (" + file + ")");
  }
});

test("AC19: the macOS 1024 px image has an 80% shape with a transparent border; Windows and Linux files keep the 4% inset", () => {
  const mac = decode("icns", read("apps/desktop/build/icon.icns")).find((image) => image.size === 1024);
  assert.ok(mac, "icns holds 1024");
  const box = shapeBox(mac.rgba, 1024);
  assert.ok(box.width / 1024 >= 0.78 && box.width / 1024 <= 0.83, "shape width " + box.width + " of 1024 (about 80%)");
  assert.ok(box.height / 1024 >= 0.78 && box.height / 1024 <= 0.83, "shape height " + box.height + " of 1024 (about 80%)");
  assert.ok(Math.abs(box.left - (1024 - box.right - 1)) <= 1, "centred");
  assert.equal(px(mac.rgba, 1024, 0, 0)[3], 0, "corner transparent");
  assert.ok(px(mac.rgba, 1024, 50, 512)[3] === 0 && px(mac.rgba, 1024, 973, 512)[3] === 0, "border transparent");
  assert.ok(distance(px(mac.rgba, 1024, 110, 512), TEAL) <= 4, "teal begins inside the border");

  for (const file of ["apps/desktop/build/icon.ico", "apps/desktop/static/icon.png", "apps/web/public/favicon.ico"]) {
    const output = OUTPUTS.find((entry) => entry.file === file);
    for (const { size, rgba } of decode(output.kind, read(file))) {
      const { left, width } = shapeBox(rgba, size);
      assert.ok(Math.abs(left - size * 0.04) <= 1.5, file + " " + size + ": left edge " + left);
      assert.ok(Math.abs(width - size * 0.92) <= 2.5, file + " " + size + ": shape width " + width);
    }
  }
});

test("AC20: pnpm brand run twice changes no file, and the favicon comes from the logo", async () => {
  const root = await scratchRoot(false);
  try {
    const run = () => {
      const result = spawnSync(process.execPath, [join(root, "scripts", "brand.mjs")], { cwd: root, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    };
    const snapshot = () => OUTPUTS.map((output) => readFileSync(join(root, output.file)));
    run();
    const first = snapshot();
    run();
    const second = snapshot();
    OUTPUTS.forEach((output, i) => {
      assert.ok(first[i].equals(second[i]), output.file + " changed on the second run");
    });
    assert.ok(OUTPUTS.some((output) => output.file === "apps/web/public/favicon.ico"), "the favicon is an output of the same command");
    // The favicon follows the source: edit the logo, run again, the favicon changes.
    await writeFile(join(root, SOURCE), svg().replace("translate(4,-4)", "translate(4,-8)"));
    run();
    assert.ok(!(await readFile(join(root, "apps/web/public/favicon.ico"))).equals(read("apps/web/public/favicon.ico")), "favicon comes from logo.svg");
    // The exported main() agrees with the command.
    await writeFile(join(root, SOURCE), svg());
    main(root);
    assert.deepEqual(stale(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Names the denylist when there is one (private/denylist.txt locally, TEST_BENCH_DENYLIST in CI); without one only the generic patterns run.
const denylist = await loadDenylist(ROOT);
test("AC18: the source drawing, the script and the icon file names carry no denylisted or generic coupling name", async () => {
  const patterns = [...GENERIC_PATTERNS, ...denylist];
  const names = ["brand/logo.svg", "scripts/brand.mjs", "scripts/brand.test.mjs", ...OUTPUTS.map((output) => output.file)];
  for (const name of names) assert.ok(!patterns.some((pattern) => pattern.test(name)), "name: " + name);
  const hits = (await findCoupling(ROOT, patterns)).filter((hit) => /^(brand\/|scripts\/brand|apps\/desktop\/(e2e\/RELEASE|src\/window-icon))/.test(hit));
  assert.deepEqual(hits, []);
});

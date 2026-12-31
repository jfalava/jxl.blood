// Encodes generated images with the built module and decodes them with libjxl's `djxl`. jxl-oxide has
// to read them as well, because libjxl accepts some files that other decoders don't. The built
// command-line tool and the module have to decode them to the same pixels, and files of libjxl's
// `cjxl` as well.
// Usage: npm install --no-save jxl-oxide-wasm@0.12.6 && node wasm/check.mjs out/jxl.wasm out/bjxl
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { initSync, JxlImage } from "jxl-oxide-wasm";
import { convert, decode as decodeInWasm, decodeFrames, decodeJpeg, decodePart, decodeRows, encode, encodeFrames, encodeJpeg, encodeTile, encodeTiles, probe } from "./convert.mjs";

// Around the edges of a block (8), chroma tile (64), group (256) and DC group (2048). Lossless files
// have groups of 1024 and DC groups of 8192.
const SIZES = [[1, 1], [1, 9], [9, 1], [16, 16], [63, 65], [65, 63], [256, 256], [257, 255], [255, 257], [513, 300], [2048, 40], [2049, 40], [40, 2049], [1024, 9], [1025, 9], [9, 8193]];
// Each quality with the lowest PSNR to accept, about 1 dB under what libjxl-tiny's C++ encoder
// scores on the hardest of these pictures (16x16, mostly a hard blue edge). 100 is lossless.
const QUALITIES = [[100, Infinity], [95, 28], [90, 26], [50, 23], [0, 17]];
// Lowest PSNR to accept for any tile of the cut file. A one-pass file leaves some at 21.9 dB.
const PARTIAL_FLOOR = 25;

/**
 * Smooth color waves with a hard-edged disc. `texture` adds fine detail everywhere, and `clear`
 * makes the outside of the disc transparent and its rim soft.
 */
function picture(w, h, { texture = 0, clear = false } = {}) {
  const channels = clear ? 4 : 3;
  const pixels = Buffer.alloc(w * h * channels);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const rim = Math.min(w, h) / 3 - Math.hypot(x - w / 2, y - h / 2);
      const detail = texture * Math.sin(x * 1.1) * Math.sin(y * 0.9);
      const at = (y * w + x) * channels;
      const rgb = [128 + 90 * Math.sin(x / 23), 128 + 90 * Math.sin(y / 31), rim > 0 ? 200 : 90];
      for (let c = 0; c < 3; c++) pixels[at + c] = Math.max(0, Math.min(255, rgb[c] + detail));
      if (clear) pixels[at + 3] = Math.max(0, Math.min(255, rim * 40));
    }
  }
  return { w, h, channels, pixels, file: png(w, h, channels, pixels) };
}

/** A color that slowly changes from pixel to pixel. A strip of these keeps a drawing from being stored exactly. */
const wash = (x, y) => [x % 256, (y * 5) % 256, (x + y) % 256];

/** An ICC profile with Display P3's primaries and one curve for all channels. */
function profile(curve) {
  const fixed = (numbers) => {
    const out = Buffer.alloc(numbers.length * 4);
    numbers.forEach((n, i) => out.writeInt32BE(Math.round(n * 65536), i * 4));
    return out;
  };
  const xyz = (...numbers) => Buffer.concat([Buffer.from("XYZ \0\0\0\0"), fixed(numbers)]);
  const text = Buffer.from("mluc\0\0\0\0\0\0\0\x01\0\0\0\x0cenUS\0\0\0\x02\0\0\0\x1c\0P\0\0");
  const white = [0.9642, 1, 0.8249];
  const parametric = Buffer.concat([Buffer.from(`para\0\0\0\0\0${curve.length === 1 ? "\0" : "\x03"}\0\0`), fixed(curve)]);
  const tags = {
    desc: text, cprt: text, wtpt: xyz(...white),
    rXYZ: xyz(0.51512, 0.2412, -0.00105), gXYZ: xyz(0.29198, 0.69225, 0.04189), bXYZ: xyz(0.1571, 0.06657, 0.78407),
    rTRC: parametric, gTRC: parametric, bTRC: parametric,
  };
  const names = Object.keys(tags);
  const table = Buffer.alloc(4 + names.length * 12);
  table.writeUInt32BE(names.length);
  let end = 128 + table.length;
  names.forEach((name, i) => {
    table.write(name, 4 + i * 12);
    table.writeUInt32BE(end, 8 + i * 12);
    table.writeUInt32BE(tags[name].length, 12 + i * 12);
    end += tags[name].length;
  });
  const header = Buffer.alloc(128);
  header.writeUInt32BE(end);
  header.writeUInt32BE(0x04300000, 8);
  header.write("mntrRGB XYZ ", 12);
  header.write("acsp", 36);
  fixed(white).copy(header, 68);
  return Buffer.concat([header, table, ...Object.values(tags)]);
}

function chunk(name, data) {
  const body = Buffer.concat([Buffer.from(name), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function png(w, h, channels, pixels, icc) {
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, { 1: 0, 3: 2, 4: 6 }[channels], 0, 0, 0]);
  header.writeUInt32BE(w);
  header.writeUInt32BE(h, 4);
  const row = w * channels;
  const rows = Buffer.alloc((row + 1) * h);
  for (let y = 0; y < h; y++) pixels.copy(rows, y * (row + 1) + 1, y * row, (y + 1) * row);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), ...(icc ? [chunk("iCCP", Buffer.concat([Buffer.from("P\0\0"), deflateSync(icc)]))] : []), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const dir = mkdtempSync(join(tmpdir(), "jxl-"));
const module = new WebAssembly.Module(readFileSync(process.argv[2]));
initSync({ module: readFileSync(new URL("jxl_oxide_wasm_bg.wasm", import.meta.resolve("jxl-oxide-wasm"))) });

/** Why jxl-oxide can't decode a file, if so. */
function refusal(file) {
  const image = new JxlImage();
  try {
    image.feedBytes(file);
    image.tryInit();
    image.render().free();
  } catch (error) {
    return `jxl-oxide refused it: ${error}`;
  } finally {
    image.free();
  }
}

/** Pixels `djxl` decodes from a file for a picture, or why it or jxl-oxide can't. */
function decode(file, source, ...options) {
  const refused = !options.includes("--allow_partial_files") && refusal(file);
  return refused ? { problem: refused } : djxl(file, source, ...options);
}

function djxl(file, { w, h, channels }, ...options) {
  writeFileSync(join(dir, "a.jxl"), file);
  const run = spawnSync("djxl", [join(dir, "a.jxl"), join(dir, "a.pam"), ...options], { encoding: "utf8" });
  if (run.error) throw run.error;
  if (run.status !== 0) return { problem: `djxl refused it: ${run.stderr}` };
  const pam = readFileSync(join(dir, "a.pam"));
  const start = pam.indexOf("ENDHDR\n") + 7;
  const field = (name) => Number(pam.toString("latin1", 0, start).match(`${name} (\\d+)`)[1]);
  const found = [field("WIDTH"), field("HEIGHT"), field("DEPTH")];
  if (found.join() !== [w, h, channels].join()) return { problem: `decoded as ${found.join("x")}` };
  return { decoded: pam.subarray(start) };
}

/** Pixels of a PNG file with 8 bits per sample and no palette, as the command-line tool writes. */
function unpng(file) {
  const [w, h] = [file.readUInt32BE(16), file.readUInt32BE(20)];
  const channels = { 2: 3, 6: 4 }[file[25]];
  if (file[24] !== 8 || !channels) throw new Error("another kind of PNG file");
  const data = [];
  for (let at = 8; at < file.length; at += 12 + file.readUInt32BE(at)) {
    if (file.toString("latin1", at + 4, at + 8) === "IDAT") data.push(file.subarray(at + 8, at + 8 + file.readUInt32BE(at)));
  }
  const rows = inflateSync(Buffer.concat(data));
  const row = w * channels;
  const pixels = Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) {
    const filter = rows[y * (row + 1)];
    for (let i = 0; i < row; i++) {
      const at = y * row + i;
      const left = i < channels ? 0 : pixels[at - channels];
      const up = y === 0 ? 0 : pixels[at - row];
      const corner = i < channels || y === 0 ? 0 : pixels[at - row - channels];
      const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
      const guess = [0, left, up, (left + up) >> 1, a <= b && a <= c ? left : b <= c ? up : corner][filter];
      pixels[at] = rows[y * (row + 1) + 1 + i] + guess;
    }
  }
  return { w, h, channels, pixels };
}

/** Pixels this repository's decoder makes of a file for a picture, or why it can't, and its PNG file. */
function decodeOurselves(file, source) {
  writeFileSync(join(dir, "b.jxl"), file);
  const run = spawnSync(process.argv[3], [join(dir, "b.jxl"), join(dir, "b.png")], { encoding: "utf8" });
  if (run.error) throw run.error;
  if (run.status !== 0) return { problem: `refused: ${run.stderr || run.signal}` };
  const png = readFileSync(join(dir, "b.png"));
  const { w, h, channels, pixels } = unpng(png);
  if ([w, h, channels].join() !== [source.w, source.h, source.channels].join()) return { problem: `decoded as ${w}x${h}x${channels}` };
  return { decoded: pixels, png };
}

/** Pixels of a file with samples that are fractions, which `djxl` only writes as fractions. */
function djxlFractions(file, { w, h }) {
  writeFileSync(join(dir, "a.jxl"), file);
  const run = spawnSync("djxl", [join(dir, "a.jxl"), join(dir, "a.pfm")], { encoding: "utf8" });
  if (run.error) throw run.error;
  if (run.status !== 0) return { problem: `djxl refused it: ${run.stderr}` };
  const pfm = readFileSync(join(dir, "a.pfm"));
  const header = pfm.toString("latin1", 0, 64).match(/^PF\s(\d+) (\d+)\s(\S+)\n/);
  if (!header || Number(header[1]) !== w || Number(header[2]) !== h) return { problem: "djxl made another kind of picture" };
  const samples = new DataView(pfm.buffer, pfm.byteOffset + header[0].length);
  // Rows go up.
  const at = (i) => ((h - 1 - Math.floor(i / (w * 3))) * w * 3 + (i % (w * 3))) * 4;
  const fraction = (i) => samples.getFloat32(at(i), Number(header[3]) < 0);
  const fractions = Float32Array.from({ length: w * h * 3 }, (_, i) => Math.max(0, Math.min(1, fraction(i))));
  return { fractions, decoded: Uint8Array.from(fractions, (v) => Math.round(v * 255)) };
}

/**
 * Why the command-line tool's PNG file doesn't hold the 16-bit samples `rgba` of the module, if so. `cjxl`
 * reads the PNG file, because this repository's encoder only sees the upper 8 bits.
 */
function deepProblem(file, { w, h, channels }, rgba) {
  writeFileSync(join(dir, "b.jxl"), file);
  const run = spawnSync(process.argv[3], [join(dir, "b.jxl"), join(dir, "b.png")], { encoding: "utf8" });
  if (run.status !== 0) return `refused: ${run.stderr || run.signal}`;
  const { decoded, problem } = djxl(cjxl(readFileSync(join(dir, "b.png")), "-d", "0"), { w, h, channels }, "--bits_per_sample=16");
  const same = decoded && rgba.every((v, i) => v === (i % 4 < channels ? decoded.readUInt16BE((Math.floor(i / 4) * channels + (i % 4)) * 2) : 65535));
  return problem ?? (!same && "not what the module made");
}

/** What `decode` returns, from the rows of `decodeRows`. */
function joinRows(file, options) {
  const { rows, ...about } = decodeRows(module, file, options);
  const parts = Array.from(rows, (part) => {
    if (part.length === 0 || part.length % (about.width * 4) !== 0) throw new Error("not whole rows");
    return Buffer.from(part);
  });
  return { ...about, rgba: new Uint8ClampedArray(Buffer.concat(parts)) };
}

/** Checks this repository's decoder on a file. It may be 1 off, because `djxl` dithers lossy pixels. */
function checkDecoder(name, file, source, decoded, most = 1) {
  if (!decoded) return;
  // The module has to agree with the command-line tool, whose PNG files have 16 bits if the source had
  // more than 8.
  const shown = decodeInWasm(module, file);
  const { width, height, rgba, sourceBits } = shown;
  check(`${name}, decoded by rows`, !isDeepStrictEqual(joinRows(file), shown) && "not what decode returns");
  if (sourceBits > 8) {
    let most8 = 0;
    rgba.forEach((v, i) => {
      if (i % 4 < source.channels) most8 = Math.max(most8, Math.abs(v - decoded[Math.floor(i / 4) * source.channels + (i % 4)]));
    });
    check(`${name}, decoded in wasm`, most8 > most && `${most8} off djxl's pixels`);
    check(`${name}, decoded`, deepProblem(file, source, decodeInWasm(module, file, { bits: 16 }).rgba));
    return;
  }
  const { decoded: ours, problem } = decodeOurselves(file, source);
  let off = 0;
  for (let i = 0; ours && i < ours.length; i++) off = Math.max(off, Math.abs(ours[i] - decoded[i]));
  const same = ours && [width, height].join() === [source.w, source.h].join() && rgba.length === width * height * 4 &&
    rgba.every((v, i) => (i % 4 < source.channels ? ours[Math.floor(i / 4) * source.channels + (i % 4)] : 255) === v);
  check(`${name}, decoded in wasm`, !same && "not what the command-line tool made");
  check(`${name}, decoded`, problem ?? (off > most && `${off} off djxl's pixels`));
}

/** PSNR of channels `c0..c1` in the rectangle from `x0`, `y0` to `x1`, `y1`. Infinity when equal. */
function psnr({ w, h, channels, pixels }, decoded, { x0 = 0, y0 = 0, x1 = w, y1 = h, c0 = 0, c1 = 3 } = {}) {
  let error = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      for (let i = (y * w + x) * channels + c0; i < (y * w + x) * channels + c1; i++) error += (pixels[i] - decoded[i]) ** 2;
    }
  }
  return 10 * Math.log10(65025 / (error / ((x1 - x0) * (y1 - y0) * (c1 - c0))));
}

let checks = 0;
let failures = 0;
function check(name, problem) {
  checks++;
  if (!problem) return;
  failures++;
  console.error(`${name}: ${problem}`);
}

for (const [w, h] of SIZES) {
  for (const clear of [false, true]) {
    const source = picture(w, h, { clear });
    for (const [quality, floor] of QUALITIES) {
      const name = `${w}x${h}${clear ? " with alpha" : ""} quality ${quality}`;
      const file = convert(module, source.file, { quality });
      const { decoded, problem } = decode(file, source);
      const score = decoded ? psnr(source, decoded) : 0;
      const alphaKept = !clear || (decoded && psnr(source, decoded, { c0: 3, c1: 4 }) === Infinity);
      check(name, problem ?? (score < floor ? `${score.toFixed(1)} dB, expected ${floor}` : !alphaKept && "alpha changed"));
      checkDecoder(name, file, source, decoded, quality === 100 ? 0 : 1);
    }
  }
}

// Cut short, a file still shows every 256x256 tile with its detail, not only the first ones.
{
  const source = picture(1024, 768, { texture: 40 });
  const file = convert(module, source.file);
  const { decoded, problem } = decode(file.subarray(0, file.length * 0.7), source, "--allow_partial_files");
  let worst = Infinity;
  for (let y0 = 0; decoded && y0 < 768; y0 += 256) {
    for (let x0 = 0; x0 < 1024; x0 += 256) worst = Math.min(worst, psnr(source, decoded, { x0, y0, x1: x0 + 256, y1: y0 + 256 }));
  }
  check("70% of a file", problem ?? (worst < PARTIAL_FLOOR && `worst tile ${worst.toFixed(1)} dB, expected ${PARTIAL_FLOOR}`));
}

// What this repository's decoder shows of files that are still loading: the same as `djxl`, and in lossless files
// only the groups that are there. Nothing before the first of them.
{
  const source = picture(600, 520, { texture: 20 });
  const lossy = convert(module, source.file);
  const passes = cjxl(source.file, "-d", "1", "-p");
  for (const [name, file] of [["ours", lossy], ["cjxl -p", passes]]) {
    for (const share of [0.3, 0.6, 0.9, 1]) {
      const part = file.subarray(0, file.length * share);
      const { decoded, problem } = djxl(part, source, "--allow_partial_files");
      const shown = decodePart(module, part);
      let off = 0;
      for (let i = 0; decoded && shown && i < 600 * 520 * 3; i++) off = Math.max(off, Math.abs(decoded[i] - shown.rgba[Math.floor(i / 3) * 4 + (i % 3)]));
      check(`${share * 100}% of a file from ${name} in wasm`, problem ?? (shown ? off > 1 && `${off} off djxl's` : "nothing"));
    }
  }
  check("the first bytes of a file in wasm", decodePart(module, lossy.subarray(0, 40)) !== null && "something");
  check("no bytes of a file in wasm", decodePart(module, lossy.subarray(0, 0)) !== null && "something");

  const wide = picture(1500, 40, { texture: 20 });
  const exact = convert(module, wide.file, { quality: 100 });
  const shown = decodePart(module, exact.subarray(0, exact.length - 1));
  const right = shown?.rgba.every((v, i) => {
    const there = (i >> 2) % 1500 < 1024;
    return i % 4 === 3 ? v === (there ? 255 : 0) : !there || v === wide.pixels[(i >> 2) * 3 + (i % 4)];
  });
  check("a lossless file without its last byte in wasm", !right && "other pixels");
}

// Transparent pictures show whole while they load, too. Up to 2048 pixels on a side the coarse transparency comes
// before all groups, and above with the block means. Without halving it, djxl leaves everything clear at first.
for (const [w, h] of [[800, 600], [2100, 300]]) {
  const source = picture(w, h, { clear: true, texture: 40 });
  const name = `${w}x${h} with alpha`;
  const file = convert(module, source.file);
  const { decoded, problem } = decode(file, source);
  const kept = decoded && psnr(source, decoded, { c0: 3, c1: 4 }) === Infinity;
  check(name, problem ?? (!kept && "alpha changed"));
  checkDecoder(name, file, source, decoded);
  for (const share of [0.3, 0.6]) {
    const part = file.subarray(0, file.length * share);
    const { decoded, problem } = djxl(part, source, "--allow_partial_files");
    const score = decoded ? psnr(source, decoded, { c0: 3, c1: 4 }) : 0;
    const shown = decodePart(module, part);
    const off = decoded && shown ? shown.rgba.reduce((most, v, i) => Math.max(most, Math.abs(v - decoded[i])), 0) : 255;
    check(`${share * 100}% of ${name}`, problem ?? (score < 30 ? `alpha scores ${score.toFixed(1)} dB, expected 30` : off > 1 && `${off} off djxl's in wasm`));
  }

  const deep = new Uint16Array(w * h * 4);
  for (let i = 0; i < deep.length; i++) deep[i] = i % 4 === 3 ? Math.min(65535, source.pixels[i] * 256 + (i % 251)) : source.pixels[i] * 257;
  const back = decodeInWasm(module, encode(module, deep, w, h), { bits: 16 }).rgba;
  check(`${name} of 16 bits`, back.some((v, i) => i % 4 === 3 && v !== deep[i]) && "alpha changed");
}

// So does the first frame of a transparent animation. The second one is all of the picture, too.
{
  const [w, h] = [800, 600];
  const source = picture(w, h, { clear: true, texture: 40 });
  const later = picture(w, h, { clear: true, texture: 20 });
  const frames = [source, later].map(({ pixels }) => ({ rgba: pixels, milliseconds: 100 }));
  const file = encodeFrames(module, frames, w, h);
  const { decoded, problem } = djxl(file.subarray(0, file.length * 0.35), source, "--allow_partial_files");
  const score = decoded ? psnr(source, decoded, { c0: 3, c1: 4 }) : 0;
  check("35% of a transparent animation", problem ?? (score < 30 && `alpha scores ${score.toFixed(1)} dB, expected 30`));
}

// Rings of pure blue on black. They score 32.5 dB. With blue hardly predicted from the brightness they score
// 26.6 dB, and with their edges in transforms of several blocks 25.0.
{
  const [w, h] = [128, 176];
  const pixels = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const [x, y] = [i % w, Math.floor(i / w)];
    pixels.set(y < 128 ? [0, 0, Math.hypot(x - 64, y - 64) % 9 < 3 ? 255 : 0] : wash(x, y), i * 3);
  }
  const source = { w, h, channels: 3, pixels };
  const { decoded, problem } = decode(convert(module, png(w, h, 3, pixels)), source);
  const score = decoded ? psnr(source, decoded, { y1: 128, c0: 2 }) : 0;
  check("blue edges", problem ?? (score < 30 && `${score.toFixed(1)} dB, expected 30`));
}

// Hills under a sky, with grain, as in photos. They take 10.8 kB and score 41.0 dB. Without transforms of
// 32x32 pixels they take 11.7 kB. Without sharpening, or the blur it makes up for, they score 38.2 and 39.7 dB.
{
  const [w, h] = [400, 300];
  const pixels = Buffer.alloc(w * h * 3);
  let seed = 1;
  for (let i = 0; i < w * h; i++) {
    const [x, y] = [i % w, Math.floor(i / w)];
    const grain = ((seed = (seed * 48271) % 2147483647) % 9) - 4;
    const hill = 30 * Math.sin(x / 9 + y / 17) + grain;
    const rgb = y > 150 + 40 * Math.sin(x / 47) ? [70 + hill, 110 + hill, 50 + grain] : [120 + y / 3, 160 + y / 4, 230 - y / 9];
    for (let c = 0; c < 3; c++) pixels[i * 3 + c] = Math.max(0, Math.min(255, Math.round(rgb[c] + grain / 3)));
  }
  const source = { w, h, channels: 3, pixels };
  const file = convert(module, png(w, h, 3, pixels));
  const { decoded, problem } = decode(file, source);
  const score = decoded ? psnr(source, decoded) : 0;
  check("hills", problem ?? (score < 40.3 ? `${score.toFixed(1)} dB, expected 40.3` : file.length > 11_300 && `${file.length} bytes, expected 11300`));
  checkDecoder("hills", file, source, decoded);
}

// Thin lines and dots on flat color, as in text and drawings. With whole blocks alone these score
// 29.3 dB, and with transforms that split them 31.1.
{
  const [w, h] = [300, 240];
  const pixels = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const [x, y] = [i % w, Math.floor(i / w)];
    const ink = (x + 2 * y) % 37 < 2 || x % 29 === 0 || y % 31 === 7 || (x % 13 === 5 && y % 11 === 3);
    pixels.set(y >= 200 ? wash(x, y) : ink ? [30, 30, 30] : x < 150 ? [255, 255, 255] : [250, 210, 60], i * 3);
  }
  const source = { w, h, channels: 3, pixels };
  const file = convert(module, png(w, h, 3, pixels));
  const { decoded, problem } = decode(file, source);
  const score = decoded ? psnr(source, decoded, { y1: 200 }) : 0;
  check("thin lines", problem ?? (score < 30.2 && `${score.toFixed(1)} dB, expected 30.2`));
  checkDecoder("thin lines", file, source, decoded);
}

// A page of letters, the same few again and again, above a picture. The letters cross groups, and are
// stored apart from the blocks. Within blocks, they score 32.9 dB, and the files take 42 and 37 kB.
for (const clear of [false, true]) {
  const [w, h, channels] = [600, 300, clear ? 4 : 3];
  const pixels = Buffer.alloc(w * h * channels, 255);
  let seed = 1;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const letters = Array.from({ length: 30 }, () => Array.from({ length: 7 * 9 }, () => random(5)));
  for (let i = 0; i < w * h; i++) pixels.set(Math.floor(i / w) < 272 ? [250, 245, 235] : wash(i % w, Math.floor(i / w)), i * channels);
  for (let n = 0; n < 13 * 40; n++) {
    letters[random(30)].forEach((ink, i) => {
      const [x, y] = [(n % 40) * 14 + 14 + (i % 7), Math.floor(n / 40) * 20 + 10 + Math.floor(i / 7)];
      if (ink < 2) pixels.set(ink ? [20, 30, 160] : [120, 125, 190], (y * w + x) * channels);
    });
  }
  // Rounded corners.
  if (clear) for (const at of [0, w - 1, (h - 1) * w, h * w - 1]) pixels[at * channels + 3] = 60;
  const source = { w, h, channels, pixels };
  const file = convert(module, png(w, h, channels, pixels));
  const { decoded, problem } = decode(file, source);
  const score = decoded ? psnr(source, decoded, { y1: 272 }) : 0;
  const name = `letters${clear ? " with alpha" : ""}`;
  check(name, problem ?? (score < 45 ? `${score.toFixed(1)} dB, expected 45` : file.length > 12_000 && `${file.length} bytes, expected 12000`));
  checkDecoder(name, file, source, decoded);
}

// Drawings made of the same few shapes over and over, lossless. The color counts are described in
// different ways. With a palette and copies the files take 26, 68 and 76 kB, without either 599, 1178
// and 898. The last is large enough for the encoder to look at a part of it first.
for (const [colors, channels, h, limit] of [[2, 3, 300, 30_000], [300, 4, 300, 80_000], [4000, 3, 300, 90_000], [3, 3, 1100, 150_000]]) {
  const w = 1100;
  let seed = 1;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const palette = Array.from({ length: colors }, () => [random(256), random(256), random(256), random(256)]);
  const shapes = Array.from({ length: 40 }, () => Array.from({ length: 150 }, () => (random(3) ? 0 : random(colors))));
  const text = Array.from({ length: 110 * Math.ceil(h / 15) }, () => shapes[random(40)]);
  const pixels = Buffer.alloc(w * h * channels);
  for (let i = 0; i < w * h; i++) {
    const [x, y] = [i % w, Math.floor(i / w)];
    const color = palette[text[Math.floor(y / 15) * 110 + Math.floor(x / 10)][(y % 15) * 10 + (x % 10)]];
    pixels.set(color.slice(0, channels), i * channels);
  }
  const source = { w, h, channels, pixels };
  const file = convert(module, png(w, h, channels, pixels), { quality: 100 });
  const { decoded, problem } = decode(file, source);
  const exact = decoded && psnr(source, decoded, { c1: channels }) === Infinity;
  check(`${colors} colors`, problem ?? (!exact ? "pixels changed" : file.length > limit && `${file.length} bytes, expected ${limit}`));
  checkDecoder(`${colors} colors`, file, source, decoded, 0);
  // Asked for less, it still makes the exact file, because that is smaller.
  check(`${colors} colors at quality 80`, Buffer.compare(file, convert(module, png(w, h, channels, pixels), { quality: 80 })) && "a different file");
}

// Pixels, as a canvas has them, make the same file as a PNG of them. Sizes that don't fit fail.
// The last case crosses two band boundaries with just one row left to encode.
for (const [quality, w, h, texture] of [[100, 300, 170, 0], [80, 300, 170, 0], [99, 517, 513, 24]]) {
  const { pixels, file } = picture(w, h, { clear: true, texture });
  const rgba = new Uint8ClampedArray(pixels);
  const encoded = encode(module, rgba, w, h, { quality });
  check(`pixels at quality ${quality}`, Buffer.compare(encoded, convert(module, file, { quality })) && "a different file");
  // Odd height leaves an unpaired final row at both levels of progressive alpha.
  if (h % 2) {
    const back = decodeInWasm(module, encoded).rgba;
    check("alpha across odd canvas bands", rgba.some((v, i) => i % 4 === 3 && back[i] !== v) && "alpha changed");
  }
}
// Each step frees the rows of the one before, so that they never add up. Whoever wants to keep some can transfer them.
{
  const file = encode(module, new Uint8Array(picture(530, 1030, { texture: 24, clear: true }).pixels), 530, 1030);
  const left = [...decodeRows(module, file).rows].filter(({ length }) => length > 0).length;
  check("rows that were left", left > 0 && `${left} arrays still hold some`);
  const kept = Array.from(decodeRows(module, file).rows, (part) => Buffer.from(part.buffer.transfer()));
  check("rows that were transferred", !Buffer.concat(kept).equals(Buffer.from(decodeInWasm(module, file).rgba)) && "not what decode returns");
}
// A function that returns rows makes the same file as all pixels at once, and only pictures that need it are read as a
// whole: those with few colors, and pages that are mostly flat.
{
  const [w, h] = [530, 1030];
  const photo = picture(w, h, { texture: 24 }).pixels;
  const clear = picture(w, h, { texture: 24, clear: true }).pixels;
  const opaque = (color) => Uint8ClampedArray.from({ length: w * h * 4 }, (_, i) => (i % 4 === 3 ? 255 : color(i >> 2, i % 4)));
  for (const [name, passes, rgba] of [
    ["a photo", 2, opaque((i, c) => photo[i * 3 + c])],
    ["a photo with transparency", 3, new Uint8ClampedArray(clear)],
    ["a drawing", 2, opaque((i) => (i % 40 < 9 && (i / w) % 30 < 12 ? 0 : 255))],
    ["a photo on a page", 3, opaque((i, c) => (i < w * 500 ? photo[i * 3 + c] : 255))],
    ["a clear page with a photo", 4, new Uint8ClampedArray(clear).fill(0, w * 500 * 4)],
  ]) {
    let read = 0;
    let outside = false;
    const file = encode(module, (y, rows) => {
      read += rows;
      outside ||= !(y >= 0 && rows > 0 && y + rows <= h);
      return rgba.slice(y * w * 4, (y + rows) * w * 4);
    }, w, h);
    check(`rows of ${name}`, Buffer.compare(file, convert(module, png(w, h, 4, Buffer.from(rgba)))) && "a different file");
    check(`all rows of ${name}`, Buffer.compare(file, encode(module, rgba, w, h)) && "a different file");
    // Rows around the bands get read more often.
    const most = passes * (h + 8 * 5);
    check(`reads of ${name}`, outside ? "asked for rows outside" : read > most && `${read} rows, expected at most ${most}`);
  }
  for (const [name, extra] of [["too few rows", -1], ["too many rows", 1]]) {
    let message = "encoded";
    try {
      encode(module, (_, rows) => new Uint8Array((rows + extra) * w * 4), w, h);
    } catch (error) {
      message = error.message;
    }
    check(name, !/four bytes per pixel/.test(message) && message);
  }
}
// The output can be larger than the input. maxBytes is inclusive, even on that path.
{
  const { pixels, file } = picture(1, 1, { clear: true });
  for (const [name, run] of Object.entries({
    encode: (maxBytes) => encode(module, pixels, 1, 1, { maxBytes }),
    convert: (maxBytes) => convert(module, file, { maxBytes }),
  })) {
    const expected = run();
    check(`${name} at maxBytes`, Buffer.compare(expected, run(expected.length)) && "a different file");
    let message = "accepted";
    try {
      run(expected.length - 1);
    } catch (error) {
      message = error.message;
    }
    check(`${name} above maxBytes`, !/larger than maxBytes/.test(message) && message);
  }
}
for (const [name, message, rgba, ...rest] of [
  ["too few pixels", /four bytes per pixel/, new Uint8Array(400), 10, 11],
  ["no pixels", /four bytes per pixel/, new Uint8Array(400), 0, 10],
  ["a fractional width", /four bytes per pixel/, new Uint8Array(4), 1.9, 1],
  ["a fractional height", /four bytes per pixel/, new Uint8Array(4), 1, 1.9],
  ["a width past 32 bits", /four bytes per pixel/, new Uint8Array(4), 2 ** 32 + 1, 1],
  ["a height past 32 bits", /four bytes per pixel/, new Uint8Array(4), 1, 2 ** 32 + 1],
  ["a fractional width of 16 bits", /four bytes per pixel/, new Uint16Array(4), 1.9, 1],
  ["a width past 32 bits of 16 bits", /four bytes per pixel/, new Uint16Array(4), 2 ** 32 + 1, 1],
]) {
  let problem = "didn't fail";
  try {
    encode(module, rgba, ...rest);
  } catch (error) {
    problem = !message.test(error.message) && error.message;
  }
  check(name, problem);
}

// Large and blank but for a band of coarse grain, right where the encoder looks to tell whether an exact file
// could be smaller. It is, and it takes 17.9 kB. The lossy one takes 28.0 kB.
{
  const [w, h] = [1100, 1100];
  const pixels = Buffer.alloc(w * h * 3, 255);
  let seed = 1;
  for (let i = w * 256; i < w * 320; i++) pixels.fill(60 + 40 * ((seed = (seed * 48271) % 2147483647) % 4), i * 3, i * 3 + 3);
  const file = png(w, h, 3, pixels);
  check("one busy band", Buffer.compare(convert(module, file, { quality: 80 }), convert(module, file, { quality: 100 })) && "not the exact file");
}

// Grain in a tile that repeats every 200 rows. The encoder looks at 64 of every 512, which don't show that, so
// it has to compare all of them. The exact file takes 166 kB, and the lossy one 245 kB.
{
  const [w, h] = [1100, 1024];
  let seed = 1;
  const tile = Uint8Array.from({ length: w * 200 }, () => 7 * ((seed = (seed * 48271) % 2147483647) % 36));
  const pixels = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) pixels.fill(tile[i % tile.length], i * 3, i * 3 + 3);
  const file = png(w, h, 3, pixels);
  check("a tile", Buffer.compare(convert(module, file, { quality: 40 }), convert(module, file, { quality: 100 })) && "not the exact file");
}

// A drawing with soft edges on a transparent background, lossless. What the values around a pixel are says a
// lot about it, in one way inside of the shapes and in another at their edges. With contexts that only follow
// from the last errors, the file takes 52 kB. Now it takes 16 kB.
{
  const [w, h] = [600, 400];
  const pixels = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const [x, y] = [i % w, Math.floor(i / w)];
    const near = Math.min(...[0, 1, 2, 3, 4, 5].map((k) => Math.hypot(x - 60 - 95 * k, y - 200 - 90 * Math.sin(2 * k)) - 45 - 6 * k));
    const alpha = Math.max(0, Math.min(1, 0.5 - near / 3));
    const shade = 1 + 0.3 * Math.sin(x / 40) - y / 900;
    if (alpha > 0) pixels.set([200 * shade, 120 * shade + 30 * (near < -20), 90 * shade, 255 * alpha].map((v) => Math.min(255, Math.round(v))), i * 4);
  }
  const source = { w, h, channels: 4, pixels };
  const file = convert(module, png(w, h, 4, pixels), { quality: 100 });
  const { decoded, problem } = decode(file, source);
  const exact = decoded && psnr(source, decoded, { c1: 4 }) === Infinity;
  check("soft drawing", problem ?? (!exact ? "pixels changed" : file.length > 20_000 && `${file.length} bytes, expected 20000`));
  checkDecoder("soft drawing", file, source, decoded, 0);
}

// A gray photo on a white page, lossless. It has few colors, but a palette would hide how close they are.
{
  const [w, h] = [600, 400];
  const pixels = Buffer.alloc(w * h * 3, 255);
  let seed = 1;
  for (let i = 0; i < w * h; i++) {
    const [x, y] = [i % w, Math.floor(i / w)];
    const grain = (seed = (seed * 48271) % 2147483647) % 5;
    if (x >= 100 && x < 400 && y >= 80 && y < 300) pixels.fill(Math.round(120 + 60 * Math.sin(x / 31) + 40 * Math.cos(y / 23) + grain), i * 3, i * 3 + 3);
  }
  const source = { w, h, channels: 3, pixels };
  const file = convert(module, png(w, h, 3, pixels), { quality: 100 });
  const { decoded, problem } = decode(file, source);
  const exact = decoded && psnr(source, decoded) === Infinity;
  check("gray photo", problem ?? (!exact ? "pixels changed" : file.length > 28_000 && `${file.length} bytes, expected 28000`));
}

// Display P3, which has a name in the file, and its primaries with a curve that needs the profile
// stored. The sRGB values expected for the color 200, 100, 50 are Little CMS's; reading it as sRGB is 15 off.
for (const [name, curve, expected] of [
  ["Display P3", [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045], [215, 93, 31]],
  ["a stored profile", [1.8], [225, 113, 49]],
]) {
  const icc = profile(curve);
  const source = { w: 128, h: 80, channels: 3, pixels: Buffer.alloc(128 * 80 * 3, Buffer.from([200, 100, 50])) };
  for (let i = 128 * 16; i < 128 * 80; i++) source.pixels.set(wash(i % 128, Math.floor(i / 128)), i * 3);
  const file = png(128, 80, 3, source.pixels, icc);
  const lossy = convert(module, file);
  const { decoded, problem } = decode(lossy, source, "--color_space=RGB_D65_SRG_Rel_SRG");
  const seen = decoded && [...decoded.subarray(0, 3)];
  check(`colors in ${name}`, problem ?? (seen.some((v, c) => Math.abs(v - expected[c]) > 5) && `${seen}, expected ${expected}`));

  const back = join(dir, "back.icc");
  const lossless = convert(module, file, { quality: 100 });
  const exact = decode(lossless, source, `--icc_out=${back}`);
  const kept = name === "Display P3" || (exact.decoded && readFileSync(back).equals(icc));
  check(`lossless with ${name}`, exact.problem ?? (psnr(source, exact.decoded) < Infinity ? "pixels changed" : !kept && "profile changed"));

  // Our decoder leaves pixels in the profile's colors, and has to pass the profile on.
  for (const [kind, made] of [["lossy", lossy], ["lossless", lossless]]) {
    const ours = decodeOurselves(made, source);
    // As a lossy file, because older versions of djxl don't convert the colors of lossless ones.
    const shown = ours.problem ? ours : decode(convert(module, ours.png), source, "--color_space=RGB_D65_SRG_Rel_SRG");
    const seen = shown.decoded && [...shown.decoded.subarray(0, 3)];
    check(`${kind} with ${name}, decoded`, shown.problem ?? (seen.some((v, c) => Math.abs(v - expected[c]) > 5) && `${seen}, expected ${expected}`));
    const inWasm = decodeInWasm(module, made);
    const kept = made === lossy || name === "Display P3" ? inWasm.icc.length > 0 : icc.equals(inWasm.icc);
    check(`${kind} with ${name}, decoded in wasm`, !kept && "profile changed");
    // The same pixels and profile make the same file again.
    if (kind === "lossless") check(`${name} there and back`, ours.problem ?? (Buffer.compare(convert(module, ours.png, { quality: 100 }), lossless) && "a different file"));
  }
}

/** What libjxl's `cjxl` makes of a PNG, JPEG, PPM or PFM file. */
function cjxl(file, ...options) {
  const input = join(dir, { [0xff]: "p.jpg", [0x89]: "p.png" }[file[0]] ?? { 0x36: "p.ppm", 0x37: "p.pam" }[file[1]] ?? "p.pfm");
  writeFileSync(input, file);
  const run = spawnSync("cjxl", [input, join(dir, "c.jxl"), ...options], { encoding: "utf8" });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`cjxl ${options.join(" ")}: ${run.stderr}`);
  return readFileSync(join(dir, "c.jxl"));
}

// Files from `cjxl`, whose settings bring in most of what the format has for still pictures: a smooth
// one, the same with transparency, and letters, which `cjxl` stores once each. All take several groups, but without
// "-g" lossless ones this small only take one. Some letters lie across the join of the strips that lossy ones come in.
{
  const text = picture(300, 280);
  let seed = 1;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const letters = Array.from({ length: 12 }, () => Array.from({ length: 7 * 9 }, () => random(5) < 2));
  text.pixels.set(Buffer.alloc(300 * 280 * 3, Buffer.from([250, 235, 215])));
  for (let n = 0; n < 14 * 20; n++) {
    letters[random(12)].forEach((ink, i) => {
      const [x, y] = [(n % 20) * 14 + 8 + (i % 7), Math.floor(n / 20) * 20 + 4 + Math.floor(i / 7)];
      if (ink) text.pixels.set([20, 30, 160], (y * 300 + x) * 3);
    });
  }
  text.file = png(300, 280, 3, text.pixels);
  const sources = { smooth: picture(300, 280, { texture: 9 }), clear: picture(300, 280, { texture: 9, clear: true }), text };
  const lossless = [
    ["-e", "1"], ["-e", "2"], ["-e", "3"], ["-e", "4"], ["-e", "7"], ["-e", "9"], ["-e", "3", "-p", "-g", "0"], ["-e", "7", "-p"],
    ["-e", "7", "--container=1"], ["-e", "7", "-m", "1", "-g", "0"], ["-e", "7", "-m", "1", "-C", "17"], ["-e", "7", "-m", "1", "-E", "2"],
    ["-e", "5", "-m", "1", "-P", "13"], ["-e", "4", "-m", "1", "-g", "0", "--modular_lossy_palette", "--modular_palette_colors=0"],
  ];
  // Low distances bring in small transforms, and high ones large ones.
  const lossy = [
    ["-d", "1", "-e", "1"], ["-d", "1", "-e", "5"], ["-d", "4", "-e", "5"], ["-d", "0.3", "-e", "7"], ["-d", "2", "-e", "7"],
    ["-d", "8", "-e", "7"], ["-d", "3", "-e", "9"], ["-d", "1", "-p"], ["-d", "2", "--resampling=2"], ["-d", "1", "--epf=3"], ["-d", "1", "--gaborish=0"],
    ["-d", "3", "-m", "1", "--epf=2"], ["-d", "2", "--progressive_dc=1"], ["-d", "2", "--progressive_dc=2"],
    ["-d", "2", "--resampling=4"], ["-d", "2", "--resampling=8"], ["-d", "1", "--photon_noise_iso=3200"], ["-d", "1", "--intensity_target=1000"],
  ];
  for (const [kind, source] of Object.entries(sources)) {
    for (const options of lossless) {
      const name = `cjxl ${options.join(" ")}, ${kind}`;
      const file = cjxl(source.file, "-d", "0", ...options);
      // jxl-oxide can't read all of these.
      const { decoded, problem } = djxl(file, source);
      const exact = !options.includes("--modular_lossy_palette");
      check(name, problem ?? (exact && !decoded.equals(source.pixels) && "djxl changed pixels"));
      checkDecoder(name, file, source, decoded, 0);
    }
    for (const options of lossy) {
      const name = `cjxl ${options.join(" ")}, ${kind}`;
      const file = cjxl(source.file, ...options);
      const { decoded, problem } = djxl(file, source);
      check(name, problem);
      checkDecoder(name, file, source, decoded);
    }
  }

  // Transparency in other ways: a mask, whose two values `cjxl` puts in a palette, and a strip that it halves in height so
  // often that rows depend on groups far below.
  const shapes = [["a mask", 600, 560, (x, y) => (Math.hypot(x - 300, y - 280) < 200 ? 255 : 0)], ["a strip", 24, 9000, (x, y) => (x + 3 * y) % 256]];
  for (const [kind, w, h, alpha] of shapes) {
    const source = picture(w, h, { texture: 9, clear: true });
    for (let i = 0; i < w * h; i++) source.pixels[i * 4 + 3] = alpha(i % w, Math.floor(i / w));
    source.file = png(w, h, 4, source.pixels);
    for (const options of [["-d", "1"], ["-d", "1", "-p"]]) {
      const name = `cjxl ${options.join(" ")}, ${kind}`;
      const file = cjxl(source.file, ...options);
      const { decoded, problem } = djxl(file, source);
      check(name, problem);
      checkDecoder(name, file, source, decoded);
    }
  }

  // Lossy gray, which our decoder returns as three equal channels.
  const [w, h] = [300, 280];
  const gray = { w, h, channels: 1, pixels: Buffer.from(sources.smooth.pixels.filter((_, i) => i % 3 === 0)) };
  const file = cjxl(png(w, h, 1, gray.pixels), "-d", "4");
  const { decoded, problem } = djxl(file, gray);
  check("cjxl, gray", problem);
  checkDecoder("cjxl, gray", file, { w, h, channels: 3 }, decoded && Uint8Array.from({ length: w * h * 3 }, (_, i) => decoded[Math.floor(i / 3)]));
}

// Colors that usual screens can't show, and samples that are fractions.
{
  const source = picture(300, 280, { texture: 9 });
  const ppm = Buffer.concat([Buffer.from("P6\n300 280\n255\n"), source.pixels]);
  for (const space of ["RGB_D65_202_Rel_PeQ", "RGB_D65_202_Rel_HLG", "RGB_D65_DCI_Rel_SRG", "RGB_D65_202_Rel_709"]) {
    for (const distance of ["0", "0.5"]) {
      const name = `cjxl -d ${distance}, ${space}`;
      const file = cjxl(ppm, "-d", distance, "-x", `color_space=${space}`);
      const { decoded, problem } = djxl(file, source);
      check(name, problem);
      // Lossy PQ files are compared by their light, below.
      checkDecoder(name, file, source, decoded, distance === "0" ? 0 : space.endsWith("PeQ") ? Infinity : 1);
      const code = Buffer.from(decodeInWasm(module, file).icc).indexOf("cicp\0\0\0\0");
      check(`${name}, profile`, code < 0 !== !/PeQ|HLG/.test(space) && "names the wrong kind of colors");
    }
  }

  // PQ has many numbers for light that is close to none, so a dark channel next to a bright one can be several of 255
  // off while its light hardly differs. libjxl isn't exact there: it restores coefficients with the processor's rough
  // reciprocal (AdjustQuantBias), and rounds its color matrices to 32 bits. So few samples may be more than 1 off, and
  // those only by little of the light that the pixel's brightest channel has. On ARM, where libjxl is the least exact,
  // that was 1 in 80,000 samples and 0.005%. A color matrix with one number 0.001% off fails the first limit.
  {
    const light = (v) => {
      const p = v ** (1 / 78.84375);
      return (Math.max(p - 0.8359375, 0) / (18.8515625 - 18.6875 * p)) ** (1 / 0.1593017578125);
    };
    let [samples, off, most] = [0, 0, 0];
    for (let texture = 1; texture <= 20; texture++) {
      const waves = picture(300, 280, { texture });
      const ppm = Buffer.concat([Buffer.from("P6\n300 280\n255\n"), waves.pixels]);
      for (const distance of ["0.5", "1", "2"]) {
        const file = cjxl(ppm, "-d", distance, "-x", "color_space=RGB_D65_202_Rel_PeQ");
        const { fractions, problem } = djxlFractions(file, waves);
        if (problem) throw new Error(problem);
        const { rgba } = decodeInWasm(module, file, { bits: 16 });
        samples += fractions.length;
        for (let i = 0; i < fractions.length; i++) {
          const [pixel, c] = [Math.floor(i / 3), i % 3];
          const ours = rgba[pixel * 4 + c] / 65535;
          if (Math.abs(ours - fractions[i]) * 255 <= 1) continue;
          off++;
          const brightest = Math.max(...fractions.subarray(pixel * 3, pixel * 3 + 3));
          most = Math.max(most, Math.abs(light(ours) - light(fractions[i])) / light(brightest));
        }
      }
    }
    check("60 lossy PQ pictures, samples more than 1 off", off > samples / 10_000 && `${off} of ${samples}`);
    check("60 lossy PQ pictures, light", !(most <= 1e-4) && `${(most * 100).toPrecision(2)}% of the brightest channel's off`);
  }

  // The same colors from chunks of a PNG file. The first chunk that says anything counts, whatever their order.
  const numbers = (...values) => Buffer.concat(values.map((v) => Buffer.from([v >>> 24, v >>> 16, v >>> 8, v])));
  const [gamma, code] = [["gAMA", numbers(55556)], (...values) => ["cICP", Buffer.from(values)]];
  const p3 = ["cHRM", numbers(31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000)];
  const profileOf = (file) => {
    writeFileSync(join(dir, "i.jxl"), file);
    const run = spawnSync("djxl", [join(dir, "i.jxl"), join(dir, "i.ppm"), `--icc_out=${join(dir, "i.icc")}`], { encoding: "utf8" });
    if (run.status !== 0) throw new Error(`djxl --icc_out: ${run.stderr}`);
    return readFileSync(join(dir, "i.icc"));
  };
  for (const [space, ...chunks] of [
    ["RGB_D65_202_Rel_PeQ", code(9, 16, 0, 1)],
    ["RGB_D65_202_Rel_HLG", gamma, code(9, 18, 0, 1)],
    ["RGB_D65_DCI_Rel_SRG", p3],
    ["RGB_D65_DCI_Rel_g0.55556", gamma, p3],
    ["RGB_D65_202_Rel_709", code(9, 1, 0, 1), gamma, p3],
    ["RGB_D65_SRG_Rel_g0.55556", code(9, 16, 1, 1), gamma],
    ["RGB_D65_SRG_Rel_SRG", gamma, p3, ["sRGB", Buffer.from([1])]],
  ]) {
    const file = Buffer.concat([source.file.subarray(0, 33), ...chunks.map(([name, data]) => chunk(name, data)), source.file.subarray(33)]);
    const name = `PNG file with ${chunks.map(([name]) => name).join(", ")} for ${space}`;
    for (const quality of [100, 90]) {
      const ours = convert(module, file, { quality });
      const theirs = cjxl(ppm, "-d", quality === 100 ? "0" : "1", "-x", `color_space=${space}`);
      const [{ decoded, problem }, usual] = [decode(ours, source), djxl(theirs, source).decoded];
      // Colors that the encoder takes for others come out darker or brighter on the whole.
      const shift = (pixels, c) => pixels.reduce((sum, v, i) => (i % 3 === c ? sum + v - source.pixels[i] : sum), 0) / (300 * 280);
      const off = problem ? 0 : Math.max(...[0, 1, 2].map((c) => Math.abs(shift(decoded, c)) - Math.abs(shift(usual, c))));
      check(`${name}, quality ${quality}`, problem ?? (quality === 100 ? !decoded.equals(source.pixels) && "changed pixels" : off > 1 && `colors ${off.toFixed(1)} further off than cjxl's`));
      check(`${name}, quality ${quality}, profile`, !profileOf(ours).equals(profileOf(theirs)) && "means other colors");
    }
  }

  // Numbers that stand for X, Y and B themselves, without loss.
  const linear = Float64Array.from({ length: 256 }, (_, i) => (i <= 10 ? i / 255 / 12.92 : ((i / 255 + 0.055) / 1.055) ** 2.4));
  const bias = 0.0037930732552754493;
  const cones = [[0.3, 0.622, 0.078], [0.23, 0.692, 0.078], [0.2434226892, 0.2047674442, 0.5518098666]];
  const steps = Buffer.alloc(300 * 280 * 6);
  for (let i = 0; i < 300 * 280; i++) {
    const [l, m, s] = cones.map((mix) => Math.cbrt(mix.reduce((sum, v, c) => sum + v * linear[source.pixels[i * 3 + c]], bias)) - Math.cbrt(bias));
    const [x, y] = [(l - m) / 2, (l + m) / 2];
    [(x + 0.015386134) * 22.995788804, y * 1.183000077, (s - y + 0.27770459) * 1.502141333].forEach((v, c) => {
      steps.writeUInt16BE(Math.min(65535, Math.max(0, Math.round(v * 65535))), (i * 3 + c) * 2);
    });
  }
  const xyb = cjxl(Buffer.concat([Buffer.from("P6\n300 280\n65535\n"), steps]), "-d", "0", "-x", "color_space=XYB_Per");
  checkDecoder("lossless XYB", xyb, source, source.pixels, 0);

  // Smooth colors go up in steps of one, which aren't edges. If the encoder takes them for some, blocks show.
  const slope = Buffer.from(Uint8Array.from({ length: 300 * 280 * 3 }, (_, i) => {
    const [x, y, c] = [Math.floor(i / 3) % 300, Math.floor(i / 900), i % 3];
    return Math.round(128 + 50 * Math.sin(x / 140 + c) * Math.cos(y / 170 - c));
  }));
  const soft = { w: 300, h: 280, channels: 3, pixels: slope };
  // They need finer means and little else.
  const slopeFile = convert(module, png(300, 280, 3, slope), { quality: 95 });
  const { decoded: shown, problem: refused } = decode(slopeFile, soft);
  const close = refused ? 0 : psnr(soft, shown);
  check("smooth colors", refused ?? ((close < 53 || slopeFile.length > 1400) && `${close.toFixed(1)} dB in ${slopeFile.length} bytes`));

  // A gray profile that doesn't say what the numbers mean.
  const vague = Buffer.from(profile([2.2]));
  vague.write("GRAY", 16);
  const level = { w: 300, h: 280, channels: 1, pixels: Buffer.from(source.pixels.filter((_, i) => i % 3 === 0)) };
  const levels = Buffer.from(source.pixels.map((_, i) => level.pixels[Math.floor(i / 3)]));
  checkDecoder("gray profile without a curve", cjxl(png(300, 280, 1, level.pixels, vague), "-d", "0"), source, levels, 0);

  const fractions = Buffer.alloc(300 * 280 * 12);
  for (let y = 0; y < 280; y++) {
    // Rows go up. Some values are below black or past white, which has to stay between them.
    for (let i = 0; i < 900; i++) fractions.writeFloatLE((source.pixels[(279 - y) * 900 + i] - 20) / 210, (y * 900 + i) * 4);
  }
  const pfm = Buffer.concat([Buffer.from("PF\n300 280\n-1.0\n"), fractions]);
  for (const options of [["-d", "0"], ["-d", "0", "-e", "9"], ["-d", "0", "-p"], ["-d", "1"]]) {
    const name = `cjxl ${options.join(" ")}, fractions`;
    const file = cjxl(pfm, ...options);
    const { decoded, problem } = djxlFractions(file, source);
    check(name, problem);
    checkDecoder(name, file, source, decoded);
  }
}

// Samples of 16 bits, from the module and in the PNG files of the command-line tool.
{
  const [w, h] = [301, 203];
  for (const channels of [3, 4]) {
    const pixels = Buffer.alloc(w * h * channels * 2);
    for (let i = 0; i < w * h; i++) {
      const [x, y] = [i % w, Math.floor(i / w)];
      const color = [x * 217 + y, 32768 + 32000 * Math.sin(x / 17 + y / 29), y * 322 + x, Math.min(65535, x * 400 + 7)];
      for (let c = 0; c < channels; c++) pixels.writeUInt16BE(Math.round(color[c]), (i * channels + c) * 2);
    }
    const kind = channels === 4 ? "RGB_ALPHA" : "RGB";
    const pam = Buffer.concat([Buffer.from(`P7\nWIDTH ${w}\nHEIGHT ${h}\nDEPTH ${channels}\nMAXVAL 65535\nTUPLTYPE ${kind}\nENDHDR\n`), pixels]);
    for (const distance of ["0", "0.5"]) {
      const name = `cjxl -d ${distance}, ${channels} channels of 16 bits`;
      const file = cjxl(pam, "-d", distance);
      const { decoded, problem } = djxl(file, { w, h, channels }, "--bits_per_sample=16");
      check(name, problem ?? (distance === "0" && !decoded.equals(pixels) && "djxl changed pixels"));
      if (!decoded) continue;
      const { rgba, sourceBits } = decodeInWasm(module, file, { bits: 16 });
      let off = 0;
      rgba.forEach((v, i) => {
        const there = i % 4 < channels ? decoded.readUInt16BE((Math.floor(i / 4) * channels + (i % 4)) * 2) : 65535;
        off = Math.max(off, Math.abs(v - there));
      });
      check(`${name}, decoded in wasm`, sourceBits !== 16 ? `${sourceBits} bits` : off > (distance === "0" ? 0 : 16) && `${off} off djxl's`);
      check(`${name}, as PNG`, deepProblem(file, { w, h, channels }, rgba));
    }
  }
}

// The same for this repository's encoder. Neighbors as far apart as they can be bring in the largest values
// that a file can hold.
{
  const [w, h] = [301, 203];
  const kinds = {
    waves: (x, y, c) => Math.round(32768 + 32000 * Math.sin((x * (c + 1) + y) / 60)),
    extremes: (x, y, c) => ((x * 7919 + y * 104729 + c * 31) % 11 < 5 ? 1 : 65534),
    colors: (x, y, c) => [3, 1000, 40001, 65534][((x >> 3) + (y >> 3) * c) % 4],
  };
  for (const [kind, sample] of Object.entries(kinds)) {
    for (const channels of [3, 4]) {
      const rgba = Uint16Array.from({ length: w * h * 4 }, (_, i) => {
        const [x, y, c] = [(i >> 2) % w, Math.floor((i >> 2) / w), i % 4];
        return c < channels ? sample(x, y, c) : 65535;
      });
      for (const quality of [100, 90]) {
        const name = `${kind}, ${channels} channels of 16 bits, quality ${quality}`;
        const file = encode(module, rgba, w, h, { quality });
        const { decoded, problem } = decode(file, { w, h, channels }, "--bits_per_sample=16");
        const place = (i) => Math.floor(i / 4) * channels + (i % 4);
        const wrong = decoded ? rgba.map((v, i) => (i % 4 < channels ? Math.abs(decoded.readUInt16BE(place(i) * 2) - v) : 0)) : [];
        const off = wrong.reduce((most, d, i) => (quality === 100 || i % 4 === 3 ? Math.max(most, d) : most), 0);
        check(name, problem ?? (off && `${off} off`));
        if (quality === 90 && kind === "waves" && decoded) {
          // More bits can't make colors worse than those of the same picture with 8.
          const plain = decode(encode(module, Uint8Array.from(rgba, (v) => Math.round(v / 257)), w, h, { quality }), { w, h, channels });
          const squares = (sum, d, i) => (i % 4 === 3 ? sum : sum + d * d);
          const few = plain.decoded ? rgba.map((v, i) => (i % 4 < channels ? Math.abs(plain.decoded[place(i)] * 257 - v) : 0)) : [];
          const [error, usual] = [wrong.reduce(squares, 0), few.reduce(squares, 0)];
          check(`${name}, against 8 bits`, plain.problem ?? (error > usual * 1.02 && `${(error / usual).toFixed(2)} times the error`));
        }
        if (quality === 100) check(`${name}, decoded in wasm`, !Buffer.from(decodeInWasm(module, file, { bits: 16 }).rgba.buffer).equals(Buffer.from(rgba.buffer)) && "changed pixels");
      }
    }
  }
}

// A colorful JPEG file with a quarter of the color samples, which `cjxl` repacks instead of storing its pixels.
{
  const jpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/" +
    "2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAlAC0DASIAAhEBAxEB/8QA" +
    "GQABAAMBAQAAAAAAAAAAAAAABQADBAEC/8QAIBAAAQQDAQEAAwAAAAAAAAAAAAECAwQREjEhBRRBUf/EABgBAQEBAQEAAAAAAAAAAAAAAAUEAQMG/8QAIREA" +
    "AgICAgEFAAAAAAAAAAAAAQMAAgQREiExBRQVIjL/2gAMAwEAAhEDEQA/AHoajUbwqs1m4Xw0fkIxvTFYuN/pNj+oBp1eZlNspehDZqSOdw9V/m+8NMczXuE6" +
    "uip+it6KMr9YPiljGbMyR0tG8K5I8OFpHNRoXPIm4P7bIWd1jeRkldAJhtXMIvoPPdVXdOWZ1XJgwr3Ho/iFkcqTM3VrcYnWtrnoxBf1b0ArwONL9mNDGpam" +
    "3USwcOlacjFp/qedDZPobO6E2ZnoqmRJXKI42TUDVxDM5QvfQiczcuPdaFqr6QhzxHM4+ZNYkt7jFeuzU5ZgbqpCF368xw2IV1BrNdquUqZVZghCHKqB4gQv" +
    "YsOzP//Z",
    "base64",
  );
  const source = { w: 45, h: 37, channels: 3 };
  const file = cjxl(jpeg);
  const { decoded, problem } = djxl(file, source);
  check("a repacked JPEG", problem);
  checkDecoder("a repacked JPEG", file, source, decoded);
}

// Pictures with layers, which `cjxl` can't make. The first two have seven. They use every way to blend
// colors and transparency, crops past three edges, all stored places that libjxl's encoder offers, and
// names. The second is lossy, with one layer at half its size. The third has a layer that is out of view.
for (const [name, w, h, base64] of [
  [
    "lossless layers",
    44,
    36,
      "/woYAVaAlQgAIBVcGFyZHAD8AUsoMd2MvekeVoWH4fJyo6CgoDCegoKCEllCJAKOLmJjsBDOyIzBYuPHNRYiQAIEQQAIuM4lkQEOZ+2xDQB8xvP/QXIkPiAA" +
      "AgAAgA/EBcHkNAPU+BtqCQiZlo9WA1+jNDW5trPwSYjX/kFd00grbElgPUqkEpbox96Ef2XTHwEIgCRwgAcUIiIAAOQBSygx3Yy96R5WBQUFEyhAcyFEx2AO" +
      "o4YyxvjzvxABCiAIAkAAkRAAoLNMSkj7fw3VzwESm1CMauJbHLiRvdhE7KSsobu8zHu0zzM5XYxKzZd7Lttjk0GCg8f3OoswluclGnbgvG0zjQtta58SdQGl" +
      "dkGs7WsatYmAAQiAoEBBBigpFAAABAZLKKO6xXfgs9mMd+vReBTGHyqMR0FBYSwFBQUFBQVHFI1EDUAkohCJUMJuZGuUmJiTI9EZYxhDxjVKCmMYoyo5Arkx" +
      "MjY2Oio2BjVKirGIEs42QtgqYyRjJOoY5IiICwggMGFTHzArimfImN5c+c5q87cqvVUr6AyChWYt5NXxNm39c59c/Q3WtQcpPK1jKukAAYgAQPiC1GqdaxLw" +
      "/Cr4jCd76pEzgxl23QMlMEf2AMklXj6o7C2FBXozdueL+9fSWQL5+bizJZM60z9Bk8+dxL6cA4ZmerQt2zvuBKECtW/GFgqg2ZENUz1XYFX8y5aBMoJfNkro" +
      "AfQCGRSm6u/x+vLsPb1uupHHaxPUm2vflGwKrs2EbjPZwozoepUc1qUSJFH9wYrwbL6tEh5g38ofYIBbWyhQJxkIgSkkLuyFUJaY8lUYHAdyYNXXDqawr5EU" +
      "EohJGVvzIfJ7kTat7aQR5s9W7YxGCNrFmRSycNxqF3q85gYW7xkkbBYAWmZF8YEACIAAAAELDLcbT2AOLYysjAUkDIQtLK9MDuQujQ4NJAzELaytDOTNDKTt" +
      "Ta4MhA4tzA3E7E2OLq+lLO0MjQ5ELI+ubA4A8AFLKCI339CgkDD4Xp0ECRKUDCIAAUR7QA1ejB/j50IEGIAgCAABpPgI5ENSswDuBQVBd5oQBP8DzB+Of39/" +
      "f3x/x37H74fvuO93f/ygDrIP5/+EFroFvW+x4FaunBVMcIUSE89aG/maJc1yaE+xuItSB8ZkltSGdxmANYICCIAIUQAEEEOHAQBoAUsoMd08q8XDQUJBQUlQ" +
      "AEiNMYyBGExotIEKZIwZZyMAEEAIIIAoCACo3wIA+v9Yyy8rJuz5hHPV/gMABDCH5VU0dWAEnTIlF4AnCycwVUTzXSc58OUVQ6BMAAiADKAAAx4QAACoAUso" +
      "JdbhVlAwAaBG9XHi/1stBIABCIIAECiq74LKoOPCZRxgRxMAjHoThJCGGITw25b+LCWQGe80s/Uu7tul/WdbXu6a1mZ1+ac3LHk1myX2p1HdpBYUY6smP4MX" +
      "oTAVxFvIIXq2Mh1ISxoIgJDAggIJAQEAgAJLKDQm/py+VThXQUFBQckFI0QwB6UQIlQr3MIwQoiKkZHaAfsvIEiA20gqAxJESYIwzwFAQbK3AL0IIVl5JEKI" +
      "LiwysosYKAgrUMAhImJqEQAibPFhwuLZ59cPMtAFPKF3zLIDnqVWElXZ4yXI0aVYSX2e4YwBOE7Ai1VAoTksrYfRWhUdFNw8BCLlX9IvBjOXoUuSx45Jjip3" +
      "Dfd7HAwJ",
  ],
  [
    "lossy layers",
    44,
    36,
      "/woYAVaAnQBMAKngwuDK5AJ4AtNP8hIKbBvtx4nXDBI/Cs8pKCg4oo0ARCLQKmxsGGPjAIdh6BhjZANHkDFYTnEBEAACTgQABG5kicjZkPhz3+ZGvy6v2ltR" +
      "LzS3KCGJLqXpKFsA8HfntDe+zP62MeS+Zff3f1zYT5vIdicx/AvsgjwBfFUsw/YoFgcAawqAZw0AYGWQwSZhmauk7JfgurOwrg0AWdetJDEkOTNvmqYBAEwk" +
      "gQM8oBARCcQB00/yEgpsG+3HidcMEgoKRgBQhw7YtiSUKGPQXQAEAAIC0gDZRrQMzZuFQEv3iL5wv0Q9FfhxxFJh4qB2QZw34NeaSfrKBmBNmDGKPXy/n1BE" +
      "rPsyFLyCAPSGyAACKUwUgKPsgKoMWNFKEoVGxMFpNABATQQFCjJASaEImAHTT/ISCmwb7ceJ1wwSCgqmgAgl0NPFSBxtxLaNbYyxFwAB4INAQYMpEMykctZE" +
      "gpdrmWrzMZmzeIuScQX5o+IyIZEjg49tFC4NYoEoTETDIR6KQAJQZAhEiQIQIFYAkVaVJIYkmwwATAQACFhguN14AnNoYWRlLCBhIGxheWVyIHdpdGggYSBu" +
      "YW1lIG9mIG1vcmUgdGhhbiBmb3J0eS1laWdodCBieXRlcwHsAdNP8hLGZnsuFAwSZoiAI9oYLM/TBUAAADg4KJDHoud7mjjaoNDYB/14pv3HsqWr+rZu9y+f" +
      "bT6onwb9NwDAV5r092zJ90xPyP4OP5W/rYQcAxHpHIRHSGA8EwkQs3ZZANDJ+LZ2Xn8YRCPIShIJEHf7CxCaRwFsYnoACwBMRIgCIIAYOgwEKAHTT/ISxmZ7" +
      "LhQMEmYAKNHGIHq5AAgAFwRqC5inOI0lMuv2brQhWTTYDYBFY+vnGAG9jcb8RzahNEFgeKtP4B5Ap9qVJAoNjacDBABMZAAFGPCAAAFoAdNP8hLGZnsuFAwS" +
      "ZoiAEm0MOk8XAAHggYDOhXWhRaQ9eF9HlCB0eWiSwWr7wAWbb5z+MAFoXbzy3rAbvLnAtHNxKJpyILsQQDCrNcY1FfUCuEaQrSRRSIjXEABMhAQWFEgISAAM" +
      "AdNP8hLGZnsuFAwSAqBELTlKFwABgHVSBOCByAf4azbBqv8caIXmgwgMAFn5//8B38ED/EAwAcgFAR+APFBJ4ihBNAc=",
  ],
  [
    "a layer left of the picture",
    30,
    20,
      "/wqYQLASCAAgAABkAksosG28bc49BQWFbT3TqqCgoKDkuRgZwXi5lfaxkzF4QAzeEYO3AjVicPxjpWJQGIPJYQxWDqcDZACAmHpjKfF6QyfuNA7FnbgLk1Pi" +
      "uJJO3MkckjtxdVcnp3xr7sThVp24E249d4ovTdyJAx05cd6io+DgkG6/eCy720dCyO4OzvSyu9NRvexuzXcvuxtJ38tuoHpPwwyBBAiAPKEAAwkiUQAAcABL" +
      "GIsVANSIMWZmxjuAejjALQsVCG7C5hPmIRAB",
  ],
]) {
  const source = { w, h, channels: 4 };
  const file = Buffer.from(base64, "base64");
  const { decoded, problem } = djxl(file, source);
  check(name, problem);
  checkDecoder(name, file, source, decoded);
}

// What the format has but `cjxl` never writes, from a copy of libjxl's encoder that was changed to: a block of
// 256x256, own quantization steps in all seven ways for blocks of many shapes, and lines through points.
for (const [name, w, h, base64] of [
  [
    "a block of 256x256",
    256,
    256,
      "/wp/BgAViAYACAqRWvYCYMKFixJsACDnCCbUwJyaLvLU+vqHkP4fgi4QkCNvEILvBhNrACCURN2qEiIKCgpMAM1DDox0jJ8xxo/B+TQpvLvIGEPG4FCMF+8O294E6hoA" +
      "8DxwAq8jJ86/iiSKprmgVXxIRCe+sexyW06cyjzYt4qt4l9Ibij7T6JIPCyuAP1AZE+83ekY/k9ELxLewbOgyV0u4k2EKX5Ev2Qz0v8nQkk8YPf//S9y/f/Pf7NTUVVE" +
      "5E2E199ZCMGP3BFA5Er+Ycm+iiIyQORACD4nMIbnEyDygLzwGes4i44rwfH/hjFSSKMqdc/08PrYbzB4sq+aYlAt5XCwNcArvPUZVsMGXMCwNsh64PpfAZJ7wZADJVyE" +
      "Y3ObPPmMsmuA2vly9BiGBf26w/XSTxQK9+hQ0s4YtnJKwhHJnM3csvDq8Umd71c1BigA2bfzvBGs1OfSFNSqHSrtomijt8GLZ+6gmFaZwaNnb9s+GYFQ8MvnABAi96va" +
      "EHOW/uWsoy0P6dohKhh7YkoNE18zAWVvFWNbsXzjVCRhIlC1ssUjBdZhy6Kz1I6iJ+9B+hw6JfHPBxhd3NSAiJCZsC9+cOr/3fvDpRnqcxSL2mqnnQteYZR449SNUjPB" +
      "nUgN99Whjwl1AY32INwbKA3bEd4B1OK15mPm45efaqUTkeOmrxEaaWKbcKxg9qN6z8M7ySh2nwHZ6USJ1x/OSA7kssPIlW0YomIUIq96BQIw2bJg3rfhincIITmlZiRy" +
      "vQZLUQcNJP23AO5gHknk/MHmPxc0vkdBY4MR5TENwn733VQsyOjXrHuHm7IhinctsfG9SFHGYF8jGTnPYN+EOL/u5f3zWzbk5YW/kgQ=",
  ],
  [
    "own quantization steps",
    256,
    256,
      "/wp/BkAWiAYA3QHhZ/USSkw33+iE4YGEhJICBSMKxIu6oxcAboxmjA3pMOQYrzGmY8zGGDMGy2wK8PIBqFeiiNaqUkEPOJuXG/FdIWIO/mTm3pmfMUeo29+y768D4TsX" +
      "MmC4f8YR5HUIITCvMlEwtGFYF9A7JZW7nbJ1neBgi605X19XVI8QBUXy5zDKh/N9eHgnP+H4bgn79whWQf+YEPx3Spdbdl7M3mbNtn7vNnLl+9YwfQNb7L35x44mW5Ua" +
      "aJpMXvjsISP9aGCewYgjjc5mkmrRCtyA0mLpE5fvxiO/xHh1Jgw9C6Npdk28Us5Vt5xenM5Tu13vrcHanYSk8Dgas/S4bUyc0tM4wN+13DWEPYBpgrQAAPjbpmi15g+p" +
      "ARzKxB1lJgOAa2YL4AuLZObKTGsma2YLZATga6Zr5gLAG+gh7ihrKcAdvCSEJYAaWCBwIVlLUURRNFEkYR1hEyEs4SXhFUEFgQGB9sAiwRJBAAHuAN4A0sxMZ6aHmScz" +
      "Z2bHzEegn8xsmWmhj8xkmWlhgZhpzWSN4lwzu5m5zLjMtGayZrbMtAC41lZmtsy0Zi7MtGayzLRmsmau1lJmvMy8mbnMuAC4ZrYAuMy0RnGumd3MXGZcZlozWTNbZloA" +
      "XGsrM1tmWjMXZlozWWZaM1kzV2spM15m3sxcZlwAXDNbAFxmWqM418xuZi4zLjOtmayZLTMtAK61lZktM62ZCzOtmSwzrZmsmau1lBkvM29mLjMuAK6ZLQAuM61RnGtm" +
      "NzOXGZeZ1kzWzJaZFgDX2srMlpnWzIWZ1kyWmdZM1szVWsqMl5k3M5cZFwDXzBYAl5nWKM41s5uZy4zLTGsma2bLTAuAa21lZstMa+bCTGsmy0xrJmvmai1lxsvMm5nL" +
      "jAuAa2YLgMtMy8ycmR4AH+KOMpMBwDWzBfCFRTJzZaY1kzWzBTIC8DXTNXMB4C13lDgUBBG4EHwQkJGZi5ksMy30EsISuA5oDkAO4I6Zq5mLmSx8ESwRwAyADCAMUI2Z" +
      "LDOtmStxR5nJAOCa2QL4wiKZuTLTmsma2QIZAfia6Zq5APAK9JOZLTMt9JGZLDMtLBAzrZmsUZxrZjczlxmXmdZM1syWmRYA19rKzJaZ1syFmdZMlpnWTNbM1VrKjJeZ" +
      "NzOXGRcA18wWAJeZ1ijONbObmcuMy0xrJmtmy0wLgGttZWbLTGvmwkxrJstMayZr5motZcbLzJuZy4wLgGtmC4DLTGsU55rZzcxlxmWmNZM1s2WmBcC1tjKzZaY1c2Gm" +
      "NZNlpjWTNXO1ljLjZebNzGXGBcA1swXAZaY1inPN7GbmMuMy05rJmtky0wLgWluZ2TLTmrkw05rJMtOayZq5WkuZ8TLzZuYy4wLgmtkC4DLTGsW5ZnYzc5lxmWnNZM1s" +
      "mWkBcK2tzGyZac1cmGnNZJlpzWTNXK2lzHiZeTNzmXEBcM1sAXCZaY3iXDO7mbnMuMy0ZrJmtsy0ALjWVma2zLRmLsy0ZrLMtGayZq7WUma8zLyZucy4ALhmtgC4zLRK" +
      "EgA=",
  ],
  [
    "splines",
    128,
    110,
      "/wpoA/4M0FOBaADMDeYR1SgQY1Rlzy+gB6z3/brwAsv9e3onUwGoReAvnbad0oY9x7qf3BP6b7bwAm6TRmrZSygx3XyjE4YHEhJmMTJiAygyHnAxxngxGLx4MVgRq+Da" +
      "MdoxtjG2MbYx1jG2MbYxSjGKMTKbHpcAgM+PY7f7zeRTyijKOOuqJd6dxw2JQ1okvrExnWnvtInwMEuMXJJAGxHJdB8jB+qiGrHanygymwt9Ow1ogPmuBHa+m4wy4Yio" +
      "duyY94CeDJ3eqSf7cnzGYL0y/2E/w+mG0NtVA2Qm2Zl4lL17mw/hup3O/4w75ciCnJAY2uxEPb0F82nvyuuojMBPsoRUsYMUHg37l2A94EcIs2VgASChNwvOE0emCp1z" +
      "GqAqkh6X9dU4PHFDI81UZ0317Azvb1SzznhJwRjUAd/IqMkJCTWHVVVp0tEaulrn0NiKE/GiWmNnq6sko1dsghUZGsCm3USkRr00bppcpu7O8sYyifA5l16P1tXeVc/i" +
      "i9oUIKb85biphscufvjXNPnnOgm6jvScN7M3jryhfK3pstOvrN6+3gpA2T5xNDOOb2EuNdRINZWMscBWKlJ00plrgN+WpLcvQXVauS3w0BwkoG9HarHBtGRAyXTIJ0/B" +
      "g5Y1eu7K9yLl0mCdsO3q0h4T/ogqoDkfFl2orZAVsqq7gxp/xI62htG4keXH2tYPBCw1lqCYGqIM2aIAAEIYCocdWLG+c5xaXqKpITBhCMFslBbhJMFt5HFye7qS362E" +
      "O5t3Vv6oBlX58yXNHBB938x+WdlJ9F4+QXwfACSMSQ8FUbR4/0o5H4BRqhMoIsd68cD5VtsQmBRwJbplnxZojCwQAL7CowSXfEpi90FSUNALADVjUEZzAMAuVVF3bOSR" +
      "OxXlAmD/b7E1OOuAGPKzzTmQy2dR6r8BGdt6abVaaxjglENB8geZreMD2prgsGNugfEdqukUPCtSqIWq/Pk2XICnJow+3nbMqQOuzDfTw2eO/vjQ1FL+gGkqn/NXK9G9" +
      "7a9HkZkOhvgWz566EVLucGoUvMQW/LaAsaVMr/RzrmutR4YeQL6uwNZQKP+OWflXGuB7RAY06JxT3YaJPP//xHacURcN3NLZgygKWDrrWUwETItfTlb3vXw/gGykhy66" +
      "6PX85stAQg8WJ+sTOG+26o+wyOgQL4DdTthjVygDxgc=",
  ],
]) {
  const source = { w, h, channels: 3 };
  const file = Buffer.from(base64, "base64");
  const { decoded, problem } = djxl(file, source);
  check(name, problem);
  checkDecoder(name, file, source, decoded);
}

// A lossless animation. Its first frame has no time of its own, so the second goes on top at once. The
// third says to be stored in place 0, which means nowhere for a frame with a time. The hashes are of what
// libjxl's C API decodes, because `djxl` only writes the first frame.
{
  const file = Buffer.from(
    "AAAADEpYTCANCocKAAAAFGZ0eXBqeGwgAAAAAGp4bCAAAAAJanhsbAoAAABwanhscAAAAAD/CgMF/+0CAGqxJggAAMGAQAAAADgBSyg1xj4MCgomgAXSogYZ" +
      "Y8yZuRgIAIIEDFZoA2QICb+l5RDvPj6sfobzyoBGrJh8AfAEefeiMK3NFaNYIiHyTEj0tYk1z2lWyt7oULICAAAAw2p4bHAAAAABCIAYQIACCBEWFAwIBAgA" +
      "mAJLKLBtvB2F8bZFYV4UxqegoOCINEIkAiMFjkLDhnKMiqowHUbEEAVijJE0BZkRjqFjtGN0Y7BgjNIFBAoAXHgA2J8w/8CMQQMdEEqb2qTlqYTT6VzfA72c" +
      "vQYTmuQGMIYjofYroYwcRjOiycoGjgspu1Q/xA2VRrfAUSpaDoQy1ZMMSqB6REOZi0zr1jYAZmxD5R1b/uEyE+DOgpU1QQX5vLGJAg4EAAAA4Gp4bHAAAAAC" +
      "CIBgoEACCQCzBAAAGAwIBAAAAANLKLBtvM3L+FdHQUFBQUHJFoUIFEiMjbGIsTGijbExWAhHIIYKRMfI2BI12sbIGIUFBGJoF1ZUI2MQY7DmBSQKsEQOAJCd" +
      "UqkdJWanbnx7TbA0/uBQtWnBkk7NmM9BJb+hGhRmScKIGxmUQ4Z5FDXzIJMiCTTUbwLrZzo4KQtrgMYcb1AOVIan06XQcZhqDqNOiaFwSieC3M0HBOJ7MO1K" +
      "FyAw+v9cT/iVGAnEEfAdJblN9ejeBn6qhzUASlICIkIAAAEWanhscAAAAAMIgBQAAQMKAlEHAwIBBADkA0soo7rFd+Bs9IxHQWG8CgrjUVCYvqKg4IjGQoKI" +
      "ggKMqBGjLjZG4igpbMCIkdElNsgW2hpSG2Nj8MpHNfq0FuDYGKOadAHBA7BYEDbbKphdhTOcHmZkPWxScYmGSOVEZZkJ7Lq37ty5gq6qTgYK/45M1m515atW" +
      "5c0xAxRF9J3+KbY7slT8/acox2Zi6XjhMa8eP0YhQQ1VzK+o8zKhxmVcuomKipWl9QAJE6I8qDxC4Qt0CmPQQbWiB33BtEOiEnwUaT4LywZ92Fsm9l3ara5v" +
      "hdKwpYLmsd+2+A+HLoHr4Sor51KQLFZUpCaluG2tGFEpOai6DWAAAQAAAGZqeGxwAAAABAgAoADCgEAAAAA4AUsoNcY+DAoKJoAF0qIGGWPMmHMxEAACCAwr" +
      "GAMziMNvaTnEu78OG2VgsMpgwNiCbN7T6uPdi4K09laMYomEyH4uzdcm1iynWSl7o4PICgAAAF9qeGxwgAAABQiAMDAABQnH43ARAQAJAwIBAQD4AEsoNcY+" +
      "DAoKJgADNaQYY8a8i4EAkEiOAGAwgYZ+YQHA+3MA9t8qU/xFcXTXAJ9b3Mlp7/jC8hYh6BBPHZhS",
    "base64",
  );
  const { width, height, loops, frames } = decodeFrames(module, file);
  const hashes = frames.map(({ rgba }) => createHash("sha256").update(rgba).digest("hex").slice(0, 16));
  const times = frames.map(({ milliseconds }) => Math.round(milliseconds));
  const found = [width, height, loops, ...hashes, ...times].join(" ");
  const expected =
    "24 16 3 a7bdd0474e57e16d fc86d11b3f034767 865467a964a3e397 d216ab9f34d64202 0f48446ca79626f1 209 12513 42 83 2919583";
  check("an animation in wasm", found !== expected && `decoded as ${found}`);

  const first = decodeInWasm(module, file);
  check("its first frame in wasm", !(first.animated && Buffer.from(frames[0].rgba).equals(Buffer.from(first.rgba))) && "isn't what decode returns");
  const about = (bytes) => Object.values(probe(module, bytes)).join(" ");
  check("what is in an animation", about(file) !== "24 16 true 8" && about(file));
  const large = convert(module, picture(600, 40, { clear: true }).file);
  check("what the first bytes tell", about(large.subarray(0, 100)) !== "600 40 false 8" && about(large.subarray(0, 100)));
  writeFileSync(join(dir, "a.jxl"), file);
  const said = spawnSync(process.argv[3], [join(dir, "a.jxl")], { encoding: "utf8" });
  check("what bjxl tells about it", !said.stdout.endsWith("a.jxl: 24x16, 8 bits per sample, sRGB, 5 frames\n") && (said.stderr || said.stdout));
  let message = "decoded";
  try {
    decodeFrames(module, file, { maxPixels: 24 * 16 * 5 - 1 });
  } catch (error) {
    message = error.message;
  }
  check("too many frames in wasm", !/maxPixels/.test(message) && message);

  const still = convert(module, picture(20, 10).file);
  const { frames: only } = decodeFrames(module, still);
  const same = only.length === 1 && Buffer.from(only[0].rgba).equals(Buffer.from(decodeInWasm(module, still).rgba));
  check("the frames of a still picture in wasm", !same && "aren't just that picture");
}

// Animations from this repository's encoder: a disc that moves over a still background, and one that leaves
// clear pixels behind. The third frame is like the second. jxl-oxide draws each frame.
{
  const [w, h] = [300, 170];
  const scene = (x, clear) => {
    const { pixels } = picture(w, h, { texture: clear ? 0 : 6 });
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const inside = Math.hypot((i % w) - x, Math.floor(i / w) - 90) < 40;
      if (inside) rgba.set([250, 180, 20, clear ? 200 : 255], i * 4);
      else if (!clear) rgba.set([...pixels.subarray(i * 3, i * 3 + 3), 255], i * 4);
    }
    return rgba;
  };
  const [stops, times, shown] = [[60, 90, 90, 240], [40, 33.4, 33.4, 1000], [40, 67, 1000]];
  for (const clear of [false, true]) {
    const frames = stops.map((x, i) => ({ rgba: scene(x, clear), milliseconds: times[i] }));
    const wanted = [frames[0], frames[1], frames[3]];
    for (const quality of [100, 90]) {
      const name = `an animation${clear ? " with clear pixels" : ""} at quality ${quality}`;
      const file = encodeFrames(module, frames, w, h, { quality, loops: 5 });
      const image = new JxlImage();
      image.feedBytes(file);
      image.tryInit();
      const found = [image.numLoadedKeyframes, image.numLoops].join();
      check(name, found !== "3,5" && `jxl-oxide finds ${found} frames and loops`);
      const ours = decodeFrames(module, file);
      check(`${name} in wasm`, [ours.loops, ours.frames.length].join() !== "5,3" && "other frames or loops");
      for (let i = 0; i < Math.min(image.numLoadedKeyframes, 3); i++) {
        const result = image.render(i);
        // jxl-oxide multiplies by the ticks per second, of which there are 1000, where it should divide.
        const time = result.duration / 1000;
        // This also frees the result.
        const pixels = decodeInWasm(module, convert(module, Buffer.from(result.encodeToPng()), { quality: 100 })).rgba;
        const source = { w, h, channels: 4, pixels: wanted[i].rgba };
        const lowest = quality === 100 ? Infinity : 28;
        const scores = [psnr(source, pixels), psnr(source, ours.frames[i].rgba)];
        check(`${name}, frame ${i}`, time !== shown[i] ? `shown for ${time}` : Math.min(...scores) < lowest && `${scores.map((s) => s.toFixed(1)).join(" and ")} dB, expected ${lowest}`);
      }
      image.free();
      if (clear) continue;
      // What stays the same must not take much: three files would take three times as much.
      const alone = encode(module, wanted[0].rgba, w, h, { quality }).length;
      check(`${name}, size`, file.length > alone * 2 && `${file.length} bytes, but ${alone} for the first frame`);
    }
  }

  // The same frames in an APNG file, where each only has the place it changes, and what is below comes back.
  const u32 = (...values) => Buffer.concat(values.map((v) => Buffer.from([v >>> 24, v >>> 16, v >>> 8, v])));
  const data = (file) => file.subarray(file.indexOf("IDAT") + 4, file.indexOf("IEND") - 8);
  const back = picture(60, 50);
  const spot = Buffer.alloc(10 * 8 * 3, Buffer.from([255, 0, 0]));
  const control = (number, sides, after) => chunk("fcTL", Buffer.concat([u32(number, ...sides), Buffer.from([0, 1, 0, 20, after, 1])]));
  const start = back.file.subarray(0, 33);
  const apng = Buffer.concat([
    start, chunk("acTL", u32(3, 7)), control(0, [60, 50, 0, 0], 0), chunk("IDAT", data(back.file)),
    control(1, [10, 8, 5, 6], 2), chunk("fdAT", Buffer.concat([u32(2), data(png(10, 8, 3, spot))])),
    control(3, [10, 8, 40, 30], 0), chunk("fdAT", Buffer.concat([u32(4), data(png(10, 8, 3, spot))])),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const { loops, frames } = decodeFrames(module, convert(module, apng, { quality: 100 }));
  const right = frames.length === 3 && frames.every(({ rgba, milliseconds }, i) => {
    const [x0, y0] = [[99, 99], [5, 6], [40, 30]][i];
    return milliseconds === 50 && rgba.every((v, k) => {
      const [x, y] = [(k >> 2) % 60, Math.floor((k >> 2) / 60)];
      const inside = x >= x0 && x < x0 + 10 && y >= y0 && y < y0 + 8;
      return v === (k % 4 === 3 ? 255 : inside ? [255, 0, 0][k % 4] : back.pixels[(k >> 2) * 3 + (k % 4)]);
    });
  });
  check("an animated PNG file", !(loops === 7 && right) && "has other frames");

  // The same with 16 bits: a noisy frame, and one where stripes of it rise by 40,000 and others fall by that much, which
  // is more than samples can differ by in one direction. The last one is half opaque and goes on top of a part of it.
  const deepRows = (w, h, sample) => {
    const rows = Buffer.alloc((w * 8 + 1) * h);
    for (let i = 0; i < w * h * 4; i++) rows.writeUInt16BE(sample(i >> 2, i % 4), Math.floor(i / (w * 4)) * (w * 8 + 1) + 1 + (i % (w * 4)) * 2);
    return deflateSync(rows);
  };
  const far = (swap) => (i, c) => (c === 3 ? 65535 : ((i * 7919 + c * 104) % 25000) + (((i >> 3) + c) % 2 === 0 === swap ? 40000 : 0));
  const header = Buffer.concat([u32(60, 50), Buffer.from([16, 6, 0, 0, 0])]);
  const deepApng = Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("acTL", u32(3, 7)),
    control(0, [60, 50, 0, 0], 0), chunk("IDAT", deepRows(60, 50, far(false))),
    control(1, [60, 50, 0, 0], 0), chunk("fdAT", Buffer.concat([u32(2), deepRows(60, 50, far(true))])),
    control(3, [10, 8, 40, 30], 0), chunk("fdAT", Buffer.concat([u32(4), deepRows(10, 8, (i, c) => [65535, 0, 1001, 32768][c])])),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const mixed = Uint16Array.from({ length: 60 * 50 * 4 }, (_, k) => {
    const [i, c] = [k >> 2, k % 4];
    const inside = i % 60 >= 40 && i % 60 < 50 && i >= 30 * 60 && i < 38 * 60;
    const below = far(true)(i, c);
    return inside && c < 3 ? Math.round(([65535, 0, 1001][c] * 32768 + below * 32767) / 65535) : below;
  });
  const drawn = [false, true].map((swap) => Uint16Array.from({ length: 60 * 50 * 4 }, (_, k) => far(swap)(k >> 2, k % 4)));
  const wantedDeep = [...drawn, mixed].map((rgba) => ({ rgba, milliseconds: 50 }));
  const results = { "an animated PNG file of 16 bits": convert(module, deepApng, { quality: 100 }), "an animation of 16 bits": encodeFrames(module, wantedDeep, 60, 50, { quality: 100 }) };
  for (const [name, file] of Object.entries(results)) {
    const found = decodeFrames(module, file, { bits: 16 }).frames;
    const wrong = found.length !== 3 || found.some(({ rgba }, i) => rgba.some((v, k) => v !== wantedDeep[i].rgba[k]));
    check(name, refusal(file) ?? (wrong && "has other frames"));
  }

  // `cjxl` stores the means of the blocks of a smaller frame as if it were as large as the picture.
  // This file is from version 0.13, because 0.11 can fail to make one.
  const [wide, part] = [picture(60, 50), picture(24, 20)];
  const moving = Buffer.from(
      "/wqIIcEAcgIKAAAAIAMAMABQAFBKKLBt+KUDenE0wNCEBhhwKKVynoGGYrATxTAGXGh9ApwIoLZ44E6yc6wC0Aq1CMOsae7mrAKEd7rziBhFmDxXuF8+JCdeApY6gOLi" +
      "yNCBKGHTsSq3gcpTrCHUr0cveisUzSJTsFFBosut7sfBN+DXZVBGvZMvVY/tmcyiEpHU1ZajUgtFaB5KozxqBkyLvW2WcM1Mgt9hWvO/pt0vbYYQCgIIVtdMm5UQlrXi" +
      "32mxrB6nqqR2LdDGFFxBQV8NgDNgBeDDBFNGKADcBrWf4CWJUAqkwBl2S7GRMcKR3sSAmwVAQ0EIbQ5zwM/BFgVrBfdlo6SEQIy5GrUqF6Rmqn6AaJs6lhMH8H8BIGFs" +
      "7B5JyoQUSAHciuQd8/KY8//3ewHAV2exQyH+LrJB+4BQRu0RkY06Lv/xKXIBdjF5upO1YCObvwEInrI4qd7rWm46WMDoUPbsVxYw32/xKr+rwDU8TVgg0vn/jHW5PfIQ" +
      "lI8FCZQJXhJjbO/di1BkYBUUsz3juVPuBWT+iLFg8ImwXsThiDsc/z1ta399ztN30VTtHs0aGt37rBXqOKyAwzCr1NgHb9H87X19s/3yv5xDjbi1xxnFEfcsgj7boJvB" +
      "44OHQT/DYPFWIdLScxsX0yCSLXBe9pu+eir9JSDGkqNULK18Jnl9mEgHoxBqYKJkWbmo8zSPEiGQtXzXYclGWPufy6DN/pnUc0Dkb9lLAmId1OuxRo+R/DviFGKR1vw8" +
      "nJPe9n/5LPloVj/MvKJuaFP6xAIQUyBNvCNrOv/5H2YdrBSdaw9YcRDdiYfG01/3dawV79GhF/KrfpAJWPsp2MIBUQy/r50ojLos49BsOoS5lzhAPAAKAAAAtAEAMABQ" +
      "AFBKKLBt+KUDenE0wNCEBhhwBMhSr6zOOTd1fZHDGWV8Pa2ZEyfCy75jJx8ldRBQ0lMOVfJo0pMg0VJ30u82XNOnT1cPDQ2tcLTbbZfD4VihV0qRA+IG3IGHQN2AdyaT" +
      "KeQknbX+3SQB4MNEVBABAwpTJgoAZAO1n+AliVAKSSQC5+0V4A8ch38Ax/FqBIwohetVSIE02G05c3eTd4wx5sQ4aJETAAySofUVd2/yGxEaf6hS/HPoRwdKt6TN5veJ" +
      "HjRxW+wZfmDmriffJ0FWvvxMxdYjtH9b6W+1MNocUUSDAwtFUMIUCGDZsWoBaT2m3X0k1hmVgGdENMQfQCBK5EN1fan4H4GlIMdsyEsuHO6vgXQH7g2vKzCmWqeTQe3D" +
      "waJCFnvnXcE5BKGZX/35ZpFyaxpvuAMyrAFB1t8J/fF9L+s3N2Vnjdhndy9XQG8A",
    "base64",
  );
  const both = decodeFrames(module, moving).frames;
  let off = 0;
  both[1].rgba.forEach((v, k) => {
    const [x, y, c] = [(k >> 2) % 60, Math.floor((k >> 2) / 60), k % 4];
    const inside = x >= 21 && x < 45 && y >= 17 && y < 37;
    const from = inside ? part.pixels[((y - 17) * 24 + x - 21) * 3 + c] : wide.pixels[(y * 60 + x) * 3 + c];
    if (c < 3) off += (v - from) ** 2;
  });
  const score = 10 * Math.log10(255 ** 2 / (off / (60 * 50 * 3)));
  check("a smaller frame with its means apart", !(both.length === 2 && score > 30) && `${score.toFixed(1)} dB`);
}

// Repacked JPEG files have to come back byte for byte, whether `cjxl` or this encoder made them. `cjpeg` made these from one 50x30 picture.
{
  const jpegs = {
    "many progressive scans, 4:2:2": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wgARCAAeADIDASEAAhEBAxEB/8QAGQAAAwEBAQAAAAAAAAAAAAAAAgMEAAEF/8QAGAEBAQEBAQAAAAAAAAAAAAAAAwQCAAH/2gAMAwEAAhADEAAAAp3jThzALut5ukDNY5PkHH9aWxEJNVKST0AdCchXczrzmvi2cVnz5//aAAwDAQACAAMAAAAhD+ClwoldCmz/2gAMAwEAAgADAAAAELpxgFGdMC7i/8QAIhAAAgIABgIDAAAAAAAAAAAAAAECIQMQERITMSJBMlFh/9oACAEBAAE/A1l7MT4kc0j2hjs66IXE0QkOCV/RvbFYoJknx0jkYkSeqGtLMO2LxMS2bf0//8QAIxEAAQMDAwUBAAAAAAAAAAAAAgABAwQRExIiURQVMUFhI//aAAgBAgEBFACeK5KOL9RVRFYl0yxar39KCK9idVMWzV7VpOU5kJ6WbyioxiHagF55MR+F2wPqEGORvimBihcuFTA2bJysjcL/xAAUEQEAAAAAAAAAAAAAAAAAAABA/9oACAECARU/AAf/xAAfEQABBAIDAQEAAAAAAAAAAAAAAQIDERIhEzIzFGH/2gAIAQMBAT8Bf0G+6EvQoTcZH6WTeNmbzlVGULGjH6EdyNwU+dBq20k2tkS6yOX8P//EACAQAAICAQUAAwAAAAAAAAAAAAABESFREDFBYXGBkfD/2gAIAQEAAT8yodGBZF2XFakkRyJtzZFi1uVaKSenWJe4su5sNzZaGQMjTuzwJeSR81G/JIv0H6g//8QAIREAAgEDAwUAAAAAAAAAAAAAAAERITFhEEFRgZGhwfD/2gAIAQMBAT8QeZj98eG0tPOyoPKtdPwPE9zIJciUOhWwba1fJlZBY9jScaHUEfUn/8QAIRAAAgICAQQDAAAAAAAAAAAAAAERITFBURBhgfBxscH/2gAIAQEAAT8hWJENchKmwsJr8sWLjQlLXTDqLBraC1aIUklO3JEFhOe4ph2h62JLNDemGJ8ohjl+C6PoWZ8BzU2j5HYMPTwYnFiQ5TGhpdUU+iIHXRP/xAAiEAACAgEDBAMAAAAAAAAAAAABEQAhMUFRcZGh0fCBscH/2gAIAQEAAT8QUPXC/YWzJAV7mM1JtYw6mIhCS/RTQGmYwoBI+7wi9IdkvFm+kdWokMMbTQpYtp9sQycgWMWjOQvwYz8wBSDZxSFwuNOrzOgCID4iFxJwI2BhNOCgEtATHeGXgGmRB9ek3HiC4wGZIKjYQSAhZ+R8xcqOUrNwsulOaCibrMoAsZ3tiAhfTT7zKUbCN6ZhsfTvP//Z",
    "restarts": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAeADIDAREAAhEBAxEB/8QAGgAAAwEAAwAAAAAAAAAAAAAABgcIBQIDCf/EADsQAAECBQEEBgcFCQAAAAAAAAECAwQFBhESIQATFDEHCBVBUfAiIyQyQlKRFjNhctMlQ0RTcbHS4fH/xAAbAQACAwEBAQAAAAAAAAAAAAAHCAQFBgMJAf/EADgRAAECAwQHBQYGAwAAAAAAAAECEQMEIQAFEjEGExQiQVFxI2GRofAHFYHB0eEyorGy0uIWUvH/3QAEAAL/2gAMAwEAAhEDEQA/AJ3o2H7CYRvB7w9DH4bc8uXiLebjWeu3aDQeu752c64l7VDGH4/b52fDkPwUXCwKxd151CElHu4qIAH5ufnkPBdusSqKBQA+XysO9J162ViRhkAfIP4euv8A/9DphYfeVCxLAPaFFWSke6qySoYnmdLX0/2ti7taXMdqU65tWwN0wXhQuY4eebV+VhjrPQ3aXRvKIFr0HWJy0tZVokqDD4JFvhufPdbaJ3bqrwiRVChhn9yfO1x7HF6m/IkZWRhnzUg+Prr/AP/RV/Q9DduQ8Twg3XDhH32lssudr+H9tgtfd27OpOsDu+Xc1m0gL2WFD1tcT5dzc+tnbLIftKTPRzIwaYdKFhWiikJSSBb4tfPdgYt26qMIShUj6+VhPpqvUnUqzIp8XHh66//S5LqJoLUBha/gNloFwqbKw8iSasZ62FKYoaUOsp7Tg88h6v1ixvPH3TpbTn/w8TcKYCuwPWgp4iznaPXpNJhjZ15Z0FOWYq/rv//TCqfnkymVbU5CzGIziH5lDJSgISMkqdSAq6RbnfTyaeZuODCk48SCmgQrnmAaVs0mmkrAgXRNRICaCGvicwk0qbOivqfg5BCxEfL2eDqCGIwcyK91kcToSUKugn+l+48sJd0pEmVJhRt6Efg7V6hj65+YF7zcWbmtTHOKCrhQO1eFQxA69M//1BOunHqqkUJCPK4iIbjEKcQAEWUELBTcWHM89qK77pTJx1REhgUluNHFbCX2fhEhPmIkMkpLcaOK2z+H+zEPDfZMcPxQVxPfvsbYfeXxtkvla/f+En3btalbeHw5dz55Zuw9Z+gGiq9uhH3nXC2HufP8LO7DP/v/1WH0EStmqujuYxbyOIh0TJxLiwSiyQ0ySqwseR5bCPSKQVJz6IaaEoDceKqWIPtYjqkJ1MJJZRhhuNcSqW0naAo0uLvKE3uf4h3/AD2ihF4t+PyH0soC72vbEe18k/S3/9ZhUz0cS+as+3PRMNYC2Ckoz/LdJvawv5v1m9dBPZJB8S3Wtt9o9fUeBDTqQFeJbqx41a2vW3VppqiZLG1jCRs17bp9tc1g4WKda3TrzCS63mkNhSmypNjZQJF7EHUQpC9pyfjJu6IhOrikIUQC4Ct0scRAUAaOCO48ft66a3heeG6oqEaqO0NRAU4SvdUxxEBQBcOCHzB4/wD/11tN+srVNUTBuHfl8nYiHCfVNsupUmwvqC4SNEg7FOBoBIykMrSpZA4uG/aOdh7pJoVdsipS0RFkDiSlvHCOdtui33Kujty4lIdw3jiIcHJOtim2tj6R08iBPXQJJGICmVfWVLVNzITd60qSaOwJ/XhSlv/QatGdXmnqsYctGTNzdBOXButm9+VvVn5duM9eM3JKG4kPzB+o5239z6YT13wkbiA/+wPnvDnYX6VqnjOq1GJo6jGmJnJI9sTWIipulTrqHnCppVlNFtIbCWUnVNwSrW2gt7n0fh6XI943i6IiDgARQEBlCigo4nUeLZU52M/IwtO5VV63sSiKjswEMAUpAUHCgo4nURQswFOf/9EEX1n54FqAgpVa/wDJX+psTB7PZVs1eI/janiaDSeM768+Y/ja56V6NRUTLOEw4Td3x9Tna97/ABDwP12zE5FRKkuh37/taVo/fexw6w8Ttxb5Hnb/0qa6VatFVUNP8YPhMpY+197lZJbOnIeI+m2vue4kSc7BdT76Tl32sJq79gmYLrxMtJyar9e63nTVVLCk34iqjEcZwhG8hMN3vcrtj07m1rk8teXfozsnCROpTIthxZHNmrl5Z2yN/T3vCL7tw4cWSndm3sqO7Nn9/wD/0w3quRQqquYrFvhMoRTvPKyi41ryHzD6bNFpddiJOSS5feA+DKsKZ+HsEtDc4t4DlRlfS1yU0wOiWHZw/aXaIOP7nc7u9/myyzPha346L/NSKL5UX3cHxd/Bmb1xKVxq/wAghV3NW3e+LwZm73/X/9Qw60knFVVVCYucJlLENe7lZJcc07vmH02NWiMqiTlVOH3yfiw+lidJTGwXZEcYmWTyrhHXlabnuhAh1d54L5G/sI/U2KaZ9DDsvzf1sNV6T7x7D839bf/Z",
    "progressive gray": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/wgALCAAeADIBAREA/8QAGQAAAwEBAQAAAAAAAAAAAAAAAQIEBQAD/9oACAEBAAAAAZaeRaFQUTiogxtUk+kuV7aMsn//xAAgEAACAQMEAwAAAAAAAAAAAAAAAQIDESESEyJBEDEy/9oACAEBAAEFAljx3V+YZOriihPlJWJZXop5jpiKJKkkt1sWRU0yb2jdYo3Ju8WrFLMlwKuXoP/EACAQAAECBgMBAAAAAAAAAAAAAAABEBESICExQQIiYYH/2gAIAQEABj8Cf7RcQ9bq2GmvFDTy8cGmUjRk/8QAHxAAAgICAgMBAAAAAAAAAAAAAAERITFBUWEQgaHw/9oACAEBAAE/ISw4OBdUOIVy8NQMaHyISVQpLs+mRJ334CXmRmR5CG1gXm/foY+Vrs6BzoMMiju40XtUeyRY9UfqD//aAAgBAQAAABAwNfv/AP/EACMQAQACAgEDBAMAAAAAAAAAAAEAESExQVFh0YGRobHB8PH/2gAIAQEAAT8QNM+kSjksCzzhptg+mCjpVbhsGhlIg9jO40uU8d4wGnnpLKZTKVU0+T3hrFg79iNnkwvMfmUICkpSmTjULCS8A+Y2h3VtQhy11HiUgC3c0XHFYxP5j5lErF2ncZN9pab9SlXxHpcnyQ0K+uqm9aT5Y5/t9z//2Q==",
    "RGB": "/9j/7gAOQWRvYmUAZAAAAAAA/9sAQwAUDg8SDw0UEhASFxUUGB4yIR4cHB49LC4kMklATEtHQEZFUFpzYlBVbVZFRmSIZW13e4GCgU5gjZeMfZZzfoF8/8AAEQgAHgAyA1IRAEcRAEIRAP/EABoAAAMBAAMAAAAAAAAAAAAAAAAFBgMBAgT/xAA7EAAABAQFAQQFCgcAAAAAAAAAAQIRAwQFFBIhMTNhMgYTI3EiQVGh0RUWJCVCU2KRkvBUcoGCo8Hh/9oADANSAEcAQgAAPwBvTOghMI8DX16N6vMS9rwNKhtmHsD0IqIZ6qURZfvUFrwIupbhh7KZx0wftG7mWmj5AteBxTtwh5e1/iUqFDTkaY5Gb/yq9wLXgWlO2yE5IeNj7vLC3UC14HWpbZh7I+JCOInIkqY3/eoLXgTKuo/Mey5LgFrwKWmdBCdtIB7yHfTM8/yDq14GlQ2zGVPmIsSoSyIqnUqKgmYsycs8gWvAi6luGLWNCRAhKiQk4JhOhu7P7tAWvA4p24QT1dapqVShR4lEsjMtM2PIFrwLSnbZBBMfRsNj6ON8f4m01/qC14HWpbZii7MoTNU+ItRYklFMjPTJizBa8CZV1H5hxZyP3JfqP4gteBS0zoIIrGFFfvVLT5GRP5Bza8DSobZjSL2flZOEueREjd/LEcZCVKJjUnMnJnZyBa8CLqW4Y8CO0k5MqJKocBKj9RJNy94LXgcU7cIbw4hzSsJs7OZJBa8C0p22Q3h0KWmsXpxjbXAZfDgFrwOtS2zHmnJtfZqKUjTyTFgRC75SoxOZKNyPMmJmSQLXgTKuo/MYfOaY+7g/pP4gteBS0zoIUZSFwzRcDfhf/Yc25DSobZjGdnLqSjsjA8JRavkwLchF1LcMSRy9q85ix4NUMzvlqC3IcU7cIM6BEup1bFgdBn7c3IFuQtKdtkKAvqtm8Tvf7cLfm+oLch1qW2Yn69Dup1DHgeERe3JzBbkJlXUfmFvyOf8AEf4/+gtyH//Z",
    "4:2:0": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAeADIDASIAAhEBAxEB/8QAGQAAAwEBAQAAAAAAAAAAAAAAAwQFAAIG/8QAMBAAAQIEBQIEBAcAAAAAAAAAAQIDAAQRIQUSEzFBImEUI4HRMnGRoVFSkqLB4fH/xAAYAQEAAwEAAAAAAAAAAAAAAAAFAwQGAP/EACERAAEEAgICAwAAAAAAAAAAAAIAAQMEERIhQRNRFEJx/9oADAMBAAIRAxEAPwCNLDSAr6RWIyqSg7kiBMSzRHmI+VzeOWXXFzbCXFXLieO8Uzr7vlk4Rbw5bpMpFXw3z2gGOjPItoG4dBP0MUptpDSStsZXk7Hen8bRNmiX2UpNyFCvHBiKOvkmJY+Is2WNunQMNGqlWS2Wm8VGxnaKxsDQxPpopT4W2b4u/wCG/rFjCUB+RWoioDhrxwI6ev8AZaqyWK+/SSLwrxGigZWUqfKH6j7xoi8Q+lmPKHp0NiTQsdZUn5WrBZrBpeWaVNpW7qsAuISoihIuK22h+Xk9YCi8tO1Y4xB/XlHqIy1bI37QzoTlhnS4zG8bML/q8o5jMy+sJUhoE8AH3gssTMLoaVpUgQjMMaBMzmzZd00pXjeHsBVrzarZemv3EKHVAQ2FkbIICbkDcKzLYSw+D1OGn5SPaAYg8vBFeEkwlbSxqKU5cgm3FLWiwwPAJFOvU9KU/wBiPjzevMJvl8sD7mD4od5MFyKWikeQcHyKlnG3q/A19D7xoAcMufO/Z/caEPiwKnpXX//Z",
  };
  const segment = (marker, ...data) => {
    const body = Buffer.concat(data.map((d) => Buffer.from(d, "latin1")));
    return Buffer.concat([Buffer.from([255, marker, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
  };
  const extend = (file, ...segments) => Buffer.concat([file.subarray(0, 2), ...segments, file.subarray(2)]);
  const sources = Object.entries(jpegs).map(([name, base64]) => [name, Buffer.from(base64, "base64")]);
  const [[, scans], [, restarts], , , [, plain]] = sources;
  const exif = segment(0xe1, "Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x01\0\0\0\0\0\0\0");
  const xmp = segment(0xe1, "http://ns.adobe.com/xap/1.0/\0", "<x:xmpmeta xmlns:x='adobe:ns:meta/'>the time of the world</x:xmpmeta>");
  sources.push(["Exif and XMP data", extend(scans, exif, xmp)]);
  const icc = profile([2.2]);
  const parts = [icc.subarray(0, 200), icc.subarray(200)].map((part, i) => segment(0xe2, `ICC_PROFILE\0${String.fromCharCode(i + 1)}\x02`, part));
  sources.push(["a profile in two parts", extend(plain, ...parts)]);
  sources.push(["comments and unknown data", extend(plain, segment(0xfe, "The information of the government"), segment(0xed, "Photoshop 3.0\0 8BIM"))]);
  sources.push(["data after the end", Buffer.concat([plain, Buffer.from("more data after the end of the file")])]);
  // Text of all lengths, with repeats near and far, then bytes that can't be packed.
  const edits = Array.from({ length: 300 }, (_, i) => `<rdf:li id="${(i * 2654435761) >>> 0}" when="2026-0${(i % 9) + 1}-1${i % 10}"/>${" ".repeat(i % 40)}`);
  const wild = Uint8Array.from({ length: 60_000 }, (_, i) => Math.imul(i + 1, 2654435761) >>> 23);
  const long = extend(plain, segment(0xe1, "http://ns.adobe.com/xap/1.0/\0", edits.join("\n")), segment(0xfe, edits.reverse().join("")), segment(0xfe, Buffer.from(wild).toString("latin1")));
  sources.push(["long metadata", Buffer.concat([long, long, Buffer.from(edits.join(""))])]);
  // Bits that fill up the last byte before a marker are usually 1.
  const filled = Buffer.from(restarts);
  const at = filled.findIndex((v, i) => v === 255 && filled[i + 1] >= 0xd0 && filled[i + 1] <= 0xd7 && filled[i - 1] & 1 && filled[i - 2] !== 255);
  filled[at - 1] &= 0xfe;
  sources.push(["other filling", filled]);
  for (const [name, source] of sources) {
    const mine = encodeJpeg(module, source);
    const again = mine && decodeJpeg(module, mine);
    check(`a repacked JPEG file, ${name}`, !(again && source.equals(again)) && "came back different");
    writeFileSync(join(dir, "a.jpg"), source);
    const packed = spawnSync(process.argv[3], [join(dir, "a.jpg"), join(dir, "m.jxl"), "repack"], { encoding: "utf8" });
    check(`bjxl repacks ${name}`, packed.status !== 0 ? packed.stderr : !(mine && readFileSync(join(dir, "m.jxl")).equals(mine)) && "differs from wasm");
    const there = spawnSync("djxl", [join(dir, "m.jxl"), join(dir, "m.jpg")], { encoding: "utf8" });
    check(`djxl restores ${name}`, there.status !== 0 ? there.stderr : !source.equals(readFileSync(join(dir, "m.jpg"))) && "came back different");
    for (const options of [["-e", "7"], ["-e", "3", "-p", "--compress_boxes=0"]]) {
      const file = cjxl(source, "--lossless_jpeg=1", ...options);
      const back = decodeJpeg(module, file);
      check(`a JPEG file from cjxl ${options.join(" ")}, ${name}`, !(back && source.equals(back)) && "came back different");
      writeFileSync(join(dir, "b.jxl"), file);
      const run = spawnSync(process.argv[3], [join(dir, "b.jxl"), join(dir, "b.jpg")], { encoding: "utf8" });
      check(`the same with bjxl, ${name}`, run.status !== 0 ? run.stderr : !source.equals(readFileSync(join(dir, "b.jpg"))) && "came back different");
    }
  }
  spawnSync(process.argv[3], [join(dir, "b.jxl"), join(dir, "c.JPG")]);
  check("bjxl restores to a name in capitals", !sources.at(-1)[1].equals(readFileSync(join(dir, "c.JPG"))) && "wrote something else");
  const described = extend(plain, segment(0xe1, "http://ns.adobe.com/xap/1.0/\0", edits.join("\n")), segment(0xfe, edits.join("")));
  const added = encodeJpeg(module, described).length - encodeJpeg(module, plain).length;
  check("metadata gets packed", added > 6000 && `${added} bytes for ${described.length - plain.length}`);
  check("a PNG file to repack", encodeJpeg(module, picture(8, 8).file) !== null && "repacked it");
  check("half a JPEG file to repack", encodeJpeg(module, plain.subarray(0, plain.length / 2)) !== null && "repacked it");
  check("no JPEG file", decodeJpeg(module, convert(module, plain)) !== null && "restored one from pixels");
  // Channels that are thinned out, in a picture of several groups: 272x272, with a patch of one color in each corner.
  const corners = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHi" +
    "gjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCAEQARADASIAAhEBAxEB/8QAGQABAAMBAQAAAAAAAAAA" +
    "AAAAAAIDBQEE/8QAHBABAAICAwEAAAAAAAAAAAAAAAECEjEyUXEh/8QAGgEBAQEBAQEBAAAAAAAAAAAAAAUEAwECBv/EACIRAQAABQMFAQAAAAAAAAAAAAABAwQTMgJRcR" +
    "RBYYHwEv/aAAwDAQACEQMRAD8A8YDMqgAAAAAAAAAAAAAAAE6QTnSCjSYR5TKzOHAA1MgAAAAAAAAAAACYCIvAAAAAAAAAAAAAAAAE6QTnSCjSYR5TKzOHAA1MgAAAAAAA" +
    "AAAACYCIvAAAAAAAAAAAAAAAAE6QTnSCjSYR5TKzOHAA1MgAAAAAAAAAAACYCIvAAAAAAAAAAAAAAAAE6QTnSCjSYR5TKzOHAA1MgAAAAAAAAAAACYCIvAAAAAAAAAAAAA" +
    "AAAE6QTnSCjSYR5TKzOHAA1MgAAAAAAAAAAACYCIvAAAAAAAAAAAAAAAAE6QTnSCjSYR5TKzOHAA1MgAAAAAAAAAAACYCIvAAAAAAAAAAAAAAAAE6QTnSCjSYR5TKzOHAA" +
    "1MgAAAAAAAAAAACYCIvAAAAAAAAAAAAAAAAE6QTnSCjSYR5TKzOHAA1MgAAAAAAAAAAACYCIvAAAAAAAAAAAAAAAAE6QTn7COMt1NM06dEYRin1UvXq1wjph2cHcZMZaL0" +
    "vdmsTNnB3GTGS9L3LEzZwdxkxkvS9yxM2cHcZMZL0vcsTNnB3GTGS9L3LEzZwdxkxkvS9yxM2cHcZMZL0vcsTNlmFujC3S4SX31szaH3tThbowt0uA62ZtD72pwt0YW6XA" +
    "dbM2h97U4W6MLdLgOtmbQ+9qcLdGFulwHWzNofe1OFujC3S4DrZm0PvanC3RhbpcB1szaH3tThbpyfkr1FuU+jVTVGqbGMNTgA2AAAAAAAAAAAAAAAAPQA9fnAAAAAAAAA" +
    "AAABRblPq9RblPrxvocouACoAAAAAAAAAAAAAAAA9AD1+cAAAAAAAAAAAAFFuU+r1FuU+vG+hyi4AKgAAAAAAAAAAAAAAAD0APX5wAAAAAAAAAAAAUW5T6vUW5T68b6HKL" +
    "gAqAAAAAAANt8a9f5c9ev8sQbY+LvhzveGINsLvgveGINsLvgveGINsLvgveGYA7ogAAAAAAAAAAAAotyn1eotyn1430OUXABUAAAAAAG2xG24zezPO7ADi4AAAAAAMwBt" +
    "SwAAAAAAAAAAABRblPq9RblPrxvocouACoAAAAAANtiNtxm9med2AHFwAAAAAAZgDalgAAAAAAAAAAACi3KfV6i3KfXjfQ5RcAFQAAAAAAbbEbbjN7M87sAOLgAAAAAAzA" +
    "G1LAAAAAAAAAAAAFFuU+r1FuU+vG+hyi4AKgAAAAAA22I23Gb2Z53YAcXAAAAAAB/9k=",
    "base64",
  );
  const large = { w: 272, h: 272, channels: 3 };
  for (const [name, file] of [["cjxl", cjxl(corners, "--lossless_jpeg=1")], ["ours", encodeJpeg(module, corners)]]) {
    const { decoded, problem } = djxl(file, large);
    const { rgba } = decodeInWasm(module, file);
    const score = decoded ? psnr({ ...large, channels: 4, pixels: rgba }, Buffer.from(rgba.map((_, i) => decoded[(i >> 2) * 3 + (i & 3)]))) : 0;
    check(`pixels of a 4:2:0 JPEG file repacked by ${name}`, problem ?? (score < 45 && `${score.toFixed(1)} dB`));
  }

  // Numbers that don't fit in 32 bits are no limit, and those below 0 don't become one.
  const still = picture(64, 48).file;
  const [packed, again] = [convert(module, still), encodeJpeg(module, plain)];
  for (const [name, run] of Object.entries({
    convert: (options) => convert(module, still, options),
    decode: (options) => decodeInWasm(module, packed, options),
    decodePart: (options) => decodePart(module, packed, options),
    decodeFrames: (options) => decodeFrames(module, packed, options),
    encodeJpeg: (options) => encodeJpeg(module, plain, options),
    decodeJpeg: (options) => decodeJpeg(module, again, options),
  })) {
    for (const [maxPixels, fits] of [[Infinity, true], [2 ** 32, true], [-1, false]]) {
      let found = false;
      try {
        found = run({ maxPixels }) !== null;
      } catch (error) {
        if (!/maxPixels/.test(error.message)) throw error;
      }
      check(`${name} with maxPixels ${maxPixels}`, found !== fits && (found ? "took it" : "refused it"));
    }
  }
}

// Workers that encode a picture together have to make the file that one does. In the last cases, only the last tile
// has clear pixels, or samples that need 16 bits, which changes how all others are written.
{
  // Moves the tile like posting it does. Every second result is late, so that they come out of order.
  const worker = async (tile) => {
    const file = encodeTile(module, structuredClone(tile, { transfer: [tile.rgba.buffer] }));
    if (tile.width === TILE) await new Promise((done) => setTimeout(done, 20));
    return file;
  };
  const TILE = 1024;
  const pixels = (w, h, Samples, last = []) => {
    const step = Samples === Uint16Array ? 257 : 1;
    const rgba = Samples.from({ length: w * h * 4 }, (_, i) => (i % 4 === 3 ? 255 : (i * 7 + (i >> 9) * 31 + ((i * i) >> 7)) & 255) * step);
    rgba.set(last, rgba.length - last.length);
    return rgba;
  };
  for (const [name, w, h, rgba] of [
    ["one pixel", 1, 1, pixels(1, 1, Uint8Array)],
    ["one tile", 1024, 30, pixels(1024, 30, Uint8ClampedArray)],
    ["four tiles", 1030, 1029, pixels(1030, 1029, Uint8Array)],
    ["nine tiles", 9, 8193, pixels(9, 8193, Uint8Array)],
    ["clear pixels in the last tile", 1030, 40, pixels(1030, 40, Uint8Array, [9])],
    ["16 bits that fit in 8", 1030, 40, pixels(1030, 40, Uint16Array)],
    ["16 bits in the last tile", 1030, 40, pixels(1030, 40, Uint16Array, [1000, 65535])],
    ["16 bits and clear pixels in the last tile", 1030, 40, pixels(1030, 40, Uint16Array, [1000])],
    ["a part of a buffer", 1030, 40, pixels(1030, 41, Uint16Array).subarray(1030 * 4)],
  ]) {
    const file = await encodeTiles(module, rgba, w, h, [worker, worker, worker]);
    check(`${name} in workers`, Buffer.compare(file, encode(module, rgba, w, h, { quality: 100 })) && "a different file");
  }

  // Tiles share an instance, also after one that fails.
  const tile = { rgba: pixels(40, 30, Uint8Array), width: 40, height: 30, alpha: false, whole: false };
  const first = encodeTile(module, tile);
  for (const [name, bad] of [
    ["a tile of the wrong size", { ...tile, width: 41 }],
    ["a tile with a fractional width", { ...tile, width: 40.9 }],
    ["a tile with a width past 32 bits", { ...tile, width: 2 ** 32 + 40 }],
  ]) {
    let refused = false;
    try {
      encodeTile(module, bad);
    } catch {
      refused = true;
    }
    check(name, !refused && "encoded");
  }
  check("the tile after them", Buffer.compare(first, encodeTile(module, tile)) && "a different file");

  // When one fails, the others finish what they have, and get nothing new.
  let [started, finished] = [0, 0];
  const slow = async () => {
    started++;
    await new Promise((done) => setTimeout(done, 50));
    finished++;
    return new Uint8Array(1);
  };
  const broken = async () => {
    throw new Error("broken worker");
  };
  for (const [name, w, workers, reason] of [["a broken worker", 9, [slow, broken, slow], /^broken worker$/], ["no workers", 9, [], /workers is empty/], ["too few pixels", 10, [slow], /four bytes per pixel/]]) {
    let message = "encoded";
    try {
      await encodeTiles(module, pixels(9, 8193, Uint8Array), w, 8193, workers);
    } catch (error) {
      message = error.message;
    }
    check(name, !reason.test(message) && message);
  }
  check("the others of a broken worker", (started !== 2 || finished !== 2) && `${started} started and ${finished} finished`);
}

// The module would take the first three for quality 0, without a word.
{
  const rgba = new Uint8Array(4 * 4 * 4).fill(255);
  for (const [name, run] of Object.entries({
    convert: (quality) => convert(module, picture(8, 8).file, { quality }),
    encode: (quality) => encode(module, rgba, 4, 4, { quality }),
    encodeFrames: (quality) => encodeFrames(module, [{ rgba, milliseconds: 100 }], 4, 4, { quality }),
  })) {
    for (const [quality, fits] of [[NaN, false], [null, false], ["high", false], [-1, false], [101, false], [0, true], [100, true]]) {
      let message = "";
      try {
        run(quality);
      } catch (error) {
        message = error.message;
      }
      check(`${name} with quality ${quality}`, fits ? message : !/quality must be/.test(message) && (message || "took it"));
    }
  }
}

// Files the module's decoder has to refuse, and why.
{
  const good = convert(module, picture(64, 48).file);
  // The rows before the damage are already done when the decoder gets there.
  const late = (h, quality) => convert(module, picture(40, h, { texture: 20 }).file, { quality }).fill(255, -40);
  const cases = [
    ["a PNG file", picture(8, 8).file, {}, /damaged/],
    ["an empty file", Buffer.alloc(0), {}, /damaged/],
    ["half a file", good.subarray(0, good.length / 2), {}, /damaged/],
    ["a file with damage in its last rows", late(600, 90), {}, /damaged/],
    ["a lossless file with damage in its last rows", late(1100, 100), {}, /damaged/],
    ["too many pixels", good, { maxPixels: 64 * 48 - 1 }, /maxPixels/],
  ];
  for (const [name, file, options, reason] of cases) {
    for (const [way, run] of [["in wasm", () => decodeInWasm(module, file, options)], ["by rows", () => joinRows(file, options)]]) {
      let message = "decoded";
      try {
        run();
      } catch (error) {
        message = error.message;
      }
      check(`${name} ${way}`, !reason.test(message) && message);
    }
  }
}

// Files that would take too long have to fail at once. This one has five GIF frames of 4000x4000, without pixels.
{
  const frame = Buffer.from("2c00000000a00fa00f00020000", "hex").subarray(0, 12);
  const bomb = Buffer.concat([Buffer.from("474946383961a00fa00f000000", "hex"), ...Array(5).fill(frame), Buffer.from(";")]);
  const still = picture(64, 48).file;
  for (const [name, file, options] of [["a small file with large frames", bomb, {}], ["an image above maxPixels", still, { maxPixels: 64 * 48 - 1 }]]) {
    let message = "converted";
    try {
      convert(module, file, options);
    } catch (error) {
      message = error.message;
    }
    check(name, !/maxPixels/.test(message) && message);
  }
  check("an image of maxPixels", convert(module, still, { maxPixels: 64 * 48 }).length === 0 && "nothing");
}

rmSync(dir, { recursive: true });
console.log(`${checks - failures} of ${checks} passed`);
process.exitCode = failures ? 1 : 0;

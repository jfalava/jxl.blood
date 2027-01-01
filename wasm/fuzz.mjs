// Damages small files in thousands of ways, and checks that the module refuses or reads each without a crash, soon and
// in little memory. The same seed always makes the same files.
// Usage: node wasm/fuzz.mjs out/jxl.wasm [RUNS, default 6000] [SEED, default 1], with cjxl installed
import { deepStrictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { convert, decode, decodeFrames, decodeJpeg, decodePart, encode, encodeJpeg, probe } from "./convert.mjs";

const [, , wasm, runs = "6000", seed = "1"] = process.argv;
/** The most that one file can take. Undamaged ones take a hundredth of the time, so slow machines are fine. */
const MOST_SECONDS = 5;
const MOST_MEGABYTES = 256;
const small = { maxPixels: 1 << 20 };

let state = Number(seed) * 2654435761 >>> 0 || 1;
/** A whole number below `n`. */
function random(n) {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) % n;
}
const pick = (list) => list[random(list.length)];

function chunk(name, data) {
  const out = Buffer.concat([Buffer.alloc(4), Buffer.from(name), data, Buffer.alloc(4)]);
  out.writeUInt32BE(data.length);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

const numbers = (...values) => Buffer.concat(values.map((v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; }));

/** A PNG file of 40x30 pixels with 256 colors, or with `channels` samples of `bits` bits, and one or more frames. */
function png(channels, bits, frames = 1) {
  const [w, h] = [40, 30];
  const kind = { 1: 3, 3: 2, 4: 6 }[channels];
  const parts = [chunk("IHDR", Buffer.concat([numbers(w, h), Buffer.from([bits, kind, 0, 0, 0])]))];
  if (channels === 1) parts.push(chunk("PLTE", Buffer.from({ length: 768 }, (_, i) => i * 7)), chunk("tRNS", Buffer.from({ length: 256 }, (_, i) => 255 - (i >> 4))));
  if (frames > 1) parts.push(chunk("acTL", numbers(frames, 0)));
  let place = 0;
  for (let frame = 0; frame < frames; frame++) {
    const row = w * channels * bits / 8;
    const rows = Buffer.from({ length: (row + 1) * h }, (_, i) => (i % (row + 1) === 0 ? 0 : 128 + 90 * Math.sin(i / 37 + frame) + (i % 5)));
    if (frames > 1) parts.push(chunk("fcTL", Buffer.concat([numbers(place++, w, h, 0, 0), Buffer.from([0, 1, 0, 20, frame % 3, 1])])));
    parts.push(frame === 0 ? chunk("IDAT", deflateSync(rows)) : chunk("fdAT", Buffer.concat([numbers(place++), deflateSync(rows)])));
  }
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), ...parts, chunk("IEND", Buffer.alloc(0))]);
}

const module = new WebAssembly.Module(readFileSync(wasm));
/** The last instance, whose memory shows how much a call took. */
let last;
WebAssembly.Instance = class extends WebAssembly.Instance {
  constructor(...args) {
    super(...args);
    last = this;
  }
};

// Leave room in a 128 MiB isolate for the canvas, result and JS. A solid canvas also tries exact
// coding, where the constant channels should need no per-pixel tokens. Noise fills the AC streams.
{
  const rgba = new Uint8ClampedArray(2400 * 1600 * 4).fill(255);
  function checkCanvas(kind, limit, decodeLimit, quality = 90, pixels = rgba, width = 2400) {
    const file = encode(module, pixels, width, pixels.length / (4 * width), { quality });
    const mib = last.exports.memory.buffer.byteLength / 2 ** 20;
    if (mib > limit) throw new Error(`Encoding a ${kind} canvas took ${mib} MiB of WebAssembly memory, expected at most ${limit}`);
    const back = decode(module, file).rgba;
    const used = last.exports.memory.buffer.byteLength / 2 ** 20;
    if (used > decodeLimit) throw new Error(`Decoding a ${kind} canvas took ${used} MiB of WebAssembly memory, expected at most ${decodeLimit}`);
    for (let i = 3; i < pixels.length; i += 4) if (back[i] !== pixels[i]) throw new Error(`${kind} canvas changed alpha at pixel ${i >> 2}`);
    return { file, back };
  }
  checkCanvas("solid", 32, 30);
  const saved = state;
  state = 13;
  for (let i = 0; i < rgba.length; i++) if (i % 4 !== 3) rgba[i] = random(256);
  state = saved;
  checkCanvas("noisy", 15, 20);
  // A ramp that shifts each row exercises both directions of progressive alpha reconstruction.
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = (i >> 2) & 255;
  const { file, back } = checkCanvas("transparent noisy", 17, 25);
  // With every pass present the full-sheet preview and the strip decoder must agree, even at joins.
  deepStrictEqual(back, decodePart(module, file).rgba, "Strip and full-sheet colors differ");
  // Random alpha leaves much more compressed data live alongside the color planes.
  state = 13;
  for (let i = 0; i < rgba.length; i++) rgba[i] = random(256);
  state = saved;
  checkCanvas("random RGBA", 20, 27);
  // Almost lossless fills both coefficient passes and keeps a much larger file live during decode.
  checkCanvas("quality-99 random RGBA", 30, 33, 99);

  // The JS canvas alone takes another 31.64 MiB at 4K.
  const gradient = new Uint8ClampedArray(3840 * 2160 * 4);
  for (let y = 0; y < 2160; y++) for (let x = 0; x < 3840; x++) {
    const i = (y * 3840 + x) * 4;
    gradient[i] = x & 255;
    gradient[i + 1] = y & 255;
    gradient[i + 2] = (x + y) & 255;
    gradient[i + 3] = (x + 3 * y) & 255;
  }
  checkCanvas("4K transparent", 17, 33, 90, gradient, 3840);
  // Noise fills both coefficient passes. The encoded JS result takes another 13.2 MiB.
  state = 13;
  for (let i = 0; i < gradient.length; i++) gradient[i] = random(256);
  state = saved;
  checkCanvas("4K random RGBA", 36, 45, 90, gradient, 3840);
  // At Q99 the file and canvas take 55.6 MiB in JS. Neither direction can afford
  // to join the finished sections or rows into another full buffer in Wasm.
  checkCanvas("4K quality-99 random RGBA", 60, 57, 99, gradient, 3840);
  // Shapes on flat ground. The encoder needs the whole picture to find where they repeat, and tries an exact file.
  gradient.fill(255);
  for (let i = 0; i < gradient.length; i += 4) {
    const [x, y] = [((i >> 2) % 3840) % 64, Math.floor((i >> 2) / 3840) % 64];
    if ((x < 12 && y < 36) || (x < 32 && y < 10)) gradient.fill(0, i, i + 3);
  }
  checkCanvas("4K drawn", 72, 36, 90, gradient, 3840);
}

const dir = mkdtempSync(join(tmpdir(), "fuzz-"));
function cjxl(source, ...options) {
  writeFileSync(join(dir, "a"), source);
  const run = spawnSync("cjxl", [join(dir, "a"), join(dir, "a.jxl"), ...options], { encoding: "utf8" });
  if (run.status !== 0) throw run.error ?? new Error(run.stderr);
  return readFileSync(join(dir, "a.jxl"));
}

// Progressive modular channels cross group boundaries and end in unpaired rows and columns.
{
  const [w, h] = [1201, 1001];
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0; i < rgb.length; i++) rgb[i] = 128 + 99 * Math.sin(i * 0.171) + 27 * Math.cos(i / w / 11);
  const source = Buffer.concat([Buffer.from(`P6\n${w} ${h}\n255\n`), rgb]);
  for (const options of [["-d", "0", "-p"], ["-q", "90", "-m", "1"]]) {
    const { rgba } = decode(module, cjxl(source, "-g", "0", ...options));
    const mib = last.exports.memory.buffer.byteLength / 2 ** 20;
    if (mib > 24) throw new Error(`Decoding cjxl ${options.join(" ")} took ${mib} MiB, expected at most 24`);
    if (options.includes("-p")) deepStrictEqual(Buffer.from(rgba.filter((_, i) => i % 4 !== 3)), rgb);
  }
}

const pngs = [png(3, 8), png(4, 8), png(4, 16), png(1, 8), png(4, 8, 3), png(1, 8, 3), png(4, 16, 3)];
/** A red picture of 3x1 pixels where a blue one blinks. */
const gif = Buffer.from(
  "R0lGODlhAwABAIAAAP8AAAAA/yH/C05FVFNDQVBFMi4wAwECAAAsAAAAAAMAAQAAAgKECwAh+QQIBQAAACwBAAAAAQABAAACAkwBACH5BAQGAAAALAIAAAABAAEAAAICTAEAOw==",
  "base64",
);
/** 24x16 pixels in progressive scans, with half the color samples. */
const jpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT0" +
  "9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wgARCAAQABgDASEAAhEBAxEB/8QAFwABAQEBAAAAAAAAAAAAAAAABAADBf/EABgBAAMBAQAAAAAAAAAAAAAAAAED" +
  "BQIG/9oADAMBAAIQAxAAAAHiqO0QpbIXzqJVT//EABcQAAMBAAAAAAAAAAAAAAAAAAABAwL/2gAIAQEAAQUCzMUhTMTFMUz/xAAXEQEBAQEAAAAAAAAAAAAAAAADAAIh/9oACAEDAQE/ASWwvIUsJy" +
  "//xAAaEQADAAMBAAAAAAAAAAAAAAAAAQIREiJC/9oACAECAQE/AYlUss1nzIq5RVzno//EABYQAAMAAAAAAAAAAAAAAAAAABAgMf/aAAgBAQAGPwIRP//EABoQAAICAwAAAAAAAAAAAAAAAAABEUEh" +
  "UWH/2gAIAQEAAT8h4irF1IwTBc0bEf/aAAwDAQACAAMAAAAQ4/7/xAAYEQADAQEAAAAAAAAAAAAAAAAAARExIf/aAAgBAwEBPxCUGaZ0GZP/xAAfEQEAAgIABwAAAAAAAAAAAAABADERQSFRYYGxwf" +
  "D/2gAIAQIBAT8Q0gijYc69P2oONq3wSki9XHYzngT/xAAaEAADAQEBAQAAAAAAAAAAAAAAAREhMUGB/9oACAEBAAE/EKQLKpEes+BKphF5c3xG3TOLEj//2Q==",
  "base64",
);

/** Reads a file with all functions that take one of its kind. */
const readers = {
  jxl: [(b) => decode(module, b, small), (b) => decode(module, b, { ...small, bits: 16 }), (b) => decodePart(module, b, small), (b) => decodeFrames(module, b, small), (b) => decodeJpeg(module, b, small), (b) => probe(module, b)],
  jpeg: [(b) => encodeJpeg(module, b, small), (b) => convert(module, b, { ...small, maxBytes: 1 << 22 })],
  image: [(b) => convert(module, b, { ...small, maxBytes: 1 << 22 }), (b) => convert(module, b, { ...small, maxBytes: 1 << 22, quality: 100, maxSide: 20 })],
};
const files = [
  ...pngs.map((file) => ["image", file]),
  ["image", gif],
  ["jpeg", jpeg],
  ["jpeg", jpeg],
  ...pngs.flatMap((file) => [90, 100].map((quality) => ["jxl", convert(module, file, { quality })])),
  ["jxl", encodeJpeg(module, jpeg)],
  ["jxl", cjxl(jpeg, "--lossless_jpeg=1")],
  ...[["-d", "1", "-p"], ["-d", "0", "-R", "1"], ["-d", "3", "--resampling=2"], ["-d", "2", "--photon_noise_iso=3200"], ["-d", "1", "-m", "1"], ["-d", "1", "--container=1"]].map((options) => ["jxl", cjxl(pngs[1], ...options)]),
];

/** Where the parts of a file start, such as the chunks of a PNG file and the markers of a JPEG file. */
function parts(file) {
  const out = [];
  if (file.subarray(0, 4).equals(pngs[0].subarray(0, 4))) {
    for (let at = 8; at + 12 <= file.length; at += 12 + file.readUInt32BE(at)) out.push(at);
  } else {
    for (let at = 2; at + 1 < file.length; at++) if (file[at] === 0xff && file[at + 1] >= 0xc0) out.push(at);
  }
  return out;
}

/** Files hold a checksum of each PNG chunk, and damage that breaks one wouldn't get far. */
function mend(file) {
  if (!file.subarray(0, 4).equals(pngs[0].subarray(0, 4))) return file;
  for (const at of parts(file)) {
    const end = at + 8 + file.readUInt32BE(at);
    if (end + 4 <= file.length) file.writeUInt32BE(crc32(file.subarray(at + 4, end)), end);
  }
  return file;
}

function damaged(file) {
  let out = Buffer.from(file);
  if (random(4) === 0) {
    // Some parts many times, which takes the longest.
    const starts = parts(out);
    if (starts.length > 1) {
      const i = random(starts.length - 1);
      const [from, to] = [starts[i], starts[Math.min(i + 1 + random(3), starts.length - 1)]];
      out = Buffer.concat([out.subarray(0, to), ...Array(pick([1, 10, 1000, 20_000])).fill(out.subarray(from, to)), out.subarray(to)]).subarray(0, 1 << 20);
    }
    if (random(2)) return mend(out);
  }
  if (random(6) === 0) out = out.subarray(0, 1 + random(out.length));
  // Mostly in the headers.
  const reach = Math.min(pick([64, 256, out.length]), out.length);
  for (let n = 1 + random(4); n > 0; n--) {
    const at = random(reach);
    out[at] = pick([out[at] ^ (1 << random(8)), random(256), 0, 255]);
  }
  return mend(out);
}

const counts = { read: 0, refused: 0, failed: 0 };
let [slowest, largest] = [0, 0];
for (let n = 0; n < Number(runs); n++) {
  const [kind, source] = pick(files);
  const file = damaged(source);
  const way = random(readers[kind].length);
  const began = performance.now();
  let problem;
  try {
    readers[kind][way](file);
    counts.read++;
  } catch (error) {
    if (error.message.startsWith("jxl:")) counts.refused++;
    else problem = `${error}`;
  }
  const seconds = (performance.now() - began) / 1000;
  const megabytes = last.exports.memory.buffer.byteLength / 2 ** 20;
  slowest = Math.max(slowest, seconds);
  largest = Math.max(largest, megabytes);
  if (seconds > MOST_SECONDS) problem ??= `took ${seconds.toFixed(1)} s`;
  if (megabytes > MOST_MEGABYTES) problem ??= `took ${megabytes.toFixed(0)} MB`;
  if (problem) {
    counts.failed++;
    const name = join(tmpdir(), `fuzz-${seed}-${n}.${kind}`);
    writeFileSync(name, file);
    console.log(`FAILED ${problem}: ${readers[kind][way].toString().slice(7)} of ${name}, ${file.length} bytes`);
    if (counts.failed === 5) break;
  }
}
rmSync(dir, { recursive: true });
console.log(`${counts.read} read, ${counts.refused} refused, ${counts.failed} failed. The slowest took ${slowest.toFixed(1)} s, and the largest ${largest.toFixed(0)} MB.`);
process.exitCode = counts.failed ? 1 : 0;

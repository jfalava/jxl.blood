// Encodes generated images with the built module and decodes them with libjxl's `djxl`.
// Usage: node wasm/check.mjs out/jxl.wasm
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { convert } from "./convert.mjs";

// Around the edges of a block (8), chroma tile (64), group (256) and DC group (2048).
const SIZES = [[1, 1], [1, 9], [9, 1], [16, 16], [63, 65], [65, 63], [256, 256], [257, 255], [255, 257], [513, 300], [2048, 40], [2049, 40], [40, 2049]];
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

function png(w, h, channels, pixels) {
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, channels === 4 ? 6 : 2, 0, 0, 0]);
  header.writeUInt32BE(w);
  header.writeUInt32BE(h, 4);
  const row = w * channels;
  const rows = Buffer.alloc((row + 1) * h);
  for (let y = 0; y < h; y++) pixels.copy(rows, y * (row + 1) + 1, y * row, (y + 1) * row);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const dir = mkdtempSync(join(tmpdir(), "jxl-"));
const module = new WebAssembly.Module(readFileSync(process.argv[2]));

/** Pixels `djxl` decodes from a file for a picture, or why it can't. */
function decode(file, { w, h, channels }, ...options) {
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
      const { decoded, problem } = decode(convert(module, source.file, { quality }), source);
      const score = decoded ? psnr(source, decoded) : 0;
      const alphaKept = !clear || (decoded && psnr(source, decoded, { c0: 3, c1: 4 }) === Infinity);
      check(
        `${w}x${h}${clear ? " with alpha" : ""} quality ${quality}`,
        problem ?? (score < floor ? `${score.toFixed(1)} dB, expected ${floor}` : !alphaKept && "alpha changed"),
      );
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

rmSync(dir, { recursive: true });
console.log(`${checks - failures} of ${checks} passed`);
process.exitCode = failures ? 1 : 0;

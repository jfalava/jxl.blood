// Encodes generated images with the built module and decodes them with libjxl's `djxl`.
// Usage: node wasm/check.mjs out/jxl.wasm
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convert } from "./convert.mjs";

// Around the edges of a block (8), chroma tile (64), group (256) and DC group (2048).
const SIZES = [[1, 1], [1, 9], [9, 1], [16, 16], [63, 65], [65, 63], [256, 256], [257, 255], [255, 257], [513, 300], [2048, 40], [2049, 40], [40, 2049]];
// Each quality with the lowest PSNR to accept, about 1 dB under what libjxl-tiny's C++ encoder
// scores on the hardest of these pictures (16x16, mostly a hard blue edge).
const QUALITIES = [[100, 35], [90, 26], [50, 23], [0, 17]];

// Lowest PSNR to accept for any tile of the cut file. A one-pass file leaves some at 21.9 dB.
const PARTIAL_FLOOR = 25;

/** Smooth color waves with a hard-edged disc, as a PPM file. `texture` adds fine detail everywhere. */
function picture(w, h, texture = 0) {
  const header = Buffer.from(`P6\n${w} ${h}\n255\n`);
  const pixels = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const disc = (x - w / 2) ** 2 + (y - h / 2) ** 2 < (Math.min(w, h) / 3) ** 2;
      const rgb = [128 + 90 * Math.sin(x / 23), 128 + 90 * Math.sin(y / 31), disc ? 200 : 90];
      const detail = texture * Math.sin(x * 1.1) * Math.sin(y * 0.9);
      for (let c = 0; c < 3; c++) pixels[(y * w + x) * 3 + c] = Math.max(0, Math.min(255, rgb[c] + detail));
    }
  }
  return { file: Buffer.concat([header, pixels]), pixels, header };
}

const dir = mkdtempSync(join(tmpdir(), "jxl-"));
const module = new WebAssembly.Module(readFileSync(process.argv[2]));

/** Pixels `djxl` decodes from a file for a picture, or why it can't. */
function decode(file, { header, pixels }, ...options) {
  writeFileSync(join(dir, "a.jxl"), file);
  const run = spawnSync("djxl", [join(dir, "a.jxl"), join(dir, "a.ppm"), ...options], { encoding: "utf8" });
  if (run.error) throw run.error;
  if (run.status !== 0) return { problem: `djxl refused it: ${run.stderr}` };
  const decoded = readFileSync(join(dir, "a.ppm"));
  if (!decoded.subarray(0, header.length).equals(header) || decoded.length !== header.length + pixels.length) return { problem: "wrong size" };
  return { decoded: decoded.subarray(header.length) };
}

/** PSNR of the rectangle from `x0`, `y0` to `x1`, `y1` in pictures `w` pixels wide. */
function psnr(a, b, w, x0, y0, x1, y1) {
  let error = 0;
  for (let y = y0; y < y1; y++) {
    for (let i = (y * w + x0) * 3; i < (y * w + x1) * 3; i++) error += (a[i] - b[i]) ** 2;
  }
  return 10 * Math.log10(65025 / (error / ((x1 - x0) * (y1 - y0) * 3) + 1e-9));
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
  const source = picture(w, h);
  for (const [quality, floor] of QUALITIES) {
    const { decoded, problem } = decode(convert(module, source.file, { quality }), source);
    const score = decoded ? psnr(source.pixels, decoded, w, 0, 0, w, h) : 0;
    check(`${w}x${h} quality ${quality}`, problem ?? (score < floor && `${score.toFixed(1)} dB, expected ${floor}`));
  }
}

// Cut short, a file still shows every 256x256 tile with its detail, not only the first ones.
{
  const [w, h] = [1024, 768];
  const source = picture(w, h, 40);
  const file = convert(module, source.file);
  const { decoded, problem } = decode(file.subarray(0, file.length * 0.7), source, "--allow_partial_files");
  let worst = Infinity;
  for (let y = 0; decoded && y < h; y += 256) {
    for (let x = 0; x < w; x += 256) worst = Math.min(worst, psnr(source.pixels, decoded, w, x, y, x + 256, y + 256));
  }
  check("70% of a file", problem ?? (worst < PARTIAL_FLOOR && `worst tile ${worst.toFixed(1)} dB, expected ${PARTIAL_FLOOR}`));
}

rmSync(dir, { recursive: true });
console.log(`${checks - failures} of ${checks} passed`);
process.exitCode = failures ? 1 : 0;

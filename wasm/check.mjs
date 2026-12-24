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

/** Smooth color waves with a hard-edged disc, as a PPM file. */
function picture(w, h) {
  const header = Buffer.from(`P6\n${w} ${h}\n255\n`);
  const pixels = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const disc = (x - w / 2) ** 2 + (y - h / 2) ** 2 < (Math.min(w, h) / 3) ** 2;
      const rgb = [128 + 90 * Math.sin(x / 23), 128 + 90 * Math.sin(y / 31), disc ? 200 : 90];
      for (let c = 0; c < 3; c++) pixels[(y * w + x) * 3 + c] = rgb[c];
    }
  }
  return { file: Buffer.concat([header, pixels]), pixels, header };
}

const dir = mkdtempSync(join(tmpdir(), "jxl-"));
const module = new WebAssembly.Module(readFileSync(process.argv[2]));
let failures = 0;
for (const [w, h] of SIZES) {
  const { file, pixels, header } = picture(w, h);
  for (const [quality, floor] of QUALITIES) {
    writeFileSync(join(dir, "a.jxl"), convert(module, file, { quality }));
    const run = spawnSync("djxl", [join(dir, "a.jxl"), join(dir, "a.ppm")], { encoding: "utf8" });
    if (run.error) throw run.error;
    let result = `djxl refused it: ${run.stderr}`;
    let ok = false;
    if (run.status === 0) {
      const decoded = readFileSync(join(dir, "a.ppm"));
      ok = decoded.subarray(0, header.length).equals(header) && decoded.length === file.length;
      let error = 0;
      if (ok) for (let i = 0; i < pixels.length; i++) error += (pixels[i] - decoded[header.length + i]) ** 2;
      const psnr = 10 * Math.log10(65025 / (error / pixels.length + 1e-9));
      result = ok ? `${psnr.toFixed(1)} dB, expected ${floor}` : "wrong size";
      ok &&= psnr >= floor;
    }
    if (!ok) {
      failures++;
      console.error(`${w}x${h} quality ${quality}: ${result}`);
    }
  }
}
rmSync(dir, { recursive: true });
console.log(`${SIZES.length * QUALITIES.length - failures} of ${SIZES.length * QUALITIES.length} passed`);
process.exitCode = failures ? 1 : 0;

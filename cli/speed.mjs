// Compares how many instructions two builds of the command-line tool take for the same work, and fails if the
// newer one takes many more. Unlike times, these counts hardly depend on the machine or on what else it runs. They
// don't show slower memory access.
// Usage: node cli/speed.mjs OLD_BJXL NEW_BJXL, with Valgrind installed
// With `--times` after them, it shows how long both take on one core and on all instead, and never fails. That also
// tells whether the same instructions take longer, or threads wait for each other. Nothing else should run then. The
// same build gets results up to 3% apart on one core, and up to 10% on all.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { crc32, deflateSync } from "node:zlib";

/** How many times the instructions of the old build the new one can take. */
const LIMIT = 1.1;
/**
 * Higher limits for work that got slower on purpose, by its name below, such as `{ "encode a photo": 1.3 }`. Say why,
 * and remove it after the next release, which later builds are compared with.
 */
const ACCEPTED = {};

const u32 = (...values) => {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => out.writeUInt32BE(v, i * 4));
  return out;
};

function chunk(name, data) {
  const body = Buffer.concat([Buffer.from(name), data]);
  return Buffer.concat([u32(data.length), body, u32(crc32(body))]);
}

/** A PNG file with alpha whose frames have the colors `sample(x, y, frame)`. */
function png(w, h, sample, frames = 1) {
  const parts = [chunk("IHDR", Buffer.concat([u32(w, h), Buffer.from([8, 6, 0, 0, 0])]))];
  if (frames > 1) parts.push(chunk("acTL", u32(frames, 0)));
  let place = 0;
  for (let frame = 0; frame < frames; frame++) {
    const rows = Buffer.alloc((w * 4 + 1) * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) rows.set(sample(x, y, frame), y * (w * 4 + 1) + 1 + x * 4);
    }
    const data = deflateSync(rows);
    if (frames > 1) parts.push(chunk("fcTL", Buffer.concat([u32(place++, w, h, 0, 0), Buffer.from([0, 1, 0, 20, 0, 0])])));
    parts.push(frame === 0 ? chunk("IDAT", data) : chunk("fdAT", Buffer.concat([u32(place++), data])));
  }
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), ...parts, chunk("IEND", Buffer.alloc(0))]);
}

/** A number from 0 to 1 that looks random, but is always the same for a place. */
function noise(x, y) {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 2 ** 32;
}

const byte = (v) => Math.max(0, Math.min(255, Math.round(v)));
/** Soft shapes, edges and grain. */
const photo = (x, y) => {
  const light = 120 + 70 * Math.sin(x / 41 + Math.sin(y / 29)) + (Math.hypot(x - 300, y - 200) < 110 ? 40 : 0) + 14 * noise(x, y);
  return [byte(light), byte(light * 0.8 + 20 * Math.sin(y / 53)), byte(light * 0.6 + 30), 255];
};
/** Rows of letters, of which there are 24, on white. */
const page = (x, y) => {
  const letter = Math.floor(noise(x >> 3, y >> 4) * 32);
  const ink = letter < 24 && (y & 15) < 11 && (x & 7) < 7 && noise(letter * 8 + (x & 7) >> 1, 99 + ((y & 15) >> 1)) > 0.5;
  return ink ? [20, 20, 30, 255] : [255, 255, 255, 255];
};
/** Shades of one color with grain, which have few colors but hardly any repeats. */
const drawing = (x, y) => {
  const [light] = photo(x, y);
  return [light, byte(light * 0.8), byte(light * 0.6 + 30), 255];
};
const disc = (x, y) => [...photo(x, y).slice(0, 3), byte((200 - Math.hypot(x - 320, y - 240)) * 20)];
/** A blank screen where a small box moves. */
const screen = (x, y, frame) => (x >> 4 === frame && y >> 4 === 3 ? [200, 30, 30, 255] : [250, 250, 250, 255]);

const PICTURES = {
  "a photo": [png(640, 480, photo), "90"],
  "a photo, lossless": [png(400, 300, photo), "100"],
  "a page of text": [png(640, 480, page), "90"],
  "a page of text, lossless": [png(640, 480, page), "100"],
  "a shaded drawing": [png(640, 480, drawing), "90"],
  "a shaded drawing, lossless": [png(640, 480, drawing), "100"],
  "a transparent picture": [png(640, 480, disc), "90"],
  "a picture of one color": [png(1024, 1024, () => [40, 90, 160, 255]), "90"],
  "a gradient": [png(640, 480, (x, y) => [byte(x / 4), byte((x + y) / 6), byte(90 + y / 8), 255]), "90"],
  "an animation": [png(400, 300, screen, 20), "90"],
};

const dir = mkdtempSync(join(tmpdir(), "speed-"));
const run = promisify(execFile);

/** How many instructions a build takes to turn one file into another. */
async function count(build, ...files) {
  const { stderr } = await run("valgrind", ["--tool=cachegrind", "--cache-sim=no", "--cachegrind-out-file=/dev/null", build, ...files]);
  return Number(stderr.match(/I\s+refs:\s+([\d,]+)/)[1].replaceAll(",", ""));
}

const builds = process.argv.slice(2, 4);

/** How often each build does the same work for `showTimes`. */
const ROUNDS = 7;

async function showTimes() {
  const [source, made] = [join(dir, "a.png"), join(dir, "made")];
  // Several groups in both directions, also in the lossless file, where they have 1024 pixels on a side.
  writeFileSync(source, png(2400, 1600, photo));
  for (const quality of ["90", "100"]) await run(builds[0], [source, join(dir, `${quality}.jxl`), quality]);
  for (const [name, ...files] of [
    ["encode a large photo", source, `${made}.jxl`, "90"],
    ["decode a large photo", join(dir, "90.jxl"), `${made}.png`],
    ["decode a large photo, lossless", join(dir, "100.jxl"), `${made}.png`],
  ]) {
    for (const cores of [1, availableParallelism()]) {
      const fastest = [Infinity, Infinity];
      for (let i = 0; i < ROUNDS * 2; i++) {
        // In turns, so that neither gains from being second. Other programs only ever make a run slower.
        const k = (i + (i >> 1)) % 2;
        const began = performance.now();
        await run("taskset", ["-c", `0-${cores - 1}`, builds[k], ...files]);
        fastest[k] = Math.min(fastest[k], performance.now() - began);
      }
      const [old, now] = fastest;
      console.log(`       ${name}: ${(now / 1000).toFixed(2)} s on ${cores} ${cores === 1 ? "core" : "cores"}, ${(now / old).toFixed(2)} times the old build's`);
    }
  }
}

const results = [];
const jobs = Object.entries(PICTURES).map(([name, [file, quality]], i) => async () => {
  const [source, packed] = [join(dir, `${i}.png`), join(dir, `${i}.jxl`)];
  writeFileSync(source, file);
  const encoded = [];
  for (const [k, build] of builds.entries()) encoded.push(await count(build, source, `${packed.slice(0, -4)}-${k}.jxl`, quality));
  results.push([`encode ${name}`, ...encoded]);
  // Both open the file of the old build, so that only the decoder differs.
  const decoded = [];
  for (const [k, build] of builds.entries()) decoded.push(await count(build, `${packed.slice(0, -4)}-0.jxl`, join(dir, `${i}-${k}.png`)));
  results.push([`decode ${name}`, ...decoded]);
});

try {
  if (process.argv[4] === "--times") await showTimes();
  else await Promise.all(Array.from({ length: availableParallelism() }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) await job();
  }));
} finally {
  rmSync(dir, { recursive: true });
}
for (const [name, old, now] of results.sort()) {
  const limit = ACCEPTED[name] ?? LIMIT;
  const slow = now > old * limit;
  if (slow) process.exitCode = 1;
  console.log(`${slow ? "SLOWER " : "       "}${name}: ${(now / 1e6).toFixed(0)} million instructions, ${(now / old).toFixed(2)} times the old build's`);
}
if (process.exitCode) console.log(`\nThe limit is ${LIMIT} times. If the work is worth it, add it to ACCEPTED in cli/speed.mjs.`);

// Compares this repository's module with that of another tree, each through its own `convert.mjs`: the files they make,
// the pixels they decode, how they refuse damaged files, and how much memory that takes. All of it has to stay the same
// after an upgrade of Blood. After other changes, this shows what they changed.
// Usage: node wasm/same.mjs OTHER_TREE [RUNS, default 100] [FILES], with cjxl installed and out/jxl.wasm in both trees
// Each run makes the same random picture every time. FILES are more pictures to convert, or .jxl files to decode.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isMainThread, parentPort, threadId, Worker, workerData } from "node:worker_threads";

/** How many times the memory of the other build a call can take. */
const LIMIT = 1.05;

/** Settings of `cjxl` that bring in other ways to store a picture. Each file gets some of them. */
const EXACT = [["-g", "0"], ["-g", "3"], ["-R", "1"], ["-p"], ["-C", "17"], ["-P", "13"], ["--modular_palette_colors=0"], ["--modular_lossy_palette", "--modular_palette_colors=0"], ["--container=1"]];
const LOSSY = [["-p"], ["-m", "1"], ["--patches=1"], ["--dots=1"], ["--epf=3"], ["--gaborish=0"], ["--resampling=2"], ["--ec_resampling=2"], ["--photon_noise_iso=1600"], ["--progressive_dc=1"], ["--group_order=1"]];

if (isMainThread) {
  const [tree, runs = "100", ...files] = process.argv.slice(2);
  const jobs = [...files, ...Array(Number(runs)).keys()];
  const count = jobs.length;
  const dir = mkdtempSync(join(tmpdir(), "same-"));
  const problems = [];
  let calls = 0;
  const times = [0, 0];
  try {
    await Promise.all(Array.from({ length: availableParallelism() }, () => new Promise((done, failed) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { tree: resolve(tree), dir } });
      worker.on("error", failed);
      worker.on("exit", done);
      worker.on("message", (found) => {
        problems.push(...found.problems);
        calls += found.calls;
        found.times.forEach((time, i) => (times[i] += time));
        worker.postMessage(jobs.shift());
      });
      worker.postMessage(jobs.shift());
    })));
  } finally {
    rmSync(dir, { recursive: true });
  }
  for (const problem of problems.slice(0, 20)) console.log(problem);
  console.log(`${calls} calls for ${count} pictures: ${problems.length} differ. This build took ${(times[1] / times[0]).toFixed(2)} times as long.`);
  process.exitCode = problems.length ? 1 : 0;
} else {
  /** The last instance, whose memory shows how much a call took. */
  let last;
  WebAssembly.Instance = class extends WebAssembly.Instance {
    constructor(...args) {
      super(...args);
      last = this;
    }
  };
  const load = async (tree) => ({ ...(await import(join(tree, "wasm/convert.mjs"))), module: new WebAssembly.Module(readFileSync(join(tree, "out/jxl.wasm"))) });
  const builds = [await load(workerData.tree), await load(fileURLToPath(new URL("..", import.meta.url)))];
  let found;

  /** What `run` returns with this build, after checking that the other one does the same. */
  function both(name, run) {
    const results = [];
    const memory = [];
    // In turns, so that neither gains from being second.
    for (const i of found.calls++ % 2 ? [1, 0] : [0, 1]) {
      const began = performance.now();
      try {
        results[i] = run(builds[i], builds[i].module);
      } catch (error) {
        results[i] = error.message;
      }
      found.times[i] += performance.now() - began;
      memory[i] = last.exports.memory.buffer.byteLength / 2 ** 20;
    }
    const about = (result) => (typeof result === "string" ? `"${result}"` : result === null ? "nothing" : "a result");
    if (!isDeepStrictEqual(results[0], results[1])) found.problems.push(`${name}: ${results.map(about).join(", now ")} that differs`);
    if (memory[1] > memory[0] * LIMIT) found.problems.push(`${name}: took ${memory[0].toFixed(1)} MiB, now ${memory[1].toFixed(1)}`);
    return results[1];
  }

  function compareFile(path) {
    const file = readFileSync(path);
    if (path.endsWith(".jxl")) {
      for (const bits of [8, 16]) both(`${path} with ${bits} bits`, (build, module) => build.decode(module, file, { bits }));
      both(`frames of ${path}`, (build, module) => build.decodeFrames(module, file));
      return;
    }
    for (const quality of [0, 50, 90, 99, 100]) {
      const made = both(`${path} at quality ${quality}`, (build, module) => build.convert(module, file, { quality }));
      if (typeof made !== "string") both(`${path} at quality ${quality}, decoded`, (build, module) => build.decode(module, made));
    }
  }

  function compareRandom(seed) {
    let state = Math.imul(seed + 1, 2654435761) >>> 0;
    /** A whole number below `n`. */
    const random = (n) => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) % n;
    };
    const pick = (list) => list[random(list.length)];
    const some = (list) => list.filter(() => random(4) === 0).flat();

    // Around the edges of blocks and groups, or anything else.
    const side = () => Math.max(1, pick([random(40), 100 + random(500), 128, 256, 512, 1024, 1280]) + pick([-8, -1, 0, 1, 8]));
    let [w, h] = [side(), side()];
    while (w * h > 900_000) w >>= 1;
    const [deep, clear] = [random(4) === 0, random(2) === 0];
    const [cell, many] = [pick([24, 40, 64]), 2 + random(300)];
    const page = (x, y) => ((x % cell < 6 && y % cell < 18) || (x % cell < 15 && y % cell < 4) ? [20, 20, 30] : [250, 250, 250]);
    const waves = (x, y) => [128 + 100 * Math.sin(x / 17 + y / 31), 128 + 90 * Math.sin(y / 13), (x + y) & 255];
    const scenes = {
      page,
      waves,
      mix: (x, y) => (x < w / 2 ? waves : page)(x, y),
      flat: () => [200, 30, 90],
      noise: () => [random(256), random(256), random(256)],
      few: (x, y) => [37, 11, 1].map((step) => (((x * 7 + y * 3) % many) * step) & 255),
    };
    const covers = {
      ramp: (x, y) => (x + 3 * y) & 255,
      steps: (x, y) => (((x >> 5) + (y >> 4)) % 5) * 63,
      noise: () => random(256),
      soft: (x, y) => Math.max(0, Math.min(255, (Math.min(w, h) * 0.4 - Math.hypot(x - w / 2, y - h / 2)) * 6)),
    };
    const [scene, cover] = [pick(Object.keys(scenes)), pick(Object.keys(covers))];
    const top = deep ? 65535 : 255;
    const rgba = new (deep ? Uint16Array : Uint8Array)(w * h * 4);
    for (let y = 0, at = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        for (const v of scenes[scene](x, y)) rgba[at++] = Math.round((v * top) / 255);
        rgba[at++] = clear ? Math.round((covers[cover](x, y) * top) / 255) : top;
      }
    }
    const name = `run ${seed}, ${w}x${h} ${scene}${clear ? ` with ${cover}` : ""}${deep ? " in 16 bits" : ""}`;

    const quality = pick([0, 50, 90, 99, 100]);
    let file = both(`${name} at quality ${quality}`, (build, module) => build.encode(module, rgba, w, h, { quality }));
    let way = `quality ${quality}`;
    // Most files come from `cjxl`, as those have more of the format in them.
    if (random(3) > 0) {
      const options = random(2) ? ["-d", "0", ...some(EXACT)] : ["-d", pick(["0.3", "1", "3"]), ...some(LOSSY)];
      way = `cjxl ${options.join(" ")}`;
      const [source, target] = ["pam", "jxl"].map((end) => join(workerData.dir, `${threadId}.${end}`));
      const samples = clear ? rgba : rgba.filter((_, i) => i % 4 < 3);
      const pixels = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
      if (deep) pixels.swap16();
      writeFileSync(source, Buffer.concat([Buffer.from(`P7\nWIDTH ${w}\nHEIGHT ${h}\nDEPTH ${clear ? 4 : 3}\nMAXVAL ${top}\nTUPLTYPE ${clear ? "RGB_ALPHA" : "RGB"}\nENDHDR\n`), pixels]));
      const run = spawnSync("cjxl", [source, target, "-e", pick(["1", "3", "5"]), ...options], { encoding: "utf8" });
      if (run.error) throw run.error;
      // It refuses some settings together.
      if (run.status !== 0) return;
      file = readFileSync(target);
    }
    for (const bits of [8, 16]) both(`${name}, ${way}, decoded with ${bits} bits`, (build, module) => build.decode(module, file, { bits }));
    const cut = file.subarray(0, 1 + random(file.length));
    both(`${name}, ${way}, first ${cut.length} bytes`, (build, module) => build.decodePart(module, cut));
    for (let n = 0; n < 3; n++) {
      const damaged = Uint8Array.from(file);
      for (let i = 1 + random(3); i > 0; i--) damaged[random(damaged.length)] = random(256);
      both(`${name}, ${way}, damaged ${n}`, (build, module) => build.decode(module, damaged, { maxPixels: 1 << 21 }));
    }
  }

  parentPort.on("message", (job) => {
    if (job === undefined) return parentPort.close();
    found = { calls: 0, times: [0, 0], problems: [] };
    if (typeof job === "string") compareFile(job);
    else compareRandom(job);
    parentPort.postMessage(found);
  });
}

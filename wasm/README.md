# @jfalava/jxl

A JPEG XL encoder and decoder in one WebAssembly module of 0.9 MB after gzip, with no dependencies.
It runs in browsers, Workers, Node, and Bun, on one thread with no `SharedArrayBuffer`.
Written in [Blood](https://blood-lang.org), which is pre-alpha, and so is this.

Compile the module once and pass it to each call. Calls block until they finish, so in a browser run them in a worker. With Vite:

```js
import { encode } from "@jfalava/jxl";
import wasmUrl from "@jfalava/jxl/jxl.wasm?url";

const module = await WebAssembly.compileStreaming(fetch(wasmUrl));
const { width, height } = canvas;
const rows = (y, count) => context.getImageData(0, y, width, count).data;
const file = encode(module, rows, width, height, { quality: 90 }); // 100 is lossless
```

In Node or Bun:

```js
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { convert } from "@jfalava/jxl";

const module = new WebAssembly.Module(
  readFileSync(fileURLToPath(import.meta.resolve("@jfalava/jxl/jxl.wasm"))),
);
writeFileSync("photo.jxl", convert(module, readFileSync("photo.jpg"), { quality: 90, maxSide: 1920 }));
```

In Cloudflare Workers, import the module directly (Workers cannot compile WebAssembly at runtime):

```js
import { convert } from "@jfalava/jxl";
import module from "@jfalava/jxl/jxl.wasm";

export default {
  async fetch(request) {
    const size = Number(request.headers.get("content-length") ?? Infinity);
    if (size > 10_000_000) return new Response("Too large", { status: 413 });
    const photo = new Uint8Array(await request.arrayBuffer());
    try {
      const file = convert(module, photo, { quality: 90, maxPixels: 4_000_000, maxBytes: 4_000_000 });
      return new Response(file, { headers: { "content-type": "image/jxl" } });
    } catch (error) {
      return new Response(String(error), { status: 422 });
    }
  },
};
```

`encode` calls `rows` for up to 264 rows at a time, so the pixels of the whole canvas never have to be in memory at
once. It reads each part up to four times and needs the same pixels each time. The file is the same as with all pixels
in one array, which `encode` also takes: a `Uint8Array`, a `Uint8ClampedArray`, or a `Uint16Array` for 16 bits per
sample.

`decode` returns `{ rgba, width, height, icc, animated, sourceBits }`. A canvas ignores `icc`, so colors outside sRGB
look off there. Pass `{ bits: 16 }` for a `Uint16Array`, which HDR pictures need. Of an animation, `decode` returns
the first frame and sets `animated`; `decodeFrames` returns `{ width, height, icc, loops, frames }` with all frames
held in memory (64 megapixels across all frames by default unless you raise `maxPixels`), and `encodeFrames` encodes
frames back (8 or 16 bits).

`decodePart` decodes a partly loaded file and returns `null` when there are not enough bytes yet; each call decodes
from the start, so leave time between calls on fast connections. `encodeJpeg` repacks a JPEG file without loss
(keeping all metadata, unlike `convert`) and `decodeJpeg` restores it byte for byte; both return `null` when the file
cannot be repacked or was not made from a JPEG without loss.

For files you do not trust, keep file-size and `maxPixels` limits, because time and memory grow with pixel count. A
Workers isolate shares 128 MB across WebAssembly, JavaScript, and all its requests. `convert` and `encode` check
`maxBytes` against the finished file rather than reserving that space up front, so lowering it does not cap peak
encoding memory. Converting a 2400x1600 JPEG took 0.5 to 0.7 s of CPU time on a 2.6 GHz Xeon, and 3840x2160 about
1 s, far above the 10 ms Workers Free plan limit.

## Functions

| Function | What it does |
| --- | --- |
| `encode` | Pixels to JPEG XL, all at once or by rows, with 8 or 16 bits per sample |
| `encodeTiles`, `encodeTile` | Pixels to lossless JPEG XL, in several workers |
| `encodeFrames` | Frames to an animation |
| `convert` | A JPEG, PNG, WebP, GIF, BMP, QOI or PPM file to JPEG XL |
| `probe` | The size of a JPEG XL picture, from the first bytes of a file |
| `decode` | JPEG XL to pixels |
| `decodePart` | The same for a file that is still loading |
| `decodeRows` | JPEG XL to pixels, a few rows at a time |
| `decodeFrames` | All frames of an animation |
| `encodeJpeg`, `decodeJpeg` | Repacks a JPEG file about a fifth smaller, and restores it byte for byte |

## Memory

This is the most WebAssembly memory that a call took at quality 90, in MiB:

| Picture | `encode`, 2400x1600 | `decode`, 2400x1600 | `encode`, 4096x4096 | `decode`, 4096x4096 |
| --- | ---: | ---: | ---: | ---: |
| Photo | 7 | 15 | 15 | 26 |
| Photo with transparency | 11 | 20 | 21 | 33 |
| Photo above a blank half | 23 | 14 | 87 | 26 |
| Page of text | 51 | 27 | 104 | 33 |
| Drawing with few colors | 52 | 27 | 101 | 33 |

`convert` took 19 MiB for a JPEG photo of 2400x1600, and 39 MiB for one of 3840x2160.

JavaScript needs memory as well. All pixels of a 2400x1600 picture take 15 MiB at 8 bits per sample, and those of a
4096x4096 one take 64 MiB. `decode` returns them all, and [`decodeRows`](#decoding-by-rows) a few rows at a time.
`encode` only needs 264 rows at a time if you pass it a function, which is 4 MiB at a width of 4096. Then even the
4096x4096 drawing takes 105 MiB in all.

For an isolate, that means:

- Photos, pages of text and drawings of 4096x4096 fit both ways, and so do photos with transparency. `decode` takes up
  to 98 MiB with the pixels, and `decodeRows` about a third of that.
- Large lossless photos need `decodeRows`. A detailed one of 4096x3584 took 81 MiB with its file, and 135 MiB with
  `decode`.
- Many progressive lossless and lossy modular files from `cjxl` decode by rows too. On a 2400x1600 test pattern,
  `decodeRows` took 14 MiB of WebAssembly memory for `cjxl -d 0 -p` and 19 MiB for `cjxl -q 90 -m 1`.
- Some files still need the whole picture in memory, including those with film grain, premultiplied transparency,
  fewer pixels than they show or modular filters that need neighboring rows. They can take 50 bytes per pixel with
  the result, and hardly less by rows, so set `maxPixels` to 2 million for files you don't know.
- With `bits` 16, `decode` takes 18 to 50 bytes per pixel with the result.
- Encoding needs all pixels at once in WebAssembly for 16 bits per sample, for quality 100, for pictures with up to
  4,096 colors, and for those that are at least a sixth flat.
- Layers and animations take more.

## Decoding by rows

`decodeRows` returns the same as `decode`, but with `rows` in place of `rgba`. They go through the picture once, from
top to bottom, and are only decoded when you ask for them:

```js
import { decodeRows } from "@jfalava/jxl";

const { width, rows } = decodeRows(module, file);
let y = 0;
for (const rgba of rows) {
  context.putImageData(new ImageData(rgba, width), 0, y);
  y += rgba.length / (width * 4);
}
```

Each step gives one or more whole rows, with 8 bits per sample, and empties the array of the step before. To keep one,
copy it with `slice()`. You can stop early, and a damaged file can throw after some rows. `encode` reads a picture
several times, so it can't take `rows` directly.

This is how much memory `workerd`, which runs Workers, took to decode a photo of 4096x3584, on top of the file:

| Photo | `decode` | `decodeRows` |
| --- | ---: | ---: |
| Quality 90 | 94 MiB | 44 MiB |
| Quality 90, with transparency | 102 MiB | 49 MiB |
| Lossless, in a file of 15 MiB | 120 MiB | 66 MiB |

Both take the same time. Smaller pictures gain less: a 2268x1512 photo at quality 90 took 40 and 30 MiB.

## Lossless files in several workers

Lossless files take longest. `encodeTiles` shares that work between workers that you start, and makes the same file as
`encode` with quality 100. It still needs no `SharedArrayBuffer`. Give each worker this script, `tile-worker.js`:

```js
import { encodeTile } from "@jfalava/jxl";

let module;
onmessage = ({ data }) => {
  if (data instanceof WebAssembly.Module) module = data;
  else postMessage(encodeTile(module, data));
};
```

Then pass a function for each worker, which gets one tile of up to 1024x1024 pixels at a time:

```js
import { encodeTiles } from "@jfalava/jxl";

const workers = Array.from({ length: 4 }, () => new Worker(new URL("./tile-worker.js", import.meta.url), { type: "module" }));
for (const worker of workers) worker.postMessage(module);
const send = (worker) => (tile) =>
  new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => resolve(data);
    worker.onerror = reject;
    worker.postMessage(tile, [tile.rgba.buffer]);
  });
const file = await encodeTiles(module, data, width, height, workers.map(send));
for (const worker of workers) worker.terminate();
```

With four workers, three photos of 2268x1512 pixels took 1.2 to 2.1 s, where `encode` took 4.5 to 6.3 s. More workers
only help with larger pictures: with eight, one of 5000x3333 took 3.2 s instead of 19 s. Each takes up to about 120 MB
of memory, so start fewer on phones.

In Node, workers from `node:worker_threads` have no `onmessage`. There, the script starts with
`parentPort.on("message", (data) => {` and answers with `parentPort.postMessage`, and `send` is:

```js
const send = (worker) => async (tile) => {
  worker.postMessage(tile, [tile.rgba.buffer]);
  return (await once(worker, "message"))[0]; // from node:events
};
```

The [repository](https://github.com/jfalava/jxl.blood) has the source, tests, limits, and build steps.

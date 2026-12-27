# @jfalava/jxl

A JPEG XL encoder and decoder in one WebAssembly module of 0.9 MB after gzip, without dependencies. It runs in browsers,
workers, Node and Bun, and needs no `SharedArrayBuffer`, because each call runs on one thread. It is written in
[Blood](https://blood-lang.org), which is pre-alpha, and so is this.

You compile the module once and pass it to each call. Calls block until they are done, so in a browser make them in
a worker. With Vite:

```js
import { encode } from "@jfalava/jxl";
import wasmUrl from "@jfalava/jxl/jxl.wasm?url";

const module = await WebAssembly.compileStreaming(fetch(wasmUrl));
const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
const file = encode(module, data, width, height, { quality: 90 }); // 100 is lossless
```

In Node or Bun:

```js
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { convert } from "@jfalava/jxl";

const module = new WebAssembly.Module(readFileSync(fileURLToPath(import.meta.resolve("@jfalava/jxl/jxl.wasm"))));
writeFileSync("photo.jxl", convert(module, readFileSync("photo.jpg"), { quality: 90, maxSide: 1920 }));
```

In Cloudflare Workers, import the module. That gives a compiled one, and Workers can't compile it at run time:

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

Keep the file and pixel limits. An isolate shares 128 MB across WebAssembly, JavaScript and all its requests.
`convert` and `encode` check `maxBytes` against the finished file. They don't reserve that much space up front,
so lowering it won't limit the memory the encoder needs to finish.

In local `workerd` at quality 90, the example above used 27.4 MiB of WebAssembly memory for a 2400×1600 JPEG.
At the same size, `encode` used 67.9 MiB for random opaque pixels and 32.7 MiB for a white canvas. Decoding the
converted photo to 8-bit RGBA used 62 MiB, or 94.2 MiB for a version with transparency. These figures exclude
the JavaScript input and result. The RGBA result alone adds 14.6 MiB at 8 bits or 29.3 MiB at 16 bits.
Allow more room for lossless images, layers and animations.
Photos of 3 to 4 megapixels took 0.6 to 1 s of CPU time in local tests, well above the Free plan's 10 ms.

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

| Function | What it does |
| --- | --- |
| `encode` | Pixels to JPEG XL, with 8 or 16 bits per sample |
| `encodeTiles`, `encodeTile` | Pixels to lossless JPEG XL, in several workers |
| `encodeFrames` | Frames to an animation |
| `convert` | A JPEG, PNG, WebP, GIF, BMP, QOI or PPM file to JPEG XL |
| `probe` | The size of a JPEG XL picture, from the first bytes of a file |
| `decode` | JPEG XL to pixels |
| `decodePart` | The same for a file that is still loading |
| `decodeFrames` | All frames of an animation |
| `encodeJpeg`, `decodeJpeg` | Repacks a JPEG file about a fifth smaller, and restores it byte for byte |

For files you don't trust, set `maxPixels` to the largest image you want to take, because time grows with it.
The [repository](https://github.com/jfalava/jxl.blood) describes the limits, sizes and speed.

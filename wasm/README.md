# @jfalava/jxl

A JPEG XL encoder and decoder in one WebAssembly module of 0.9 MB after gzip, without dependencies. It runs in browsers,
workers, Node and Bun, on one thread, so it needs no `SharedArrayBuffer`. It is written in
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

| Function | What it does |
| --- | --- |
| `encode` | Pixels to JPEG XL, with 8 or 16 bits per sample |
| `encodeFrames` | Frames to an animation |
| `convert` | A JPEG, PNG, WebP, GIF, BMP, QOI or PPM file to JPEG XL |
| `probe` | The size of a JPEG XL picture, from the first bytes of a file |
| `decode` | JPEG XL to pixels |
| `decodePart` | The same for a file that is still loading |
| `decodeFrames` | All frames of an animation |
| `encodeJpeg`, `decodeJpeg` | Repacks a JPEG file about a fifth smaller, and restores it byte for byte |

For files you don't trust, set `maxPixels` to the largest image you want to take, because time grows with it.
The [repository](https://github.com/jfalava/jxl.blood) describes the limits, sizes and speed.

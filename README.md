# jxl.blood

A lossy JPEG XL encoder written in [Blood](https://blood-lang.org). It takes an image file and
returns a JPEG XL file, as a command-line tool or a WebAssembly module with no host imports.
Decoding and resizing are Blood too, through its `image` package.

This is an experiment: Blood is pre-alpha, and so is this.

## Build

You need Blood 0.0.21 and Clang 16 or newer. The WebAssembly build also needs `wasm-ld`, which
`BLOOD_WASM_LD` can point to.

```sh
mkdir -p out
blood build bjxl.main -o out/bjxl
blood build jxl.wasm.c_convert --emit cdylib --target wasm32-unknown-unknown -o out/jxl.wasm
```

Add `--opt z` to the second build for a module about a fifth smaller after gzip.

## Use

```sh
out/bjxl photo.jpg photo.jxl          # quality 90
out/bjxl photo.jpg small.jxl 80 1920  # quality 80, longest side 1920
```

```js
import { readFileSync, writeFileSync } from "node:fs";
import { convert } from "./wasm/convert.mjs";

const module = new WebAssembly.Module(readFileSync("out/jxl.wasm"));
writeFileSync("photo.jxl", convert(module, readFileSync("photo.jpg"), { quality: 90, maxSide: 1920 }));
```

From Blood, `jxl.encode(rgba, width, height, distance)` encodes pixels you already have.

## Progressive loading

A decoder that draws partly loaded files shows the whole picture early, for images above 256 pixels
on a side: blurred first, then with coarse detail everywhere, then final. A 2268x1512 photo at
quality 90 appears after 25% of the file. This makes files 4 to 8% larger than a single pass at
quality 30 and up, and as much as 15% at quality 0. The final pixels are the same.

## Packages

| Package | What it does |
| --- | --- |
| `jxl` | RGBA pixels to a JPEG XL codestream. No dependencies. |
| `convert` | Image file to JPEG XL: decode, flatten, shrink, turn upright, encode. |
| `bjxl` (in `cli/`) | The command-line tool. |
| `jxl.wasm` (in `wasm/`) | The WebAssembly export and its JavaScript loader. |

## Limits

- No transparency: transparent pixels are composited onto white.
- No lossless mode.
- Color profiles are ignored, so wide-gamut images are read as sRGB.
- Saturated blue detail loses more than red or green, as it does in libjxl-tiny.

## Test

```sh
blood test
node wasm/check.mjs out/jxl.wasm  # decodes the output with libjxl's djxl
```

## Credits

The encoder is a port of [libjxl-tiny](https://github.com/libjxl/libjxl-tiny). See [NOTICE](NOTICE).

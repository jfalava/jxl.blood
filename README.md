# jxl.blood

A JPEG XL encoder, lossy and lossless, written in [Blood](https://blood-lang.org). It takes an image
file and returns a JPEG XL file, as a command-line tool or a WebAssembly module with no host imports.
It keeps transparency and color profiles, and turns photos upright. Reading other formats and
resizing are Blood too, through its `image` package.

There is also a decoder for pictures, with or without layers, and for animations. It reads all of
libjxl's conformance suite, which has CMYK, HDR, splines and other rare features. JPEG files can
be repacked without loss, about a fifth smaller, and come back byte for byte.

This is an experiment: Blood is pre-alpha, and so is this.

## Build

You need Blood 0.0.29 and Clang 16 or newer. The WebAssembly build also needs `wasm-ld`, which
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
out/bjxl logo.png logo.jxl 100        # lossless
out/bjxl photo.jxl photo.png          # back to PNG, with 16 bits if the source had more than 8
out/bjxl moving.gif moving.jxl        # animations stay animated, also on the way back to PNG
out/bjxl photo.jpg packed.jxl repack  # about a fifth smaller without loss, metadata included
out/bjxl packed.jxl photo.jpg         # and back to the same file, also if cjxl made packed.jxl
out/bjxl photo.jxl                    # tells its size, bits per sample, color profile and frames
```

```js
import { readFileSync, writeFileSync } from "node:fs";
import { convert } from "./wasm/convert.mjs";

const module = new WebAssembly.Module(readFileSync("out/jxl.wasm"));
writeFileSync("photo.jxl", convert(module, readFileSync("photo.jpg"), { quality: 90, maxSide: 1920 }));
```

`encode` takes pixels instead of a file, such as those of a canvas. A function that returns some rows at a time takes the
least memory. An array with all pixels works too, or a `Uint16Array` for 16 bits. In a browser, call it in a worker.

```js
const { width, height } = canvas;
const rows = (y, count) => context.getImageData(0, y, width, count).data;
const file = encode(module, rows, width, height, { quality: 90 });
```

A 4096x4096 photo takes 15 MiB of WebAssembly memory that way, and 4 MiB for its rows.
[The npm package's README](wasm/README.md#memory) has more figures, and tells what fits in a Cloudflare Worker.

`encodeTiles` shares the work of a lossless file between several workers. [The npm package's README](wasm/README.md) shows how.

Each [release](https://github.com/jfalava/jxl.blood/releases) has the built `jxl.wasm`, the `convert.mjs` that
goes with it, and both as an npm package, `@jfalava/jxl`. [Its README](wasm/README.md) shows how to load it.

For files you don't trust, pass `maxPixels` to `convert`, the most pixels the image can have, or all frames of an
animation together. A 1 megapixel animation frame takes about a quarter of a second natively, and more in WebAssembly.

`probe` tells the size of a JPEG XL picture from the first bytes of a file, without decoding it.

`decode` shows the result in browsers that can't read JPEG XL. In Chromium, a 6 megapixel photo takes
about 1 s at quality 90, so call it in a worker.

```js
import { decode } from "./wasm/convert.mjs";

const module = await WebAssembly.compileStreaming(fetch("jxl.wasm"));
const { rgba, width, height } = decode(module, new Uint8Array(await (await fetch("photo.jxl")).arrayBuffer()));
context.putImageData(new ImageData(rgba, width, height), 0, 0);
```

`decodeRows` returns a few rows at a time instead of all pixels. That takes about half as much memory for large photos.
[The npm package's README](wasm/README.md#decoding-by-rows) shows how.

`decodePart` shows what there is of a file that is still loading, or `null` if that isn't enough. The whole
picture is there early, blurred at first.

```js
const received = [];
for await (const bytes of (await fetch("photo.jxl")).body) {
  received.push(bytes);
  const shown = decodePart(module, new Uint8Array(await new Blob(received).arrayBuffer()));
  if (shown) context.putImageData(new ImageData(shown.rgba, shown.width, shown.height), 0, 0);
}
```

Each call decodes from the start, so with a fast connection leave out most of them.

`decode` also returns `icc`, the color profile. A canvas ignores it, so colors outside sRGB look off
there. With `{ bits: 16 }` as the third argument, `rgba` is a `Uint16Array`, which HDR pictures need. Of an
animation, `decode` returns the first frame and sets `animated`. `decodeFrames` returns all
of them:

```js
const { width, height, loops, frames } = decodeFrames(module, file);
for (const { rgba, milliseconds } of frames) {
  context.putImageData(new ImageData(rgba, width, height), 0, 0);
  await new Promise((done) => setTimeout(done, milliseconds));
}
```

`encodeFrames` is the way back, also from frames of 16 bits. `convert` does the same for animated GIF, PNG and WebP files.

```js
const file = encodeFrames(module, frames, width, height, { loops, quality: 90 });
```

All frames together can have 64 megapixels in `decodeFrames`, unless you raise `maxPixels`. The module keeps them in
memory until it is done. From Blood you can take one at a time.

`encodeJpeg` repacks a JPEG file without loss, and `decodeJpeg` restores it byte for byte. Both return a
`Uint8Array`, or `null` if they can't. That keeps all metadata, such as where a photo was taken, which `convert`
drops.

```js
const packed = encodeJpeg(module, photo) ?? convert(module, photo);
```

## Use from Blood

`jxl` encodes pixels you already have. It has no dependencies.

```sh
blood pkg add github:jfalava/jxl.blood@v0.36.1 --path jxl --caps Scheduler
```

It can use several threads, so Blood wants you to grant it the capability `.Scheduler`, even if you only use one.

Functions that encode or decode have `needs { std.tasks.Tasks }`, and you choose what gives them that. For one thread,
use `std.tasks.Tasks.Deterministic`. Your own functions don't have to need anything then:

```blood
fn load_simply(file: [u8]) -> jxl.Picture fails { jxl.DecodeError } {
    provide { std.tasks.Tasks.Deterministic } { jxl.decode(file, 50_000_000)? }
}
```

For all cores, use `std.tasks.PoolTasks` in the same place. Files and pixels are the same either way.

```blood
/// Four bytes per pixel: red, green, blue, alpha. The empty bytes mean sRGB, or hold an ICC profile.
fn save(rgba: [u8], width: u32, height: u32) -> Vec<u8> needs { std.tasks.Tasks } fails { jxl.Error } {
    jxl.encode(rgba, width, height, jxl.distance_for_quality(90.0), b"")?
}
```

`jxl.encode_meant` takes colors by name or number instead of a profile, such as those of HDR pictures.

```blood
/// Samples in BT.2100's colors on the PQ curve, which are numbers 9 and 16 in ITU-T H.273.
fn save_hdr(rgba: [u16], width: u32, height: u32) -> Option<Vec<u8>> needs { std.tasks.Tasks } {
    let meaning = jxl.Meaning.from_code(9, 16)?
    match try jxl.encode16_meant(rgba, width, height, 1.0, meaning) { .Ok(file) => .Some(file), .Err(_) => .None }
}
```

`jxl.decode` is the way back, and `jxl.probe` only reads the size and the profile.

```blood
/// `rgba`, `width`, `height` and `icc`, as `encode` takes them. Refuses files above 50 megapixels.
fn load(file: [u8]) -> jxl.Picture needs { std.tasks.Tasks } fails { jxl.DecodeError } { jxl.decode(file, 50_000_000)? }
```

`jxl.decode16` returns samples of 16 bits, which HDR pictures need. `jxl.probe` tells how many bits the
source had. Of an animation, both return the first frame. `jxl.frames` decodes all of them, one at a time.

```blood
/// How long an animation runs, in milliseconds. Each `shown` also has its pixels in `rgba`.
fn duration(file: [u8]) -> f64 needs { std.tasks.Tasks } fails { jxl.DecodeError } {
    let frames = jxl.frames(file, 50_000_000)?
    let total = 0.0
    loop {
        let .Some(shown) = frames.next()? else { return total }
        total += shown.milliseconds
    }
}
```

`jxl.encode_jpeg` repacks a JPEG file without loss, and `jxl.decode_jpeg` restores it, also if `cjxl` did the
former. They return `.None` for other files.

`jxl.encode`, `jxl.encode16`, `jxl.encode_meant`, `jxl.encode16_meant`, `jxl.Meaning`, `jxl.Animation`, `jxl.distance_for_quality`,
`jxl.Error`, `jxl.decode`, `jxl.decode_part`, `jxl.encode_jpeg`, `jxl.decode_jpeg`, `jxl.Picture`, `jxl.decode16`,
`jxl.Picture16`, `jxl.frames`, `jxl.Frames`, `jxl.Shown`, `jxl.Shown16`, `jxl.count_frames`, `jxl.probe`, `jxl.Info`, `jxl.Sample` and `jxl.DecodeError` are the
API. Other public names can change at any time.

`jxl.Animation` encodes frames one at a time, of `u8` or `u16` samples. Later frames only take room for what changes.

```blood
/// Two pictures in turn, half a second each, without end.
fn blink(one: [u8], other: [u8], width: u32, height: u32) -> Vec<u8> needs { std.tasks.Tasks } fails { jxl.Error } {
    let all = jxl.Animation.new<u8>(width, height, jxl.distance_for_quality(90.0), b"", false)?
    all.add(one, 500.0)?
    all.add(other, 500.0)?
    all.finish()?
}
```

`jxl.convert` takes an image file instead. Call `jxl.convert.convert(file, max_side, distance, max_pixels)`.
Add `jxl` as above first, because `jxl.convert` uses it and Blood wants the grant for both.

```sh
blood pkg add github:jfalava/jxl.blood@v0.36.1 --path convert --name jxl.convert --caps Scheduler
```

If your code names `image.Error`, for example in a `fails` clause, Blood requires a direct dependency:

```sh
blood pkg add image
```

## Progressive loading

A decoder that draws partly loaded files shows the whole picture early. It starts blurred, then has
coarse detail everywhere, then is final. This works for lossy images above 256 pixels on a side. A
2268x1512 photo at quality 90 appears after 21% of the file. Files are up to 3% larger than with a single
pass, and the final pixels are the same.

Images with transparency do the same above 262,144 pixels, the size of 512x512, and their transparency
stays exact. Ten drawings and renders appeared after 13 to 24% of the file at quality 90, and took 3 to 12%
more bytes than without a preview. In smaller ones the preview would cost about as much and save little time.

A drawing with few colors gets stored exactly if that is smaller, and then it has no preview. The first
frame of an animation has one, with transparency or without.

## Packages

| Package | What it does |
| --- | --- |
| `jxl` | RGBA pixels to a JPEG XL codestream, and back. No dependencies. |
| `jxl.convert` (in `convert/`) | Image file to JPEG XL: decode, shrink, turn upright, encode. Also JPEG XL to PNG. |
| `bjxl` (in `cli/`) | The command-line tool. |
| `jxl.wasm` (in `wasm/`) | The WebAssembly exports and their JavaScript loader. |

## Limits

- Some files have to be in memory whole to be decoded, which takes up to 50 bytes per pixel.
  [The npm package's README](wasm/README.md#memory) tells which. Most are decoded by rows.
- PNG files keep 16 bits per sample. Other formats are read as 8-bit. With transparency or at quality 100,
  16-bit files come in a container and need a decoder for level 10 of the format.
- Animated GIF, PNG and WebP files stay animated. Frames that ask for up to 10 ms get 100, as in browsers.
  Every frame is drawn in full first, so many large frames take long. On one Ampere core, 16 megapixels of blank
  frames take 1.5 s at quality 100 and 3 s at 90, stripes take up to 9 s, and 16 bits per sample 1.1 to 1.6 times
  that. `maxPixels` counts the full canvas once per input frame, before shrinking. A separate safeguard counts
  each frame's rectangle plus 1/32 of the canvas against a budget of 67 megapixels plus 256 pixels per byte of
  the file. Files over either limit are refused before any frame is decoded.
- Colors come from ICC data in JPEG, PNG and WebP files, and from PNG's `cICP`, `gAMA` and `cHRM` chunks.
  That covers HDR files with PQ and HLG. Lossy files read pixels as sRGB when the profile is for gray or
  CMYK, or is made of lookup tables.
- The decoder reads all 27 pictures of libjxl's conformance suite. In 26 of them, every sample is
  `djxl`'s high-precision one rounded to 8 bits, or one off where float math decides. The CMYK one is
  within 3 of what Little CMS makes of it, because `djxl` doesn't convert its colors.
- CMYK pictures become sRGB, by the ink table in their profile. Without a usable table, colors only look
  roughly right.
- HDR pictures keep their PQ or HLG numbers. Their profile dims what is brighter than usual
  screens can show, and names the real curve for programs that know it.
- It fails with `Unsupported` on kinds of channels that the format has no name for yet, as libjxl does. Gray
  pictures whose profile has no curve are shown as sRGB.
- Repacked JPEG files come out about as large as from `cjxl`, which is a fifth smaller than the JPEG
  file. Over 381 files they were 0.3% larger in all, and under 2 KB about 100 bytes larger each. Every result
  is restored once before it is returned. The format has no place for JPEG files with four inks, 12 bits or
  arithmetic coding, so those can't be repacked. Files that hold a part of the picture twice are refused, as by `cjxl`.
- The layers of a JPEG XL file can have 34 million pixels in all, plus 4 times the picture's size and 128 per byte
  of the file, up to 537 million. Each shown frame adds twice the picture's size, and each layer counts as at
  least the whole picture. Files with more are refused before those layers are drawn. A small file made to stay just
  below that takes 2 s with a picture of 1 megapixel, and 7 s with 16. Repeated parts and splines have limits of
  their own, far above what real files need.
- Decoded samples have 8 or 16 bits, and get rounded if the file has more. Gray becomes RGB.

## Sizes and times

The sizes are compared with version 0.13 of libjxl's `cjxl`. Newer versions of this encoder still make the same files.

- At the same visual quality, photos come out about as large as from libjxl's `cjxl` 0.13 at its default
  effort. Over 15 photos they were the same size by SSIMULACRA2 and 4% smaller by Butteraugli.
- Smooth gradients take 9% fewer bytes than from `cjxl` on average with the same SSIMULACRA2 score, over 9 of them.
  They ranged from 41% smaller to 11% larger. The encoder was tuned on the same 9.
- Screenshots and pages of text come out smaller, because the encoder stores letters once. Over 11 of them
  that was 61% on average by SSIMULACRA2. `cjxl` can do much the same with `--patches=1`, and then it was
  45%. It needs flat ground: over 7 pages with faint noise behind the text, files were 1% larger, and 5% at
  worst.
- The same quality number gives sharp drawings fewer bytes than in `cjxl`, and less detail. Blue rings on
  black at quality 90 take half the bytes and score 33 dB, where `cjxl` scores 36.
- Lossless files are smaller than `cjxl` makes them at its default effort. Two photos took 2 and 3% less, 18
  transparent drawings and renders 0.4 to 41% less, and 19 screenshots and pages of text 2 to 85% less. Against
  lossless WebP those 19 ranged from 19% smaller to 10% larger, and were 6% smaller on average.
- Lossless 16-bit photos take 2 to 3% less than from `cjxl`, over 4 of them.

The times are from version 0.33.2 on an Ampere server, and were not measured there again. On a 2.6 GHz Xeon, this
version takes 30% less CPU time than that one to encode a photo at quality 90, 18% less to open it and write a PNG, and
10% less to store it exactly.

- Encoding a 2268x1512 photo takes 0.6 s on one Ampere core. Drawings with few colors can take longer,
  because the encoder also tries to store them exactly. A 2600x2200 page of text takes 2.3 s at quality 90.
  Above about a megapixel it first tries an eighth of the picture, and skips the exact file
  if that looks much larger.
- Lossless files take time. Every group of 1024x1024 pixels gets a context tree of its own. A 2268x1512 photo takes 4 s
  to store exactly on one core, where `cjxl` takes 4.2 s, and 1.6 s to open, where `djxl` takes 1.3 s. Two pages of text
  took 1.5 and 1.9 times as long as in `cjxl`, and those 18 drawings and renders 0.6 to 2.4 times.
- Lossless photos skip the search for repeats. It takes five times as long, and made none of 16 photos
  smaller. Drawings with more than 16 colors skip it in groups where nearly nothing repeats, such as shaded ones.
- Threads help with groups of 256x256 pixels, or 1024x1024 in lossless files, so small pictures gain little. On four
  cores, a 2268x1512 photo takes 0.23 s instead of 0.6 s at quality 90, and 1.1 s instead of 4 s without loss. Opening
  the lossless file and writing a PNG takes 0.7 s instead of 1.6 s. More threads take more memory: that lossless photo
  needs 222 MB on four cores and 80 MB on one. Block means still use one thread. So does WebAssembly, where only
  `encodeTiles` can use more.

## Test

```sh
blood test
npm install --no-save jxl-oxide-wasm@0.12.6
node wasm/check.mjs out/jxl.wasm out/bjxl
```

The last one decodes the encoder's output with libjxl's `djxl`, with jxl-oxide and with this
decoder, natively and in WebAssembly. It also makes files with `cjxl` and decodes those, three
files with layers and an animation. Lossless pixels have to be exact. Lossy ones have to be within 1
of `djxl`'s, except on the PQ curve, where `djxl` itself isn't exact near black. There, over 60 pictures, at most 1 in
10,000 samples may be further off, and those by at most 0.01% of the light of the pixel's brightest channel.

`node wasm/fuzz.mjs out/jxl.wasm` damages small files in 6,000 ways, and fails if one crashes the module, or takes over
5 s or 256 MB. Pass a number of runs and a seed for others.

With Valgrind installed, `node cli/speed.mjs OLD_BJXL out/bjxl` compares how many instructions two builds take to
encode and decode ten pictures. CI runs it against the last release, and fails if one takes over 10% more.

`cli/compare.sh` runs all of these, and compares the working tree with the last commit, or with another one that you
name: the files both make, the pixels they decode, memory and speed. After an upgrade of Blood, all of that has to stay
the same. It takes about four minutes on four cores. Pictures and `.jxl` files named after the commit are compared too.

## Licence

[MIT](LICENSE). The encoder in `jxl/` is a port of
[libjxl-tiny](https://github.com/libjxl/libjxl-tiny), whose BSD licence and patent grant also apply:
see [jxl/NOTICE](jxl/NOTICE), which also has the MIT licence of Brotli's dictionary.

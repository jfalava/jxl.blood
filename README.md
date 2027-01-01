# jxl.blood

A JPEG XL encoder (lossy and lossless), decoder (pictures, layers, and animations), and lossless JPEG repacker, written in [Blood](https://blood-lang.org).
It ships the [`@jfalava/jxl`](wasm/README.md) WebAssembly package (with no host imports), the `bjxl` command-line tool, and the `jxl` and `jxl.convert` Blood packages.

This is an experiment: Blood is pre-alpha, and so is this.

```js
import { encode } from "@jfalava/jxl";
import wasmUrl from "@jfalava/jxl/jxl.wasm?url";

const module = await WebAssembly.compileStreaming(fetch(wasmUrl));
const { width, height } = canvas;
const rows = (y, count) => context.getImageData(0, y, width, count).data;
const file = encode(module, rows, width, height, { quality: 90 });
```

See [the npm package's README](wasm/README.md) for Node, Bun, Cloudflare Workers, decoding (by rows, progressive, animations), lossless JPEG repacking, multi-worker lossless encoding, and memory limits.

## CLI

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

## Use from Blood

`jxl` encodes pixels you already have. It has no dependencies.

```sh
blood pkg add github:jfalava/jxl.blood@v0.37.1 --path jxl --caps Scheduler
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
blood pkg add github:jfalava/jxl.blood@v0.37.1 --path convert --name jxl.convert --caps Scheduler
```

If your code names `image.Error`, for example in a `fails` clause, Blood requires a direct dependency:

```sh
blood pkg add image
```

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
- Lossy images above 256 pixels on a side (and transparent images above 262,144 pixels) encode progressively so partly
  loaded files show a blurred preview early, at up to 3% more bytes (3 to 12% with transparency). Drawings with few
  colors are stored exact when smaller and have no preview.
- PNG files keep 16 bits per sample. Other formats are read as 8-bit. With transparency or at quality 100,
  16-bit files come in a container and need a decoder for level 10 of the format.
- Animated GIF, PNG and WebP files stay animated. Frames that ask for up to 10 ms get 100, as in browsers.
  Large changes take longer than small ones. On one 2.6 GHz Xeon core, a 32-frame 1024x1024 APNG that replaces
  the whole canvas but only changes a 16x16 corner took 0.17 s at quality 90 and 0.09 s at 100.
  `maxPixels` counts the full canvas once per input frame, before shrinking. A separate safeguard counts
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

## Build

You need Blood 0.0.30, Clang 16 or newer, `wasm-ld` (which `BLOOD_WASM_LD` can point to), and Node.

```sh
mkdir -p out
blood build bjxl.main -o out/bjxl
blood build jxl.wasm.c_convert --emit cdylib --target wasm32-unknown-unknown -o out/jxl.wasm
blood test
```

Add `--opt z` to the WebAssembly build for a module about a fifth smaller after gzip.

## License

[MIT](LICENSE) for this repository's code. Third-party notices are separate: [`jxl/NOTICE`](jxl/NOTICE) carries the BSD-3-Clause license and patent grant for [libjxl-tiny](https://github.com/libjxl/libjxl-tiny) and [libjxl](https://github.com/libjxl/libjxl), and the MIT license for Brotli's dictionary.

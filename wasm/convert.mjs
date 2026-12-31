/** Statuses `jxl_convert` returns instead of a length. */
const CONVERT_FAILURES = {
  "-1": "the input isn't an image this module can decode",
  "-2": "the image can't be encoded",
  "-3": "the result is larger than maxBytes",
  "-4": "the image or its frames have more than maxPixels pixels, or too many for so small a file",
};

/** Statuses `jxl_encode` returns instead of a length. */
const ENCODE_FAILURES = {
  "-2": "rgba needs four bytes per pixel, and sides of 1 to 65,535 pixels",
  "-3": "the result is larger than maxBytes",
};

/** Statuses the decoder's functions return instead of a length. */
const DECODE_FAILURES = {
  "-1": "the file is damaged, or isn't a JPEG XL file",
  "-2": "the file has something this decoder can't read, or would take too long to draw",
  "-3": "the picture or its frames have more than maxPixels pixels",
};

/** An instance of its own for nearly every call, because WebAssembly memory never shrinks. */
function fresh(module) {
  const { exports: wasm } = new WebAssembly.Instance(module, {});
  wasm.__wasm_call_ctors?.();
  const alloc = (size) => {
    const at = wasm.blood_alloc(size, 16) >>> 0;
    if (at === 0) throw new Error("jxl: out of memory");
    return at;
  };
  return { wasm, alloc };
}

/** An instance with `file` or pixels in its memory. */
function start(module, file, { wasm, alloc } = fresh(module)) {
  const input = alloc(file.length);
  new Uint8Array(wasm.memory.buffer).set(file, input);
  return { wasm, alloc, input };
}

/** `maxPixels` as the module takes it, in 32 bits. Without this, Infinity would turn into 0, and -1 into no limit. */
function limited(maxPixels) {
  return Math.max(0, Math.min(maxPixels, 2 ** 32 - 1));
}

/** Returns `quality`, or throws if the module would silently take it for another one, as it does NaN and null for 0. */
function rated(quality) {
  if (typeof quality !== "number" || !(quality >= 0 && quality <= 100)) throw new RangeError("jxl: quality must be a number from 0 to 100");
  return quality;
}

/** Throws unless both sides are whole numbers from 1 to 65,535, as the module needs. */
function sized(width, height) {
  if (![width, height].every((side) => Number.isInteger(side) && side > 0 && side < 65536)) checked(-2, ENCODE_FAILURES);
}

/** Returns `status`, or throws what it means if it is below 0. */
function checked(status, failures) {
  if (status < 0) throw new Error(`jxl: ${failures[status]}`);
  return status;
}

/** Reuse the module's copy of the input for the result whenever it fits. */
function takeFile({ wasm, alloc, input }, slot, size, capacity, maxBytes, failures) {
  checked(size, failures);
  if (!(size <= maxBytes)) checked(-3, failures);
  const handle = new BigUint64Array(wasm.memory.buffer, slot, 1)[0];
  const output = size <= capacity ? input : alloc(size);
  checked(wasm.jxl_take_file(handle, output, size), failures);
  return new Uint8Array(wasm.memory.buffer, output, size).slice();
}

/**
 * Converts a JPEG, PNG, WebP, GIF, BMP, QOI or PPM file to JPEG XL.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file
 * @param {{ quality?: number, maxSide?: number, maxPixels?: number, maxBytes?: number }} [options]
 *   `quality` goes from 0 to 100, which keeps every pixel exact. `maxSide` 0 keeps the size. `maxPixels` is how
 *   many pixels the file can have, counting all frames of an animation. Lower it for files you don't trust, as time
 *   grows with it. Raise `maxBytes`, the most a result can take, for lossless images above about 30 megapixels.
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function convert(module, file, { quality = 90, maxSide = 0, maxPixels = 256 * 1024 * 1024, maxBytes = 32 * 1024 * 1024 } = {}) {
  const instance = start(module, file);
  const slot = instance.alloc(8);
  const size = instance.wasm.jxl_begin_convert(instance.input, file.length, maxSide, rated(quality), limited(maxPixels), slot, 1);
  return takeFile(instance, slot, size, file.length, maxBytes, CONVERT_FAILURES);
}

/** How many rows the encoder takes at a time, and how many more above and below those. */
const BAND = 256;
const AROUND = 4;

/**
 * Encodes pixels as JPEG XL, such as those of a canvas's `getImageData`. They are red, green, blue and
 * alpha, in sRGB. In a `Uint16Array`, 65,535 is white.
 *
 * To save memory, `rgba` can be a function that returns only the `rows` rows from row `y` on, with 8 bits per sample:
 * `(y, rows) => context.getImageData(0, y, width, rows).data`. It is called up to four times for each part of the
 * picture, and has to return the same pixels every time.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array | Uint8ClampedArray | Uint16Array | ((y: number, rows: number) => Uint8Array | Uint8ClampedArray)} rgba
 * @param {number} width
 * @param {number} height
 * @param {{ quality?: number, maxBytes?: number }} [options] As for `convert`.
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function encode(module, rgba, width, height, { quality = 90, maxBytes = 32 * 1024 * 1024 } = {}) {
  sized(width, height);
  if (rgba instanceof Uint16Array) {
    const instance = start(module, new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength));
    const slot = instance.alloc(8);
    const size = instance.wasm.jxl_begin_encode16(instance.input, rgba.length, width, height, rated(quality), slot, 1);
    return takeFile(instance, slot, size, rgba.byteLength, maxBytes, ENCODE_FAILURES);
  }
  const { wasm, alloc } = fresh(module);
  const slot = alloc(8);
  const stride = width * 4;
  let wanted = checked(wasm.jxl_open_canvas(width, height, rated(quality), slot, 1), ENCODE_FAILURES);
  if (typeof rgba !== "function" && rgba.length !== height * stride) checked(-2, ENCODE_FAILURES);

  let window = 0;
  let capacity = 0;
  /** Room for `rows` rows. Frees what there was before, so that the module can use it again. */
  const makeRoom = (rows) => {
    if (capacity === rows * stride) return;
    if (capacity > 0) wasm.blood_free(window, capacity);
    capacity = rows * stride;
    window = alloc(capacity);
  };
  const copy = (y, rows, to) => {
    const part = typeof rgba === "function" ? rgba(y, rows) : rgba.subarray(y * stride, (y + rows) * stride);
    if (part.length !== rows * stride) checked(-2, ENCODE_FAILURES);
    new Uint8Array(wasm.memory.buffer, to, part.length).set(part);
  };
  /** Hands over the rows in the window. Returns what the encoder wants next, or the size of the finished file. */
  const give = (rows) => {
    const handle = new BigUint64Array(wasm.memory.buffer, slot, 1)[0];
    return checked(wasm.jxl_canvas_rows(handle, window, rows * stride, slot, 1), ENCODE_FAILURES);
  };
  let y = 0;
  while (wanted <= 2) {
    if (wanted === 2) {
      makeRoom(height);
      for (let at = 0; at < height; at += BAND) copy(at, Math.min(BAND, height - at), window + at * stride);
      wanted = give(height);
    } else {
      if (wanted === 1) y = 0;
      makeRoom(Math.min(height, BAND + 2 * AROUND));
      const top = Math.max(0, y - AROUND);
      const rows = Math.min(height, y + BAND + AROUND) - top;
      copy(top, rows, window);
      wanted = give(rows);
      y += BAND;
    }
  }

  // Assemble the sections in JS, reusing the window for the transfer.
  if (!(wanted <= maxBytes)) checked(-3, ENCODE_FAILURES);
  return readCanvas(wasm, slot, window, capacity, new Uint8Array(wanted), ENCODE_FAILURES);
}

/** Copy encoded sections or decoded rows in order through one reusable window. */
function readCanvas(wasm, slot, band, capacity, result, failures) {
  const handle = new BigUint64Array(wasm.memory.buffer, slot, 1)[0];
  for (let at = 0; at < result.length; at += capacity) {
    const n = Math.min(result.length - at, capacity);
    checked(wasm.jxl_read_canvas(handle, band, n), failures);
    result.set(new Uint8Array(wasm.memory.buffer, band, n), at);
  }
  return result;
}

/** Pixels per side of the tiles that lossless files consist of. It is `EXACT_GROUP` in jxl/encode.blood. */
const TILE = 1024;

/**
 * A part of a picture, for `encodeTile`. It can be posted to a worker, and `rgba.buffer` transferred.
 *
 * @typedef {{ rgba: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>, width: number, height: number, alpha: boolean, whole: boolean }} Tile
 */

/**
 * Encodes pixels without loss in several workers at once. The result has the same bytes as that of `encode` with
 * `quality` 100. Pictures of up to 1024x1024 pixels are one tile, so they only leave the calling thread.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array | Uint8ClampedArray | Uint16Array} rgba As for `encode`.
 * @param {number} width
 * @param {number} height
 * @param {((tile: Tile) => Uint8Array | Promise<Uint8Array>)[]} workers A function for each worker. It gets one tile
 *   at a time, and returns what `encodeTile` makes of it there.
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function encodeTiles(module, rgba, width, height, workers) {
  sized(width, height);
  if (rgba.length !== width * height * 4) checked(-2, ENCODE_FAILURES);
  if (workers.length === 0) throw new RangeError("jxl: workers is empty");
  // As `encode` does, 16 bits that say no more than 8 become 8, and alpha is left out if all is opaque.
  const deep = rgba instanceof Uint16Array && rgba.some((v) => v % 257 !== 0);
  const opaque = rgba instanceof Uint16Array ? 65535 : 255;
  let alpha = false;
  for (let i = 3; i < rgba.length && !alpha; i += 4) alpha = rgba[i] !== opaque;
  const across = Math.ceil(width / TILE);
  const count = across * Math.ceil(height / TILE);
  const cut = (i) => {
    const [x, y] = [(i % across) * TILE, Math.floor(i / across) * TILE];
    const [w, h] = [Math.min(TILE, width - x), Math.min(TILE, height - y)];
    const part = new (deep ? Uint16Array : Uint8Array)(w * h * 4);
    for (let row = 0; row < h; row++) {
      const from = ((y + row) * width + x) * 4;
      const line = rgba.subarray(from, from + w * 4);
      part.set(rgba instanceof Uint16Array && !deep ? line.map((v) => v / 257) : line, row * w * 4);
    }
    return { rgba: part, width: w, height: h, alpha, whole: count === 1 };
  };
  const files = Array(count);
  let next = 0;
  const lanes = await Promise.allSettled(
    workers.map(async (run) => {
      try {
        while (next < count) {
          const i = next++;
          files[i] = await run(cut(i));
        }
      } catch (error) {
        next = count;
        throw error;
      }
    }),
  );
  // Only now, so that no worker is busy anymore and all can be used again.
  for (const lane of lanes) if (lane.status === "rejected") throw lane.reason;
  if (count === 1) return files[0];
  const bytes = new Uint8Array(files.reduce((sum, { length }) => sum + length, 0));
  files.reduce((at, file) => (bytes.set(file, at), at + file.length), 0);
  const { wasm, alloc, input } = start(module, bytes);
  const sizes = alloc(count * 4);
  // The header, and at most 4 bytes for the size of each section.
  const room = bytes.length + count * 8 + 4096;
  const output = alloc(room);
  new Uint32Array(wasm.memory.buffer, sizes, count).set(files.map(({ length }) => length));
  const size = checked(wasm.jxl_join_groups(input, bytes.length, sizes, count, width, height, +alpha, +deep, output, room), ENCODE_FAILURES);
  return new Uint8Array(wasm.memory.buffer, output, size).slice();
}

/** The instance that encoded the last tile, by module. New ones would take 100 MB each until they are collected. */
const kept = new WeakMap();

/**
 * Encodes a tile that `encodeTiles` passed on. Call it in a worker, with the same `module` each time: it keeps up to
 * about 120 MB of memory for the next tile, until the worker ends.
 *
 * @param {WebAssembly.Module} module
 * @param {Tile} tile
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function encodeTile(module, { rgba, width, height, alpha, whole }) {
  sized(width, height);
  // Noise takes about as many bytes as its pixels.
  const room = rgba.byteLength * 2 + 4096;
  if (whole) return encode(module, rgba, width, height, { quality: 100, maxBytes: room });
  const last = kept.get(module);
  // Only one that gets to the end can be used again.
  kept.delete(module);
  const { wasm, alloc, input } = start(module, new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength), last);
  const run = rgba instanceof Uint16Array ? wasm.jxl_encode_group16 : wasm.jxl_encode_group;
  const output = alloc(room);
  const size = checked(run(input, rgba.length, width, height, +alpha, output, room), ENCODE_FAILURES);
  const file = new Uint8Array(wasm.memory.buffer, output, size).slice();
  wasm.blood_free(output, room);
  wasm.blood_free(input, rgba.byteLength);
  kept.set(module, { wasm, alloc });
  return file;
}

/**
 * Encodes an animation. All frames need the same size, and are red, green, blue and alpha in sRGB. The
 * result of `decodeFrames` fits, with `bits` 8 or 16. All need the same type of array.
 *
 * A frame like the one before it makes that one stay longer, so files can have fewer frames.
 * Holds split at 4,294,967,295 ms, which some viewers treat as a page break.
 *
 * @param {WebAssembly.Module} module
 * @param {{ rgba: Uint8Array | Uint8ClampedArray | Uint16Array, milliseconds: number }[]} frames
 * @param {number} width
 * @param {number} height
 * @param {{ loops?: number, quality?: number, maxBytes?: number }} [options] `loops` is how many times to
 *   play them, or 0 for no end. The rest is as for `convert`.
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function encodeFrames(module, frames, width, height, { loops = 0, quality = 90, maxBytes = 32 * 1024 * 1024 } = {}) {
  sized(width, height);
  const size = width * height * 4;
  if (frames.length === 0 || frames.some(({ rgba }) => rgba.length !== size)) checked(-2, ENCODE_FAILURES);
  const deep = frames[0].rgba instanceof Uint16Array;
  if (frames.some(({ rgba }) => rgba instanceof Uint16Array !== deep)) throw new TypeError("jxl: some frames have 16 bits and some 8");
  const pixels = new (deep ? Uint16Array : Uint8Array)(size * frames.length);
  frames.forEach(({ rgba }, i) => pixels.set(rgba, i * size));
  const { wasm, alloc, input } = start(module, new Uint8Array(pixels.buffer));
  const run = deep ? wasm.jxl_encode_frames16 : wasm.jxl_encode_frames;
  const times = alloc(frames.length * 8);
  const output = alloc(maxBytes);
  new Float64Array(wasm.memory.buffer, times, frames.length).set(frames.map(({ milliseconds }) => milliseconds));
  const length = checked(
    run(input, pixels.length, width, height, times, frames.length, loops, rated(quality), output, maxBytes),
    ENCODE_FAILURES,
  );
  return new Uint8Array(wasm.memory.buffer, output, length).slice();
}

/**
 * Reads the size of a JPEG XL picture without decoding it, to make room for it or to refuse it early. The first bytes
 * of a file are enough: up to 100 or so, and those of its color profile. Throws if there are too few.
 *
 * `sourceBits` is how many bits each sample had before it was encoded.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file
 * @returns {{ width: number, height: number, animated: boolean, sourceBits: number }}
 */
export function probe(module, file) {
  const { wasm, alloc, input } = start(module, file);
  const { width, height, animated, sourceBits } = measure(wasm, alloc, input, file.length, limited(Infinity));
  return { width, height, animated, sourceBits };
}

/** Copy through one window rather than allocating a second full image in WebAssembly. */
function takePixels(wasm, alloc, slot, size, Samples) {
  const handle = new BigUint64Array(wasm.memory.buffer, slot, 1)[0];
  const chunk = Math.min(size, 65536);
  const output = alloc(chunk * Samples.BYTES_PER_ELEMENT);
  const read = Samples === Uint16Array ? wasm.jxl_read_pixels16 : wasm.jxl_read_pixels;
  const rgba = new Samples(size);
  for (let start = 0; start < size; start += chunk) {
    const count = Math.min(chunk, size - start);
    checked(read(handle, start, output, count), DECODE_FAILURES);
    rgba.set(new Samples(wasm.memory.buffer, output, count), start);
  }
  return rgba;
}

/**
 * Decodes a JPEG XL file. Of an animation, this is the first frame.
 *
 * `rgba` fits `new ImageData(rgba, width, height)`. It holds colors as the profile in `icc` means
 * them, or sRGB if that is empty. A canvas ignores the profile.
 *
 * With `bits` 16, `rgba` is a `Uint16Array` where 65,535 is white. `sourceBits` tells whether that shows
 * more: it is how many bits each sample had before it was encoded.
 *
 * @template {8 | 16} [B=8]
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file
 * @param {{ maxPixels?: number, bits?: B }} [options] With 8 bits, decoding mostly takes 6 to 15 bytes of memory per
 *   pixel. Files that can't be decoded by rows take up to 50, and those with layers or an animation up to about 100.
 * @returns {{ width: number, height: number, rgba: B extends 16 ? Uint16Array<ArrayBuffer> : Uint8ClampedArray<ArrayBuffer>, icc: Uint8Array<ArrayBuffer>, animated: boolean, sourceBits: number }}
 */
export function decode(module, file, { maxPixels = 64 * 1024 * 1024, bits = 8 } = {}) {
  const Samples = samplesOf(bits);
  const { wasm, alloc, slot, reader, about } = open(module, file, maxPixels);
  const size = about.width * about.height * 4;
  let rgba;
  if (bits === 16) {
    checked(wasm.jxl_first_frame(reader, true, slot, 1), DECODE_FAILURES);
    rgba = takePixels(wasm, alloc, slot, size, Samples);
  } else {
    checked(wasm.jxl_first_bands(reader, slot, 1), DECODE_FAILURES);
    const capacity = Math.min(size, 65536);
    rgba = readCanvas(wasm, slot, alloc(capacity), capacity, new Uint8ClampedArray(size), DECODE_FAILURES);
  }
  return { ...about, rgba };
}

/** Reads all before the first picture. The module has its own copy of `file` by then. */
function open(module, file, maxPixels) {
  maxPixels = limited(maxPixels);
  const { wasm, alloc, input } = start(module, file);
  const { width, height, profile, profileSize, animated, sourceBits } = measure(wasm, alloc, input, file.length, maxPixels);
  const slot = alloc(8);
  const kept = checked(wasm.jxl_open_frames(input, file.length, maxPixels, slot, 1, profile, profileSize), DECODE_FAILURES);
  wasm.blood_free(input, file.length);
  const reader = new BigUint64Array(wasm.memory.buffer, slot, 1)[0];
  const icc = new Uint8Array(wasm.memory.buffer, profile, kept).slice();
  return { wasm, alloc, slot, reader, about: { width, height, icc, animated, sourceBits } };
}

/**
 * Decodes a JPEG XL file a few rows at a time, so that the pixels don't have to be in memory all at once. The few kinds
 * of files that can't be decoded by rows still take as much in the module as with `decode`. Of an animation, this is
 * the first frame.
 *
 * `rows` goes through the picture once, from top to bottom. Each step gives one or more whole rows, with 8 bits per
 * sample and colors as for `decode`. The next step empties that array, as waiting for the garbage collector can take
 * nearly as much memory as all pixels. To keep one, copy it or transfer its buffer.
 *
 * The file is decoded as you go. So you can stop early, and a damaged one can throw after some rows.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file Not needed anymore once this returns.
 * @param {{ maxPixels?: number }} [options] As for `decode`.
 * @returns {{ width: number, height: number, rows: Generator<Uint8ClampedArray<ArrayBuffer>, void, void>, icc: Uint8Array<ArrayBuffer>, animated: boolean, sourceBits: number }}
 */
export function decodeRows(module, file, { maxPixels = 64 * 1024 * 1024 } = {}) {
  const { wasm, alloc, slot, reader, about } = open(module, file, maxPixels);
  checked(wasm.jxl_first_bands(reader, slot, 1), DECODE_FAILURES);
  return { ...about, rows: rowsOf(wasm, alloc, slot, about.width * 4, about.height) };
}

/** The rows of the picture that `slot` has the handle to, in as many as fit a small window. */
function* rowsOf(wasm, alloc, slot, stride, height) {
  const handle = new BigUint64Array(wasm.memory.buffer, slot, 1)[0];
  const most = Math.max(1, Math.floor(65536 / stride));
  const window = alloc(most * stride);
  for (let y = 0; y < height; y += most) {
    const size = Math.min(most, height - y) * stride;
    checked(wasm.jxl_read_canvas(handle, window, size), DECODE_FAILURES);
    const rgba = new Uint8ClampedArray(wasm.memory.buffer, window, size).slice();
    yield rgba;
    // Frees it at once. Engines without `transfer` have no `detached` either.
    if (rgba.buffer.detached === false) rgba.buffer.transfer(0);
  }
}

/**
 * Decodes what is there of a JPEG XL file that is still loading. Returns `null` when that isn't enough to show
 * anything, which for small files lasts until the end.
 *
 * Parts without detail yet are blurred, or clear in lossless files. Each call starts over, so leave some time
 * between them, and use `decode` for the whole file. A damaged file can look like one that isn't all there.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} bytes The first bytes of the file.
 * @param {{ maxPixels?: number }} [options] As for `decode`.
 * @returns {{ width: number, height: number, rgba: Uint8ClampedArray<ArrayBuffer>, icc: Uint8Array<ArrayBuffer> } | null}
 */
export function decodePart(module, bytes, { maxPixels = 64 * 1024 * 1024 } = {}) {
  maxPixels = limited(maxPixels);
  const { wasm, alloc, input } = start(module, bytes);
  if (wasm.jxl_probe(input, bytes.length, maxPixels, alloc(20), 5) === -1) return null;
  const { width, height, profile, profileSize } = measure(wasm, alloc, input, bytes.length, maxPixels);
  const slot = alloc(8);
  const kept = wasm.jxl_begin_decode(input, bytes.length, maxPixels, true, slot, 1, profile, profileSize);
  if (kept === -4) return null;
  checked(kept, DECODE_FAILURES);
  const rgba = takePixels(wasm, alloc, slot, width * height * 4, Uint8ClampedArray);
  return { width, height, rgba, icc: new Uint8Array(wasm.memory.buffer, profile, kept).slice() };
}

/**
 * Repacks a JPEG file as JPEG XL without loss, which makes it about a fifth smaller. `decodeJpeg` restores it byte
 * for byte, so its metadata is kept too, such as where a photo was taken. Returns `null` for other files, and for
 * the few kinds of JPEG files that can't be repacked. `convert` takes most of those.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file
 * @param {{ maxPixels?: number }} [options] As for `decode`.
 * @returns {Uint8Array<ArrayBuffer> | null}
 */
export function encodeJpeg(module, file, { maxPixels = 64 * 1024 * 1024 } = {}) {
  return repacked(module, "jxl_encode_jpeg", file, maxPixels, file.length + 4096);
}

/**
 * Restores the JPEG file that `encodeJpeg` or `cjxl` made a JPEG XL file from, byte for byte. Returns `null` if it
 * wasn't made from one, or only from its pixels, as `convert` does.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file
 * @param {{ maxPixels?: number }} [options] As for `decode`.
 * @returns {Uint8Array<ArrayBuffer> | null}
 */
export function decodeJpeg(module, file, { maxPixels = 64 * 1024 * 1024 } = {}) {
  // Nearly always enough, as JPEG files are about a quarter larger.
  return repacked(module, "jxl_decode_jpeg", file, maxPixels, file.length * 2 + 4096);
}

/** What `name` makes of the file. It starts again with more room if the result has more than `room` bytes. */
function repacked(module, name, file, maxPixels, room) {
  const { wasm, alloc, input } = start(module, file);
  const output = alloc(room);
  const size = checked(wasm[name](input, file.length, limited(maxPixels), output, room), DECODE_FAILURES);
  if (size === 0) return null;
  if (size > room) return repacked(module, name, file, maxPixels, size);
  return new Uint8Array(wasm.memory.buffer, output, size).slice();
}

/**
 * Decodes all frames of an animation. A still picture has one, to show for 0 milliseconds.
 *
 * Play the frames `loops` times, or forever if that is 0. The rest is as for `decode`.
 *
 * @template {8 | 16} [B=8]
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file
 * @param {{ maxPixels?: number, bits?: B }} [options] The most pixels of all frames together. Each
 *   takes 4 bytes of memory here and 4 in the result, or 8 and 8 with `bits` 16.
 * @returns {{ width: number, height: number, icc: Uint8Array<ArrayBuffer>, loops: number, frames: { rgba: B extends 16 ? Uint16Array<ArrayBuffer> : Uint8ClampedArray<ArrayBuffer>, milliseconds: number }[] }}
 */
export function decodeFrames(module, file, { maxPixels = 64 * 1024 * 1024, bits = 8 } = {}) {
  maxPixels = limited(maxPixels);
  const { wasm, alloc, input } = start(module, file);
  const { width, height, profile, profileSize } = measure(wasm, alloc, input, file.length, maxPixels);
  const count = checked(wasm.jxl_count_frames(input, file.length, maxPixels), DECODE_FAILURES);
  if (width * height * count > maxPixels) checked(-3, DECODE_FAILURES);
  const size = width * height * 4;
  const Samples = samplesOf(bits);
  const output = alloc(size * count * Samples.BYTES_PER_ELEMENT);
  const times = alloc(count * 8);
  const loops = alloc(4);
  const run = bits === 16 ? wasm.jxl_decode_frames16 : wasm.jxl_decode_frames;
  const kept = checked(
    run(input, file.length, maxPixels, output, size * count, profile, profileSize, times, count, loops, 1),
    DECODE_FAILURES,
  );
  const { buffer } = wasm.memory;
  return {
    width,
    height,
    icc: new Uint8Array(buffer, profile, kept).slice(),
    loops: new Uint32Array(buffer, loops, 1)[0],
    frames: Array.from(new Float64Array(buffer, times, count), (milliseconds, i) => ({
      rgba: new Samples(buffer, output + i * size * Samples.BYTES_PER_ELEMENT, size).slice(),
      milliseconds,
    })),
  };
}

/** What holds samples of 8 or 16 bits. */
function samplesOf(bits) {
  if (bits !== 8 && bits !== 16) throw new RangeError("jxl: bits must be 8 or 16");
  return bits === 16 ? Uint16Array : Uint8ClampedArray;
}

/** The size of the picture, room for its profile, and whether it is an animation. */
function measure(wasm, alloc, input, length, maxPixels) {
  const info = alloc(20);
  checked(wasm.jxl_probe(input, length, maxPixels, info, 5), DECODE_FAILURES);
  const [width, height, profileSize, animated, sourceBits] = new Uint32Array(wasm.memory.buffer, info, 5);
  return { width, height, profile: alloc(Math.max(profileSize, 1)), profileSize, animated: animated === 1, sourceBits };
}

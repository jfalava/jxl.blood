/** Statuses `jxl_convert` returns instead of a length. */
const CONVERT_FAILURES = {
  "-1": "the input isn't an image this module can decode",
  "-2": "the image can't be encoded",
  "-3": "the result is larger than maxBytes",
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

/**
 * A fresh instance with `file` or pixels in its memory. Each call needs one, because WebAssembly memory never
 * shrinks.
 */
function start(module, file) {
  const { exports: wasm } = new WebAssembly.Instance(module, {});
  wasm.__wasm_call_ctors?.();
  const alloc = (size) => {
    const at = wasm.blood_alloc(size, 16) >>> 0;
    if (at === 0) throw new Error("jxl: out of memory");
    return at;
  };
  const input = alloc(file.length);
  new Uint8Array(wasm.memory.buffer).set(file, input);
  return { wasm, alloc, input };
}

/** Returns `status`, or throws what it means if it is below 0. */
function checked(status, failures) {
  if (status < 0) throw new Error(`jxl: ${failures[status]}`);
  return status;
}

/**
 * Converts a JPEG, PNG, WebP, GIF, BMP, QOI or PPM file to JPEG XL.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file
 * @param {{ quality?: number, maxSide?: number, maxBytes?: number }} [options] `maxSide` 0 keeps
 *   the size. Raise `maxBytes`, the most a result can take, for lossless images above about 30
 *   megapixels.
 * @returns {Uint8Array}
 */
export function convert(module, file, { quality = 90, maxSide = 0, maxBytes = 32 * 1024 * 1024 } = {}) {
  const { wasm, alloc, input } = start(module, file);
  const output = alloc(maxBytes);
  const size = checked(wasm.jxl_convert(input, file.length, maxSide, quality, output, maxBytes), CONVERT_FAILURES);
  return new Uint8Array(wasm.memory.buffer, output, size).slice();
}

/**
 * Encodes pixels as JPEG XL, such as those of a canvas's `getImageData`. They are red, green, blue and
 * alpha, in sRGB.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array | Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @param {{ quality?: number, maxBytes?: number }} [options] As for `convert`.
 * @returns {Uint8Array}
 */
export function encode(module, rgba, width, height, { quality = 90, maxBytes = 32 * 1024 * 1024 } = {}) {
  const { wasm, alloc, input } = start(module, rgba);
  const output = alloc(maxBytes);
  const size = checked(wasm.jxl_encode(input, rgba.length, width, height, quality, output, maxBytes), ENCODE_FAILURES);
  return new Uint8Array(wasm.memory.buffer, output, size).slice();
}

/**
 * Decodes a JPEG XL file. Of an animation, this is the first frame.
 *
 * `rgba` fits `new ImageData(rgba, width, height)`. It holds colors as the profile in `icc` means
 * them, or sRGB if that is empty. A canvas ignores the profile.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file
 * @param {{ maxPixels?: number }} [options] Decoding takes 20 to 35 bytes of memory per
 *   pixel, and up to about 100 if the file has layers or is an animation.
 * @returns {{ width: number, height: number, rgba: Uint8ClampedArray, icc: Uint8Array, animated: boolean }}
 */
export function decode(module, file, { maxPixels = 64 * 1024 * 1024 } = {}) {
  const { wasm, alloc, input } = start(module, file);
  const { width, height, profile, profileSize, animated } = probe(wasm, alloc, input, file.length, maxPixels);
  const size = width * height * 4;
  const output = alloc(size);
  const kept = checked(wasm.jxl_decode(input, file.length, maxPixels, output, size, profile, profileSize), DECODE_FAILURES);
  return {
    width,
    height,
    rgba: new Uint8ClampedArray(wasm.memory.buffer, output, size).slice(),
    icc: new Uint8Array(wasm.memory.buffer, profile, kept).slice(),
    animated,
  };
}

/**
 * Decodes all frames of an animation. A still picture has one, to show for 0 milliseconds.
 *
 * Play the frames `loops` times, or forever if that is 0. The rest is as for `decode`.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file
 * @param {{ maxPixels?: number }} [options] The most pixels of all frames together. Each takes 4
 *   bytes of memory here and 4 in the result.
 * @returns {{ width: number, height: number, icc: Uint8Array, loops: number, frames: { rgba: Uint8ClampedArray, milliseconds: number }[] }}
 */
export function decodeFrames(module, file, { maxPixels = 64 * 1024 * 1024 } = {}) {
  const { wasm, alloc, input } = start(module, file);
  const { width, height, profile, profileSize } = probe(wasm, alloc, input, file.length, maxPixels);
  const count = checked(wasm.jxl_count_frames(input, file.length, maxPixels), DECODE_FAILURES);
  if (width * height * count > maxPixels) checked(-3, DECODE_FAILURES);
  const size = width * height * 4;
  const output = alloc(size * count);
  const times = alloc(count * 8);
  const loops = alloc(4);
  const kept = checked(
    wasm.jxl_decode_frames(input, file.length, maxPixels, output, size * count, profile, profileSize, times, count, loops, 1),
    DECODE_FAILURES,
  );
  const { buffer } = wasm.memory;
  return {
    width,
    height,
    icc: new Uint8Array(buffer, profile, kept).slice(),
    loops: new Uint32Array(buffer, loops, 1)[0],
    frames: Array.from(new Float64Array(buffer, times, count), (milliseconds, i) => ({
      rgba: new Uint8ClampedArray(buffer, output + i * size, size).slice(),
      milliseconds,
    })),
  };
}

/** The size of the picture, room for its profile, and whether it is an animation. */
function probe(wasm, alloc, input, length, maxPixels) {
  const info = alloc(16);
  checked(wasm.jxl_probe(input, length, maxPixels, info, 4), DECODE_FAILURES);
  const [width, height, profileSize, animated] = new Uint32Array(wasm.memory.buffer, info, 4);
  return { width, height, profile: alloc(Math.max(profileSize, 1)), profileSize, animated: animated === 1 };
}

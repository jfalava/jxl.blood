/** Statuses `jxl_convert` returns instead of a length. */
const CONVERT_FAILURES = {
  "-1": "the input isn't an image this module can decode",
  "-2": "the image can't be encoded",
  "-3": "the result is larger than maxBytes",
};

/** Statuses `jxl_probe` and `jxl_decode` return instead of a length. */
const DECODE_FAILURES = {
  "-1": "the file is damaged, or isn't a JPEG XL file",
  "-2": "the file has something this decoder can't read, such as animation or noise",
  "-3": "the picture has more than maxPixels pixels",
};

/**
 * A fresh instance with `file` in its memory. Each call needs one, because WebAssembly memory never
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
 * Decodes a JPEG XL file with a still picture.
 *
 * `rgba` fits `new ImageData(rgba, width, height)`. It holds colors as the profile in `icc` means
 * them, or sRGB if that is empty. A canvas ignores the profile.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file
 * @param {{ maxPixels?: number }} [options] Decoding takes 20 to 35 bytes of memory per
 *   pixel, and up to about 100 if the file has layers.
 * @returns {{ width: number, height: number, rgba: Uint8ClampedArray, icc: Uint8Array }}
 */
export function decode(module, file, { maxPixels = 64 * 1024 * 1024 } = {}) {
  const { wasm, alloc, input } = start(module, file);
  const info = alloc(12);
  checked(wasm.jxl_probe(input, file.length, maxPixels, info, 3), DECODE_FAILURES);
  const [width, height, profileSize] = new Uint32Array(wasm.memory.buffer, info, 3);
  const size = width * height * 4;
  const output = alloc(size);
  const profile = alloc(Math.max(profileSize, 1));
  const kept = checked(wasm.jxl_decode(input, file.length, maxPixels, output, size, profile, profileSize), DECODE_FAILURES);
  return {
    width,
    height,
    rgba: new Uint8ClampedArray(wasm.memory.buffer, output, size).slice(),
    icc: new Uint8Array(wasm.memory.buffer, profile, kept).slice(),
  };
}

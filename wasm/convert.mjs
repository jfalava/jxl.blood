/** Statuses `jxl_convert` returns instead of a length. */
const FAILURES = {
  "-1": "the input isn't an image this module can decode",
  "-2": "the image can't be encoded",
  "-3": "the output buffer is too small",
};

/**
 * Converts a JPEG, PNG, WebP, GIF, BMP, QOI or PPM file to JPEG XL.
 * Each call uses a fresh instance, because WebAssembly memory never shrinks.
 *
 * @param {WebAssembly.Module} module
 * @param {Uint8Array} file
 * @param {{ quality?: number, maxSide?: number }} [options] `maxSide` 0 keeps the size.
 * @returns {Uint8Array}
 */
export function convert(module, file, { quality = 90, maxSide = 0 } = {}) {
  const { exports: wasm } = new WebAssembly.Instance(module, {});
  wasm.__wasm_call_ctors?.();
  const alloc = (size) => {
    const at = wasm.blood_alloc(size, 16) >>> 0;
    if (at === 0) throw new Error("jxl: out of memory");
    return at;
  };
  const input = alloc(file.length);
  new Uint8Array(wasm.memory.buffer).set(file, input);
  const capacity = 32 * 1024 * 1024;
  const output = alloc(capacity);
  const size = wasm.jxl_convert(input, file.length, maxSide, quality, output, capacity);
  if (size < 0) throw new Error(`jxl: ${FAILURES[size]}`);
  return new Uint8Array(wasm.memory.buffer, output, size).slice();
}

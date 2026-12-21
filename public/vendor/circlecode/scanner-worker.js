/**
 * WarpDrop CircleCode Web Worker Scanner
 * Uses the native Rust WebAssembly engine (68 KB) for ~5-10x faster mobile scanning,
 * with automatic fallback to pure JavaScript if WASM is unavailable.
 */

import { scanImageData, VERSION } from './circle-scanner.js';
import { ensureWasm, scanFrameWasm } from './wasm/index.js';

let wasmReady = false;
let wasmInitPromise = null;

function initEngine() {
  if (wasmInitPromise) return wasmInitPromise;
  wasmInitPromise = ensureWasm()
    .then(() => {
      wasmReady = true;
      return 'wasm';
    })
    .catch(() => {
      wasmReady = false;
      return 'js';
    });
  return wasmInitPromise;
}

// Start compiling WASM immediately when the worker spawns
initEngine();

self.onmessage = async function (e) {
  const { id, type, imageData, options } = e.data || {};

  if (type === 'ping') {
    const engine = await initEngine();
    self.postMessage({ id, type: 'pong', version: VERSION, engine });
    return;
  }

  if (imageData) {
    try {
      await initEngine();
      const aggressive = options && options.aggressive !== undefined ? Boolean(options.aggressive) : true;
      let res;
      if (wasmReady) {
        res = scanFrameWasm(imageData.data, imageData.width, imageData.height, aggressive);
      } else {
        res = scanImageData(imageData, options || {});
      }
      self.postMessage({ id, ok: true, result: res, engine: wasmReady ? 'wasm' : 'js' });
    } catch (err) {
      try {
        const res = scanImageData(imageData, options || {});
        self.postMessage({ id, ok: true, result: res, engine: 'js' });
      } catch (err2) {
        self.postMessage({ id, ok: false, error: err2.message || String(err2) });
      }
    }
  }
};

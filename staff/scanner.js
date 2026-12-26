let zxingLoadPromise = null;

function loadLocalZXing() {
  if (globalThis.ZXing) return Promise.resolve(globalThis.ZXing);
  if (zxingLoadPromise) return zxingLoadPromise;
  zxingLoadPromise = new Promise(resolve => {
    const existing = document.querySelector('script[src*="/staff/vendor/zxing.min.js"]');
    if (existing && globalThis.ZXing) return resolve(globalThis.ZXing);
    const script = existing || document.createElement('script');
    script.addEventListener('load', () => resolve(globalThis.ZXing || null), { once: true });
    script.addEventListener('error', () => resolve(null), { once: true });
    if (!existing) {
      script.src = '/staff/vendor/zxing.min.js';
      document.head.appendChild(script);
    }
  });
  return zxingLoadPromise;
}

async function createFrameDecoder() {
  if (globalThis.BarcodeDetector) {
    try {
      const wanted = ['qr_code', 'code_128', 'code_39', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'data_matrix'];
      const supported = typeof BarcodeDetector.getSupportedFormats === 'function'
        ? await BarcodeDetector.getSupportedFormats()
        : wanted;
      const formats = wanted.filter(f => supported.includes(f));
      const nativeDetector = new BarcodeDetector({ formats: formats.length ? formats : wanted });
      return async video => {
        const res = await nativeDetector.detect(video);
        return res?.[0]?.rawValue || null;
      };
    } catch {
      /* Fall through to local ZXing decoder */
    }
  }

  const ZXing = await loadLocalZXing();
  if (!ZXing?.MultiFormatReader) return null;

  const hints = new Map();
  hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
  if (ZXing.BarcodeFormat) {
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [
      ZXing.BarcodeFormat.QR_CODE,
      ZXing.BarcodeFormat.CODE_128,
      ZXing.BarcodeFormat.CODE_39,
      ZXing.BarcodeFormat.EAN_13,
      ZXing.BarcodeFormat.EAN_8,
      ZXing.BarcodeFormat.UPC_A,
      ZXing.BarcodeFormat.UPC_E,
      ZXing.BarcodeFormat.ITF,
      ZXing.BarcodeFormat.DATA_MATRIX,
    ].filter(Boolean));
  }
  const reader = new ZXing.MultiFormatReader();
  reader.setHints(hints);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  return async video => {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh || !ctx) return null;
    const scale = Math.min(1, 960 / Math.max(vw, vh));
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.drawImage(video, 0, 0, w, h);
    try {
      const source = new ZXing.HTMLCanvasElementLuminanceSource(canvas);
      const bitmap = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(source));
      const result = reader.decode(bitmap);
      return result?.getText?.() || null;
    } catch {
      return null;
    }
  };
}

export function scanInto(input, dialog) {
  return new Promise(async resolve => {
    const status = dialog.querySelector('[role=status]');
    const video = dialog.querySelector('video');
    let stream;
    let stopped = false;
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      resolve(value || '');
    };
    const stop = () => {
      stopped = true;
      stream?.getTracks().forEach(track => track.stop());
      video.srcObject = null;
    };
    dialog.onclose = () => {
      stop();
      input.focus();
      finish(input.value);
    };
    dialog.querySelector('button').onclick = () => dialog.close();
    if (!dialog.open) dialog.showModal();
    status.textContent = 'Starting camera…';

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Camera requires HTTPS (open the trycloudflare.com link on your phone) or enter the code manually.');
      }
      // Request camera immediately inside the user click gesture (required on iOS Safari).
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      if (stopped) {
        stop();
        return finish('');
      }
      video.setAttribute('playsinline', '');
      video.muted = true;
      video.srcObject = stream;
      await video.play();

      const decodeFrame = await createFrameDecoder();
      if (stopped) {
        stop();
        return finish('');
      }
      if (!decodeFrame) {
        throw new Error('Could not initialize local barcode decoder. Reload the page or enter the code manually.');
      }

      status.textContent = 'Place the bin or SKU label inside the camera view.';
      async function read() {
        if (stopped) return;
        try {
          const rawValue = await decodeFrame(video);
          if (rawValue) {
            input.value = rawValue.trim();
            input.dispatchEvent(new Event('input', { bubbles: true }));
            dialog.close();
            return;
          }
        } catch {
          /* Frame not ready; try the next frame. */
        }
        if (!stopped) setTimeout(read, 160);
      }
      read();
    } catch (error) {
      stop();
      status.textContent = error.name === 'NotAllowedError'
        ? 'Camera access was not granted. Allow camera permission in browser settings or enter the code manually.'
        : error.message;
    }
  });
}

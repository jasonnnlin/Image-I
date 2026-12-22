export const SUPPORTED_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'svg', 'avif',
  'tga', 'dds', 'tif', 'tiff', 'hdr', 'psd'
]);

function loadImageElement(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to load image'));
    };
    img.src = url;
  });
}

function extractPixelsViaWebGL(source, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, alpha: true });
  if (!gl) {
    const ctx = canvas.getContext('2d');
    ctx.drawImage(source, 0, 0, width, height);
    return new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer);
  }

  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);

  const pixels = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

  gl.deleteFramebuffer(fb);
  gl.deleteTexture(tex);
  return pixels;
}

function peekPngHeader(bytes) {
  if (bytes.length < 33) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) return null;

  let bitDepth = 8;
  let colorType = 6;
  let hasTrns = false;
  let pos = 8;

  while (pos + 8 <= bytes.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    if (type === 'IHDR' && pos + 18 <= bytes.length) {
      bitDepth = bytes[pos + 16];
      colorType = bytes[pos + 17];
    } else if (type === 'tRNS') {
      hasTrns = true;
    } else if (type === 'IDAT' || type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  return { bitDepth, colorType, hasTrns };
}

async function decodeBrowserNative(blob, ext, metaOverride = null) {
  const upper = ext.toUpperCase();
  if (ext === 'svg' || ext === 'ico') {
    const img = await loadImageElement(blob);
    const w = img.naturalWidth || 512;
    const h = img.naturalHeight || 512;
    const data = extractPixelsViaWebGL(img, w, h);
    return {
      width: w,
      height: h,
      data,
      isFloat: false,
      formatLabel: upper,
      hasAlpha: true,
      bitDepth: 8
    };
  }

  try {
    const bitmap = await createImageBitmap(blob, {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none'
    });
    const w = bitmap.width;
    const h = bitmap.height;
    const hasAlpha = metaOverride ? metaOverride.hasAlpha : ['webp', 'gif', 'avif', 'png'].includes(ext);

    const decoded = {
      width: w,
      height: h,
      bitmap,
      data: null,
      ensureData() {
        if (!this.data && this.bitmap) {
          this.data = extractPixelsViaWebGL(this.bitmap, this.width, this.height);
        }
        return this.data;
      },
      dispose() {
        if (this.bitmap) {
          try { this.bitmap.close(); } catch { }
          this.bitmap = null;
        }
      },
      isFloat: false,
      formatLabel: metaOverride ? metaOverride.formatLabel : upper,
      hasAlpha,
      bitDepth: metaOverride ? metaOverride.bitDepth : 8
    };
    return decoded;
  } catch {
    const img = await loadImageElement(blob);
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    const data = extractPixelsViaWebGL(img, w, h);
    return {
      width: w,
      height: h,
      data,
      isFloat: false,
      formatLabel: upper,
      hasAlpha: ext !== 'jpg' && ext !== 'jpeg' && ext !== 'bmp',
      bitDepth: 8
    };
  }
}

export async function decodeImageBlob(blob, filename) {
  const ext = (filename.split('.').pop() || '').toLowerCase();

  if (ext === 'png') {
    try {
      const headBuf = await blob.slice(0, 4096).arrayBuffer();
      const hdr = peekPngHeader(new Uint8Array(headBuf));
      // Fast native C++ decode when PNG has no alpha channel (Grayscale or RGB without tRNS)
      if (hdr && (hdr.colorType === 0 || hdr.colorType === 2) && !hdr.hasTrns) {
        const label = `PNG ${hdr.bitDepth}-bit ${hdr.colorType === 0 ? 'Gray' : 'RGB'}`;
        return await decodeBrowserNative(blob, ext, {
          formatLabel: label,
          hasAlpha: false,
          bitDepth: hdr.bitDepth
        });
      }
      const [{ decodePNG }, buf] = await Promise.all([import('./png.js'), blob.arrayBuffer()]);
      return await decodePNG(buf);
    } catch {
      return await decodeBrowserNative(blob, ext);
    }
  }
  if (ext === 'tga') {
    const [{ decodeTGA }, buf] = await Promise.all([import('./tga.js'), blob.arrayBuffer()]);
    return decodeTGA(buf);
  }
  if (ext === 'dds') {
    const [{ decodeDDS }, buf] = await Promise.all([import('./dds.js'), blob.arrayBuffer()]);
    return decodeDDS(buf);
  }
  if (ext === 'hdr') {
    const [{ decodeHDR }, buf] = await Promise.all([import('./hdr.js'), blob.arrayBuffer()]);
    return decodeHDR(buf);
  }
  if (ext === 'psd') {
    const [{ decodePSD }, buf] = await Promise.all([import('./psd.js'), blob.arrayBuffer()]);
    return decodePSD(buf);
  }
  if (ext === 'tif' || ext === 'tiff') {
    const [{ decodeTIFF }, buf] = await Promise.all([import('./tiff.js'), blob.arrayBuffer()]);
    return await decodeTIFF(buf);
  }

  return await decodeBrowserNative(blob, ext);
}

/**
 * Truevision TGA decoder
 * Supports Image Types:
 *  1: Uncompressed Color-mapped
 *  2: Uncompressed True-color (15/16/24/32-bit)
 *  3: Uncompressed Grayscale (8/16-bit)
 *  9: RLE Color-mapped
 * 10: RLE True-color (15/16/24/32-bit)
 * 11: RLE Grayscale (8/16-bit)
 */

export function decodeTGA(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes.length < 18) throw new Error('Invalid TGA file');

  const idLength = bytes[0];
  const colorMapType = bytes[1];
  const imageType = bytes[2];

  const cmFirstIndex = view.getUint16(3, true);
  const cmLength = view.getUint16(5, true);
  const cmEntrySize = bytes[7];

  const width = view.getUint16(12, true);
  const height = view.getUint16(14, true);
  const pixelDepth = bytes[16];
  const descriptor = bytes[17];

  if (!width || !height) throw new Error('Invalid TGA dimensions');

  const flipH = (descriptor & 0x10) !== 0;
  const topOrigin = (descriptor & 0x20) !== 0;
  const isRLE = imageType === 9 || imageType === 10 || imageType === 11;
  const baseType = isRLE ? imageType - 8 : imageType;

  if (![1, 2, 3].includes(baseType)) {
    throw new Error(`Unsupported TGA image type: ${imageType}`);
  }

  let offset = 18 + idLength;

  // Read color map if present
  let palette = null;
  if (colorMapType === 1 && cmLength > 0) {
    const cmBytesPerEntry = Math.ceil(cmEntrySize / 8);
    palette = new Uint8Array(cmLength * 4);
    for (let i = 0; i < cmLength; i++) {
      const p = offset + i * cmBytesPerEntry;
      let r = 0, g = 0, b = 0, a = 255;
      if (cmEntrySize === 24) {
        b = bytes[p]; g = bytes[p + 1]; r = bytes[p + 2];
      } else if (cmEntrySize === 32) {
        b = bytes[p]; g = bytes[p + 1]; r = bytes[p + 2]; a = bytes[p + 3];
      } else if (cmEntrySize === 15 || cmEntrySize === 16) {
        const v = bytes[p] | (bytes[p + 1] << 8);
        r = ((v >> 10) & 0x1f) * 255 / 31;
        g = ((v >> 5) & 0x1f) * 255 / 31;
        b = (v & 0x1f) * 255 / 31;
      }
      palette[i * 4] = r;
      palette[i * 4 + 1] = g;
      palette[i * 4 + 2] = b;
      palette[i * 4 + 3] = a;
    }
    offset += cmLength * cmBytesPerEntry;
  }

  const bytesPerPixel = Math.ceil(pixelDepth / 8);
  const totalPixels = width * height;
  const rawPixels = new Uint8Array(totalPixels * bytesPerPixel);

  if (!isRLE) {
    const needed = totalPixels * bytesPerPixel;
    rawPixels.set(bytes.subarray(offset, Math.min(bytes.length, offset + needed)));
  } else {
    let pxIdx = 0;
    let src = offset;
    while (pxIdx < totalPixels && src < bytes.length) {
      const packet = bytes[src++];
      const count = (packet & 0x7f) + 1;
      if (packet & 0x80) {
        // Run-length packet
        for (let i = 0; i < count && pxIdx < totalPixels; i++) {
          for (let b = 0; b < bytesPerPixel; b++) {
            rawPixels[pxIdx * bytesPerPixel + b] = bytes[src + b] ?? 0;
          }
          pxIdx++;
        }
        src += bytesPerPixel;
      } else {
        // Raw packet
        for (let i = 0; i < count && pxIdx < totalPixels; i++) {
          for (let b = 0; b < bytesPerPixel; b++) {
            rawPixels[pxIdx * bytesPerPixel + b] = bytes[src++] ?? 0;
          }
          pxIdx++;
        }
      }
    }
  }

  const rgba = new Uint8Array(totalPixels * 4);
  for (let y = 0; y < height; y++) {
    const dstY = topOrigin ? y : (height - 1 - y);
    for (let x = 0; x < width; x++) {
      const dstX = flipH ? (width - 1 - x) : x;
      const srcOff = (y * width + x) * bytesPerPixel;
      const dstOff = (dstY * width + dstX) * 4;

      if (baseType === 1 && palette) {
        let idx = rawPixels[srcOff] - cmFirstIndex;
        if (bytesPerPixel === 2) {
          idx = (rawPixels[srcOff] | (rawPixels[srcOff + 1] << 8)) - cmFirstIndex;
        }
        const pOff = Math.max(0, Math.min(cmLength - 1, idx)) * 4;
        rgba[dstOff] = palette[pOff];
        rgba[dstOff + 1] = palette[pOff + 1];
        rgba[dstOff + 2] = palette[pOff + 2];
        rgba[dstOff + 3] = palette[pOff + 3];
      } else if (baseType === 3) {
        const g = rawPixels[srcOff];
        const a = bytesPerPixel === 2 ? rawPixels[srcOff + 1] : 255;
        rgba[dstOff] = g;
        rgba[dstOff + 1] = g;
        rgba[dstOff + 2] = g;
        rgba[dstOff + 3] = a;
      } else if (baseType === 2) {
        if (pixelDepth === 32) {
          rgba[dstOff] = rawPixels[srcOff + 2];
          rgba[dstOff + 1] = rawPixels[srcOff + 1];
          rgba[dstOff + 2] = rawPixels[srcOff];
          rgba[dstOff + 3] = rawPixels[srcOff + 3];
        } else if (pixelDepth === 24) {
          rgba[dstOff] = rawPixels[srcOff + 2];
          rgba[dstOff + 1] = rawPixels[srcOff + 1];
          rgba[dstOff + 2] = rawPixels[srcOff];
          rgba[dstOff + 3] = 255;
        } else if (pixelDepth === 16 || pixelDepth === 15) {
          const v = rawPixels[srcOff] | (rawPixels[srcOff + 1] << 8);
          rgba[dstOff] = Math.round(((v >> 10) & 0x1f) * 255 / 31);
          rgba[dstOff + 1] = Math.round(((v >> 5) & 0x1f) * 255 / 31);
          rgba[dstOff + 2] = Math.round((v & 0x1f) * 255 / 31);
          rgba[dstOff + 3] = pixelDepth === 16 && (descriptor & 0x0f) === 1 ? ((v & 0x8000) ? 255 : 0) : 255;
        }
      }
    }
  }

  const hasAlpha = pixelDepth === 32 || (baseType === 3 && pixelDepth === 16) || (baseType === 1 && cmEntrySize === 32);
  return {
    width,
    height,
    data: rgba,
    isFloat: false,
    formatLabel: `TGA ${pixelDepth}-bit${isRLE ? ' RLE' : ''}`,
    hasAlpha,
    bitDepth: pixelDepth === 16 || pixelDepth === 15 ? 5 : 8
  };
}

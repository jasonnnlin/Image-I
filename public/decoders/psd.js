/**
 * Adobe Photoshop (.psd) composite ImageData decoder
 * Supports 8-bit & 16-bit Grayscale, RGB, RGBA, and basic CMYK composite preview
 * Supports Raw (0) and RLE PackBits (1) compression.
 */

export function decodePSD(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  if (bytes.length < 26 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== '8BPS') {
    throw new Error('Invalid PSD signature');
  }

  const version = view.getUint16(4, false);
  const channels = view.getUint16(12, false);
  const height = view.getUint32(14, false);
  const width = view.getUint32(18, false);
  const depth = view.getUint16(22, false);
  const colorMode = view.getUint16(24, false);

  if (depth !== 8 && depth !== 16) {
    throw new Error(`Unsupported PSD bit depth: ${depth}`);
  }

  let pos = 26;
  // Color Mode Data Section
  const colorModeLen = view.getUint32(pos, false);
  pos += 4 + colorModeLen;
  // Image Resources Section
  const resourcesLen = view.getUint32(pos, false);
  pos += 4 + resourcesLen;
  // Layer and Mask Information Section
  const layerMaskLen = version === 2 ? Number(view.getBigUint64(pos, false)) : view.getUint32(pos, false);
  pos += (version === 2 ? 8 : 4) + layerMaskLen;

  if (pos + 2 > bytes.length) throw new Error('PSD missing composite image data');

  const compression = view.getUint16(pos, false);
  pos += 2;

  const bytesPerSample = depth === 16 ? 2 : 1;
  const rowBytes = width * bytesPerSample;
  const channelCount = Math.min(channels, 4);
  const planeData = new Array(channelCount);

  if (compression === 0) {
    // Raw uncompressed planar data
    const planeBytes = rowBytes * height;
    for (let c = 0; c < channelCount; c++) {
      planeData[c] = bytes.subarray(pos + c * planeBytes, pos + (c + 1) * planeBytes);
    }
  } else if (compression === 1) {
    // RLE PackBits compressed scanlines
    const countSize = version === 2 ? 4 : 2;
    const lineCounts = new Uint32Array(channels * height);
    for (let i = 0; i < channels * height; i++) {
      lineCounts[i] = countSize === 4 ? view.getUint32(pos, false) : view.getUint16(pos, false);
      pos += countSize;
    }

    for (let c = 0; c < channels; c++) {
      const plane = c < channelCount ? new Uint8Array(rowBytes * height) : null;
      for (let y = 0; y < height; y++) {
        const lineBytes = lineCounts[c * height + y];
        const lineEnd = pos + lineBytes;
        if (plane) {
          let dst = y * rowBytes;
          const rowEnd = dst + rowBytes;
          let p = pos;
          while (p < lineEnd && dst < rowEnd) {
            const n = (bytes[p++] << 24) >> 24; // signed int8
            if (n >= 0) {
              const count = n + 1;
              for (let k = 0; k < count && dst < rowEnd; k++) {
                plane[dst++] = bytes[p++];
              }
            } else if (n !== -128) {
              const count = -n + 1;
              const val = bytes[p++];
              for (let k = 0; k < count && dst < rowEnd; k++) {
                plane[dst++] = val;
              }
            }
          }
        }
        pos = lineEnd;
      }
      if (plane) planeData[c] = plane;
    }
  } else {
    throw new Error(`Unsupported PSD compression mode: ${compression}`);
  }

  const rgba = new Uint8Array(width * height * 4);
  const step = bytesPerSample;

  for (let i = 0; i < width * height; i++) {
    const s = i * step;
    const d = i * 4;
    if (colorMode === 1) {
      // Grayscale
      const g = planeData[0][s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = channelCount >= 2 ? planeData[1][s] : 255;
    } else if (colorMode === 4 && channelCount >= 4) {
      // CMYK (inverted in PSD)
      const cVal = 1 - planeData[0][s] / 255;
      const mVal = 1 - planeData[1][s] / 255;
      const yVal = 1 - planeData[2][s] / 255;
      const kVal = 1 - planeData[3][s] / 255;
      rgba[d] = Math.round(255 * (1 - cVal) * (1 - kVal));
      rgba[d + 1] = Math.round(255 * (1 - mVal) * (1 - kVal));
      rgba[d + 2] = Math.round(255 * (1 - yVal) * (1 - kVal));
      rgba[d + 3] = 255;
    } else {
      // RGB / RGBA
      rgba[d] = planeData[0]?.[s] ?? 0;
      rgba[d + 1] = planeData[1]?.[s] ?? 0;
      rgba[d + 2] = planeData[2]?.[s] ?? 0;
      rgba[d + 3] = channelCount >= 4 ? planeData[3][s] : 255;
    }
  }

  const modeNames = { 1: 'Gray', 3: channelCount >= 4 ? 'RGBA' : 'RGB', 4: 'CMYK' };
  return {
    width,
    height,
    data: rgba,
    isFloat: false,
    formatLabel: `PSD ${depth}-bit ${modeNames[colorMode] || 'RGB'}`,
    hasAlpha: (colorMode === 3 && channelCount >= 4) || (colorMode === 1 && channelCount >= 2),
    bitDepth: depth
  };
}

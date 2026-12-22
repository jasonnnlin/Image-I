/**
 * DirectDraw Surface (.dds) decoder
 * Supports DXT1 (BC1), DXT3 (BC2), DXT5 (BC3), ATI1 (BC4), ATI2 (BC5),
 * DX10 extended header for common formats, and uncompressed 24/32/8-bit formats.
 */

function rgb565ToRgb888(c) {
  const r = ((c >> 11) & 0x1f);
  const g = ((c >> 5) & 0x3f);
  const b = (c & 0x1f);
  return [
    (r << 3) | (r >> 2),
    (g << 2) | (g >> 4),
    (b << 3) | (b >> 2)
  ];
}

function decodeBC1Block(src, off) {
  const c0 = src[off] | (src[off + 1] << 8);
  const c1 = src[off + 2] | (src[off + 3] << 8);
  const [r0, g0, b0] = rgb565ToRgb888(c0);
  const [r1, g1, b1] = rgb565ToRgb888(c1);

  const colors = [
    [r0, g0, b0, 255],
    [r1, g1, b1, 255],
    [0, 0, 0, 255],
    [0, 0, 0, 255]
  ];

  if (c0 > c1) {
    colors[2] = [Math.round((2 * r0 + r1) / 3), Math.round((2 * g0 + g1) / 3), Math.round((2 * b0 + b1) / 3), 255];
    colors[3] = [Math.round((r0 + 2 * r1) / 3), Math.round((g0 + 2 * g1) / 3), Math.round((b0 + 2 * b1) / 3), 255];
  } else {
    colors[2] = [Math.round((r0 + r1) / 2), Math.round((g0 + g1) / 2), Math.round((b0 + b1) / 2), 255];
    colors[3] = [0, 0, 0, 0];
  }

  const bits = src[off + 4] | (src[off + 5] << 8) | (src[off + 6] << 16) | (src[off + 7] << 24);
  const out = new Uint8Array(64);
  for (let i = 0; i < 16; i++) {
    const code = (bits >>> (i * 2)) & 0x3;
    const c = colors[code];
    out[i * 4] = c[0];
    out[i * 4 + 1] = c[1];
    out[i * 4 + 2] = c[2];
    out[i * 4 + 3] = c[3];
  }
  return out;
}

function decodeBC4Channel(src, off) {
  const a0 = src[off];
  const a1 = src[off + 1];
  const table = new Uint8Array(8);
  table[0] = a0;
  table[1] = a1;
  if (a0 > a1) {
    for (let i = 1; i <= 6; i++) {
      table[i + 1] = Math.round(((7 - i) * a0 + i * a1) / 7);
    }
  } else {
    for (let i = 1; i <= 4; i++) {
      table[i + 1] = Math.round(((5 - i) * a0 + i * a1) / 5);
    }
    table[6] = 0;
    table[7] = 255;
  }

  // 48 bits of 3-bit indices (6 bytes)
  const out = new Uint8Array(16);
  let lo = src[off + 2] | (src[off + 3] << 8) | (src[off + 4] << 16);
  let hi = src[off + 5] | (src[off + 6] << 8) | (src[off + 7] << 16);
  for (let i = 0; i < 8; i++) {
    out[i] = table[(lo >>> (i * 3)) & 0x7];
    out[i + 8] = table[(hi >>> (i * 3)) & 0x7];
  }
  return out;
}

function writeBlock4x4(dst, width, height, bx, by, blockRgba) {
  for (let py = 0; py < 4; py++) {
    const y = by * 4 + py;
    if (y >= height) continue;
    for (let px = 0; px < 4; px++) {
      const x = bx * 4 + px;
      if (x >= width) continue;
      const srcIdx = (py * 4 + px) * 4;
      const dstIdx = (y * width + x) * 4;
      dst[dstIdx] = blockRgba[srcIdx];
      dst[dstIdx + 1] = blockRgba[srcIdx + 1];
      dst[dstIdx + 2] = blockRgba[srcIdx + 2];
      dst[dstIdx + 3] = blockRgba[srcIdx + 3];
    }
  }
}

export function decodeDDS(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  if (bytes.length < 128 || view.getUint32(0, true) !== 0x20534444) {
    throw new Error('Invalid DDS magic header');
  }

  const height = view.getUint32(12, true);
  const width = view.getUint32(16, true);
  const pfFlags = view.getUint32(80, true);
  const fourCC = String.fromCharCode(bytes[84], bytes[85], bytes[86], bytes[87]);
  const rgbBitCount = view.getUint32(88, true);
  const rMask = view.getUint32(92, true);
  const gMask = view.getUint32(96, true);
  const bMask = view.getUint32(100, true);
  const aMask = view.getUint32(104, true);

  let dataOffset = 128;
  let format = fourCC;

  if ((pfFlags & 0x4) && fourCC === 'DX10') {
    const dxgiFormat = view.getUint32(128, true);
    dataOffset = 148;
    // Map common DXGI_FORMAT values
    if (dxgiFormat >= 70 && dxgiFormat <= 72) format = 'DXT1';
    else if (dxgiFormat >= 73 && dxgiFormat <= 75) format = 'DXT3';
    else if (dxgiFormat >= 76 && dxgiFormat <= 78) format = 'DXT5';
    else if (dxgiFormat >= 79 && dxgiFormat <= 81) format = 'BC4U';
    else if (dxgiFormat >= 82 && dxgiFormat <= 84) format = 'BC5U';
    else if (dxgiFormat >= 27 && dxgiFormat <= 32) format = 'RGBA8';
    else if (dxgiFormat === 87 || dxgiFormat === 91) format = 'BGRA8';
    else throw new Error(`Unsupported DXGI format ID: ${dxgiFormat}`);
  }

  const rgba = new Uint8Array(width * height * 4);
  const bw = Math.max(1, Math.ceil(width / 4));
  const bh = Math.max(1, Math.ceil(height / 4));

  if ((pfFlags & 0x4) || format !== fourCC) {
    if (format === 'DXT1') {
      let off = dataOffset;
      for (let by = 0; by < bh; by++) {
        for (let bx = 0; bx < bw; bx++) {
          const blk = decodeBC1Block(bytes, off);
          writeBlock4x4(rgba, width, height, bx, by, blk);
          off += 8;
        }
      }
      return { width, height, data: rgba, isFloat: false, formatLabel: 'DDS DXT1 (BC1)', hasAlpha: true, bitDepth: 8 };
    }

    if (format === 'DXT3') {
      let off = dataOffset;
      for (let by = 0; by < bh; by++) {
        for (let bx = 0; bx < bw; bx++) {
          const blk = decodeBC1Block(bytes, off + 8);
          for (let i = 0; i < 16; i++) {
            const byteVal = bytes[off + (i >> 1)];
            const nibble = (i & 1) ? (byteVal >> 4) : (byteVal & 0xf);
            blk[i * 4 + 3] = nibble * 17;
          }
          writeBlock4x4(rgba, width, height, bx, by, blk);
          off += 16;
        }
      }
      return { width, height, data: rgba, isFloat: false, formatLabel: 'DDS DXT3 (BC2)', hasAlpha: true, bitDepth: 8 };
    }

    if (format === 'DXT5') {
      let off = dataOffset;
      for (let by = 0; by < bh; by++) {
        for (let bx = 0; bx < bw; bx++) {
          const alphas = decodeBC4Channel(bytes, off);
          const blk = decodeBC1Block(bytes, off + 8);
          for (let i = 0; i < 16; i++) {
            blk[i * 4 + 3] = alphas[i];
          }
          writeBlock4x4(rgba, width, height, bx, by, blk);
          off += 16;
        }
      }
      return { width, height, data: rgba, isFloat: false, formatLabel: 'DDS DXT5 (BC3)', hasAlpha: true, bitDepth: 8 };
    }

    if (format === 'ATI1' || format === 'BC4U') {
      let off = dataOffset;
      const blk = new Uint8Array(64);
      for (let by = 0; by < bh; by++) {
        for (let bx = 0; bx < bw; bx++) {
          const ch = decodeBC4Channel(bytes, off);
          for (let i = 0; i < 16; i++) {
            blk[i * 4] = ch[i];
            blk[i * 4 + 1] = ch[i];
            blk[i * 4 + 2] = ch[i];
            blk[i * 4 + 3] = 255;
          }
          writeBlock4x4(rgba, width, height, bx, by, blk);
          off += 8;
        }
      }
      return { width, height, data: rgba, isFloat: false, formatLabel: 'DDS BC4 (ATI1)', hasAlpha: false, bitDepth: 8 };
    }

    if (format === 'ATI2' || format === 'BC5U') {
      let off = dataOffset;
      const blk = new Uint8Array(64);
      for (let by = 0; by < bh; by++) {
        for (let bx = 0; bx < bw; bx++) {
          const rCh = decodeBC4Channel(bytes, off);
          const gCh = decodeBC4Channel(bytes, off + 8);
          for (let i = 0; i < 16; i++) {
            const nx = (rCh[i] / 255) * 2 - 1;
            const ny = (gCh[i] / 255) * 2 - 1;
            const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
            blk[i * 4] = rCh[i];
            blk[i * 4 + 1] = gCh[i];
            blk[i * 4 + 2] = Math.round((nz * 0.5 + 0.5) * 255);
            blk[i * 4 + 3] = 255;
          }
          writeBlock4x4(rgba, width, height, bx, by, blk);
          off += 16;
        }
      }
      return { width, height, data: rgba, isFloat: false, formatLabel: 'DDS BC5 (Normal)', hasAlpha: false, bitDepth: 8 };
    }

    if (format === 'RGBA8' || format === 'BGRA8') {
      const total = width * height;
      const isBgra = format === 'BGRA8';
      for (let i = 0; i < total; i++) {
        const s = dataOffset + i * 4;
        const d = i * 4;
        rgba[d] = bytes[s + (isBgra ? 2 : 0)];
        rgba[d + 1] = bytes[s + 1];
        rgba[d + 2] = bytes[s + (isBgra ? 0 : 2)];
        rgba[d + 3] = bytes[s + 3];
      }
      return { width, height, data: rgba, isFloat: false, formatLabel: `DDS ${format}`, hasAlpha: true, bitDepth: 8 };
    }

    throw new Error(`Unsupported DDS FourCC: ${format}`);
  }

  // Uncompressed RGB/RGBA/Luminance
  const bpp = Math.ceil(rgbBitCount / 8);
  const total = width * height;
  const shiftOf = (mask) => {
    if (!mask) return 0;
    let s = 0;
    let m = mask >>> 0;
    while ((m & 1) === 0) { m >>>= 1; s++; }
    return s;
  };
  const rShift = shiftOf(rMask);
  const gShift = shiftOf(gMask);
  const bShift = shiftOf(bMask);
  const aShift = shiftOf(aMask);

  for (let i = 0; i < total; i++) {
    const s = dataOffset + i * bpp;
    const d = i * 4;
    if (bpp === 1) {
      const v = bytes[s];
      rgba[d] = v; rgba[d + 1] = v; rgba[d + 2] = v; rgba[d + 3] = 255;
    } else if (bpp === 3) {
      const isBgr = bMask === 0xff;
      rgba[d] = bytes[s + (isBgr ? 2 : 0)];
      rgba[d + 1] = bytes[s + 1];
      rgba[d + 2] = bytes[s + (isBgr ? 0 : 2)];
      rgba[d + 3] = 255;
    } else if (bpp === 4) {
      const val = view.getUint32(s, true);
      rgba[d] = rMask ? ((val >>> rShift) & 0xff) : 0;
      rgba[d + 1] = gMask ? ((val >>> gShift) & 0xff) : 0;
      rgba[d + 2] = bMask ? ((val >>> bShift) & 0xff) : 0;
      rgba[d + 3] = aMask ? ((val >>> aShift) & 0xff) : 255;
    }
  }

  return {
    width,
    height,
    data: rgba,
    isFloat: false,
    formatLabel: `DDS ${rgbBitCount}-bit`,
    hasAlpha: Boolean(aMask),
    bitDepth: 8
  };
}

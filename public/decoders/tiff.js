/**
 * TIFF (.tif / .tiff) decoder
 * Supports Little-Endian (II) & Big-Endian (MM), 8-bit & 16-bit Grayscale/RGB/RGBA,
 * Compression: 1 (Uncompressed), 5 (LZW), 8/32946 (Deflate), 32773 (PackBits).
 */

async function decompressDeflate(bytes) {
  try {
    const ds = new DecompressionStream('deflate');
    const w = ds.writable.getWriter();
    w.write(bytes);
    w.close();
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  } catch {
    const ds = new DecompressionStream('deflate-raw');
    const w = ds.writable.getWriter();
    w.write(bytes);
    w.close();
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  }
}

function decodePackBits(src, expectedLen) {
  const out = new Uint8Array(expectedLen);
  let s = 0;
  let d = 0;
  while (s < src.length && d < expectedLen) {
    const n = (src[s++] << 24) >> 24;
    if (n >= 0) {
      const count = n + 1;
      for (let i = 0; i < count && d < expectedLen && s < src.length; i++) {
        out[d++] = src[s++];
      }
    } else if (n !== -128) {
      const count = -n + 1;
      const val = src[s++];
      for (let i = 0; i < count && d < expectedLen; i++) {
        out[d++] = val;
      }
    }
  }
  return out;
}

function decodeLZW(src) {
  const out = [];
  let bitPos = 0;
  let codeSize = 9;
  const CLEAR = 256;
  const EOI = 257;
  let table = [];

  function resetTable() {
    table = new Array(4096);
    for (let i = 0; i < 256; i++) table[i] = [i];
    table[CLEAR] = [];
    table[EOI] = [];
    codeSize = 9;
  }

  function nextCode() {
    const bytePos = bitPos >> 3;
    if (bytePos >= src.length) return EOI;
    const shift = bitPos & 7;
    const b0 = src[bytePos] ?? 0;
    const b1 = src[bytePos + 1] ?? 0;
    const b2 = src[bytePos + 2] ?? 0;
    const word = (b0 << 16) | (b1 << 8) | b2;
    const code = (word >> (24 - shift - codeSize)) & ((1 << codeSize) - 1);
    bitPos += codeSize;
    return code;
  }

  resetTable();
  let nextIdx = 258;
  let oldCode = -1;

  while (true) {
    const code = nextCode();
    if (code === EOI) break;
    if (code === CLEAR) {
      resetTable();
      nextIdx = 258;
      oldCode = nextCode();
      if (oldCode === EOI) break;
      out.push(...table[oldCode]);
      continue;
    }

    let entry;
    if (code < nextIdx && table[code]) {
      entry = table[code];
    } else if (code === nextIdx && oldCode >= 0) {
      entry = [...table[oldCode], table[oldCode][0]];
    } else {
      break;
    }

    out.push(...entry);
    if (oldCode >= 0 && nextIdx < 4096) {
      table[nextIdx++] = [...table[oldCode], entry[0]];
      if (nextIdx === 511) codeSize = 10;
      else if (nextIdx === 1023) codeSize = 11;
      else if (nextIdx === 2047) codeSize = 12;
    }
    oldCode = code;
  }

  return new Uint8Array(out);
}

export async function decodeTIFF(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes.length < 8) throw new Error('Invalid TIFF');

  const endianMarker = String.fromCharCode(bytes[0], bytes[1]);
  const le = endianMarker === 'II';
  if (!le && endianMarker !== 'MM') throw new Error('Invalid TIFF byte order');
  if (view.getUint16(2, le) !== 42) throw new Error('Invalid TIFF magic');

  const ifdOffset = view.getUint32(4, le);
  const entryCount = view.getUint16(ifdOffset, le);

  const tags = new Map();
  const typeSizes = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

  for (let i = 0; i < entryCount; i++) {
    const base = ifdOffset + 2 + i * 12;
    const tag = view.getUint16(base, le);
    const type = view.getUint16(base + 2, le);
    const count = view.getUint32(base + 4, le);
    const elemSize = typeSizes[type] || 1;
    const totalBytes = count * elemSize;
    const valOffset = totalBytes <= 4 ? base + 8 : view.getUint32(base + 8, le);

    const vals = [];
    for (let k = 0; k < count; k++) {
      const p = valOffset + k * elemSize;
      if (type === 1 || type === 7) vals.push(bytes[p]);
      else if (type === 3) vals.push(view.getUint16(p, le));
      else if (type === 4) vals.push(view.getUint32(p, le));
      else vals.push(view.getUint32(p, le));
    }
    tags.set(tag, vals);
  }

  const width = tags.get(256)?.[0] || 0;
  const height = tags.get(257)?.[0] || 0;
  const bitsPerSampleArr = tags.get(258) || [8];
  const compression = tags.get(259)?.[0] || 1;
  const photometric = tags.get(262)?.[0] ?? 2;
  const stripOffsets = tags.get(273) || [];
  const samplesPerPixel = tags.get(277)?.[0] || bitsPerSampleArr.length || 3;
  const rowsPerStrip = tags.get(278)?.[0] || height;
  const stripByteCounts = tags.get(279) || [];
  const predictor = tags.get(317)?.[0] || 1;

  if (!width || !height || stripOffsets.length === 0) {
    throw new Error('Unsupported or tiled TIFF layout');
  }

  const bitDepth = bitsPerSampleArr[0] || 8;
  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const rgba = new Uint8Array(width * height * 4);

  let currentY = 0;
  for (let s = 0; s < stripOffsets.length && currentY < height; s++) {
    const rowsInThisStrip = Math.min(rowsPerStrip, height - currentY);
    const expectedBytes = rowsInThisStrip * width * samplesPerPixel * bytesPerSample;
    const start = stripOffsets[s];
    const len = stripByteCounts[s] ?? Math.min(bytes.length - start, expectedBytes);
    const slice = bytes.subarray(start, start + len);

    let stripData;
    if (compression === 1) stripData = slice;
    else if (compression === 5) stripData = decodeLZW(slice);
    else if (compression === 8 || compression === 32946) stripData = await decompressDeflate(slice);
    else if (compression === 32773) stripData = decodePackBits(slice, expectedBytes);
    else throw new Error(`Unsupported TIFF compression: ${compression}`);

    // Horizontal differencing predictor (2)
    if (predictor === 2 && bytesPerSample === 1) {
      const rowStride = width * samplesPerPixel;
      for (let r = 0; r < rowsInThisStrip; r++) {
        const rStart = r * rowStride;
        for (let c = samplesPerPixel; c < rowStride; c++) {
          stripData[rStart + c] = (stripData[rStart + c] + stripData[rStart + c - samplesPerPixel]) & 0xff;
        }
      }
    }

    for (let r = 0; r < rowsInThisStrip; r++) {
      const y = currentY + r;
      for (let x = 0; x < width; x++) {
        const px = (r * width + x) * samplesPerPixel * bytesPerSample;
        const dst = (y * width + x) * 4;
        const readSample = (ch) => {
          const off = px + ch * bytesPerSample;
          if (bytesPerSample === 2) {
            return le ? (stripData[off + 1] ?? 0) : (stripData[off] ?? 0);
          }
          return stripData[off] ?? 0;
        };

        if (samplesPerPixel === 1) {
          const v = photometric === 0 ? 255 - readSample(0) : readSample(0);
          rgba[dst] = v; rgba[dst + 1] = v; rgba[dst + 2] = v; rgba[dst + 3] = 255;
        } else if (samplesPerPixel === 2) {
          const v = photometric === 0 ? 255 - readSample(0) : readSample(0);
          rgba[dst] = v; rgba[dst + 1] = v; rgba[dst + 2] = v; rgba[dst + 3] = readSample(1);
        } else {
          rgba[dst] = readSample(0);
          rgba[dst + 1] = readSample(1);
          rgba[dst + 2] = readSample(2);
          rgba[dst + 3] = samplesPerPixel >= 4 ? readSample(3) : 255;
        }
      }
    }
    currentY += rowsInThisStrip;
  }

  return {
    width,
    height,
    data: rgba,
    isFloat: false,
    formatLabel: `TIFF ${bitDepth}-bit`,
    hasAlpha: samplesPerPixel >= 4 || samplesPerPixel === 2,
    bitDepth
  };
}

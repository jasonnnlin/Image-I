/**
 * Exact unpremultiplied PNG decoder using Web Compression Streams.
 * Supports Color Types: 0 (Grayscale), 2 (RGB), 3 (Indexed/PLTE), 4 (Gray+Alpha), 6 (RGBA)
 * Supports Bit Depths: 1, 2, 4, 8, 16 and Adam7 interlacing + tRNS transparency.
 */

async function inflateZlib(bytes) {
  try {
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const buf = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    // Fallback: strip 2-byte zlib header (and 4-byte Adler-32 trailer) for deflate-raw
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(bytes.subarray(2, Math.max(2, bytes.length - 4)));
    writer.close();
    const buf = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(buf);
  }
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterPass(raw, offset, w, h, bpp, bitDepth, channels) {
  if (w === 0 || h === 0) return { pixels: new Uint8Array(0), nextOffset: offset };
  const rowBytes = Math.ceil((w * channels * bitDepth) / 8);
  const out = new Uint8Array(h * rowBytes);
  let pos = offset;

  for (let y = 0; y < h; y++) {
    const filterType = raw[pos++];
    const rowStart = y * rowBytes;
    const prevStart = (y - 1) * rowBytes;

    for (let x = 0; x < rowBytes; x++) {
      const val = raw[pos++];
      const a = x >= bpp ? out[rowStart + x - bpp] : 0;
      const b = y > 0 ? out[prevStart + x] : 0;
      const c = (x >= bpp && y > 0) ? out[prevStart + x - bpp] : 0;

      let recon = val;
      if (filterType === 1) recon = (val + a) & 0xff;
      else if (filterType === 2) recon = (val + b) & 0xff;
      else if (filterType === 3) recon = (val + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) recon = (val + paethPredictor(a, b, c)) & 0xff;

      out[rowStart + x] = recon;
    }
  }
  return { pixels: out, nextOffset: pos };
}

function decodeSamplesToRGBA(scanlines, w, h, bitDepth, colorType, palette, trns) {
  const rgba = new Uint8Array(w * h * 4);
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const rowBytes = Math.ceil((w * channels * bitDepth) / 8);

  const trnsGray = (colorType === 0 && trns && trns.length >= 2) ? ((trns[0] << 8) | trns[1]) : -1;
  const trnsR = (colorType === 2 && trns && trns.length >= 6) ? ((trns[0] << 8) | trns[1]) : -1;
  const trnsG = (colorType === 2 && trns && trns.length >= 6) ? ((trns[2] << 8) | trns[3]) : -1;
  const trnsB = (colorType === 2 && trns && trns.length >= 6) ? ((trns[4] << 8) | trns[5]) : -1;

  for (let y = 0; y < h; y++) {
    const rowStart = y * rowBytes;
    for (let x = 0; x < w; x++) {
      const dst = (y * w + x) * 4;

      if (colorType === 3) {
        // Palette indexed (bitDepth 1, 2, 4, 8)
        let idx = 0;
        if (bitDepth === 8) {
          idx = scanlines[rowStart + x];
        } else {
          const samplesPerByte = 8 / bitDepth;
          const byteVal = scanlines[rowStart + Math.floor(x / samplesPerByte)];
          const shift = 8 - bitDepth * ((x % samplesPerByte) + 1);
          idx = (byteVal >> shift) & ((1 << bitDepth) - 1);
        }
        const pOff = idx * 3;
        rgba[dst] = palette && pOff + 2 < palette.length ? palette[pOff] : 0;
        rgba[dst + 1] = palette && pOff + 2 < palette.length ? palette[pOff + 1] : 0;
        rgba[dst + 2] = palette && pOff + 2 < palette.length ? palette[pOff + 2] : 0;
        rgba[dst + 3] = (trns && idx < trns.length) ? trns[idx] : 255;
      } else if (colorType === 0) {
        // Grayscale (1, 2, 4, 8, 16)
        let rawVal = 0;
        let g8 = 0;
        if (bitDepth === 16) {
          const p = rowStart + x * 2;
          rawVal = (scanlines[p] << 8) | scanlines[p + 1];
          g8 = scanlines[p];
        } else if (bitDepth === 8) {
          rawVal = scanlines[rowStart + x];
          g8 = rawVal;
        } else {
          const samplesPerByte = 8 / bitDepth;
          const byteVal = scanlines[rowStart + Math.floor(x / samplesPerByte)];
          const shift = 8 - bitDepth * ((x % samplesPerByte) + 1);
          rawVal = (byteVal >> shift) & ((1 << bitDepth) - 1);
          const maxVal = (1 << bitDepth) - 1;
          g8 = Math.round((rawVal * 255) / maxVal);
        }
        rgba[dst] = g8;
        rgba[dst + 1] = g8;
        rgba[dst + 2] = g8;
        rgba[dst + 3] = (trnsGray >= 0 && rawVal === trnsGray) ? 0 : 255;
      } else if (colorType === 4) {
        // Grayscale + Alpha (8, 16)
        const stride = bitDepth === 16 ? 4 : 2;
        const p = rowStart + x * stride;
        const g = scanlines[p];
        const a = scanlines[p + (bitDepth === 16 ? 2 : 1)];
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = a;
      } else if (colorType === 2) {
        // RGB (8, 16)
        if (bitDepth === 16) {
          const p = rowStart + x * 6;
          const r16 = (scanlines[p] << 8) | scanlines[p + 1];
          const g16 = (scanlines[p + 2] << 8) | scanlines[p + 3];
          const b16 = (scanlines[p + 4] << 8) | scanlines[p + 5];
          rgba[dst] = scanlines[p];
          rgba[dst + 1] = scanlines[p + 2];
          rgba[dst + 2] = scanlines[p + 4];
          rgba[dst + 3] = (trnsR >= 0 && r16 === trnsR && g16 === trnsG && b16 === trnsB) ? 0 : 255;
        } else {
          const p = rowStart + x * 3;
          const r = scanlines[p];
          const g = scanlines[p + 1];
          const b = scanlines[p + 2];
          rgba[dst] = r;
          rgba[dst + 1] = g;
          rgba[dst + 2] = b;
          rgba[dst + 3] = (trnsR >= 0 && r === trnsR && g === trnsG && b === trnsB) ? 0 : 255;
        }
      } else if (colorType === 6) {
        // RGBA (8, 16)
        if (bitDepth === 16) {
          const p = rowStart + x * 8;
          rgba[dst] = scanlines[p];
          rgba[dst + 1] = scanlines[p + 2];
          rgba[dst + 2] = scanlines[p + 4];
          rgba[dst + 3] = scanlines[p + 6];
        } else {
          const p = rowStart + x * 4;
          rgba[dst] = scanlines[p];
          rgba[dst + 1] = scanlines[p + 1];
          rgba[dst + 2] = scanlines[p + 2];
          rgba[dst + 3] = scanlines[p + 3];
        }
      }
    }
  }

  return rgba;
}

export async function decodePNG(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (bytes.length < 33 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) {
    throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idatChunks = [];
  let totalIdat = 0;

  let pos = 8;
  while (pos + 8 <= bytes.length) {
    const length = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;

    if (type === 'IHDR') {
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
    } else if (type === 'PLTE') {
      palette = bytes.slice(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = bytes.slice(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      const chunk = bytes.subarray(dataStart, dataEnd);
      idatChunks.push(chunk);
      totalIdat += chunk.length;
    } else if (type === 'IEND') {
      break;
    }

    pos = dataEnd + 4;
  }

  if (!width || !height || idatChunks.length === 0) {
    throw new Error('Malformed PNG image');
  }

  const compressed = new Uint8Array(totalIdat);
  let off = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, off);
    off += chunk.length;
  }

  const raw = await inflateZlib(compressed);
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));

  let rgba;
  if (interlace === 0) {
    const { pixels } = unfilterPass(raw, 0, width, height, bpp, bitDepth, channels);
    rgba = decodeSamplesToRGBA(pixels, width, height, bitDepth, colorType, palette, trns);
  } else {
    // Adam7 interlacing
    rgba = new Uint8Array(width * height * 4);
    const startX = [0, 4, 0, 2, 0, 1, 0];
    const startY = [0, 0, 4, 0, 2, 0, 1];
    const stepX = [8, 8, 4, 4, 2, 2, 1];
    const stepY = [8, 8, 8, 4, 4, 2, 2];
    let rawOffset = 0;

    for (let pass = 0; pass < 7; pass++) {
      const pw = Math.ceil(Math.max(0, width - startX[pass]) / stepX[pass]);
      const ph = Math.ceil(Math.max(0, height - startY[pass]) / stepY[pass]);
      if (pw === 0 || ph === 0) continue;

      const { pixels, nextOffset } = unfilterPass(raw, rawOffset, pw, ph, bpp, bitDepth, channels);
      rawOffset = nextOffset;
      const passRgba = decodeSamplesToRGBA(pixels, pw, ph, bitDepth, colorType, palette, trns);

      for (let py = 0; py < ph; py++) {
        const iy = startY[pass] + py * stepY[pass];
        for (let px = 0; px < pw; px++) {
          const ix = startX[pass] + px * stepX[pass];
          const src = (py * pw + px) * 4;
          const dst = (iy * width + ix) * 4;
          rgba[dst] = passRgba[src];
          rgba[dst + 1] = passRgba[src + 1];
          rgba[dst + 2] = passRgba[src + 2];
          rgba[dst + 3] = passRgba[src + 3];
        }
      }
    }
  }

  const colorNames = { 0: 'Gray', 2: 'RGB', 3: 'Indexed', 4: 'Gray+A', 6: 'RGBA' };
  const hasAlpha = colorType === 4 || colorType === 6 || Boolean(trns);

  return {
    width,
    height,
    data: rgba,
    isFloat: false,
    formatLabel: `PNG ${bitDepth}-bit ${colorNames[colorType] || 'RGBA'}`,
    hasAlpha,
    bitDepth
  };
}

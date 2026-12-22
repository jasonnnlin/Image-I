/**
 * Radiance RGBE (.hdr) decoder returning Float32Array RGBA
 */

export function decodeHDR(buffer) {
  const bytes = new Uint8Array(buffer);
  let pos = 0;

  function readLine() {
    let line = '';
    while (pos < bytes.length) {
      const ch = bytes[pos++];
      if (ch === 10) break;
      if (ch !== 13) line += String.fromCharCode(ch);
    }
    return line;
  }

  const magic = readLine();
  if (!magic.startsWith('#?RADIANCE') && !magic.startsWith('#?RGBE')) {
    throw new Error('Invalid HDR header');
  }

  let resLine = '';
  while (pos < bytes.length) {
    const line = readLine();
    if (line === '') {
      resLine = readLine();
      break;
    }
  }

  const match = resLine.match(/([+-])Y\s+(\d+)\s+([+-])X\s+(\d+)/);
  if (!match) throw new Error('Invalid HDR resolution string');

  const ySign = match[1];
  const height = parseInt(match[2], 10);
  const width = parseInt(match[4], 10);

  const floats = new Float32Array(width * height * 4);
  const scanline = new Uint8Array(width * 4);

  for (let y = 0; y < height; y++) {
    const dstY = ySign === '-' ? y : (height - 1 - y);
    if (pos + 4 > bytes.length) break;

    const b0 = bytes[pos];
    const b1 = bytes[pos + 1];
    const b2 = bytes[pos + 2];
    const b3 = bytes[pos + 3];

    if (b0 === 2 && b1 === 2 && ((b2 << 8) | b3) === width && width >= 8 && width <= 32767) {
      // New RLE scanline
      pos += 4;
      for (let ch = 0; ch < 4; ch++) {
        let x = 0;
        while (x < width && pos < bytes.length) {
          const code = bytes[pos++];
          if (code > 128) {
            const count = code - 128;
            const val = bytes[pos++];
            for (let i = 0; i < count && x < width; i++) {
              scanline[x * 4 + ch] = val;
              x++;
            }
          } else {
            const count = code;
            for (let i = 0; i < count && x < width; i++) {
              scanline[x * 4 + ch] = bytes[pos++];
              x++;
            }
          }
        }
      }
    } else {
      // Uncompressed RGBE
      for (let i = 0; i < width * 4; i++) {
        scanline[i] = bytes[pos++] ?? 0;
      }
    }

    for (let x = 0; x < width; x++) {
      const r = scanline[x * 4];
      const g = scanline[x * 4 + 1];
      const b = scanline[x * 4 + 2];
      const e = scanline[x * 4 + 3];
      const dst = (dstY * width + x) * 4;
      if (e === 0) {
        floats[dst] = 0;
        floats[dst + 1] = 0;
        floats[dst + 2] = 0;
        floats[dst + 3] = 1;
      } else {
        const scale = Math.pow(2, e - 128 - 8);
        floats[dst] = r * scale;
        floats[dst + 1] = g * scale;
        floats[dst + 2] = b * scale;
        floats[dst + 3] = 1;
      }
    }
  }

  return {
    width,
    height,
    data: floats,
    isFloat: true,
    formatLabel: 'HDR RGBE (32F)',
    hasAlpha: false,
    bitDepth: 32
  };
}

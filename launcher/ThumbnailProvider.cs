using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using System.Text.RegularExpressions;

[assembly: System.Reflection.AssemblyTitle("ImageIThumbnailer")]
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]

namespace ImageIThumbnailer
{
    public enum WTS_ALPHATYPE : uint
    {
        WTSAT_UNKNOWN = 0,
        WTSAT_RGB = 1,
        WTSAT_ARGB = 2
    }

    [ComImport]
    [Guid("b824b49d-22ac-4161-ac8a-9916e8fa3f7f")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IInitializeWithStream
    {
        void Initialize(IStream pstream, uint grfMode);
    }

    [ComImport]
    [Guid("e357fccd-a995-4576-b01f-234630154e96")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IThumbnailProvider
    {
        void GetThumbnail(uint cx, out IntPtr phbmp, out WTS_ALPHATYPE pdwAlpha);
    }

    [ComVisible(true)]
    [Guid("6C9D8B4E-42A1-4F7E-9B2E-1A0C7E934101")]
    [ClassInterface(ClassInterfaceType.None)]
    public sealed class TgaThumbnailProvider : IInitializeWithStream, IThumbnailProvider
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAPINFOHEADER
        {
            public int biSize;
            public int biWidth;
            public int biHeight;
            public short biPlanes;
            public short biBitCount;
            public int biCompression;
            public int biSizeImage;
            public int biXPelsPerMeter;
            public int biYPelsPerMeter;
            public int biClrUsed;
            public int biClrImportant;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAPINFO
        {
            public BITMAPINFOHEADER bmiHeader;
        }

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern IntPtr CreateDIBSection(
            IntPtr hdc,
            ref BITMAPINFO pbmi,
            uint iUsage,
            out IntPtr ppvBits,
            IntPtr hSection,
            uint dwOffset);

        private byte[] _data;

        public void Initialize(IStream pstream, uint grfMode)
        {
            _data = null;
            if (pstream == null) return;

            System.Runtime.InteropServices.ComTypes.STATSTG stat;
            pstream.Stat(out stat, 1); // STATFLAG_NONAME = 1
            long len = stat.cbSize;
            if (len < 12 || len > 192L * 1024L * 1024L) return;

            byte[] buf = new byte[(int)len];
            IntPtr pcbRead = Marshal.AllocCoTaskMem(sizeof(int));
            try
            {
                int offset = 0;
                while (offset < buf.Length)
                {
                    int toRead = Math.Min(65536, buf.Length - offset);
                    byte[] chunk = offset == 0 ? buf : new byte[toRead];
                    pstream.Read(chunk, toRead, pcbRead);
                    int read = Marshal.ReadInt32(pcbRead);
                    if (read <= 0) break;
                    if (offset != 0)
                    {
                        Buffer.BlockCopy(chunk, 0, buf, offset, read);
                    }
                    offset += read;
                }
                if (offset >= 12) _data = buf;
            }
            finally
            {
                Marshal.FreeCoTaskMem(pcbRead);
            }
        }

        public void GetThumbnail(uint cx, out IntPtr phbmp, out WTS_ALPHATYPE pdwAlpha)
        {
            phbmp = IntPtr.Zero;
            pdwAlpha = WTS_ALPHATYPE.WTSAT_UNKNOWN;
            if (_data == null || cx == 0) return;

            int srcW, srcH;
            bool hasAlpha;
            byte[] bgra = DecodeAuto(_data, out srcW, out srcH, out hasAlpha);
            if (bgra == null || srcW <= 0 || srcH <= 0) return;

            int targetMax = (int)Math.Min(1024, cx);
            int dstW = srcW;
            int dstH = srcH;
            if (srcW > targetMax || srcH > targetMax)
            {
                double scale = Math.Min((double)targetMax / srcW, (double)targetMax / srcH);
                dstW = Math.Max(1, (int)Math.Round(srcW * scale));
                dstH = Math.Max(1, (int)Math.Round(srcH * scale));
            }

            byte[] finalBgra = (dstW == srcW && dstH == srcH)
                ? bgra
                : ResizeBgra(bgra, srcW, srcH, dstW, dstH);

            if (hasAlpha)
            {
                for (int i = 0; i < finalBgra.Length; i += 4)
                {
                    byte a = finalBgra[i + 3];
                    if (a == 0)
                    {
                        finalBgra[i] = 0;
                        finalBgra[i + 1] = 0;
                        finalBgra[i + 2] = 0;
                    }
                    else if (a < 255)
                    {
                        finalBgra[i] = (byte)((finalBgra[i] * a + 127) / 255);
                        finalBgra[i + 1] = (byte)((finalBgra[i + 1] * a + 127) / 255);
                        finalBgra[i + 2] = (byte)((finalBgra[i + 2] * a + 127) / 255);
                    }
                }
            }
            else
            {
                for (int i = 0; i < finalBgra.Length; i += 4)
                {
                    finalBgra[i + 3] = 255;
                }
            }

            BITMAPINFO bmi = new BITMAPINFO();
            bmi.bmiHeader.biSize = Marshal.SizeOf(typeof(BITMAPINFOHEADER));
            bmi.bmiHeader.biWidth = dstW;
            bmi.bmiHeader.biHeight = -dstH;
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = 0;

            IntPtr bits;
            IntPtr hbmp = CreateDIBSection(IntPtr.Zero, ref bmi, 0, out bits, IntPtr.Zero, 0);
            if (hbmp == IntPtr.Zero || bits == IntPtr.Zero) return;

            Marshal.Copy(finalBgra, 0, bits, finalBgra.Length);
            phbmp = hbmp;
            pdwAlpha = hasAlpha ? WTS_ALPHATYPE.WTSAT_ARGB : WTS_ALPHATYPE.WTSAT_RGB;
        }

        private static byte[] DecodeAuto(byte[] data, out int width, out int height, out bool hasAlpha)
        {
            if (data.Length >= 128 && data[0] == 0x44 && data[1] == 0x44 && data[2] == 0x53 && data[3] == 0x20)
            {
                return DecodeDdsToBgra(data, out width, out height, out hasAlpha);
            }
            if (data.Length >= 26 && data[0] == 0x38 && data[1] == 0x42 && data[2] == 0x50 && data[3] == 0x53)
            {
                return DecodePsdToBgra(data, out width, out height, out hasAlpha);
            }
            if (data.Length >= 12 && data[0] == 0x23 && data[1] == 0x3F) // "#?"
            {
                string head = Encoding.ASCII.GetString(data, 0, Math.Min(16, data.Length));
                if (head.StartsWith("#?RADIANCE") || head.StartsWith("#?RGBE"))
                {
                    return DecodeHdrToBgra(data, out width, out height, out hasAlpha);
                }
            }
            return DecodeTgaToBgra(data, out width, out height, out hasAlpha);
        }

        private static byte[] ResizeBgra(byte[] src, int sw, int sh, int dw, int dh)
        {
            using (Bitmap srcBmp = new Bitmap(sw, sh, PixelFormat.Format32bppArgb))
            {
                BitmapData bd = srcBmp.LockBits(
                    new Rectangle(0, 0, sw, sh),
                    ImageLockMode.WriteOnly,
                    PixelFormat.Format32bppArgb);
                try
                {
                    Marshal.Copy(src, 0, bd.Scan0, src.Length);
                }
                finally
                {
                    srcBmp.UnlockBits(bd);
                }

                using (Bitmap dstBmp = new Bitmap(dw, dh, PixelFormat.Format32bppArgb))
                using (Graphics g = Graphics.FromImage(dstBmp))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.CompositingQuality = CompositingQuality.HighQuality;
                    g.CompositingMode = CompositingMode.SourceCopy;
                    g.DrawImage(srcBmp, new Rectangle(0, 0, dw, dh), new Rectangle(0, 0, sw, sh), GraphicsUnit.Pixel);

                    byte[] outBuf = new byte[dw * dh * 4];
                    BitmapData obd = dstBmp.LockBits(
                        new Rectangle(0, 0, dw, dh),
                        ImageLockMode.ReadOnly,
                        PixelFormat.Format32bppArgb);
                    try
                    {
                        Marshal.Copy(obd.Scan0, outBuf, 0, outBuf.Length);
                    }
                    finally
                    {
                        dstBmp.UnlockBits(obd);
                    }
                    return outBuf;
                }
            }
        }

        private static bool CheckActiveAlpha(byte[] bgra)
        {
            bool anyNonZero = false;
            bool anyPartial = false;
            for (int i = 3; i < bgra.Length; i += 4)
            {
                byte a = bgra[i];
                if (a != 0) anyNonZero = true;
                if (a != 255) anyPartial = true;
                if (anyNonZero && anyPartial) return true;
            }
            return false;
        }

        // ---------------- TGA ----------------
        private static byte[] DecodeTgaToBgra(byte[] data, out int width, out int height, out bool hasAlpha)
        {
            width = 0; height = 0; hasAlpha = false;
            if (data == null || data.Length < 18) return null;

            int idLength = data[0];
            int colorMapType = data[1];
            int imageType = data[2];
            int colorMapOrigin = data[3] | (data[4] << 8);
            int colorMapLength = data[5] | (data[6] << 8);
            int colorMapDepth = data[7];
            width = data[12] | (data[13] << 8);
            height = data[14] | (data[15] << 8);
            int bpp = data[16];
            int descriptor = data[17];

            if (width <= 0 || height <= 0 || width > 16384 || height > 16384) return null;
            int bytesPerPixel = bpp / 8;
            if (bpp != 8 && bpp != 16 && bpp != 24 && bpp != 32) return null;

            bool topToBottom = (descriptor & 0x20) != 0;
            bool rightToLeft = (descriptor & 0x10) != 0;
            int alphaBits = descriptor & 0x0F;

            int pos = 18 + idLength;
            byte[] colorMap = null;
            int cmEntryBytes = 0;
            if (colorMapType == 1 && colorMapLength > 0)
            {
                cmEntryBytes = (colorMapDepth + 7) / 8;
                int cmBytes = colorMapLength * cmEntryBytes;
                if (pos + cmBytes > data.Length) return null;
                colorMap = new byte[cmBytes];
                Buffer.BlockCopy(data, pos, colorMap, 0, cmBytes);
                pos += cmBytes;
            }

            int totalPixels = width * height;
            byte[] outBgra = new byte[totalPixels * 4];
            bool isRle = (imageType == 9 || imageType == 10 || imageType == 11);
            int baseType = isRle ? (imageType - 8) : imageType;
            if (baseType != 1 && baseType != 2 && baseType != 3) return null;

            if (!isRle)
            {
                int needed = totalPixels * bytesPerPixel;
                if (pos + needed > data.Length) return null;
                for (int i = 0; i < totalPixels; i++)
                {
                    WriteTgaPixel(data, pos + i * bytesPerPixel, bpp, baseType, colorMap, colorMapOrigin, cmEntryBytes,
                        outBgra, i, width, height, topToBottom, rightToLeft);
                }
            }
            else
            {
                int p = 0;
                while (p < totalPixels && pos < data.Length)
                {
                    byte header = data[pos++];
                    int count = (header & 0x7F) + 1;
                    if ((header & 0x80) != 0)
                    {
                        if (pos + bytesPerPixel > data.Length) break;
                        for (int j = 0; j < count && p < totalPixels; j++)
                        {
                            WriteTgaPixel(data, pos, bpp, baseType, colorMap, colorMapOrigin, cmEntryBytes,
                                outBgra, p, width, height, topToBottom, rightToLeft);
                            p++;
                        }
                        pos += bytesPerPixel;
                    }
                    else
                    {
                        for (int j = 0; j < count && p < totalPixels; j++)
                        {
                            if (pos + bytesPerPixel > data.Length) break;
                            WriteTgaPixel(data, pos, bpp, baseType, colorMap, colorMapOrigin, cmEntryBytes,
                                outBgra, p, width, height, topToBottom, rightToLeft);
                            pos += bytesPerPixel;
                            p++;
                        }
                    }
                }
            }

            hasAlpha = (bpp == 32 || (bpp == 16 && alphaBits > 0)) && CheckActiveAlpha(outBgra);
            return outBgra;
        }

        private static void WriteTgaPixel(
            byte[] data, int off, int bpp, int baseType,
            byte[] colorMap, int cmOrigin, int cmEntryBytes,
            byte[] outBgra, int pixelIndex, int width, int height,
            bool topToBottom, bool rightToLeft)
        {
            byte b = 0, g = 0, r = 0, a = 255;
            if (baseType == 3)
            {
                byte gray = data[off];
                b = gray; g = gray; r = gray;
                if (bpp == 16) a = data[off + 1];
            }
            else if (baseType == 1 && colorMap != null)
            {
                int idx = bpp == 16 ? (data[off] | (data[off + 1] << 8)) : data[off];
                int cmIdx = idx - cmOrigin;
                int cmOff = cmIdx * cmEntryBytes;
                if (cmIdx >= 0 && cmOff + cmEntryBytes <= colorMap.Length)
                {
                    DecodeTgaBytes(colorMap, cmOff, cmEntryBytes * 8, out b, out g, out r, out a);
                }
            }
            else
            {
                DecodeTgaBytes(data, off, bpp, out b, out g, out r, out a);
            }

            int row = pixelIndex / width;
            int col = pixelIndex % width;
            int dstRow = topToBottom ? row : (height - 1 - row);
            int dstCol = rightToLeft ? (width - 1 - col) : col;
            int dst = (dstRow * width + dstCol) * 4;

            outBgra[dst] = b;
            outBgra[dst + 1] = g;
            outBgra[dst + 2] = r;
            outBgra[dst + 3] = a;
        }

        private static void DecodeTgaBytes(byte[] src, int off, int bpp, out byte b, out byte g, out byte r, out byte a)
        {
            if (bpp == 32)
            {
                b = src[off]; g = src[off + 1]; r = src[off + 2]; a = src[off + 3];
            }
            else if (bpp == 24)
            {
                b = src[off]; g = src[off + 1]; r = src[off + 2]; a = 255;
            }
            else if (bpp == 16)
            {
                int v = src[off] | (src[off + 1] << 8);
                b = (byte)(((v & 0x1F) * 255 + 15) / 31);
                g = (byte)((((v >> 5) & 0x1F) * 255 + 15) / 31);
                r = (byte)((((v >> 10) & 0x1F) * 255 + 15) / 31);
                a = (v & 0x8000) != 0 ? (byte)255 : (byte)0;
            }
            else
            {
                b = g = r = src[off]; a = 255;
            }
        }

        // ---------------- DDS ----------------
        private static uint ReadU32LE(byte[] b, int off)
        {
            return (uint)(b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24));
        }

        private static ushort ReadU16BE(byte[] b, int off)
        {
            return (ushort)((b[off] << 8) | b[off + 1]);
        }

        private static uint ReadU32BE(byte[] b, int off)
        {
            return (uint)((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]);
        }

        private static byte[] DecodeDdsToBgra(byte[] data, out int width, out int height, out bool hasAlpha)
        {
            width = 0; height = 0; hasAlpha = false;
            if (data.Length < 128) return null;

            height = (int)ReadU32LE(data, 12);
            width = (int)ReadU32LE(data, 16);
            if (width <= 0 || height <= 0 || width > 16384 || height > 16384) return null;

            uint pfFlags = ReadU32LE(data, 80);
            string fourCC = Encoding.ASCII.GetString(data, 84, 4);
            uint rgbBitCount = ReadU32LE(data, 88);
            uint rMask = ReadU32LE(data, 92);
            uint gMask = ReadU32LE(data, 96);
            uint bMask = ReadU32LE(data, 100);
            uint aMask = ReadU32LE(data, 104);

            int dataOffset = 128;
            string format = fourCC;

            if ((pfFlags & 0x4) != 0 && fourCC == "DX10")
            {
                if (data.Length < 148) return null;
                uint dxgi = ReadU32LE(data, 128);
                dataOffset = 148;
                if (dxgi >= 70 && dxgi <= 72) format = "DXT1";
                else if (dxgi >= 73 && dxgi <= 75) format = "DXT3";
                else if (dxgi >= 76 && dxgi <= 78) format = "DXT5";
                else if (dxgi >= 79 && dxgi <= 81) format = "BC4U";
                else if (dxgi >= 82 && dxgi <= 84) format = "BC5U";
                else if (dxgi >= 27 && dxgi <= 32) format = "RGBA8";
                else if (dxgi == 87 || dxgi == 91) format = "BGRA8";
                else return null;
            }

            byte[] bgra = new byte[width * height * 4];
            int bw = Math.Max(1, (width + 3) / 4);
            int bh = Math.Max(1, (height + 3) / 4);

            if ((pfFlags & 0x4) != 0 || format != fourCC)
            {
                if (format == "DXT1")
                {
                    int off = dataOffset;
                    byte[] blk = new byte[64];
                    for (int by = 0; by < bh; by++)
                    {
                        for (int bx = 0; bx < bw; bx++)
                        {
                            if (off + 8 > data.Length) break;
                            DecodeBC1Block(data, off, blk);
                            WriteBlock4x4(bgra, width, height, bx, by, blk);
                            off += 8;
                        }
                    }
                    hasAlpha = CheckActiveAlpha(bgra);
                    return bgra;
                }
                if (format == "DXT3")
                {
                    int off = dataOffset;
                    byte[] blk = new byte[64];
                    for (int by = 0; by < bh; by++)
                    {
                        for (int bx = 0; bx < bw; bx++)
                        {
                            if (off + 16 > data.Length) break;
                            DecodeBC1Block(data, off + 8, blk);
                            for (int i = 0; i < 16; i++)
                            {
                                byte bv = data[off + (i >> 1)];
                                int nib = (i & 1) != 0 ? (bv >> 4) : (bv & 0xF);
                                blk[i * 4 + 3] = (byte)(nib * 17);
                            }
                            WriteBlock4x4(bgra, width, height, bx, by, blk);
                            off += 16;
                        }
                    }
                    hasAlpha = CheckActiveAlpha(bgra);
                    return bgra;
                }
                if (format == "DXT5")
                {
                    int off = dataOffset;
                    byte[] blk = new byte[64];
                    byte[] alphas = new byte[16];
                    for (int by = 0; by < bh; by++)
                    {
                        for (int bx = 0; bx < bw; bx++)
                        {
                            if (off + 16 > data.Length) break;
                            DecodeBC4Channel(data, off, alphas);
                            DecodeBC1Block(data, off + 8, blk);
                            for (int i = 0; i < 16; i++) blk[i * 4 + 3] = alphas[i];
                            WriteBlock4x4(bgra, width, height, bx, by, blk);
                            off += 16;
                        }
                    }
                    hasAlpha = CheckActiveAlpha(bgra);
                    return bgra;
                }
                if (format == "ATI1" || format == "BC4U")
                {
                    int off = dataOffset;
                    byte[] blk = new byte[64];
                    byte[] ch = new byte[16];
                    for (int by = 0; by < bh; by++)
                    {
                        for (int bx = 0; bx < bw; bx++)
                        {
                            if (off + 8 > data.Length) break;
                            DecodeBC4Channel(data, off, ch);
                            for (int i = 0; i < 16; i++)
                            {
                                blk[i * 4] = ch[i]; blk[i * 4 + 1] = ch[i]; blk[i * 4 + 2] = ch[i]; blk[i * 4 + 3] = 255;
                            }
                            WriteBlock4x4(bgra, width, height, bx, by, blk);
                            off += 8;
                        }
                    }
                    return bgra;
                }
                if (format == "ATI2" || format == "BC5U")
                {
                    int off = dataOffset;
                    byte[] blk = new byte[64];
                    byte[] rCh = new byte[16];
                    byte[] gCh = new byte[16];
                    for (int by = 0; by < bh; by++)
                    {
                        for (int bx = 0; bx < bw; bx++)
                        {
                            if (off + 16 > data.Length) break;
                            DecodeBC4Channel(data, off, rCh);
                            DecodeBC4Channel(data, off + 8, gCh);
                            for (int i = 0; i < 16; i++)
                            {
                                double nx = (rCh[i] / 255.0) * 2.0 - 1.0;
                                double ny = (gCh[i] / 255.0) * 2.0 - 1.0;
                                double nz = Math.Sqrt(Math.Max(0.0, 1.0 - nx * nx - ny * ny));
                                blk[i * 4] = (byte)Math.Round((nz * 0.5 + 0.5) * 255.0);
                                blk[i * 4 + 1] = gCh[i];
                                blk[i * 4 + 2] = rCh[i];
                                blk[i * 4 + 3] = 255;
                            }
                            WriteBlock4x4(bgra, width, height, bx, by, blk);
                            off += 16;
                        }
                    }
                    return bgra;
                }
                if (format == "RGBA8" || format == "BGRA8")
                {
                    bool isBgra = format == "BGRA8";
                    int total = width * height;
                    for (int i = 0; i < total; i++)
                    {
                        int s = dataOffset + i * 4;
                        if (s + 4 > data.Length) break;
                        int d = i * 4;
                        bgra[d] = data[s + (isBgra ? 0 : 2)];
                        bgra[d + 1] = data[s + 1];
                        bgra[d + 2] = data[s + (isBgra ? 2 : 0)];
                        bgra[d + 3] = data[s + 3];
                    }
                    hasAlpha = CheckActiveAlpha(bgra);
                    return bgra;
                }
                return null;
            }

            // Uncompressed RGB/RGBA
            int bpp = Math.Max(1, (int)(rgbBitCount + 7) / 8);
            int rShift = ShiftOf(rMask), gShift = ShiftOf(gMask), bShift = ShiftOf(bMask), aShift = ShiftOf(aMask);
            int tot = width * height;
            for (int i = 0; i < tot; i++)
            {
                int s = dataOffset + i * bpp;
                if (s + bpp > data.Length) break;
                int d = i * 4;
                if (bpp == 1)
                {
                    byte v = data[s];
                    bgra[d] = v; bgra[d + 1] = v; bgra[d + 2] = v; bgra[d + 3] = 255;
                }
                else if (bpp == 3)
                {
                    bool isBgr = bMask == 0xFF;
                    bgra[d] = data[s + (isBgr ? 0 : 2)];
                    bgra[d + 1] = data[s + 1];
                    bgra[d + 2] = data[s + (isBgr ? 2 : 0)];
                    bgra[d + 3] = 255;
                }
                else if (bpp == 4)
                {
                    uint val = ReadU32LE(data, s);
                    bgra[d] = bMask != 0 ? (byte)((val >> bShift) & 0xFF) : (byte)0;
                    bgra[d + 1] = gMask != 0 ? (byte)((val >> gShift) & 0xFF) : (byte)0;
                    bgra[d + 2] = rMask != 0 ? (byte)((val >> rShift) & 0xFF) : (byte)0;
                    bgra[d + 3] = aMask != 0 ? (byte)((val >> aShift) & 0xFF) : (byte)255;
                }
            }
            hasAlpha = aMask != 0 && CheckActiveAlpha(bgra);
            return bgra;
        }

        private static int ShiftOf(uint mask)
        {
            if (mask == 0) return 0;
            int s = 0;
            while ((mask & 1) == 0) { mask >>= 1; s++; }
            return s;
        }

        private static void DecodeBC1Block(byte[] src, int off, byte[] outBgra)
        {
            int c0 = src[off] | (src[off + 1] << 8);
            int c1 = src[off + 2] | (src[off + 3] << 8);
            byte r0 = (byte)((((c0 >> 11) & 0x1F) << 3) | (((c0 >> 11) & 0x1F) >> 2));
            byte g0 = (byte)((((c0 >> 5) & 0x3F) << 2) | (((c0 >> 5) & 0x3F) >> 4));
            byte b0 = (byte)(((c0 & 0x1F) << 3) | ((c0 & 0x1F) >> 2));
            byte r1 = (byte)((((c1 >> 11) & 0x1F) << 3) | (((c1 >> 11) & 0x1F) >> 2));
            byte g1 = (byte)((((c1 >> 5) & 0x3F) << 2) | (((c1 >> 5) & 0x3F) >> 4));
            byte b1 = (byte)(((c1 & 0x1F) << 3) | ((c1 & 0x1F) >> 2));

            byte[,] cols = new byte[4, 4];
            cols[0, 0] = b0; cols[0, 1] = g0; cols[0, 2] = r0; cols[0, 3] = 255;
            cols[1, 0] = b1; cols[1, 1] = g1; cols[1, 2] = r1; cols[1, 3] = 255;
            if (c0 > c1)
            {
                cols[2, 0] = (byte)((2 * b0 + b1 + 1) / 3); cols[2, 1] = (byte)((2 * g0 + g1 + 1) / 3); cols[2, 2] = (byte)((2 * r0 + r1 + 1) / 3); cols[2, 3] = 255;
                cols[3, 0] = (byte)((b0 + 2 * b1 + 1) / 3); cols[3, 1] = (byte)((g0 + 2 * g1 + 1) / 3); cols[3, 2] = (byte)((r0 + 2 * r1 + 1) / 3); cols[3, 3] = 255;
            }
            else
            {
                cols[2, 0] = (byte)((b0 + b1) / 2); cols[2, 1] = (byte)((g0 + g1) / 2); cols[2, 2] = (byte)((r0 + r1) / 2); cols[2, 3] = 255;
                cols[3, 0] = 0; cols[3, 1] = 0; cols[3, 2] = 0; cols[3, 3] = 0;
            }

            uint bits = ReadU32LE(src, off + 4);
            for (int i = 0; i < 16; i++)
            {
                int code = (int)((bits >> (i * 2)) & 0x3);
                outBgra[i * 4] = cols[code, 0];
                outBgra[i * 4 + 1] = cols[code, 1];
                outBgra[i * 4 + 2] = cols[code, 2];
                outBgra[i * 4 + 3] = cols[code, 3];
            }
        }

        private static void DecodeBC4Channel(byte[] src, int off, byte[] outVals)
        {
            byte a0 = src[off];
            byte a1 = src[off + 1];
            byte[] t = new byte[8];
            t[0] = a0; t[1] = a1;
            if (a0 > a1)
            {
                for (int i = 1; i <= 6; i++) t[i + 1] = (byte)(((7 - i) * a0 + i * a1 + 3) / 7);
            }
            else
            {
                for (int i = 1; i <= 4; i++) t[i + 1] = (byte)(((5 - i) * a0 + i * a1 + 2) / 5);
                t[6] = 0; t[7] = 255;
            }
            int lo = src[off + 2] | (src[off + 3] << 8) | (src[off + 4] << 16);
            int hi = src[off + 5] | (src[off + 6] << 8) | (src[off + 7] << 16);
            for (int i = 0; i < 8; i++)
            {
                outVals[i] = t[(lo >> (i * 3)) & 0x7];
                outVals[i + 8] = t[(hi >> (i * 3)) & 0x7];
            }
        }

        private static void WriteBlock4x4(byte[] dst, int width, int height, int bx, int by, byte[] blkBgra)
        {
            for (int py = 0; py < 4; py++)
            {
                int y = by * 4 + py;
                if (y >= height) continue;
                for (int px = 0; px < 4; px++)
                {
                    int x = bx * 4 + px;
                    if (x >= width) continue;
                    int s = (py * 4 + px) * 4;
                    int d = (y * width + x) * 4;
                    dst[d] = blkBgra[s];
                    dst[d + 1] = blkBgra[s + 1];
                    dst[d + 2] = blkBgra[s + 2];
                    dst[d + 3] = blkBgra[s + 3];
                }
            }
        }

        // ---------------- PSD ----------------
        private static byte[] DecodePsdToBgra(byte[] data, out int width, out int height, out bool hasAlpha)
        {
            width = 0; height = 0; hasAlpha = false;
            if (data.Length < 26) return null;
            int version = ReadU16BE(data, 4);
            int channels = ReadU16BE(data, 12);
            height = (int)ReadU32BE(data, 14);
            width = (int)ReadU32BE(data, 18);
            int depth = ReadU16BE(data, 22);
            int colorMode = ReadU16BE(data, 24);
            if ((depth != 8 && depth != 16) || width <= 0 || height <= 0 || width > 16384 || height > 16384) return null;

            int pos = 26;
            if (pos + 4 > data.Length) return null;
            pos += 4 + (int)ReadU32BE(data, pos);
            if (pos + 4 > data.Length) return null;
            pos += 4 + (int)ReadU32BE(data, pos);
            if (pos + (version == 2 ? 8 : 4) > data.Length) return null;
            long layerLen = version == 2
                ? (((long)ReadU32BE(data, pos) << 32) | ReadU32BE(data, pos + 4))
                : ReadU32BE(data, pos);
            pos += (version == 2 ? 8 : 4) + (int)layerLen;
            if (pos + 2 > data.Length) return null;

            int compression = ReadU16BE(data, pos);
            pos += 2;

            int bps = depth == 16 ? 2 : 1;
            int rowBytes = width * bps;
            int chCount = Math.Min(channels, 4);
            byte[][] planes = new byte[chCount][];

            if (compression == 0)
            {
                int planeBytes = rowBytes * height;
                for (int c = 0; c < chCount; c++)
                {
                    if (pos + (c + 1) * planeBytes > data.Length) return null;
                    planes[c] = new byte[planeBytes];
                    Buffer.BlockCopy(data, pos + c * planeBytes, planes[c], 0, planeBytes);
                }
            }
            else if (compression == 1)
            {
                int countSize = version == 2 ? 4 : 2;
                int totalLines = channels * height;
                if (pos + totalLines * countSize > data.Length) return null;
                int[] lineCounts = new int[totalLines];
                for (int i = 0; i < totalLines; i++)
                {
                    lineCounts[i] = countSize == 4 ? (int)ReadU32BE(data, pos) : ReadU16BE(data, pos);
                    pos += countSize;
                }
                for (int c = 0; c < channels; c++)
                {
                    byte[] plane = c < chCount ? new byte[rowBytes * height] : null;
                    for (int y = 0; y < height; y++)
                    {
                        int lb = lineCounts[c * height + y];
                        int lineEnd = Math.Min(data.Length, pos + lb);
                        if (plane != null)
                        {
                            int dst = y * rowBytes;
                            int rowEnd = dst + rowBytes;
                            int p = pos;
                            while (p < lineEnd && dst < rowEnd)
                            {
                                sbyte n = (sbyte)data[p++];
                                if (n >= 0)
                                {
                                    int cnt = n + 1;
                                    for (int k = 0; k < cnt && dst < rowEnd && p < data.Length; k++)
                                        plane[dst++] = data[p++];
                                }
                                else if (n != -128)
                                {
                                    int cnt = -n + 1;
                                    byte val = p < data.Length ? data[p++] : (byte)0;
                                    for (int k = 0; k < cnt && dst < rowEnd; k++)
                                        plane[dst++] = val;
                                }
                            }
                        }
                        pos = lineEnd;
                    }
                    if (plane != null) planes[c] = plane;
                }
            }
            else return null;

            byte[] bgra = new byte[width * height * 4];
            int totalPx = width * height;
            for (int i = 0; i < totalPx; i++)
            {
                int s = i * bps;
                int d = i * 4;
                if (colorMode == 1 && planes[0] != null)
                {
                    byte g = planes[0][s];
                    bgra[d] = g; bgra[d + 1] = g; bgra[d + 2] = g;
                    bgra[d + 3] = chCount >= 2 && planes[1] != null ? planes[1][s] : (byte)255;
                }
                else if (colorMode == 4 && chCount >= 4)
                {
                    double cv = 1.0 - planes[0][s] / 255.0;
                    double mv = 1.0 - planes[1][s] / 255.0;
                    double yv = 1.0 - planes[2][s] / 255.0;
                    double kv = 1.0 - planes[3][s] / 255.0;
                    bgra[d] = (byte)Math.Round(255.0 * (1.0 - yv) * (1.0 - kv));
                    bgra[d + 1] = (byte)Math.Round(255.0 * (1.0 - mv) * (1.0 - kv));
                    bgra[d + 2] = (byte)Math.Round(255.0 * (1.0 - cv) * (1.0 - kv));
                    bgra[d + 3] = 255;
                }
                else
                {
                    bgra[d] = planes.Length > 2 && planes[2] != null ? planes[2][s] : (byte)0;
                    bgra[d + 1] = planes.Length > 1 && planes[1] != null ? planes[1][s] : (byte)0;
                    bgra[d + 2] = planes.Length > 0 && planes[0] != null ? planes[0][s] : (byte)0;
                    bgra[d + 3] = chCount >= 4 && planes[3] != null ? planes[3][s] : (byte)255;
                }
            }
            hasAlpha = ((colorMode == 3 && chCount >= 4) || (colorMode == 1 && chCount >= 2)) && CheckActiveAlpha(bgra);
            return bgra;
        }

        // ---------------- HDR (RGBE) ----------------
        private static string ReadAsciiLine(byte[] data, ref int pos)
        {
            StringBuilder sb = new StringBuilder();
            while (pos < data.Length)
            {
                byte c = data[pos++];
                if (c == 10) break;
                if (c != 13) sb.Append((char)c);
            }
            return sb.ToString();
        }

        private static byte[] DecodeHdrToBgra(byte[] data, out int width, out int height, out bool hasAlpha)
        {
            width = 0; height = 0; hasAlpha = false;
            int pos = 0;
            ReadAsciiLine(data, ref pos);
            string resLine = "";
            while (pos < data.Length)
            {
                string line = ReadAsciiLine(data, ref pos);
                if (line.Length == 0)
                {
                    resLine = ReadAsciiLine(data, ref pos);
                    break;
                }
            }
            Match m = Regex.Match(resLine, @"([+-])Y\s+(\d+)\s+([+-])X\s+(\d+)");
            if (!m.Success) return null;

            bool topDown = m.Groups[1].Value == "-";
            height = int.Parse(m.Groups[2].Value);
            width = int.Parse(m.Groups[4].Value);
            if (width <= 0 || height <= 0 || width > 16384 || height > 16384) return null;

            byte[] bgra = new byte[width * height * 4];
            byte[] scanline = new byte[width * 4];

            for (int y = 0; y < height; y++)
            {
                int dstY = topDown ? y : (height - 1 - y);
                if (pos + 4 > data.Length) break;
                if (data[pos] == 2 && data[pos + 1] == 2 && ((data[pos + 2] << 8) | data[pos + 3]) == width && width >= 8 && width <= 32767)
                {
                    pos += 4;
                    for (int ch = 0; ch < 4; ch++)
                    {
                        int x = 0;
                        while (x < width && pos < data.Length)
                        {
                            byte code = data[pos++];
                            if (code > 128)
                            {
                                int cnt = code - 128;
                                byte val = pos < data.Length ? data[pos++] : (byte)0;
                                for (int i = 0; i < cnt && x < width; i++) { scanline[x * 4 + ch] = val; x++; }
                            }
                            else
                            {
                                for (int i = 0; i < code && x < width && pos < data.Length; i++) { scanline[x * 4 + ch] = data[pos++]; x++; }
                            }
                        }
                    }
                }
                else
                {
                    for (int i = 0; i < width * 4 && pos < data.Length; i++) scanline[i] = data[pos++];
                }

                for (int x = 0; x < width; x++)
                {
                    int s = x * 4;
                    int d = (dstY * width + x) * 4;
                    byte e = scanline[s + 3];
                    if (e == 0)
                    {
                        bgra[d] = 0; bgra[d + 1] = 0; bgra[d + 2] = 0; bgra[d + 3] = 255;
                    }
                    else
                    {
                        double scale = Math.Pow(2.0, e - 128 - 8);
                        double rf = scanline[s] * scale;
                        double gf = scanline[s + 1] * scale;
                        double bf = scanline[s + 2] * scale;
                        // Simple Reinhard + sRGB gamma 2.2 preview
                        rf = Math.Pow(rf / (1.0 + rf), 1.0 / 2.2);
                        gf = Math.Pow(gf / (1.0 + gf), 1.0 / 2.2);
                        bf = Math.Pow(bf / (1.0 + bf), 1.0 / 2.2);
                        bgra[d] = (byte)Math.Max(0, Math.Min(255, (int)Math.Round(bf * 255.0)));
                        bgra[d + 1] = (byte)Math.Max(0, Math.Min(255, (int)Math.Round(gf * 255.0)));
                        bgra[d + 2] = (byte)Math.Max(0, Math.Min(255, (int)Math.Round(rf * 255.0)));
                        bgra[d + 3] = 255;
                    }
                }
            }
            return bgra;
        }
    }
}

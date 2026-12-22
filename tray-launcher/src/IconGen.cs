using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;

internal static class IconGen
{
    private enum IconTheme
    {
        Running,
        Stopped,
        Busy
    }

    public static int Main(string[] args)
    {
        string outDir = args.Length > 0 ? args[0] : Path.Combine(Environment.CurrentDirectory, "assets");
        Directory.CreateDirectory(outDir);

        int[] sizes = new int[] { 16, 24, 32, 48, 64, 128, 256 };

        SaveIco(Path.Combine(outDir, "hub-running.ico"), IconTheme.Running, sizes);
        SaveIco(Path.Combine(outDir, "hub-stopped.ico"), IconTheme.Stopped, sizes);
        SaveIco(Path.Combine(outDir, "hub-busy.ico"), IconTheme.Busy, sizes);

        using (Bitmap bmpRun = RenderIconBitmap(256, IconTheme.Running))
        {
            bmpRun.Save(Path.Combine(outDir, "preview-running.png"), ImageFormat.Png);
        }
        using (Bitmap bmpStop = RenderIconBitmap(256, IconTheme.Stopped))
        {
            bmpStop.Save(Path.Combine(outDir, "preview-stopped.png"), ImageFormat.Png);
        }

        Console.WriteLine("Generated icons in: " + outDir);
        return 0;
    }

    private static void SaveIco(string filePath, IconTheme theme, int[] sizes)
    {
        List<byte[]> pngFrames = new List<byte[]>();
        for (int i = 0; i < sizes.Length; i++)
        {
            using (Bitmap bmp = RenderIconBitmap(sizes[i], theme))
            using (MemoryStream ms = new MemoryStream())
            {
                bmp.Save(ms, ImageFormat.Png);
                pngFrames.Add(ms.ToArray());
            }
        }

        using (FileStream fs = new FileStream(filePath, FileMode.Create, FileAccess.Write))
        using (BinaryWriter bw = new BinaryWriter(fs))
        {
            bw.Write((ushort)0);
            bw.Write((ushort)1);
            bw.Write((ushort)sizes.Length);

            int offset = 6 + (16 * sizes.Length);
            for (int i = 0; i < sizes.Length; i++)
            {
                int sz = sizes[i];
                byte dim = sz >= 256 ? (byte)0 : (byte)sz;
                byte[] data = pngFrames[i];

                bw.Write(dim);
                bw.Write(dim);
                bw.Write((byte)0);
                bw.Write((byte)0);
                bw.Write((ushort)1);
                bw.Write((ushort)32);
                bw.Write((uint)data.Length);
                bw.Write((uint)offset);

                offset += data.Length;
            }

            for (int i = 0; i < pngFrames.Count; i++)
            {
                bw.Write(pngFrames[i]);
            }
        }
    }

    private static Bitmap RenderIconBitmap(int targetSize, IconTheme theme)
    {
        int hiSize = Math.Max(256, targetSize * 4);
        using (Bitmap hi = new Bitmap(hiSize, hiSize, PixelFormat.Format32bppArgb))
        using (Graphics g = Graphics.FromImage(hi))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.Clear(Color.Transparent);

            float s = hiSize;
            bool isSmall = targetSize <= 24;
            float margin = isSmall ? s * 0.04f : s * 0.06f;
            float boxSize = s - margin * 2f;
            float radius = boxSize * 0.27f;
            RectangleF badgeRect = new RectangleF(margin, margin, boxSize, boxSize);

            if (!isSmall)
            {
                RectangleF shadowRect = new RectangleF(margin, margin + s * 0.025f, boxSize, boxSize);
                using (GraphicsPath shadowPath = CreateRoundedRect(shadowRect, radius))
                using (SolidBrush shadowBrush = new SolidBrush(Color.FromArgb(55, 0, 0, 0)))
                {
                    g.FillPath(shadowBrush, shadowPath);
                }
            }

            Color c1, c2, borderColor, glyphColor, dotColor;
            if (theme == IconTheme.Running)
            {
                c1 = Color.FromArgb(79, 70, 229);   // Indigo
                c2 = Color.FromArgb(14, 165, 233);  // Cyan
                borderColor = Color.FromArgb(90, 255, 255, 255);
                glyphColor = Color.White;
                dotColor = Color.FromArgb(16, 185, 129); // Emerald
            }
            else if (theme == IconTheme.Busy)
            {
                c1 = Color.FromArgb(71, 85, 105);   // Slate
                c2 = Color.FromArgb(55, 48, 163);   // Deep indigo
                borderColor = Color.FromArgb(70, 255, 255, 255);
                glyphColor = Color.FromArgb(241, 245, 249);
                dotColor = Color.FromArgb(245, 158, 11); // Amber
            }
            else
            {
                c1 = Color.FromArgb(82, 82, 91);    // Zinc
                c2 = Color.FromArgb(39, 39, 42);    // Dark zinc
                borderColor = Color.FromArgb(45, 255, 255, 255);
                glyphColor = Color.FromArgb(212, 212, 216);
                dotColor = Color.FromArgb(161, 161, 170); // Muted gray
            }

            using (GraphicsPath badgePath = CreateRoundedRect(badgeRect, radius))
            using (LinearGradientBrush bg = new LinearGradientBrush(badgeRect, c1, c2, LinearGradientMode.ForwardDiagonal))
            {
                g.FillPath(bg, badgePath);

                // Subtle top gloss highlight
                RectangleF glossRect = new RectangleF(margin, margin, boxSize, boxSize * 0.48f);
                using (LinearGradientBrush gloss = new LinearGradientBrush(
                    glossRect,
                    Color.FromArgb(55, 255, 255, 255),
                    Color.FromArgb(0, 255, 255, 255),
                    LinearGradientMode.Vertical))
                {
                    g.SetClip(badgePath);
                    g.FillRectangle(gloss, glossRect);
                    g.ResetClip();
                }

                using (Pen borderPen = new Pen(borderColor, Math.Max(2f, s * 0.018f)))
                {
                    g.DrawPath(borderPen, badgePath);
                }
            }

            // Layered hub emblem (3 stacked diamonds / chevrons matching logo.svg)
            float cx = s * 0.50f;
            float cy = s * 0.49f;
            float halfW = boxSize * 0.28f;
            float halfH = boxSize * 0.135f;
            float layerGap = boxSize * 0.135f;
            float strokeW = Math.Max(4f, boxSize * (isSmall ? 0.095f : 0.072f));

            using (SolidBrush topFill = new SolidBrush(glyphColor))
            using (Pen layerPen = new Pen(glyphColor, strokeW))
            {
                layerPen.StartCap = LineCap.Round;
                layerPen.EndCap = LineCap.Round;
                layerPen.LineJoin = LineJoin.Round;

                // Top diamond
                float topY = cy - layerGap;
                PointF[] topDiamond = new PointF[]
                {
                    new PointF(cx, topY - halfH),
                    new PointF(cx + halfW, topY),
                    new PointF(cx, topY + halfH),
                    new PointF(cx - halfW, topY)
                };
                g.FillPolygon(topFill, topDiamond);

                // Middle chevron
                PointF[] midChevron = new PointF[]
                {
                    new PointF(cx - halfW, cy),
                    new PointF(cx, cy + halfH),
                    new PointF(cx + halfW, cy)
                };
                g.DrawLines(layerPen, midChevron);

                // Bottom chevron
                float botY = cy + layerGap;
                PointF[] botChevron = new PointF[]
                {
                    new PointF(cx - halfW, botY),
                    new PointF(cx, botY + halfH),
                    new PointF(cx + halfW, botY)
                };
                g.DrawLines(layerPen, botChevron);
            }

            // Status indicator dot at bottom-right
            float dotSize = isSmall ? s * 0.34f : s * 0.26f;
            float dotX = s - dotSize - s * 0.02f;
            float dotY = s - dotSize - s * 0.02f;
            float ringPad = Math.Max(2f, dotSize * 0.16f);

            using (SolidBrush ringBrush = new SolidBrush(Color.FromArgb(240, 15, 23, 42)))
            {
                g.FillEllipse(ringBrush, dotX - ringPad, dotY - ringPad, dotSize + ringPad * 2f, dotSize + ringPad * 2f);
            }
            using (SolidBrush dotBrush = new SolidBrush(dotColor))
            {
                g.FillEllipse(dotBrush, dotX, dotY, dotSize, dotSize);
            }

            Bitmap finalBmp = new Bitmap(targetSize, targetSize, PixelFormat.Format32bppArgb);
            using (Graphics fg = Graphics.FromImage(finalBmp))
            {
                fg.SmoothingMode = SmoothingMode.AntiAlias;
                fg.InterpolationMode = InterpolationMode.HighQualityBicubic;
                fg.PixelOffsetMode = PixelOffsetMode.HighQuality;
                fg.CompositingQuality = CompositingQuality.HighQuality;
                fg.Clear(Color.Transparent);
                fg.DrawImage(hi, new Rectangle(0, 0, targetSize, targetSize));
            }
            return finalBmp;
        }
    }

    private static GraphicsPath CreateRoundedRect(RectangleF rect, float radius)
    {
        GraphicsPath path = new GraphicsPath();
        float d = radius * 2f;
        path.AddArc(rect.X, rect.Y, d, d, 180, 90);
        path.AddArc(rect.Right - d, rect.Y, d, d, 270, 90);
        path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
        path.AddArc(rect.X, rect.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }
}

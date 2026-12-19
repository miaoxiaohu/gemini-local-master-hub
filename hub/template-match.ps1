param(
  [Parameter(Mandatory=$true)][string]$ScreenPath,
  [Parameter(Mandatory=$true)][string]$TemplatePath,
  [double]$Threshold = 0.80,
  [string]$Scales = "1.0"
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class FastTemplateMatcher {
    private static byte[] ToGray(Bitmap bmp, out int w, out int h) {
        w = bmp.Width;
        h = bmp.Height;
        var rect = new Rectangle(0, 0, w, h);
        var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        int stride = data.Stride;
        byte[] raw = new byte[stride * h];
        Marshal.Copy(data.Scan0, raw, 0, raw.Length);
        bmp.UnlockBits(data);
        byte[] gray = new byte[w * h];
        for (int y = 0; y < h; y++) {
            int rowOff = y * stride;
            int gOff = y * w;
            for (int x = 0; x < w; x++) {
                int p = rowOff + x * 3;
                // BGR -> luminance
                gray[gOff + x] = (byte)((raw[p + 2] * 77 + raw[p + 1] * 150 + raw[p] * 29) >> 8);
            }
        }
        return gray;
    }

    private static double EvalNcc(byte[] s, int sw, byte[] t, int tw, int th, int ox, int oy, int step, double tMean, double tNorm) {
        double sSum = 0, sSq = 0, dot = 0;
        int n = 0;
        for (int y = 0; y < th; y += step) {
            int sRow = (oy + y) * sw + ox;
            int tRow = y * tw;
            for (int x = 0; x < tw; x += step) {
                double sv = s[sRow + x];
                double tv = t[tRow + x];
                sSum += sv;
                sSq += sv * sv;
                dot += sv * (tv - tMean);
                n++;
            }
        }
        double sVar = sSq - (sSum * sSum) / n;
        if (sVar < 1e-6) return 0.0;
        // Scale tNorm when strided
        double denom = Math.Sqrt(sVar) * tNorm;
        return denom > 1e-6 ? dot / denom : 0.0;
    }

    private static void ComputeTemplateStats(byte[] t, int tw, int th, int step, out double mean, out double norm) {
        double sum = 0;
        int n = 0;
        for (int y = 0; y < th; y += step) {
            int row = y * tw;
            for (int x = 0; x < tw; x += step) { sum += t[row + x]; n++; }
        }
        mean = sum / Math.Max(1, n);
        double sq = 0;
        for (int y = 0; y < th; y += step) {
            int row = y * tw;
            for (int x = 0; x < tw; x += step) {
                double d = t[row + x] - mean;
                sq += d * d;
            }
        }
        norm = Math.Sqrt(sq);
    }

    public static string Match(string screenPath, string templatePath, double threshold, double[] scales) {
        using (var sBmp = new Bitmap(screenPath))
        using (var tOrig = new Bitmap(templatePath)) {
            int sw, sh;
            byte[] sGray = ToGray(sBmp, out sw, out sh);

            double bestScore = -1.0;
            int bestX = 0, bestY = 0, bestW = 0, bestH = 0;
            double bestScale = 1.0;

            foreach (double sc in scales) {
                int tw = Math.Max(4, (int)Math.Round(tOrig.Width * sc));
                int th = Math.Max(4, (int)Math.Round(tOrig.Height * sc));
                if (tw > sw || th > sh) continue;

                Bitmap tBmp = (tw == tOrig.Width && th == tOrig.Height) ? tOrig : new Bitmap(tOrig, new Size(tw, th));
                try {
                    int dummyW, dummyH;
                    byte[] tGray = ToGray(tBmp, out dummyW, out dummyH);

                    int coarseStep = (tw >= 24 && th >= 24) ? 4 : 2;
                    int scanStride = coarseStep;
                    double cMean, cNorm;
                    ComputeTemplateStats(tGray, tw, th, coarseStep, out cMean, out cNorm);
                    if (cNorm < 1e-6) continue;

                    // Keep top 5 spatially separated coarse candidates (simple NMS)
                    int maxC = 5;
                    int nmsDistX = Math.Max(scanStride * 2, tw / 2);
                    int nmsDistY = Math.Max(scanStride * 2, th / 2);
                    double[] topS = new double[maxC];
                    int[] topX = new int[maxC];
                    int[] topY = new int[maxC];
                    for (int i = 0; i < maxC; i++) topS[i] = -2.0;

                    int maxX = sw - tw;
                    int maxY = sh - th;
                    for (int y = 0; y <= maxY; y += scanStride) {
                        for (int x = 0; x <= maxX; x += scanStride) {
                            double scVal = EvalNcc(sGray, sw, tGray, tw, th, x, y, coarseStep, cMean, cNorm);
                            int nearIdx = -1;
                            for (int k = 0; k < maxC; k++) {
                                if (topS[k] < -1.5) break;
                                if (Math.Abs(x - topX[k]) < nmsDistX && Math.Abs(y - topY[k]) < nmsDistY) {
                                    nearIdx = k;
                                    break;
                                }
                            }
                            if (nearIdx >= 0) {
                                if (scVal > topS[nearIdx]) {
                                    topS[nearIdx] = scVal;
                                    topX[nearIdx] = x;
                                    topY[nearIdx] = y;
                                    int pos = nearIdx;
                                    while (pos > 0 && topS[pos] > topS[pos - 1]) {
                                        double tmpS = topS[pos - 1]; topS[pos - 1] = topS[pos]; topS[pos] = tmpS;
                                        int tmpX = topX[pos - 1]; topX[pos - 1] = topX[pos]; topX[pos] = tmpX;
                                        int tmpY = topY[pos - 1]; topY[pos - 1] = topY[pos]; topY[pos] = tmpY;
                                        pos--;
                                    }
                                }
                            } else if (scVal > topS[maxC - 1]) {
                                int pos = maxC - 1;
                                while (pos > 0 && scVal > topS[pos - 1]) {
                                    topS[pos] = topS[pos - 1];
                                    topX[pos] = topX[pos - 1];
                                    topY[pos] = topY[pos - 1];
                                    pos--;
                                }
                                topS[pos] = scVal;
                                topX[pos] = x;
                                topY[pos] = y;
                            }
                        }
                    }

                    // Fine refine around top candidates at step=1
                    double fMean, fNorm;
                    ComputeTemplateStats(tGray, tw, th, 1, out fMean, out fNorm);
                    if (fNorm < 1e-6) continue;

                    for (int i = 0; i < maxC; i++) {
                        if (topS[i] < -1.5) break;
                        int y0 = Math.Max(0, topY[i] - scanStride);
                        int y1 = Math.Min(maxY, topY[i] + scanStride);
                        int x0 = Math.Max(0, topX[i] - scanStride);
                        int x1 = Math.Min(maxX, topX[i] + scanStride);
                        for (int y = y0; y <= y1; y++) {
                            for (int x = x0; x <= x1; x++) {
                                double scVal = EvalNcc(sGray, sw, tGray, tw, th, x, y, 1, fMean, fNorm);
                                if (scVal > bestScore) {
                                    bestScore = scVal;
                                    bestX = x;
                                    bestY = y;
                                    bestW = tw;
                                    bestH = th;
                                    bestScale = sc;
                                }
                            }
                        }
                    }
                } finally {
                    if (!ReferenceEquals(tBmp, tOrig)) tBmp.Dispose();
                }
            }

            bool found = bestScore >= threshold;
            int cx = bestX + bestW / 2;
            int cy = bestY + bestH / 2;
            return string.Format(
                System.Globalization.CultureInfo.InvariantCulture,
                "{{\"found\":{0},\"score\":{1:F4},\"threshold\":{2:F4},\"x\":{3},\"y\":{4},\"width\":{5},\"height\":{6},\"cx\":{7},\"cy\":{8},\"scale\":{9:F2},\"screenWidth\":{10},\"screenHeight\":{11}}}",
                found ? "true" : "false", bestScore, threshold, bestX, bestY, bestW, bestH, cx, cy, bestScale, sw, sh
            );
        }
    }
}
"@

$scaleVals = [double[]]@(
  $Scales -split ',' |
    ForEach-Object { $_.Trim() } |
    Where-Object { $_.Length -gt 0 } |
    ForEach-Object {
      $v = 0.0
      if ([double]::TryParse($_, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$v) -and $v -gt 0.05 -and $v -le 5.0) {
        $v
      }
    }
)
if ($scaleVals.Length -eq 0) {
  throw "No valid scale factors (expected positive numbers in 0.05..5.0, e.g. '1.0' or '0.8,1.0,1.2')."
}
[FastTemplateMatcher]::Match($ScreenPath, $TemplatePath, $Threshold, $scaleVals)

param(
  [Parameter(Mandatory=$true)][string]$ImagePath,
  [AllowEmptyString()][string]$Query = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRT($WinRtTask, $ResultType) {
  $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}

$fullPath = [System.IO.Path]::GetFullPath($ImagePath)
$stream = $null
$bitmap = $null
$imgWidth = 0
$imgHeight = 0
$invScaleX = 1.0
$invScaleY = 1.0
$ocrResult = $null

try {
  $file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($fullPath)) ([Windows.Storage.StorageFile])
  $stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $imgWidth = [int]$decoder.PixelWidth
  $imgHeight = [int]$decoder.PixelHeight
  $maxDim = 4096
  try {
    $engineMax = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension
    if ($engineMax -gt 0) { $maxDim = $engineMax }
  } catch {}
  if ($imgWidth -gt $maxDim -or $imgHeight -gt $maxDim) {
    $scale = [Math]::Min([double]$maxDim / [double]$imgWidth, [double]$maxDim / [double]$imgHeight)
    $scaledW = [uint32][Math]::Max(1, [Math]::Floor($imgWidth * $scale))
    $scaledH = [uint32][Math]::Max(1, [Math]::Floor($imgHeight * $scale))
    $transform = [Windows.Graphics.Imaging.BitmapTransform]::new()
    $transform.ScaledWidth = $scaledW
    $transform.ScaledHeight = $scaledH
    $transform.InterpolationMode = [Windows.Graphics.Imaging.BitmapInterpolationMode]::Fant
    $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync(
      $decoder.BitmapPixelFormat,
      $decoder.BitmapAlphaMode,
      $transform,
      [Windows.Graphics.Imaging.ExifOrientationMode]::IgnoreExifOrientation,
      [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage
    )) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $invScaleX = [double]$imgWidth / [double]$scaledW
    $invScaleY = [double]$imgHeight / [double]$scaledH
  } else {
    $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  }

  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if (-not $engine) {
    foreach ($tag in @("zh-Hans-CN", "en-US")) {
      $lang = [Windows.Globalization.Language]::new($tag)
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
      if ($engine) { break }
    }
  }
  if (-not $engine) {
    throw "No Windows WinRT OCR language pack available on this machine."
  }
  $ocrResult = Await-WinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
} finally {
  if ($bitmap) { try { $bitmap.Dispose() } catch {} }
  if ($stream) { try { $stream.Dispose() } catch {} }
}

$linesOut = @()
$matchesOut = @()
$terms = @()
if ($Query) {
  $terms = ($Query -split '\|') | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 }
}

foreach ($line in $ocrResult.Lines) {
  $minX = [double]::PositiveInfinity
  $minY = [double]::PositiveInfinity
  $maxX = 0.0
  $maxY = 0.0
  $wordSpans = @()
  $sb = [System.Text.StringBuilder]::new()
  $prevWordText = ""
  foreach ($w in $line.Words) {
    $r = $w.BoundingRect
    $rx = $r.X * $invScaleX
    $ry = $r.Y * $invScaleY
    $rw = $r.Width * $invScaleX
    $rh = $r.Height * $invScaleY
    if ($rx -lt $minX) { $minX = $rx }
    if ($ry -lt $minY) { $minY = $ry }
    if (($rx + $rw) -gt $maxX) { $maxX = $rx + $rw }
    if (($ry + $rh) -gt $maxY) { $maxY = $ry + $rh }
    $wt = [string]$w.Text
    if ($sb.Length -gt 0) {
      $prevIsCjk = $prevWordText -match '[\u4e00-\u9fff]$'
      $currIsCjk = $wt -match '^[\u4e00-\u9fff]'
      if (-not ($prevIsCjk -and $currIsCjk)) {
        [void]$sb.Append(' ')
      }
    }
    $sIdx = $sb.Length
    [void]$sb.Append($wt)
    $eIdx = $sb.Length
    $wordSpans += [pscustomobject]@{ start = $sIdx; end = $eIdx; x = $rx; y = $ry; w = $rw; h = $rh }
    $prevWordText = $wt
  }
  if ([double]::IsInfinity($minX)) { continue }
  $wVal = [Math]::Round($maxX - $minX)
  $hVal = [Math]::Round($maxY - $minY)
  $xVal = [Math]::Round($minX)
  $yVal = [Math]::Round($minY)
  $cx = [Math]::Round($minX + ($maxX - $minX) / 2.0)
  $cy = [Math]::Round($minY + ($maxY - $minY) / 2.0)
  # Remove artificial CJK spaces inserted by WinRT OCR for clean matching
  $compactText = if ($sb.Length -gt 0) { $sb.ToString() } else { ($line.Text -replace '(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])', '') }
  $item = [ordered]@{
    text = $compactText
    x = $xVal
    y = $yVal
    width = $wVal
    height = $hVal
    cx = $cx
    cy = $cy
  }
  $linesOut += $item

  if ($terms.Count -gt 0) {
    $matchedItem = $null
    foreach ($t in $terms) {
      $hitIdx = $compactText.IndexOf($t, [System.StringComparison]::OrdinalIgnoreCase)
      if ($hitIdx -ge 0) {
        $hitEnd = $hitIdx + $t.Length
        $mMinX = [double]::PositiveInfinity
        $mMinY = [double]::PositiveInfinity
        $mMaxX = 0.0
        $mMaxY = 0.0
        foreach ($sp in $wordSpans) {
          if ($sp.end -gt $hitIdx -and $sp.start -lt $hitEnd) {
            if ($sp.x -lt $mMinX) { $mMinX = $sp.x }
            if ($sp.y -lt $mMinY) { $mMinY = $sp.y }
            if (($sp.x + $sp.w) -gt $mMaxX) { $mMaxX = $sp.x + $sp.w }
            if (($sp.y + $sp.h) -gt $mMaxY) { $mMaxY = $sp.y + $sp.h }
          }
        }
        if (-not [double]::IsInfinity($mMinX)) {
          $matchedItem = [ordered]@{
            text = $compactText
            matchedTerm = $t
            x = [Math]::Round($mMinX)
            y = [Math]::Round($mMinY)
            width = [Math]::Round($mMaxX - $mMinX)
            height = [Math]::Round($mMaxY - $mMinY)
            cx = [Math]::Round($mMinX + ($mMaxX - $mMinX) / 2.0)
            cy = [Math]::Round($mMinY + ($mMaxY - $mMinY) / 2.0)
          }
        } else {
          $matchedItem = $item
        }
        break
      }
      if ($line.Text.IndexOf($t, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $matchedItem = $item
        break
      }
    }
    if ($null -ne $matchedItem) {
      $matchesOut += $matchedItem
    }
  }
}

$maxLines = if ($terms.Count -gt 0 -and $matchesOut.Count -gt 0) { 40 } else { 80 }
$selectedLines = @()
for ($i = 0; $i -lt $linesOut.Count -and $i -lt $maxLines; $i++) {
  $selectedLines += $linesOut[$i]
}

$payload = [ordered]@{
  width = $imgWidth
  height = $imgHeight
  lineCount = $linesOut.Count
  query = $Query
  matches = $matchesOut
  lines = $selectedLines
}
$payload | ConvertTo-Json -Depth 5 -Compress

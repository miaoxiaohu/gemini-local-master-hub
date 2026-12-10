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
$ocrResult = $null

try {
  $file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($fullPath)) ([Windows.Storage.StorageFile])
  $stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $imgWidth = $decoder.PixelWidth
  $imgHeight = $decoder.PixelHeight
  $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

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
  foreach ($w in $line.Words) {
    $r = $w.BoundingRect
    if ($r.X -lt $minX) { $minX = $r.X }
    if ($r.Y -lt $minY) { $minY = $r.Y }
    if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
    if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
  }
  if ([double]::IsInfinity($minX)) { continue }
  $wVal = [Math]::Round($maxX - $minX)
  $hVal = [Math]::Round($maxY - $minY)
  $xVal = [Math]::Round($minX)
  $yVal = [Math]::Round($minY)
  $cx = [Math]::Round($minX + ($maxX - $minX) / 2.0)
  $cy = [Math]::Round($minY + ($maxY - $minY) / 2.0)
  # Remove artificial CJK spaces inserted by WinRT OCR for clean matching
  $compactText = ($line.Text -replace '(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])', '')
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
    $matched = $false
    foreach ($t in $terms) {
      if ($compactText.IndexOf($t, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
          $line.Text.IndexOf($t, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $matched = $true
        break
      }
    }
    if ($matched) {
      $matchesOut += $item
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

# KLINELAB local server (Windows, no install needed) - v48 (version label is read from version.json)
# Double-click start-local.bat. It always replaces an older KLINELAB server window,
# serves THIS folder with no browser caching, and opens the browser at the right port.
param([switch]$NoBrowser, [int]$StartPort = 8080, [int]$EndPort = 0)
if ($EndPort -lt $StartPort) { $EndPort = $StartPort + 10 }
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootFull = [IO.Path]::GetFullPath($root).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar

# version label from version.json (e.g. v47.1)
$label = 'v?'
try { $label = (Get-Content -Raw -Encoding UTF8 (Join-Path $root 'version.json') | ConvertFrom-Json).label } catch {}
try { $Host.UI.RawUI.WindowTitle = "KLINELAB $label - local server (starting)" } catch {}
Write-Host ""
Write-Host "  KLINELAB $label  (folder: $root)" -ForegroundColor Green
Write-Host ""

# 1) stop older KLINELAB servers: ONLY powershell/pwsh processes whose command line contains serve-local.ps1
$old = @()
try {
  $old = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" |
    Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine -match 'serve-local\.ps1' } |
    ForEach-Object { [pscustomobject]@{ Id = [int]$_.ProcessId; Cmd = $_.CommandLine } })
} catch {
  try {
    $old = @(Get-Process -Name powershell, pwsh -ErrorAction SilentlyContinue |
      Where-Object { $_.Id -ne $PID -and $_.CommandLine -and $_.CommandLine -match 'serve-local\.ps1' } |
      ForEach-Object { [pscustomobject]@{ Id = $_.Id; Cmd = $_.CommandLine } })
  } catch { $old = @() }
}
foreach ($p in $old) {
  try {
    Stop-Process -Id $p.Id -Force
    Write-Host "  Stopped old KLINELAB server (PID $($p.Id))  /  ปิดเซิร์ฟเวอร์เวอร์ชันเก่าแล้ว" -ForegroundColor Yellow
  } catch { Write-Host "  Could not stop old server PID $($p.Id): $($_.Exception.Message)" -ForegroundColor Red }
}
if ($old.Count -gt 0) { Start-Sleep -Milliseconds 1500 }

# 2) listen on 8080; if something else holds it, use 8081..8090
$listener = $null; $port = 0
for ($p = $StartPort; $p -le $EndPort; $p++) {
  $l = New-Object System.Net.HttpListener
  $l.Prefixes.Add("http://localhost:$p/")
  try { $l.Start(); $listener = $l; $port = $p; break }
  catch {
    try { $l.Close() } catch {}
    if ($p -eq $StartPort) {
      Write-Host "  Port $p is used by another program (not KLINELAB). Trying the next port..." -ForegroundColor Yellow
      Write-Host "  พอร์ต $p ถูกโปรแกรมอื่นใช้อยู่ (ไม่ใช่ KLINELAB) — กำลังลองพอร์ตถัดไป" -ForegroundColor Yellow
    }
  }
}
if (-not $listener) {
  Write-Host "  ERROR: ports $StartPort-$EndPort are all in use. Restart the computer and try again." -ForegroundColor Red
  Write-Host "  เปิดไม่ได้: พอร์ต $StartPort-$EndPort ถูกใช้หมด — รีสตาร์ทเครื่องแล้วลองใหม่" -ForegroundColor Red
  exit 1
}
$url = "http://localhost:$port/?v=" + ($label -replace '^v', '')
try { $Host.UI.RawUI.WindowTitle = "KLINELAB $label - http://localhost:$port/ (close = stop)" } catch {}
Write-Host "  KLINELAB $label is running:  $url" -ForegroundColor Green
if ($port -ne $StartPort) {
  Write-Host "  NOTE: using port $port instead of $StartPort - log in again once on this port." -ForegroundColor Yellow
  Write-Host "  หมายเหตุ: ใช้พอร์ต $port แทน $StartPort — ครั้งแรกอาจต้องล็อกอินใหม่" -ForegroundColor Yellow
}
Write-Host "  Close this window to stop.  /  ปิดหน้าต่างนี้ = หยุดเซิร์ฟเวอร์"
if (-not $NoBrowser) { try { Start-Process $url } catch { Write-Host "  Open $url in Chrome/Edge" } }

$types = @{ '.html'='text/html; charset=utf-8'; '.htm'='text/html; charset=utf-8'; '.js'='text/javascript; charset=utf-8'; '.mjs'='text/javascript; charset=utf-8'; '.css'='text/css; charset=utf-8'; '.json'='application/json; charset=utf-8'; '.webmanifest'='application/manifest+json'; '.svg'='image/svg+xml'; '.png'='image/png'; '.jpg'='image/jpeg'; '.jpeg'='image/jpeg'; '.webp'='image/webp'; '.ico'='image/x-icon'; '.woff2'='font/woff2'; '.bin'='application/octet-stream'; '.txt'='text/plain; charset=utf-8'; '.md'='text/plain; charset=utf-8' }
while ($listener.IsListening) {
  try { $ctx = $listener.GetContext() } catch { break }
  try {
    $res = $ctx.Response
    # never let the browser keep an old copy of the app files
    $res.Headers['Cache-Control'] = 'no-store, no-cache, must-revalidate'
    $res.Headers['Pragma'] = 'no-cache'
    $res.Headers['Expires'] = '0'
    $res.Headers['X-KLINELAB-Version'] = [string]$label
    $path = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath.TrimStart('/'))
    if ($path -eq '' -or $path.EndsWith('/')) { $path = $path + 'index.html' }
    $file = [IO.Path]::GetFullPath((Join-Path $root $path))
    if (-not $file.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $file -PathType Leaf)) {
      $res.StatusCode = 404
    } else {
      $ext = [IO.Path]::GetExtension($file).ToLower()
      $res.ContentType = $(if ($types.ContainsKey($ext)) { $types[$ext] } else { 'application/octet-stream' })
      $bytes = [IO.File]::ReadAllBytes($file)
      $res.ContentLength64 = $bytes.Length
      if ($ctx.Request.HttpMethod -ne 'HEAD') { $res.OutputStream.Write($bytes, 0, $bytes.Length) }
    }
  } catch { try { $ctx.Response.StatusCode = 500 } catch {} }
  try { $ctx.Response.Close() } catch {}
}

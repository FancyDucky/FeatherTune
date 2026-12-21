# Downloads the tools FeatherTune bundles: yt-dlp, and FFmpeg's essentials build
# (ffmpeg + ffprobe) from gyan.dev. They are too big to keep in Git.
# Run from the repository root:  powershell -ExecutionPolicy Bypass -File scripts\get-tools.ps1

$ErrorActionPreference = 'Stop'
$binaries = Join-Path $PSScriptRoot '..\src-tauri\binaries'
$suffix = '-x86_64-pc-windows-msvc.exe'
New-Item -ItemType Directory -Force $binaries | Out-Null

Write-Host 'Downloading yt-dlp...'
Invoke-WebRequest 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' `
  -OutFile (Join-Path $binaries "yt-dlp$suffix")

Write-Host 'Downloading FFmpeg essentials...'
$zip = Join-Path $env:TEMP 'ffmpeg-release-essentials.zip'
$unpacked = Join-Path $env:TEMP 'ffmpeg-release-essentials'
Invoke-WebRequest 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' -OutFile $zip
if (Test-Path $unpacked) { Remove-Item -Recurse -Force $unpacked }
Expand-Archive $zip $unpacked
foreach ($tool in 'ffmpeg', 'ffprobe') {
  $exe = Get-ChildItem $unpacked -Recurse -Filter "$tool.exe" | Select-Object -First 1
  Copy-Item $exe.FullName (Join-Path $binaries "$tool$suffix") -Force
}
Remove-Item -Recurse -Force $zip, $unpacked

Write-Host "Done. Tools are in $binaries"

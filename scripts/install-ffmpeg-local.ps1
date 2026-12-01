# Copyright (c) 2026 Ray Klundt
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Sprint 6.5 (D51): install a PINNED ffmpeg/ffprobe into the repo-local, gitignored `.tools/ffmpeg/`
# so the transcoder INTEGRATION suite can run on a Windows dev machine without a machine-wide ffmpeg
# (no global PATH change, no installer, nothing outside this checkout). Delete `.tools/` to uninstall.
#
# `transcoder/vitest.integration.config.ts` puts `.tools/ffmpeg/bin` on PATH for the test run only,
# so after this script `pnpm test:integration` just works.
#
# VERSION: 5.1.2, the newest 5.1.x Windows build published. Same 5.1 branch as the image's Debian
# ffmpeg 5.1.x (bugfix-level skew only). The IMAGE remains the canonical ffmpeg: CI runs the suite
# inside it (transcoder/scripts/integration-in-image.sh). A local pass is a fast signal, not the gate.
#
# SOURCE: gyan.dev's official Windows builds (GitHub mirror GyanD/codexffmpeg), "essentials"
# variant: GPL, no nonfree codecs, so no libfdk_aac (D27). The zip's SHA-256 is pinned below and
# verified before anything is extracted. gyan.dev publishes no checksum for archived releases, so the
# pin was recorded from the first download (2026-12-01, size matching the release asset). It is
# trust-on-first-use: it guarantees every later install gets the same bytes, not that the first was
# genuine. Acceptable for a local-only test tool that never ships.
#
# Usage (from the repo root):  powershell -ExecutionPolicy Bypass -File scripts\install-ffmpeg-local.ps1

$ErrorActionPreference = 'Stop'

$Version = '5.1.2'
$Url     = "https://github.com/GyanD/codexffmpeg/releases/download/$Version/ffmpeg-$Version-essentials_build.zip"
$Sha256  = 'ff9f2ecae5e21818400712d13657547a2353ef58a88e6e3f58c91efc49081a4a'

$Repo   = Split-Path -Parent $PSScriptRoot
$Target = Join-Path $Repo '.tools\ffmpeg'
$Bin    = Join-Path $Target 'bin'
$Stamp  = Join-Path $Target 'VERSION'

if ((Test-Path (Join-Path $Bin 'ffmpeg.exe')) -and (Test-Path $Stamp) -and ((Get-Content $Stamp -Raw).Trim() -eq $Version)) {
    Write-Host "ffmpeg $Version already installed in .tools\ffmpeg - nothing to do."
    exit 0
}

$Work = Join-Path ([System.IO.Path]::GetTempPath()) ("slaylist-ffmpeg-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Work | Out-Null
try {
    $Zip = Join-Path $Work 'ffmpeg.zip'
    Write-Host "Downloading ffmpeg $Version essentials (~83 MB)..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $ProgressPreference = 'SilentlyContinue'   # PS 5.1's progress bar makes Invoke-WebRequest very slow
    Invoke-WebRequest -Uri $Url -OutFile $Zip -UseBasicParsing

    $Actual = (Get-FileHash -Algorithm SHA256 -Path $Zip).Hash.ToLowerInvariant()
    if ($Actual -ne $Sha256) {
        throw "SHA-256 mismatch for $Url`n  expected $Sha256`n  actual   $Actual`nRefusing to install."
    }

    Expand-Archive -Path $Zip -DestinationPath $Work
    $Src = Join-Path $Work "ffmpeg-$Version-essentials_build"

    if (Test-Path $Target) { Remove-Item -Recurse -Force $Target -Confirm:$false }
    New-Item -ItemType Directory -Path $Bin | Out-Null
    foreach ($exe in 'ffmpeg.exe', 'ffprobe.exe') { Copy-Item (Join-Path $Src "bin\$exe") $Bin }
    Copy-Item (Join-Path $Src 'LICENSE') $Target   # ffmpeg's GPL text travels with the binaries
    Set-Content -Path $Stamp -Value $Version -Encoding ascii

    & (Join-Path $Bin 'ffmpeg.exe') -hide_banner -version | Select-Object -First 1
    Write-Host "Installed to .tools\ffmpeg (gitignored). Run: pnpm test:integration"
}
finally {
    Remove-Item -Recurse -Force $Work -Confirm:$false -ErrorAction SilentlyContinue
}

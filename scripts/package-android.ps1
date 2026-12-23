param(
    [Parameter(Mandatory)][string]$Esbuild,
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '../dist/android-preview')
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$manifest = Join-Path $root 'plugin.android.toml'
$version = [regex]::Match((Get-Content -LiteralPath $manifest -Raw), '(?m)^version = "(\d+\.\d+\.\d+)"').Groups[1].Value
if (-not $version) { throw 'The Android plugin manifest is missing a version.' }
$esbuildPath = (Get-Command -Name $Esbuild -CommandType Application -ErrorAction Stop).Source

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$archive = Join-Path $OutputDirectory "twitch-cleanfeed-streamnook-$version-android.zip"
$staging = Join-Path ([IO.Path]::GetTempPath()) ('cleanfeed-android-' + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $staging | Out-Null
try {
    Copy-Item -LiteralPath $manifest -Destination (Join-Path $staging 'plugin.toml')
    $source = Join-Path $staging 'src'
    New-Item -ItemType Directory -Path $source | Out-Null
    foreach ($file in @('mobile.mjs', 'mobile-notice.mjs', 'core.mjs', 'hls.mjs', 'media-clock.mjs', 'timeline.mjs', 'twitch-master.mjs', 'twitch-web.mjs', 'ui.mjs')) {
        Copy-Item -LiteralPath (Join-Path $root "src/$file") -Destination $source
    }
    foreach ($notice in @('LICENSE', 'NOTICE', 'TwitchAdBlock-MIT.txt', 'GiginoTV-Twitch-Adblock-MIT.txt')) {
        Copy-Item -LiteralPath (Join-Path $root $notice) -Destination $staging
    }
    # esbuild labels modules relative to its working directory.
    Push-Location -LiteralPath $staging
    try {
        & $esbuildPath './src/mobile.mjs' --bundle --format=esm --platform=browser --target=chrome116 '--outfile=cleanfeed-mobile.mjs'
        if ($LASTEXITCODE -ne 0) { throw 'Bundling the Android plugin failed.' }
    } finally {
        Pop-Location
    }
    Compress-Archive -Path (Join-Path $staging '*') -DestinationPath $archive -Force
    Get-FileHash -LiteralPath $archive
} finally {
    $resolved = (Resolve-Path -LiteralPath $staging).ProviderPath
    if ($resolved -eq $staging) { Remove-Item -LiteralPath $resolved -Recurse -Force }
}

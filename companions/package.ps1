# Package the optional desktop UI plugins separately from the CleanFeed resolver.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$output = Join-Path $root 'dist'
New-Item -ItemType Directory -Path $output -Force | Out-Null

$plugins = @(
    'break-notices', 'break-history', 'moment-marks', 'chat-drafts', 'stream-clocks',
    'screen-shade', 'score-cover', 'watch-reminder', 'playback-health', 'stall-journal'
)
foreach ($name in $plugins) {
    $folder = Join-Path $PSScriptRoot $name
    $manifest = Join-Path $folder 'plugin.toml'
    $text = Get-Content -LiteralPath $manifest -Raw
    $version = [regex]::Match($text, '(?m)^version = "(\d+\.\d+\.\d+)"').Groups[1].Value
    if (-not $version) { throw "Missing version for $name" }

    $archive = Join-Path $output "cleanfeed-$name-$version.zip"
    $files = @($manifest, (Join-Path $folder 'main.mjs'), (Join-Path $root 'LICENSE'))
    Compress-Archive -LiteralPath $files -DestinationPath $archive -Force
    Get-FileHash -LiteralPath $archive
}

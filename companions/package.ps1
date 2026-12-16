param(
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '../dist/companions')
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null

foreach ($name in @('chat-drafts', 'screen-shade', 'watch-reminder')) {
    $folder = Join-Path $PSScriptRoot $name
    $manifest = Join-Path $folder 'plugin.toml'
    $text = Get-Content -LiteralPath $manifest -Raw
    $version = [regex]::Match($text, '(?m)^version = "(\d+\.\d+\.\d+)"').Groups[1].Value
    if (-not $version) { throw "Missing version in $manifest" }

    $archive = Join-Path $OutputDirectory "streamnook-$name-$version-windows.zip"
    $files = @($manifest, (Join-Path $folder 'main.mjs'), (Join-Path $root 'LICENSE'))
    Compress-Archive -LiteralPath $files -DestinationPath $archive -Force
    Get-FileHash -LiteralPath $archive
}

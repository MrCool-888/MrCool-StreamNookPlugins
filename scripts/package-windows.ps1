param(
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '../dist')
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$manifest = Get-Content -LiteralPath (Join-Path $root 'plugin.toml') -Raw
$version = [regex]::Match($manifest, '(?m)^version = "(\d+\.\d+\.\d+)"').Groups[1].Value
if (-not $version) { throw 'The plugin manifest is missing a version.' }

$runtime = Join-Path $root 'runtime/node.exe'
$nodeVersion = 'v24.20.0'
$nodeSha256 = '5C976096E04E5C2C1F091938926234CC9FBEBFE9787DDD149351B3B0ECC707B5'
if (-not (Test-Path -LiteralPath $runtime -PathType Leaf)) {
    $download = New-TemporaryFile
    try {
        Invoke-WebRequest -Uri "https://nodejs.org/dist/$nodeVersion/win-x64/node.exe" -OutFile $download.FullName
        if ((Get-FileHash -LiteralPath $download.FullName).Hash -ne $nodeSha256) {
            throw 'The downloaded runtime did not match the Node.js release hash.'
        }
        Move-Item -LiteralPath $download.FullName -Destination $runtime
    } finally {
        if (Test-Path -LiteralPath $download.FullName) {
            Remove-Item -LiteralPath $download.FullName
        }
    }
}
if ((Get-FileHash -LiteralPath $runtime).Hash -ne $nodeSha256) {
    throw 'runtime/node.exe did not match the pinned Windows x64 binary.'
}

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$archive = Join-Path $OutputDirectory "twitch-cleanfeed-streamnook-$version-windows.zip"
$files = @('plugin.toml', 'plugin.cmd', 'src', 'runtime', 'test', 'README.md', 'LICENSE', 'NOTICE',
    'TwitchAdBlock-MIT.txt', 'GiginoTV-Twitch-Adblock-MIT.txt')
Compress-Archive -LiteralPath ($files | ForEach-Object { Join-Path $root $_ }) -DestinationPath $archive
Get-FileHash -LiteralPath $archive

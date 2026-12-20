$ErrorActionPreference = 'Stop'
$release = Invoke-RestMethod 'https://api.github.com/repos/redis-windows/redis-windows/releases/latest'
$asset = $release.assets | Where-Object { $_.name -match 'Windows-x64-(msys2|cygwin)\.zip$' } | Select-Object -First 1
if (!$asset -or $asset.digest -notmatch '^sha256:[0-9a-f]{64}$') { throw 'No checksummed Redis Windows x64 archive' }
Write-Host "Installing $($asset.name)"
$archive = Join-Path $env:RUNNER_TEMP 'redis.zip'
Invoke-WebRequest $asset.browser_download_url -OutFile $archive
if ("sha256:$((Get-FileHash $archive).Hash)" -ne $asset.digest) { throw 'Redis checksum mismatch' }
Expand-Archive $archive out/redis
$binary = Get-ChildItem out/redis -Recurse -Filter redis-server.exe | Select-Object -First 1
if (!$binary) { throw 'redis-server.exe missing' }
$env:REDIS_SERVER = $binary.FullName

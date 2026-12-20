$ErrorActionPreference = 'Stop'
$packages = @(Get-ChildItem out/installers/*-win-x64.exe -File)
if ($packages.Count -ne 1) { throw 'Expected exactly one Windows installer' }
$root = Join-Path $env:RUNNER_TEMP "dsh-ci-$([guid]::NewGuid())"
$exe = Join-Path $root 'DeepSeek Harness.exe'
$log = Join-Path $env:APPDATA 'dsh-offline\dshci\startup.log'
if (Test-Path $log) { throw 'A fresh CI profile is required' }
$env:DSH_HOME = "$root-home"
Get-FileHash $packages[0].FullName
$setup = Start-Process -FilePath $packages[0].FullName -ArgumentList "/S /D=$root" -Wait -PassThru
if ($setup.ExitCode -ne 0) { throw "Install failed $($setup.ExitCode)" }
try {
    $runtime = Join-Path $root 'resources\runtime\primary-runtime'
    $manifest = Get-Content "$runtime\runtime.json" -Raw | ConvertFrom-Json
    if ($manifest.platform -ne 'win32' -or $manifest.arch -ne 'x64') { throw 'Wrong architecture' }
    $deps = Join-Path $runtime dependencies
    $node = Join-Path $deps 'node\bin\node.exe'
    if ((& $node --version) -ne "v$($manifest.node)") { throw 'Node mismatch' }
    if ((& $node "$deps\pnpm\bin\pnpm.mjs" --version) -ne $manifest.pnpm) { throw 'pnpm mismatch' }
    if ((& "$deps\python\python.exe" --version) -ne "Python $($manifest.python)") { throw 'Python mismatch' }
    node scripts/test-login.cjs $exe
    if ($LASTEXITCODE -ne 0) { throw 'Desktop login failed' }
} finally {
    $uninstall = Start-Process -FilePath "$root\Uninstall DeepSeek Harness.exe" -ArgumentList '/S' -Wait -PassThru
    if ($uninstall.ExitCode -ne 0 -or (Test-Path $exe)) { throw 'Uninstall failed' }
}

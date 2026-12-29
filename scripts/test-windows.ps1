$ErrorActionPreference = 'Stop'
$packages = @(Get-ChildItem out/installers/*-win-x64.exe -File)
if ($packages.Count -ne 1) { throw 'Expected exactly one Windows installer' }
$root = Join-Path $env:RUNNER_TEMP "dsh-ci-$([guid]::NewGuid())"
$exe = Join-Path $root 'DeepSeek Harness.exe'
$log = Join-Path $env:APPDATA 'DeepSeek Harness\dshci\startup.log'
if (Test-Path $log) { throw 'A fresh CI profile is required' }
$env:DSH_HOME = "$root-home"
Get-FileHash $packages[0].FullName

# Bounded waits keep a stuck installer/uninstaller from hanging the whole CI job.
# An interrupted pwsh step drops into the interactive debugger on Ctrl+Break,
# which makes the failure look like a script bug instead of a timeout.
function Wait-InstallerProcess($process, [int]$timeoutMs, [string]$label) {
    if (-not $process.WaitForExit($timeoutMs)) {
        try { $process.Kill($true) } catch { try { $process.Kill() } catch { } }
        throw "$label did not exit within $($timeoutMs / 1000)s"
    }
    return $process.ExitCode
}

$installer = Start-Process -FilePath $packages[0].FullName -ArgumentList "/S /D=$root" -PassThru
$failure = $null
try {
    $code = Wait-InstallerProcess $installer 300000 'Installer'
    if ($code -ne 0) { throw "Install failed $code" }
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
} catch {
    $failure = $_
} finally {
    $uninstaller = Join-Path $root 'Uninstall DeepSeek Harness.exe'
    if (Test-Path $uninstaller) {
        $uninstall = Start-Process -FilePath $uninstaller -ArgumentList '/S' -PassThru
        try {
            $code = Wait-InstallerProcess $uninstall 120000 'Uninstaller'
            if ($code -ne 0 -or (Test-Path $exe)) {
                if ($failure) { Write-Warning "Uninstall failed (exit $code); keeping the original error" }
                else { $failure = "Uninstall failed (exit $code)" }
            }
        } catch {
            if ($failure) { Write-Warning "Uninstall error: $($_.Exception.Message)" }
            else { $failure = $_ }
        }
    }
}
if ($failure) { throw $failure }

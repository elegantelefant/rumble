# ABOUTME: Installs a built Rumble .msi or NSIS setup.exe silently, finds the installed sidecar and
# ABOUTME: app, and checks the installed sidecar starts and answers /health (#116).
param([Parameter(Mandatory)][string]$Installer)
$ErrorActionPreference = 'Stop'

$SmokePort = if ($env:RUMBLE_SMOKE_PORT) { [int]$env:RUMBLE_SMOKE_PORT } else { 18765 }
$HealthWaitSeconds = if ($env:RUMBLE_SMOKE_HEALTH_WAIT_SECONDS) { [int]$env:RUMBLE_SMOKE_HEALTH_WAIT_SECONDS } else { 90 }
# msiexec's success codes: done, and done but a restart is pending.
$MsiSuccess = @(0, 3010)
# Where per-machine (MSI) and per-user (NSIS) installs land; searched, not assumed.
$InstallRoots = @($env:ProgramFiles, $env:LOCALAPPDATA)

$before = @(Get-ChildItem -Path $InstallRoots -Filter rumble-sidecar.exe -Recurse -Depth 3 -ErrorAction SilentlyContinue | ForEach-Object FullName)

if ($Installer -like '*.msi') {
  $log = Join-Path $env:RUNNER_TEMP 'rumble-msi.log'
  $install = Start-Process msiexec.exe -ArgumentList '/i', "`"$Installer`"", '/qn', '/l*v', "`"$log`"" -Wait -PassThru
  if ($MsiSuccess -notcontains $install.ExitCode) { Get-Content $log -Tail 40; throw "msiexec exited with $($install.ExitCode)" }
} else {
  $install = Start-Process $Installer -ArgumentList '/S' -Wait -PassThru
  if ($install.ExitCode -ne 0) { throw "$Installer exited with $($install.ExitCode)" }
}

$sidecar = Get-ChildItem -Path $InstallRoots -Filter rumble-sidecar.exe -Recurse -Depth 3 -ErrorAction SilentlyContinue |
  Where-Object { $before -notcontains $_.FullName } | Select-Object -First 1
if (-not $sidecar) { throw "no rumble-sidecar.exe appeared under $($InstallRoots -join ', ') after installing $Installer" }
$appDir = $sidecar.DirectoryName
$app = Get-ChildItem -Path $appDir -Filter *.exe | Where-Object Name -ne 'rumble-sidecar.exe' | Where-Object Name -notlike 'uninstall*'
if (-not $app) { throw "no app executable beside $($sidecar.FullName)" }
Write-Output "installed to $appDir : $(($app | ForEach-Object Name) -join ', '), rumble-sidecar.exe"

# Verify the installed Windows sidecar targets the GUI subsystem (console=False, #219).
$stream = [System.IO.File]::OpenRead($sidecar.FullName)
try {
  $reader = [System.IO.BinaryReader]::new($stream)
  $null = $stream.Seek(0x3C, [System.IO.SeekOrigin]::Begin)
  $peOffset = $reader.ReadInt32()
  $null = $stream.Seek($peOffset + 92, [System.IO.SeekOrigin]::Begin)
  $subsystem = $reader.ReadUInt16()
} finally {
  $stream.Dispose()
}
if ($subsystem -ne 2) {
  throw "expected Windows GUI subsystem (2, console=False) on $($sidecar.FullName), got $subsystem"
}

$dataDir = Join-Path $env:RUNNER_TEMP ("rumble-smoke-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $dataDir | Out-Null
$secret = [guid]::NewGuid().ToString()
$env:RUMBLE_SIDECAR_SECRET = $secret
$env:RUMBLE_DB_KEY = -join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })

$psi = [System.Diagnostics.ProcessStartInfo]::new()
$psi.FileName = $sidecar.FullName
$psi.ArgumentList.Add('--port')
$psi.ArgumentList.Add([string]$SmokePort)
$psi.ArgumentList.Add('--data-dir')
$psi.ArgumentList.Add($dataDir)
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true

$process = [System.Diagnostics.Process]::Start($psi)
# Reading the handle now keeps ExitCode available once the process has gone.
$null = $process.Handle
$stdoutTask = $process.StandardOutput.ReadToEndAsync()
$stderrTask = $process.StandardError.ReadToEndAsync()
$lastError = 'no answer yet'
$healthy = $false
$exitedEarly = $false
$earlyExitCode = $null
try {
  for ($i = 0; $i -lt $HealthWaitSeconds; $i++) {
    try {
      $health = Invoke-RestMethod -Uri "http://127.0.0.1:$SmokePort/health" -Headers @{ 'X-Rumble-Secret' = $secret } -TimeoutSec 2
      Write-Output "installed sidecar answered /health: $($health | ConvertTo-Json -Compress)"
      $healthy = $true
      break
    } catch { $lastError = $_.Exception.Message }
    if ($process.HasExited) {
      $exitedEarly = $true
      $earlyExitCode = $process.ExitCode
      break
    }
    Start-Sleep -Seconds 1
  }
} finally {
  # The PyInstaller bootloader and its Python child: stop the whole tree.
  if (-not $process.HasExited) { & taskkill.exe /PID $process.Id /T /F | Out-Null }
  # taskkill fails if the sidecar exited on its own meanwhile; that must not fail the step.
  $global:LASTEXITCODE = 0
  $null = $process.WaitForExit(5000)
}

$stdout = if ($stdoutTask.Wait(5000)) { $stdoutTask.Result } else { '' }
$stderr = if ($stderrTask.Wait(5000)) { $stderrTask.Result } else { '' }

if ($exitedEarly) {
  if ($stdout) { Write-Output $stdout }
  if ($stderr) { Write-Output $stderr }
  throw "installed sidecar exited with code $earlyExitCode before /health answered"
}
if (-not $healthy) {
  if ($stdout) { Write-Output $stdout }
  if ($stderr) { Write-Output $stderr }
  throw "installed sidecar did not answer /health within ${HealthWaitSeconds}s (last error: $lastError)"
}
if ($stdout -notmatch "(?m)^PORT:$([regex]::Escape([string]$SmokePort))\r?$") {
  if ($stdout) { Write-Output $stdout }
  if ($stderr) { Write-Output $stderr }
  throw "installed sidecar stdout pipe did not contain PORT:$SmokePort"
}
if ([string]::IsNullOrWhiteSpace($stderr)) {
  if ($stdout) { Write-Output $stdout }
  throw 'installed sidecar stderr pipe produced no startup log output'
}
Write-Output "verified Windows sidecar stdout (PORT:$SmokePort) and stderr pipe capture"

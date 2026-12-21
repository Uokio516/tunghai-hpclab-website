# HPC Lab GPU agent installer for Windows. Served by the website at /agent/install.ps1.
#
# Run in PowerShell as Administrator (one line):
#   [Net.ServicePointManager]::SecurityProtocol='Tls12'; & ([scriptblock]::Create((irm https://hpclab.thu.edu.tw/agent/install.ps1))) -Code CODE -Name NAME -Place PLACE
#   ... -Uninstall
#
# Installs a private, pinned Python (python.org embeddable build, checksum
# verified) and one stdlib Python file, then runs it as a SYSTEM scheduled task
# that starts at boot and is restarted if it ever stops. Opens no port, changes
# no firewall, driver or other software. Re-running it upgrades the agent and
# keeps the existing enrolment (add -Reenroll to register as a new host).
#
# This file is ASCII only on purpose: Windows PowerShell 5.1 misreads UTF-8
# scripts without a BOM.
param(
  [string]$Code = "",
  [string]$Name = "",
  [string]$Place = "",
  [string]$Server = "https://hpclab.thu.edu.tw",
  [string]$Proxy = "",
  [switch]$Reenroll,
  [switch]$Uninstall,
  # Testing only: install under this folder, no admin, no scheduled task.
  [string]$TestRoot = ""
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$AgentSha256 = "__AGENT_SHA256__"
$PyVersion = "3.12.10"
$PyZips = @{
  "amd64" = "4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3"
  "arm64" = "3065efc3d382d1cda66757ac71ade11904fa6e350f5a97eb74811acd71ba5532"
}
$TaskName = "HPC Lab Agent"

function Say([string]$m) { Write-Host "hpclab-agent: $m" }
function Die([string]$m) { Write-Host "hpclab-agent: ERROR: $m" -ForegroundColor Red; throw "hpclab-agent: $m" }

if ($TestRoot) {
  $Dir = Join-Path $TestRoot "program"; $Data = Join-Path $TestRoot "data"
} else {
  $Dir = Join-Path $env:ProgramFiles "hpclab-agent"; $Data = Join-Path $env:ProgramData "hpclab-agent"
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $admin) { Die "run PowerShell as Administrator (right-click > Run as administrator)" }
}
$Py = Join-Path $Dir "python\python.exe"
$Agent = Join-Path $Dir "hpclab_agent.py"
$Config = Join-Path $Data "config.json"
$env:HPCLAB_AGENT_CONFIG = $Config
$env:STATE_DIRECTORY = Join-Path $Data "state"
$env:PYTHONIOENCODING = "utf-8"

function Invoke-Agent([string[]]$AgentArgs) {
  # Show the agent's own messages; return only its exit code.
  & $Py -B $Agent @AgentArgs | Out-Host
  return $LASTEXITCODE
}

function Get-Url([string]$Url, [string]$OutFile) {
  $p = @{ Uri = $Url; OutFile = $OutFile; UseBasicParsing = $true; TimeoutSec = 120; MaximumRedirection = 5 }
  if ($Proxy) { $p.Proxy = $Proxy }
  Invoke-WebRequest @p
}

function Stop-AgentTask {
  if ($TestRoot) { return }
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($t) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }
  # A run that outlived its task (or a stuck one) still holds the files.
  Get-CimInstance Win32_Process -Filter "Name='python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ieq $Py } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

# ------------------------------------------------------------------ uninstall
if ($Uninstall) {
  Stop-AgentTask
  if ((Test-Path $Config) -and (Test-Path $Py) -and (Test-Path $Agent)) { [void](Invoke-Agent @("deregister")) }
  if (-not $TestRoot) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    $path = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $parts = $path -split ";" | Where-Object { $_ -and ($_.TrimEnd("\") -ine $Dir) }
    [Environment]::SetEnvironmentVariable("Path", ($parts -join ";"), "Machine")
  }
  Remove-Item -Recurse -Force $Dir, $Data -ErrorAction SilentlyContinue
  Say "removed from this host."
  return
}

# ------------------------------------------------------------------ checks
$Server = $Server.TrimEnd("/")
if ($Server -notmatch '^https://' -and $Server -notmatch '^http://(localhost|127\.0\.0\.1)(:\d+)?$') { Die "server must use https" }
if (-not (Test-Path $Config) -or $Reenroll) {
  if (-not $Code -or -not $Name) { Die "-Code and -Name are required for a new host" }
}
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if (-not $smi -and -not (Test-Path "$env:SystemRoot\System32\nvidia-smi.exe")) {
  Say "warning: nvidia-smi not found; only CPU and memory will be reported until the NVIDIA driver is installed"
}

New-Item -ItemType Directory -Force -Path $Dir, $Data | Out-Null
$Tmp = Join-Path ([IO.Path]::GetTempPath()) ("hpclab-agent-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
try {
  # ---------------------------------------------------------------- python
  $pyOk = $false
  if (Test-Path $Py) {
    $v = & $Py -c "import sys; print('%d.%d.%d' % sys.version_info[:3])" 2>$null
    $pyOk = ($LASTEXITCODE -eq 0 -and $v -eq $PyVersion)
  }
  if (-not $pyOk) {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "amd64" }
    $zip = Join-Path $Tmp "python.zip"
    Say "downloading Python $PyVersion ($arch) from python.org"
    Get-Url "https://www.python.org/ftp/python/$PyVersion/python-$PyVersion-embed-$arch.zip" $zip
    if ((Get-FileHash -Algorithm SHA256 $zip).Hash -ne $PyZips[$arch]) { Die "Python download failed its checksum; nothing was installed" }
    Stop-AgentTask
    Remove-Item -Recurse -Force (Join-Path $Dir "python") -ErrorAction SilentlyContinue
    Expand-Archive -Path $zip -DestinationPath (Join-Path $Dir "python") -Force
  }

  # ---------------------------------------------------------------- agent
  $new = Join-Path $Tmp "agent.py"
  Get-Url "$Server/agent/hpclab_agent.py" $new
  if ($AgentSha256 -notmatch '^[0-9a-f]{64}$' -or (Get-FileHash -Algorithm SHA256 $new).Hash -ne $AgentSha256.ToUpper()) {
    Die "agent download failed its checksum; nothing was installed"
  }
  Stop-AgentTask
  Copy-Item -Force $new $Agent

  # Only SYSTEM and Administrators may read the host token (SIDs, so any Windows language works).
  if (-not $TestRoot) {
    & icacls $Data /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" | Out-Null
  }

  # ---------------------------------------------------------------- enrol
  if (-not (Test-Path $Config) -or $Reenroll) {
    # --opt=value: a value that starts with "-" is still taken as the value.
    $enrol = @("enroll", "--server=$Server", "--code=$Code", "--name=$Name")
    if ($Place) { $enrol += "--place=$Place" }
    if ($Proxy) { $enrol += "--proxy=$Proxy" }
    if ($Reenroll) { $enrol += "--force" }
    $rc = Invoke-Agent $enrol
    if ($rc -ne 0) { Die "enrolment failed (see the message above); the agent was not started" }
  } else {
    Say "already enrolled; upgrading the agent only"
  }

  # ---------------------------------------------------------------- command + task
  $cmd = "@echo off`r`n`"%~dp0python\python.exe`" -B `"%~dp0hpclab_agent.py`" %*`r`n"
  [IO.File]::WriteAllText((Join-Path $Dir "hpclab-agent.cmd"), $cmd, [Text.Encoding]::ASCII)

  if ($TestRoot) { Say "test install done under $TestRoot (no scheduled task)"; return }

  $path = [Environment]::GetEnvironmentVariable("Path", "Machine")
  if (-not (($path -split ";") | Where-Object { $_.TrimEnd("\") -ieq $Dir })) {
    [Environment]::SetEnvironmentVariable("Path", ($path.TrimEnd(";") + ";" + $Dir), "Machine")
  }

  $log = Join-Path $Data "agent.log"
  $action = New-ScheduledTaskAction -Execute $Py -Argument "-B `"$Agent`" run --log `"$log`"" -WorkingDirectory $Dir
  # At boot, plus every 5 minutes as a safety net: if the agent ever stopped,
  # the next tick starts it again; while it runs, the extra start is ignored.
  $boot = New-ScheduledTaskTrigger -AtStartup
  $tick = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
  $who = New-ScheduledTaskPrincipal -UserId "S-1-5-18" -LogonType ServiceAccount -RunLevel Highest
  $set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($boot, $tick) -Principal $who -Settings $set `
    -Description "Reports this host's GPU, CPU and memory to the HPC Lab website ($Server)." -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName

  Start-Sleep -Seconds 8
  Say "checking..."
  [void](Invoke-Agent @("status"))
  Say "installed and running as the scheduled task `"$TaskName`"."
  Say "check any time (Administrator PowerShell): hpclab-agent status    log: $log"
  Say "manage this host at $Server/nodes"
} finally {
  Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue
}

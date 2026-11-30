param(
  [ValidateSet('startup','idle','provider','terminal','chat','hidden','expiry')][string]$Scenario = 'idle',
  [ValidateRange(1,1000)][int]$Samples = 6,
  [ValidateRange(1,60)][int]$IntervalSeconds = 2,
  [string]$Executable = "$env:LOCALAPPDATA\Programs\CloudCode Local\CloudCode Local.exe",
  [string]$OutputFile = '',
  [int]$RootProcessId = 0
)
$ErrorActionPreference = 'Stop'
$previous = @{}
$rows = @()
for ($sample = 0; $sample -lt $Samples; $sample++) {
  $now = [DateTime]::UtcNow
  $inventory = @(Get-CimInstance -Query 'SELECT ProcessId,ParentProcessId,Name,ExecutablePath FROM Win32_Process')
  $owned = @{}
  foreach ($entry in $inventory) { if (($RootProcessId -gt 0 -and [int]$entry.ProcessId -eq $RootProcessId) -or ($RootProcessId -eq 0 -and $entry.ExecutablePath -eq $Executable)) { $owned[[int]$entry.ProcessId] = 'app' } }
  do {
    $added = $false
    foreach ($entry in $inventory) {
      if (-not $owned.ContainsKey([int]$entry.ProcessId) -and $owned.ContainsKey([int]$entry.ParentProcessId)) {
        $owned[[int]$entry.ProcessId] = if ($entry.ExecutablePath -eq $Executable -or $entry.Name -in @('msedgewebview2.exe','crashpad_handler.exe')) { 'app' } else { 'service' }
        $added = $true
      }
    }
  } while ($added)
  foreach ($entry in $inventory) {
    $taskPid = [int]$entry.ProcessId
    if (-not $owned.ContainsKey($taskPid)) { continue }
    $process = Get-Process -Id $taskPid -ErrorAction SilentlyContinue
    if (-not $process) { continue }
    $cpu = $null
    if ($previous.ContainsKey($taskPid)) {
      $elapsed = ($now - $previous[$taskPid].At).TotalSeconds
      if ($elapsed -gt 0) { $cpu = [math]::Round(100 * ($process.CPU - $previous[$taskPid].CPU) / $elapsed / [Environment]::ProcessorCount, 3) }
    }
    $rows += [pscustomobject]@{ At=$now.ToString('o'); Scenario=$Scenario; Sample=$sample; Group=$owned[$taskPid]; Name=$entry.Name; ProcessId=$taskPid; PrivateBytes=$process.PrivateMemorySize64; WorkingSet=$process.WorkingSet64; CpuPercent=$cpu }
    $previous[$taskPid] = @{ At=$now; CPU=$process.CPU }
  }
  if ($sample -lt $Samples - 1) { Start-Sleep -Seconds $IntervalSeconds }
}
if ($OutputFile) { $rows | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $OutputFile -Encoding UTF8 }
$rows | Group-Object Group,Sample | ForEach-Object {
  [pscustomobject]@{ Group=$_.Group[0].Group; Sample=$_.Group[0].Sample; PrivateMiB=[math]::Round(($_.Group | Measure-Object PrivateBytes -Sum).Sum / 1MB,2); WorkingSetMiB=[math]::Round(($_.Group | Measure-Object WorkingSet -Sum).Sum / 1MB,2); CpuPercent=($_.Group | Measure-Object CpuPercent -Sum).Sum }
} | Format-Table -AutoSize

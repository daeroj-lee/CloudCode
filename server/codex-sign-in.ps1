param([Parameter(Mandatory = $true)][string]$Executable)

$arguments = "& '" + $Executable.Replace("'", "''") + "' login; Write-Host ''; Read-Host 'Press Enter to close'"
Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoExit', '-NoProfile', '-Command', $arguments

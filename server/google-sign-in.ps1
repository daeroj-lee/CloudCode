param([Parameter(Mandatory=$true)][string]$Executable, [Parameter(Mandatory=$true)][string]$Workspace)
$ErrorActionPreference = 'Stop'
Start-Process -FilePath $Executable -WorkingDirectory $Workspace -WindowStyle Normal

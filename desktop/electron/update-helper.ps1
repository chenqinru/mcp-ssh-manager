param(
  [int]$ParentProcessId,
  [string]$Target,
  [string]$Installer,
  [string]$ExpectedHash,
  [long]$ExpectedSize,
  [string]$TempDir
)

$ErrorActionPreference = 'Stop'
$restartAllowed = $false
$exitStatus = 1

function Start-Application {
  $application = [System.Diagnostics.ProcessStartInfo]::new()
  $application.FileName = $Target
  $application.WorkingDirectory = [System.IO.Path]::GetDirectoryName($Target)
  $application.UseShellExecute = $false
  $process = [System.Diagnostics.Process]::Start($application)
  $process.Dispose()
}

try {
  Write-Output 'Waiting for the application to quit before installing the update.'
  $parent = Get-Process -Id $ParentProcessId -ErrorAction SilentlyContinue
  if ($null -ne $parent -and -not $parent.WaitForExit(120000)) {
    throw 'The application did not exit within two minutes.'
  }
  $targetFile = Get-Item -LiteralPath $Target
  if ($targetFile.PSIsContainer -or ($targetFile.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
    throw 'The installed application path changed before restart.'
  }
  $restartAllowed = $true
  $file = Get-Item -LiteralPath $Installer
  if ($file.PSIsContainer -or ($file.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or
      $file.Length -ne $ExpectedSize -or (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash -ne $ExpectedHash) {
    throw 'The staged installer no longer matches the release checksum.'
  }

  $start = [System.Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $Installer
  $start.UseShellExecute = $false
  # NSIS reads /D= from the raw command line. The directory has no quotes and
  # is the final argument, even when the full installation path has spaces.
  $start.Arguments = '/S /D=' + [System.IO.Path]::GetDirectoryName($Target)
  $setup = [System.Diagnostics.Process]::Start($start)
  try {
    $setup.WaitForExit()
    if ($setup.ExitCode -ne 0) {
      throw ('The installer exited with code {0}.' -f $setup.ExitCode)
    }
  } finally {
    $setup.Dispose()
  }

  Start-Application
  $exitStatus = 0
  Write-Output 'The update was installed and launched.'
} catch {
  [Console]::Error.WriteLine('Update failed: ' + $_.Exception.Message)
  if ($restartAllowed -and (Test-Path -LiteralPath $Target -PathType Leaf)) {
    try {
      Start-Application
    } catch {
      [Console]::Error.WriteLine('Could not restart the application: ' + $_.Exception.Message)
    }
  }
} finally {
  Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}

exit $exitStatus

$ErrorActionPreference = 'Stop'
$stage = $env:WORKBENCH_UPDATE_STAGE
if ((Split-Path -Path $stage -Leaf) -notmatch '^[.]workbench-update-[a-zA-Z0-9]{6}$') { throw 'Invalid staging directory' }
$root = Split-Path -LiteralPath $stage
$target = Join-Path $stage 'new'
$zip = Join-Path $stage 'update.zip'
$exe = $env:WORKBENCH_UPDATE_EXE
$parts = @('resources\app.asar.unpacked', 'resources\app.asar')
$backup = Join-Path $stage 'old'
$moved = @()
$ready = $false
try {
  $parent = Get-Process -Id $env:WORKBENCH_UPDATE_PID
  if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $env:WORKBENCH_UPDATE_HASH) { throw 'Invalid checksum' }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [Console]::WriteLine('extracting')
  [IO.Compression.ZipFile]::ExtractToDirectory($zip, $target)
  foreach ($part in $parts) {
    if (!(Test-Path -LiteralPath (Join-Path $target $part))) { throw 'Incomplete package' }
  }
  [IO.Directory]::CreateDirectory((Join-Path $backup 'resources')) | Out-Null
  [Console]::WriteLine('ready')
  $ready = $true
  $parent.WaitForExit()
  if (!(Test-Path -LiteralPath (Join-Path $stage 'install'))) {
    Set-Location -LiteralPath $root
    Remove-Item -LiteralPath $stage -Recurse -Force
    return
  }
  foreach ($part in $parts) {
    $destination = Join-Path $root $part
    Move-Item -LiteralPath $destination -Destination (Join-Path $backup $part)
    $moved += $part
    Move-Item -LiteralPath (Join-Path $target $part) -Destination $destination
  }
  Start-Process -FilePath (Join-Path $root $exe) -WorkingDirectory $root
} catch {
  if ($ready) {
    foreach ($part in $moved) {
      $destination = Join-Path $root $part
      if (Test-Path -LiteralPath $destination) { Move-Item -LiteralPath $destination -Destination (Join-Path $target $part) }
      Move-Item -LiteralPath (Join-Path $backup $part) -Destination $destination
    }
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show('Update failed. Please reopen the app or download the full ZIP.')
  }
  exit 1
}
Set-Location -LiteralPath $root
Remove-Item -LiteralPath $stage -Recurse -Force

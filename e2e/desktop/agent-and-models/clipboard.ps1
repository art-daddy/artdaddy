# Put one file (or one picture) on the Windows clipboard for the attachment lane's paste scenario
# (attachRefs.mjs), and put back what was there before when told to.
#
# Whatever the person had on the clipboard is kept in THIS process's memory only (text, rich text, HTML, a file list,
# a picture) and written nowhere; this script prints only the names of the formats it held, never their content.
#
#   powershell -STA -File clipboard.ps1 -File <path>            a copied file, as Explorer's Copy puts it (CF_HDROP)
#   powershell -STA -File clipboard.ps1 -File <png> -Image      the picture itself, as a screenshot tool puts it
#
# It prints "READY <what>" once the clipboard holds the file, then waits for one line on standard input ("restore", or
# the input closing), puts the earlier content back, prints "RESTORED <formats>" and exits.
param(
  [Parameter(Mandatory = $true)][string]$File,
  [switch]$Image
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$CB = [System.Windows.Forms.Clipboard]
$DF = [System.Windows.Forms.DataFormats]

function Retry([scriptblock]$what) {
  # Another program may hold the clipboard open for a moment.
  for ($i = 0; $i -lt 20; $i++) {
    try { return & $what } catch { Start-Sleep -Milliseconds 100 }
  }
  return & $what
}

$held = [ordered]@{}
try {
  $data = Retry { $CB::GetDataObject() }
  if ($data) {
    foreach ($f in @($DF::UnicodeText, $DF::Rtf, $DF::Html)) {
      try { if ($data.GetDataPresent($f)) { $held[$f] = $data.GetData($f) } } catch {}
    }
    try { if ($data.GetDataPresent($DF::FileDrop)) { $held[$DF::FileDrop] = $data.GetData($DF::FileDrop) } } catch {}
    try { if ($data.GetDataPresent($DF::Bitmap)) { $held[$DF::Bitmap] = $data.GetData($DF::Bitmap) } } catch {}
  }
} catch {}

try {
  if ($Image) {
    $png = [System.Drawing.Image]::FromFile($File)
    $bmp = New-Object System.Drawing.Bitmap $png
    $png.Dispose()
    Retry { $CB::SetImage($bmp) } | Out-Null
    $what = 'picture'
  } else {
    $list = New-Object System.Collections.Specialized.StringCollection
    [void]$list.Add($File)
    Retry { $CB::SetFileDropList($list) } | Out-Null
    $what = 'file'
  }
  "READY $what"
} catch {
  "FAILED $($_.Exception.Message)"
}
[Console]::Out.Flush()

[void][Console]::In.ReadLine()

try {
  if ($held.Count -eq 0) {
    Retry { $CB::Clear() } | Out-Null
  } else {
    $back = New-Object System.Windows.Forms.DataObject
    foreach ($k in $held.Keys) { $back.SetData($k, $held[$k]) }
    Retry { $CB::SetDataObject($back, $true) } | Out-Null
  }
  "RESTORED $(if ($held.Count) { ($held.Keys | ForEach-Object { $_ }) -join ',' } else { 'empty' })"
} catch {
  "RESTORE FAILED $($_.Exception.Message)"
}

<#
.SYNOPSIS
  An App Control for Business (WDAC) policy on a TEST machine that allows everything and denies only the app's own
  helpers named by the lane, by hash, so Windows refuses their start as Smart App Control or a work policy does
  (Event 3077, os error 4551). For helperBlocked.mjs, which cannot change Windows' policy itself (it runs as the
  signed-in test user); run this as an administrator of the test machine, never on a person's PC.

.DESCRIPTION
  -Action serve   watch -Handshake for the lane's requests (want.json: {seq, action: "deny", files: [...]} or
                  {seq, action: "allow"}), apply each and answer done-<seq>.json; stop when the lane writes finished,
                  or after -Minutes. Whatever happens, it ends with the policy allowing everything.
  -Action allow   the policy with nothing denied (takes effect at once).
  -Action remove  allow, then delete the policy file; Windows unloads it at the next restart (no CiTool before
                  Windows 11 22H2 / Server 2025: shutdown /r afterwards).
  -Action status  the policy files that are active, whether user-mode code integrity is enforced, Event 3077 lines.
  -Action probe   start each -File with -version and report how it ended.
  One policy id (below) for every deploy, in the multiple-policy format, deployed by copying its .cip into
  CiPolicies\Active and the CI WMI method Update (no reboot). Only files named artdaddy-*.exe under -Root are denied.
#>
param(
  [Parameter(Mandatory)] [ValidateSet('serve', 'allow', 'remove', 'status', 'probe')] [string]$Action,
  [string]$Handshake = 'C:\qa\work\qa-handshake\helper-blocked',
  [string]$Root = 'C:\qa\work',
  [string[]]$File = @(),
  [int]$Minutes = 60,
  [string]$TestUser = 'artdaddy-qa'
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
# A deny policy on a person's PC would stop their own programs, so this runs only on the QA machine (the name qa-lane.ps1 records).
if ($env:COMPUTERNAME -ne 'artdaddy-qawin1') { throw "refused: $env:COMPUTERNAME is not the QA machine artdaddy-qawin1" }
# powershell -File passes "a,b" as one string.
$File = @($File | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
$PolicyId = '{0D8E5C21-4A1B-4C5E-9F21-2140757A0214}'
$PolicyName = 'ArtDaddy QA: deny the app helpers named by helperBlocked.mjs'
$work = Join-Path $env:ProgramData 'ArtDaddyQA\appcontrol'
$active = Join-Path $env:SystemRoot 'System32\CodeIntegrity\CiPolicies\Active'
$deployed = Join-Path $active "$PolicyId.cip"
New-Item -ItemType Directory -Force -Path $work | Out-Null

function Say([string]$Text) { Write-Output ('[{0:HH:mm:ss}] {1}' -f (Get-Date), $Text) }

function Assert-Helper([string]$Path) {
  $full = [IO.Path]::GetFullPath($Path)
  $under = [IO.Path]::GetFullPath($Root).TrimEnd('\') + '\'
  if (-not $full.StartsWith($under, [StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($full) -notmatch '^artdaddy-[\w.-]+\.exe$') {
    throw "refused: $full is not an artdaddy-*.exe under $Root"
  }
  if (-not (Test-Path -LiteralPath $full)) { throw "no such file: $full" }
  return $full
}

# Writes and loads the policy: allow everything, deny each of $Deny by hash. Returns what it did.
function Deploy([string[]]$Deny) {
  $n = 1 + [int](Get-Content -LiteralPath (Join-Path $work 'version.txt') -ErrorAction SilentlyContinue)
  Set-Content -LiteralPath (Join-Path $work 'version.txt') -Value $n
  $xml = Join-Path $work 'policy.xml'
  Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'schemas\CodeIntegrity\ExamplePolicies\AllowAll.xml') -Destination $xml -Force
  $hashes = @()
  if ($Deny.Count) {
    # New-CIPolicyRule writes its rules (one per hash kind) as ONE array object: unroll them for Merge-CIPolicy.
    $rules = @(foreach ($f in $Deny) { New-CIPolicyRule -DriverFilePath $f -Level Hash -Deny | ForEach-Object { $_ } })
    $merged = Join-Path $work 'merged.xml'
    Merge-CIPolicy -PolicyPaths $xml -Rules $rules -OutputFilePath $merged | Out-Null
    Move-Item -LiteralPath $merged -Destination $xml -Force
    $hashes = @($Deny | ForEach-Object { '{0} sha256 {1}' -f [IO.Path]::GetFileName($_), (Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash })
  }
  Set-CIPolicyIdInfo -FilePath $xml -ResetPolicyID | Out-Null
  [xml]$doc = Get-Content -LiteralPath $xml -Raw
  $doc.SiPolicy.PolicyID = $PolicyId
  $doc.SiPolicy.BasePolicyID = $PolicyId
  $doc.Save($xml)
  Set-CIPolicyIdInfo -FilePath $xml -PolicyName $PolicyName | Out-Null
  Set-CIPolicyVersion -FilePath $xml -Version "10.0.0.$n"
  # 11, Disabled:Script Enforcement: with user-mode code integrity on, PowerShell would otherwise put every new session,
  # this script's own next call and the lane's, in ConstrainedLanguage. Programs (the helpers) are still enforced.
  foreach ($o in 0, 6, 11, 16) { Set-RuleOption -FilePath $xml -Option $o }
  Set-RuleOption -FilePath $xml -Option 3 -Delete
  $cip = Join-Path $work "$PolicyId.cip"
  ConvertFrom-CIPolicy -XmlFilePath $xml -BinaryFilePath $cip | Out-Null
  Copy-Item -LiteralPath $cip -Destination $deployed -Force
  $r = Invoke-CimMethod -Namespace 'root\Microsoft\Windows\CI' -ClassName 'PS_UpdateAndCompareCIPolicy' -MethodName 'Update' -Arguments @{ FilePath = $deployed }
  if ($r.ReturnValue -ne 0) { throw "the CI Update method returned $($r.ReturnValue) for $deployed" }
  return [ordered]@{ policy_id = $PolicyId; version = "10.0.0.$n"; denied = $hashes; deployed = $deployed; at = (Get-Date).ToString('o') }
}

function Status {
  $dg = Get-CimInstance -Namespace 'root\Microsoft\Windows\DeviceGuard' -ClassName 'Win32_DeviceGuard'
  $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-CodeIntegrity/Operational'; Id = 3077 } -MaxEvents 20 -ErrorAction SilentlyContinue |
      ForEach-Object { '{0:o} {1}' -f $_.TimeCreated, (($_.Message -split "`r?`n")[0]) })
  return [ordered]@{
    policy_id = $PolicyId
    active_files = @(Get-ChildItem -LiteralPath $active -ErrorAction SilentlyContinue | ForEach-Object Name)
    user_mode_code_integrity = $dg.UsermodeCodeIntegrityPolicyEnforcementStatus
    event_3077 = $events
  }
}

function Probe([string[]]$Files) {
  foreach ($f in $Files) {
    $p = New-Object Diagnostics.Process
    $p.StartInfo.FileName = $f
    $p.StartInfo.Arguments = '-hide_banner -version'
    $p.StartInfo.UseShellExecute = $false
    $p.StartInfo.RedirectStandardOutput = $true
    try {
      [void]$p.Start()
      $first = ($p.StandardOutput.ReadToEnd() -split "`r?`n")[0]
      $p.WaitForExit()
      '{0}: started, exit {1}, says "{2}"' -f [IO.Path]::GetFileName($f), $p.ExitCode, $first
    } catch {
      $base = $_.Exception.GetBaseException()
      '{0}: did not start: {1} (code {2})' -f [IO.Path]::GetFileName($f), $base.Message, $(if ($base -is [ComponentModel.Win32Exception]) { $base.NativeErrorCode } else { '?' })
    }
  }
}

function Answer([int]$Seq, $Body) {
  $done = Join-Path $Handshake "done-$Seq.json"
  $Body | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath "$done.tmp" -Encoding UTF8
  Move-Item -LiteralPath "$done.tmp" -Destination $done -Force
  & icacls.exe $done /grant "${TestUser}:(R)" | Out-Null
}

switch ($Action) {
  'status' { Status | ConvertTo-Json -Depth 6 }
  'probe' { Probe @($File | ForEach-Object { Assert-Helper $_ }) }
  'allow' { Deploy @() | ConvertTo-Json -Depth 6 }
  'remove' {
    if (Test-Path -LiteralPath $deployed) {
      Deploy @() | Out-Null
      Remove-Item -LiteralPath $deployed -Force
      Say "allowed everything, then deleted $deployed; Windows unloads it at the next restart"
    } else { Say "no ${deployed}: nothing to remove" }
    Status | ConvertTo-Json -Depth 6
  }
  'serve' {
    $until = (Get-Date).AddMinutes($Minutes)
    $seen = 0
    $everDenied = @()
    Say "serving $Handshake until the lane writes finished (at most $Minutes min); policy id $PolicyId"
    try {
      while ((Get-Date) -lt $until) {
        if (Test-Path -LiteralPath (Join-Path $Handshake 'finished')) { Say 'the lane finished'; break }
        $want = Join-Path $Handshake 'want.json'
        if (Test-Path -LiteralPath $want) {
          $req = $null
          try { $req = Get-Content -LiteralPath $want -Raw | ConvertFrom-Json } catch { }
          if ($req -and [int]$req.seq -gt $seen) {
            $seen = [int]$req.seq
            try {
              if ($req.action -notin 'deny', 'allow') { throw "unknown action '$($req.action)'" }
              $files = @(if ($req.action -eq 'deny') { @($req.files) | ForEach-Object { Assert-Helper $_ } })
              $did = Deploy $files
              # A deny proves Windows now refuses the start; an allow proves every helper denied so far starts again.
              $proof = @(Probe $(if ($files.Count) { $files } else { $everDenied }))
              $everDenied = @($everDenied + $files | Select-Object -Unique)
              Say "seq $seen $($req.action) $($files -join ', '): $($proof -join '; ')"
              Answer $seen ([ordered]@{ seq = $seen; ok = $true; action = $req.action; policy = $did; probe = $proof })
            } catch {
              Say "seq $seen failed: $($_.Exception.Message)"
              Answer $seen ([ordered]@{ seq = $seen; ok = $false; error = $_.Exception.Message })
            }
          }
        }
        Start-Sleep -Milliseconds 500
      }
    } finally {
      if (Test-Path -LiteralPath $deployed) { Deploy @() | Out-Null; Say 'the policy allows everything again' }
      Status | ConvertTo-Json -Depth 6
    }
  }
}

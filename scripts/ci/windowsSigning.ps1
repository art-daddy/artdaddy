<#
Authenticode for the Windows release build. scripts/ci/windowsSigning.mjs explains the whole, and
.github/workflows/windows-release.yml calls both. This script does the Windows-only part and never
prints a secret or a token. It runs under Windows PowerShell 5.1 and PowerShell 7.

  -Action setup   Install and check the signer that ARTDADDY_SIGN_MODE names, sign a canary, and hand
                  the later steps what tauri's sign command needs, through GITHUB_ENV (never a secret).
  -Action sign    Sign ONE file in place (tauri's signCommand passes it as -Path %1), then require a
                  valid, timestamped signature by the expected certificate, and log it.
  -Action facts   Write every PE file under -Path, with its signature, as JSON to -Out. -WithPlugins
                  also looks inside an NSIS installer at the plugins it unpacks when it runs.

Key Vault needs no stored secret. For each signing, Entra ID trades the job's own GitHub (OIDC) token for
a token that reaches Key Vault and nothing else, and AzureSignTool signs with it.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet('setup', 'sign', 'facts')][string]$Action,
  [string[]]$Path = @(),
  [string]$Out = '',
  [switch]$WithPlugins
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Pinned downloads: a new version is a reviewed change to these lines. The eSigner tool's address
# always serves its newest release, so a new one fails the pin until someone checks it and sets the
# ESIGNER_CKA_URL and ESIGNER_CKA_SHA256 repository variables (or updates these lines).
$AzureSignToolUrl = 'https://github.com/vcsjones/AzureSignTool/releases/download/v8.0.0/AzureSignTool-x64.exe'
$AzureSignToolSha256 = '362687909F6F6773B850A1D1C6728D9FBF59DB48ADB66DE658A6967DD2595ABC'
$EsignerCkaUrl = 'https://www.ssl.com/download/ssl-com-esigner-cka/'
$EsignerCkaSha256 = 'C279EB0EDA3B78756335B1E31D8610B2DA59A46AEB62BCD2F34FA63DB68F9509'
$DefaultTimestampUrl = 'http://ts.ssl.com'
# Repository variables that name the vault, the certificate and the identity: none of them is a secret.
$KeyVaultSettings = @(
  'AZURE_KEY_VAULT_URL', 'AZURE_KEY_VAULT_CERTIFICATE', 'AZURE_KEY_VAULT_TENANT_ID', 'AZURE_KEY_VAULT_CLIENT_ID'
)
$EntraAuthority = 'https://login.microsoftonline.com'
$KeyVaultScope = 'https://vault.azure.net/.default'
$FederationAudience = 'api://AzureADTokenExchange'
$Utf8 = New-Object System.Text.UTF8Encoding $false

function Write-Trace([string]$Message) {
  # tauri shows a sign command's output only at debug level, so the trace file is the record.
  $line = '{0} {1}' -f [DateTime]::UtcNow.ToString('o'), $Message
  Write-Host $line
  if ($env:ARTDADDY_SIGN_TRACE) { [IO.File]::AppendAllText($env:ARTDADDY_SIGN_TRACE, $line + "`n", $Utf8) }
}

function Invoke-Native([string]$File, [string[]]$Arguments) {
  # A program's exit code and output, without throwing on either: the caller decides.
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = @(& $File @Arguments 2>&1 | ForEach-Object { "$_" })
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $saved
  }
  [pscustomobject]@{ Code = $code; Output = ($output -join "`n") }
}

function Get-Setting([string]$Value, [string]$Default) {
  # A repository variable that is not set reaches the step as an empty string.
  if ($null -eq $Value -or -not $Value.Trim()) { return $Default }
  $Value.Trim()
}

function Save-Verified([string]$Url, [string]$Sha256, [string]$File, [string]$What) {
  for ($attempt = 1; ; $attempt++) {
    try {
      Invoke-WebRequest -Uri $Url -OutFile $File -UseBasicParsing
      break
    } catch {
      if ($attempt -ge 3) { throw "could not download $What from ${Url}: $($_.Exception.Message)" }
      Start-Sleep -Seconds (10 * $attempt)
    }
  }
  $hash = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash
  if ($hash -ne $Sha256.ToUpperInvariant()) {
    throw "$What from $Url is not the pinned file: SHA-256 $hash, expected $($Sha256.ToUpperInvariant())"
  }
}

function Find-SignTool {
  $kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  $found = @(Get-ChildItem -LiteralPath $kits -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^10\.\d+\.\d+\.\d+$' } |
      Sort-Object { [version]$_.Name } -Descending |
      ForEach-Object { Join-Path $_.FullName 'x64\signtool.exe' } |
      Where-Object { Test-Path -LiteralPath $_ })
  if ($found.Count -eq 0) { throw "signtool.exe (the Windows SDK) is not under $kits" }
  $found[0]
}

function Install-AzureSignTool([string]$Work) {
  $exe = Join-Path $Work 'AzureSignTool.exe'
  Save-Verified $AzureSignToolUrl $AzureSignToolSha256 $exe 'AzureSignTool'
  $run = Invoke-Native $exe @('sign', '--help')
  if ($run.Output -notmatch '--azure-key-vault-accesstoken') {
    throw "AzureSignTool does not start, or cannot take an access token: $($run.Output)"
  }
  Write-Trace "AzureSignTool ready: $exe"
  $exe
}

function Get-GitHubOidcToken {
  # GitHub hands a job a token only under the permission id-token: write. It is a credential, so it is
  # never printed or kept; its claims (who GitHub says the job is) are not secret.
  $url = "$env:ACTIONS_ID_TOKEN_REQUEST_URL"
  $bearer = "$env:ACTIONS_ID_TOKEN_REQUEST_TOKEN"
  if (-not $url -or -not $bearer) { throw 'GitHub offers this job no OIDC token: the build job needs the permission id-token: write' }
  $separator = if ($url.Contains('?')) { '&' } else { '?' }
  $uri = $url + $separator + 'audience=' + [Uri]::EscapeDataString($FederationAudience)
  for ($attempt = 1; ; $attempt++) {
    try {
      $answer = Invoke-RestMethod -Method Get -Uri $uri -Headers @{ Authorization = "Bearer $bearer" } -UseBasicParsing
      break
    } catch {
      if ($attempt -ge 3) { throw "GitHub did not give this job an OIDC token: $($_.Exception.Message)" }
      Start-Sleep -Seconds (5 * $attempt)
    }
  }
  $token = if ($answer -and $answer.PSObject.Properties['value']) { "$($answer.value)" } else { '' }
  if (-not $token) { throw 'GitHub answered without an OIDC token' }
  $token
}

function Get-JobIdentity {
  # Read from a fresh token's claims, so the vault's federated credential can be checked against it.
  $parts = (Get-GitHubOidcToken).Split('.')
  if ($parts.Count -ne 3) { throw 'the OIDC token is not a JSON web token' }
  $payload = $parts[1].Replace('-', '+').Replace('_', '/')
  $payload += '=' * ((4 - $payload.Length % 4) % 4)
  $claims = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json
  "subject $($claims.sub), audience $($claims.aud)"
}

function Get-EntraRefusal($Failure) {
  # Entra ID says why in error_description (an AADSTS code and, for a federated sign-in, the subject it
  # was shown): never a token.
  $text = if ($Failure.ErrorDetails) { "$($Failure.ErrorDetails.Message)" } else { '' }
  if ($text) {
    try {
      $described = ($text | ConvertFrom-Json).PSObject.Properties['error_description']
      if ($described) { return "$($described.Value)" }
    } catch { }
  }
  $Failure.Exception.Message
}

function Get-KeyVaultAccessToken {
  # The vault's identity trusts the job's GitHub token (a federated credential) and holds roles on the
  # vault only; the token Entra ID gives back reaches Key Vault and nothing else.
  $form = @{
    client_id             = "$env:AZURE_KEY_VAULT_CLIENT_ID"
    scope                 = $KeyVaultScope
    grant_type            = 'client_credentials'
    client_assertion_type = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
    client_assertion      = Get-GitHubOidcToken
  }
  $uri = '{0}/{1}/oauth2/v2.0/token' -f $EntraAuthority, $env:AZURE_KEY_VAULT_TENANT_ID
  try {
    $answer = Invoke-RestMethod -Method Post -Uri $uri -Body $form -ContentType 'application/x-www-form-urlencoded' -UseBasicParsing
  } catch {
    throw "Entra ID would not trade this job's GitHub token for a Key Vault token: $(Get-EntraRefusal $_)"
  }
  $token = if ($answer -and $answer.PSObject.Properties['access_token']) { "$($answer.access_token)" } else { '' }
  if (-not $token) { throw 'Entra ID answered without an access token' }
  $token
}

function Install-EsignerCka([string]$Work) {
  $url = Get-Setting $env:ESIGNER_CKA_URL ''
  $sha = Get-Setting $env:ESIGNER_CKA_SHA256 ''
  if ([bool]$url -ne [bool]$sha) { throw 'set the ESIGNER_CKA_URL and ESIGNER_CKA_SHA256 variables together, or neither' }
  if (-not $url) { $url = $EsignerCkaUrl; $sha = $EsignerCkaSha256 }
  $zip = Join-Path $Work 'esigner-cka.zip'
  Save-Verified $url $sha $zip 'the eSigner CKA download (when SSL.com has released a new one, check it and set ESIGNER_CKA_URL and ESIGNER_CKA_SHA256)'
  $unpacked = Join-Path $Work 'esigner-cka-setup'
  Expand-Archive -LiteralPath $zip -DestinationPath $unpacked -Force
  $setup = @(Get-ChildItem -LiteralPath $unpacked -Recurse -File -Filter '*.exe')
  if ($setup.Count -ne 1) { throw "expected one installer in the eSigner CKA download, found $($setup.Count)" }
  $dir = Join-Path $Work 'eSignerCKA'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $install = Start-Process -FilePath $setup[0].FullName -PassThru `
    -ArgumentList "/CURRENTUSER /VERYSILENT /SUPPRESSMSGBOXES /DIR=`"$dir`""
  $null = $install.Handle # keeps the exit code readable after the process ends
  if (-not $install.WaitForExit(300000)) { throw 'the eSigner CKA installer did not finish in 5 minutes' }
  if ($install.ExitCode -ne 0) { throw "the eSigner CKA installer exited $($install.ExitCode)" }
  if (-not (Test-Path -LiteralPath (Join-Path $dir 'eSignerCKATool.exe'))) { throw "eSignerCKATool.exe is not in $dir after the install" }
  Write-Trace "eSigner CKA installed: $dir"
  $dir
}

function Connect-Esigner([string]$Dir, [string]$Work, [string]$Pinned) {
  foreach ($helper in @('RegisterKSP.exe', 'eSignerCSP.Config.exe')) {
    $exe = Join-Path $Dir $helper
    if (Test-Path -LiteralPath $exe) { Write-Trace "$helper exited $((Invoke-Native $exe @()).Code)" }
  }
  $tool = Join-Path $Dir 'eSignerCKATool.exe'
  foreach ($name in @('ESIGNER_USERNAME', 'ESIGNER_PASSWORD', 'ESIGNER_TOTP_SECRET')) {
    if (-not [Environment]::GetEnvironmentVariable($name)) { throw "$name is not in this step's environment" }
  }
  $login = Invoke-Native $tool @(
    'config', '-mode', (Get-Setting $env:ESIGNER_MODE 'product'), '-user', $env:ESIGNER_USERNAME,
    '-pass', $env:ESIGNER_PASSWORD, '-totp', $env:ESIGNER_TOTP_SECRET, '-key', (Join-Path $Work 'esigner-master.key'), '-r'
  )
  Write-Trace "eSignerCKATool config exited $($login.Code)" # its output is not kept: it may repeat the account
  if ($login.Code -ne 0) { throw "eSigner CKA could not log in (exit $($login.Code)): check the ESIGNER_* secrets and ESIGNER_MODE" }
  foreach ($verb in @('unload', 'load')) {
    $run = Invoke-Native $tool @($verb)
    Write-Trace "eSignerCKATool $verb exited $($run.Code)"
    if ($run.Code -ne 0) { throw "eSignerCKATool $verb failed (exit $($run.Code)): $($run.Output)" }
  }
  $certificates = @(Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert)
  $listed = ($certificates | ForEach-Object { "$($_.Thumbprint) $($_.Subject)" }) -join '; '
  $picked = @($certificates | Where-Object { -not $Pinned -or $_.Thumbprint -eq $Pinned })
  if ($picked.Count -ne 1) {
    throw "expected one code-signing certificate from eSigner$(if ($Pinned) { " with thumbprint $Pinned" }), found $($picked.Count): $listed"
  }
  $picked[0].Thumbprint
}

function New-DryRunCertificate {
  $certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Authenticode dry run - not a real publisher' `
    -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -CertStoreLocation 'Cert:\CurrentUser\My' `
    -NotAfter (Get-Date).AddDays(2)
  # Trusted on this throwaway runner only, so its signatures verify as a real certificate's do.
  $root = New-Object System.Security.Cryptography.X509Certificates.X509Store('Root', 'LocalMachine')
  $root.Open('ReadWrite')
  try {
    $root.Add((New-Object System.Security.Cryptography.X509Certificates.X509Certificate2(, $certificate.RawData)))
  } finally {
    $root.Close()
  }
  Write-Trace "dry run: a throwaway certificate, $($certificate.Thumbprint), trusted on this runner only"
  $certificate.Thumbprint
}

function Invoke-Sign([string]$File, [string]$Log) {
  $target = (Resolve-Path -LiteralPath $File).ProviderPath
  $mode = "$env:ARTDADDY_SIGN_MODE"
  $expected = "$env:ARTDADDY_SIGN_THUMBPRINT"
  $timestamp = "$env:ARTDADDY_SIGN_TIMESTAMP_URL"
  if (-not $timestamp) { throw 'ARTDADDY_SIGN_TIMESTAMP_URL is not set: run -Action setup first' }
  if ($mode -eq 'azure-key-vault') {
    foreach ($name in $KeyVaultSettings) {
      if (-not [Environment]::GetEnvironmentVariable($name)) { throw "$name is not in this step's environment: run -Action setup first" }
    }
    $tool = "$env:ARTDADDY_AZURESIGNTOOL"
    $options = @(
      '--azure-key-vault-url', $env:AZURE_KEY_VAULT_URL, '--azure-key-vault-certificate', $env:AZURE_KEY_VAULT_CERTIFICATE,
      '--file-digest', 'sha256', '--timestamp-rfc3161', $timestamp, '--timestamp-digest', 'sha256'
    )
  } elseif ($mode -eq 'dry-run' -or $mode -eq 'esigner') {
    if (-not $expected) { throw 'ARTDADDY_SIGN_THUMBPRINT is not set: run -Action setup first' }
    $tool = "$env:ARTDADDY_SIGNTOOL"
    $options = @('/fd', 'sha256', '/tr', $timestamp, '/td', 'sha256', '/sha1', $expected)
  } else {
    throw "ARTDADDY_SIGN_MODE is '$mode': there is nothing to sign with"
  }
  if (-not $tool -or -not (Test-Path -LiteralPath $tool)) { throw "the signing tool '$tool' is missing: run -Action setup first" }

  # A failed attempt is retried (the timestamp server, Entra ID and the signing service are on the
  # network); a signature that is wrong once signed is not. Key Vault gets a fresh token each attempt.
  for ($attempt = 1; ; $attempt++) {
    $failure = ''
    try {
      $credential = @()
      if ($mode -eq 'azure-key-vault') { $credential = @('--azure-key-vault-accesstoken', (Get-KeyVaultAccessToken)) }
      $run = Invoke-Native $tool (@('sign') + $credential + $options + @($target))
      Write-Trace "sign attempt $attempt on $target exited $($run.Code): $($run.Output)"
      if ($run.Code -eq 0) { break }
      $failure = "exit $($run.Code)"
    } catch {
      $failure = $_.Exception.Message
      Write-Trace "sign attempt $attempt on ${target}: $failure"
    }
    if ($attempt -ge 3) { throw "could not sign $target in 3 attempts (last: $failure)" }
    Start-Sleep -Seconds (10 * $attempt)
  }
  $signature = Get-AuthenticodeSignature -LiteralPath $target
  $signer = if ($signature.SignerCertificate) { $signature.SignerCertificate.Thumbprint } else { '' }
  if ("$($signature.Status)" -ne 'Valid') { throw "$target is $($signature.Status) after signing: $($signature.StatusMessage)" }
  if (-not $signature.TimeStamperCertificate) { throw "$target was signed without a timestamp" }
  if ($expected -and $signer -ne $expected) { throw "$target was signed by $signer, not by $expected" }
  $line = '{0}{1}{2}{1}{3}{1}{4}' -f [DateTime]::UtcNow.ToString('o'), "`t", $target, $signer, $attempt
  [IO.File]::AppendAllText($Log, $line + "`n", $Utf8)
  Write-Trace "signed $target with $signer"
}

function Add-StepEnv([string]$Name, [string]$Value) {
  if ($Value -match '[\r\n]') { throw "$Name would hold a line break" }
  [IO.File]::AppendAllText($env:GITHUB_ENV, "$Name=$Value`n", $Utf8)
  [Environment]::SetEnvironmentVariable($Name, $Value)
}

function Invoke-Setup {
  $mode = "$env:ARTDADDY_SIGN_MODE"
  if (@('dry-run', 'azure-key-vault', 'esigner') -notcontains $mode) {
    throw "ARTDADDY_SIGN_MODE is '$mode': set-up is for dry-run, azure-key-vault or esigner"
  }
  if (-not $env:RUNNER_TEMP -or -not $env:GITHUB_ENV) { throw 'set-up runs in a GitHub Actions job' }
  $work = Join-Path $env:RUNNER_TEMP 'authenticode'
  New-Item -ItemType Directory -Force -Path $work | Out-Null
  $env:ARTDADDY_SIGN_TRACE = Join-Path $work 'trace.log'
  $signtool = Find-SignTool
  $timestamp = Get-Setting $env:WINDOWS_SIGNING_TIMESTAMP_URL $DefaultTimestampUrl
  $pinned = ("$env:WINDOWS_SIGNING_CERT_SHA1" -replace '\s', '').ToUpperInvariant()
  if ($pinned -and $pinned -notmatch '^[0-9A-F]{40}$') { throw 'WINDOWS_SIGNING_CERT_SHA1 is not a SHA-1 thumbprint (40 hexadecimal digits)' }
  $thumbprint = ''
  $azureSignTool = ''
  if ($mode -eq 'dry-run') {
    $thumbprint = New-DryRunCertificate
    # Each real provider's tool still downloads, matches its pin and installs, with no credential.
    $azureSignTool = Install-AzureSignTool $work
    $null = Install-EsignerCka $work
    # Key Vault's sign-in starts from this job's GitHub token: one is asked for and sent nowhere. A Key Vault
    # build runs in the windows-signing environment, so its subject names that environment instead.
    Write-Trace "dry run: GitHub gives this job an OIDC token for $(Get-JobIdentity)"
    if ($pinned) { Write-Trace 'dry run: WINDOWS_SIGNING_CERT_SHA1 is set but the throwaway certificate signs' }
  } elseif ($mode -eq 'azure-key-vault') {
    # Trimmed and handed on to the build's sign command, as the chooser checked them.
    foreach ($name in $KeyVaultSettings) {
      $value = Get-Setting ([Environment]::GetEnvironmentVariable($name)) ''
      if (-not $value) { throw "$name is not set: it is a repository variable" }
      Add-StepEnv $name $value
    }
    $azureSignTool = Install-AzureSignTool $work
    # Entra ID accepts the job only if the identity's federated credential names exactly this subject.
    Write-Trace "GitHub signs this job in to Entra ID as $(Get-JobIdentity)"
  } else {
    $thumbprint = Connect-Esigner (Install-EsignerCka $work) $work $pinned
  }
  $env:ARTDADDY_SIGN_MODE = $mode
  $env:ARTDADDY_SIGN_TIMESTAMP_URL = $timestamp
  $env:ARTDADDY_SIGNTOOL = $signtool
  $env:ARTDADDY_AZURESIGNTOOL = $azureSignTool
  $env:ARTDADDY_SIGN_THUMBPRINT = $thumbprint

  if ($mode -ne 'esigner') {
    # One signing before the long build proves the certificate, the sign-in (for Key Vault, the federated
    # credential and the vault's roles) and the timestamp server, and tells which certificate Key Vault
    # signs with. eSigner counts each signing, so not there.
    $canary = Join-Path $work 'canary.dll'
    Add-Type -TypeDefinition 'public static class AuthenticodeCanary { }' -OutputAssembly $canary -OutputType Library
    Invoke-Sign $canary (Join-Path $work 'canary.tsv')
    if (-not $thumbprint) { $thumbprint = (Get-AuthenticodeSignature -LiteralPath $canary).SignerCertificate.Thumbprint }
  }
  if ($mode -ne 'dry-run' -and $pinned -and $thumbprint -ne $pinned) {
    throw "the certificate that signs is $thumbprint, but WINDOWS_SIGNING_CERT_SHA1 pins $pinned"
  }

  $overlay = Join-Path $work 'tauri.authenticode.conf.json'
  $shell = (Get-Process -Id $PID).Path
  $written = Invoke-Native 'node' @((Join-Path $PSScriptRoot 'windowsSigning.mjs'), 'overlay', $overlay, $shell, $PSCommandPath)
  if ($written.Code -ne 0) { throw "could not write tauri's sign command: $($written.Output)" }
  $log = Join-Path $work 'signed.tsv'
  [IO.File]::WriteAllText($log, '', $Utf8)
  $exports = [ordered]@{
    ARTDADDY_SIGN_MODE          = $mode
    ARTDADDY_SIGN_THUMBPRINT    = $thumbprint
    ARTDADDY_SIGN_TIMESTAMP_URL = $timestamp
    ARTDADDY_SIGNTOOL           = $signtool
    TAURI_WINDOWS_SIGNTOOL_PATH = $signtool
    ARTDADDY_AZURESIGNTOOL      = $azureSignTool
    ARTDADDY_SIGN_LOG           = $log
    ARTDADDY_SIGN_TRACE         = $env:ARTDADDY_SIGN_TRACE
    ARTDADDY_TAURI_SIGN_CONFIG  = $overlay
  }
  foreach ($name in $exports.Keys) { Add-StepEnv $name $exports[$name] }
  Write-Trace "Authenticode set up: $mode, certificate $thumbprint, timestamps from $timestamp, sign command $overlay"
  Get-Content -LiteralPath $overlay | ForEach-Object { Write-Host "  $_" }
}

function Test-PortableExecutable([string]$File) {
  try {
    $stream = [IO.File]::OpenRead($File)
  } catch {
    return $false
  }
  try {
    if ($stream.Length -lt 64) { return $false }
    $reader = New-Object IO.BinaryReader $stream
    if ($reader.ReadUInt16() -ne 0x5A4D) { return $false } # MZ
    $stream.Position = 0x3C
    $offset = $reader.ReadInt32()
    if ($offset -lt 64 -or $offset + 4 -gt $stream.Length) { return $false }
    $stream.Position = $offset
    return $reader.ReadUInt32() -eq 0x00004550 # PE\0\0
  } finally {
    $stream.Dispose()
  }
}

function Expand-NsisPlugins([string]$Installer, [string]$Into) {
  $sevenZip = Get-Command 7z -ErrorAction SilentlyContinue
  $sevenZip = if ($sevenZip) { $sevenZip.Source } else { Join-Path $env:ProgramFiles '7-Zip\7z.exe' }
  if (-not (Test-Path -LiteralPath $sevenZip)) { throw '7-Zip is needed to look inside the installer' }
  if (Test-Path -LiteralPath $Into) { Remove-Item -LiteralPath $Into -Recurse -Force }
  $run = Invoke-Native $sevenZip @('x', '-y', "-o$Into", $Installer, '$PLUGINSDIR\*.dll')
  if ($run.Code -ne 0) { throw "7-Zip could not read ${Installer}: $($run.Output)" }
  $plugins = @(Get-ChildItem -LiteralPath $Into -Recurse -File -Filter '*.dll' -ErrorAction SilentlyContinue)
  if ($plugins.Count -eq 0) { throw "no NSIS plugin was found inside $Installer" }
  $plugins | ForEach-Object { $_.FullName }
}

function Get-SignatureFacts([string[]]$Roots, [string]$Into) {
  if (-not $Into) { throw 'facts needs -Out <file.json>' }
  if ($Roots.Count -eq 0) { throw 'facts needs -Path' }
  $files = New-Object System.Collections.Generic.List[string]
  foreach ($root in $Roots) {
    $item = Get-Item -LiteralPath $root -Force
    if ($item.PSIsContainer) {
      Get-ChildItem -LiteralPath $item.FullName -Recurse -File -Force | ForEach-Object { $files.Add($_.FullName) }
      continue
    }
    $files.Add($item.FullName)
    if ($WithPlugins) {
      $unpacked = Join-Path ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Into))) ($item.BaseName + '.plugins')
      foreach ($plugin in Expand-NsisPlugins $item.FullName $unpacked) { $files.Add($plugin) }
    }
  }
  $facts = New-Object System.Collections.Generic.List[object]
  foreach ($file in $files) {
    if (-not (Test-PortableExecutable $file)) { continue }
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    $certificate = $signature.SignerCertificate
    $facts.Add([ordered]@{
        path        = $file
        name        = [IO.Path]::GetFileName($file)
        status      = "$($signature.Status)"
        signer      = $(if ($certificate) { $certificate.Thumbprint } else { '' })
        subject     = $(if ($certificate) { $certificate.Subject } else { '' })
        timestamped = [bool]$signature.TimeStamperCertificate
      })
  }
  # ToArray, not @(): under strict mode @() around a generic List throws "Argument types do not match".
  [IO.File]::WriteAllText($Into, (ConvertTo-Json -InputObject $facts.ToArray() -Depth 3), $Utf8)
  Write-Host "$($facts.Count) executables among $($files.Count) files: $Into"
}

try {
  switch ($Action) {
    'setup' { Invoke-Setup }
    'sign' {
      if ($Path.Count -ne 1) { throw "sign takes exactly one -Path, got $($Path.Count)" }
      if (-not $env:ARTDADDY_SIGN_LOG) { throw 'ARTDADDY_SIGN_LOG is not set: run -Action setup first' }
      Invoke-Sign $Path[0] $env:ARTDADDY_SIGN_LOG
    }
    'facts' { Get-SignatureFacts $Path $Out }
  }
} catch {
  Write-Trace "FAILED $Action $($Path -join ', '): $($_.Exception.Message)"
  Write-Trace $_.ScriptStackTrace
  Write-Host "::error::Authenticode ${Action}: $($_.Exception.Message)"
  exit 1
}
# Explicit, so a caller reading $LASTEXITCODE never sees a retried tool's failed first attempt.
exit 0

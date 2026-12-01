<#
.SYNOPSIS
  The person's side of the Loop Mode push gate. Run it from YOUR terminal, never from the agent.

.DESCRIPTION
  Writes your answer to a push request, asks the loop CLI whether that answer
  allows the push, and, only then, pushes the loop/* branch with the credentials
  of this terminal (git credential manager, ssh agent). It holds no token and
  reads none from the environment on purpose. It never forces and never sends tags.

  CLI contract expected from `cli.ts` (T11), all with `--project <dir>`:
    push-check  <requestId>   prints ONE JSON object on stdout and exits 0:
        { "action": "push"|"deny"|"timeout"|"wait", "reason": "...",
          "requestId": "...", "branch": "loop/...", "headSha": "<40 hex>",
          "responsePath": "<absolute file the answer is written to>", "done": false }
        "done": true means the push is already recorded.
    push-record <requestId> --result pushed|already-remote   records LOOP_PUSH_DONE once.

.EXAMPLE
  .\push-runner.ps1 -Project C:\work\app -RequestId "run1:loop/a:0123456789ab" -Approve
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Project,
  [Parameter(Mandatory = $true)][string]$RequestId,
  [Parameter(Mandatory = $true, ParameterSetName = 'Approve')][switch]$Approve,
  [Parameter(Mandatory = $true, ParameterSetName = 'Deny')][switch]$Deny,
  # Folder that holds aidlc-loop\cli.ts (the installed tools folder).
  [string]$ToolsDir = $(Join-Path $Project '.claude\tools'),
  [string]$Remote = 'origin',
  [string]$Bun = 'bun',
  # Optional, comma separated: assumption, needs_human_review, gate_rejected.
  [string]$Override = ''
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$Cli = Join-Path $ToolsDir 'aidlc-loop\cli.ts'
if (-not (Test-Path -LiteralPath $Cli)) { throw "Loop CLI not found: $Cli (use -ToolsDir)." }
if ($Remote -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw "Remote must be a configured remote name." }

function Invoke-LoopCli {
  param([string[]]$CliArgs)
  $out = & $Bun $Cli @CliArgs '--project' $Project
  if ($LASTEXITCODE -ne 0) { throw "cli.ts $($CliArgs[0]) failed with exit code $LASTEXITCODE." }
  return $out
}

function Get-PushCheck {
  $text = (Invoke-LoopCli -CliArgs @('push-check', $RequestId)) -join "`n"
  return ($text | ConvertFrom-Json)
}

# What push-check prints is data an agent may have influenced: every value is
# validated here before it is used to write a file or to name a ref.

# A plain loop/<name> branch: the whole name matches, no '..', no empty or hidden
# part, nothing that ends in '/', '.' or '.lock'. Same rule as isLoopBranch in push-gate.ts.
function Test-LoopBranch {
  param([string]$Name)
  if ($Name -cnotmatch '^loop/[A-Za-z0-9._/-]+$' -or $Name -cnotmatch '^loop/[A-Za-z0-9]') { return $false }
  if ($Name.Contains('..') -or $Name.Contains('//')) { return $false }
  if ($Name.EndsWith('/') -or $Name.EndsWith('.') -or $Name.EndsWith('.lock')) { return $false }
  foreach ($part in $Name.Split('/')) {
    if ($part -eq '' -or $part.StartsWith('.') -or $part.EndsWith('.lock')) { return $false }
  }
  return $true
}

# The answer may only be written under %LOCALAPPDATA%\aidlc-loop\. Returns the resolved path.
function Resolve-ResponsePath {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { throw "Refusing: push-check returned no responsePath." }
  if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { throw "Refusing: LOCALAPPDATA is not set, so the answer folder cannot be checked." }
  if ($Path -match '(^|[\\/])\.\.([\\/]|$)') { throw "Refusing: responsePath '$Path' contains '..'." }
  if (-not [System.IO.Path]::IsPathRooted($Path)) { throw "Refusing: responsePath '$Path' is not an absolute path." }
  $root = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'aidlc-loop')).TrimEnd('\') + '\'
  $full = [System.IO.Path]::GetFullPath($Path)
  if (-not $full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing: responsePath '$full' is not under $root."
  }
  return $full
}

# 1. Pre-flight: learn the branch, the commit and where the answer goes.
$info = Get-PushCheck
if ($info.done) { Write-Host "Already pushed: $RequestId"; return }
if (-not (Test-LoopBranch ([string]$info.branch))) { throw "Refusing: '$($info.branch)' is not a plain loop/* branch name." }
if ($info.headSha -notmatch '^[0-9a-f]{40}$') { throw "Refusing: the request has no valid headSha." }
$responsePath = Resolve-ResponsePath ([string]$info.responsePath)

# 2. Write the answer (UTF-8 without BOM).
$overrides = @()
if ($Override -ne '') { $overrides = @($Override.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' }) }
$answer = [ordered]@{
  v           = 1
  requestId   = $RequestId
  decision    = $(if ($Approve) { 'approve' } else { 'deny' })
  headSha     = $info.headSha
  respondedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
  by          = 'person'
  override    = $overrides
}
$dir = Split-Path -Parent $responsePath
if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
[System.IO.File]::WriteAllText($responsePath, ($answer | ConvertTo-Json -Compress -Depth 4), (New-Object System.Text.UTF8Encoding($false)))

# 3. Let the gate judge it.
$check = Get-PushCheck
Write-Host "Gate: $($check.action) ($($check.reason))"
if ($check.action -ne 'push') { return }
if (-not (Test-LoopBranch ([string]$check.branch)) -or [string]$check.branch -cne [string]$info.branch -or [string]$check.headSha -cne [string]$info.headSha) {
  throw "Refusing: the gate's answer names another branch or commit than the one you approved."
}

# 4. Push with this terminal's credentials, once.
$branch = [string]$check.branch
$sha = [string]$check.headSha
$ref = "refs/heads/$branch"
$local = (& git -C $Project rev-parse --verify $ref).Trim()
if ($LASTEXITCODE -ne 0 -or $local -ne $sha) { throw "Local $branch is not at the requested commit." }

$remoteLine = (& git -C $Project ls-remote $Remote $ref)
if ($LASTEXITCODE -ne 0) { throw "git ls-remote failed." }
$remoteSha = ''
if ($remoteLine) { $remoteSha = ([string]($remoteLine | Select-Object -First 1)).Split("`t")[0].Trim() }

if ($remoteSha -eq $sha) {
  Invoke-LoopCli -CliArgs @('push-record', $RequestId, '--result', 'already-remote') | Out-Null
  Write-Host "Remote already at $($sha.Substring(0, 12)); recorded, nothing pushed."
  return
}

& git -C $Project push $Remote "${ref}:${ref}" --no-follow-tags
if ($LASTEXITCODE -ne 0) { throw "git push failed with exit code $LASTEXITCODE." }
Invoke-LoopCli -CliArgs @('push-record', $RequestId, '--result', 'pushed') | Out-Null
Write-Host "Pushed $branch @ $($sha.Substring(0, 12))."

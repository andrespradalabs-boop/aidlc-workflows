<#
.SYNOPSIS
  Starts one Loop Mode night. Run it from YOUR terminal or the Task Scheduler, never from Claude Code.

.DESCRIPTION
  Calls `cli.ts run` of the installed loop tools for the armed intent of -Project.
  It refuses to start when CLAUDECODE or AIDLC_UNATTENDED is set: the runner sets
  AIDLC_UNATTENDED itself, and only for its own builder sessions. This script never
  pushes and holds no credentials; a push is only requested by the runner and is
  carried out by scripts/loop/push-runner.ps1 after you answer.

  Exit code: 0 the night finished, 1 it stopped early (see loop-report.md), 2 it
  refused to start, 3 tampering was detected (nothing was requested or pushed).

.EXAMPLE
  .\aidlc-loop-night.ps1 -Project C:\work\app
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Project,
  # Folder that holds aidlc-loop\cli.ts (the installed tools folder).
  [string]$ToolsDir = $(Join-Path $Project '.claude\tools'),
  [string]$Bun = 'bun'
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

if (-not [string]::IsNullOrEmpty($env:CLAUDECODE)) { Write-Error 'Refusing: CLAUDECODE is set. Start the night from your own terminal.'; exit 2 }
if (-not [string]::IsNullOrEmpty($env:AIDLC_UNATTENDED)) { Write-Error 'Refusing: AIDLC_UNATTENDED is set. Only the runner sets it, for its own sessions.'; exit 2 }

$Cli = Join-Path $ToolsDir 'aidlc-loop\cli.ts'
if (-not (Test-Path -LiteralPath $Cli)) { Write-Error "Loop CLI not found: $Cli (use -ToolsDir)."; exit 2 }

& $Bun $Cli 'run' '--project' $Project
exit $LASTEXITCODE

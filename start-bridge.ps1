# wb2codex bridge launcher (dual-account, idempotent, hidden)
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File start-bridge.ps1 [-Port 8787]
# If the bridge is already listening, this exits immediately (exit 0).

param(
    [int]$Port = 8787
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Bridge   = Join-Path $ScriptDir "bridge.mjs"
$Node = if ($env:WB2CODEX_NODE) { $env:WB2CODEX_NODE } else { (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $Node -or -not (Test-Path $Node)) { Write-Error "node.exe not found: install Node.js or set WB2CODEX_NODE" }
if (-not (Test-Path $Bridge)) { Write-Error "bridge.mjs not found: $Bridge" }

# Auto-import a newly copied MaaS key from the clipboard and pick a usable key
# before the bridge starts, so no manual command is needed after creating a key.
$MaasKey = Join-Path $ScriptDir "maas-key.ps1"
if (Test-Path -LiteralPath $MaasKey) {
    try {
        & powershell -NoProfile -ExecutionPolicy Bypass -File $MaasKey bootstrap | Out-Null
    } catch {}
}

$existing = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "bridge already listening on port $Port, nothing to do"
    exit 0
}

# NOTE: no stdout/stderr redirection here. PowerShell 5.1 Start-Process throws
# "Item has already been added" for -RedirectStandardOutput when the environment
# has both NO_PROXY and no_proxy. Launching node directly with -WindowStyle Hidden works.
Start-Process -FilePath $Node -ArgumentList @("`"$Bridge`"") -WindowStyle Hidden

Write-Host "bridge started (hidden)"

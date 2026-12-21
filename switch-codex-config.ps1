# Switch Codex config between official (plain ChatGPT/Codex) and WorkBuddy bridge mode.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File switch-codex-config.ps1 -Mode wb|official
#
# Edits the live config.toml in place (keeps paths/plugins updated by Codex app upgrades).
# Detection is content-based (looks for model_provider = "wb2codex"), so no state file is needed.
#
# NOTE: keep this file ASCII-only. PowerShell 5.1 reads BOM-less .ps1 as ANSI (GBK);
# non-ASCII comments can swallow the following newline and comment out real code.

param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("wb", "official")]
    [string]$Mode
)

$ErrorActionPreference = "Stop"
$CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }
$Config    = Join-Path $CodexHome "config.toml"
$StateFile = Join-Path $CodexHome ".wb2codex-state.json"
$Catalog   = Join-Path $CodexHome "wb-model-catalog.json"
$CatalogToml = 'model_catalog_json = "' + $Catalog.Replace('\', '\\') + '"'

if (-not (Test-Path $Config)) { Write-Error "config.toml not found: $Config" }

$raw = Get-Content $Config -Raw
$isWb = $raw -match 'model_provider\s*=\s*"wb2codex"'

function Get-TopModel([string]$text) {
    $m = [regex]::Match($text, '(?m)^model\s*=\s*"([^"]+)"')
    if ($m.Success) { return $m.Groups[1].Value }
    return ""
}

function Set-TopModel([string]$text, [string]$model) {
    return [regex]::Replace($text, '(?m)^model\s*=\s*"[^"]+"', ('model = "' + $model + '"'), 1)
}

function Remove-WbProviderBlock([string[]]$lines) {
    # drop [model_providers.wb2codex] section: header line + all following lines until next [table]
    $out = New-Object System.Collections.Generic.List[string]
    $skip = $false
    foreach ($ln in $lines) {
        if ($ln -match '^\s*\[model_providers\.wb2codex\]\s*$') { $skip = $true; continue }
        if ($skip) {
            if ($ln -match '^\s*\[') { $skip = $false }
            else { continue }
        }
        $out.Add($ln)
    }
    return $out
}

$offModels = @("gpt-6-luna", "gpt-5.6-luna")
$wbKeys = @(
    'name = "WorkBuddy (local bridge)"',
    'base_url = "http://127.0.0.1:8787/v1"',
    'experimental_bearer_token = "workbuddy-local"',
    'wire_api = "responses"',
    'requires_openai_auth = false'
)

if ($Mode -eq "wb") {
    if (-not $isWb) {
        $offModel = Get-TopModel $raw
        @{ lastOfficialModel = $offModel } | ConvertTo-Json | Set-Content -Path $StateFile -Encoding UTF8
        # keep the user's official choice for the way back
        $text = $raw
        if ($offModels -contains $offModel) { $newModel = "o/" + $offModel } else { $newModel = $offModel }
        $text = Set-TopModel $text $newModel

        $lines = $text -split "\r?\n"
        $lines = Remove-WbProviderBlock $lines

        # drop any stale top-level WB keys before re-adding them
        $clean = New-Object System.Collections.Generic.List[string]
        foreach ($ln in $lines) {
            if ($ln -match '^\s*model_provider\s*=\s*"wb2codex"\s*$') { continue }
            if ($ln -match '^\s*model_catalog_json\s*=') { continue }
            if ($wbKeys -contains $ln.Trim()) { continue }
            $clean.Add($ln)
        }
        $lines = $clean.ToArray()

        # insert model_provider + model_catalog_json right after the top-level model line
        $res = New-Object System.Collections.Generic.List[string]
        $inserted = $false
        foreach ($ln in $lines) {
            $res.Add($ln)
            if (-not $inserted -and $ln -match '^\s*model\s*=\s*"[^"]+"\s*$') {
                $res.Add('model_provider = "wb2codex"')
                $res.Add($CatalogToml)
                $inserted = $true
            }
        }
        $text = ($res.ToArray() -join "`n").TrimEnd() + "`n`n"

        if ($text -notmatch '(?m)^\[model_providers\.wb2codex\]') {
            $text += "[model_providers.wb2codex]`n" +
                     "name = `"WorkBuddy (local bridge)`"`n" +
                     "base_url = `"http://127.0.0.1:8787/v1`"`n" +
                     "experimental_bearer_token = `"workbuddy-local`"`n" +
                     "wire_api = `"responses`"`n" +
                     "requires_openai_auth = false`n"
        }
        Set-Content -Path $Config -Value $text -Encoding UTF8 -NoNewline
    }
    Write-Host "codex config mode: wb"
}
else {
    if ($isWb) {
        $wbModel = Get-TopModel $raw
        $lastOff = ""
        if (Test-Path $StateFile) {
            try { $lastOff = (Get-Content $StateFile -Raw | ConvertFrom-Json).lastOfficialModel } catch { $lastOff = "" }
        }
        if ($wbModel -match '^o/(.+)$' -and ($offModels -contains $Matches[1])) {
            $offModel = $Matches[1]
        } elseif ($lastOff) {
            $offModel = $lastOff
        } else {
            $offModel = "gpt-6-luna"
        }

        $text = Set-TopModel $raw $offModel
        $lines = $text -split "\r?\n"
        $lines = Remove-WbProviderBlock $lines

        $clean = New-Object System.Collections.Generic.List[string]
        foreach ($ln in $lines) {
            if ($ln -match '^\s*model_provider\s*=\s*"wb2codex"\s*$') { continue }
            if ($ln -match '^\s*model_catalog_json\s*=') { continue }
            if ($wbKeys -contains $ln.Trim()) { continue }
            $clean.Add($ln)
        }
        $text = ($clean.ToArray() -join "`n").TrimEnd() + "`n"
        Set-Content -Path $Config -Value $text -Encoding UTF8 -NoNewline
    }
    Write-Host "codex config mode: official"
}

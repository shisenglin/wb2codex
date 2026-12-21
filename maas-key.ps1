# maas-key.ps1 - manage Ant Digital MaaS API key pool for the wb2codex bridge.
# The bridge reads maas-accounts.json (same folder) and hot-reloads on change.
#
# Usage:
#   maas-key.ps1 import-dsh                      # import MASS_API_KEY from DSH credentials
#   maas-key.ps1 add -Label "acct2" -Key "sk-..."  # add/update and make active
#   maas-key.ps1 add -Label "acct2" -FromClipboard # same, key from clipboard
#   maas-key.ps1 use -Label "acct1"              # switch active key
#   maas-key.ps1 list                            # list accounts (masked)
#   maas-key.ps1 remove -Label "acct2"           # remove account
#   maas-key.ps1 bootstrap                       # auto-import a valid clipboard key and pick a usable key
#
# Notes:
#   - Keep this file ASCII-only. Windows PowerShell 5.1 reads BOM-less files as ANSI.
#   - JSON is written as UTF-8 without BOM.

param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet("add", "use", "list", "remove", "import-dsh", "bootstrap")]
    [string]$Action,

    [string]$Label,

    [string]$Key,

    [switch]$FromClipboard
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Store = if ($env:WB2CODEX_MAAS_ACCOUNTS) { $env:WB2CODEX_MAAS_ACCOUNTS } else { Join-Path $ScriptDir "maas-accounts.json" }
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE ".dsh" }
$DshCred = Join-Path $DshHome ".credentials.yaml"
$HealthUrl = "http://127.0.0.1:8787/healthz"

function New-Doc {
    return [pscustomobject]@{ active = ""; accounts = @() }
}

function Read-Store {
    if (-not (Test-Path -LiteralPath $Store)) {
        return (New-Doc)
    }
    $raw = [System.IO.File]::ReadAllText($Store, [System.Text.Encoding]::UTF8)
    $raw = $raw.TrimStart([char]0xFEFF)
    if ([string]::IsNullOrWhiteSpace($raw)) {
        return (New-Doc)
    }
    $doc = $raw | ConvertFrom-Json
    $accounts = @()
    if ($doc.accounts) {
        foreach ($a in @($doc.accounts)) {
            if ($null -eq $a) { continue }
            $l = [string]$a.label
            $k = [string]$a.key
            if ($l -and $k) {
                $accounts += [pscustomobject]@{ label = $l; key = $k }
            }
        }
    }
    $active = [string]$doc.active
    $exists = $false
    foreach ($a in $accounts) { if ($a.label -eq $active) { $exists = $true } }
    if (-not $active -or -not $exists) {
        if ($accounts.Count -gt 0) { $active = $accounts[0].label } else { $active = "" }
    }
    return [pscustomobject]@{ active = $active; accounts = @($accounts) }
}

function Write-Store($doc) {
    $doc.accounts = @($doc.accounts)
    $json = $doc | ConvertTo-Json -Depth 5
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Store, $json, $utf8)
}

function Get-Masked([string]$k) {
    if ($k.Length -le 10) { return "****" }
    return $k.Substring(0, 6) + "************" + $k.Substring($k.Length - 4)
}

function Show-Store($doc) {
    if (-not $doc.accounts -or $doc.accounts.Count -eq 0) {
        Write-Host ("no accounts in " + $Store)
        return
    }
    foreach ($a in $doc.accounts) {
        $mark = " "
        if ($a.label -eq $doc.active) { $mark = "*" }
        Write-Host ("{0} {1,-20} {2}" -f $mark, $a.label, (Get-Masked $a.key))
    }
    Write-Host ("active: " + $doc.active)
}

function Show-Health {
    try {
        $r = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 3
        $j = $r.Content | ConvertFrom-Json
        if ($j.maas) {
            Write-Host ("bridge maas: accounts={0} active={1} keySource={2} models={3}" -f $j.maas.accounts, $j.maas.active, $j.maas.keySource, $j.maas.models)
        }
    } catch {
        Write-Host "bridge not running on 127.0.0.1:8787 (skip health check)"
    }
}

function Find-DshKey {
    if (-not (Test-Path -LiteralPath $DshCred)) { return "" }
    $txt = [System.IO.File]::ReadAllText($DshCred, [System.Text.Encoding]::UTF8)
    $m = [regex]::Match($txt, 'MASS_API_KEY:\s*([^\s}]+)')
    if ($m.Success) { return $m.Groups[1].Value.Trim() }
    return ""
}

function Test-MaasKey([string]$k) {
    if (-not $k) { return $false }
    try {
        $r = Invoke-WebRequest -Uri "https://maas-api.antdigital.com/v1/models" -Headers @{ Authorization = ("Bearer " + $k); Accept = "application/json" } -UseBasicParsing -TimeoutSec 15
        return ($r.StatusCode -eq 200)
    } catch {
        return $false
    }
}

$doc = Read-Store

switch ($Action) {
    "list" {
        Show-Store $doc
        Show-Health
    }
    "import-dsh" {
        $k = Find-DshKey
        if (-not $k) {
            Write-Error ("MASS_API_KEY not found in " + $DshCred)
            break
        }
        $list = @()
        $found = $false
        foreach ($a in $doc.accounts) {
            if ($a.label -eq "ant-dsh") {
                $list += [pscustomobject]@{ label = "ant-dsh"; key = $k }
                $found = $true
            } else {
                $list += $a
            }
        }
        if (-not $found) {
            $list += [pscustomobject]@{ label = "ant-dsh"; key = $k }
        }
        $doc.accounts = @($list)
        if (-not $doc.active) { $doc.active = "ant-dsh" }
        Write-Store $doc
        Write-Host "imported MASS_API_KEY as label 'ant-dsh'"
        Show-Store $doc
        Show-Health
    }
    "bootstrap" {
        $changed = $false

        # 1) A newly copied key on the clipboard becomes the active account (verified first).
        $clip = ""
        try { $clip = (Get-Clipboard -Raw) } catch { $clip = "" }
        if ($clip) { $clip = ([string]$clip).Trim() }
        if ($clip -and $clip -match '^sk-[A-Za-z0-9]{20,}$') {
            $matchLabel = ""
            foreach ($a in $doc.accounts) {
                if ($a.key -eq $clip) { $matchLabel = $a.label }
            }
            if ($matchLabel) {
                if ($doc.active -ne $matchLabel) {
                    $doc.active = $matchLabel
                    $changed = $true
                }
            } elseif (Test-MaasKey $clip) {
                $label = "clip-" + (Get-Date -Format "yyyyMMdd-HHmmss")
                $doc.accounts = @($doc.accounts) + @([pscustomobject]@{ label = $label; key = $clip })
                $doc.active = $label
                $changed = $true
                Write-Host ("clipboard key imported as label '" + $label + "'")
            }
        }

        # 2) Make sure the active account is usable; otherwise pick the first valid one.
        $ordered = @()
        $activeAcc = $null
        foreach ($a in $doc.accounts) {
            if ($a.label -eq $doc.active) { $activeAcc = $a }
        }
        if ($activeAcc) { $ordered += $activeAcc }
        foreach ($a in $doc.accounts) {
            if ($a.label -ne $doc.active) { $ordered += $a }
        }
        $picked = $null
        foreach ($a in $ordered) {
            if (Test-MaasKey $a.key) { $picked = $a; break }
        }
        if ($picked) {
            if ($doc.active -ne $picked.label) {
                $doc.active = $picked.label
                $changed = $true
                Write-Host ("active key selected: " + $picked.label)
            }
        } else {
            Write-Host "no usable MaaS key found (create a key in console and copy it)"
        }

        if ($changed) { Write-Store $doc }
        Show-Store $doc
    }
    "add" {
        if (-not $Label) {
            Write-Error "-Label is required for add"
            break
        }
        if (-not $Key -and $FromClipboard) {
            $Key = (Get-Clipboard -Raw)
        }
        if (-not $Key) {
            Write-Error "-Key or -FromClipboard is required for add"
            break
        }
        $Key = $Key.Trim()
        if (-not $Key.StartsWith("sk-")) {
            Write-Host "warning: key does not start with sk- (continuing)"
        }
        $list = @()
        $found = $false
        foreach ($a in $doc.accounts) {
            if ($a.label -eq $Label) {
                $list += [pscustomobject]@{ label = $Label; key = $Key }
                $found = $true
            } else {
                $list += $a
            }
        }
        if (-not $found) {
            $list += [pscustomobject]@{ label = $Label; key = $Key }
        }
        $doc.accounts = @($list)
        $doc.active = $Label
        Write-Store $doc
        Write-Host ("saved label '" + $Label + "' and set active")
        Show-Store $doc
        Show-Health
    }
    "use" {
        if (-not $Label) {
            Write-Error "-Label is required for use"
            break
        }
        $found = $false
        foreach ($a in $doc.accounts) {
            if ($a.label -eq $Label) { $found = $true }
        }
        if (-not $found) {
            Write-Error ("label not found: " + $Label)
            break
        }
        $doc.active = $Label
        Write-Store $doc
        Write-Host ("active -> " + $Label)
        Show-Store $doc
        Show-Health
    }
    "remove" {
        if (-not $Label) {
            Write-Error "-Label is required for remove"
            break
        }
        $list = @()
        $removed = $false
        foreach ($a in $doc.accounts) {
            if ($a.label -eq $Label) {
                $removed = $true
            } else {
                $list += $a
            }
        }
        if (-not $removed) {
            Write-Error ("label not found: " + $Label)
            break
        }
        $doc.accounts = @($list)
        if ($doc.active -eq $Label) {
            if ($list.Count -gt 0) { $doc.active = $list[0].label } else { $doc.active = "" }
        }
        Write-Store $doc
        Write-Host ("removed label '" + $Label + "'")
        Show-Store $doc
        Show-Health
    }
}

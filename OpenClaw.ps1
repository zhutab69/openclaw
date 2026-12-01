# OpenClaw Launcher v4
# 浼樺寲绛栫暐锛氶敊寮€鍚姩鍑忓皯 CPU 绔炰簤锛岃缁嗚繘搴﹀弽棣?

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$host.UI.RawUI.WindowTitle = "OpenClaw Launcher"

$NODE = "D:\Kiro\testopenclaw\node-v24.22.3-win-x64\node.exe"
$OPENCLAW_MJS = "D:\Kiro\testopenclaw\node-v24.22.3-win-x64\node_modules\openclaw\openclaw.mjs"
# openclaw 包目录（供 Bot Review 扫描内置 skill 用，避免技能页只显示自定义 skill）
$OPENCLAW_PKG_DIR = Split-Path $OPENCLAW_MJS -Parent
$WORKDIR = "D:\Kiro\testopenclaw"
$OPENCLAW_CONFIG = "C:\Users\zhuyulin\.openclaw\openclaw.json"
# Preload for gateway processes that drops only Node 24's worker-thread
# "File descriptor N closed but not opened in unmanaged mode" console flood
# (see quiet-node-warnings.cjs). It must go through NODE_OPTIONS: OpenClaw
# starts its workers with execArgv: [], so a --require on the command line
# never reaches them. NODE_OPTIONS treats backslashes as escapes -> use '/'.
$QUIET_WARNINGS_PRELOAD = Join-Path $WORKDIR "quiet-node-warnings.cjs"

# External web server projects (single source of truth: webservers.json)
# Both this launcher and the Multi-Agent dashboard read this file. Add projects there, no code change.
$WEBSERVERS_JSON = "$env:USERPROFILE\.openclaw\workspace\webservers.json"
$script:webServers = @()
$script:webProcs = @()
try {
    if (Test-Path $WEBSERVERS_JSON) {
        $wsCfg = Get-Content $WEBSERVERS_JSON -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($wsCfg.webservers) { $script:webServers = @($wsCfg.webservers) }
    }
} catch {}
$script:webPorts = @($script:webServers | ForEach-Object { $_.port } | Where-Object { $_ })

# Allow model prewarm at startup (populates in-memory registry, avoids 20-30s delay on first request)
# $env:OPENCLAW_SKIP_STARTUP_MODEL_PREWARM = "1"  # DISABLED - causes 20-30s cold start on first request

$script:perfStats = @{}

function Elapsed($start) { 
    $ms = [int]((Get-Date)-$start).TotalMilliseconds
    if ($ms -lt 1000) { return "${ms}ms" }
    return "$([math]::Round($ms/1000, 2))s"
}

# Console columns occupied by $Text. A CJK/fullwidth code point takes two columns,
# so padding by .Length shifted the port column one space right per Chinese
# character - that is why the Chinese service names did not line up.
function Get-DisplayWidth([string]$Text) {
    if (-not $Text) { return 0 }
    $w = 0
    foreach ($ch in $Text.ToCharArray()) {
        $c = [int][char]$ch
        if (($c -ge 0x1100 -and $c -le 0x115F) -or
            ($c -ge 0x2E80 -and $c -le 0x303E) -or
            ($c -ge 0x3041 -and $c -le 0x33FF) -or
            ($c -ge 0x3400 -and $c -le 0x4DBF) -or
            ($c -ge 0x4E00 -and $c -le 0x9FFF) -or
            ($c -ge 0xA000 -and $c -le 0xA4CF) -or
            ($c -ge 0xAC00 -and $c -le 0xD7A3) -or
            ($c -ge 0xF900 -and $c -le 0xFAFF) -or
            ($c -ge 0xFE30 -and $c -le 0xFE6F) -or
            ($c -ge 0xFF00 -and $c -le 0xFF60) -or
            ($c -ge 0xFFE0 -and $c -le 0xFFE6)) { $w += 2 }
        else { $w += 1 }
    }
    return $w
}

# One aligned group of services. Called once for the sub-agent RPC ports and once
# for the web UIs; each group aligns on its own widest name so neither group is
# padded out by the other.
function Write-ServiceTable {
    param(
        [string]$Title,
        [int[]]$Ports,
        [hashtable]$Names,
        [hashtable]$Urls,
        [hashtable]$Ready
    )
    if (-not $Ports -or $Ports.Count -eq 0) { return }

    $nameWidth = 0
    foreach ($p in $Ports) {
        $w = Get-DisplayWidth ([string]$Names[$p])
        if ($w -gt $nameWidth) { $nameWidth = $w }
    }

    # Pad the URL column to the widest URL in this group, otherwise the trailing
    # status markers would sit at ragged offsets behind URLs of different length.
    $urlWidth = 0
    foreach ($p in $Ports) {
        $u = [string]$Urls[$p]
        if ($u -and $u.Length -gt $urlWidth) { $urlWidth = $u.Length }
    }

    $consoleWidth = try { [Console]::WindowWidth } catch { 120 }
    # 4 indent + name + 1 + 6 port + (3 + url) + 3 + 6 marker
    $showUrls = ($urlWidth -gt 0) -and
                ((4 + $nameWidth + 1 + 6 + 3 + $urlWidth + 3 + 6) -lt $consoleWidth)

    Write-Host "  $Title" -ForegroundColor DarkGray
    foreach ($p in $Ports) {
        $name = [string]$Names[$p]
        $pad = " " * [math]::Max(0, $nameWidth - (Get-DisplayWidth $name))
        $isUp = [bool]$Ready[$p]
        $color = if ($isUp) { "Green" } else { "Red" }
        # Right-align the port so 4- and 5-digit ports end in the same column.
        $portCol = ("{0,6}" -f ":$p")

        # Status goes last, so the row is written in three coloured pieces.
        Write-Host "    $name$pad $portCol" -NoNewline
        if ($showUrls) {
            $url = [string]$Urls[$p]
            Write-Host ("   " + $url.PadRight($urlWidth)) -NoNewline -ForegroundColor Cyan
        }
        Write-Host ("   " + $(if ($isUp) { "[OK]" } else { "[FAIL]" })) -ForegroundColor $color
    }
}

function Show-LaunchProgress {
    param(
        [int]$Percent,
        [string]$Status,
        [switch]$Complete,
        [switch]$Warning
    )

    $Percent = [math]::Max(0, [math]::Min(100, $Percent))
    $activity = "[3/4] Launch all services..."
    $indicator = if ($Complete) { if ($Warning) { "!" } else { "OK" } } else {
        $frames = @("|", "/", "-", "\")
        $frame = $frames[$script:launchSpinnerFrame % $frames.Count]
        $script:launchSpinnerFrame++
        $frame
    }

    # Kiro records carriage-return redraws as separate text fragments and renders
    # Write-Progress at the top of the window. On a real Windows console, reserve
    # the current row and repaint it through the screen-buffer API instead.
    try {
        if ($script:launchProgressConsoleMode -ne $false -and -not [Console]::IsOutputRedirected) {
            $width = [Console]::WindowWidth
            if ($width -lt 60) { throw "Console is too narrow for an inline progress row" }

            $barWidth = [math]::Min(30, [math]::Max(10, $width - 56))
            $filled = [int][math]::Round(($Percent / 100) * $barWidth)
            $bar = ("█" * $filled) + ("." * ($barWidth - $filled))
            $prefix = "[3/4] Launch: [$bar] $Percent% $indicator "
            $maxStatusLength = [math]::Max(0, $width - 1 - $prefix.Length)
            $shortStatus = [string]$Status
            if ($shortStatus.Length -gt $maxStatusLength) {
                $shortStatus = if ($maxStatusLength -gt 3) {
                    $shortStatus.Substring(0, $maxStatusLength - 3) + "..."
                } else {
                    $shortStatus.Substring(0, $maxStatusLength)
                }
            }
            $line = ($prefix + $shortStatus)
            if ($line.Length -gt $width - 1) { $line = $line.Substring(0, $width - 1) }
            $line = $line.PadRight($width - 1)

            if (-not $script:launchProgressConsoleActive) {
                $script:launchProgressConsoleRow = [Console]::CursorTop
                [Console]::Write($line)
                $script:launchProgressConsoleActive = $true
            } else {
                $restoreLeft = [Console]::CursorLeft
                $restoreTop = [Console]::CursorTop
                [Console]::SetCursorPosition(0, $script:launchProgressConsoleRow)
                [Console]::Write($line)
                if ($Complete) {
                    $nextRow = [math]::Min($script:launchProgressConsoleRow + 1, [Console]::BufferHeight - 1)
                    [Console]::SetCursorPosition(0, $nextRow)
                    $script:launchProgressConsoleActive = $false
                } else {
                    [Console]::SetCursorPosition($restoreLeft, $restoreTop)
                }
            }

            if ($Complete -and $script:launchProgressConsoleActive) {
                $nextRow = [math]::Min($script:launchProgressConsoleRow + 1, [Console]::BufferHeight - 1)
                [Console]::SetCursorPosition(0, $nextRow)
                $script:launchProgressConsoleActive = $false
            }
            return
        }
    } catch {
        # Fall through once to durable text-only status when the host exposes no
        # Windows console screen buffer (for example, redirected output).
        $script:launchProgressConsoleMode = $false
        $script:launchProgressConsoleActive = $false
    }

    if (-not $script:launchProgressStarted) {
        Write-Host "$activity starting"
        $script:launchProgressStarted = $true
    }
    if ($Complete) {
        $bar = "█" * 30
        Write-Host "$activity [$bar] $Percent% $indicator $Status"
        $script:launchProgressStarted = $false
    }
}

function Wait-ForPort($port, $timeoutSec = 30) {
    $deadline = (Get-Date).AddSeconds($timeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $tcp = New-Object System.Net.Sockets.TcpClient
            $tcp.Connect("127.0.0.1", $port)
            $tcp.Close()
            return $true
        } catch { Start-Sleep -Milliseconds 300 }
    }
    return $false
}

function Wait-ForHealth($url, $timeoutSec = 30) {
    $deadline = (Get-Date).AddSeconds($timeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $r = Invoke-RestMethod -Uri $url -TimeoutSec 2 -ErrorAction Stop
            if ($r.status -eq "healthy") { return $true }
        } catch { Start-Sleep -Milliseconds 500 }
    }
    return $false
}

# Sub-agent gateways expose a lightweight, unauthenticated liveness endpoint.
# Do not use `openclaw --profile ... health` here: OPENCLAW_GATEWAY_PORT can
# redirect it to the main gateway, and auth.mode=none still requires a device
# identity for WebSocket RPC in OpenClaw 2026.5.7.
function Test-SubAgentHealth($port) {
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2 -ErrorAction Stop
        return ($health.ok -eq $true -and $health.status -in @("live", "healthy"))
    } catch {
        return $false
    }
}

function Wait-ForSubAgentHealth($port, $timeoutSec = 45) {
    $deadline = (Get-Date).AddSeconds($timeoutSec)
    while ((Get-Date) -lt $deadline) {
        if (Test-SubAgentHealth $port) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Test-OpenClawConfig {
    $proc = $null
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $NODE
        $psi.Arguments = "`"$OPENCLAW_MJS`" config validate"
        $psi.WorkingDirectory = $WORKDIR
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $proc = [System.Diagnostics.Process]::Start($psi)
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        # OpenClaw 7.x CLI cold start alone is ~15s (even `--help`); config parsing
        # is cheap. Since a timeout is now inconclusive (not fatal) and we continue
        # regardless, fail fast: 15s lets a warm validate (~3s) pass and catch quick
        # schema errors, while a cold start bails promptly and defers to the
        # gateway's own start-time validation instead of burning ~45s here.
        if (-not $proc.WaitForExit(15000)) {
            $proc.Kill()
            $proc.WaitForExit(2000) | Out-Null
            return [pscustomobject]@{ Ok = $false; TimedOut = $true; Message = "config validation timed out" }
        }
        $stdout = $stdoutTask.GetAwaiter().GetResult().Trim()
        $stderr = $stderrTask.GetAwaiter().GetResult().Trim()
        $message = if ($stderr) { $stderr } else { $stdout }
        return [pscustomobject]@{ Ok = ($proc.ExitCode -eq 0); TimedOut = $false; Message = $message }
    } catch {
        return [pscustomobject]@{ Ok = $false; TimedOut = $false; Message = $_.Exception.Message }
    } finally {
        if ($proc) { $proc.Dispose() }
    }
}

function Test-OpenClawReady($profile = "", $requireChannels = $false) {
    $proc = $null
    try {
        $profileArgs = if ($profile) { "--profile `"$profile`" " } else { "" }
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $NODE
        $psi.Arguments = "`"$OPENCLAW_MJS`" ${profileArgs}health --json"
        $psi.WorkingDirectory = $WORKDIR
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $proc = [System.Diagnostics.Process]::Start($psi)
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        # `openclaw health` is a fresh Node CLI each call with no cross-process
        # module cache, so a cold start is ~15s. A 12s cap killed every cold
        # probe before it could answer, so $script:mainReady never became true
        # on a cold first launch and sub-agents were skipped entirely. 30s clears
        # the cold-start floor; the outer poll deadlines (90s RPC / 45s sub-agent)
        # still bound total wait.
        if (-not $proc.WaitForExit(30000)) {
            $proc.Kill()
            $proc.WaitForExit(2000) | Out-Null
            return $false
        }
        $output = $stdoutTask.GetAwaiter().GetResult().Trim()
        $null = $stderrTask.GetAwaiter().GetResult()
        if ($proc.ExitCode -ne 0) { return $false }
        $jsonStart = $output.IndexOf('{')
        if ($jsonStart -gt 0) { $output = $output.Substring($jsonStart) }
        $health = $output | ConvertFrom-Json
        if (-not $health.ok) { return $false }
        if ($requireChannels -and $health.channels) {
            foreach ($channel in $health.channels.PSObject.Properties) {
                $status = $channel.Value
                if ($status.enabled -and $status.configured -and -not $status.running) { return $false }
            }
        }
        return $true
    } catch {
        return $false
    } finally {
        if ($proc) { $proc.Dispose() }
    }
}

function Wait-ForOpenClawReady($profile = "", $timeoutSec = 60, $requireChannels = $false) {
    $deadline = (Get-Date).AddSeconds($timeoutSec)
    while ((Get-Date) -lt $deadline) {
        if (Test-OpenClawReady $profile $requireChannels) { return $true }
        Start-Sleep -Milliseconds 1000
    }
    return $false
}

function Get-GatewayNodeOptions {
    # Existing NODE_OPTIONS (if any) plus the warning-filter preload. A missing
    # preload file just means no filtering; the gateway starts either way.
    $base = [string]$env:NODE_OPTIONS
    if (-not (Test-Path $QUIET_WARNINGS_PRELOAD)) { return $base }
    $opt = "--require=" + ($QUIET_WARNINGS_PRELOAD -replace '\\', '/')
    if ($base.Contains($opt)) { return $base }
    return ("$base $opt").Trim()
}

function Start-MainGateway {
    # Start node.exe itself in its own visible console. Do not use a cmd.exe
    # wrapper: the watchdog must retain the actual Gateway process PID.
    # UseShellExecute=$true cannot take per-process env, so the variables are
    # set on the launcher for the Start() call and restored right after.
    $previousDisableBonjour = $env:OPENCLAW_DISABLE_BONJOUR
    $previousNodeOptions = $env:NODE_OPTIONS
    $env:OPENCLAW_DISABLE_BONJOUR = "1"
    $gatewayNodeOptions = Get-GatewayNodeOptions
    if ($gatewayNodeOptions) { $env:NODE_OPTIONS = $gatewayNodeOptions }
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $NODE
        $psi.Arguments = "`"$OPENCLAW_MJS`" gateway --force"
        $psi.WorkingDirectory = $WORKDIR
        $psi.UseShellExecute = $true
        $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Normal
        return [System.Diagnostics.Process]::Start($psi)
    } finally {
        if ($null -eq $previousDisableBonjour) {
            Remove-Item Env:OPENCLAW_DISABLE_BONJOUR -ErrorAction SilentlyContinue
        } else {
            $env:OPENCLAW_DISABLE_BONJOUR = $previousDisableBonjour
        }
        if ($null -eq $previousNodeOptions) {
            Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
        } else {
            $env:NODE_OPTIONS = $previousNodeOptions
        }
    }
}

function Start-SubAgentGateway($agent, [switch]$Background) {
    # Keep the tracked process as node.exe itself. A cmd.exe wrapper can exit
    # independently and previously made the watchdog report a false DOWN state.
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $NODE
    $psi.Arguments = "`"$OPENCLAW_MJS`" --profile `"$($agent.profile)`" gateway --force"
    $psi.WorkingDirectory = $WORKDIR
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables["OPENCLAW_DISABLE_BONJOUR"] = "1"
    $gatewayNodeOptions = Get-GatewayNodeOptions
    if ($gatewayNodeOptions) { $psi.EnvironmentVariables["NODE_OPTIONS"] = $gatewayNodeOptions }
    $process = [System.Diagnostics.Process]::Start($psi)

    # Spread only initial profile starts. The dynamic agent list remains the
    # source of truth; recovery restarts are not intentionally delayed.
    if (-not $Background -and $script:subAgentStartStaggerMs -gt 0) {
        Start-Sleep -Milliseconds $script:subAgentStartStaggerMs
    }
    return $process
}

function Stop-SubAgentProcessTree($process) {
    try {
        if ($process -and -not $process.HasExited) {
            cmd /c "taskkill /F /T /PID $($process.Id) >nul 2>&1"
            return $true
        }
    } catch {}
    return $false
}

function Get-AgentList($cfg) {
    # Agents from openclaw.json in config order, each with an .id property.
    # OpenClaw 11.x keeps them in agents.entries (object keyed by agent id; the
    # entries carry no id field); OpenClaw 7.x keeps them in agents.list.
    $entries = $cfg.agents.entries
    if ($entries) {
        foreach ($p in $entries.PSObject.Properties) {
            if ($null -eq $p.Value -or -not $p.Name) { continue }
            $item = $p.Value.PSObject.Copy()
            $item | Add-Member -NotePropertyName id -NotePropertyValue $p.Name -Force
            $item
        }
        return
    }
    @($cfg.agents.list) | Where-Object { $_ -and $_.id }
}

function Get-KiroProbeConfig {
    try {
        $cfg = Get-Content $OPENCLAW_CONFIG -Raw -Encoding UTF8 | ConvertFrom-Json
        $availableModels = @(
            $cfg.agents.defaults.models.PSObject.Properties | ForEach-Object { $_.Name }
        )
        $mainAgent = @(Get-AgentList $cfg | Where-Object { $_.id -eq "main" }) | Select-Object -First 1
        $candidates = @($mainAgent.model, $cfg.agents.defaults.model.primary)
        $modelRef = $null
        foreach ($candidate in $candidates) {
            if ($candidate -and ($availableModels.Count -eq 0 -or $availableModels -contains [string]$candidate)) {
                $modelRef = [string]$candidate
                break
            }
        }
        if (-not $modelRef -and $availableModels.Count -gt 0) { $modelRef = [string]$availableModels[0] }
        if (-not $modelRef) { throw "No probe model is configured" }

        $modelParts = $modelRef -split '/', 2
        if ($modelParts.Count -eq 2) {
            $providerId = $modelParts[0]
            $modelId = $modelParts[1]
        } else {
            $providerId = @($cfg.models.providers.PSObject.Properties | ForEach-Object { $_.Name })[0]
            $modelId = $modelRef
        }
        $providerProperty = $cfg.models.providers.PSObject.Properties |
            Where-Object { $_.Name -eq $providerId } | Select-Object -First 1
        if (-not $providerProperty) { throw "Provider '$providerId' is not configured" }
        $provider = $providerProperty.Value
        $baseUrl = ([string]$provider.baseUrl).TrimEnd('/')
        if (-not $baseUrl) { throw "Provider '$providerId' has no baseUrl" }

        return [pscustomobject]@{
            Model = $modelId
            Uri = "$baseUrl/chat/completions"
            ApiKey = [string]$provider.apiKey
        }
    } catch {
        Write-Host "  [WARN] Kiro probe config unavailable: $($_.Exception.Message)" -ForegroundColor Yellow
        return $null
    }
}

$script:DiagLog = "$env:USERPROFILE\.openclaw\logs\launcher-startup.log"

function Write-Diag {
    # Startup diagnostics go to a file, not the console: warm-up / model-check /
    # cron-check are informational and were burying the actual service table.
    # Genuine problems are still surfaced on screen by their callers.
    param([string[]]$Lines)
    try {
        $dir = Split-Path $script:DiagLog -Parent
        if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
        $buf = New-Object System.Collections.Generic.List[string]
        foreach ($l in $Lines) {
            if ($null -ne $l -and "$l".Trim()) { $buf.Add("$stamp  $l") }
        }
        if ($buf.Count -gt 0) {
            # UTF-8 without BOM, appended explicitly: PS 5.1's -Encoding UTF8 writes a
            # BOM and would corrupt the Chinese job names on every append.
            $enc = New-Object System.Text.UTF8Encoding($false)
            [System.IO.File]::AppendAllLines($script:DiagLog, $buf, $enc)
        }
    } catch {}
}

function Invoke-ModelSelfCheck {
    # P2: verify every agent's primary model actually exists in the live upstream
    # catalog exposed by each provider's /v1/models. Warn only — never edits config.
    # All values are read dynamically from openclaw.json (no hard-coded agents/models).
    try {
        $cfg = Get-Content $OPENCLAW_CONFIG -Raw -Encoding UTF8 | ConvertFrom-Json

        # Fetch live model ids per provider (null = unknown, skip that provider)
        $liveByProvider = @{}
        foreach ($prop in $cfg.models.providers.PSObject.Properties) {
            $prov = $prop.Value
            $baseUrl = ([string]$prov.baseUrl).TrimEnd('/')
            if (-not $baseUrl) { continue }
            try {
                $headers = @{}
                if ($prov.apiKey) { $headers["Authorization"] = "Bearer $($prov.apiKey)" }
                $resp = Invoke-RestMethod -Uri "$baseUrl/models" -Headers $headers -TimeoutSec 8 -ErrorAction Stop
                $liveByProvider[$prop.Name] = @($resp.data | ForEach-Object { $_.id })
            } catch {
                $liveByProvider[$prop.Name] = $null
            }
        }

        # Collect (who, modelRef) for defaults + each agent primary
        $refs = New-Object System.Collections.Generic.List[object]
        $defaultPrimary = $cfg.agents.defaults.model.primary
        if ($defaultPrimary) { $refs.Add(@{ who = "defaults"; ref = [string]$defaultPrimary }) }
        foreach ($a in @(Get-AgentList $cfg)) {
            $m = $a.model
            $primary = if ($m -is [string]) { $m } elseif ($m) { $m.primary } else { $null }
            if ($primary) { $refs.Add(@{ who = $a.id; ref = [string]$primary }) }
        }

        $missing = @()
        foreach ($item in $refs) {
            $parts = $item.ref -split '/', 2
            if ($parts.Count -ne 2) { continue }
            $live = $liveByProvider[$parts[0]]
            if ($null -ne $live -and ($live -notcontains $parts[1])) {
                $missing += "$($item.who) -> $($item.ref)"
            }
        }

        if ($missing.Count -gt 0) {
            # A missing primary model is actionable right now, so it stays on screen.
            Write-Host "  [MODEL CHECK] primary models missing from upstream catalog (will fall back):" -ForegroundColor Yellow
            foreach ($m in $missing) { Write-Host "     - $m" -ForegroundColor Yellow }
            Write-Diag (@("[MODEL CHECK] missing from upstream catalog:") + ($missing | ForEach-Object { "   - $_" }))
        } else {
            Write-Diag "[MODEL CHECK] all agent primary models present upstream (OK)"
        }
    } catch {
        Write-Diag "[MODEL CHECK] skipped: $($_.Exception.Message)"
    }
}

function Cleanup {
    Write-Host "`n========================================" -ForegroundColor Cyan
    Write-Host "  Stopping all services..." -ForegroundColor Yellow
    Write-Host "========================================" -ForegroundColor Cyan
    
    # Memory flush: save active session summary to daily memory before shutdown
    try {
        $flushResult = python "D:\Kiro\testopenclaw\memory_flush.py" 2>&1
        if ($flushResult) { Write-Host "  $flushResult" -ForegroundColor DarkGray }
    } catch {}
    
    if ($script:p1 -and !$script:p1.HasExited) { 
        # Kill Kiro Gateway and all its child worker processes
        cmd /c "taskkill /F /T /PID $($script:p1.Id) >nul 2>&1"
        Start-Sleep -Milliseconds 500
    }
    if ($script:p2 -and !$script:p2.HasExited) {
        # Kill the whole tree: the visible main-gateway console stays open if
        # child processes (openspace-mcp, hook shells) survive a root-only kill.
        cmd /c "taskkill /F /T /PID $($script:p2.Id) >nul 2>&1"
    }
    # 8899/8900 are part of $script:webProcs now (started from webservers.json), so
    # they are stopped by the webProcs loop below - which kills the whole tree,
    # unlike the root-only Kill() used here before.
    
    if ($script:webProcs) {
        foreach ($proc in $script:webProcs) {
            if ($proc -and !$proc.HasExited) {
                cmd /c "taskkill /F /T /PID $($proc.Id) >nul 2>&1"
            }
        }
    }
    
    # Stop both initial windowed cmd wrappers and the current background Node roots.
    $subAgentProcesses = @()
    if ($script:subCmdProcs) { $subAgentProcesses += @($script:subCmdProcs) }
    if ($script:subAgentStates) {
        $subAgentProcesses += @($script:subAgentStates.Values | ForEach-Object { $_.Process })
    }
    $seenSubAgentPids = @{}
    foreach ($proc in $subAgentProcesses) {
        try {
            if ($proc -and -not $proc.HasExited -and -not $seenSubAgentPids.ContainsKey($proc.Id)) {
                $seenSubAgentPids[$proc.Id] = $true
                Stop-SubAgentProcessTree $proc | Out-Null
            }
        } catch {}
    }
    
    # 8899/8900 come from $script:webPorts (webservers.json); -Unique avoids sweeping a port twice.
    $targetPorts = @(@(18789, 9000) + ($script:agentPorts.Values | Where-Object { $_ }) + $script:webPorts | Sort-Object -Unique)
    $lines = cmd /c "netstat -ano 2>nul"
    foreach ($line in $lines) {
        if ($line -notmatch "LISTENING") { continue }
        foreach ($port in $targetPorts) {
            if ($line -match ":${port}\s" -and $line -match '\s(\d+)\s*$') {
                Stop-Process -Id $Matches[1] -Force -ErrorAction SilentlyContinue
            }
        }
    }
    
    $lockDir = "$env:TEMP\openclaw"
    if (Test-Path $lockDir) {
        Get-ChildItem $lockDir -Filter "gateway.*.lock" -ErrorAction SilentlyContinue |
            ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }
    }
    
    # Purge stale delivery dead-letters now that the gateway is stopped and the
    # state SQLite is free of writers. The script self-guards (skips if 18789 is
    # still up) and never throws, so it cannot block shutdown.
    try {
        $purge = python "D:\Kiro\testopenclaw\purge_delivery_queue.py" 2>&1
        if ($purge) { $purge | ForEach-Object { Write-Host "  $_" -ForegroundColor DarkGray } }
    } catch {}

    Write-Host "  All services stopped." -ForegroundColor Green
}

# ============================================
# Banner + Version Info
# ============================================
function Get-CommandOutputOrFallback {
    param(
        [string]$FilePath,
        [string[]]$CommandArgs,
        [string]$Fallback = "N/A",
        [switch]$IncludeStdErr
    )

    try {
        if ($IncludeStdErr) {
            $output = & $FilePath @CommandArgs 2>&1
        } else {
            $output = & $FilePath @CommandArgs 2>$null
        }
        $exitCode = $LASTEXITCODE
        $text = ($output | Out-String).Trim()
        # Version probes are informational; never leak a failed probe as the
        # launcher process exit code.
        $global:LASTEXITCODE = 0
        if ($exitCode -ne 0 -or [string]::IsNullOrWhiteSpace($text)) {
            return $Fallback
        }
        return $text
    } catch {
        $global:LASTEXITCODE = 0
        return $Fallback
    }
}

$nodeVer = Get-CommandOutputOrFallback -FilePath $NODE -CommandArgs @("--version")
# Read npm's own package.json instead of shelling out to `npm -v`: this Node is
# portable and never on PATH, so the execSync probe always failed (npm N/A).
# Path is derived from $NODE so a runtime upgrade needs no edit here.
$npmPkgJson = (Join-Path (Split-Path $NODE -Parent) "node_modules\npm\package.json") -replace '\\', '/'
$npmVer = Get-CommandOutputOrFallback -FilePath $NODE -CommandArgs @("-e", "try{console.log(require('$npmPkgJson').version)}catch(e){console.log('N/A')}")
$pythonVer = (Get-CommandOutputOrFallback -FilePath "python" -CommandArgs @("-V") -IncludeStdErr) -replace '^Python\s+', ''
$nextVer = Get-CommandOutputOrFallback -FilePath $NODE -CommandArgs @("-e", "console.log(require('D:/Kiro/testopenclaw/OpenClaw-bot-review/node_modules/next/package.json').version)")
$openclawVer = Get-CommandOutputOrFallback -FilePath $NODE -CommandArgs @("-e", "console.log(require('D:/Kiro/testopenclaw/node-v24.22.3-win-x64/node_modules/openclaw/package.json').version)")
$global:LASTEXITCODE = 0

Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "  OpenClaw Launcher v4" -ForegroundColor White
Write-Host "  Node $nodeVer / npm $npmVer / Python $pythonVer" -ForegroundColor Gray
Write-Host "  OpenClaw $openclawVer / Next.js $nextVer" -ForegroundColor Gray
Write-Host "========================================" -ForegroundColor Cyan

$launchStart = Get-Date

# ============================================
# [1/4] Config + Cleanup
# ============================================
$t0 = Get-Date
Write-Host ""
Write-Host "[1/4] Config + Cleanup..." -NoNewline

$configValidation = Test-OpenClawConfig
if (-not $configValidation.Ok) {
    if ($configValidation.TimedOut) {
        # Inconclusive pre-flight (CLI cold start), not a schema error. Do not
        # abort: the gateway validates its own config on start and refuses to
        # boot if it is actually invalid, and [4/4]/watchdog will surface that.
        Write-Host " config pre-check timed out (continuing)" -ForegroundColor Yellow
        Write-Host "  Pre-flight config validate exceeded its window; the gateway will validate on start." -ForegroundColor DarkGray
    } else {
        Write-Host " failed" -ForegroundColor Red
        Write-Host "  OpenClaw config validation failed before cleanup:" -ForegroundColor Red
        $validationMessage = [string]$configValidation.Message
        if ($validationMessage.Length -gt 600) { $validationMessage = $validationMessage.Substring(0, 600) + "..." }
        Write-Host "  $validationMessage" -ForegroundColor Yellow
        exit 1
    }
}

$subAgents = @()
$script:agentPorts = @{}

try {
    $config = Get-Content $OPENCLAW_CONFIG -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($agent in @(Get-AgentList $config)) {
        if ($agent.id -ne "main") {
            # Read profile from agent-profiles.json
            $profilesFile = "C:\Users\zhuyulin\.openclaw\agent-profiles.json"
            $profileMap = @{}
            if (Test-Path $profilesFile) { $profileMap = Get-Content $profilesFile -Raw -Encoding UTF8 | ConvertFrom-Json }
            $profileName = if ($profileMap.($agent.id)) { $profileMap.($agent.id) } else { $agent.id -replace '-agent$', '' }
            $subAgents += @{ id = $agent.id; profile = $profileName }
            $profileCfg = "C:\Users\zhuyulin\.openclaw-$profileName\openclaw.json"
            try {
                if (Test-Path $profileCfg) {
                    $cfg = Get-Content $profileCfg -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ($cfg.gateway.port) { $script:agentPorts[$agent.id] = $cfg.gateway.port }
                }
            } catch {}
        }
    }
} catch {
    Write-Host " failed" -ForegroundColor Red
    Write-Host "  openclaw.json could not be loaded: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "  Fix the configuration before starting; no hard-coded agent fallback will be used." -ForegroundColor Yellow
    exit 1
}

# Cleanup stale processes
# 8899/8900 come from $script:webPorts (webservers.json); -Unique avoids sweeping a port twice.
$targetPorts = @(@(18789, 9000) + ($script:agentPorts.Values | Where-Object { $_ }) + $script:webPorts | Sort-Object -Unique)
$pidsToKill = @()
$lines = cmd /c "netstat -ano 2>nul"
foreach ($line in $lines) {
    if ($line -notmatch "LISTENING") { continue }
    foreach ($port in $targetPorts) {
        if ($line -match ":${port}\s" -and $line -match '\s(\d+)\s*$') {
            $pidsToKill += $Matches[1]
        }
    }
}
$pidsToKill = $pidsToKill | Sort-Object -Unique
if ($pidsToKill.Count -gt 0) {
    foreach ($procId in $pidsToKill) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 500
}

$lockDir = "$env:TEMP\openclaw"
if (Test-Path $lockDir) {
    Get-ChildItem $lockDir -Filter "gateway.*.lock" -ErrorAction SilentlyContinue |
        ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }
}

$portList = ($script:agentPorts.Values | Sort-Object) -join ", "
Write-Host " $($subAgents.Count) agents (ports: $portList) ($(Elapsed $t0))" -ForegroundColor Green
$script:perfStats["init"] = (Get-Date) - $t0

# ============================================
# [2/4] Kiro Gateway (must be ready before OpenClaw)
# ============================================
$t0 = Get-Date
Write-Host "[2/4] Kiro Gateway..." -NoNewline

# Refresh Kiro auth token before starting Gateway
try {
    $refreshResult = python "D:\Kiro\testopenclaw\refresh_token.py" 2>&1
    if ($refreshResult -match "Refresh SUCCESS") {
        Write-Host " token refreshed..." -NoNewline -ForegroundColor DarkGray
    }
} catch {}

$psi1 = New-Object System.Diagnostics.ProcessStartInfo
$psi1.FileName = "python"
$psi1.Arguments = "main.py --host 127.0.0.1 --port 9000"
$psi1.WorkingDirectory = "D:\Kiro\testopenclaw\kiro-gateway"
$psi1.UseShellExecute = $false
$psi1.CreateNoWindow = $true
$script:p1 = [System.Diagnostics.Process]::Start($psi1)

if (Wait-ForHealth "http://127.0.0.1:9000/health" 30) {
    Write-Host " ready ($(Elapsed $t0))" -ForegroundColor Green
} else {
    Write-Host " timeout! ($(Elapsed $t0))" -ForegroundColor Red
}
$script:perfStats["kiro"] = (Get-Date) - $t0

# ============================================
# [3/4] Sync Models + Main Gateway
# ============================================
$t0 = Get-Date
$script:launchSpinnerFrame = 0
$script:launchProgressLastLength = 0
Show-LaunchProgress 0 "Synchronizing model metadata..."

# Sync models (fast, ~1s)
try {
    $result = python "D:\Kiro\testopenclaw\sync_models.py" 2>&1
    $lines = @($result)
    foreach ($line in $lines) {
        if ($line -match "^OK:(\d+):([^:]+):(.*)$") {
            $script:gwToken = $Matches[3]
            $modelCount = $Matches[1]
            break
        }
    }
} catch {}
Show-LaunchProgress 12 "Model metadata synchronized ($modelCount models)..."

# Always read token from config (needed for auth.mode=token)
if (-not $script:gwToken -or $script:gwToken -eq "no_change") {
    try {
        $cfg = Get-Content $OPENCLAW_CONFIG -Raw -Encoding UTF8 | ConvertFrom-Json
        $script:gwToken = $cfg.gateway.auth.token
    } catch {}
}

# Start the real Node process directly so readiness and crash detection do not
# depend on a transient cmd.exe wrapper.
$script:p2 = Start-MainGateway

# Gate sub-agent startup on core RPC readiness. Channel authentication is observed
# separately so a slow external network cannot block otherwise healthy gateways.
$script:mainReady = $false
$mainPortReady = $false
$mainPortStart = Get-Date
$mainPortDeadline = $mainPortStart.AddSeconds(45)
while ((Get-Date) -lt $mainPortDeadline -and -not $mainPortReady) {
    $elapsedPercent = [math]::Min(15, [math]::Floor((((Get-Date) - $mainPortStart).TotalSeconds / 45) * 15))
    Show-LaunchProgress (15 + $elapsedPercent) "Waiting for Main Gateway port..."
    try {
        $tcp = New-Object System.Net.Sockets.TcpClient
        $tcp.Connect("127.0.0.1", 18789)
        $tcp.Close()
        $mainPortReady = $true
    } catch { Start-Sleep -Milliseconds 300 }
}
if ($mainPortReady) {
    # P3: probe the unauthenticated HTTP /health endpoint instead of the cold-start
    # `openclaw health` CLI. Each CLI call spawns a fresh Node process (~15-30s cold)
    # and under concurrent launch load routinely blew past the 30s cap, so mainReady
    # never flipped true and every sub-agent was silently skipped. /health is sub-second.
    $rpcDeadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $rpcDeadline -and -not $script:mainReady) {
        Show-LaunchProgress 32 "Waiting for Main Gateway health..."
        $script:mainReady = Test-SubAgentHealth 18789
        if (-not $script:mainReady) { Start-Sleep -Milliseconds 400 }
    }
}
if ($script:mainReady) {
    # No `gateway call models.list` prewarm any more: OpenClaw 11.x refreshes its
    # model catalog on its own scheduler, and during this window the gateway is
    # still loading plugins, so the 12s-bounded call always aborted (logged as
    # models.list UNAVAILABLE AbortError) while adding CPU load to the boot.
    # The 20s window stays: it lets the main gateway finish plugin loading
    # (plugins.runtime-post-bind ~22s) before the sub-agents compete for CPU.
    $channelStatus = "Main Gateway ready"
    $stabilizeDeadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $stabilizeDeadline) {
        $remaining = [math]::Ceiling(($stabilizeDeadline - (Get-Date)).TotalSeconds)
        $percent = 50 + [math]::Floor(((20 - $remaining) / 20) * 10)
        Show-LaunchProgress $percent "$channelStatus; stabilizing (${remaining}s)..."
        Start-Sleep -Milliseconds 500
    }
} else {
    Show-LaunchProgress 60 "Main Gateway readiness timed out..."
}

# Start all sub-agent gateways first, then check their HTTP liveness in parallel
# under one shared deadline. This avoids four serial 45-second RPC timeouts.
$script:subCmdProcs = @()
# Do not start every profile at the same instant: each one loads plugins and
# model configuration. This is independent of the number of configured agents.
$script:subAgentStartStaggerMs = 2000
$script:subAgentStates = @{}
$pendingSubAgentIds = @{}
$subAgentTotal = $subAgents.Count
$subAgentStarted = 0
foreach ($agent in $subAgents) {
    $subAgentStarted++
    Show-LaunchProgress 62 "Starting $($agent.id) ($subAgentStarted/$subAgentTotal)..."
    $port = $script:agentPorts[$agent.id]
    $proc = $null
    # P3: gate on the main gateway PORT being reachable, not on the fragile cold-CLI
    # RPC readiness. Sub-agent gateways are independent processes; a slow main-gateway
    # probe must never prevent them from starting at all.
    if ($mainPortReady) {
        try {
            $proc = Start-SubAgentGateway $agent
            if ($proc) { $script:subCmdProcs += $proc }
        } catch {}
    }
    $script:subAgentStates[$agent.id] = [pscustomobject]@{
        Agent = $agent
        Port = $port
        Process = $proc
        Background = $false
        FailCount = 0
        RetryCount = 0
        LastRestart = (Get-Date)
        WasDown = $true
    }
    $pendingSubAgentIds[$agent.id] = $true
}

# Multi-Agent dashboard (8899) and Bot Review (8900) are NOT started here anymore.
# They live in webservers.json like every other web project, so they get started by
# the single loop below. Starting them here as well produced two instances on 8900:
# this block passed the full env, the generic loop passed only PORT, and requests
# were served by whichever instance won the port - so /api/config answered
# inconsistently. webservers.json now carries their env (with ${...} placeholders).

# All web projects from webservers.json (single source of truth):
# agent-dashboard 8899, bot-review 8900, rental 8901, spider-monitor 8902, ...
# An entry may declare an `env` map. Values support ${...} placeholders so that
# runtime-dependent paths are not frozen into the config (OPENCLAW_PACKAGE_DIR
# changes on every runtime upgrade). dashboard-server.cjs expands the same
# placeholders, so restarting a service from the panel keeps its env intact.
# Started right after the sub-agent processes are spawned and BEFORE waiting for
# their health: the panels do not need the sub-agents to be ready (they show
# them as offline until they are), so they no longer sit idle behind that wait.
$script:webProcs = @()
$wsPlaceholders = @{
    'OPENCLAW_HOME'        = "$env:USERPROFILE\.openclaw"
    'OPENCLAW_PACKAGE_DIR' = $OPENCLAW_PKG_DIR
    'USERPROFILE'          = $env:USERPROFILE
    'NODE_EXE'             = $NODE
}
foreach ($ws in $script:webServers) {
    Show-LaunchProgress 63 "Starting $($ws.name)..."
    try {
        # 防御：启动前释放该端口，避免上次未正常关闭导致的残留占用
        $wsLines = cmd /c "netstat -ano 2>nul"
        foreach ($wsLine in $wsLines) {
            if ($wsLine -match "LISTENING" -and $wsLine -match ":$($ws.port)\s" -and $wsLine -match '\s(\d+)\s*$') {
                Stop-Process -Id $Matches[1] -Force -ErrorAction SilentlyContinue
            }
        }
        $psiWs = New-Object System.Diagnostics.ProcessStartInfo
        $psiWs.FileName = $NODE
        $psiWs.Arguments = "`"$($ws.script)`""
        $psiWs.WorkingDirectory = $ws.cwd
        $psiWs.UseShellExecute = $false
        $psiWs.CreateNoWindow = $true
        $psiWs.EnvironmentVariables["PORT"] = "$($ws.port)"
        if ($ws.env) {
            foreach ($kv in $ws.env.PSObject.Properties) {
                $val = [string]$kv.Value
                foreach ($ph in $wsPlaceholders.Keys) {
                    $val = $val.Replace('${' + $ph + '}', [string]$wsPlaceholders[$ph])
                }
                $psiWs.EnvironmentVariables[$kv.Name] = $val
            }
        }
        $script:webProcs += [System.Diagnostics.Process]::Start($psiWs)
    } catch {}
}

# P3: give sub-agents more room under concurrent cold-start load, and re-launch
# any that crashed or never started (bounded retries). This startup-phase
# recovery is intentionally separate from the runtime watchdog (observe-only).
# OpenClaw 11.x sub-agents need 45-75s to start listening while all profiles
# boot together. The old 40s "unhealthy" grace killed and relaunched three of
# four healthy-but-booting sub-agents on every start, which roughly doubled
# their boot time. A live process is now only replaced after 150s.
$subAgentMaxRetries = 2
$subAgentStuckSec = 150
$subAgentDeadline = (Get-Date).AddSeconds(180)
while ($pendingSubAgentIds.Count -gt 0 -and (Get-Date) -lt $subAgentDeadline) {
    foreach ($agent in $subAgents) {
        if (-not $pendingSubAgentIds.ContainsKey($agent.id)) { continue }
        $state = $script:subAgentStates[$agent.id]
        if ($state.Process -and (Test-SubAgentHealth $state.Port)) {
            $state.WasDown = $false
            $pendingSubAgentIds.Remove($agent.id)
            $readyCount = $subAgentTotal - $pendingSubAgentIds.Count
            $percent = 65 + [math]::Floor(($readyCount / [math]::Max(1, $subAgentTotal)) * 20)
            Show-LaunchProgress $percent "$($agent.id) ready ($readyCount/$subAgentTotal)..."
            continue
        }
        # Re-launch when the process never started or crashed, or is still not
        # healthy after $subAgentStuckSec — as long as retries remain.
        $processDown = (-not $state.Process) -or $state.Process.HasExited
        $stuckTooLong = ((Get-Date) - $state.LastRestart).TotalSeconds -ge $subAgentStuckSec
        if (($processDown -or $stuckTooLong) -and $state.RetryCount -lt $subAgentMaxRetries) {
            if ($state.Process) { Stop-SubAgentProcessTree $state.Process | Out-Null }
            try {
                $newProc = Start-SubAgentGateway $agent -Background
                if ($newProc) {
                    $state.Process = $newProc
                    $script:subCmdProcs += $newProc
                }
            } catch {}
            $state.RetryCount++
            $state.LastRestart = (Get-Date)
            Show-LaunchProgress 66 "Retrying $($agent.id) ($($state.RetryCount)/$subAgentMaxRetries)..."
        }
    }
    if ($pendingSubAgentIds.Count -gt 0) {
        $readyCount = $subAgentTotal - $pendingSubAgentIds.Count
        Show-LaunchProgress (65 + [math]::Floor(($readyCount / [math]::Max(1, $subAgentTotal)) * 20)) "Waiting for sub-agent health ($readyCount/$subAgentTotal)..."
        Start-Sleep -Milliseconds 500
    }
}
foreach ($agent in $subAgents) {
    if ($pendingSubAgentIds.ContainsKey($agent.id)) {
        Show-LaunchProgress 85 "$($agent.id) did not report ready..."
    }
}

$launchReadinessFailures = (-not $script:mainReady) -or @(
    $script:subAgentStates.Values | Where-Object { $_.WasDown }
).Count -gt 0
if ($launchReadinessFailures) {
    Show-LaunchProgress 100 "$modelCount models, launch completed with readiness failures ($(Elapsed $t0))" -Complete -Warning
} else {
    Show-LaunchProgress 100 "$modelCount models, all gateways RPC-ready ($(Elapsed $t0))" -Complete
}
$script:perfStats["launch"] = (Get-Date) - $t0

# ============================================
# [4/4] Wait for all services, then print them grouped (with retry for Main Gateway)
# ============================================
$t0 = Get-Date
Write-Host "[4/4] Waiting for services..."

# Ports are discovered, not hardcoded: sub-agents come from openclaw.json via
# $script:agentPorts, web UIs from webservers.json. Only the main gateway port is
# fixed, because the gateway itself fixes it.
$allPorts = @(18789)
$portNames = @{ 18789 = "Main Gateway" }
$portUrls = @{ 18789 = "http://127.0.0.1:18789/" }
# Two groups on purpose: a sub-agent port is an RPC endpoint with nothing to open in
# a browser, a web service has a URL. One combined table left the URL column half
# empty and read as if unrelated things belonged together.
$rpcPorts = @()
$uiPorts = @(18789)
foreach ($agent in $subAgents) {
    $port = $script:agentPorts[$agent.id]
    if ($port) {
        $allPorts += $port
        $rpcPorts += $port
        $name = ($agent.id -replace '-agent$', '')
        $portNames[$port] = $name.Substring(0,1).ToUpper() + $name.Substring(1)
    }
}
foreach ($ws in $script:webServers) {
    if ($ws.port) {
        $allPorts += $ws.port
        $uiPorts += $ws.port
        $portNames[$ws.port] = $ws.name
        if ($ws.url) { $portUrls[$ws.port] = $ws.url }
    }
}
# Guard against a port being declared twice (e.g. re-added to the hardcoded list):
# a duplicate would be waited on and printed twice.
$allPorts = @($allPorts | Sort-Object -Unique)
$rpcPorts = @($rpcPorts | Sort-Object -Unique)
$uiPorts = @($uiPorts | Sort-Object -Unique)

$deadline = (Get-Date).AddSeconds(60)
$pendingPorts = [System.Collections.Generic.List[int]]::new()
foreach ($p in $allPorts) { $pendingPorts.Add($p) }
$mainRetries = 0
# Readiness is collected first and printed afterwards. Printing as each port answers
# would interleave the two groups and defeat the alignment; the wait is ~1s in
# practice, so nothing useful is lost. A slow wait still reports itself below.
$portReady = @{}
$waitNotice = (Get-Date).AddSeconds(3)

while ($pendingPorts.Count -gt 0 -and (Get-Date) -lt $deadline) {
    $justReady = @()
    foreach ($port in $pendingPorts) {
        try {
            $tcp = New-Object System.Net.Sockets.TcpClient
            $tcp.Connect("127.0.0.1", $port)
            $tcp.Close()
            $justReady += $port
            $portReady[$port] = $true
        } catch {}
    }
    foreach ($port in $justReady) { $pendingPorts.Remove($port) | Out-Null }

    # Silence is normal here, so say something once the wait becomes long enough to
    # look like a hang, and name the ports still missing.
    if ($pendingPorts.Count -gt 0 -and (Get-Date) -gt $waitNotice) {
        $stillPending = ($pendingPorts | ForEach-Object { $portNames[$_] }) -join ", "
        Write-Host "  still waiting for $($pendingPorts.Count): $stillPending" -ForegroundColor DarkGray
        $waitNotice = (Get-Date).AddSeconds(5)
    }
    
    # Main Gateway crash detection + auto-restart
    if ($pendingPorts.Contains(18789) -and $script:p2.HasExited -and $mainRetries -lt 3) {
        $mainRetries++
        $retryStatus = "Restarting Main Gateway (retry $mainRetries/3)"
        # Include the latest stability error in the same status line when available.
        $stabFile = Get-ChildItem "C:\Users\zhuyulin\.openclaw\logs\stability" -Filter "*.json" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($stabFile) {
            try {
                $stabData = Get-Content $stabFile.FullName -Raw | ConvertFrom-Json
                $errMsg = [string]$stabData.error.message
                if ($errMsg) { $retryStatus += ": " + $errMsg.Substring(0, [Math]::Min(80, $errMsg.Length)) }
            } catch {}
        }
        Write-Host "  [RETRY $mainRetries/3] $retryStatus" -ForegroundColor Yellow
        # Clean locks and restart
        Get-ChildItem "$env:TEMP\openclaw" -Filter "gateway.*.lock" -ErrorAction SilentlyContinue |
            ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Seconds 2
        $script:p2 = Start-MainGateway
    }
    
    if ($pendingPorts.Count -gt 0) { Start-Sleep -Milliseconds 500 }
}

$script:perfStats["wait"] = (Get-Date) - $t0

# Everything has settled: print both groups aligned. Ports missing from $portReady
# render as [FAIL] inside their own group, so a failure keeps its context instead of
# being appended to a separate list.
Write-ServiceTable -Title "Sub-agents (RPC)" -Ports $rpcPorts -Names $portNames -Urls $portUrls -Ready $portReady
Write-ServiceTable -Title "Web services" -Ports $uiPorts -Names $portNames -Urls $portUrls -Ready $portReady

# ============================================
# Warm-up: trigger model-resolution + auth cache population
# This ensures the first user interaction is fast (avoids 14-18s cold start)
if (-not $pendingPorts.Contains(18789)) {
    $warmupProbe = Get-KiroProbeConfig
    if ($warmupProbe) {
        $warmupBody = @{
            model = $warmupProbe.Model
            messages = @(@{ role = "user"; content = "ping" })
            max_tokens = 1
        } | ConvertTo-Json -Depth 4 -Compress
        $warmupHeaders = @{ "Content-Type" = "application/json" }
        if ($warmupProbe.ApiKey) { $warmupHeaders["Authorization"] = "Bearer $($warmupProbe.ApiKey)" }
        # Fire-and-forget via background job (don't block startup)
        Start-Job -ScriptBlock {
            param($uri, $body, $headers)
            try {
                Invoke-RestMethod -Uri $uri -Method POST -Headers $headers -Body $body -TimeoutSec 30 -ErrorAction Stop | Out-Null
            } catch {}
        } -ArgumentList $warmupProbe.Uri, $warmupBody, $warmupHeaders | Out-Null
        Write-Diag "[WARMUP] model cache queued ($($warmupProbe.Model))"
    } else {
        Write-Diag "[WARMUP] skipped: no usable probe model resolved"
    }
}

# P2: model self-check (warn-only) once the main gateway is up.
if (-not $pendingPorts.Contains(18789)) {
    Invoke-ModelSelfCheck
}

# Cron false-success check (report-only): surfaces runs recorded as ok whose reply
# was just an assistant greeting/self-introduction, i.e. the task never actually
# ran (seen after upstream 504 retries). Those runs reset consecutive_errors and
# never trigger failureAlert, so without this they stay invisible.
# Read-only, always exits 0, cannot block startup.
try {
    # This console runs as UTF-8 ([Console]::OutputEncoding above), but a piped
    # Python writes in the locale encoding (GBK here), so Chinese job names came
    # back mojibake. Force Python to emit UTF-8 so both ends agree.
    # Encoding-independent: let Python write UTF-8 straight to a file and read it
    # back as UTF-8. Capturing via the pipe would decode with the console code page
    # (GBK here), which mangled the Chinese cron job names.
    $prevPyEnc = $env:PYTHONIOENCODING
    $env:PYTHONIOENCODING = 'utf-8'
    $cronTmp = Join-Path $env:TEMP "openclaw-cron-check.txt"
    Start-Process -FilePath "python" `
        -ArgumentList "`"D:\Kiro\testopenclaw\check_cron_false_success.py`"", "--hours", "48", "--verbose" `
        -NoNewWindow -Wait -RedirectStandardOutput $cronTmp -RedirectStandardError "$cronTmp.err" `
        -ErrorAction Stop
    if ($null -eq $prevPyEnc) { Remove-Item Env:PYTHONIOENCODING -ErrorAction SilentlyContinue }
    else { $env:PYTHONIOENCODING = $prevPyEnc }
    $cronCheck = if (Test-Path $cronTmp) { [System.IO.File]::ReadAllLines($cronTmp, [System.Text.Encoding]::UTF8) } else { @() }
    Remove-Item $cronTmp, "$cronTmp.err" -Force -ErrorAction SilentlyContinue
    # File only: this is a report about the PAST 48h, not a problem with this
    # startup, so it must not push the service table off screen. Read it with:
    #   Get-Content "$env:USERPROFILE\.openclaw\logs\launcher-startup.log" -Tail 40
    # or re-run the script directly for an up-to-date view.
    if ($cronCheck) { Write-Diag $cronCheck }
} catch {}

# Open browsers - folded into [4/4] rather than carrying its own step number:
# opening tabs is not a phase the operator waits on, and a fifth step made the
# window look like it listed the services twice.
# ============================================
$t0 = Get-Date

try {
    $gwUrl = if ($script:gwToken -and $script:gwToken -ne "no_change") { "http://127.0.0.1:18789/?token=$($script:gwToken)" } else { "http://127.0.0.1:18789/" }
    # 8899/8900 come from webservers.json; hardcoding them here opened duplicate tabs.
    $openUrls = @($gwUrl)
    $openUrls += @($script:webServers | ForEach-Object { $_.url } | Where-Object { $_ })
    $openUrls = @($openUrls | Select-Object -Unique)

    # Open ALL tabs in ONE default-browser invocation (avoids cold-start tab race / blank tabs)
    $browserExe = $null
    try {
        $progId = (Get-ItemProperty "HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice" -ErrorAction Stop).ProgId
        $openCmd = (Get-ItemProperty "Registry::HKEY_CLASSES_ROOT\$progId\shell\open\command" -ErrorAction Stop)."(default)"
        if ($openCmd -match '"([^"]+\.exe)"') { $browserExe = $Matches[1] }
        elseif ($openCmd -match '^\s*([^"\s]+\.exe)') { $browserExe = $Matches[1] }
    } catch {}

    if ($browserExe -and (Test-Path $browserExe)) {
        Start-Process -FilePath $browserExe -ArgumentList $openUrls -ErrorAction SilentlyContinue
    } else {
        # Fallback: open one by one with spacing
        foreach ($u in $openUrls) { cmd /c start "" "$u" 2>$null; Start-Sleep -Milliseconds 800 }
    }
    Write-Host "  Browser: $($openUrls.Count) tab(s) opened ($(Elapsed $t0))" -ForegroundColor DarkGray
} catch {
    Write-Host "  Browser: partial ($(Elapsed $t0))" -ForegroundColor Yellow
}
$script:perfStats["browsers"] = (Get-Date) - $t0

# ============================================
# Summary
# ============================================
$totalSec = [math]::Round(((Get-Date) - $launchStart).TotalSeconds, 1)

Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
if ($pendingPorts.Count -eq 0) {
    Write-Host "  All services running! (${totalSec}s)" -ForegroundColor Green
} else {
    Write-Host "  Startup completed with $($pendingPorts.Count) service failure(s) (${totalSec}s)" -ForegroundColor Yellow
}
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""

function FmtMs($ms) { if ($ms -lt 1000) { "${ms}ms" } else { "$([math]::Round($ms/1000,2))s" } }

Write-Host "  Init:        $(FmtMs ([int]$script:perfStats['init'].TotalMilliseconds))" -ForegroundColor Gray
Write-Host "  Kiro GW:     $(FmtMs ([int]$script:perfStats['kiro'].TotalMilliseconds))" -ForegroundColor Gray
Write-Host "  Launch All:  $(FmtMs ([int]$script:perfStats['launch'].TotalMilliseconds))" -ForegroundColor Gray
Write-Host "  Wait Ready:  $(FmtMs ([int]$script:perfStats['wait'].TotalMilliseconds))" -ForegroundColor Gray
Write-Host "  Browsers:    $(FmtMs ([int]$script:perfStats['browsers'].TotalMilliseconds))" -ForegroundColor Gray
Write-Host ""
# The URLs used to be repeated here. [4/4] already lists every service with its port
# and URL in one aligned table, and having both made the window look like it printed
# the same block twice.
Write-Host "  Press any key to stop all services" -ForegroundColor DarkGray
Write-Host ""

# ============================================
# Watchdog loop
# ============================================
$checkCount = 0
$kiroFailCount = 0
$mainFailCount = 0
$upstreamFailCount = 0
$lastUpstreamOk = $true
$watchdogStartTime = Get-Date
# Baseline for sub-agent status-change reporting. Observe only: the watchdog
# reports transitions but never restarts sub-agents (operator's explicit choice).
$script:subAgentLastUp = @{}
if ($script:subAgentStates) {
    foreach ($sid in @($script:subAgentStates.Keys)) {
        $script:subAgentLastUp[$sid] = -not $script:subAgentStates[$sid].WasDown
    }
}
while ($true) {
    if ([Console]::KeyAvailable) { 
        $null = [Console]::ReadKey($true)
        break 
    }
    
    $checkCount++
    
    # Fast crash detection: check every 2s if Main Gateway process has exited
    if ($script:p2 -and $script:p2.HasExited -and ((Get-Date) - $watchdogStartTime).TotalSeconds -gt 90) {
        $mainFailCount = 99  # Trigger immediate restart
    }
    
    if ($checkCount % 15 -eq 0 -and ((Get-Date) - $watchdogStartTime).TotalSeconds -gt 90) {
        # Check Kiro Gateway (health endpoint, not just TCP)
        $kiroOk = $false
        try {
            $r = Invoke-RestMethod -Uri "http://127.0.0.1:9000/health" -TimeoutSec 3 -ErrorAction Stop
            if ($r.status -eq "healthy") { $kiroOk = $true; $kiroFailCount = 0 }
        } catch {}
        
        if (-not $kiroOk) {
            $kiroFailCount++
            if ($kiroFailCount -ge 2) {
                Write-Host ""
                Write-Host "  ┌─────────────────────────────────────────────────" -ForegroundColor DarkYellow
                Write-Host "  │ " -NoNewline -ForegroundColor DarkYellow
                Write-Host "[$(Get-Date -Format 'HH:mm:ss')] " -NoNewline -ForegroundColor Gray
                Write-Host "KIRO GATEWAY " -NoNewline -ForegroundColor Yellow
                Write-Host "DOWN ($kiroFailCount failures)" -ForegroundColor White
                Write-Host "  │ " -NoNewline -ForegroundColor DarkYellow
                Write-Host "[1/3] Stopping old process..." -NoNewline -ForegroundColor Yellow
                if ($script:p1 -and !$script:p1.HasExited) { $script:p1.Kill(); Start-Sleep -Milliseconds 1000 }
                Write-Host " done" -ForegroundColor DarkGray
                Write-Host "  │ " -NoNewline -ForegroundColor DarkYellow
                Write-Host "[2/3] Starting new instance..." -NoNewline -ForegroundColor Yellow
                $psi1r = New-Object System.Diagnostics.ProcessStartInfo
                $psi1r.FileName = "python"; $psi1r.Arguments = "main.py --host 127.0.0.1 --port 9000"
                $psi1r.WorkingDirectory = "D:\Kiro\testopenclaw\kiro-gateway"
                $psi1r.UseShellExecute = $false; $psi1r.CreateNoWindow = $true
                $script:p1 = [System.Diagnostics.Process]::Start($psi1r)
                Write-Host " pid=$($script:p1.Id)" -ForegroundColor DarkGray
                Write-Host "  │ " -NoNewline -ForegroundColor DarkYellow
                Write-Host "[3/3] Waiting for health..." -NoNewline -ForegroundColor Yellow
                if (Wait-ForHealth "http://127.0.0.1:9000/health" 30) {
                    Write-Host " OK" -ForegroundColor Green
                    Write-Host "  │ " -NoNewline -ForegroundColor DarkYellow
                    Write-Host "[$(Get-Date -Format 'HH:mm:ss')] Recovered" -ForegroundColor Green
                    $kiroFailCount = 0
                } else {
                    Write-Host " FAILED" -ForegroundColor Red
                    Write-Host "  │ " -NoNewline -ForegroundColor DarkYellow
                    Write-Host "[$(Get-Date -Format 'HH:mm:ss')] Restart failed!" -ForegroundColor Red
                }
                Write-Host "  └─────────────────────────────────────────────────" -ForegroundColor DarkYellow
                Write-Host ""
            }
        }
        
        # Check real Kiro API upstream less frequently than local health checks.
        # A healthy local gateway is never restarted solely because an upstream request failed.
        if ($kiroOk -and $checkCount % 150 -eq 0) {
            $probe = Get-KiroProbeConfig
            if ($probe) {
                try {
                    $body = @{
                        model = $probe.Model
                        messages = @(@{ role = "user"; content = "ping" })
                        max_tokens = 1
                    } | ConvertTo-Json -Depth 4 -Compress
                    $headers = @{ "Content-Type" = "application/json" }
                    if ($probe.ApiKey) { $headers["Authorization"] = "Bearer $($probe.ApiKey)" }
                    Invoke-RestMethod -Uri $probe.Uri -Method POST -Headers $headers -Body $body -TimeoutSec 30 -ErrorAction Stop | Out-Null
                    $upstreamFailCount = 0
                    if (-not $lastUpstreamOk) {
                        Write-Host "  ┌─────────────────────────────────────────────────" -ForegroundColor Green
                        Write-Host "  │ [$(Get-Date -Format 'HH:mm:ss')] Kiro API recovered ($($probe.Model))" -ForegroundColor Green
                        Write-Host "  └─────────────────────────────────────────────────" -ForegroundColor Green
                        Write-Host ""
                    }
                    $lastUpstreamOk = $true
                } catch {
                    $probeError = $_
                    $statusCode = 0
                    try {
                        if ($probeError.Exception.Response) {
                            $statusCode = [int]$probeError.Exception.Response.StatusCode
                        }
                    } catch {}

                    $isConnectivityFailure = ($statusCode -eq 0 -or $statusCode -ge 500)
                    if ($isConnectivityFailure) { $upstreamFailCount++ } else { $upstreamFailCount = 0 }

                    if ($statusCode -eq 400) {
                        $failureType = "REQUEST/MODEL INVALID"
                    } elseif ($statusCode -eq 401 -or $statusCode -eq 403) {
                        $failureType = "AUTHENTICATION FAILED"
                    } elseif ($statusCode -eq 429) {
                        $failureType = "RATE LIMITED"
                    } elseif ($statusCode -ge 500) {
                        $failureType = "UPSTREAM HTTP $statusCode"
                    } elseif ($statusCode -gt 0) {
                        $failureType = "HTTP $statusCode"
                    } else {
                        $failureType = "NETWORK/TIMEOUT"
                    }

                    $detail = [string]$probeError.Exception.Message
                    if ($detail.Length -gt 140) { $detail = $detail.Substring(0, 140) + "..." }
                    Write-Host ""
                    Write-Host "  ┌─────────────────────────────────────────────────" -ForegroundColor DarkYellow
                    Write-Host "  │ [$(Get-Date -Format 'HH:mm:ss')] KIRO API: $failureType" -ForegroundColor Yellow
                    Write-Host "  │ Model: $($probe.Model)" -ForegroundColor Gray
                    Write-Host "  │ $detail" -ForegroundColor DarkGray
                    if ($statusCode -eq 401 -or $statusCode -eq 403) {
                        Write-Host "  │ Gateway internal token refresh remains active; healthy process not restarted." -ForegroundColor Magenta
                    } elseif ($isConnectivityFailure) {
                        Write-Host "  │ Upstream failure count: $upstreamFailCount; healthy local gateway not restarted." -ForegroundColor Gray
                    }
                    Write-Host "  └─────────────────────────────────────────────────" -ForegroundColor DarkYellow
                    Write-Host ""
                    $lastUpstreamOk = $false
                }
            }
        }
        
        # Check Main Gateway (only restart if process actually crashed, not just busy)
        $mainOk = $false
        if ($script:p2 -and $script:p2.HasExited) {
            # Process actually crashed - definitely need restart
            $mainFailCount = 99
        } else {
            # Process running - check TCP with longer timeout
            try { 
                $tcp = New-Object System.Net.Sockets.TcpClient
                $tcp.Connect("127.0.0.1", 18789)
                $tcp.Close()
                $mainOk = $true
                $mainFailCount = 0
            } catch {
                $mainFailCount++
            }
        }
        
        if (-not $mainOk -and $mainFailCount -ge 5) {
            Write-Host ""
            Write-Host "  ┌─────────────────────────────────────────────────" -ForegroundColor Red
            Write-Host "  │ " -NoNewline -ForegroundColor Red
            Write-Host "[$(Get-Date -Format 'HH:mm:ss')] " -NoNewline -ForegroundColor Gray
            Write-Host "MAIN GATEWAY " -NoNewline -ForegroundColor Red
            Write-Host "DOWN ($mainFailCount failures)" -ForegroundColor White
            Write-Host "  │ " -NoNewline -ForegroundColor Red
            Write-Host "[1/4] Stopping old process..." -NoNewline -ForegroundColor Red
            if ($script:p2 -and !$script:p2.HasExited) { $script:p2.Kill(); Start-Sleep -Milliseconds 500 }
            Write-Host " done" -ForegroundColor DarkGray
            Write-Host "  │ " -NoNewline -ForegroundColor Red
            Write-Host "[2/4] Cleaning locks..." -NoNewline -ForegroundColor Red
            $lockDir = "$env:TEMP\openclaw"
            if (Test-Path $lockDir) {
                Get-ChildItem $lockDir -Filter "gateway.*.lock" -ErrorAction SilentlyContinue |
                    ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }
            }
            Write-Host " done" -ForegroundColor DarkGray
            Write-Host "  │ " -NoNewline -ForegroundColor Red
            Write-Host "[3/4] Starting new instance..." -NoNewline -ForegroundColor Red
            $script:p2 = Start-MainGateway
            Write-Host " pid=$($script:p2.Id)" -ForegroundColor DarkGray
            Write-Host "  │ " -NoNewline -ForegroundColor Red
            Write-Host "[4/4] Waiting for core RPC readiness..." -NoNewline -ForegroundColor Red
            if (Wait-ForOpenClawReady "" 90 $false) {
                Write-Host " OK" -ForegroundColor Green
                Write-Host "  │ " -NoNewline -ForegroundColor Red
                Write-Host "[$(Get-Date -Format 'HH:mm:ss')] Recovered" -ForegroundColor Green
                $mainFailCount = 0
                if ($script:gwToken -and $script:gwToken -ne "no_change") { 
                    cmd /c start "" "http://127.0.0.1:18789/?token=$($script:gwToken)" 2>$null
                }
            } else { 
                Write-Host " FAILED" -ForegroundColor Red
                Write-Host "  │ " -NoNewline -ForegroundColor Red
                Write-Host "[$(Get-Date -Format 'HH:mm:ss')] Restart failed!" -ForegroundColor Red
            }
            Write-Host "  └─────────────────────────────────────────────────" -ForegroundColor Red
            Write-Host ""
        }

        # Sub-agent auto-restart is intentionally not performed here. Sub-agent
        # state is still tracked so Cleanup can stop those processes on exit,
        # but a stopped sub-agent is left stopped until the launcher is rerun.

    }
    
    # Main Gateway crash restart (also triggered by fast crash detection outside the 30s check)
    if ($mainFailCount -ge 5 -and ($checkCount % 15 -ne 0)) {
        Write-Host ""
        Write-Host "  ┌─────────────────────────────────────────────────" -ForegroundColor Red
        Write-Host "  │ " -NoNewline -ForegroundColor Red
        Write-Host "[$(Get-Date -Format 'HH:mm:ss')] " -NoNewline -ForegroundColor Gray
        Write-Host "MAIN GATEWAY " -NoNewline -ForegroundColor Red
        Write-Host "CRASHED (fast detect)" -ForegroundColor White
        Write-Host "  │ " -NoNewline -ForegroundColor Red
        Write-Host "[1/3] Cleaning locks..." -NoNewline -ForegroundColor Red
        $lockDir = "$env:TEMP\openclaw"
        if (Test-Path $lockDir) {
            Get-ChildItem $lockDir -Filter "gateway.*.lock" -ErrorAction SilentlyContinue |
                ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }
        }
        Write-Host " done" -ForegroundColor DarkGray
        Write-Host "  │ " -NoNewline -ForegroundColor Red
        Write-Host "[2/3] Starting new instance..." -NoNewline -ForegroundColor Red
        $script:p2 = Start-MainGateway
        Write-Host " pid=$($script:p2.Id)" -ForegroundColor DarkGray
        Write-Host "  │ " -NoNewline -ForegroundColor Red
        Write-Host "[3/3] Waiting for core RPC readiness..." -NoNewline -ForegroundColor Red
        if (Wait-ForOpenClawReady "" 90 $false) {
            Write-Host " OK" -ForegroundColor Green
            Write-Host "  │ " -NoNewline -ForegroundColor Red
            Write-Host "[$(Get-Date -Format 'HH:mm:ss')] Recovered" -ForegroundColor Green
            $mainFailCount = 0
            if ($script:gwToken -and $script:gwToken -ne "no_change") { 
                cmd /c start "" "http://127.0.0.1:18789/?token=$($script:gwToken)" 2>$null
            }
        } else { 
            Write-Host " FAILED" -ForegroundColor Red
            Write-Host "  │ " -NoNewline -ForegroundColor Red
            Write-Host "[$(Get-Date -Format 'HH:mm:ss')] Restart failed!" -ForegroundColor Red
        }
        Write-Host "  └─────────────────────────────────────────────────" -ForegroundColor Red
        Write-Host ""
    }
    
    # Sub-agent status-change reporting (observe only; never auto-restart).
    # Same 30s cadence as the Kiro/main checks. Prints only on transitions so a
    # manually stopped sub-agent reports DOWN once and then stays quiet.
    if ($checkCount % 15 -eq 0 -and ((Get-Date) - $watchdogStartTime).TotalSeconds -gt 90 -and $script:subAgentStates) {
        foreach ($sid in @($script:subAgentStates.Keys)) {
            $sstate = $script:subAgentStates[$sid]
            if (-not $sstate.Port) { continue }
            $up = Test-SubAgentHealth $sstate.Port
            if (-not $script:subAgentLastUp.ContainsKey($sid)) {
                $script:subAgentLastUp[$sid] = $up
            } elseif ($script:subAgentLastUp[$sid] -ne $up) {
                $script:subAgentLastUp[$sid] = $up
                if ($up) {
                    Write-Host "  [$(Get-Date -Format 'HH:mm:ss')] SUB-AGENT $sid (:$($sstate.Port)) UP" -ForegroundColor Green
                } else {
                    Write-Host "  [$(Get-Date -Format 'HH:mm:ss')] SUB-AGENT $sid (:$($sstate.Port)) DOWN (observe-only, no restart)" -ForegroundColor Yellow
                }
            }
        }
    }

    Start-Sleep 2
}

Cleanup
$global:LASTEXITCODE = 0
exit 0



param([string]$Repository)
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('t3-repin-synthetic-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
try {
    $config = Join-Path $root 'deploy-config.json'
    $original = @{releaseRoot=$root;artifactRoot=$root;node='synthetic';supervisorScript='old'} | ConvertTo-Json
    [IO.File]::WriteAllText($config,$original)
    [IO.File]::WriteAllText((Join-Path $root 'state.json'),(@{current='synthetic-current';pending=$null} | ConvertTo-Json))
    . (Join-Path $Repository 'scripts/t3-repin-control.ps1') -Config $config
    function Invoke-GitText { return '' }
    function Get-ScheduledTask { return @{State=$script:syncState} }
    function Get-ScheduledTaskInfo { return @{NextRunTime=$script:nextSync} }
    function Export-ScheduledTask { return '<Task>synthetic</Task>' }
    function Test-T3Idle { $script:idleChecked=$true }
    function Copy-T3ControlScripts { return (Join-Path $root 'new-control') }
    function Stop-ScheduledTask { $script:stops++ }
    function Wait-T3Ports { param([bool]$Up) }
    function Restart-T3Tasks {
        $script:starts++
        if ($script:starts -eq 1) { throw 'synthetic startup failure' }
        if ($script:starts -eq 2 -and [IO.File]::ReadAllText($config) -ne $original) { throw 'Old config was not restored' }
    }
    function Test-T3Owners { $script:ownersChecked=$true }
    function synthetic { $global:LASTEXITCODE=0 }
    $DryRun=$true
    Invoke-Repin
    if (-not $idleChecked -or $stops -or $starts -or (Get-ChildItem $root -Directory).Count) { throw 'Dry run mutated state or missed idle check' }
    $autoDeploy = Join-Path $root 'auto-deploy-enabled'
    [IO.File]::WriteAllText($autoDeploy, 'existing opt-in')
    $script:syncState = 'Running'
    try { Invoke-Repin; throw 'Expected active nightly refusal' } catch {
        if ($_.Exception.Message -notlike '*clear window*') { throw }
    }
    $script:syncState = 'Ready'
    $script:nextSync = (Get-Date).AddMinutes(5)
    try { Invoke-Repin; throw 'Expected imminent nightly refusal' } catch {
        if ($_.Exception.Message -notlike '*clear window*') { throw }
    }
    $script:nextSync = (Get-Date).AddHours(1)
    $DryRun=$false
    try { Invoke-Repin; throw 'Expected startup failure' } catch {
        if ($_.Exception.Message -notlike '*old config restored and T3 restarted*') { throw }
    }
    if ($starts -ne 2 -or $stops -ne 4) { throw 'Restore did not restart both tasks' }
    $backups = @(Get-ChildItem $root -Directory)
    if ($backups.Count -ne 1) { throw 'Backup missing' }
    foreach ($name in @('deploy-config.json','T3 Code Native Supervisor.xml','T3 Code Native Web Supervisor.xml')) {
        if (-not (Test-Path -LiteralPath (Join-Path $backups[0].FullName $name))) { throw "Missing backup $name" }
    }
    Invoke-Repin
    if (-not $ownersChecked -or $settings.supervisorScript -eq 'old') { throw 'Successful re-pin was not verified' }
    if ([IO.File]::ReadAllText($autoDeploy) -ne 'existing opt-in') { throw 'Re-pin changed automatic deployment opt-in' }
    [IO.File]::WriteAllText((Join-Path $root 'state.json'),'{"current":"synthetic-current","pending":{"id":"test"}}')
    try { Invoke-Repin; throw 'Expected pending refusal' } catch {
        if ($_.Exception.Message -notlike '*Resolve pending deployment*') { throw }
    }
    Write-Output 'PASS: dry run, idle check, nightly-window refusal, unchanged opt-in, backups, failed-start restore, both restarts, pending refusal'

    # Real restart and readiness wait, with scripted HTTP answers and a synthetic clock.
    Remove-Item -LiteralPath $autoDeploy
    [IO.File]::WriteAllText((Join-Path $root 'state.json'),(@{current='synthetic-current';pending=$null} | ConvertTo-Json))
    [IO.File]::WriteAllText($config,(@{releaseRoot=$root;artifactRoot=$root;node='synthetic';supervisorScript='old';healthUrls=@('synthetic:3774','synthetic:6803','synthetic:9445')} | ConvertTo-Json))
    . (Join-Path $Repository 'scripts/t3-repin-control.ps1') -Config $config
    function Invoke-GitText { return '' }
    function Get-ScheduledTask { return @{State='Ready'} }
    function Export-ScheduledTask { return '<Task>synthetic</Task>' }
    function Test-T3Idle {}
    function Copy-T3ControlScripts { return (Join-Path $root 'new-control') }
    function Stop-ScheduledTask {}
    function Start-ScheduledTask { $script:taskStarts++ }
    function Wait-T3Ports { param([bool]$Up) }
    function Test-T3Owners { $script:ownersChecked=$true }
    function Get-T3Clock { $script:now }
    function Start-Sleep { param([int]$Seconds) $script:now = $script:now.AddSeconds($Seconds); $script:sleeps++ }
    function Invoke-WebRequest {
        param([string]$Uri, [switch]$UseBasicParsing, [int]$TimeoutSec)
        $status = & $script:respond
        if ($status -eq 200) { return [pscustomobject]@{StatusCode=200} }
        $failure = New-Object Net.WebException "synthetic HTTP $status"
        if ($status) { $failure | Add-Member -NotePropertyName Response -NotePropertyValue ([pscustomobject]@{StatusCode=$status}) -Force }
        throw $failure
    }
    function Invoke-HealthCase([scriptblock]$Respond) {
        $script:respond = $Respond
        $script:now = [DateTime]::new(2026,12,7,0,0,0,[DateTimeKind]::Utc)
        $script:sleeps = 0
        $script:taskStarts = 0
        $script:ownersChecked = $false
        $script:settings.supervisorScript = 'old'
        $script:before = @{releaseRoot=$root;artifactRoot=$root;node='synthetic';supervisorScript='old';healthUrls=@('synthetic:3774','synthetic:6803','synthetic:9445')} | ConvertTo-Json
        [IO.File]::WriteAllText($config, $script:before)
        try { Invoke-Repin | Out-Null; return $null } catch { return $_.Exception.Message }
    }
    $restored = { [IO.File]::ReadAllText($config) -eq $script:before }

    $failure = Invoke-HealthCase { 200 }
    if ($failure -or $sleeps -ne 0 -or $taskStarts -ne 2 -or -not $ownersChecked) { throw "Ready-first re-pin failed: $failure" }

    $answers = [Collections.Generic.Queue[int]]::new([int[]]@(503, 0, 503))
    $failure = Invoke-HealthCase { if ($answers.Count) { $answers.Dequeue() } else { 200 } }
    if ($failure -or $sleeps -ne 3 -or -not $ownersChecked -or (& $restored)) { throw "503-then-ready re-pin rolled back: $failure" }

    $failure = Invoke-HealthCase { if (& $restored) { 200 } else { 503 } }
    if ($failure -notlike '*old config restored and T3 restarted*' -or $failure -notlike '*not ready within 300 s (last HTTP 503)*') { throw "503 past the bound did not roll back: $failure" }
    if (-not (& $restored) -or $taskStarts -ne 4 -or $sleeps -ne 150 -or $ownersChecked) { throw 'Bounded 503 rollback did not restore and restart once' }

    $failure = Invoke-HealthCase { if (& $restored) { 200 } else { 500 } }
    if ($failure -notlike '*old config restored and T3 restarted*' -or $failure -notlike '*(HTTP 500)*') { throw "Hard failure did not roll back: $failure" }
    if (-not (& $restored) -or $sleeps -ne 0 -or $taskStarts -ne 4) { throw 'Hard failure waited or skipped the restore restart' }
    Write-Output 'PASS: ready first try, 503 and refused then ready, 503 until the 300 s bound rolls back, HTTP 500 rolls back at once'
} finally {
    $resolved = [IO.Path]::GetFullPath($root)
    if (-not $resolved.StartsWith([IO.Path]::GetTempPath()) -or (Split-Path $resolved -Leaf) -notlike 't3-repin-synthetic-*') { throw 'Unsafe fixture cleanup path' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}

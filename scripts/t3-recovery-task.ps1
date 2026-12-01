[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Check','Stop','Offline','Start','Request','Register','Run')][string]$Operation,
    [Parameter(Mandatory)][string]$Config,
    [string]$Control,
    [string]$Registration
)
$ErrorActionPreference = 'Stop'
$Config = [IO.Path]::GetFullPath($Config)
$settings = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
$name = 'T3 Code Release Recovery'
$names = @('T3 Code Native Supervisor', 'T3 Code Native Web Supervisor')
if (-not $Control) { $Control = Split-Path $settings.supervisorScript }
$powershell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$expected = '--headless "{0}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{1}" -Operation Run -Config "{2}"' -f $powershell,(Join-Path $Control 't3-recovery-task.ps1'),$Config
$exe = "$env:SystemRoot\System32\conhost.exe"
$proofPath = Join-Path $settings.releaseRoot 'recovery-ready.json'
function ConvertTo-RecoverySid([string]$Account) {
    if ($Account -match '^S-1-') { return [Security.Principal.SecurityIdentifier]::new($Account).Value }
    [Security.Principal.NTAccount]::new($Account).Translate([Security.Principal.SecurityIdentifier]).Value
}
function Get-RecoveryUser {
    $ownerTasks = @($names | ForEach-Object { Get-ScheduledTask -TaskName $_ -TaskPath '\' })
    $accounts = @($ownerTasks | ForEach-Object { ConvertTo-RecoverySid $_.Principal.UserId } | Select-Object -Unique)
    if ($accounts.Count -ne 1 -or -not $accounts[0] -or @($ownerTasks | Where-Object { $_.Principal.RunLevel -ne 'Highest' }).Count) {
        throw 'Recovery requires two elevated supervisors running as the same user'
    }
    if (@($ownerTasks | Where-Object { $_.Principal.LogonType -notin 'S4U','Password','ServiceAccount' }).Count) {
        throw 'Both supervisor tasks must be able to restart while their user is logged off'
    }
    $accounts[0]
}
function Test-RecoveryProof([string]$Id,[string]$Sid) {
    if (-not (Test-Path -LiteralPath $proofPath -PathType Leaf)) { return $false }
    $proof = Get-Content -LiteralPath $proofPath -Raw | ConvertFrom-Json
    $proof.registration -eq $Id -and $proof.userSid -eq $Sid
}
try {
    if ($Operation -eq 'Run') {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = [Security.Principal.WindowsPrincipal]::new($identity)
        if ($Registration -notmatch '^[a-f0-9]{32}$' -or
            -not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
            [Diagnostics.Process]::GetCurrentProcess().SessionId -ne 0) {
            throw 'Recovery requires an elevated, noninteractive scheduler token'
        }
        & $settings.node (Join-Path $PSScriptRoot 't3-deploy.mjs') recover $Config
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        if (-not (Test-RecoveryProof $Registration $identity.User.Value)) {
            $temp = "$proofPath.$Registration.tmp"
            try {
                [IO.File]::WriteAllText($temp, (@{registration=$Registration;userSid=$identity.User.Value} | ConvertTo-Json -Compress))
                if ([IO.File]::Exists($proofPath)) { [IO.File]::Replace($temp, $proofPath, [NullString]::Value) }
                else { [IO.File]::Move($temp, $proofPath) }
            } finally { [IO.File]::Delete($temp) }
        }
        exit 0
    }
    if ($Operation -eq 'Register') {
        $existing = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
        if ($existing) {
            if ($existing.Actions.Count -ne 1 -or $existing.Actions.Execute -ne $exe -or
                ($existing.Actions.Arguments -notmatch (' -Operation Run -Config "' + [regex]::Escape($Config) + '" -Registration [a-f0-9]{32}$') -and
                 -not $existing.Actions.Arguments.EndsWith((' recover "' + $Config + '"'), [StringComparison]::OrdinalIgnoreCase))) {
                throw "Existing recovery task belongs to another installation"
            }
            if ($existing.State -eq 'Running') { throw "Recovery task is running. Retry re-pin after it exits" }
        }
        $supervisor = Get-ScheduledTask -TaskName $names[0] -TaskPath '\'
        $cadence = $supervisor.Triggers | ForEach-Object { $_.Repetition.Interval } | Where-Object { $_ } | Select-Object -First 1
        if (-not $cadence) { throw 'Server supervisor has no repeating trigger to match' }
        $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval ([Xml.XmlConvert]::ToTimeSpan($cadence))
        $boot = New-ScheduledTaskTrigger -AtStartup
        $principal = New-ScheduledTaskPrincipal -UserId (Get-RecoveryUser) -LogonType S4U -RunLevel Highest
        $registrationId = [Guid]::NewGuid().ToString('N')
        $action = New-ScheduledTaskAction -Execute $exe -Argument "$expected -Registration $registrationId" -WorkingDirectory $Control
        $options = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
        Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Trigger @($trigger,$boot) -Principal $principal -Settings $options -Force:([bool]$existing) | Out-Null
        return
    }
    if ($Operation -in 'Check','Request') {
        $recovery = Get-ScheduledTask -TaskName $name -TaskPath '\'
        $userSid = Get-RecoveryUser
        if ($recovery.State -notin 'Ready','Running' -or $recovery.Actions.Count -ne 1 -or
            $recovery.Actions.Execute -ne $exe -or
            $recovery.Actions.Arguments -notmatch ('^' + [regex]::Escape($expected) + ' -Registration ([a-f0-9]{32})$') -or
            $recovery.Principal.LogonType -ne 'S4U' -or $recovery.Principal.RunLevel -ne 'Highest' -or
            $recovery.Settings.MultipleInstances -ne 'IgnoreNew' -or
            -not ($recovery.Triggers | Where-Object { $_.Enabled -and $_.Repetition.Interval -and -not $_.Repetition.Duration }) -or
            -not ($recovery.Triggers | Where-Object { $_.Enabled -and $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger' })) {
            throw 'Re-pin T3 controls and verify the release recovery task before switching releases'
        }
        $registrationId = $Matches[1]
        if ((ConvertTo-RecoverySid $recovery.Principal.UserId) -ne $userSid -or
            ($Operation -eq 'Check' -and -not (Test-RecoveryProof $registrationId $userSid))) {
            throw 'The current recovery registration has no successful proof from its scheduler token'
        }
        if ($Operation -eq 'Request' -and $recovery.State -ne 'Running') {
            Start-ScheduledTask -TaskName $name -TaskPath '\'
        }
        return
    }

    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $folder = $scheduler.GetFolder('\')
    $owners = @($names | ForEach-Object { $folder.GetTask($_) })
    switch ($Operation) {
        'Stop' {
            foreach ($owner in $owners) { $owner.Enabled = $false }
            foreach ($owner in $owners) {
                try { $owner.Stop(0) }
                catch {
                    # SCHED_E_TASK_NOT_RUNNING can follow a previous interrupted recovery.
                    if ($_.Exception.GetBaseException().HResult -ne [int]0x8004130B) { throw }
                }
            }
        }
        'Offline' {
            foreach ($owner in $owners) {
                if ($owner.Enabled -or $owner.GetInstances(0).Count -ne 0) { return }
            }
            foreach ($port in @(3774,6803)) {
                $client = New-Object Net.Sockets.TcpClient
                try {
                    try { $client.Connect('127.0.0.1', $port) }
                    catch [Net.Sockets.SocketException] {
                        if ($_.Exception.GetBaseException().SocketErrorCode -ne 'ConnectionRefused') { throw }
                    }
                    if ($client.Connected) { return }
                } finally { $client.Dispose() }
            }
            Write-Output 'offline'
        }
        'Start' {
            foreach ($owner in $owners) { if (-not $owner.Enabled) { $owner.Enabled = $true } }
            foreach ($owner in $owners) {
                if ($owner.GetInstances(0).Count -eq 0) { [void]$owner.Run($null) }
            }
        }
    }
} catch {
    # The Node caller captures stdout for the recovery receipt.
    Write-Output $_.Exception.Message
    throw
}

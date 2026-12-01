[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Check','Stop','Offline','Start','Request','Register')][string]$Operation,
    [Parameter(Mandatory)][string]$Config,
    [string]$Control
)
$ErrorActionPreference = 'Stop'
$Config = [IO.Path]::GetFullPath($Config)
$settings = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
$name = 'T3 Code Release Recovery'
$names = @('T3 Code Native Supervisor', 'T3 Code Native Web Supervisor')
if (-not $Control) { $Control = Split-Path $settings.supervisorScript }
$expected = '--headless "{0}" "{1}" recover "{2}"' -f $settings.node,(Join-Path $Control 't3-deploy.mjs'),$Config
$exe = "$env:SystemRoot\System32\conhost.exe"
try {
    if ($Operation -eq 'Register') {
        $existing = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
        if ($existing) {
            if ($existing.Actions.Count -ne 1 -or $existing.Actions.Execute -ne $exe -or
                $existing.Actions.Arguments -notlike ('* recover "' + $Config + '"')) {
                throw "Existing recovery task belongs to another installation"
            }
            if ($existing.State -eq 'Running') { throw "Recovery task is running. Retry re-pin after it exits" }
        }
        $supervisor = Get-ScheduledTask -TaskName $names[0] -TaskPath '\'
        $cadence = $supervisor.Triggers | ForEach-Object { $_.Repetition.Interval } | Where-Object { $_ } | Select-Object -First 1
        if (-not $cadence) { throw 'Server supervisor has no repeating trigger to match' }
        $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval ([Xml.XmlConvert]::ToTimeSpan($cadence))
        $action = New-ScheduledTaskAction -Execute $exe -Argument $expected -WorkingDirectory $Control
        $options = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
        Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Trigger $trigger -Principal $supervisor.Principal -Settings $options -Force:([bool]$existing) | Out-Null
        return
    }
    if ($Operation -in 'Check','Request') {
        $recovery = Get-ScheduledTask -TaskName $name -TaskPath '\'
        if ($recovery.State -notin 'Ready','Running' -or $recovery.Actions.Count -ne 1 -or
            $recovery.Actions.Execute -ne $exe -or $recovery.Actions.Arguments -ne $expected -or
            -not ($recovery.Triggers | Where-Object { $_.Enabled -and $_.Repetition.Interval -and -not $_.Repetition.Duration })) {
            throw 'Re-pin T3 controls and verify the release recovery task before switching releases'
        }
        if ($Operation -eq 'Check' -and (Get-ScheduledTaskInfo -TaskName $name -TaskPath '\').LastTaskResult -ne 0) {
            throw 'The release recovery task has not completed successfully'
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
                if ($owner.Enabled -or $owner.State -eq 4) { return }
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
                if ($owner.State -ne 4) { [void]$owner.Run($null) }
            }
        }
    }
} catch {
    # The Node caller captures stdout for the recovery receipt.
    Write-Output $_.Exception.Message
    throw
}

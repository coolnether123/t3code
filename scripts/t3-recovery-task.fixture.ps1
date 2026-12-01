param([Parameter(Mandatory)][string]$Repository)
$ErrorActionPreference = 'Stop'
Import-Module ScheduledTasks
$root = Join-Path ([IO.Path]::GetTempPath()) ('t3-recovery-task-synthetic-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($root)
try {
    $config = Join-Path $root 'config[fixture].json'
    $control = Join-Path $root 'control'
    [IO.File]::WriteAllText($config, (@{releaseRoot=$root;supervisorScript=(Join-Path $control 't3-supervisor.mjs')} | ConvertTo-Json))
    $program = Join-Path $Repository 'scripts/t3-recovery-task.ps1'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $owner = @{
        Principal=@{UserId=$sid;RunLevel='Highest';LogonType='Interactive'}
        Triggers=@(New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval ([TimeSpan]::FromMinutes(1)))
    }
    $mock = @{}
    function Get-ScheduledTask($TaskName,$TaskPath) {
        if ($TaskName -eq 'T3 Code Release Recovery') { return $mock.recovery }
        return $owner
    }
    function Register-ScheduledTask($TaskName,$TaskPath,$Action,$Trigger,$Principal,$Settings,[switch]$Force) {
        $mock.recovery = @{State='Ready';Actions=@($Action);Triggers=$Trigger;Principal=$Principal;Settings=$Settings}
    }
    function Start-ScheduledTask($TaskName,$TaskPath) { $mock.requested = $TaskName }
    try {
        & $program -Operation Register -Config $config | Out-Null
        throw 'Registration accepted supervisors that cannot run after logout'
    } catch {
        if ($_.Exception.Message -notlike '*while their user is logged off*') { throw }
    }
    $owner.Principal.LogonType = 'S4U'
    & $program -Operation Register -Config $config
    $recovery = $mock.recovery
    if ($recovery.Principal.LogonType -ne 'S4U' -or $recovery.Principal.RunLevel -ne 'Highest' -or
        $recovery.Actions[0].Execute -notlike '*\conhost.exe' -or
        $recovery.Actions[0].Arguments -notlike '--headless *') {
        throw ('Wrong recovery definition: {0} {1} {2} {3}' -f $recovery.Principal.LogonType,$recovery.Principal.RunLevel,$recovery.Actions[0].Execute,$recovery.Actions[0].Arguments)
    }
    & $program -Operation Request -Config $config
    if ($mock.requested -ne 'T3 Code Release Recovery') { throw 'Wrong task requested' }
    try {
        & $program -Operation Check -Config $config | Out-Null
        throw 'Check passed without a scheduled process receipt'
    } catch {
        if ($_.Exception.Message -notlike '*no successful proof*') { throw }
    }
    $id = [regex]::Match($recovery.Actions[0].Arguments, '-Registration ([a-f0-9]{32})$').Groups[1].Value
    [IO.File]::WriteAllText((Join-Path $root 'recovery-ready.json'), (@{registration=$id;userSid=$sid} | ConvertTo-Json))
    & $program -Operation Check -Config $config
    & $program -Operation Register -Config $config
    try {
        & $program -Operation Check -Config $config | Out-Null
        throw 'Re-registration reused the previous success receipt'
    } catch {
        if ($_.Exception.Message -notlike '*no successful proof*') { throw }
    }
    Write-Output 'PASS: registration definition, headless S4U principal, manual request and proof bound to registration'
} finally {
    $resolved = [IO.Path]::GetFullPath($root)
    if (-not $resolved.StartsWith([IO.Path]::GetTempPath()) -or (Split-Path $resolved -Leaf) -notlike 't3-recovery-task-synthetic-*') { throw 'Unsafe fixture cleanup path' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}

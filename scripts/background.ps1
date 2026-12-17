param([Parameter(Mandatory)][string]$Node)
$ErrorActionPreference = 'Stop'
trap { [Console]::Error.WriteLine($_.ScriptStackTrace); throw $_ }
$app = [IO.Path]::GetDirectoryName($PSScriptRoot)
$base = [IO.Path]::GetDirectoryName($app)
$logs = Join-Path $base 'logs'
$stop = Join-Path $base 'stop.flag'
$state = Join-Path $base 'worker.pid'
$guard = Join-Path $base 'worker.lock'
$env:CTB_VOICE_DIR = Join-Path $base '.voice'
$env:CTB_STOP_FILE = $stop
$pythonFile = Join-Path $env:CTB_VOICE_DIR 'python.txt'
if (Test-Path -LiteralPath $pythonFile) { $env:CTB_PYTHON = [IO.File]::ReadAllText($pythonFile) }
if (!(Get-Command codex.exe -ErrorAction SilentlyContinue)) {
    $cli = Get-ChildItem "$env:LOCALAPPDATA\OpenAI\Codex\bin\*\codex.exe" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($cli) { $env:Path = $cli.DirectoryName + ';' + $env:Path }
}
try { $lock = [IO.File]::Open($guard,'OpenOrCreate','ReadWrite','None') }
catch [IO.IOException] { exit 0 }
function Write-WorkerEvent($Message) {
    Add-Content -LiteralPath (Join-Path $logs 'worker.log') -Value "$(Get-Date -Format o) $Message" -Encoding UTF8
}
try {
    $delay = 3
    while (!(Test-Path -LiteralPath $stop)) {
        $started = Get-Date
        $log = Join-Path $logs "bridge-$(Get-Date -Format yyyyMMdd-HHmmss-fff)"
        $child = Start-Process -FilePath $Node -WorkingDirectory $app -ArgumentList 'bridge.js' -WindowStyle Hidden -PassThru -RedirectStandardOutput "$log.log" -RedirectStandardError "$log.err.log"
        try {
            [IO.File]::WriteAllText($state, [string]$child.Id)
            Write-WorkerEvent "started pid=$($child.Id)"
            while (!$child.WaitForExit(500)) {
                if (Test-Path -LiteralPath $stop) {
                    if (!$child.WaitForExit(6500)) { $child.Kill(); $child.WaitForExit() }
                    break
                }
            }
            $code = $child.ExitCode
        } finally {
            if (!$child.HasExited) { $child.Kill(); $child.WaitForExit() }
            Remove-Item -LiteralPath $state -ErrorAction SilentlyContinue
        }
        if (Test-Path -LiteralPath $stop) { break }
        if (((Get-Date) - $started).TotalSeconds -ge 120) { $delay = 3 }
        Write-WorkerEvent "exit=$code retry=$delay"
        for ($i=0; $i -lt $delay -and !(Test-Path -LiteralPath $stop); $i++) { Start-Sleep -Seconds 1 }
        $delay = [Math]::Min(120, $delay * 2)
    }
    Write-WorkerEvent 'stopped'
} finally {
    $lock.Dispose()
}

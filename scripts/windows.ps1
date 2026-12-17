param(
    [ValidateSet('install','update','start','stop','status','autostart-on','autostart-off','voice')]
    [string]$Action = 'status',
    [ValidateSet('ask','yes','no')][string]$Voice = 'ask'
)
$ErrorActionPreference = 'Stop'
$source = Split-Path $PSScriptRoot
$base = Join-Path $env:LOCALAPPDATA 'CodexTelegramBridge'
$app = Join-Path $base 'app'
$guard = Join-Path $base 'worker.lock'
$stop = Join-Path $base 'stop.flag'
$state = Join-Path $base 'worker.pid'
$logs = Join-Path $base 'logs'
$voiceDir = Join-Path $base '.voice'
$link = Join-Path ([Environment]::GetFolderPath('Startup')) 'Codex Telegram Bridge.lnk'
$env:Path += ";$env:ProgramFiles\nodejs"
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
Set-Location -LiteralPath $source

function Test-Worker {
    if (!(Test-Path -LiteralPath $guard)) { return $false }
    try { $test = [IO.File]::Open($guard,'Open','ReadWrite','None'); $test.Dispose(); return $false }
    catch [IO.IOException] { return $true }
}
function Stop-Worker {
    if (!(Test-Path -LiteralPath $base)) { return }
    [IO.File]::WriteAllText($stop, 'stop')
    for ($i=0; $i -lt 100 -and (Test-Worker); $i++) { Start-Sleep -Milliseconds 150 }
    if (Test-Worker) { throw 'Не удалось остановить фоновый процесс.' }
}
function Get-NodePath {
    $exe = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($exe -and [int](& $exe.Source -p 'parseInt(process.versions.node)') -ge 22) { return $exe.Source }
    if ($Action -eq 'install' -and (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
        Write-Host 'Установка Node.js LTS через WinGet'
        winget.exe install --id OpenJS.NodeJS.LTS --exact --source winget
        $candidate = Join-Path $env:ProgramFiles 'nodejs\node.exe'
        if ((Test-Path -LiteralPath $candidate) -and [int](& $candidate -p 'parseInt(process.versions.node)') -ge 22) { return $candidate }
    }
    throw 'Требуется Node.js 22 или новее. Установите https://nodejs.org/ и повторите запуск.'
}
function Start-Worker {
    if (Test-Worker) { Write-Host 'Бридж уже запущен.'; return }
    if (!(Test-Path -LiteralPath "$app\scripts\background.ps1")) { throw 'Сначала запустите install.bat' }
    # The desktop integration uses a dedicated per-profile pipe. Never start a second poller.
    Push-Location -LiteralPath $app
    try {
        & $node --input-type=module -e "import net from 'node:net'; import {credentials} from './desktop/ipc.mjs'; const s=net.connect(credentials().address,()=>process.exit(3)); s.on('error',e=>process.exit(e.code==='ENOENT'||e.code==='ECONNREFUSED'?0:1))"
        if ($LASTEXITCODE -eq 3) { throw 'Уже работает другая копия бриджа. Остановите её и повторите запуск.' }
        if ($LASTEXITCODE) { throw 'Не удалось проверить канал Desktop.' }
    } finally { Pop-Location }
    if (Test-Path -LiteralPath $stop) { Remove-Item -LiteralPath $stop }
    $arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}\scripts\background.ps1" -Node "{1}"' -f $app,$node
    $errorLog = Join-Path $logs 'background.err.log'
    $worker = Start-Process -FilePath $ps -ArgumentList $arguments -WorkingDirectory $base -WindowStyle Hidden -PassThru -RedirectStandardError $errorLog -RedirectStandardOutput "$logs\background.log"
    for ($i=0; $i -lt 60 -and !$worker.HasExited; $i++) {
        if ((Test-Worker) -and (Test-Path -LiteralPath $state)) {
            Write-Host "Фоновый процесс запущен. Журналы $logs"
            return
        }
        Start-Sleep -Milliseconds 200
    }
    if ($worker.HasExited) { Get-Content -LiteralPath $errorLog -Tail 10 | Out-Host }
    throw "Не удалось запустить бридж. Журналы $logs"
}
function Initialize-Settings {
    $info = & $node --input-type=module -e "import {loadConfig} from './lib/config.js';const c=loadConfig();console.log(JSON.stringify({file:c.envFile,token:!!c.token,owner:!!c.ownerId,pin:!!c.pin}))"
    if ($LASTEXITCODE) { throw 'Ошибка чтения конфигурации.' }
    $cfg = $info | ConvertFrom-Json
    if ($cfg.token -and $cfg.owner) { Write-Host 'Используются сохранённые настройки.'; return }
    if ($Action -eq 'update') { throw 'Сначала настройте бота через install.bat.' }
    $file = $cfg.file
    $fresh = !(Test-Path -LiteralPath $file)
    $lines = @()
    if (!$cfg.token) {
        $secret = Read-Host 'Токен нового бота от @BotFather' -AsSecureString
        $token = [Net.NetworkCredential]::new('', $secret).Password.Trim()
        if ($token -notmatch '^\d+:[A-Za-z0-9_-]+$') { throw 'Неверный формат токена.' }
        $lines += "TELEGRAM_BOT_TOKEN=$token"
    }
    if (!$cfg.owner) {
        $owner = (Read-Host 'Ваш числовой Telegram ID').Trim()
        if ($owner -notmatch '^[1-9]\d{0,14}$') { throw 'Требуется положительный числовой ID.' }
        $lines += "TELEGRAM_OWNER_ID=$owner"
    }
    if ($fresh -and !$cfg.pin) {
        $secret = Read-Host 'PIN для разблокировки, Enter без PIN' -AsSecureString
        $pin = [Net.NetworkCredential]::new('', $secret).Password
        if ($pin) {
            if ($pin -notmatch '^\d{4,16}$') { throw 'PIN должен содержать 4–16 цифр.' }
            $lines += "TELEGRAM_PIN=$pin"
        }
    }
    [IO.Directory]::CreateDirectory((Split-Path $file)) | Out-Null
    $encoding = $utf8
    if (!$fresh) {
        $bytes = [IO.File]::ReadAllBytes($file)
        if ($bytes.Length -ge 2 -and $bytes[0] -eq 255 -and $bytes[1] -eq 254) { $encoding = [Text.Encoding]::Unicode }
    }
    [IO.File]::AppendAllLines($file, [string[]](@('') + $lines), $encoding)
    Write-Host "Настройки сохранены в $file"
}
function Install-Voice {
    $env:CTB_VOICE_DIR = $voiceDir
    $uv = Get-Command uv.exe -ErrorAction SilentlyContinue
    if (!$uv -and (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
        winget.exe install --id astral-sh.uv --exact --source winget
        $env:Path += ";$env:LOCALAPPDATA\Microsoft\WinGet\Links"
        $uv = Get-Command uv.exe -ErrorAction SilentlyContinue
    }
    if (!$uv) { throw 'Установите uv и запустите voice.bat.' }
    & $uv.Source python install 3.13
    if ($LASTEXITCODE) { throw 'Не удалось установить Python 3.13.' }
    $python = & $uv.Source python find 3.13
    if ($LASTEXITCODE) { throw 'Не найден Python 3.13.' }
    & $uv.Source pip install --python $python --target "$voiceDir\python" faster-whisper==1.2.1 --only-binary :all:
    if ($LASTEXITCODE) { throw 'Не удалось установить faster-whisper.' }
    & $python -I "$source\scripts\setup-voice.py"
    if ($LASTEXITCODE) { throw 'Не удалось загрузить модель Whisper.' }
    [IO.File]::WriteAllText("$voiceDir\python.txt",$python,$utf8)
}
function Install-Bridge {
    if ($source -eq $app) { throw 'Для обновления распакуйте новый архив в другую папку и запустите в ней update.bat.' }
    if ($Action -eq 'update' -and !(Test-Path -LiteralPath "$app\bridge.js")) { throw 'Сначала запустите install.bat' }
    Initialize-Settings
    if (!(Get-Command codex.exe -ErrorAction SilentlyContinue)) {
        $cli = Get-ChildItem "$env:LOCALAPPDATA\OpenAI\Codex\bin\*\codex.exe" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($cli) { $env:Path = $cli.DirectoryName + ';' + $env:Path }
    }
    & $node bridge.js --check
    if ($LASTEXITCODE) { throw 'Проверьте вход в Codex, CODEX_BIN и настройки Telegram. Действующая установка не заменена.' }
    if ($Action -eq 'install' -and !(Test-Path -LiteralPath "$voiceDir\model\model.bin")) {
        if ($Voice -eq 'ask') {
            $choice = Read-Host 'Установить локальное распознавание голоса (Python, Whisper, несколько сотен МБ)? [Д/н]'
            if ($choice -notmatch '^(н|нет|n|no)$') { $Voice = 'yes' }
        }
        if ($Voice -eq 'yes') {
            try { Install-Voice } catch { Write-Warning $_.Exception.Message; Write-Warning 'Продолжаю без распознавания. Для повторной установки запустите voice.bat.' }
        }
    }
    $id = [Guid]::NewGuid().ToString('N')
    $stage = Join-Path $base "stage-$id"
    $backup = Join-Path $base "previous-$id"
    [IO.Directory]::CreateDirectory($stage) | Out-Null
    foreach ($name in 'bridge.js','package.json','README.md','Install.md','LICENSE','.env.example','install.bat','update.bat','start.bat','stop.bat','status.bat','voice.bat','autostart-on.bat','autostart-off.bat') {
        Copy-Item -LiteralPath (Join-Path $source $name) -Destination $stage
    }
    foreach ($dir in 'scripts','lib','desktop') {
        $dest = Join-Path $stage $dir
        [IO.Directory]::CreateDirectory($dest) | Out-Null
        Get-ChildItem -LiteralPath (Join-Path $source $dir) -File | Where-Object Extension -in '.js','.mjs','.py','.ps1' | Copy-Item -Destination $dest
    }
    foreach ($file in 'bridge.js','scripts\install-desktop.js','desktop\mcp.mjs','desktop\permission.mjs') {
        & $node --check "$stage\$file"
        if ($LASTEXITCODE) { throw "Ошибка в $file" }
    }
    $running = Test-Worker
    $existing = Test-Path -LiteralPath $app
    if ($existing -and (!(Test-Path -LiteralPath "$app\scripts\background.ps1") -or ((Get-Item -LiteralPath $app).Attributes -band [IO.FileAttributes]::ReparsePoint))) {
        throw "Неизвестный каталог $app"
    }
    if ($running) { Stop-Worker }
    $swapped = $false
    try {
        if ($existing) { Move-Item -LiteralPath $app -Destination $backup }
        Move-Item -LiteralPath $stage -Destination $app
        $swapped = $true
        & $node "$app\scripts\install-desktop.js"
        if ($LASTEXITCODE) { throw 'Ошибка установки MCP и Hooks.' }
        if ($running -or $Action -eq 'install') { Start-Worker }
    } catch {
        if ($swapped -and !(Test-Worker)) { Move-Item -LiteralPath $app -Destination $stage }
        if ((Test-Path -LiteralPath $backup) -and !(Test-Path -LiteralPath $app)) {
            Move-Item -LiteralPath $backup -Destination $app
            & $node "$app\scripts\install-desktop.js"
        }
        if ($running -and (Test-Path -LiteralPath "$app\bridge.js") -and !(Test-Worker)) { Start-Worker }
        throw
    }
    Write-Host "Установлено в $app"
    Write-Host 'Проверьте Settings > Hooks > Telegram · Codex permission и перезапустите Codex Desktop.'
    Write-Host 'Автозагрузка не изменена. Включить её можно через autostart-on.bat.'
}

[IO.Directory]::CreateDirectory($logs) | Out-Null
$control = [IO.File]::Open("$base\control.lock",'OpenOrCreate','ReadWrite','None')
try {
    if ($Action -in 'install','update','start') { $node = Get-NodePath }
    switch ($Action) {
        'install' { Install-Bridge }
        'update' { Install-Bridge }
        'start' { Start-Worker }
        'stop' { Stop-Worker; Write-Host 'Фоновый запуск остановлен.' }
        'status' {
            Write-Host "Работает диспетчер: $(Test-Worker)"
            if ((Test-Worker) -and (Test-Path -LiteralPath $state)) { Write-Host "PID бриджа: $([IO.File]::ReadAllText($state))" }
            Write-Host "Автозагрузка: $(Test-Path -LiteralPath $link)"
            Write-Host "Журналы: $logs"
            $latest = Get-ChildItem -LiteralPath $logs -Filter 'bridge-*.log' | Where-Object Name -NotMatch '\.err\.log$' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
            if ($latest) { Get-Content -LiteralPath $latest.FullName -Tail 5 -Encoding UTF8 }
        }
        'voice' {
            Install-Voice
            if (Test-Worker) { $node = Get-NodePath; Stop-Worker; Start-Worker }
        }
        'autostart-on' {
            if (!(Test-Path -LiteralPath "$app\scripts\windows.ps1")) { throw 'Сначала запустите install.bat' }
            $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
            if ((Test-Path -LiteralPath $link) -and !$shortcut.Arguments.Contains("$app\scripts\windows.ps1")) { throw 'Ярлык принадлежит другой программе.' }
            $shortcut.TargetPath = $ps
            $shortcut.WorkingDirectory = $app
            $shortcut.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}\scripts\windows.ps1" -Action start' -f $app
            $shortcut.WindowStyle = 7
            $shortcut.Save()
            Write-Host 'Автозагрузка включена для текущего пользователя.'
        }
        'autostart-off' {
            if (Test-Path -LiteralPath $link) {
                $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
                if (!$shortcut.Arguments.Contains("$app\scripts\windows.ps1")) { throw 'Ярлык принадлежит другой программе.' }
                Remove-Item -LiteralPath $link
            }
            Write-Host 'Автозагрузка отключена.'
        }
    }
} finally { $control.Dispose() }

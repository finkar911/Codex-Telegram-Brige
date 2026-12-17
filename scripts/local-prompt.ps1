$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$r = $payload.request
$owner = Get-Process -Id $payload.parent
$ru = $payload.lang -eq 'ru'
function Localize([string]$a,[string]$b) { if ($ru) { $a } else { $b } }
$form = New-Object Windows.Forms.Form
$form.Text = 'Codex Telegram Bridge'
$form.Font = New-Object Drawing.Font('Segoe UI', 10)
$form.StartPosition = 'CenterScreen'
$form.ShowInTaskbar = $true
$form.TopMost = $true
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.AutoScaleMode = 'Dpi'
$form.ClientSize = New-Object Drawing.Size(600,415)
function Add-Field($type,$x,$y,$width,$height,$label) {
    $item = New-Object ('Windows.Forms.' + $type)
    $item.SetBounds($x,$y,$width,$height)
    $item.Text = $label
    $form.Controls.Add($item)
    return $item
}
$heading = (Localize 'Вопрос' 'Question') + ' · ' + $r.context
$title = Add-Field Label 18 14 565 30 $heading
$title.UseMnemonic = $false
$title.AutoEllipsis = $true
$title.Font = New-Object Drawing.Font('Segoe UI', 12, [Drawing.FontStyle]::Bold)
$details = Add-Field TextBox 18 50 564 140 ''
$details.Multiline = $true
$details.ReadOnly = $true
$details.ScrollBars = 'Vertical'
$details.TabStop = $false
if ($r.kind -eq 'question') {
    $details.Text = $r.question
    $list = Add-Field ListBox 18 199 564 100 ''
    foreach ($option in $r.options) { [void]$list.Items.Add($option) }
    $answer = Add-Field TextBox 18 310 564 32 ''
    $answer.MaxLength = 2000
    $list.Add_SelectedIndexChanged({ $answer.Text = $list.SelectedItem })
    $send = Add-Field Button 360 357 222 40 (Localize 'Ответить' 'Send answer')
    $send.Add_Click({ if ($answer.Text.Trim()) { $form.Tag = @{text=$answer.Text.Trim()}; $form.Close() } })
    $form.AcceptButton = $send
    $form.ActiveControl = $answer
} else { exit 1 }
$deadline = [DateTime]::UtcNow.AddSeconds(290)
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 1000
$timer.Add_Tick({ if ($owner.HasExited -or [DateTime]::UtcNow -gt $deadline) { $form.Close() } })
$timer.Start()
$form.Add_Shown({
    $form.WindowState = 'Normal'
    $form.BringToFront()
    $form.Activate()
    [Console]::Error.WriteLine('CTB_READY')
})
[void]$form.ShowDialog()
$timer.Dispose()
if ($form.Tag) { [Console]::WriteLine(($form.Tag | ConvertTo-Json -Compress)) }
$form.Dispose()

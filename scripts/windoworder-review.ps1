using namespace System.Windows.Automation
# Only handle the specific WindowOrder access prompt in the installed Codex app.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$inputData = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
if (!$inputData.title -or $inputData.action -cnotin @('inspect','allow','deny','always')) { return }
function Find-ExactName($parent, [string]$name) {
    $condition = [PropertyCondition]::new([AutomationElement]::NameProperty, $name)
    $parent.FindAll([TreeScope]::Descendants, $condition)
}
function Get-Identity($element) { $element.GetRuntimeId() -join '.' }
function Find-Review {
    $windows = @(Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | Where-Object {
        $_.Id -eq $inputData.pid -and $_.MainWindowHandle -ne 0 -and
        $_.Path -like "$env:ProgramFiles\WindowsApps\OpenAI.Codex_*__2p2nqsd0c76g0\app\ChatGPT.exe"
    })
    if ($windows.Count -ne 1) { return }
    $process = $windows[0]
    $root = [AutomationElement]::FromHandle($process.MainWindowHandle)
    if ($root.Current.ClassName -ne 'Chrome_WidgetWin_1') { return }
    $titles = @(Find-ExactName $root $inputData.title | Where-Object {
        $_.Current.ControlType -eq [ControlType]::Document
    })
    if ($titles.Count -ne 1) { return }
    $root = $titles[0]
    $prompts = @(foreach ($name in @('Разрешить ChatGPT использовать windoworder?', 'Allow ChatGPT to use windoworder?')) {
        Find-ExactName $root $name | Where-Object { $_.Current.ControlType -eq [ControlType]::Text }
    })
    if ($prompts.Count -ne 1) { return }
    $prompt = $prompts[0]
    $scope = $prompt
    $condition = [PropertyCondition]::new([AutomationElement]::ControlTypeProperty, [ControlType]::Button)
    for ($i=0; $i -lt 6; $i++) {
        $scope = [TreeWalker]::ControlViewWalker.GetParent($scope)
        if (!$scope -or $scope.Current.ControlType -eq [ControlType]::Document) { return }
        $buttons = @($scope.FindAll([TreeScope]::Descendants, $condition))
        if (!$buttons.Count) { continue }
        if ($buttons.Count -gt 3) { return }
        if ($buttons.Count -ne 3 -or !(Find-ExactName $scope 'Computer Use')) { continue }
        $allow = @($buttons | Where-Object { $_.Current.Name -cin @('Разрешить этот разговор','Allow this conversation') })
        $deny = @($buttons | Where-Object { $_.Current.Name -cin @('Отклонить','Decline','Deny') })
        if ($allow.Count -ne 1 -or $deny.Count -ne 1) { return }
        $always = @($buttons | Where-Object { $_.Current.Name -cin @('Всегда разрешать','Always allow') })
        if ($always.Count -ne 1) { return }
        $key = @($process.Id, $process.StartTime.Ticks, $process.MainWindowHandle,
            (Get-Identity $root), (Get-Identity $scope), (Get-Identity $prompt), (Get-Identity $allow[0]),
            (Get-Identity $deny[0]), (Get-Identity $always[0])) -join ':'
        return @{ key=$key; allow=$allow[0]; deny=$deny[0]; always=$always[0] }
    }
}
$review = Find-Review
if (!$review) { return }
if ($inputData.action -ceq 'inspect') { Write-Output $review.key; return }
if (!$inputData.key -or $review.key -cne $inputData.key) { return }
$target = $review[$inputData.action]
if (!$target.Current.IsEnabled -or $target.Current.IsOffscreen) { return }
$target.GetCurrentPattern([InvokePattern]::Pattern).Invoke()
Write-Output 'invoked'

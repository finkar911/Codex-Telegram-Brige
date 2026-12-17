using namespace System.Windows.Automation
param([Parameter(Mandatory)][ValidatePattern('^(?:TG-[a-f0-9]{20}|TQ-[a-f0-9]{40})(?:,(?:TG-[a-f0-9]{20}|TQ-[a-f0-9]{40})){0,255}$')][string]$Marker)
$markers = $Marker.Split(',')
# Presentation cleanup for an already retired bridge form. No active request
# is resolved here. Never use global keys, screen positions or positive actions.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$text = [PropertyCondition]::new([AutomationElement]::ControlTypeProperty,[ControlType]::Text)
$button = [PropertyCondition]::new([AutomationElement]::ControlTypeProperty,[ControlType]::Button)
$walker = [TreeWalker]::ControlViewWalker
$cancelNames = @('Отклонить','Decline')
$radio = [PropertyCondition]::new([AutomationElement]::ControlTypeProperty,[ControlType]::RadioButton)
$edit = [PropertyCondition]::new([AutomationElement]::ControlTypeProperty,[ControlType]::Edit)
$combo = [PropertyCondition]::new([AutomationElement]::ControlTypeProperty,[ControlType]::ComboBox)
function Find-MarkedText {
    foreach ($app in Get-Process -Name ChatGPT -ErrorAction SilentlyContinue) {
        if ($app.MainWindowHandle -eq 0 -or
            $app.Path -notlike "$env:ProgramFiles\WindowsApps\OpenAI.Codex_*__2p2nqsd0c76g0\app\ChatGPT.exe") { continue }
        $root = [AutomationElement]::FromHandle($app.MainWindowHandle)
        if ($root.Current.ClassName -ne 'Chrome_WidgetWin_1') { continue }
        foreach ($node in $root.FindAll([TreeScope]::Descendants,$text)) {
            $name = $node.Current.Name
            if (!$name) { continue }
            if ($name -cmatch '^Запрос разрешения Codex · [^\r\n]+ · (TG-[a-f0-9]{20})(\s|$)' -or
                $name -cmatch '^Вопрос Codex · (TQ-[a-f0-9]{40})(\s|$)') {
                $found = $Matches[1]
                if ($found -cin $markers) { [pscustomobject]@{ Tag=$found; Node=$node } }
            }
        }
    }
}
function Find-CloseButton($node, $tag) {
    $scope = $node
    for ($i=0; $i -lt 7; $i++) {
        $scope = $walker.GetParent($scope)
        if (!$scope -or $scope.Current.ControlType -in @([ControlType]::Window,[ControlType]::Document)) { return }
        $buttons = @($scope.FindAll([TreeScope]::Descendants,$button))
        if ($buttons.Count -gt 4) { return }
        $targets = @($buttons | Where-Object { $_.Current.Name -cin $cancelNames })
        if (!$targets.Count) { continue }
        if ($targets.Count -ne 1 -or $buttons.Count -lt 2) { return }
        $options = @($scope.FindAll([TreeScope]::Descendants,$radio))
        if ($tag.StartsWith('TQ-')) {
            $labels = @($scope.FindAll([TreeScope]::Descendants,$text) | Where-Object {
                $_.Current.Name -cmatch '^Ответ / Answer\s*[:*]?$'
            })
            if ($labels.Count -ne 1) { continue }
            if (!$options.Count -and !$scope.FindFirst([TreeScope]::Descendants,$edit) -and
                !$scope.FindFirst([TreeScope]::Descendants,$combo)) { continue }
            return $targets[0]
        }
        if ($options.Count -ne 2 -or
            !($options | Where-Object { $_.Current.Name -ceq 'Разрешить один раз' }) -or
            !($options | Where-Object { $_.Current.Name -ceq 'Отклонить' })) { continue }
        return $targets[0]
    }
}
for ($attempt=0; $attempt -lt 2; $attempt++) {
    if ($attempt) { Start-Sleep -Milliseconds 450 }
    $matchesFound = @(Find-MarkedText)
    if ($matchesFound.Count) { break }
}
if (!$matchesFound.Count) { 'absent'; return }
foreach ($hit in $matchesFound) {
    $tag = $hit.Tag
    if (@($matchesFound | Where-Object { $_.Tag -ceq $tag }).Count -ne 1) { continue }
    $node = $hit.Node
    $target = Find-CloseButton $node $tag
    if (!$target -or !$target.Current.IsEnabled -or $target.Current.IsOffscreen -or
        $target.Current.Name -cnotin $cancelNames -or !$node.Current.Name.Contains($tag)) { continue }
    $target.GetCurrentPattern([InvokePattern]::Pattern).Invoke()
    for ($attempt=0; $attempt -lt 4; $attempt++) {
        Start-Sleep -Milliseconds 400
        if (@(Find-MarkedText | Where-Object { $_.Tag -ceq $tag }).Count -eq 0) {
            "dismissed:$tag"; return
        }
    }
    'unconfirmed'; return
}
'ambiguous'

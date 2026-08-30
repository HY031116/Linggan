param(
    [Parameter(Mandatory = $true)][string]$Name,
    [int]$ProcId = 76712,
    [int]$Index = 0,
    [switch]$List
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $ProcId)
$win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
if (-not $win) { throw "no top-level window for pid $ProcId" }

$btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
$names = @()
foreach ($b in $all) { $names += $b.Current.Name }

if ($List) {
    $i = 0
    foreach ($n in $names) { Write-Output "[$i] $n"; $i++ }
    exit 0
}

$matches = @()
foreach ($b in $all) { if ($b.Current.Name -eq $Name) { $matches += $b } }
if ($matches.Count -eq 0) { throw "no button named '$Name' among $($all.Count) buttons" }
if ($Index -ge $matches.Count) { throw "index $Index out of range ($($matches.Count) matches)" }
$el = $matches[$Index]
$inv = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
$inv.Invoke()
Write-Output "invoked '$Name' (index $Index of $($matches.Count) matches)"

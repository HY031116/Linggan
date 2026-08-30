param(
    [Parameter(Mandatory = $true)][string]$Name,
    [int]$ProcId = 76712,
    [int]$Index = 0,
    [switch]$List,
    [switch]$Exact,
    [switch]$Click
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class MouseCap {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint cButtons, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
[MouseCap]::SetProcessDPIAware() | Out-Null

$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $ProcId)
$win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
if (-not $win) { throw "no top-level window for pid $ProcId" }
$proc = Get-Process -Id $ProcId
[MouseCap]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 150

$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$hits = @()
foreach ($el in $all) {
    $n = $el.Current.Name
    if (-not $n) { continue }
    if ($Exact) { if ($n -eq $Name) { $hits += $el } }
    elseif ($n.Contains($Name)) { $hits += $el }
}

if ($List) {
    $i = 0
    foreach ($el in $hits) {
        $cpt = $null
        try { $cpt = $el.GetClickablePoint() } catch {}
        $cpStr = if ($cpt) { "$([int]$cpt.X),$([int]$cpt.Y)" } else { "n/a" }
        Write-Output "[$i] <$($el.Current.ControlType.ProgrammaticName.Replace('ControlType.',''))> '$($el.Current.Name)' @ $cpStr"
        $i++
    }
    exit 0
}

if ($hits.Count -eq 0) { throw "no element matching '$Name'" }
if ($Index -ge $hits.Count) { throw "index $Index out of range ($($hits.Count) matches)" }
$el = $hits[$Index]

function Invoke-RawClick([double]$x, [double]$y) {
    [MouseCap]::SetCursorPos([int]$x, [int]$y) | Out-Null
    Start-Sleep -Milliseconds 80
    [MouseCap]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)  # LEFTDOWN
    [MouseCap]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)  # LEFTUP
}

$done = $false
try {
    $inv = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $inv.Invoke(); Write-Output "invoked '$($el.Current.Name)' via InvokePattern"; $done = $true
} catch {}
if (-not $done) {
    try {
        $tg = $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
        $tg.Toggle(); Write-Output "toggled '$($el.Current.Name)' via TogglePattern"; $done = $true
    } catch {}
}
if (-not $done) {
    try {
        $cp = $el.GetClickablePoint()
        Invoke-RawClick $cp.X $cp.Y
        Write-Output "raw-clicked '$($el.Current.Name)' at $([int]$cp.X),$([int]$cp.Y)"
        $done = $true
    } catch {
        $r = $el.Current.BoundingRectangle
        Invoke-RawClick ($r.X + $r.Width / 2) ($r.Y + $r.Height / 2)
        Write-Output "raw-clicked center '$($el.Current.Name)'"
    }
}

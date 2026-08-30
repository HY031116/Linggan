param(
    [Parameter(Mandatory = $true)][int]$X,
    [Parameter(Mandatory = $true)][int]$Y,
    [int]$ProcId = 69552,
    [switch]$Double,
    [switch]$Shift,
    [switch]$MoveOnly,
    [int]$Clicks = 1
)
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class MouseRaw {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint cButtons, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
[MouseRaw]::SetProcessDPIAware() | Out-Null
if ($ProcId -gt 0) {
    $proc = Get-Process -Id $ProcId -ErrorAction SilentlyContinue
    if ($proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) {
        [MouseRaw]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null
        Start-Sleep -Milliseconds 150
    }
}
[MouseRaw]::SetCursorPos($X, $Y) | Out-Null
Start-Sleep -Milliseconds 100
if ($MoveOnly) { Write-Output "hovered ($X,$Y)"; exit 0 }
$down = 0x0002; $up = 0x0004
$shiftDown = 0x002A -shl 16  # not used; KEYEVENTF via keybd_event instead
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KeyRaw { [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo); }
"@
if ($Shift) { [KeyRaw]::keybd_event(0x10, 0, 0, [UIntPtr]::Zero) }
$count = if ($Double) { 2 } else { $Clicks }
for ($i = 0; $i -lt $count; $i++) {
    [MouseRaw]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [MouseRaw]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
    if ($i -lt $count - 1) { Start-Sleep -Milliseconds 90 }
}
if ($Shift) { [KeyRaw]::keybd_event(0x10, 0, 2, [UIntPtr]::Zero) }
Write-Output "clicked ($X,$Y) x$count$(if($Shift){' +shift'})"

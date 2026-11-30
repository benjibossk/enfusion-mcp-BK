/**
 * Keep the user's mouse and focus when Claude starts play mode.
 *
 * Entering play mode brings the Workbench game viewport to the foreground and the game
 * captures (clips) the cursor: the user's mouse ends up locked in the game while Claude
 * drives the session through the NET API, which needs neither focus nor mouse.
 *
 * The guard snapshots the foreground window BEFORE the play call, then for `ms` gives the
 * foreground back to it (and releases any cursor clip) whenever a Workbench window steals it.
 * If the user was already working in Workbench, it does nothing.
 */
import { spawn } from "node:child_process";

const SCRIPT = String.raw`
param([int]$Ms = 15000, [int]$WbPid = 0)
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class EmcpFg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ClipCursor(IntPtr r);
  [DllImport("user32.dll")] public static extern int ShowCursor(bool s);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  public static uint PidOf(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
  public static void Give(IntPtr h) {
    uint dummy; uint ft = GetWindowThreadProcessId(GetForegroundWindow(), out dummy);
    uint me = GetCurrentThreadId();
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); // ALT tap: allows SetForegroundWindow
    AttachThreadInput(me, ft, true);
    BringWindowToTop(h); SetForegroundWindow(h);
    AttachThreadInput(me, ft, false);
    ClipCursor(IntPtr.Zero);
  }
}
"@
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]; $TS = [System.Windows.Automation.TreeScope]
$Flag = Join-Path $env:TEMP 'emcp-play-unsaved.txt'
$unsavedTitle = 'World needs to be saved before first play'
function Cancel-UnsavedDialog($wb) {
  try {
    $tops = @($A::RootElement.FindAll($TS::Children, [System.Windows.Automation.Condition]::TrueCondition) | Where-Object { $wb -contains $_.Current.ProcessId })
    $c = New-Object System.Windows.Automation.PropertyCondition($A::NameProperty, $unsavedTitle)
    $found = @($tops | Where-Object { $_.Current.Name -eq $unsavedTitle })
    foreach ($t in $tops) { $found += @($t.FindAll($TS::Children, $c)) }
    foreach ($w in $found) {
      $bc = New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
      foreach ($b in @($w.FindAll($TS::Descendants, $bc))) {
        if (($b.Current.Name -replace '&','').Trim() -eq 'Cancel') {
          $p = $null
          if ($b.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke(); Set-Content -Path $Flag -Value (Get-Date -Format o); return }
        }
      }
    }
  } catch { }
}
$wb = @(Get-Process -Name 'ArmaReforgerWorkbench*' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
$orig = [EmcpFg]::GetForegroundWindow()
# Guard focus only if the user was NOT in Workbench; the unsaved-world dialog is handled either way.
$guard = -not ($orig -eq [IntPtr]::Zero -or $wb -contains [int][EmcpFg]::PidOf($orig))
$end = (Get-Date).AddMilliseconds($Ms)
$unsavedEnd = (Get-Date).AddSeconds(6)
while ((Get-Date) -lt $end) {
  Start-Sleep -Milliseconds 150
  # Only OUR Workbench's dialog: other sessions' Workbenches are never touched.
  if ((Get-Date) -lt $unsavedEnd) { Cancel-UnsavedDialog @($WbPid) }
  elseif (-not $guard) { break }
  if (-not $guard) { continue }
  if (-not [EmcpFg]::IsWindow($orig)) { $guard = $false; continue }
  $fg = [EmcpFg]::GetForegroundWindow()
  if ($fg -ne $orig -and $fg -ne [IntPtr]::Zero) {
    $wb = @(Get-Process -Name 'ArmaReforgerWorkbench*' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
    if ([int][EmcpFg]::PidOf($fg) -eq $WbPid) { [EmcpFg]::Give($orig) }
    else { $guard = $false }  # the user moved to another app on purpose: stop guarding
  }
}
`;

import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const UNSAVED_FLAG = join(process.env.TEMP ?? tmpdir(), "emcp-play-unsaved.txt");

/** Message to return when the guard cancelled "World needs to be saved before first play"
 *  (play requested on an unsaved world, e.g. prefab edit mode). Waits up to `waitMs` for it. */
export async function unsavedWorldRefusal(sinceMs: number, waitMs = 4000): Promise<string | null> {
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    try {
      if (existsSync(UNSAVED_FLAG) && statSync(UNSAVED_FLAG).mtimeMs >= sinceMs) {
        rmSync(UNSAVED_FLAG, { force: true });
        return "Play refused: the open world is not saved (Workbench asked 'World needs to be saved before first play', e.g. prefab edit mode). " +
          "The dialog was cancelled automatically. Open a saved world (.ent) with wb_open_resource, then call play again.";
      }
    } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

/** Start the guard (fire and forget). Call it right BEFORE the play request. */
export function guardUserFocus(pid: number, ms = 15_000): void {
  if (process.platform !== "win32" || process.env.EMCP_FOCUS_GUARD === "0") return;
  if (!Number.isInteger(pid) || pid <= 0) return; // owner unknown: never act on another session's Workbench
  try {
    const p = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
       `& { ${SCRIPT} } -Ms ${Math.max(1000, Math.floor(ms))} -WbPid ${pid}`],
      { windowsHide: true, stdio: "ignore", detached: true }
    );
    p.on("error", () => {});
    p.unref();
  } catch { /* best effort */ }
}

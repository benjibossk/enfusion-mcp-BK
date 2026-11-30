/**
 * OS-level capture of a Workbench window (PrintWindow, PW_RENDERFULLCONTENT).
 *
 * WHY: System.MakeScreenshot records the 3D frame only, without the UI (menus,
 * HUD, layouts). PrintWindow grabs what the window shows, UI included, even when
 * the window is covered by another one (not when minimised).
 *
 * region "viewport" crops to the World Editor render view: the largest child
 * window, then its deepest same-width child (drops the tab bar above the view).
 */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PS = String.raw`
param([int]$ProcId,[string]$Out,[string]$Region='viewport',[int]$MaxSide=1280)
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;using System.Runtime.InteropServices;using System.Text;using System.Collections.Generic;
public class EmcpWC{
 public delegate bool EP(IntPtr h,IntPtr l);
 [DllImport("user32.dll")] public static extern bool EnumWindows(EP f,IntPtr l);
 [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p,EP f,IntPtr l);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out R r);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint f);
 public struct R{public int L,T,Rt,B;}
 public static List<IntPtr> Tops(uint pid){var l=new List<IntPtr>();EnumWindows((h,x)=>{uint p;GetWindowThreadProcessId(h,out p);if(p==pid&&IsWindowVisible(h))l.Add(h);return true;},IntPtr.Zero);return l;}
 public static List<IntPtr> Kids(IntPtr w){var l=new List<IntPtr>();EnumChildWindows(w,(c,y)=>{if(IsWindowVisible(c))l.Add(c);return true;},IntPtr.Zero);return l;}
 public static string T(IntPtr h){var s=new StringBuilder(512);GetWindowText(h,s,512);return s.ToString();}
 public static R Rc(IntPtr h){R r;GetWindowRect(h,out r);return r;}
}
"@
function Area($r){ ($r.Rt-$r.L)*($r.B-$r.T) }
$tops=[EmcpWC]::Tops($ProcId)
if(-not $tops.Count){ "ERR no visible window for PID $ProcId"; exit 1 }
# World Editor first, else the biggest window
$win=$tops | Where-Object { [EmcpWC]::T($_) -like 'World Editor*' } | Select-Object -First 1
if(-not $win){ $win=$tops | Sort-Object { -(Area ([EmcpWC]::Rc($_))) } | Select-Object -First 1 }
if([EmcpWC]::IsIconic($win)){ "ERR window minimised: restore it first"; exit 1 }
$wr=[EmcpWC]::Rc($win); $W=$wr.Rt-$wr.L; $H=$wr.B-$wr.T
$bmp=New-Object System.Drawing.Bitmap $W,$H
$g=[System.Drawing.Graphics]::FromImage($bmp); $dc=$g.GetHdc()
$ok=[EmcpWC]::PrintWindow($win,$dc,2); $g.ReleaseHdc($dc); $g.Dispose()
if(-not $ok){ "ERR PrintWindow failed"; exit 1 }
$crop=New-Object System.Drawing.Rectangle 0,0,$W,$H
if($Region -eq 'viewport'){
  $kids=@([EmcpWC]::Kids($win) | ForEach-Object { $r=[EmcpWC]::Rc($_); [pscustomobject]@{r=$r;a=(Area $r)} } |
    Where-Object { $_.r.L -ge $wr.L -and $_.r.T -ge $wr.T -and $_.r.Rt -le $wr.Rt -and $_.r.B -le $wr.B })
  $big=$kids | Sort-Object a -Descending | Select-Object -First 1
  if($big){
    $v=$kids | Where-Object { $_.r.L -eq $big.r.L -and $_.r.Rt -eq $big.r.Rt -and $_.r.T -ge $big.r.T -and $_.r.B -le $big.r.B -and $_.a -ge 0.85*$big.a } |
      Sort-Object a | Select-Object -First 1
    $crop=New-Object System.Drawing.Rectangle ($v.r.L-$wr.L),($v.r.T-$wr.T),($v.r.Rt-$v.r.L),($v.r.B-$v.r.T)
  }
}
$s=[Math]::Min(1.0, $MaxSide / [Math]::Max($crop.Width,$crop.Height))
$ow=[int]($crop.Width*$s); $oh=[int]($crop.Height*$s)
$o=New-Object System.Drawing.Bitmap $ow,$oh; $og=[System.Drawing.Graphics]::FromImage($o)
$og.InterpolationMode='HighQualityBicubic'
$og.DrawImage($bmp,(New-Object System.Drawing.Rectangle 0,0,$ow,$oh),$crop,[System.Drawing.GraphicsUnit]::Pixel)
$o.Save($Out,[System.Drawing.Imaging.ImageFormat]::Png); $og.Dispose(); $o.Dispose(); $bmp.Dispose()
"OK $($crop.Width)x$($crop.Height) -> $($ow)x$oh"
`;

let scriptPath: string | null = null;
function ensureScript(): string {
  if (scriptPath) return scriptPath;
  const dir = join(tmpdir(), "emcp-shots");
  mkdirSync(dir, { recursive: true });
  scriptPath = join(dir, "wb-window-capture.ps1");
  writeFileSync(scriptPath, PS, "utf8");
  return scriptPath;
}

function ps(command: string, args: string[], timeout = 30_000): Promise<string> {
  return new Promise((res, rej) =>
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", command, ...args], { timeout }, (e, out, err) => {
      const o = String(out).trim();
      if (e || o.startsWith("ERR")) rej(new Error(o || String(err || e?.message)));
      else res(o);
    })
  );
}

/** PID of the process listening on a TCP port (the Workbench NetApi port). */
export async function pidForPort(port: number): Promise<number | null> {
  try {
    const o = await ps("-Command", [`(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`], 15_000);
    const n = parseInt(o, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

/** Capture the Workbench window of `pid` to `out` (PNG). Returns the script's summary line. */
export function captureWindow(pid: number, out: string, region: "viewport" | "window", maxSide: number): Promise<string> {
  return ps("-File", [ensureScript(), "-ProcId", String(pid), "-Out", out, "-Region", region, "-MaxSide", String(maxSide)]);
}

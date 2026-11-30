/**
 * Unattended handling of the Workbench's modal Win32 dialogs (#32770 message boxes).
 *
 * Scans the top-level windows owned by the Workbench process (ArmaReforgerWorkbench*.exe)
 * and, per dialog:
 *   - save prompt ("save changes?")    -> follows `savePrompt` (save = Yes/Oui/Save/Enregistrer,
 *                                         discard = No/Non/Don't save/Ne pas enregistrer, leave)
 *   - engine assertion / "Resources are leaking!" -> Ignore
 *   - message box with a single OK / Close button -> clicks it
 *   - anything else                      -> left alone (still reported)
 *
 * Never dismisses crash reporters (they are other processes / not handled) and never kills a process.
 * Every dialog seen is reported with its title, text and the button clicked, so nothing is hidden.
 */
import { spawn } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { minimalEnv } from "./wb-env.js";

export type SavePromptMode = "save" | "discard" | "leave" | "detect";

export interface DialogReport {
  title: string;
  text: string;
  buttons: string[];
  kind: "save_prompt" | "assertion" | "message" | "other" | "reload_prompt" | "crash_reporter" | "missing_addon" | "world_obsolete" | "fbx_model_or_anim";
  clicked: string | null;
}

const PS_DIALOG_SCAN = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class EmcpScan {
  public delegate bool E(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(E cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, E cb, IntPtr p);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  static string Text(IntPtr h) {
    int len = GetWindowTextLength(h);
    if (len == 0) return "";
    StringBuilder sb = new StringBuilder(len + 1);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }
  static string Cls(IntPtr h) { StringBuilder c = new StringBuilder(64); GetClassName(h, c, c.Capacity); return c.ToString(); }
  static string Clean(string s) { return s.Replace("&", "").Replace((char)13, ' ').Replace((char)10, ' ').Trim(); }
  static string Esc(string s) { return s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"").Replace((char)9, ' '); }
  static bool IsWorkbench(IntPtr h) {
    uint pid; GetWindowThreadProcessId(h, out pid);
    try { return System.Diagnostics.Process.GetProcessById((int)pid).ProcessName.StartsWith("ArmaReforgerWorkbench"); }
    catch { return false; }
  }
  static bool IsCrashReporter(IntPtr h) {
    uint pid; GetWindowThreadProcessId(h, out pid);
    try { return System.Diagnostics.Process.GetProcessById((int)pid).ProcessName.StartsWith("CrashReporter"); }
    catch { return false; }
  }
  static int Find(List<string> labels, List<int> ids, string[] wanted) {
    for (int i = 0; i < labels.Count; i++) {
      string l = labels[i].ToLowerInvariant();
      foreach (string w in wanted) if (l == w) return i;
    }
    return -1;
  }
  static readonly string[] SAVE = { "yes", "oui", "save", "enregistrer", "sauvegarder" };
  static readonly string[] DISCARD = { "no", "non", "don't save", "dont save", "do not save", "ne pas enregistrer", "ne pas sauvegarder" };
  static readonly string[] IGNORE = { "ignore", "ignorer" };
  static readonly string[] OKCLOSE = { "ok", "close", "fermer" };
  // One pass: returns one JSON line per dialog found.
  public static List<string> Scan(string mode, HashSet<long> seen, int own) {
    var outp = new List<string>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      // Benji asked (2026-11-19) to close the crash reporter too: it keeps the NET API port 5775 after a crash.
      // Closed with WM_CLOSE only: the report is never sent (no Send click), the process is never killed.
      if (IsCrashReporter(h)) {
        long ck = h.ToInt64();
        if (seen.Contains(ck)) return true;
        seen.Add(ck);
        // Close only the reporter holding OUR port (it inherits it after a crash); another session's stays.
        uint cp; GetWindowThreadProcessId(h, out cp);
        bool det = mode == "detect" || own <= 0 || (int)cp != own;
        if (!det) PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); // WM_CLOSE
        outp.Add("{\\"title\\":\\"" + Esc(Text(h)) + "\\",\\"text\\":\\"\\",\\"buttons\\":[],\\"kind\\":\\"crash_reporter\\",\\"clicked\\":" + (det ? "null" : "\\"WM_CLOSE\\"") + "}");
        return true;
      }
      if (Cls(h) != "#32770" || !IsWorkbench(h)) return true;
      // Parallel Workbenches: only touch the one this MCP client talks to.
      if (own > 0) { uint wp; GetWindowThreadProcessId(h, out wp); if ((int)wp != own) return true; }
      string title = Text(h);
      var labels = new List<string>(); var ids = new List<int>(); var body = new StringBuilder();
      EnumChildWindows(h, delegate(IntPtr c, IntPtr q) {
        string cc = Cls(c); string t = Clean(Text(c));
        if (cc == "Button") { if (t.Length > 0) { labels.Add(t); ids.Add(GetDlgCtrlID(c)); } }
        else if (t.Length > 0) { if (body.Length > 0) body.Append(" "); body.Append(t); }
        return true;
      }, IntPtr.Zero);
      string text = body.ToString();
      string all = (title + " " + text).ToLowerInvariant();
      string kind = "other"; int pick = -1;
      bool isSave = (all.Contains("save") || all.Contains("enregistr") || all.Contains("sauvegard") || all.Contains("changes") || all.Contains("modif"))
                    && Find(labels, ids, SAVE) >= 0 && Find(labels, ids, DISCARD) >= 0;
      int ign = Find(labels, ids, IGNORE);
      // "file changed outside the editor, reload?" (scripts edited by Claude): always reload, Benji 2026-11-19
      bool isReload = (all.Contains("reload") || all.Contains("recharg") || all.Contains("changed outside") || all.Contains("modified outside") || all.Contains("modifié en dehors") || all.Contains("modifie en dehors"))
                      && Find(labels, ids, SAVE) >= 0;
      // "X.fbx is ambiguous, register as model or animation?" (skinned FBX): FH never imports animations as FBX -> always "as Model", Benji 2026-11-28
      int asModel = -1;
      for (int i = 0; i < labels.Count; i++) { if (labels[i].ToLowerInvariant().Replace("&", "").Contains("as model")) asModel = i; }
      // "File data structure of the world is obsolete ... change it now?" when opening an old .ent: always Yes, Benji 2026-11-30
      int yesIdx = -1;
      for (int i = 0; i < labels.Count; i++) { string lb = labels[i].ToLowerInvariant().Replace("&", ""); if (lb == "yes" || lb == "oui") yesIdx = i; }
      if (yesIdx >= 0 && all.Contains("obsolete")) {
        kind = "world_obsolete"; pick = yesIdx;
      } else if (asModel >= 0 && all.Contains("ambiguous")) {
        kind = "fbx_model_or_anim"; pick = asModel;
      } else if (isReload) {
        kind = "reload_prompt"; pick = Find(labels, ids, SAVE);
      } else if (isSave) {
        kind = "save_prompt";
        if (mode == "save") pick = Find(labels, ids, SAVE);
        else if (mode == "discard") pick = Find(labels, ids, DISCARD);
      } else if (ign >= 0 && (title == "Enfusion engine" || all.Contains("assert") || all.Contains("resources are leaking") || all.Contains("leak"))) {
        kind = "assertion"; pick = ign;
      } else if (labels.Count == 1 && Find(labels, ids, OKCLOSE) == 0) {
        kind = "message"; pick = 0;
      }
      if (all.Contains("missing addon") || all.Contains("game addon")) { kind = "missing_addon"; }
      if (mode == "detect") { pick = -1; } // report only, never click
      long key = h.ToInt64();
      if (pick < 0 && seen.Contains(key)) return true; // already reported an untouched dialog
      seen.Add(key);
      string clicked = "null";
      if (pick >= 0) {
        PostMessage(h, 0x0111, new IntPtr(ids[pick]), IntPtr.Zero); // WM_COMMAND(ctrl id)
        clicked = "\\"" + Esc(labels[pick]) + "\\"";
      }
      var bl = new StringBuilder();
      for (int i = 0; i < labels.Count; i++) { if (i > 0) bl.Append(","); bl.Append("\\"").Append(Esc(labels[i])).Append("\\""); }
      outp.Add("{\\"title\\":\\"" + Esc(title) + "\\",\\"text\\":\\"" + Esc(text) + "\\",\\"buttons\\":[" + bl + "],\\"kind\\":\\"" + kind + "\\",\\"clicked\\":" + clicked + "}");
      return true;
    }, IntPtr.Zero);
    return outp;
  }
}
"@
$seen = New-Object 'System.Collections.Generic.HashSet[long]'
$deadline = (Get-Date).AddMilliseconds(__WATCH__)
# Scope to our own Workbench (PID listening on this client's NetApi port). If the port is set but nobody
# listens yet, scan every Workbench but only report (never click in another session's Workbench).
$mode = '__MODE__'; $own = 0
if (__PORT__ -gt 0) {
  $own = [int](Get-NetTCPConnection -LocalPort __PORT__ -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
  if ($own -le 0) { $own = 0; $mode = 'detect' }
}
do {
  foreach ($j in [EmcpScan]::Scan($mode, $seen, $own)) { [Console]::Out.WriteLine("DLG " + $j); [Console]::Out.Flush() }
  # LOCAL PATCH 2026-11-29: Qt message boxes (QMessageBox, e.g. "X.edds is already registered!" over the
  # register progress window) have no Win32 child buttons, so the #32770 pass above misses them. UIA pass,
  # harmless kinds only: single OK/Close -> click; "as Model" (ambiguous FBX) -> click. Others reported.
  try {
    if (-not $script:uiaLoaded) { Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes; $script:uiaLoaded = $true }
    $A = [System.Windows.Automation.AutomationElement]
    $wbPids = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'ArmaReforgerWorkbench*' } | ForEach-Object { $_.Id })
    if ($own -gt 0) { $wbPids = @($own) }
    foreach ($wbPid in $wbPids) {
      $pc = New-Object System.Windows.Automation.AndCondition((New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $wbPid)), (New-Object System.Windows.Automation.OrCondition((New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, 'QMessageBox')), (New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, 'SaveChangesDialog')))))
      foreach ($box in $A::RootElement.FindAll('Descendants', $pc)) {
        $key = [long]$box.Current.NativeWindowHandle; if ($key -eq 0) { $key = [long]$box.GetHashCode() }
        $btnCond = New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
        $btns = @($box.FindAll('Descendants', $btnCond) | Where-Object { $_.Current.Name })
        $labels = @($btns | ForEach-Object { $_.Current.Name -replace '&','' })
        $txt = (@($box.FindAll('Descendants', (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text))) | ForEach-Object { $_.Current.Name } | Where-Object { $_ }) -join ' ')
        $pick = $null; $kind = 'other'
        $asModel = @($btns | Where-Object { ($_.Current.Name -replace '&','') -match '(?i)as model' })
        $yes = @($btns | Where-Object { ($_.Current.Name -replace '&','') -match '^(?i)(yes|oui)$' })
        if ($box.Current.IsOffscreen -or $btns.Count -eq 0) { continue }
        $no = @($btns | Where-Object { ($_.Current.Name -replace '&','') -match '^(?i)(no|non)$' })
        # SaveChangesDialog ("Reload world" / "Loading world": Do you want to save changes?) - Qt, embedded in the World Editor.
        if ($box.Current.ClassName -eq 'SaveChangesDialog') { $kind = 'save_prompt'; if ($mode -eq 'save' -and $yes.Count -ge 1) { $pick = $yes[0] } elseif ($mode -eq 'discard' -and $no.Count -ge 1) { $pick = $no[0] } }
        elseif ($yes.Count -ge 1 -and $txt -match '(?i)obsolete') { $pick = $yes[0]; $kind = 'world_obsolete' }
        elseif ($asModel.Count -ge 1 -and $txt -match '(?i)ambiguous') { $pick = $asModel[0]; $kind = 'fbx_model_or_anim' }
        elseif ($btns.Count -eq 1 -and $labels[0] -match '^(?i)(ok|close|fermer)$') { $pick = $btns[0]; $kind = 'message' }
        if ($mode -eq 'detect' -or $mode -eq 'leave') { if ($kind -eq 'save_prompt') { $pick = $null } }
        if ($mode -eq 'detect') { $pick = $null }
        if (-not $pick -and $seen.Contains($key)) { continue }
        [void]$seen.Add($key)
        $clicked = 'null'
        if ($pick) { try { $pick.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $clicked = (ConvertTo-Json ([string]$pick.Current.Name)) } catch {} }
        $o = '{"title":' + (ConvertTo-Json ([string]$box.Current.Name)) + ',"text":' + (ConvertTo-Json ([string]$txt)) + ',"buttons":' + (ConvertTo-Json -Compress @($labels)) + ',"kind":"' + $kind + '","clicked":' + $clicked + '}'
        [Console]::Out.WriteLine("DLG " + ($o -replace '\\r?\\n',' ')); [Console]::Out.Flush()
      }
    }
  } catch {}
  if ((Get-Date) -ge $deadline) { break }
  Start-Sleep -Milliseconds 500
} while ($true)
`;

export interface DialogWatcher {
  /** Reports seen so far, without stopping. */
  peek(): DialogReport[];
  /** Stop scanning (after one last pass grace) and return every dialog seen. */
  stop(graceMs?: number): Promise<DialogReport[]>;
}

/**
 * Start a scanner process. `watchMs` = 0 does a single pass. The process ends by itself at the
 * deadline; `stop()` ends it early (it only kills our own PowerShell scanner, never the Workbench).
 */
/**
 * @param port NET API port of the Workbench this MCP drives. Clicks only hit the process owning it;
 *   0 or an unresolvable owner = detect only (another session's Workbench is never touched).
 */
export function startDialogWatcher(savePrompt: SavePromptMode, watchMs: number, port = 0): DialogWatcher {
  if (!(Number.isInteger(port) && port > 0)) savePrompt = "detect";
  // replaceAll: __MODE__ and __PORT__ appear several times (replace() only did the first one).
  const script = PS_DIALOG_SCAN.replaceAll("__WATCH__", String(Math.max(0, Math.ceil(watchMs))))
    .replaceAll("__MODE__", savePrompt)
    // detect never clicks: skip the PID lookup (Get-NetTCPConnection costs seconds on error paths).
    .replaceAll("__PORT__", String(savePrompt === "detect" ? 0 : port));
  // The scan script is too big for -EncodedCommand (base64 UTF-16 passes the 32k command-line limit:
  // spawn ENAMETOOLONG), so it runs from a temp .ps1 (UTF-8 with BOM for PowerShell 5.1), deleted on exit.
  const file = join(tmpdir(), `emcp-dlg-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ps1`);
  writeFileSync(file, "﻿" + script, "utf8");
  const reports: DialogReport[] = [];
  let buf = "";
  const proc = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file],
    { windowsHide: true, env: minimalEnv() }
  );
  proc.on("close", () => {
    try { unlinkSync(file); } catch { /* already gone */ }
  });
  proc.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString();
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("DLG ")) continue;
      try {
        reports.push(JSON.parse(line.slice(4)) as DialogReport);
      } catch {
        /* malformed line: ignore */
      }
    }
  });
  proc.on("error", () => {
    /* best-effort */
  });
  const exited = new Promise<void>((r) => {
    if (proc.exitCode !== null) r();
    proc.on("close", () => r());
  });
  return {
    peek: () => reports.slice(),
    async stop(graceMs = 0): Promise<DialogReport[]> {
      if (graceMs > 0) await Promise.race([exited, new Promise((r) => setTimeout(r, graceMs))]);
      if (proc.exitCode === null) {
        try {
          proc.kill();
        } catch {
          /* gone */
        }
      }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
      return reports;
    },
  };
}

/** One scan (or a watch of `watchMs`), waiting for the scanner to finish. */
export async function dismissDialogs(port: number, savePrompt: SavePromptMode = "save", watchMs = 0): Promise<DialogReport[]> {
  const w = startDialogWatcher(savePrompt, watchMs, port);
  // Add-Type compile costs ~1-2 s on top of the watch window.
  return w.stop(watchMs + 15_000);
}

/**
 * Run a Workbench action while a dialog watcher handles the modal boxes it may raise
 * (e.g. a save prompt that would otherwise block the NET API call until a human clicks).
 */
export async function withDialogDismissal<T>(
  port: number,
  action: () => Promise<T>,
  savePrompt: SavePromptMode = "save",
  maxMs = 60_000
): Promise<{ result?: T; error?: unknown; dialogs: DialogReport[] }> {
  const w = startDialogWatcher(savePrompt, maxMs, port);
  let result: T | undefined;
  let error: unknown;
  try {
    result = await action();
  } catch (e) {
    error = e;
  }
  // Keep scanning a little: some boxes pop right after the call returns.
  await new Promise((r) => setTimeout(r, 1500));
  const dialogs = await w.stop();
  return { result, error, dialogs };
}

export function formatDialogReports(dialogs: DialogReport[]): string {
  if (dialogs.length === 0) return "";
  const lines = dialogs.map(
    (d) =>
      `- [${d.kind}] "${d.title}" — ${d.text || "(no text)"} — buttons: ${d.buttons.join(" / ") || "none"} — ` +
      (d.clicked ? `clicked **${d.clicked}**` : "left open")
  );
  return `\n\n**Workbench dialogs**\n${lines.join("\n")}`;
}

/** LOCAL PATCH (wb-launch): why a dialog blocks the Workbench and what to do. */
export function dialogHint(d: DialogReport): string {
  const all = `${d.title} ${d.text}`.toLowerCase();
  if (d.kind === "missing_addon" || all.includes("58d0fb3206b6f859"))
    return "base game addon not found: Workbench started with the wrong cwd / no -addonsDir. Close it, relaunch with C:\\Users\\benbo\\tools\\wb-launch\\wb-launch.ps1 (cwd = game folder + -addonsDir).";
  if (d.kind === "crash_reporter")
    return "Workbench crashed; the Crash Reporter can hold the NET API port. Close it (never Send), then relaunch.";
  if (d.kind === "assertion") return "engine assertion (often 'Resources are leaking!' after a hot-reload): harmless, Ignore.";
  if (d.kind === "save_prompt" || d.kind === "reload_prompt") return "prompt blocks the NET API until answered.";
  if (all.includes("compil") || all.includes("script"))
    return "script error box: fix the script errors (Script Editor Errors pane / console.log).";
  return "modal dialog blocks the Workbench main thread (NET API calls time out until it is closed).";
}

/**
 * Report-only scan: never clicks, never closes the crash reporter. Markdown list of the
 * dialogs Workbench processes currently show, with hints; "" when none.
 */
export async function describeBlockingDialogs(): Promise<string> {
  let dialogs: DialogReport[] = [];
  try {
    dialogs = await dismissDialogs(0, "detect", 0);
  } catch {
    return "";
  }
  if (dialogs.length === 0) return "";
  const lines = dialogs.map(
    (d) =>
      `- [${d.kind}] "${d.title}": ${d.text || "(no text)"} (buttons: ${d.buttons.join(" / ") || "none"})\n  hint: ${dialogHint(d)}`
  );
  return `\n\n**Blocking Workbench dialogs detected (left open)**\n${lines.join("\n")}`;
}

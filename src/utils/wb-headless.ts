/**
 * Headless script compile: a SECOND, windowless Workbench running
 * `-wbModule=ScriptEditor -validate`, whose console.log holds the errors.
 *
 * WHY: the Script Editor's Errors pane is GUI-only and a failed Shift+F7 writes
 * nothing to the running Workbench's log. When the pane cannot be read over UIA
 * (no window, session locked, editor closed), this is the only way to get the
 * error list unattended.
 *
 * The second process gets its own -profile / -logsDir so it does not touch the
 * open Workbench's logs or settings.
 */
import { spawn, execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, statSync, readFileSync, rmSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { loadConfig } from "../config.js";
import { findWorkbenchExe } from "./game-paths.js";
import { startDialogWatcher, type DialogReport } from "./wb-dialogs.js";
import { parseScriptDiagnostics, type CompileReport } from "./wb-log.js";

export interface HeadlessResult {
  status: "ok" | "failed" | "timeout" | "no_exe" | "no_gproj" | "no_log" | "error" | "dialog";
  /** Modal boxes the headless run raised (Missing Addon, save prompt, ...). */
  dialogs?: DialogReport[];
  exitCode: number | null;
  report: CompileReport | null;
  logPath: string | null;
  gproj: string | null;
  elapsedS: number;
  detail?: string;
}

/** Read the -gproj argument of a running Workbench, if any. */
export async function runningWorkbenchGproj(): Promise<string | null> {
  return (await runningWorkbench()).gproj;
}

/** -gproj of every running (non-headless) Workbench. */
export function runningWorkbenchGprojs(): Promise<string[]> {
  const ps =
    "Get-CimInstance Win32_Process -Filter \"Name like 'ArmaReforgerWorkbench%'\" | " +
    "Select-Object -ExpandProperty CommandLine";
  return new Promise((res) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 15_000 }, (err, out) => {
      if (err) return res([]);
      const list: string[] = [];
      for (const line of String(out).split(/\r?\n/)) {
        if (/-validate\b/.test(line)) continue;
        const m = line.match(/-gproj\s+(?:"([^"]+)"|(\S+))/i);
        if (m) list.push(m[1] ?? m[2]);
      }
      res(list);
    });
  });
}

/** exe path and -gproj of a running (non-headless) Workbench. */
export function runningWorkbench(): Promise<{ exe: string | null; gproj: string | null }> {
  const ps =
    "Get-CimInstance Win32_Process -Filter \"Name like 'ArmaReforgerWorkbench%'\" | " +
    "Select-Object -ExpandProperty CommandLine";
  return new Promise((res) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 15_000 }, (err, out) => {
      if (err) return res({ exe: null, gproj: null });
      for (const line of String(out).split(/\r?\n/)) {
        // skip our own headless runs
        if (/-validate\b/.test(line)) continue;
        const m = line.match(/-gproj\s+(?:"([^"]+)"|(\S+))/i);
        const x = line.match(/^\s*(?:"([^"]+\.exe)"|(\S+\.exe))/i);
        if (m || x) return res({ exe: x ? (x[1] ?? x[2]) : null, gproj: m ? (m[1] ?? m[2]) : null });
      }
      res({ exe: null, gproj: null });
    });
  });
}

function findConsoleLog(root: string): string | null {
  let best: { p: string; t: number } | null = null;
  const walk = (d: string, depth: number) => {
    if (depth > 4) return;
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name === "console.log") {
        const t = statSync(p).mtimeMs;
        if (!best || t > best.t) best = { p, t };
      }
    }
  };
  walk(root, 0);
  return best ? (best as { p: string }).p : null;
}

export async function headlessValidate(opts: { gproj?: string; timeoutMs: number; config?: string }): Promise<HeadlessResult> {
  const t0 = Date.now();
  const elapsedS = () => Math.round((Date.now() - t0) / 100) / 10;
  const base = { exitCode: null, report: null, logPath: null } as const;

  const cfg = loadConfig();
  const running = await runningWorkbench();
  const exe = findWorkbenchExe(cfg.workbenchPath) ?? running.exe;
  if (!exe || !existsSync(exe)) return { ...base, status: "no_exe", gproj: null, elapsedS: elapsedS() };

  const gproj = opts.gproj; // no "any running Workbench" fallback: it may be another session's addon
  if (!gproj || !existsSync(gproj)) {
    return { ...base, status: "no_gproj", gproj: gproj ?? null, elapsedS: elapsedS(), detail: "the port owner's -gproj is unknown; pass gproj explicitly" };
  }

  const work = mkdtempSync(join(tmpdir(), "emcp-validate-"));
  const logsDir = join(work, "logs");
  const args = ["-gproj", gproj, "-wbModule=ScriptEditor", "-validate", opts.config ?? "PC", "-profile", work, "-logsDir", logsDir];
  // + the folder holding the gproj's addon (local dependencies such as EnfusionMCP live next to it)
  const extra = [...new Set([
    join(dirname(exe), "addons"),
    join(homedir(), "Documents", "My Games", "ArmaReforger", "addons"),
    join(homedir(), "Documents", "My Games", "ArmaReforgerWorkbench", "addons"),
    dirname(dirname(resolve(gproj))),
  ])].filter((d) => existsSync(d));
  if (extra.length) args.push("-addonsDir", extra.join(","));
  // cwd MUST be the game install: Workbench resolves the base game addon
  // (ArmaReforger.gproj, GUID 58D0FB3206B6F859) via ./addons, else a modal
  // "Missing Addon" box blocks the headless run forever.
  const gameCands = [(cfg as { gamePath?: string }).gamePath, resolve(dirname(exe), "..", "..", "Arma Reforger")]
    .filter((d): d is string => !!d && existsSync(join(d, "addons", "data", "ArmaReforger.gproj")));
  if (!gameCands.length) {
    return { ...base, status: "error", gproj, elapsedS: elapsedS(), detail: "game install (Arma Reforger/addons/data) not found; set ENFUSION_GAME_PATH" };
  }
  const cwd = gameCands[0];

  // A modal box blocks a windowless run forever: watch for them, and abort on any
  // we cannot safely answer (Missing Addon = wrong cwd/addonsDir, never fixed by OK).
  const watcher = startDialogWatcher("detect", opts.timeoutMs + 5_000);
  let blocking: DialogReport | null = null;
  // -validate does NOT exit: Workbench logs the verdict, then opens normally and
  // stays up. Read the verdict from the log and kill our own process.
  let verdict: "ok" | "failed" | null = null;
  const exitCode = await new Promise<number | null | "timeout" | "dialog" | "verdict" | Error>((res) => {
    let proc;
    try {
      proc = spawn(exe, args, { cwd, stdio: "ignore", windowsHide: true });
    } catch (e) {
      return res(e as Error);
    }
    let lastLen = -1;
    const poll = setInterval(() => {
      const d = watcher.peek().find((x) => x.kind === "missing_addon" || x.clicked === null);
      if (d) { blocking = d; clearInterval(poll); clearTimeout(timer); proc.kill(); res("dialog"); return; }
      const lp = findConsoleLog(work);
      if (!lp) return;
      const txt = readFileSync(lp, "utf8");
      if (/Script validation successful/i.test(txt)) verdict = "ok";
      // No explicit failure marker exists: errors are SCRIPT (E) lines after "Compiling
      // Game scripts". Wait until the log stops growing so the list is complete.
      else if (/SCRIPT\s+\(E\)/.test(txt) && txt.length === lastLen) verdict = "failed";
      lastLen = txt.length;
      if (verdict || /Workbench startup took/.test(txt)) {
        clearInterval(poll); clearTimeout(timer); proc.kill(); res("verdict");
      }
    }, 1000);
    const timer = setTimeout(() => { clearInterval(poll); proc.kill(); res("timeout"); }, opts.timeoutMs);
    proc.on("error", (e) => { clearInterval(poll); clearTimeout(timer); res(e); });
    proc.on("exit", (code) => { clearInterval(poll); clearTimeout(timer); res(code); });
  });

  const dialogs = await watcher.stop();
  if (exitCode === "dialog") {
    const b = blocking as DialogReport | null;
    return { ...base, status: "dialog", gproj, elapsedS: elapsedS(), dialogs,
      detail: b ? `blocked by "${b.title}": ${b.text}` : "blocked by a dialog" };
  }
  if (exitCode instanceof Error) {
    return { ...base, status: "error", gproj, elapsedS: elapsedS(), detail: exitCode.message };
  }

  const logPath = findConsoleLog(work);
  const logText = logPath ? readFileSync(logPath, "utf8") : "";
  const report = logPath ? parseScriptDiagnostics(logText) : null;
  // A missing dependency silently drops that addon's scripts: the "success" would be a lie.
  const missingDeps = [...logText.matchAll(/dependency '([0-9A-F]{16})' can't be added/g)].map((m) => m[1]);
  if (report && missingDeps.length) {
    for (const g of new Set(missingDeps)) {
      report.errors.unshift({ severity: "E", file: null, line: null, raw: "", message: `dependency ${g} not found: its scripts were NOT compiled` });
    }
  }
  if (exitCode === "timeout") return { status: "timeout", exitCode: null, report, logPath, gproj, elapsedS: elapsedS() };
  if (!logPath) return { status: "no_log", exitCode: typeof exitCode === "number" ? exitCode : null, report: null, logPath: null, gproj, elapsedS: elapsedS(), detail: `no console.log under ${work}` };

  const code = typeof exitCode === "number" ? exitCode : null;
  // temp profile can be GBs of cache: drop it once the log is parsed
  setTimeout(() => { try { rmSync(work, { recursive: true, force: true }); } catch { /* locked */ } }, 3000);
  const failed = report!.errors.length > 0 || verdict === "failed" || (exitCode !== "verdict" && exitCode !== 0);
  return { status: failed ? "failed" : "ok", exitCode: code, report, logPath, gproj, elapsedS: elapsedS() };
}

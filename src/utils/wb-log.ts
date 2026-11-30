/**
 * Live Workbench log reading.
 *
 * The running Workbench writes to the newest `logs_<ts>` folder under
 * `~/Documents/My Games/ArmaReforgerWorkbench/logs`. Unlike a headless build
 * (which creates a *new* folder we can watch for), that folder already exists,
 * so we track progress by byte offset into `console.log`.
 *
 * Note: the Script Editor's "Validate Scripts" (F7) writes NOTHING to disk —
 * its output only reaches the GUI Debug pane. "Validate and Reload Scripts"
 * (Shift+F7) is the only variant that logs, which is why wb_compile uses it.
 */

import { existsSync, readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { homedir } from "node:os";

export const WB_LOGS_DIR = join(
  homedir(),
  "Documents",
  "My Games",
  "ArmaReforgerWorkbench",
  "logs"
);

/** Markers bounding one Shift+F7 cycle in console.log. */
export const RELOAD_START_RE = /SCRIPT\s+:\s+Reloading game scripts/;
export const RELOAD_END_RE = /PROFILING\s+:\s+Reloading game scripts took:\s*([\d.]+)\s*ms/;

/** Hot-reload always discards the old VM state; these are noise, not errors. */
const LEAK_NOISE_RE = /Leaked '.*' script instance/;

export interface ScriptDiagnostic {
  severity: "E" | "W";
  /** Script-relative path, e.g. "Scripts/Game/Foo.c". Null when the engine gave no location. */
  file: string | null;
  line: number | null;
  message: string;
  raw: string;
}

export interface CompileReport {
  errors: ScriptDiagnostic[];
  warnings: ScriptDiagnostic[];
  /** Warnings dropped because they did not match the path filter. */
  warningsFiltered: number;
  /** Milliseconds reported by the engine for the whole reload, if seen. */
  engineMs: number | null;
}

/**
 * Newest-*mtime* `logs_` folder — NOT newest name. Workbench keeps writing into
 * the folder it created at startup, so name order can lie after midnight or
 * when an older session is still alive.
 */
export function findActiveLogDir(): string | null {
  try {
    if (!existsSync(WB_LOGS_DIR)) return null;
    let best: string | null = null;
    let bestMs = -1;
    for (const name of readdirSync(WB_LOGS_DIR)) {
      if (!name.startsWith("logs_")) continue;
      const full = join(WB_LOGS_DIR, name);
      try {
        const st = statSync(full);
        if (st.isDirectory() && st.mtimeMs > bestMs) {
          best = full;
          bestMs = st.mtimeMs;
        }
      } catch {
        /* skip unreadable entry */
      }
    }
    return best;
  } catch {
    return null;
  }
}

/** Current byte length of a file, or 0 if it does not exist. */
export function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Read a file from `offset` to EOF.
 *
 * Uses a positional read rather than readFileSync so a multi-hundred-KB
 * console.log is not re-read in full on every poll.
 */
export function readFrom(path: string, offset: number): string {
  let fd: number | null = null;
  try {
    const size = fileSize(path);
    if (size <= offset) return "";
    fd = openSync(path, "r");
    const buf = Buffer.alloc(size - offset);
    const read = readSync(fd, buf, 0, buf.length, offset);
    return buf.toString("utf-8", 0, read);
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Parse `SCRIPT (E)` / `SCRIPT (W)` lines.
 *
 * Engine format is either
 *   `SCRIPT    (W): @"Scripts/Game/Foo.c,165": 'Bar' is obsolete`
 * or, with no location,
 *   `SCRIPT    (E): Virtual Machine Exception`
 */
export function parseScriptDiagnostics(
  text: string,
  warningPathFilter?: RegExp
): CompileReport {
  const errors: ScriptDiagnostic[] = [];
  const warnings: ScriptDiagnostic[] = [];
  let warningsFiltered = 0;
  let engineMs: number | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const endMatch = rawLine.match(RELOAD_END_RE);
    if (endMatch) engineMs = parseFloat(endMatch[1]);

    const m = rawLine.match(/SCRIPT\s+\((E|W)\):\s*(.*)$/);
    if (!m) continue;

    const severity = m[1] as "E" | "W";
    let body = m[2].trim();
    if (LEAK_NOISE_RE.test(body)) continue;

    let file: string | null = null;
    let line: number | null = null;
    // Hot-reload format: @"file,line": msg   — validate format: file(line): warning|error: msg
    const loc =
      body.match(/^@"([^"]+?),(\d+)":\s*(.*)$/) ??
      body.match(/^(\S[^(]*\.c)\((\d+)\):\s*(?:warning|error)?:?\s*(.*)$/i);
    if (loc) {
      file = loc[1];
      line = parseInt(loc[2], 10);
      body = loc[3].trim();
    }

    const diag: ScriptDiagnostic = { severity, file, line, message: body, raw: rawLine.trim() };
    if (severity === "E") {
      errors.push(diag);
    } else if (warningPathFilter && !warningPathFilter.test(file ?? "")) {
      warningsFiltered++;
    } else {
      warnings.push(diag);
    }
  }

  return { errors, warnings, warningsFiltered, engineMs };
}

/** Format one diagnostic as `Scripts/Game/Foo.c:165 — message`. */
export function formatDiagnostic(d: ScriptDiagnostic): string {
  if (d.file) return `\`${d.file}:${d.line}\` — ${d.message}`;
  return d.message;
}

export interface PortLogDir {
  dir: string | null;
  /** How the folder was picked: "port" = matched to the Workbench on that port; "newest" = fallback (may be another session's). */
  how: "port" | "newest";
  gproj?: string;
}

/** logs_YYYY-MM-DD_HH-MM-SS -> epoch ms (local time), or NaN. */
function logDirTime(name: string): number {
  const m = name.match(/logs_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : NaN;
}

/**
 * Log folder of the Workbench listening on `port`, so that each Claude session (one Workbench per
 * project/port) reads ITS log and not the newest folder of another session. The PID's -gproj is
 * matched against the "CLI Params" at the top of each recent console.log; when several folders match
 * (same project opened twice), the one created closest to the process start wins.
 */
/**
 * Log folder of THIS MCP's Workbench: the folder created when the port owner started (exact, via its PID
 * start time), else the command-line match of findLogDirForPort, else its flagged "newest" fallback.
 */
export async function ownLogDirFor(
  client: { port: number; ownLogDir(root: string): Promise<string | undefined> }
): Promise<PortLogDir> {
  const own = await client.ownLogDir(WB_LOGS_DIR).catch(() => undefined);
  return own ? { dir: own, how: "port" } : findLogDirForPort(client.port);
}

export function findLogDirForPort(port: number): Promise<PortLogDir> {
  const ps =
    `$c=Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue|Select-Object -First 1;` +
    "if($c){$p=Get-CimInstance Win32_Process -Filter \"ProcessId=$($c.OwningProcess)\";" +
    "[string]$p.CommandLine;([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()}";
  const fallback = (): PortLogDir => ({ dir: findActiveLogDir(), how: "newest" });
  return new Promise((res) =>
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 15_000 }, (e, out) => {
      const lines = String(out ?? "").trim().split(/\r?\n/);
      const m = !e && lines[0]?.match(/-gproj\s+(?:"([^"]+)"|(\S+))/i);
      if (!m) return res(fallback());
      const gprojRaw = m[1] ?? m[2];
      const gproj = gprojRaw.replace(/\\/g, "/").toLowerCase();
      const started = parseInt(lines[1] ?? "", 10);
      try {
        const cands: { dir: string; t: number }[] = [];
        const dirs = readdirSync(WB_LOGS_DIR).filter((n) => n.startsWith("logs_"))
          .map((n) => ({ n, d: join(WB_LOGS_DIR, n), mt: statSync(join(WB_LOGS_DIR, n)).mtimeMs }))
          .sort((a, b) => b.mt - a.mt).slice(0, 12);
        for (const { n, d } of dirs) {
          const p = join(d, "console.log");
          if (!existsSync(p)) continue;
          const head = readFrom(p, 0).slice(0, 4000).replace(/\\/g, "/").toLowerCase();
          if (head.includes(gproj)) cands.push({ dir: d, t: logDirTime(n) });
        }
        if (cands.length) {
          if (Number.isFinite(started) && cands.length > 1) {
            const dist = (c: { t: number }) => (Number.isFinite(c.t) ? Math.abs(c.t - started) : Infinity);
            cands.sort((a, b) => dist(a) - dist(b));
          }
          return res({ dir: cands[0].dir, how: "port", gproj: gprojRaw });
        }
      } catch { /* fall back */ }
      res(fallback());
    })
  );
}

/** One-line note to append when the log could not be tied to this session's Workbench. */
export function logPickNote(p: PortLogDir, port: number): string {
  return p.how === "port"
    ? ""
    : `\n\n> Note: no Workbench log matched port ${port}; read the newest logs_ folder instead, which may belong to another session.`;
}

/**
 * Play state read from a Workbench console.log: "play" when the last game marker is
 * "Entered <x> game state." and "edit" when it is "Game destroyed." (null = no marker).
 * Needed because WorldEditorAPI stays non-null during play-in-editor, so handlers can't tell.
 */
export function playStateFromLog(logDir: string | null): "play" | "edit" | null {
  if (!logDir) return null;
  const f = join(logDir, "console.log");
  const size = fileSize(f);
  if (size <= 0) return null;
  const txt = readFrom(f, Math.max(0, size - 4 * 1024 * 1024));
  const a = txt.lastIndexOf("game state.");
  const b = txt.lastIndexOf("Game destroyed.");
  if (a < 0 && b < 0) return null;
  return a > b ? "play" : "edit";
}

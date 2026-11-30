/**
 * wb_game_screenshot: capture the rendered frame (System.MakeScreenshot, BMP),
 * convert it to a downscaled PNG and return it as an image.
 *
 * wb_play_test: enter play mode on the world open in the World Editor, watch
 * console.log for a pass / fail pattern, optionally screenshot, then stop.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { WorkbenchClient } from "../workbench/client.js";
import { guardUserFocus, unsavedWorldRefusal } from "../utils/wb-focus-guard.js";
import { formatConnectionStatus } from "../workbench/status.js";
import { pidForPort, captureWindow } from "../utils/wb-window-capture.js";
import { findLogDirForPort, fileSize, readFrom, parseScriptDiagnostics, formatDiagnostic } from "../utils/wb-log.js";

const SHOT_DIR = join(tmpdir(), "emcp-shots");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** image -> PNG, longest side <= maxSide. Returns the PNG path. */
function resizeToPng(bmp: string, png: string, maxSide: number): Promise<string> {
  const ps =
    "Add-Type -AssemblyName System.Drawing;" +
    `$i=[System.Drawing.Image]::FromFile('${bmp.replace(/'/g, "''")}');` +
    `$s=[Math]::Min(1.0, ${maxSide} / [Math]::Max($i.Width,$i.Height));` +
    "$w=[int]($i.Width*$s);$h=[int]($i.Height*$s);" +
    "$b=New-Object System.Drawing.Bitmap $w,$h;$g=[System.Drawing.Graphics]::FromImage($b);" +
    "$g.InterpolationMode='HighQualityBicubic';$g.DrawImage($i,0,0,$w,$h);" +
    `$b.Save('${png.replace(/'/g, "''")}',[System.Drawing.Imaging.ImageFormat]::Png);$g.Dispose();$b.Dispose();$i.Dispose()`;
  return new Promise((res, rej) =>
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 30_000 }, (e, _o, err) =>
      e ? rej(new Error(String(err || e.message))) : res(png)
    )
  );
}

/** Wait until the file exists and its size is stable. */
async function waitStable(p: string, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  let last = -1;
  while (Date.now() < end) {
    if (existsSync(p)) {
      const s = statSync(p).size;
      if (s > 0 && s === last) return true;
      last = s;
    }
    await sleep(300);
  }
  return false;
}

/** console.log of the Workbench listening on `port` (see findLogDirForPort). */
async function logForPort(port: number): Promise<string | null> {
  const p = await findLogDirForPort(port);
  return p.dir ? join(p.dir, "console.log") : null;
}

export async function takeScreenshot(client: WorkbenchClient, maxSide = 1280): Promise<{ png: string; data: string }> {
  mkdirSync(SHOT_DIR, { recursive: true });
  // The engine appends the extension itself and writes a PNG ("<path>.png").
  const base = join(SHOT_DIR, `shot_${Date.now()}`);
  const r = await client.call<Record<string, unknown>>("EMCP_WB_Screenshot", { path: base.replace(/\\/g, "/") });
  if (r.status !== "ok") throw new Error(String(r.message ?? "screenshot failed"));
  const end = Date.now() + 15_000;
  let raw: string | null = null;
  while (!raw && Date.now() < end) {
    raw = [base + ".png", base + ".bmp", base].find((p) => existsSync(p)) ?? null;
    if (!raw) await sleep(300);
  }
  if (!raw || !(await waitStable(raw, 10_000))) throw new Error(`screenshot file never appeared: ${base}.png`);
  const png = await resizeToPng(raw, base + "_s.png", maxSide);
  try { unlinkSync(raw); } catch { /* keep going */ }
  return { png, data: readFileSync(png).toString("base64") };
}

export function registerWbPlayTest(server: McpServer, client: WorkbenchClient): void {
  server.registerTool(
    "wb_game_screenshot",
    {
      description:
        "Capture what Workbench renders right now (the game view in play mode, the viewport in edit mode) " +
        "and return it as a PNG image. Use after wb_play to check UI / visuals in game.",
      inputSchema: {
        maxSide: z.number().int().min(256).max(3840).default(1280).describe("Longest side of the returned PNG"),
      },
    },
    async ({ maxSide }) => {
      try {
        const { png, data } = await takeScreenshot(client, maxSide);
        return {
          content: [
            { type: "image" as const, data, mimeType: "image/png" },
            { type: "text" as const, text: `Saved: ${png}${formatConnectionStatus(client)}` },
          ],
        };
      } catch (e) {
        return {
          content: [{ type: "text" as const, text: `wb_game_screenshot failed: ${e instanceof Error ? e.message : String(e)}${formatConnectionStatus(client)}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "wb_screenshot",
    {
      description:
        "OS capture of the Workbench window, UI included (menus, HUD, layouts; wb_game_screenshot has the 3D frame only). " +
        "region viewport = the World Editor render view, window = the whole Workbench window. Works when covered, not when minimised.",
      inputSchema: {
        region: z.enum(["viewport", "window"]).default("viewport"),
        maxSide: z.number().int().min(256).max(3840).default(1280).describe("Longest side of the returned PNG"),
      },
    },
    async ({ region, maxSide }) => {
      try {
        const pid = await pidForPort(client.port);
        if (!pid) throw new Error(`no process listening on port ${client.port}`);
        mkdirSync(SHOT_DIR, { recursive: true });
        const png = join(SHOT_DIR, `win_${Date.now()}.png`);
        const info = await captureWindow(pid, png, region, maxSide);
        return {
          content: [
            { type: "image" as const, data: readFileSync(png).toString("base64"), mimeType: "image/png" },
            { type: "text" as const, text: `Saved: ${png} (${info})${formatConnectionStatus(client)}` },
          ],
        };
      } catch (e) {
        return {
          content: [{ type: "text" as const, text: `wb_screenshot failed: ${e instanceof Error ? e.message : String(e)}${formatConnectionStatus(client)}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "wb_play_test",
    {
      description:
        "Automated play test: enters play mode on the world currently open in the World Editor, watches console.log " +
        "for passRegex / failRegex (default fail = script errors / VM exceptions), optionally takes a screenshot, " +
        "then returns to edit mode. Verdict: pass | fail | timeout (timeout = no pass pattern seen; pass when no passRegex and no failure).",
      inputSchema: {
        waitS: z.number().min(3).max(600).default(30).describe("Max seconds to watch after play starts"),
        passRegex: z.string().optional().describe("Log regex meaning success (stops early)"),
        failRegex: z.string().optional().describe("Log regex meaning failure (default: SCRIPT (E) | Virtual Machine Exception)"),
        screenshot: z.boolean().default(true).describe("Take a screenshot at the end (before stop)"),
        settleS: z.number().min(0).max(120).default(8).describe("Seconds to wait after play before the screenshot when passRegex is not set"),
        stopAfter: z.boolean().default(true).describe("Return to edit mode at the end"),
      },
    },
    async ({ waitS, passRegex, failRegex, screenshot, settleS, stopAfter }) => {
      const t0 = Date.now();
      const lines: string[] = [];
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
      const log = await logForPort(client.port);
      const offset = log ? fileSize(log) : 0;
      const passRe = passRegex ? new RegExp(passRegex, "i") : null;
      const failRe = new RegExp(failRegex ?? "SCRIPT\\s+\\(E\\)|Virtual Machine Exception", "i");
      let verdict: "pass" | "fail" | "timeout" = "timeout";
      let hit: string | null = null;
      let played = false;
      try {
        if (client.state.mode === "play") lines.push("- already in play mode: watching the running session");
        else {
          const t0 = Date.now();
          guardUserFocus((await client.portOwnerInfo()).pid ?? 0);
          await client.call("EMCP_WB_EditorControl", { action: "play" }, { timeout: 60_000 });
          { const refused = await unsavedWorldRefusal(t0, 2500); if (refused) throw new Error(refused); }
          played = true;
        }
        const end = Date.now() + waitS * 1000;
        const settleEnd = Date.now() + settleS * 1000;
        while (Date.now() < end) {
          await sleep(1000);
          const txt = log ? readFrom(log, offset) : "";
          // Play never started (e.g. world file not found): always a failure, whatever failRegex says.
          const failLine = txt.split(/\r?\n/).find((l) =>
            /Switching to game mode failed|Unable to set world file/i.test(l) ||
            (failRe.test(l) && !/Leaked '.*' script instance/.test(l)));
          if (failLine) { verdict = "fail"; hit = failLine.trim(); break; }
          if (passRe) {
            const p = txt.split(/\r?\n/).find((l) => passRe.test(l));
            if (p) { verdict = "pass"; hit = p.trim(); break; }
          } else if (Date.now() >= settleEnd) { verdict = "pass"; break; }
        }
        if (screenshot) {
          try {
            const { png, data } = await takeScreenshot(client);
            content.push({ type: "image", data, mimeType: "image/png" });
            lines.push(`- screenshot: ${png}`);
          } catch (e) {
            lines.push(`- screenshot failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      } catch (e) {
        lines.push(`- error: ${e instanceof Error ? e.message : String(e)}`);
        verdict = "fail";
      } finally {
        if (stopAfter && (played || client.state.mode === "play")) {
          try { await client.call("EMCP_WB_EditorControl", { action: "stop" }, { timeout: 30_000 }); lines.push("- returned to edit mode"); }
          catch (e) { lines.push(`- stop failed: ${e instanceof Error ? e.message : String(e)}`); }
        }
      }
      const rep = log ? parseScriptDiagnostics(readFrom(log, offset)) : null;
      const head = [`**Play test: ${verdict.toUpperCase()}** (${Math.round((Date.now() - t0) / 1000)} s)`];
      if (hit) head.push(`- matched: \`${hit.slice(0, 300)}\``);
      if (!log) head.push("- no Workbench console.log found: log patterns not checked");
      if (rep) {
        head.push(`- script errors: ${rep.errors.length}, warnings: ${rep.warnings.length}`);
        for (const d of rep.errors.slice(0, 15)) head.push(`  - ${formatDiagnostic(d)}`);
      }
      content.unshift({ type: "text", text: [...head, ...lines].join("\n") + formatConnectionStatus(client) });
      return { content, ...(verdict === "fail" ? { isError: true } : {}) };
    }
  );
  server.registerTool(
    "wb_layout_preview",
    {
      description:
        "Render a .layout (or open a menu by ChimeraMenuPreset name) over the game view and return a screenshot. " +
        "Enters play mode if needed, shows the layout, waits, captures, removes it, and stops play if it started it. " +
        "Use to check UI layouts visually without hand-testing.",
      inputSchema: {
        layout: z.string().optional().describe("Layout resource path, e.g. UI/layouts/HUD/MyHud.layout (or {GUID}path)"),
        menu: z.string().optional().describe("ChimeraMenuPreset enum name to open instead of a layout"),
        waitS: z.number().min(0).max(60).default(4).describe("Seconds to wait after showing before the capture"),
        bootS: z.number().min(5).max(180).default(60).describe("Max seconds to wait for the game world to load after entering play mode"),
        maxSide: z.number().int().min(256).max(3840).default(1280),
        stopAfter: z.boolean().default(true).describe("Return to edit mode if this tool started play"),
      },
    },
    async ({ layout, menu, waitS, bootS, maxSide, stopAfter }) => {
      const lines: string[] = [];
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
      if (!layout === !menu) {
        return { content: [{ type: "text" as const, text: "Pass exactly one of layout / menu" }], isError: true };
      }
      let played = false;
      let ok = true;
      try {
        // Ask the handler first: it knows whether a game is really running
        // (client.state.mode reports "play" when no world is open).
        const req = layout ? { action: "show", path: layout } : { action: "menu", path: menu };
        let r = await client.call<Record<string, unknown>>("EMCP_WB_LayoutPreview", req);
        if (r.status === "not_ready") {
          const t0 = Date.now();
          guardUserFocus((await client.portOwnerInfo()).pid ?? 0);
          await client.call("EMCP_WB_EditorControl", { action: "play" }, { timeout: 60_000 });
          { const refused = await unsavedWorldRefusal(t0, 2500); if (refused) throw new Error(refused); }
          played = true;
        }
        // the world loads asynchronously after "play": retry until the handler says ready
        const readyEnd = Date.now() + bootS * 1000;
        while (r.status === "not_ready" && Date.now() < readyEnd) {
          await sleep(1000);
          r = await client.call<Record<string, unknown>>("EMCP_WB_LayoutPreview", req);
        }
        lines.push(`- ${r.status}: ${r.message}`);
        if (r.status !== "ok") ok = false;
        else {
          await sleep(waitS * 1000);
          // OS capture: the engine screenshot has no UI in it
          const pid = await pidForPort(client.port);
          if (!pid) throw new Error(`no process listening on port ${client.port}`);
          mkdirSync(SHOT_DIR, { recursive: true });
          const png = join(SHOT_DIR, `layout_${Date.now()}.png`);
          const info = await captureWindow(pid, png, "viewport", maxSide);
          content.push({ type: "image", data: readFileSync(png).toString("base64"), mimeType: "image/png" });
          lines.push(`- screenshot: ${png} (${info})`);
        }
      } catch (e) {
        ok = false;
        const msg = e instanceof Error ? e.message : String(e);
        lines.push(`- error: ${msg}`);
        if (/EMCP_WB_LayoutPreview/.test(msg)) lines.push("- handler missing: restart Workbench so the EnfusionMCP addon's new NetApi handler loads");
      } finally {
        try { await client.call("EMCP_WB_LayoutPreview", { action: "clear" }); } catch { /* not in play */ }
        if (stopAfter && played) {
          try { await client.call("EMCP_WB_EditorControl", { action: "stop" }, { timeout: 30_000 }); lines.push("- returned to edit mode"); }
          catch (e) { lines.push(`- stop failed: ${e instanceof Error ? e.message : String(e)}`); }
        }
      }
      content.unshift({ type: "text", text: [`**Layout preview: ${ok ? "OK" : "FAILED"}**`, ...lines].join("\n") + formatConnectionStatus(client) });
      return { content, ...(ok ? {} : { isError: true }) };
    }
  );
}

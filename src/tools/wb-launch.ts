import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { basename, dirname, join, resolve } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import type { Config } from "../config.js";
import { ADDONS_DIRS_NOT_APPLIED, WORLD_STALE, WORLD_STALE_TOOLS, handlerGitState, type WorkbenchClient } from "../workbench/client.js";
import { addonsDirsError } from "../workbench/cli.js";
import { formatConnectionStatus } from "../workbench/status.js";
import { findPids, killPids, sleep } from "../utils/process.js";
import { readWorld, saveRefusal } from "./wb-editor.js";
import { isOwned } from "../utils/instances.js";

export const DEFAULT_NET_API_PORT = 5775;

/**
 * Workbench reads its NET API port (registry NetAPI_Port) only when it starts, so a Workbench
 * launched from here would listen on 5775, not on a per-project port.
 */
export function portLaunchRefusal(port: number): string {
  return (
    `**Launch refused** — the NET API port is ${port} (ENFUSION_WORKBENCH_PORT, config or .wb-port) and nothing answers there. ` +
    `Workbench reads its port from the registry only at start, so a Workbench started from here would listen on ${DEFAULT_NET_API_PORT}. ` +
    "Start it with the launcher `tools/wb-launch/wb-launch.ps1` from finesthourdemo/fh-claude, which sets the port before the start, then call wb_launch again."
  );
}

export function registerWbLaunch(
  server: McpServer,
  config: Config,
  client: WorkbenchClient
): void {
  server.registerTool(
    "wb_launch",
    {
      description:
        "Start Workbench on one project and install the MCP handler scripts into that addon " +
        "(Scripts/WorkbenchGame/EnfusionMCP/), then wait for the NET API. In a git repo it first adds that folder to the " +
        "repo's local exclude file (.git/info/exclude) and refuses if handler files are committed. Pass gprojPath; without it the server " +
        "picks ENFUSION_DEFAULT_MOD or the first .gproj under the project path, never one in ENFUSION_PROTECTED_ADDONS. " +
        "A protected gprojPath opens only when it already holds the handlers (nothing is written into it); otherwise it is refused. If a Workbench already answers on " +
        "the NET API, nothing is started or closed. When gprojPath is a different project than the one that Workbench has open, " +
        "wb_launch refuses and names it (PID, project, started by this MCP or not). With the same project, or without gprojPath, " +
        "it shares that Workbench and says which one answers. If the project it has open cannot be read, it shares it and says " +
        "\"project unknown\". If one is running but not answering it refuses to start another. A launch is refused, before anything is written or started, when the " +
        "project or one of its dependencies exists as two copies with the same GUID in the -addonsDir folders (addonsDirs, else ENFUSION_ADDONS_DIR), " +
        "or when under 4 GB of memory is free; under 9 GB free it starts and the reply carries a warning. Check that nobody else is using Workbench first. When done, call wb_cleanup to remove the " +
        "handler scripts from the mod before the user publishes.",
      inputSchema: {
        gprojPath: z
          .string()
          .optional()
          .describe(
            "Path to a .gproj file to open directly. Skips the Workbench launcher screen and goes straight " +
            "into the World Editor. Handler scripts are copied into the mod so all wb_* tools work; a protected addon " +
            "(ENFUSION_PROTECTED_ADDONS) is never written to and must already hold them. " +
            "If omitted, the server falls back to ENFUSION_DEFAULT_MOD or the first .gproj it finds that is not protected."
          ),
        unattended: z
          .boolean()
          .optional()
          .describe(
            "Start Workbench with -noThrow, which Bohemia documents as disabling error message dialogs (asserts, crashes). " +
            "Untested on a GUI Workbench and on Script Authorization prompts; use only for unattended runs."
          ),
        worldPath: z
          .string()
          .optional()
          .describe(
            "A world (.ent) of the opened project to load in the World Editor at start (-wbModule=WorldEditor -run -load). " +
            "Needs gprojPath or ENFUSION_DEFAULT_MOD. Only on a fresh start: a running Workbench does not switch worlds."
          ),
        addonsDirs: z
          .array(z.string())
          .optional()
          .describe(
            "Folders for -addonsDir on this launch (read only), in place of ENFUSION_ADDONS_DIR (an empty list [] counts as omitted: ENFUSION_ADDONS_DIR applies); each an existing absolute folder with no quote or comma. " +
            "Use a mission folder that holds the addon and junctions to its dependencies to load that copy and no other. " +
            "Only on a fresh start: a running or starting Workbench keeps its own, and the reply says addonsDirs was not applied."
          ),
      },
    },
    async ({ gprojPath, unattended, worldPath, addonsDirs }) => {
      try {
        const badDirs = addonsDirs ? addonsDirsError(addonsDirs) : null;
        if (badDirs) return { content: [{ type: "text" as const, text: badDirs }], isError: true };
        const alreadyRunning = await client.ping();
        const who = alreadyRunning ? await client.answeringWorkbench(gprojPath) : undefined;
        if (who?.refuse) {
          return { content: [{ type: "text" as const, text: `${who.refuse}${formatConnectionStatus(client)}` }], isError: true };
        }
        if (!alreadyRunning && client.port !== DEFAULT_NET_API_PORT) return { content: [{ type: "text" as const, text: portLaunchRefusal(client.port) }], isError: true };
        const gitNote = alreadyRunning ? undefined : await client.ensureRunning(gprojPath, unattended, worldPath, ...(addonsDirs ? [addonsDirs] : [])); // without addonsDirs the call keeps its three arguments

        // Remember which addon was requested so other tools default to it (not after a refused launch)
        if (gprojPath) {
          config.defaultMod = basename(dirname(resolve(gprojPath)));
          config.launchedGproj = resolve(gprojPath);
        } else if (!who) {
          config.launchedGproj = undefined; // a fresh launch of the default addon
        }

        // "Ready" needs it too: ensureRunning may find the marked Workbench answering after the first ping failed.
        const tools = (await client.worldStaleLine("EMCP_WB_GetState", {})) ? WORLD_STALE_TOOLS : "All `wb_*` tools are available.";
        if (who) {
          const notOpened = worldPath
            ? `\n\nworldPath was not opened: a running Workbench does not switch worlds here. Open it with **wb_open_resource**, or close Workbench and launch again.`
            : "";
          const notApplied = addonsDirs?.length ? `\n\n${ADDONS_DIRS_NOT_APPLIED("Workbench is already running")}` : "";
          return {
            content: [
              {
                type: "text" as const,
                text: `**Workbench Already Running**: NET API is responding. ${tools}\n\n${who.line}${notOpened}${notApplied}${formatConnectionStatus(client)}`,
              },
            ],
          };
        }

        const modDir = gprojPath ? dirname(resolve(gprojPath)) : null;
        const isProtected = !!modDir && client.isProtectedMod(modDir);
        const stale = isProtected ? client.staleHandlers(modDir!) : [];
        const note = isProtected
          ? `\n\nProtected addon: handlers already present, nothing written.` +
            (stale.length ? `\n\n**Warning:** stale handlers, refresh by hand (missing or different from the bundled copy): ${stale.join(", ")}` : "")
          : modDir
          ? `\n\nNote: Handler scripts were copied to ${modDir}/Scripts/WorkbenchGame/EnfusionMCP/. ` +
            `Call **wb_cleanup** with the mod directory path when done to remove them before publishing.`
          : "";
        // Not verified here (no handler for it yet): the caller confirms with wb_state.
        const world = worldPath ? `\n\nWorld requested at start: ${worldPath}. Confirm it loaded with **wb_state**.` : "";

        return {
          content: [
            {
              type: "text" as const,
              text: `**Workbench Ready**: launched, ${isProtected ? "handler scripts present" : "handler scripts installed"}, NET API responding. ${tools}${world}${note}${gitNote ? `\n\n${gitNote}` : ""}${formatConnectionStatus(client)}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `**Launch Failed**\n\n${msg}${formatConnectionStatus(client)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "wb_close",
    {
      description:
        "Close a Workbench this MCP session started (recorded at launch); any other Workbench is refused and left running. " +
        "By default saves the open world first and exits cleanly through the NET API (skipped while another Workbench runs, " +
        "because that one may own the NET API port); force=true kills the owned process if it does not exit. " +
        "save=false closes without saving and without a check: Workbench asks nothing, and the unsaved edits are lost. " +
        "When the default save cannot happen (an unnamed world, play mode, prefab edit mode, a packed world, a world file in the game or Tools folders or the Workshop cache, or a world left unstable by a refused open), it closes without saving instead, " +
        "and unless force=true it first refuses, without closing, a world with unsaved changes (local Workbench on Windows only), because the edits would be lost. " +
        "While another Workbench runs, the close is by window and Workbench asks \"World editor - closing\" for a world with unsaved changes, a dialog that blocks every MCP call, so unless force=true that is refused too. " +
        "When a layer made with wb_layers has not been saved, a close that does not save adds a line that the layer is dropped.",
      inputSchema: {
        save: z.boolean().default(true).describe("Save the open world before exiting (default true)"),
        force: z.boolean().default(false).describe("Kill the process if it does not exit on its own (unsaved work is lost)"),
      },
    },
    async ({ save, force }) => {
      const image = "ArmaReforgerWorkbenchSteamDiag.exe";
      const pids = findPids(image);
      if (pids.length === 0) {
        return { content: [{ type: "text" as const, text: "Workbench is not running." }] };
      }
      const owned = pids.filter((pid) => isOwned(pid));
      const others = pids.filter((pid) => !owned.includes(pid));
      const untouched = others.length
        ? ` Not touched: Workbench pid ${others.join(", ")}, not started by this MCP session; close it in Workbench or ask whoever uses it.`
        : "";
      if (!owned.length) {
        return { content: [{ type: "text" as const, text: `**Not closed.**${untouched}` }], isError: true };
      }
      // The exit handler saves the world it is asked to, also into a packed or game folder: when wb_save would refuse, send save=false instead (live check on 1.9.0.37: Exit raises no prompt).
      // A world read that fails (no world open, a dialog, an old handler) changes nothing: the close goes ahead as asked.
      let sendSave = save;
      let cannotSave = "";
      let noWorld = false;
      if (save && !others.length) {
        const world = await readWorld(client, "");
        // A refused open left the world unstable (B-181): Save() there is untested and the save guard cannot read the world, so it cannot save.
        if ("error" in world && world.error.includes(WORLD_STALE)) {
          sendSave = false;
          cannotSave = "A refused open left the world in this Workbench unstable, so saving it could crash Workbench.";
        }
        const refusal = "info" in world ? saveRefusal(world.info, config) : null;
        if (refusal) {
          sendSave = false;
          cannotSave = refusal.text;
          // worldInfo answers an empty path both for an unnamed world and with no world loaded; the unnamed advice is wrong for the second
          noWorld = refusal.otherWorld && "info" in world && world.info.worldPath === "";
        }
      }
      // save=false is the user's discard (no prompt on 1.9.0.37). A close the user wanted to save but cannot, and a window close for another Workbench (raises "World editor - closing" on 1.9.0.37), check first.
      // With another Workbench running, only a port owner that is ours can be judged.
      let guard: Awaited<ReturnType<typeof client.checkUnsaved>>;
      if (!force && others.length) {
        guard = await client.checkUnsaved(
          "Closing Workbench now would show Workbench's \"World editor - closing\" prompt, which blocks every MCP call until a person answers it. Run wb_save first, or save or discard the changes in Workbench, then try again.",
          'if the current world has unsaved edits, Workbench will show a blocking "World editor - closing" prompt.',
          owned
        );
      } else if (!force && cannotSave) {
        guard = await client.checkUnsaved(
          `${cannotSave} Closing now would lose the unsaved changes. Do what that says if it names a step, or save the world by hand in Workbench (File > Save World As, in your own addon), then close again; force=true closes and discards them.`,
          "if the current world has unsaved edits, closing now loses them."
        );
      }
      if (guard && "refuse" in guard) return { content: [{ type: "text" as const, text: guard.refuse }], isError: true };
      const alive = () => findPids(image).filter((pid) => owned.includes(pid));
      const notes: string[] = guard ? [guard.warn] : [];
      // A close that saves writes the layer; any other drops it.
      const layer = sendSave && !others.length ? "" : await client.layerWarning();
      if (layer) notes.push(layer);
      if (others.length) {
        notes.push("NET API exit skipped (another Workbench may be the one answering on the NET API port).");
      } else {
        try {
          const r = await client.call<Record<string, unknown>>("EMCP_WB_Exit", { save: sendSave }, { timeout: 20_000 });
          const nothing = "Nothing saved (no world open or save refused).";
          notes.push(sendSave ? (r.saved ? "World saved." : nothing) : noWorld ? nothing : cannotSave ? `Nothing was saved: ${cannotSave}` : "Closed without saving.");
        } catch (e) {
          // In edit mode the handler exits at once, so the connection drops before it answers.
          await sleep(1500);
          if (alive().length) notes.push(`NET API exit failed (${e instanceof Error ? e.message : String(e)}).`);
        }
        for (let i = 0; i < 10 && alive().length; i++) await sleep(500);
      }
      // Each polite close shuts one top-level window, so repeat it while waiting.
      for (let i = 0; i < 20 && alive().length; i++) {
        if (i % 4 === 0) killPids(alive());
        await sleep(500);
      }
      if (alive().length && force) {
        // Re-check ownership right before the kill: a PID can be reused while we waited.
        killPids(alive().filter((pid) => isOwned(pid)), true);
        await sleep(1000);
        notes.push("Process killed (force).");
      }
      const still = alive().length > 0;
      return {
        content: [{
          type: "text" as const,
          text: still
            ? `**Workbench is still running**: it may be showing a dialog. ${notes.join(" ")} Retry with force=true to kill it.${untouched}`
            : `**Workbench closed.** ${notes.join(" ")}${untouched}`,
        }],
        ...(still ? { isError: true as const } : {}),
      };
    }
  );

  // Cleanup tool to remove handler scripts after Workbench work is done
  server.registerTool(
    "wb_cleanup",
    {
      description:
        "Remove the temporary EnfusionMCP handler scripts from mod directories. " +
        "Removes the MCP's own EMCP_* handler files from addons; other scripts in that folder stay. " +
        "Call this after finishing Workbench work and before the user publishes their mod. " +
        "Handlers are injected into whichever mod is open at the time, so they accumulate across " +
        "unrelated addons over many sessions — call with NO arguments to list every addon that " +
        "currently has them (safe, read-only), then pass all=true to clear them all, or modDir to " +
        "clear just one. Safe to call even if scripts were never installed.",
      inputSchema: {
        modDir: z
          .string()
          .optional()
          .describe("Path to a single mod's root directory (the folder containing the .gproj file). Omit to list, or use with all=true to clear everything."),
        all: z
          .boolean()
          .optional()
          .describe("Remove handler scripts from EVERY addon that has them. Run with no arguments first to see the list."),
      },
    },
    async ({ modDir, all }) => {
      // No target named: report what is installed rather than guessing. Clearing 20+
      // directories is not something to do implicitly off an empty call.
      if (!modDir && !all) {
        const installed = client.listInstalledHandlerMods();
        if (installed.length === 0) {
          return {
            content: [{
              type: "text" as const,
              text: `**No handler scripts installed** in any addon under the configured project path. Nothing to clean.${formatConnectionStatus(client)}`,
            }],
          };
        }
        const lines = [
          `**Handler scripts are installed in ${installed.length} addon${installed.length === 1 ? "" : "s"}**`,
          ``,
          `These are injected automatically so Workbench compiles the NET API handlers. They are`,
          `harmless locally, but they ship with the mod if it is published.`,
          ``,
          ...installed.map((m) => `- \`${m.modDir}\` *(${m.fileCount} files${m.protected ? ", protected: kept" : ""})*`),
          ``,
          `Pass \`all: true\` to remove them from all ${installed.length}, or \`modDir\` for a single one.`,
        ];
        return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
      }

      if (all) {
        const installed = client.listInstalledHandlerMods();
        if (installed.length === 0) {
          return {
            content: [{
              type: "text" as const,
              text: `**Nothing to clean** — no addon under the project path has handler scripts.${formatConnectionStatus(client)}`,
            }],
          };
        }
        const cleaned: string[] = [];
        const failed: string[] = [];
        const kept = installed.filter((m) => m.protected).map((m) => m.modDir);
        for (const mod of installed) {
          if (mod.protected) continue;
          try {
            if (client.cleanupHandlerScripts(mod.modDir)) cleaned.push(mod.modDir);
          } catch (e) {
            failed.push(`${mod.modDir} — ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        const lines = [`**Cleanup Complete** — handler scripts removed from ${cleaned.length} addon${cleaned.length === 1 ? "" : "s"}.`, ``];
        lines.push(...cleaned.map((c) => `- \`${c}\``));
        if (kept.length > 0) {
          lines.push(``, `**Kept (protected, ENFUSION_PROTECTED_ADDONS):**`, ...kept.map((k) => `- \`${k}\``));
        }
        if (failed.length > 0) {
          lines.push(``, `**Failed (${failed.length}):**`, ...failed.map((f) => `- ${f}`));
        }
        return {
          content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }],
          ...(failed.length > 0 ? { isError: true as const } : {}),
        };
      }

      modDir = modDir as string;
      // Resolve to absolute path and validate
      const resolvedModDir = resolve(modDir);
      if (!existsSync(resolvedModDir)) {
        return {
          content: [{
            type: "text" as const,
            text: `**Error:** Directory not found: ${modDir}${formatConnectionStatus(client)}`,
          }],
        isError: true,
        };
      }
      const hasGproj = readdirSync(resolvedModDir).some(f => f.endsWith(".gproj"));
      if (!hasGproj) {
        return {
          content: [{
            type: "text" as const,
            text: `**Error:** "${resolvedModDir}" does not appear to be a mod directory (no .gproj file found). Provide the mod root directory containing the .gproj file.${formatConnectionStatus(client)}`,
          }],
        isError: true,
        };
      }

      if (client.isProtectedMod(resolvedModDir)) {
        return {
          content: [{
            type: "text" as const,
            text: `**Refused:** ${resolvedModDir} is a protected addon (ENFUSION_PROTECTED_ADDONS); its handler scripts are kept.${formatConnectionStatus(client)}`,
          }],
          isError: true,
        };
      }
      let removed: boolean;
      try {
        removed = client.cleanupHandlerScripts(resolvedModDir);
      } catch (e) {
        return {
          content: [{ type: "text" as const, text: `**${e instanceof Error ? e.message : String(e)}**${formatConnectionStatus(client)}` }],
          isError: true,
        };
      }
      if (removed) {
        return {
          content: [
            {
              type: "text" as const,
              text: `**Cleanup Complete**: EnfusionMCP handler scripts removed from the mod. For a release check, run **release_audit**.${formatConnectionStatus(client)}`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `**No Cleanup Needed** — Handler scripts were not present in the mod directory.${formatConnectionStatus(client)}`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "wb_handlers",
    {
      description:
        "Install, remove or check the MCP handler scripts (EMCP_*.c in Scripts/WorkbenchGame/EnfusionMCP/) in one addon. " +
        "The only tool that may write them into a protected addon (ENFUSION_PROTECTED_ADDONS, e.g. a CRF clone); wb_launch " +
        "and wb_cleanup never do. Ask the user before install or remove. install: refuses game/Tools installs and Workshop " +
        "caches, and git repos where handler files are committed; adds the folder to the repo's local .git/info/exclude; " +
        "copies missing and stale handlers. remove: deletes only EMCP_* files. Other files in that folder are never touched. " +
        "status (read only): missing, stale and current handlers, exclude and tracked state. Workbench registers handlers only " +
        "at start: restart it after install.",
      inputSchema: {
        action: z.enum(["install", "remove", "status"]),
        gprojPath: z.string().describe("Path to the addon's .gproj file"),
      },
    },
    async ({ action, gprojPath }) => {
      const reply = (text: string, isError = false) => ({
        content: [{ type: "text" as const, text: text + formatConnectionStatus(client) }],
        ...(isError ? { isError: true as const } : {}),
      });
      const gproj = resolve(gprojPath);
      if (!gproj.toLowerCase().endsWith(".gproj") || !existsSync(gproj)) {
        return reply(`**Error:** Not found or not a .gproj file: ${gprojPath}`, true);
      }
      const modDir = dirname(gproj);
      const prot = client.isProtectedMod(modDir) ? " (protected)" : "";
      const gitLine = () => {
        try {
          const g = handlerGitState(modDir);
          return !g ? "not a git repo" : `ignored by git: ${g.ignored ? "yes" : "no"}; tracked handler files: ${g.tracked.length ? g.tracked.join(", ") : "none"}`;
        } catch {
          return "git not found on PATH";
        }
      };
      try {
        if (action === "install") {
          const r = client.writeHandlers(modDir);
          const lines = [
            `**Handlers installed** in ${modDir}${prot}: ${r.written.length} file(s) written` +
              (r.replaced.length ? `, ${r.replaced.length} stale replaced (${r.replaced.join(", ")})` : "") +
              `, ${r.current.length} already current.`,
            r.gitNote ?? `Git: ${gitLine()}.`,
            r.extra.length ? `Not touched: EMCP_* files not in this MCP version: ${r.extra.join(", ")}.` : "",
            r.written.length ? "Restart Workbench for new handlers to register." : "",
          ];
          return reply(lines.filter(Boolean).join("\n\n"));
        }
        if (action === "remove") {
          const before = client.handlerFiles(modDir);
          client.cleanupHandlerScripts(modDir, true);
          const after = client.handlerFiles(modDir);
          const left = [...after.current, ...after.stale, ...after.extra];
          const removed = before.current.length + before.stale.length + before.extra.length - left.length;
          return reply(
            `**Handlers removed** from ${modDir}${prot}: ${removed} EMCP_* file(s) deleted; other files and the exclude line are kept.` +
              (left.length ? `\n\nStill present (could not delete): ${left.join(", ")}` : ""),
            left.length > 0
          );
        }
        const f = client.handlerFiles(modDir);
        return reply([
          `**Handler status** for ${modDir}${prot}`,
          `- current: ${f.current.length}`,
          `- stale (differs from this MCP version): ${f.stale.length ? f.stale.join(", ") : "none"}`,
          `- missing: ${f.missing.length ? f.missing.join(", ") : "none"}`,
          `- other EMCP_* files: ${f.extra.length ? f.extra.join(", ") : "none"}`,
          `- git: ${gitLine()}`,
        ].join("\n"));
      } catch (e) {
        return reply(`**${action} refused or failed**\n\n${e instanceof Error ? e.message : String(e)}`, true);
      }
    }
  );
}

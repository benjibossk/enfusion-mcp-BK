import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { WorkbenchClient } from "../workbench/client.js";

export function registerWbDiag(server: McpServer, client: WorkbenchClient): void {
  server.registerTool(
    "wb_diag",
    {
      description:
        "Get/set/toggle a DiagMenu value (debug overlays) while in Play mode, then use wb_game_screenshot to see it. " +
        "Pick the entry by enum name: enumType 'SCR_DebugMenuID' (script menus, default, e.g. DEBUGUI_CHARACTER_DEBUG_VIEW...) " +
        "or 'EDiagMenuGame'/'EDiagMenu' with engine=true. Names are in base scripts Game/Utilities/DebugMenuID.c. " +
        "Use range=true for slider entries.",
      inputSchema: {
        action: z.enum(["get", "set", "toggle"]).default("get"),
        name: z.string().optional().describe("Enum entry name"),
        enumType: z.string().default("SCR_DebugMenuID"),
        id: z.number().int().optional().describe("Raw id, if no name"),
        value: z.number().default(1),
        engine: z.boolean().default(false),
        range: z.boolean().default(false),
      },
    },
    async (a) => {
      try {
        // The handler queues the request; the game-side relay (EMCP_DiagRelay.c) applies it during Play.
        const seq = Math.floor(Math.random() * 1e9);
        const base = { name: a.name ?? "", enumType: a.enumType, id: a.id ?? 0, value: String(a.value), engine: a.engine, range: a.range, seq };
        const q = await client.call<Record<string, unknown>>("EMCP_WB_Diag", { ...base, action: a.action });
        if (q.status !== "queued") {
          return { content: [{ type: "text" as const, text: String(q.message ?? JSON.stringify(q)) }], isError: q.status !== "ok" };
        }
        const end = Date.now() + 4000;
        while (Date.now() < end) {
          await new Promise((res) => setTimeout(res, 300));
          const r = await client.call<Record<string, unknown>>("EMCP_WB_Diag", { ...base, action: "poll" });
          if (r.done) {
            return { content: [{ type: "text" as const, text: `${a.action} ${a.name ?? ""} id ${q.id} = ${r.value}` }] };
          }
        }
        return {
          content: [{ type: "text" as const, text: "wb_diag: no answer from the game within 4 s. Play must be running, and the EnfusionMCP addon's game script (EMCP_DiagRelay.c) must be compiled (restart Workbench if it was just added)." }],
          isError: true,
        };
      } catch (e) {
        return { content: [{ type: "text" as const, text: `wb_diag failed: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
      }
    }
  );
}

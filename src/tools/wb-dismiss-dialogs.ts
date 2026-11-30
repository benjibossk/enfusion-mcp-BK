import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { WorkbenchClient } from "../workbench/client.js";
import { dismissDialogs, formatDialogReports } from "../utils/wb-dialogs.js";

/** wb_dismiss_dialogs: handle the modal boxes of THIS MCP's Workbench (the one owning its NET API port). */
export function registerWbDismissDialogs(server: McpServer, client: WorkbenchClient): void {
  server.registerTool(
    "wb_dismiss_dialogs",
    {
      description:
        "Scan the modal dialogs of the Workbench that owns this MCP's NET API port and handle them: save prompts per " +
        "savePrompt (default save), engine assertion / 'Resources are leaking!' boxes -> Ignore, single OK/Close " +
        "message boxes -> click, anything else left open. Reports title, text and button for every dialog. " +
        "Works while the NET API is blocked by a modal. Other Workbenches (other sessions) are never clicked: when the " +
        "port owner cannot be resolved it only reports. Never kills processes.",
      inputSchema: {
        savePrompt: z.enum(["save", "discard", "leave", "detect"]).default("save")
          .describe("Answer to 'save changes?' boxes; detect = report only, click nothing."),
        watchMs: z.number().int().min(0).max(600_000).default(0)
          .describe("0 = single scan; otherwise keep scanning every 500 ms for this long."),
      },
    },
    async ({ savePrompt, watchMs }) => {
      const dialogs = await dismissDialogs(client.port, savePrompt, watchMs);
      const text = dialogs.length
        ? `**wb_dismiss_dialogs** (port ${client.port}) — ${dialogs.length} dialog(s), ${dialogs.filter((d) => d.clicked).length} handled.` +
          formatDialogReports(dialogs)
        : `**wb_dismiss_dialogs** (port ${client.port}) — no Workbench dialog found.`;
      return { content: [{ type: "text" as const, text }] };
    }
  );
}

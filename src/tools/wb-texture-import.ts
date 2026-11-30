/**
 * wb_texture_import: register an image (png/tga/tif/dds) as an Enfusion texture,
 * apply an import preset (UI, color, normal, mask...), rebuild, return the GUID.
 *
 * Reuses the EMCP_WB_Resources handler (register / rebuild) so no new script is
 * needed in the Workbench addon. The preset is applied by copying the
 * `Configurations { ... }` block of an existing .meta that already uses that
 * preset: per-platform config GUIDs differ (PC/XBOX/PS/HEADLESS) and are only
 * known from real metas.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { existsSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, extname, resolve } from "node:path";
import { homedir } from "node:os";
import type { WorkbenchClient } from "../workbench/client.js";
import { formatConnectionStatus } from "../workbench/status.js";

const PRESETS: Record<string, string> = {
  ui: "TextureUI",
  color: "TextureColorMap",
  normal: "TextureNType",
  normalmap: "TextureNormalMap",
  mask: "TextureMask",
  mask2: "TextureMask2",
  unspecified: "TextureUnspecified",
};

const CLASS_BY_EXT: Record<string, string> = {
  ".png": "PNGResourceClass",
  ".tga": "TGAResourceClass",
  ".tif": "TIFFResourceClass",
  ".tiff": "TIFFResourceClass",
  ".dds": "DDSResourceClass",
};

const SEARCH_ROOTS = [join(homedir(), "Documents", "My Games", "ArmaReforgerWorkbench", "addons")];

/** Find a .meta using `preset` and return its Configurations block (resource-class agnostic). */
function findTemplate(preset: string): string | null {
  const needle = `/PC/${preset}.conf"`;
  let found: string | null = null;
  let visited = 0;
  const walk = (d: string, depth: number) => {
    if (found || depth > 8 || visited > 60_000) return;
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (found) return;
      visited++;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (e.name.startsWith(".") || e.name === "_unused") continue;
        walk(p, depth + 1);
      } else if (e.name.endsWith(".meta") && /\.(png|tga|tiff?|dds|edds)\.meta$/i.test(e.name)) {
        let t: string;
        try { t = readFileSync(p, "utf8"); } catch { continue; }
        if (!t.includes(needle)) continue;
        const b = extractConfigurations(t);
        if (b) found = b;
      }
    }
  };
  for (const r of SEARCH_ROOTS) walk(r, 0);
  return found;
}

/** Return the ` Configurations { ... }` block, brace-matched. */
function extractConfigurations(meta: string): string | null {
  const i = meta.indexOf("Configurations {");
  if (i < 0) return null;
  let depth = 0;
  for (let j = meta.indexOf("{", i); j < meta.length; j++) {
    if (meta[j] === "{") depth++;
    else if (meta[j] === "}" && --depth === 0) return meta.slice(i, j + 1);
  }
  return null;
}

export function registerWbTextureImport(server: McpServer, client: WorkbenchClient): void {
  server.registerTool(
    "wb_texture_import",
    {
      description:
        "Import an image file (png/tga/tif/dds) already placed inside an addon as an Enfusion texture: " +
        "registers it (creates the .meta), applies an import preset, optionally sets max size / mips / sRGB, " +
        "rebuilds the .edds and returns the resource GUID. Requires a connected Workbench in edit mode.",
      inputSchema: {
        path: z.string().describe("ABSOLUTE path of the source image inside an addon folder"),
        preset: z.enum(Object.keys(PRESETS) as [string, ...string[]]).default("color")
          .describe("ui=TextureUI, color=TextureColorMap (_BCR/_CO), normal=TextureNType (_NMO), normalmap=TextureNormalMap, mask=TextureMask (_MCR), mask2, unspecified"),
        maxSize: z.number().int().optional().describe("Max texture size, e.g. 1024 or 2048"),
        generateMips: z.boolean().optional().describe("false for UI images"),
        srgb: z.boolean().optional().describe("true = ColorSpace ToSRGB"),
      },
    },
    async ({ path, preset, maxSize, generateMips, srgb }) => {
      const out = (text: string, isError = false) =>
        ({ content: [{ type: "text" as const, text: text + formatConnectionStatus(client) }], ...(isError ? { isError } : {}) });
      try {
        const abs = resolve(path);
        if (!existsSync(abs)) return out(`File not found: ${abs}`, true);
        const cls = CLASS_BY_EXT[extname(abs).toLowerCase()];
        if (!cls) return out(`Unsupported extension ${extname(abs)} (png, tga, tif, dds)`, true);
        // No edit-mode guard: ResourceManager works without a world open
        // (GetState then reports "game", which is not real play mode).

        // Workbench names the meta after the runtime resource: foo.png -> foo.edds.meta
        const metaPath = abs.slice(0, abs.length - extname(abs).length) + ".edds.meta";
        const notes: string[] = [];
        if (!existsSync(metaPath)) {
          const r = await client.call<Record<string, unknown>>("EMCP_WB_Resources", { action: "register", path: abs, buildRuntime: false });
          // register writes the .meta asynchronously
          for (let i = 0; i < 20 && !existsSync(metaPath); i++) await new Promise((s) => setTimeout(s, 250));
          if (!existsSync(metaPath)) return out(`Register did not create ${metaPath}. ${r.message ?? ""}`, true);
        } else notes.push("meta already existed: preset re-applied");

        const presetName = PRESETS[preset];
        let meta = readFileSync(metaPath, "utf8");
        const eol = meta.includes("\r\n") ? "\r\n" : "\n";
        const tpl = findTemplate(presetName);
        const cur = extractConfigurations(meta);
        if (!tpl) notes.push(`no existing meta uses ${presetName}: kept the default preset`);
        if (tpl && cur) {
          let block = tpl.replace(/\b(PNG|TGA|TIFF|DDS)ResourceClass\b/g, cls).replace(/\r?\n/g, eol);
          // drop the template's own variables; only keep the preset ancestors
          block = block.replace(/(ResourceClass \w+ : "[^"]+" \{)[^}]*\}/g, `$1${eol}  }`);
          const vars: string[] = [];
          if (srgb !== undefined) vars.push(`ColorSpace ${srgb ? "ToSRGB" : "ToLinear"}`);
          if (generateMips !== undefined) vars.push(`GenerateMips ${generateMips ? 1 : 0}`);
          if (maxSize !== undefined) vars.push(`MaxSize "${maxSize}"`);
          if (vars.length) {
            // apply to PC only; other platforms inherit their own preset
            block = block.replace(/(ResourceClass PC : "[^"]+" \{)/, `$1${eol}${vars.map((v) => "   " + v).join(eol)}`);
          }
          meta = meta.replace(cur, block);
          writeFileSync(metaPath, meta);
        }

        await client.call<Record<string, unknown>>("EMCP_WB_Resources", { action: "rebuild", path: abs });
        const guid = meta.match(/Name\s+"\{([0-9A-F]{16})\}([^"]+)"/);
        const lines = [
          `**Texture imported** (${presetName})`,
          `- source: ${abs}`,
          guid ? `- resource: {${guid[1]}}${guid[2]}` : "- GUID not found in meta",
          ...notes.map((n) => `- note: ${n}`),
        ];
        return out(lines.join("\n"));
      } catch (e) {
        return out(`wb_texture_import failed: ${e instanceof Error ? e.message : String(e)}`, true);
      }
    }
  );
}

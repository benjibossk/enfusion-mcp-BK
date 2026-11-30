import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import { WorkbenchClient } from "../../src/workbench/client.js";

// Three Workbenches run on this PC (parallel sessions); only one holds the client's port.
vi.mock("../../src/utils/process.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/process.js")>()), findPids: () => [111, 222, 333] }));

describe("TIMEOUT dialog report with several Workbenches running", () => {
  const sockets: Socket[] = [];
  let server: Server;
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.destroy();
    await new Promise<void>((res) => server.close(() => res()));
  });

  async function slowClient(netstat: (port: number) => string) {
    server = createServer({ allowHalfOpen: true }, (s) => { sockets.push(s); s.on("data", () => {}); });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const addr = server.address();
    const port = addr && typeof addr !== "string" ? addr.port : 0;
    const client = new WorkbenchClient("127.0.0.1", port);
    const probe = vi.fn(async (pids: number[]) => pids.map((pid) => ({ pid, dialogs: [] })));
    client.dialogProbe = probe;
    client.worldProbe.netstat = async () => netstat(port);
    client.crashProbe = { reporters: async () => [], logs: () => undefined };
    return { client, probe };
  }

  it("probes only the Workbench that owns the port, never another session's", async () => {
    const { client, probe } = await slowClient((port) => `  TCP    0.0.0.0:${port}    0.0.0.0:0    LISTENING    222\r\n`);
    const err = await client.call("ReloadScripts", {}, { timeout: 200 }).catch((e) => e);
    expect(err.code).toBe("TIMEOUT");
    expect(probe).toHaveBeenCalledWith([222]);
    expect(err.message).not.toContain("PID 111");
    expect(err.message).not.toContain("PID 333");
  });

  it("falls back to every Workbench when the port owner is unknown", async () => {
    const { client, probe } = await slowClient(() => "");
    await client.call("ReloadScripts", {}, { timeout: 200 }).catch(() => undefined);
    expect(probe).toHaveBeenCalledWith([111, 222, 333]);
  });
});

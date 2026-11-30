import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventLines, portOwnerLines, watchAlerts } from "../../src/workbench/status.js";

// Two parallel sessions: Workbench 111 answers this MCP's port, 222 belongs to another session. Both watchers share the folder.
describe("status footer with several watched Workbenches", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "emcp-own-"));
    const ev = (pid: number, action: string) => JSON.stringify({ t: 1000, pid, action, kind: "dialog" });
    writeFileSync(join(dir, "events.jsonl"), [ev(111, "mine pressed"), ev(222, "theirs pressed"), JSON.stringify({ t: 1000, action: "no pid", kind: "watch" })].join("\n") + "\n");
    const st = (pid: number) => ({ pid, watcherPid: process.pid, owned: false, state: "dialog", since: 0, kind: "save_changes", dialog: { title: "t", text: "x" }, lastLines: [], actions: [], dismiss: {}, autoRecover: false, updated: Date.now(), portOwner: 999 });
    writeFileSync(join(dir, "111.json"), JSON.stringify(st(111)));
    writeFileSync(join(dir, "222.json"), JSON.stringify(st(222)));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps only the port owner's events (and those without a pid)", () => {
    expect(eventLines(dir, 0, 111).lines).toEqual(["mine pressed", "no pid"]);
  });
  it("shows every event while the owner is unknown", () => {
    expect(eventLines(dir, 0).lines).toHaveLength(3);
  });
  it("never shows another session's alert or port line", () => {
    expect(watchAlerts(dir, Date.now(), 111)).not.toContain("222");
    expect(portOwnerLines(dir, 5799, () => true, 111)).not.toContain("PID 222");
    expect(portOwnerLines(dir, 5799, () => true, 111)).toContain("PID 111");
  });
});

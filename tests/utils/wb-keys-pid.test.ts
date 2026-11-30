import { describe, it, expect } from "vitest";
import { validPid } from "../../src/utils/wb-keys.js";

describe("validPid (GUI actions only target this MCP's own Workbench)", () => {
  it("accepts a positive integer PID", () => { expect(validPid(20500)).toBe(true); });
  it("rejects unknown / bogus PIDs so nothing is clicked or keyed", () => {
    for (const p of [0, -1, 1.5, NaN, undefined as unknown as number]) expect(validPid(p)).toBe(false);
  });
});

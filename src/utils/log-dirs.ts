import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The log folder a process started at `startedAt` (epoch ms) wrote in a shared logs root: the folder named
 * `logs_YYYY-MM-DD_HH-MM-SS` (local time) from 1 s before (names cut to the second) to 10 s after that start.
 * Game clients and Workbench both name their folder from their own start time (checked on Workbench 1.6: same second).
 */
export function logDirStartedAt(root: string, startedAt: number): string | undefined {
  if (!existsSync(root)) return undefined;
  const name = readdirSync(root).find((n) => {
    const m = /^logs_(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)$/.exec(n);
    const t = m && new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() - startedAt;
    return t !== null && t >= -1000 && t <= 10_000;
  });
  return name && join(root, name);
}

#!/usr/bin/env node
// Entry point. The CLI is TypeScript run directly by Node's type stripping
// (on by default since Node 23.6; Node 22 needs the flag, so re-exec with it).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.features.typescript) {
  await import("../cli/main.ts");
} else {
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--no-warnings",
      fileURLToPath(import.meta.url),
      ...process.argv.slice(2),
    ],
    { stdio: "inherit" },
  );
  process.exit(result.status ?? 1);
}

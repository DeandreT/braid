// Owned pipe/EOF control only. Never emit a fixture ready or shutdown receipt.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [, , flag, output] = process.argv;
assert.equal(flag, "--config");
const mode = basename(output);
assert.ok(
  ["invalid-ready.json", "lost-setup.json", "wait-for-driver.json"].includes(
    mode,
  ),
);
const timeout = setTimeout(() => process.exit(2), 8000);
try {
  if (mode === "invalid-ready.json") process.stdout.write("{}\n");
  let controlBytes = 0;
  for await (const chunk of process.stdin) controlBytes += chunk.length;
  assert.equal(
    controlBytes,
    0,
    "partial setup cannot authorize a shutdown command",
  );
  if (mode === "wait-for-driver.json") {
    while (!existsSync(output + ".driver-closing")) await delay(10);
  }
  await writeFile(
    output + ".eof",
    JSON.stringify({ eof: true, controlBytes }),
    { flag: "wx", mode: 0o600 },
  );
} finally {
  clearTimeout(timeout);
}

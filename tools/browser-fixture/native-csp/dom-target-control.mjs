// Stock behavior oracle, deliberately independent of the paired artifact pins.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { exerciseDomTarget } from "./dom-target-actor.mjs";
import { cases } from "./dom-target-expectations.mjs";

const requested = process.argv.slice(2);
assert(
  requested.every((mode) => Object.hasOwn(cases, mode)) &&
    new Set(requested).size === requested.length,
  "unknown or repeated fixture mode",
);
const modes = requested.length ? requested : Object.keys(cases);
const [loopback, ...others] = JSON.parse(
  execFileSync("/usr/bin/ip", ["-j", "link", "show"], { encoding: "utf8" }),
);
assert.equal(others.length, 0);
assert.equal(loopback?.ifname, "lo");
assert(!loopback.flags.includes("UP"));
assert.notEqual(process.getuid(), 0);

async function verify(path, pin) {
  assert(path && isAbsolute(path), "absolute local artifact path required");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  assert.equal(hash.digest("hex"), pin, "stock artifact digest differs");
}
const executablePath = process.env.BRAID_CHROME;
const driver = process.env.BRAID_DRIVER;
assert(driver && isAbsolute(driver));
await verify(
  executablePath,
  "b9f56b6d4d5e791dc5d56d8218abf2d7ca09bc218719b27043205b3ebf86c46d",
);
await verify(
  join(driver, "lib/coreBundle.js"),
  "2325ca4c1c83070e89dc49fb82525508f0a68e0cf12e2a624277968da216b7e0",
);
const { chromium } = createRequire(import.meta.url)(driver);
const browser = await chromium.launch({
  executablePath,
  headless: true,
  chromiumSandbox: true,
  timeout: 15000,
  env: { PATH: "/usr/bin", HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
});
try {
  assert.equal(browser.version(), "157.0.8090.0");
  for (const mode of modes) {
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const observation = await exerciseDomTarget(context, mode);
      console.log(
        JSON.stringify({
          mode,
          document: observation.documentType,
          recipients: observation.events.map(
            ({ listener, serializedTarget, path, phase }) => ({
              listener,
              target: serializedTarget,
              pathStart: path[0],
              phase,
            }),
          ),
        }),
      );
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}

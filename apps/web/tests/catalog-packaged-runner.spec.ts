import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type TestInfo } from "@playwright/test";
import { CatalogOwner } from "./catalog.fixture";
import {
  reconcileCatalogOwners,
  vetoLaunchRetry,
} from "../../../tools/catalog-browser/packaged-runner.mjs";
import {
  diagnosticProject,
  verifyWorkerDriver,
} from "../../../tools/catalog-browser/qualify-native-csp.mjs";

const app = fileURLToPath(new URL("../", import.meta.url));
const requireApp = createRequire(join(app, "package.json"));
const child = fileURLToPath(
  new URL(
    "../../../tools/catalog-browser/fixtures/refusing-operator.mjs",
    import.meta.url,
  ),
);

function runCatalogWorker(
  info: TestInfo,
  inputs: NodeJS.ProcessEnv,
  project?: string,
) {
  // Keep private stack, browser, remote debugger, and parent-worker settings
  // out of this subprocess. There are deliberately no valid product inputs.
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LOCALAPPDATA",
    "APPDATA",
  ])
    if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, {
    BRAID_CATALOG_BASE_URL: "http://127.0.0.1:45921",
    BRAID_CHROMIUM_EXECUTABLE: info.outputPath("no-chrome"),
    PLAYWRIGHT_BROWSERS_PATH: info.outputPath("no-browsers"),
    ...inputs,
  });
  const result = spawnSync(
    process.execPath,
    [
      requireApp.resolve("@playwright/test/cli"),
      "test",
      "--config",
      "playwright.catalog.config.ts",
      ...(project ? [`--project=${project}`] : []),
      ...(project === diagnosticProject
        ? [
            "catalog-owner-diagnostic.spec.ts",
            "--grep",
            "retire one fresh empty catalog context",
          ]
        : ["catalog-history.spec.ts"]),
      "--reporter=json",
      "--global-timeout=25000",
      "--output",
      info.outputPath("nested"),
    ],
    { cwd: app, env, encoding: "utf8", timeout: 45_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  const specs = report.suites.flatMap(
    (suite: { specs: unknown[] }) => suite.specs,
  );
  assert.equal(specs.length, 1);
  assert.match(
    specs[0].title,
    project === diagnosticProject
      ? /^paired owner diagnostic:/
      : /^real packaged catalog:/,
  );
  const [run] = specs[0].tests;
  assert.equal(run.projectName, project ?? "");
  assert.equal(run.results.length, 1);
  assert.equal(run.results[0].status, "failed");
  const error = run.results[0].error;
  assert.match(error.stack, /catalog\.fixture\.ts/);
  return String(error.message);
}

test("actual catalog worker refuses missing pair admission before product or browser setup", async ({}, info) => {
  const message = runCatalogWorker(
    info,
    {
      BRAID_CATALOG_NATIVE_PAIR: info.outputPath("missing-pair.json"),
    },
    "catalog-native-preflight",
  );
  assert.match(
    message,
    /packaged worker requires both the immutable pair record and its independently admitted SHA-256/,
  );
});

test("the actual paired owner project refuses an unmounted pair even with both pins", async ({}, info) => {
  const inputs = {
    BRAID_CATALOG_OWNER_RELEASE_SHA256: "a".repeat(64),
    BRAID_CATALOG_NATIVE_PAIR: info.outputPath("missing-pair.json"),
    BRAID_CATALOG_NATIVE_PAIR_SHA256: "b".repeat(64),
  };
  assert.match(
    runCatalogWorker(info, inputs, diagnosticProject),
    /unsupported host|isolated network|reachable loopback|read-only ext4|immutable pair inputs could not be verified/,
  );
});

test("ordinary catalog worker settles failed setup through its fixture before browser use", async ({}, info) => {
  const dir = info.outputPath("private");
  const config = join(dir, "invalid-ready.json");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(config, "{}", { mode: 0o600, flag: "wx" });
  if (process.platform !== "win32") await chmod(dir, 0o700);
  const message = runCatalogWorker(info, {
    BRAID_CATALOG_BROWSER_OPERATOR: child,
    BRAID_CATALOG_BROWSER_OPERATOR_CONFIG: config,
    BRAID_CATALOG_BROWSER_MANIFEST: join(dir, "no-manifest"),
  });
  if (process.platform === "win32") {
    assert.match(
      message,
      /private file must be owned0600 in owned0700 directory/,
    );
    assert.equal(existsSync(config + ".eof"), false);
  } else {
    assert.match(message, /unexpected public envelope properties/);
    assert.deepEqual(JSON.parse(await readFile(config + ".eof", "utf8")), {
      eof: true,
      controlBytes: 0,
    });
  }
});

test("the pinned runner fixture matches only its own CJS entry and core instance", async ({
  playwright,
}) => {
  const runner = createRequire(requireApp.resolve("playwright/test"));
  const entry = realpathSync(runner.resolve("playwright-core"));
  verifyWorkerDriver(entry, playwright);
  assert.throws(
    () => verifyWorkerDriver(join(dirname(entry), "index.mjs"), playwright),
    /admitted driver entry/,
  );
  assert.throws(
    () => verifyWorkerDriver(entry, { ...playwright }),
    /driver instance/,
  );
});

test("a missing executable exercises the pinned driver's retry veto without starting a browser", async ({
  playwright,
}, info) => {
  assert.ok(!process.env.SELENIUM_REMOTE_URL);
  const entry = realpathSync(
    createRequire(requireApp.resolve("playwright/test")).resolve(
      "playwright-core",
    ),
  );
  verifyWorkerDriver(entry, playwright);
  // The pinned driver matches this diagnostic text in its first launch
  // error. A nonexistent executable produces the real error without exec.
  const directory = info.outputPath("launch");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const missing = join(directory, "Inconsistency detected by ld.so");
  assert.equal(existsSync(missing), false);
  const controller = new AbortController();
  const remove = vetoLaunchRetry(playwright, controller, directory);
  const tempKey = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const prior = process.env[tempKey];
  try {
    process.env[tempKey] = directory;
    // The pinned client's launchTimeout forwards signal even though this
    // release's public LaunchOptions declaration omits it.
    const options = {
      executablePath: missing,
      chromiumSandbox: true,
      timeout: 5000,
      signal: controller.signal,
    };
    await assert.rejects(
      playwright.chromium.launch(options),
      (error: Error) =>
        controller.signal.aborted &&
        (error.cause === controller.signal.reason ||
          /executable doesn't exist|EACCES|EPERM/.test(error.message)),
    );
    assert.match(
      controller.signal.reason?.message,
      /browser launch retry refused/,
    );
  } finally {
    remove();
    if (prior === undefined) delete process.env[tempKey];
    else process.env[tempKey] = prior;
  }
});

test("the normal worker's driver closes its own non-browser child; no terminal record is issued", async ({
  playwright,
}, info) => {
  const runner = createRequire(requireApp.resolve("playwright/test"));
  const entry = realpathSync(runner.resolve("playwright-core"));
  verifyWorkerDriver(entry, playwright);
  const bundle = runner.resolve("playwright-core/lib/coreBundle");
  const sha256 = createHash("sha256")
    .update(await readFile(bundle))
    .digest("hex");
  // Only the frozen npm control or the measured rebuild in producer-journal.md.
  // This is a child transport control; neither hash admits a browser launch.
  const published =
    "2325ca4c1c83070e89dc49fb82525508f0a68e0cf12e2a624277968da216b7e0";
  const rebuilt =
    "df954b6f4a68f444f2e7ef2a322626481ebade475e033bc811440d8b7ca14eaa";
  assert.ok(
    [published, rebuilt].includes(sha256),
    "unrecognized transport control bundle",
  );
  const { utils, inprocess } = runner(bundle);
  assert.equal(inprocess.playwright, playwright);
  const output = info.outputPath("invalid-ready.json");
  await mkdir(dirname(output), { recursive: true });
  const operatorOutput = info.outputPath("wait-for-driver.json");
  let release!: () => void;
  const holdOriginal = new Promise<void>((done) => {
    release = done;
  });
  const owner = await utils.launchProcess({
    command: process.execPath,
    args: [child, "--config", output],
    stdio: "stdin",
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    tempDirectories: [],
    log() {},
    onExit() {},
    async attemptToGracefullyClose() {
      await writeFile(operatorOutput + ".driver-closing", "", {
        flag: "wx",
        mode: 0o600,
      });
      await holdOriginal;
      owner.launchedProcess.stdin.end();
    },
  });
  const original = owner.launchedProcess;
  const exited = new Promise((done) =>
    original.once("close", (code: unknown, signal: unknown) =>
      done([code, signal]),
    ),
  );
  try {
    const product = new CatalogOwner(child, operatorOutput);
    const joined = reconcileCatalogOwners(product, {
      close: () => owner.gracefullyClose(),
    });
    void joined.catch(() => {}); // Observed below, including on assertion failure.
    try {
      // The operator publishes only after both EOF and the driver's graceful
      // close callback. Joining earlier could deliver the very EOF under test.
      await expect
        .poll(() => existsSync(operatorOutput + ".eof"), { timeout: 5000 })
        .toBe(true);
      await product.close();
      assert.deepEqual(
        JSON.parse(await readFile(operatorOutput + ".eof", "utf8")),
        { eof: true, controlBytes: 0 },
      );
      assert.equal(
        original.exitCode,
        null,
        "original driver child still held on its close pipe",
      );
      assert.equal(original.signalCode, null);
    } finally {
      release();
      await joined;
    }
    assert.deepEqual(await exited, [0, null]);
    assert.deepEqual(JSON.parse(await readFile(output + ".eof", "utf8")), {
      eof: true,
      controlBytes: 0,
    });
    if (sha256 === rebuilt) {
      assert.deepEqual(owner.readCloseDisposition(), {
        gracefulCalls: 1,
        forced: false,
        terminalStatus: "absent",
        terminalSignature: null,
      });
    } else assert.equal(owner.readCloseDisposition, undefined);
    await writeFile(
      info.outputPath("driver-child.json"),
      JSON.stringify({
        coreBundleSha256: sha256,
        exit: [0, null],
        operatorEofBeforeDriverExit: true,
        transport:
          sha256 === rebuilt ? "observed-absent" : "stock-reader-unavailable",
      }) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  } finally {
    release();
    if (original.exitCode === null && original.signalCode === null)
      await owner.kill();
  }
});

for (const mode of ["invalid-ready.json", "lost-setup.json"]) {
  test(`the original operator gets EOF during a stalled browser close: ${mode}`, async ({}, info) => {
    const output = info.outputPath(mode);
    await mkdir(dirname(output), { recursive: true });
    const owner = new CatalogOwner(child, output);
    const setup = assert.rejects(
      owner.initialize(
        info.outputPath("no-manifest"),
        "http://127.0.0.1:45921",
      ),
      mode === "invalid-ready.json"
        ? /unexpected public envelope/
        : /interrupted by teardown/,
    );
    let release!: () => void;
    const stalled = new Promise<void>((done) => {
      release = done;
    });
    let closes = 0,
      settled = false;
    const browserError = Error("browser retirement refused");
    try {
      if (mode === "invalid-ready.json") await setup;
      const result = reconcileCatalogOwners(owner, {
        async close() {
          ++closes;
          await stalled;
          settled = true;
          throw browserError;
        },
      });
      const joined = assert.rejects(result, (error: Error | AggregateError) => {
        if (mode === "invalid-ready.json") return error === browserError;
        return (
          error instanceof AggregateError &&
          error.errors.length === 2 &&
          /interrupted by teardown/.test(error.errors[0].message) &&
          error.errors[1] === browserError
        );
      });
      try {
        const reaped = owner.close();
        assert.equal(
          owner.close(),
          reaped,
          "independent finalizers join the same child",
        );
        if (mode === "lost-setup.json")
          await assert.rejects(reaped, /interrupted by teardown/);
        else await reaped;
        await setup;
        assert.deepEqual(JSON.parse(await readFile(output + ".eof", "utf8")), {
          eof: true,
          controlBytes: 0,
        });
        assert.equal(closes, 1);
        assert.equal(
          settled,
          false,
          "operator reconciliation waited for the browser",
        );
      } finally {
        release();
        await joined;
      }
    } finally {
      release();
      await owner.close().catch(() => {});
    }
  });
}

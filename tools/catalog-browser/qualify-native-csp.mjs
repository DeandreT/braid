import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const schema = "braid.catalog-native-csp-pair.v1";
const driverRequire = "./index.js";
// The pinned Playwright Core package declares its entry through conditional
// exports, not through main. Condition order is part of Node's resolution.
const driverRootExports = Object.freeze({
  types: "./index.d.ts",
  import: "./index.mjs",
  require: driverRequire,
  default: driverRequire,
});
const driverSubpathExports = Object.freeze({
  "./package.json": "./package.json",
  "./lib/bootstrap": "./lib/bootstrap.js",
  "./lib/coreBundle": "./lib/coreBundle.js",
  "./lib/utilsBundle": "./lib/utilsBundle.js",
  "./lib/tools/cli-client/program": "./lib/tools/cli-client/program.js",
});
const driverPath = (entry) => "driver/" + entry.slice(2);
const requiredFiles = Object.freeze([
  "chrome/chrome",
  ...new Set(
    [
      ...Object.values(driverRootExports),
      ...Object.values(driverSubpathExports),
    ].map(driverPath),
  ),
]);
const digest = (value) =>
  typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);
const refusal = (reason) => new Error(`catalog native CSP: ${reason}`);

export function requestFrom(args) {
  const diagnostic = args[0] === "--diagnose-owners";
  if (args[0] !== "--qualify" && !diagnostic)
    throw refusal(
      "disabled; explicit --qualify required for preflight, --diagnose-owners for the refusal diagnostic",
    );
  const allowed = new Set(["--pair", "--pair-sha256", "--origin"]);
  if (diagnostic) allowed.add("--owner-release-sha256");
  const options = new Map();
  for (let i = 1; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (
      !allowed.has(key) ||
      options.has(key) ||
      !value ||
      value.startsWith("--")
    )
      throw refusal("unexpected, duplicate or incomplete launch option");
    options.set(key, value);
  }
  const record = options.get("--pair");
  const pin = options.get("--pair-sha256");
  const origin = options.get("--origin");
  if (
    !record ||
    !isAbsolute(record) ||
    resolve(record) !== record ||
    !digest(pin)
  )
    throw refusal(
      "canonical absolute pair path and lowercase SHA-256 required",
    );
  if (!isLoopbackOrigin(origin))
    throw refusal("exact nonprivileged 127.0.0.1 HTTP origin required");
  if (diagnostic) {
    const ownerReleaseSha256 = options.get("--owner-release-sha256");
    if (!digest(ownerReleaseSha256))
      throw refusal(
        "diagnostic requires the SHA-256 of the released catalog owner record",
      );
    return Object.freeze({ record, pin, origin, ownerReleaseSha256 });
  }
  return Object.freeze({ record, pin, origin });
}

export function isLoopbackOrigin(value) {
  if (
    typeof value !== "string" ||
    !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/.test(value)
  )
    return false;
  try {
    const url = new URL(value);
    return url.origin === value && Number(url.port) >= 1024;
  } catch {
    return false;
  }
}

const unescapeMount = (value) =>
  value.replace(/\\([0-7]{3})/g, (_, digits) =>
    String.fromCharCode(Number.parseInt(digits, 8)),
  );
const contains = (parent, child) =>
  child === parent || child.startsWith(parent === "/" ? "/" : parent + "/");

export function snapshotMount(mountinfo, root) {
  const entries = mountinfo
    .trim()
    .split("\n")
    .map((line) => {
      const [left, right] = line.split(" - ");
      const [id, , , , encoded, options] = left.split(" ");
      const [type, , superOptions] = right.split(" ");
      return { id, path: unescapeMount(encoded), options, type, superOptions };
    });
  const found = entries
    .filter(({ path }) => contains(path, root))
    .sort((a, b) => b.path.length - a.path.length);
  // Do not silently accept an overmount or a writable submount inside the pair.
  const entry = found[0];
  if (
    !entry ||
    entry.path === "/" ||
    found[1]?.path === entry.path ||
    entry.type !== "ext4" ||
    !entry.options.split(",").includes("ro") ||
    !entry.superOptions.split(",").includes("ro") ||
    entries.some(({ path }) => path !== entry.path && contains(root, path))
  )
    throw refusal("pair is not on a dedicated read-only ext4 snapshot");
  return entry.id;
}

function protectedOrdinary(path, directory) {
  const st = lstatSync(path);
  if (
    st.uid !== 0 ||
    (st.mode & 0o022) !== 0 ||
    !(directory ? st.isDirectory() : st.isFile())
  )
    throw refusal("unprotected or linked pair input");
  return st;
}

function verifyDirectory(path) {
  for (let current = path; ; current = dirname(current)) {
    protectedOrdinary(current, true);
    if (current === "/") return;
  }
}

function openInput(path, max) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = fstatSync(fd);
    if (
      !st.isFile() ||
      st.uid !== 0 ||
      (st.mode & 0o022) !== 0 ||
      st.size > max
    )
      throw refusal("unprotected pair file or unexpected size");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function inputBytes(path, max) {
  const fd = openInput(path, max);
  try {
    const bytes = readFileSync(fd);
    if (bytes.length > max) throw refusal("pair input exceeds limit");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function inputDigest(path) {
  const fd = openInput(path, 1024 ** 3);
  try {
    const hash = createHash("sha256");
    const block = Buffer.alloc(1024 * 1024);
    for (let n; (n = readSync(fd, block)) > 0;)
      hash.update(block.subarray(0, n));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

const exactKeys = (object, keys) =>
  object !== null &&
  typeof object === "object" &&
  !Array.isArray(object) &&
  Object.keys(object).length === keys.length &&
  keys.every((key) => Object.hasOwn(object, key));

export function driverEntryFrom(driverPackage, version) {
  const exports = driverPackage?.exports;
  const subpaths = Object.entries(driverSubpathExports);
  const root = exports?.["."];
  const conditions = Object.entries(driverRootExports);
  if (
    driverPackage?.name !== "playwright-core" ||
    driverPackage.version !== version ||
    Object.hasOwn(driverPackage, "main") ||
    Object.hasOwn(driverPackage, "type") ||
    !exactKeys(exports, [".", ...Object.keys(driverSubpathExports)]) ||
    subpaths.some(([name, target]) => exports[name] !== target) ||
    !exactKeys(root, Object.keys(driverRootExports)) ||
    Object.keys(root).some(
      (name, index) =>
        name !== conditions[index][0] || root[name] !== conditions[index][1],
    )
  )
    throw refusal("paired driver package entry layout or version differs");
  // Keep selecting the pinned CJS file explicitly; don't resolve an installed
  // package by name or switch the runner's driver instance to the ESM entry.
  return driverPath(driverRequire);
}

export function pairFrom(bytes, pin, inventory, readDigest) {
  if (!digest(pin) || createHash("sha256").update(bytes).digest("hex") !== pin)
    throw refusal("pair record digest mismatch");
  const record = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  if (
    !exactKeys(record, [
      "schemaVersion",
      "chromeVersion",
      "driverVersion",
      "files",
    ]) ||
    record.schemaVersion !== schema ||
    record.chromeVersion !== "157.0.8090.0" ||
    record.driverVersion !== "1.64.0" ||
    !exactKeys(record.files, inventory) ||
    !requiredFiles.every((part) => inventory.includes(part))
  )
    throw refusal("unsupported pair record");
  for (const path of inventory) {
    if (
      !/^(?:chrome|driver)\/[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*$/.test(
        path,
      ) ||
      path.split("/").some((part) => part === "." || part === "..") ||
      !digest(record.files[path]) ||
      readDigest(path) !== record.files[path]
    )
      throw refusal(`pair artifact digest mismatch: ${path}`);
  }
  return Object.freeze({ ...record, files: Object.freeze(record.files) });
}

function inventoryPair(root) {
  const files = [];
  let entries = 0;
  let bytes = 0;
  function visit(part, level) {
    const dir = join(root, part);
    protectedOrdinary(dir, true);
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (++entries > 4096 || level > 24)
        throw refusal("pair inventory exceeds limit");
      const child = part + "/" + item.name;
      if (item.isDirectory()) visit(child, level + 1);
      else {
        const { size } = protectedOrdinary(join(root, child), false);
        if ((bytes += size) > 2 * 1024 ** 3)
          throw refusal("pair inventory exceeds limit");
        files.push(child);
      }
    }
  }
  for (const part of ["chrome", "driver"]) visit(part, 0);
  return files.sort();
}

export function assertLoopbackOnly(interfaces) {
  const [loopback] = Array.isArray(interfaces) ? interfaces : [];
  if (
    interfaces?.length !== 1 ||
    loopback?.ifname !== "lo" ||
    !Array.isArray(loopback.flags) ||
    !loopback.flags.includes("LOOPBACK") ||
    !loopback.flags.includes("UP")
  )
    throw refusal("isolated network with reachable loopback required");
}

export function inspectInput(request) {
  if (
    process.platform !== "linux" ||
    process.arch !== "x64" ||
    process.getuid?.() === 0
  )
    throw refusal(
      "unsupported host; use unprivileged Linux x64 in the offline guest",
    );
  assertLoopbackOnly(
    JSON.parse(
      execFileSync("/usr/bin/ip", ["-j", "link", "show"], {
        encoding: "utf8",
        env: { PATH: "/usr/bin", LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
        maxBuffer: 65536,
      }),
    ),
  );
  const root = dirname(request.record);
  const mountinfo = readFileSync("/proc/self/mountinfo", "utf8");
  snapshotMount(mountinfo, root);
  verifyDirectory(root);
  const inventory = inventoryPair(root);
  const pair = pairFrom(
    inputBytes(request.record, 1024 * 1024),
    request.pin,
    inventory,
    (part) => {
      const path = join(root, part);
      verifyDirectory(dirname(path));
      const st = protectedOrdinary(path, false);
      if (part === "chrome/chrome" && (st.mode & 0o111) === 0)
        throw refusal("pair browser is not executable");
      return inputDigest(path);
    },
  );
  const driverPackage = JSON.parse(
    inputBytes(join(root, "driver/package.json"), 65536),
  );
  const driverEntry = driverEntryFrom(driverPackage, pair.driverVersion);
  return Object.freeze({
    chrome: join(root, "chrome/chrome"),
    driverEntry: join(root, driverEntry),
    pairDigest: request.pin,
    origin: request.origin,
  });
}

export function sandboxLaunchOptions(plan, home, temporary) {
  if (
    ![home, temporary].every(
      (path) => typeof path === "string" && isAbsolute(path),
    ) ||
    home === temporary
  )
    throw refusal("distinct private launch directories are required");
  return {
    executablePath: plan.chrome,
    chromiumSandbox: true,
    timeout: 10_000,
    env: { HOME: home, TMPDIR: temporary, PATH: "/usr/bin" },
  };
}

export function assertDriverInstance(
  plan,
  admittedModule,
  runnerEntry,
  runnerModule,
  launchedBy,
) {
  if (
    runnerEntry !== plan.driverEntry ||
    runnerModule !== admittedModule ||
    !admittedModule?.chromium ||
    launchedBy !== admittedModule.chromium
  )
    throw refusal("test runner did not use the admitted driver instance");
}

// Start from the catalog fixture's dependency, then the actual CJS fixture
// implementation in playwright/lib/index.js, not a repository-root lookup.
function runnerInstallation() {
  const app = createRequire(
    new URL("../../apps/web/tests/catalog.fixture.ts", import.meta.url),
  );
  const wrapper = createRequire(app.resolve("@playwright/test"));
  const runner = createRequire(wrapper.resolve("playwright/test"));
  const fixtures = createRequire(runner.resolve("./lib/index"));
  if (
    wrapper("./package.json").version !== "1.64.0" ||
    runner("./package.json").version !== "1.64.0"
  )
    throw refusal("pinned @playwright/test and playwright 1.64.0 required");
  return { cli: app.resolve("@playwright/test/cli"), runner, fixtures };
}

function pairedInstallation(plan) {
  const { cli, runner, fixtures } = runnerInstallation();
  // The public test entry also imports playwright/index.js. Reject a nested
  // second core, even when the two packages happen to have identical bytes.
  for (const from of [runner, fixtures]) {
    if (realpathSync(from.resolve("playwright-core")) !== plan.driverEntry)
      throw refusal(
        "packaged Playwright does not resolve the admitted driver entry",
      );
  }
  return { cli, fixtures };
}

export const preflightProject = "catalog-native-preflight";
export const diagnosticProject = "catalog-paired-owner-diagnostic";
export function nativeProject() {
  if (Object.hasOwn(process.env, "BRAID_CATALOG_OWNER_RELEASE_SHA256"))
    return diagnosticProject;
  if (
    Object.hasOwn(process.env, "BRAID_CATALOG_NATIVE_PAIR") ||
    Object.hasOwn(process.env, "BRAID_CATALOG_NATIVE_PAIR_SHA256")
  )
    return preflightProject;
  return undefined;
}

// The admitted artifact is the existing product release, not a provider of
// browser evidence. The real operator still performs its independent release,
// observer, source, publication, resource-absence and fixture checks.
function privateBytes(path, maximum) {
  const parent = dirname(path);
  const dir = lstatSync(parent);
  if (
    resolve(path) !== path ||
    realpathSync(parent) !== parent ||
    !dir.isDirectory() ||
    dir.uid !== process.getuid() ||
    (dir.mode & 0o777) !== 0o700
  )
    throw refusal(
      "diagnostic requires the owned private catalog release directory",
    );
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = fstatSync(fd);
    if (
      !st.isFile() ||
      st.uid !== dir.uid ||
      (st.mode & 0o777) !== 0o600 ||
      st.size > maximum
    )
      throw refusal(
        "diagnostic requires a bounded owned private catalog release file",
      );
    const bytes = readFileSync(fd);
    if (bytes.length > maximum)
      throw refusal("catalog release input exceeds limit");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function verifyReleasedOwner(
  releaseBytes,
  releasePin,
  configBytes,
  operatorBytes,
) {
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  if (sha(releaseBytes) !== releasePin)
    throw refusal("diagnostic catalog release pin differs");
  const release = JSON.parse(releaseBytes);
  if (
    release.schemaVersion !== "braid.catalog-browser-release.v1" ||
    release.released !== true ||
    release.sourceAndPublicationsAccepted !== true ||
    release.outerObserversAccepted !== true ||
    release.configurationSha256 !== sha(configBytes) ||
    release.operatorSha256 !== sha(operatorBytes)
  )
    throw refusal(
      "diagnostic catalog release is held or differs from its operator/configuration",
    );
}

export function admittedProduct(plan, releasePin) {
  const operator = fileURLToPath(new URL("./operator.mjs", import.meta.url));
  const config = process.env.BRAID_CATALOG_BROWSER_OPERATOR_CONFIG;
  const manifest = process.env.BRAID_CATALOG_BROWSER_MANIFEST;
  if (
    !digest(releasePin) ||
    process.env.BRAID_CATALOG_BROWSER_OPERATOR !== operator ||
    !config ||
    !manifest ||
    resolve(config) !== config ||
    resolve(manifest) !== manifest ||
    dirname(config) !== dirname(manifest)
  )
    throw refusal(
      "diagnostic requires the pinned release, checkout operator, private config and manifest",
    );
  try {
    const bytes = privateBytes(config, 16 * 1024 * 1024);
    const cfg = JSON.parse(bytes);
    if (
      cfg.schemaVersion !== "braid.catalog-browser-operator-config.v1" ||
      cfg.runtimeReleased !== true ||
      cfg.readOrigin !== plan.origin ||
      cfg.manifestPath !== manifest ||
      cfg.privateDirectory !== dirname(config) ||
      dirname(cfg.releasePath) !== dirname(config) ||
      cfg.source?.workspace !==
        dirname(fileURLToPath(new URL("../../package.json", import.meta.url)))
    )
      throw refusal(
        "diagnostic catalog configuration does not bind this release, checkout and origin",
      );
    const releaseBytes = privateBytes(cfg.releasePath, 65536);
    verifyReleasedOwner(
      releaseBytes,
      releasePin,
      bytes,
      readFileSync(operator),
    );
    return Object.freeze({
      operator,
      config,
      manifest,
      origin: plan.origin,
      fixtureId: cfg.fixtureId,
    });
  } catch (error) {
    if (error.message?.startsWith("catalog native CSP: ")) throw error;
    throw refusal("private catalog owner inputs could not be verified");
  }
}

// An identity check only. Neither a matching installed core nor this
// function's return value admits a pair or creates a browser owner.
export function verifyWorkerDriver(driverEntry, playwright) {
  const { fixtures } = pairedInstallation({ driverEntry });
  const core = fixtures(driverEntry);
  assertDriverInstance(
    { driverEntry },
    core,
    realpathSync(fixtures.resolve("playwright-core")),
    playwright,
    playwright.chromium,
  );
  if (
    core !== fixtures("playwright-core") ||
    core !==
      fixtures(join(dirname(driverEntry), "lib/coreBundle.js")).inprocess
        .playwright ||
    core.chromium._playwright !== core ||
    core.chromium._connection !== core._connection ||
    typeof core._connection?.toImpl !== "function"
  )
    throw refusal(
      "packaged runner does not own the admitted in-process Chromium driver",
    );
}

export function bindWorkerDriver(playwright) {
  const { fixtures: workerRequire } = runnerInstallation();
  const loaded = workerRequire.cache[workerRequire.resolve("playwright-core")];
  if (
    loaded?.exports !== playwright ||
    playwright?.chromium?._playwright !== playwright
  )
    throw refusal(
      "worker playwright fixture is not the pinned runner's loaded core instance",
    );
  if (process.versions.bun !== "1.4.5")
    throw refusal("packaged Bun 1.4.5 worker runtime required");
  if (
    !process.env.BRAID_CATALOG_NATIVE_PAIR ||
    !process.env.BRAID_CATALOG_NATIVE_PAIR_SHA256
  )
    throw refusal(
      "packaged worker requires both the immutable pair record and its independently admitted SHA-256",
    );
  const diagnostic = nativeProject() === diagnosticProject;
  const request = requestFrom([
    diagnostic ? "--diagnose-owners" : "--qualify",
    "--pair",
    process.env.BRAID_CATALOG_NATIVE_PAIR,
    "--pair-sha256",
    process.env.BRAID_CATALOG_NATIVE_PAIR_SHA256,
    "--origin",
    process.env.BRAID_CATALOG_BASE_URL,
    ...(diagnostic
      ? [
          "--owner-release-sha256",
          process.env.BRAID_CATALOG_OWNER_RELEASE_SHA256,
        ]
      : []),
  ]);
  let plan;
  try {
    plan = inspectInput(request);
  } catch (error) {
    if (error.message?.startsWith("catalog native CSP: ")) throw error;
    throw refusal("immutable pair inputs could not be verified");
  }
  verifyWorkerDriver(plan.driverEntry, playwright);
  const bundle = workerRequire(
    join(dirname(plan.driverEntry), "lib/coreBundle.js"),
  );
  if (typeof bundle.utils?.BraidDocumentEndReader !== "function")
    throw refusal("paired driver is missing the launch-owned terminal reader");
  return Object.freeze({ plan, core: playwright });
}

export function requireNativeCutoff() {
  // The paired journal cannot cover script at original registration.
  // No configuration, adapter, or outcome of a preflight opens this gate.
  throw refusal(
    "unsupported: native generation and browser-wide cutoff adapter is unavailable",
  );
}

export function main(args) {
  const request = requestFrom(args);
  const plan = inspectInput(request);
  const { cli } = pairedInstallation(plan);
  const cwd = fileURLToPath(new URL("../../apps/web/", import.meta.url));
  const product =
    request.ownerReleaseSha256 &&
    admittedProduct(plan, request.ownerReleaseSha256);
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    BRAID_CHROME: plan.chrome,
    BRAID_CATALOG_BASE_URL: request.origin,
    BRAID_CATALOG_NATIVE_PAIR: request.record,
    BRAID_CATALOG_NATIVE_PAIR_SHA256: request.pin,
  };
  let preflightOutput;
  try {
    // Use the same Bun runtime, pinned Playwright CLI, catalog config, spec
    // and worker fixtures as test:catalog-browser. Preflight needs no display.
    if (
      execFileSync("bun", ["--version"], {
        encoding: "utf8",
        cwd,
        timeout: 5000,
      }).trim() !== "1.4.5"
    )
      throw refusal("packaged Bun 1.4.5 runtime required");
    if (product) {
      // Only this explicit, released diagnostic uses the normal isolated
      // display launcher. Preflight never inherits operator or release inputs.
      execFileSync(
        "bun",
        [
          "run",
          "test:catalog-browser",
          `--project=${diagnosticProject}`,
          "--output",
          mkdtempSync(join(dirname(product.config), "catalog-owner-results-")),
        ],
        {
          cwd: fileURLToPath(new URL("../../", import.meta.url)),
          env: {
            ...env,
            BRAID_CATALOG_BROWSER_OPERATOR: product.operator,
            BRAID_CATALOG_BROWSER_OPERATOR_CONFIG: product.config,
            BRAID_CATALOG_BROWSER_MANIFEST: product.manifest,
            BRAID_CATALOG_OWNER_RELEASE_SHA256: request.ownerReleaseSha256,
          },
          stdio: "inherit",
          timeout: 1_020_000,
        },
      );
    } else {
      preflightOutput = mkdtempSync(
        join(tmpdir(), "catalog-native-preflight-"),
      );
      execFileSync(
        "bun",
        [
          cli,
          "test",
          "--config",
          "playwright.catalog.config.ts",
          `--project=${preflightProject}`,
          "catalog-history.spec.ts",
          "--output",
          preflightOutput,
        ],
        {
          cwd,
          env,
          stdio: "inherit",
          timeout: 120_000,
        },
      );
    }
  } catch (error) {
    if (error.message?.startsWith("catalog native CSP: ")) throw error;
    throw refusal(
      product
        ? "packaged catalog owner diagnostic did not complete"
        : "packaged catalog worker preflight did not admit the run",
    );
  } finally {
    if (preflightOutput)
      rmSync(preflightOutput, { recursive: true, force: true });
  }
  // Even a successful refusal diagnostic, or an unexpectedly skipped worker,
  // never returns a qualifying process status.
  requireNativeCutoff();
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    // Never print package contents, OS path diagnostics or environment data.
    console.error(
      error instanceof Error && error.message.startsWith("catalog native CSP: ")
        ? error.message
        : "catalog native CSP: launch inputs could not be verified",
    );
    process.exitCode = 1;
  }
}

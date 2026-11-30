// These transport controls use the built driver's reader and real OS children.
// The Ed25519 keys belong to the test children, not to a browser.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { bounded } from "./catalog-test-deadline.mjs";
import {
  retainDocumentRefusal,
  verifyDocumentShutdown,
} from "./document-receipt-end.mjs";

const marker = "BRAID_DOCUMENT_END_V1";
const statement = "driver-transport-control";
const fragment = marker.slice(0, 6);
const signature = "a".repeat(128);
const record = Buffer.from(`${marker} ${signature}\n`);
const pending = { terminalStatus: "pending", terminalSignature: null };
const invalid = { terminalStatus: "invalid", terminalSignature: null };
const absent = { terminalStatus: "absent", terminalSignature: null };
const valid = { terminalStatus: "valid", terminalSignature: signature };

function loadBundle(source, pin) {
  assert.equal(
    execFileSync("git", ["-C", source, "rev-parse", "HEAD"], {
      encoding: "utf8",
      windowsHide: true,
    }).trim(),
    "606ecd8b34bac100db32561b6278ffd76e5eb3cd",
  );
  const require = createRequire(import.meta.url);
  const driver = join(source, "packages/playwright-core");
  assert.equal(require(join(driver, "package.json")).version, "1.64.0");
  const bundle = join(driver, "lib/coreBundle.js");
  assert.match(pin, /^[0-9a-f]{64}$/);
  assert.equal(
    createHash("sha256").update(readFileSync(bundle)).digest("hex"),
    pin,
  );
  return require(bundle);
}

function checkReader(BraidDocumentEndReader) {
  for (let split = 0; split <= record.length; split++) {
    const reader = new BraidDocumentEndReader();
    assert.deepEqual(reader.read(), pending);
    reader.push(record.subarray(0, split), true);
    reader.push(record.subarray(split), true);
    assert.deepEqual(reader.read(), pending, "a full line still needs EOF");
    reader.end(true);
    reader.close();
    assert.deepEqual(reader.read(), valid);
    if (split) {
      const early = new BraidDocumentEndReader();
      early.push(record.subarray(0, split), false);
      early.push(record.subarray(split), true);
      early.end(true);
      assert.deepEqual(early.read(), invalid, `early first ${split} bytes`);
    }
  }
  // Every short marker, including a complete LF-terminated *prefix*, poisons
  // absence. A later valid record or EOF must not repair an earlier error.
  for (let size = 1; size <= marker.length; size++) {
    for (const suffix of ["", "\n", "\r\n", ` ${signature}\n`]) {
      if (size === marker.length && suffix === ` ${signature}\n`) continue;
      const reader = new BraidDocumentEndReader();
      reader.push(Buffer.from(marker.slice(0, size) + suffix), true);
      reader.end(true);
      assert.deepEqual(reader.read(), invalid);
    }
  }
  const longLog = "x".repeat(50000);
  for (const log of [
    "",
    "\n",
    `${longLog}\nBRAID_FIXTURE_UPDATE original=abc\r\n`,
  ]) {
    const reader = new BraidDocumentEndReader();
    reader.push(Buffer.from(log), false);
    reader.end(true);
    reader.close();
    assert.deepEqual(reader.read(), absent);
  }
  for (const fragment of [
    ` ${marker} ${signature}\n`,
    `${marker} ${signature}\r\n`,
    `${marker} ${signature.toUpperCase()}\n`,
    `${marker} ${signature}x\n`,
    `${longLog}${marker} ${signature}\n`,
    `BRAID_DOCUMENT_END_V2 ${signature}\n`,
    `${marker} ${signature}\nBRAID_DOCU\n`,
    `${marker} ${signature}`,
  ]) {
    const reader = new BraidDocumentEndReader();
    reader.push(Buffer.from(fragment), true);
    reader.push(record, true);
    reader.end(true);
    assert.deepEqual(reader.read(), invalid);
  }
  for (const failure of ["close", "fail"]) {
    for (const prefix of [Buffer.alloc(0), record]) {
      const reader = new BraidDocumentEndReader();
      reader.push(prefix, true);
      reader[failure]();
      reader.end(true);
      reader.close();
      assert.deepEqual(reader.read(), invalid);
    }
  }
  const earlyEof = new BraidDocumentEndReader();
  earlyEof.end(false);
  assert.deepEqual(earlyEof.read(), invalid);
}

async function checkLaunchOption(server, output) {
  const { chromium } = server.createPlaywright({ sdkLanguage: "javascript" });
  const flag = "--braid-csp-producer-journal";
  const name = "BRAID_CSP_PRODUCER_JOURNAL";
  const env = [{ name, value: "1" }];
  const base = {
    executablePath: join(output, "unbuilt-chrome"),
    chromiumSandbox: true,
  };
  const args = (changes, persistent = false) =>
    chromium.defaultArgs({ ...base, ...changes }, persistent, output);
  const previous = process.env[name];
  try {
    process.env[name] = "1";
    const defaults = await args({});
    assert.ok(!defaults.includes(flag), "ambient driver env is not an opt-in");
    assert.deepEqual(await args({ env }), [...defaults, flag]);
    for (const changes of [
      { env: [] },
      { env: [{ name, value: "0" }] },
      { env: [{ name, value: "1 " }] },
      { env: [{ name: name.toLowerCase(), value: "1" }] },
      { env, executablePath: undefined },
      { env, chromiumSandbox: false },
    ])
      assert.ok(!(await args(changes)).includes(flag));
    assert.ok(!(await args({ env }, true)).includes(flag), "persistent launch");
    for (const changes of [
      { args: [flag] },
      { args: ["--arbitrary"] },
      { channel: "chromium" },
      { ignoreDefaultArgs: [] },
      { ignoreAllDefaultArgs: true },
      { chromiumSandbox: false },
    ])
      await assert.rejects(
        async () =>
          chromium.launch(server.nullProgress, { ...base, env, ...changes }),
        /Fixture requires an explicit sandboxed executable and default arguments/,
      );
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

function runOwnedChild(mode) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = Buffer.from(
    publicKey.export({ format: "jwk" }).x,
    "base64url",
  ).toString("hex");
  const domain =
    mode === "other-domain" ? "other-test-domain" : "browser-shutdown";
  const signature = sign(
    null,
    Buffer.from(`${domain}:${process.pid}:${statement}`),
    privateKey,
  ).toString("hex");
  const line = `${marker} ${signature}`;
  const write = (text) => writeFileSync(2, text);
  setTimeout(() => process.exit(2), 10000).unref();
  if (mode === "early") write(`${line}\n`);
  write(`fixture-ready ${key}\n`);
  if (mode === "early-eof") process.exit(0);
  const outputs = {
    normal: `${line}\n`,
    "other-domain": `${line}\n`,
    split: `${line.slice(fragment.length)}\n`,
    "split-across-close": `${line.slice(fragment.length)}\n`,
    duplicate: `${line}\n${line}\n`,
    partial: `${line.slice(0, -4)}\n`,
    "short-marker": `${marker.slice(0, 8)}\n`,
    "short-marker-payload": `${marker.slice(0, 8)} ${signature}\n`,
    "bad-hex": `${marker} ${"z".repeat(128)}\n`,
    unterminated: line,
    "extra-fragment": `${line}\nBRAID_DOCU`,
    overlong: `${line}${"x".repeat(50000)}\n`,
  };
  const input = createInterface({ input: process.stdin });
  input.on("line", (command) => {
    if (command === "fragment") return write(fragment);
    if (command === "stage") return write(`${line}\nfixture-staged\n`);
    if (mode === "stdout-only") writeFileSync(1, `${line}\n`);
    if (outputs[mode]) write(outputs[mode]);
    input.close();
    process.stdin.destroy();
  });
}

async function checkChild(launchProcess, mode, expected, output) {
  const dir = join(output, mode);
  await mkdir(dir, { mode: 0o700 });
  let ready, staged, child;
  const started = new Promise((done) => {
    ready = done;
  });
  const sawStaged = new Promise((done) => {
    staged = done;
  });
  const fault = mode === "read-error" || mode === "close-before-eof";
  const owner = await launchProcess({
    command: process.execPath,
    args: [fileURLToPath(import.meta.url), "--owned-child", mode],
    stdio: "stdin",
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    tempDirectories: [],
    log: (message) => {
      const match = /\[err\] fixture-ready ([0-9a-f]{64})$/.exec(message);
      if (match) ready(match[1]);
      if (message.endsWith("[err] fixture-staged")) staged();
    },
    attemptToGracefullyClose: async () => {
      if (mode === "early-eof") return; // The original already exited.
      if (fault) child.stdin.write("stage\n");
      else if (mode === "split") child.stdin.write("fragment\n");
      else child.stdin.end("close\n");
    },
    onExit: () => {},
  });
  child = owner.launchedProcess;
  const exited = new Promise((done) =>
    child.once("close", (code, signal) => done([code, signal])),
  );
  const eof = new Promise((done) => child.stderr.once("end", done));
  // The OS pipe may split even this short write. No next write is permitted
  // until the driver has seen the whole fragment on the original stderr.
  const gotPrefix = () =>
    new Promise((done) => {
      let received = "";
      const onData = (bytes) => {
        received += bytes.toString("latin1");
        if (received.length < fragment.length) return;
        child.stderr.off("data", onData);
        done(received);
      };
      child.stderr.on("data", onData);
    });
  try {
    const key = await bounded(started, "original driver child");
    if (mode === "early-eof") await bounded(eof, "stderr EOF before close");
    assert.deepEqual(owner.readCloseDisposition(), {
      gracefulCalls: 0,
      forced: false,
      ...(mode === "early" || mode === "early-eof" ? invalid : pending),
    });
    if (mode === "split-across-close") {
      const prefix = gotPrefix();
      child.stdin.write("fragment\n");
      assert.equal(await bounded(prefix, "pre-close bytes"), fragment);
      assert.deepEqual(owner.readCloseDisposition(), {
        gracefulCalls: 0,
        forced: false,
        ...pending,
      });
    }
    if (mode === "forced")
      await bounded(owner.kill(), "owned child forced exit");
    else {
      const prefix = mode === "split" ? gotPrefix() : undefined;
      const closing = owner.gracefullyClose();
      if (prefix) {
        assert.equal(await bounded(prefix, "ordinary-close bytes"), fragment);
        assert.deepEqual(owner.readCloseDisposition(), {
          gracefulCalls: 1,
          forced: false,
          ...pending,
        });
        child.stdin.end("finish\n");
      } else if (fault) {
        await bounded(sawStaged, "complete terminal line before stderr fault");
        assert.deepEqual(owner.readCloseDisposition(), {
          gracefulCalls: 1,
          forced: false,
          ...pending,
        });
        const closed = new Promise((done) => child.stderr.once("close", done));
        child.stderr.destroy(
          mode === "read-error" ? Error("owned stderr read fault") : undefined,
        );
        await bounded(closed, "original stderr close");
        assert.equal(child.stderr.readableEnded, false);
        assert.deepEqual(owner.readCloseDisposition(), {
          gracefulCalls: 1,
          forced: false,
          ...invalid,
        });
        child.stdin.end("finish\n"); // The same child can still exit normally.
      }
      await bounded(closing, "owned child ordinary exit");
    }
    const exit = await bounded(exited, "original child exit");
    if (mode !== "forced") assert.deepEqual(exit, [0, null]);
    const close = owner.readCloseDisposition();
    assert.equal(close.gracefulCalls, mode === "forced" ? 0 : 1);
    assert.equal(close.forced, mode === "forced");
    assert.equal(close.terminalStatus, expected);
    const verify = () =>
      verifyDocumentShutdown(key, statement, child.pid, exit, close);
    if (expected === "valid") {
      assert.match(close.terminalSignature, /^[0-9a-f]{128}$/);
      if (mode === "other-domain")
        assert.throws(verify, /does not authenticate/);
      else verify();
    } else {
      assert.equal(close.terminalSignature, null);
      assert.throws(verify);
    }
    // Run the document fixture's actual publication gate against this child's
    // exit and observed stderr. A zero exit with malformed input earns no file.
    const observation = { mode, pid: child.pid, exit, close };
    const refusal = retainDocumentRefusal(
      (name, data) =>
        writeFile(join(dir, name), JSON.stringify(data), {
          flag: "wx",
          mode: 0o600,
        }),
      observation,
    );
    if (expected === "absent") {
      await refusal;
      assert.deepEqual(
        JSON.parse(await readFile(join(dir, "refusal.json"), "utf8")),
        observation,
      );
    } else {
      await assert.rejects(refusal);
      assert.deepEqual(await readdir(dir), [], "unexpected refusal.json");
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      await owner.kill();
  }
  console.log(`${mode}: ${expected}`);
}

async function runControls(source, pin) {
  const { server, utils } = loadBundle(source, pin);
  checkReader(utils.BraidDocumentEndReader);
  console.log("Built streaming reader: framing and EOF controls passed");
  const output = await mkdtemp(join(tmpdir(), "braid-driver-close-"));
  try {
    await checkLaunchOption(server, output);
    console.log("Built Chromium default arguments and launch guard passed");
    for (const [mode, expected] of [
      ["normal", "valid"],
      ["split", "valid"],
      ["other-domain", "valid"],
      ["missing", "absent"],
      ["stdout-only", "absent"],
      ...[
        "early",
        "early-eof",
        "split-across-close",
        "duplicate",
        "partial",
        "short-marker",
        "short-marker-payload",
        "bad-hex",
        "unterminated",
        "extra-fragment",
        "overlong",
        "close-before-eof",
        "read-error",
        "forced",
      ].map((mode) => [mode, "invalid"]),
    ])
      await checkChild(utils.launchProcess, mode, expected, output);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

assert.equal(
  process.argv.length,
  4,
  "expected pinned source directory and bundle SHA-256",
);
if (process.argv[2] === "--owned-child") runOwnedChild(process.argv[3]);
else await runControls(resolve(process.argv[2]), process.argv[3]);

// Paired Linux control: to-worker|to-creator port|stream|buffer /private/output
import assert from "node:assert/strict";
import { mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { bounded, until } from "./catalog-test-deadline.mjs";
import { launchFixture } from "./fixture.mjs";
import {
  ProducerJournalOwner,
  retainProducerArtifact,
} from "./producer-journal.mjs";

const [direction, kind, output] = process.argv.slice(2);
assert.equal(process.argv.length, 5);
assert.ok(["to-worker", "to-creator"].includes(direction));
assert.ok(["port", "stream", "buffer"].includes(kind));
assert.equal(process.platform, "linux");
assert.notEqual(process.getuid(), 0);
assert.ok(isAbsolute(output) && resolve(output) === output);
assert.notEqual(process.env.HOME, process.env.TMPDIR);
for (const dir of [process.env.HOME, process.env.TMPDIR]) {
  assert.equal(await realpath(dir), dir);
  const info = await stat(dir);
  assert.ok(
    info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077),
  );
  assert.deepEqual(await readdir(dir), []);
  assert.notEqual(dir, output);
}
await mkdir(output, { mode: 0o700 });
const parent = await open(dirname(output), "r");
try {
  await parent.sync();
} finally {
  await parent.close();
}

const reason = "untracked-worker-message-transfer";
const origin = "https://worker-transfer.invalid";
const rows = (head, kind) =>
  head.journal
    .split("\n")
    .map((line) => line.split(":"))
    .filter((line) => line[1] === kind);

// Run in the actual sender and receiver realms. The listener holds the native
// event; data (especially transferable streams) is only read after the signed
// native head has been observed. Page state never submits a journal receipt.
function listen() {
  const target = globalThis.transferEndpoint;
  globalThis.transferEvent = new Promise((resolve) => {
    const capture = (event) => {
      target.removeEventListener("message", capture);
      target.removeEventListener("messageerror", capture);
      resolve(event);
    };
    target.addEventListener("message", capture);
    target.addEventListener("messageerror", capture);
  });
}
function postBaseline() {
  const target = globalThis.transferEndpoint;
  const duplicate = new ArrayBuffer(1);
  try {
    target.postMessage(duplicate, { transfer: [duplicate, duplicate] });
    throw Error("invalid transfer list published");
  } catch (error) {
    if (error.name !== "DataCloneError" || duplicate.byteLength !== 1)
      throw error;
  }
  if (!crossOriginIsolated) throw Error("isolated realm required");
  const shared = new SharedArrayBuffer(4);
  Atomics.store(new Int32Array(shared), 0, 73);
  target.postMessage(shared, { transfer: [] });
}
function postTransfer({ direction, kind }) {
  const target = globalThis.transferEndpoint;
  let value;
  if (kind === "port") {
    const channel = new MessageChannel();
    globalThis.retainedPeer = channel.port2;
    value = channel.port1;
  } else if (kind === "stream") {
    value = new ReadableStream();
  } else {
    value = Uint8Array.of(73).buffer;
  }
  // Exercise both IDL overloads, which share the same accepted native options.
  target.postMessage(
    value,
    direction === "to-worker" ? [value] : { transfer: [value] },
  );
  if (kind === "buffer" && value.byteLength !== 0)
    throw Error("buffer was not moved");
}
async function received(kind) {
  const event = await globalThis.transferEvent;
  if (
    !event.isTrusted ||
    event.type !== "message" ||
    event.target !== globalThis.transferEndpoint
  )
    return false;
  if (kind === "port")
    return event.ports.length === 1 && event.data === event.ports[0];
  if (event.ports.length) return false;
  if (kind === "stream") return event.data instanceof ReadableStream;
  if (kind === "shared")
    return (
      event.data instanceof SharedArrayBuffer &&
      Atomics.load(new Int32Array(event.data), 0) === 73
    );
  return (
    event.data instanceof ArrayBuffer && new Uint8Array(event.data)[0] === 73
  );
}

let browser, owner, context;
let closingContext = false;
try {
  browser = await launchFixture({ producerJournal: true });
  owner = new ProducerJournalOwner(browser, output);
  await owner.begin();
  context = await browser.newContext();
  const contexts = await owner.contexts();
  assert.equal(contexts.length, 1);
  const ctx = await owner.enroll(contexts[0], "native-csp-observations");
  await context.route("**/*", (route) => {
    const url = route.request().url();
    const script = url === origin + "/worker.js";
    if (!script && url !== origin + "/owner") return route.abort();
    return route.fulfill({
      headers: {
        "content-type": script ? "text/javascript" : "text/html",
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
      },
      body: script
        ? "globalThis.transferEndpoint = self;"
        : "<!doctype html><title>owner</title>",
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  assert.equal((await page.goto(origin + "/owner")).status(), 200);
  const session = await context.newCDPSession(page);
  let creator;
  try {
    const { targetInfo } = await session.send("Target.getTargetInfo");
    const { frameTree } = await session.send("Page.getFrameTree");
    assert.equal(targetInfo.browserContextId, contexts[0]);
    creator = await owner.frameIdentity(
      ctx,
      targetInfo.targetId,
      frameTree.frame.id,
    );
  } finally {
    await session.detach();
  }
  const [worker] = await Promise.all([
    page.waitForEvent("worker"),
    page.evaluate(() => {
      globalThis.transferEndpoint = new Worker("/worker.js");
    }),
  ]);
  await until(
    () => worker.evaluate(() => globalThis.transferEndpoint === self),
    (ready) => ready,
    "original worker script start",
  );
  const sender = direction === "to-worker" ? page : worker;
  const receiver = direction === "to-worker" ? worker : page;
  await receiver.evaluate(listen);
  await sender.evaluate(postBaseline);
  const baseline = await until(
    () => owner.read(),
    (h) => {
      assert.equal(h.reason, "");
      return (
        rows(h, "message-return").length === 1 &&
        rows(h, "message-send").length === 1
      );
    },
    "ordinary empty-transfer native send and return after failed clone",
  );
  const born = rows(baseline, "birth").filter(
    (r) => r[2] === String(ctx) && r[3] === "dedicated",
  );
  assert.equal(born.length, 1);
  const [, , , , child, parentToken] = born[0];
  assert.equal(parentToken, creator);
  assert.deepEqual(
    rows(baseline, "worker-request").map((r) => r.slice(2)),
    [[creator, child]],
  );
  const [source, destination] =
    direction === "to-worker" ? [creator, child] : [child, creator];
  const [send] = rows(baseline, "message-send");
  assert.deepEqual(send.slice(3), [source, destination]);
  assert.deepEqual(rows(baseline, "message-return")[0].slice(2), [
    send[2],
    destination,
  ]);
  assert.equal(
    await bounded(
      receiver.evaluate(received, "shared"),
      "ordinary shared buffer",
    ),
    true,
  );

  await receiver.evaluate(listen);
  await owner.checkpoint("prepare-context", ctx);
  await sender.evaluate(postTransfer, { direction, kind });
  await until(
    () => owner.read(),
    (h) => {
      assert.ok(!h.reason || h.reason === reason, h.reason);
      return (
        h.reason === reason &&
        rows(h, "rejected-publication").some((r) => r[2] === source)
      );
    },
    "transfer veto from the actual sender",
  );
  assert.equal(
    await bounded(
      receiver.evaluate(received, kind),
      "ordinary transferred value",
    ),
    true,
  );
  await retainProducerArtifact(output, "transfer.json", {
    direction,
    kind,
    source,
    destination,
  });

  closingContext = true;
  await bounded(context.close(), "ordinary original context close");
  assert.deepEqual(await owner.contexts(), []);
  const disposed = (h) =>
    rows(h, "context-gone").some((r) => r[2] === String(ctx)) &&
    [child, creator].every((token) =>
      rows(h, "host-gone").some((r) => r[2] === token),
    );
  await until(
    () => owner.read(),
    disposed,
    "original context, frame and worker disposal",
  );
  await owner.close(reason, (final) => {
    assert.ok(disposed(final));
    assert.deepEqual(
      rows(final, "rejected-publication").map((r) => r.slice(2)),
      [[source, reason]],
    );
    for (const rowKind of ["message-send", "message-return"])
      assert.deepEqual(
        rows(final, rowKind),
        rows(baseline, rowKind),
        "transfer earned ordinary message credit",
      );
  });
  console.log(
    `${direction} ${kind}: original sender refused, ordinary transfer arrived`,
  );
} finally {
  try {
    if (context && !closingContext) await context.close();
  } finally {
    if (browser && !owner?.closing) await browser.close();
  }
}

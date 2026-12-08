// One sandboxed browser and one last target per case. A missing native
// retirement or final signature fails even if all ordinary closes resolve.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  stat,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { bounded, until } from "./catalog-test-deadline.mjs";
import { startUntrackedChild } from "./document-child-actor.mjs";
import { launchFixture, origin } from "./fixture.mjs";
import { PrefixJournal } from "./receipt-probe.mjs";
import {
  assertDocumentDisposal,
  documentReceiptStatement,
  retainDocumentRefusal,
  sha256,
  verifyDocumentShutdown,
} from "./document-receipt-end.mjs";

const [mode, output] = process.argv.slice(2);
const refusals = new Map([
  ["dedicated-worker-refusal", "unsupported-dedicated-worker"],
  ["shared-worker-refusal", "unsupported-shared-worker"],
  ["worklet-refusal", "unsupported-worklet"],
  ["replacement-refusal", "late-document"],
]);
assert(
  [
    "zero",
    "html",
    "xhtml",
    "svg",
    "removed",
    "shadow-open",
    "shadow-closed",
    "after-prepare",
    "during-close",
    ...refusals.keys(),
  ].includes(mode),
);
assert.equal(process.argv.length, 4);
assert.ok(
  isAbsolute(output) && resolve(output) === output,
  "new absolute private output directory required",
);
assert.equal(process.platform, "linux");
assert.notEqual(process.getuid(), 0);
const privateDirs = [process.env.HOME, process.env.TMPDIR];
for (const dir of privateDirs) {
  assert.ok(isAbsolute(dir) && (await realpath(dir)) === dir);
  const info = await stat(dir);
  assert.ok(
    info.isDirectory() &&
      info.uid === process.getuid() &&
      (info.mode & 0o077) === 0,
  );
  assert.deepEqual(
    await readdir(dir),
    [],
    "new empty fixture directory required",
  );
}
assert.notEqual(...privateDirs);
await mkdir(output, { mode: 0o700 }); // EEXIST refuses, including a partial prior run.
async function syncDirectory(dir) {
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
await syncDirectory(dirname(output));
async function retain(name, data) {
  const handle = await open(join(output, name), "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(data) + "\n");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(output);
}

const html = "<!doctype html><title>Document receipt</title><body></body>";
// This already-reservable fixture URL is a trustworthy origin for worklets.
// HTTP is intercepted even here; the namespace's single interface stays down.
const pageOrigin = refusals.has(mode) ? "http://127.0.0.1:45921" : origin;
const destination = refusals.has(mode)
  ? `${pageOrigin}/catalog/organizations/not-a-uuid/projects`
  : `${pageOrigin}/fixture`;
const [mime, body] =
  mode === "svg"
    ? ["image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg"/>']
    : mode === "xhtml"
      ? [
          "application/xhtml+xml",
          '<html xmlns="http://www.w3.org/1999/xhtml"><head/><body/></html>',
        ]
      : ["text/html", html];
async function runControl() {
  const journal = new PrefixJournal(join(output, "journal"));
  const { epoch } = journal;
  let browser, context;
  let closingContext = false,
    closingBrowser = false;
  try {
    browser = await launchFixture();
    const implementation = browser._connection.toImpl(browser);
    const root = implementation._connection.rootSession;
    const launch = implementation.options.browserProcess;
    const child = launch.process;
    assert.equal(root, implementation._session);
    assert.equal(root._sessionId, "");
    assert.equal(
      implementation.options.customExecutablePath,
      resolve(process.env.BRAID_CHROME),
    );
    const pendingClose = {
      gracefulCalls: 0,
      forced: false,
      terminalStatus: "pending",
      terminalSignature: null,
    };
    assert.deepEqual(launch.readCloseDisposition(), pendingClose);
    assert.equal(child.exitCode, null);
    const exited = new Promise((done) =>
      child.once("close", (code, signal) => done([code, signal])),
    );
    const pid = child.pid;
    const { processInfo } = await root.send("SystemInfo.getProcessInfo");
    assert.deepEqual(
      processInfo.filter(({ type }) => type === "browser").map(({ id }) => id),
      [pid],
    );
    const contexts = async () =>
      (await root.send("Target.getBrowserContexts")).browserContextIds;
    const targets = async () => {
      const { targetInfos } = await root.send("Target.getTargets", {
        filter: [
          { type: "browser", exclude: true },
          { type: "tab", exclude: true },
          {},
        ],
      });
      return targetInfos.map(({ targetId, type, browserContextId }) => ({
        targetId,
        type,
        browserContextId,
      }));
    };
    assert.deepEqual(await contexts(), []);
    assert.deepEqual(await targets(), [], "preexisting target");
    context = await browser.newContext({ serviceWorkers: "block" });
    const ids = await contexts();
    assert.equal(ids.length, 1);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = Buffer.from(
      publicKey.export({ format: "jwk" }).x,
      "base64url",
    ).toString("hex");
    const signed = (text) =>
      sign(null, Buffer.from(text), privateKey).toString("hex");
    const { runId } = await root.send("Browser.beginBraidInventory", {
      epoch,
      publicKey: pub,
      browserContextId: ids[0],
    });
    await context.route("**/*", (route) => {
      const url = route.request().url();
      if (url === pageOrigin + "/seed")
        return route.fulfill({ contentType: "text/html", body: html });
      if (url !== destination) return route.abort();
      return route.fulfill({
        headers: {
          "content-type": mime,
          "content-security-policy": "style-src 'none'",
        },
        body,
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(pageOrigin + "/seed");
    const target = await context.newCDPSession(page);
    const { targetInfo } = await target.send("Target.getTargetInfo");
    assert.equal(targetInfo.type, "page");
    assert.equal(targetInfo.browserContextId, ids[0]);
    const { frameTree } = await target.send("Page.getFrameTree");
    await target.send("Audits.reserveBraidReceiptDocument", {
      epoch,
      frameId: frameTree.frame.id,
    });
    const response = await page.goto(destination);
    assert.equal(response.status(), 200);
    assert.equal(await response.headerValue("content-type"), mime);
    const type = await page.evaluate(() => ({
      mime: document.contentType,
      html: document instanceof HTMLDocument,
      xml: document instanceof XMLDocument,
      root: document.documentElement.localName,
    }));
    assert.deepEqual(type, {
      mime,
      html: mime === "text/html",
      xml: mime !== "text/html",
      root: mode === "svg" ? "svg" : "html",
    });
    const { generation } = await target.send("Audits.readBraidWork", { epoch });
    const inventory = () => root.send("Browser.readBraidInventory", { runId });
    const readReceipt = () =>
      root.send("Browser.readBraidDocumentReceipts", {
        runId,
      });
    const receipt = async () => {
      const reply = await readReceipt();
      assert.equal(
        reply.failed,
        false,
        "original native receipt stream refused",
      );
      return reply;
    };
    const born = await until(
      receipt,
      (r) => r.opened,
      "original receipt binding",
    );
    assert.deepEqual(born, {
      generation,
      records: "",
      opened: true,
      settled: false,
      disposed: false,
      failed: false,
    });
    const shadow = mode.startsWith("shadow-");
    const receiver = shadow
      ? "shadow-element"
      : mode === "removed"
        ? "document"
        : "element";
    const returned = `P:1:inline-style\nR:1:${receiver}\n`;
    const appendStyle = () => {
      const style = document.createElement("style");
      style.textContent = "body { color: green; }";
      document.body.append(style);
    };
    if (mode === "during-close") {
      await page.evaluate(() => {
        window.addEventListener(
          "pagehide",
          (event) => {
            if (!event.isTrusted || event.persisted) return;
            const style = document.createElement("style");
            style.textContent = "body { color: green; }";
            document.body.append(style);
          },
          { once: true },
        );
      });
    } else if (
      !refusals.has(mode) &&
      mode !== "zero" &&
      mode !== "after-prepare"
    ) {
      const actual = await bounded(
        page.evaluate(
          (mode) =>
            new Promise((done) => {
              const doc = document;
              const container = doc.body ?? doc.documentElement;
              const style = doc.createElementNS(
                doc.documentElement.namespaceURI,
                "style",
              );
              const host = mode.startsWith("shadow-")
                ? container.appendChild(doc.createElement("div"))
                : null;
              const root = host?.attachShadow({
                mode: mode === "shadow-closed" ? "closed" : "open",
              });
              let inner;
              style.addEventListener(
                "securitypolicyviolation",
                (event) => {
                  inner = event;
                },
                { once: true },
              );
              doc.addEventListener(
                "securitypolicyviolation",
                (event) => {
                  done(
                    event.isTrusted &&
                      event.effectiveDirective === "style-src-elem" &&
                      event.target ===
                        (host ?? (mode === "removed" ? doc : style)) &&
                      (mode === "removed" ? !inner : inner === event),
                  );
                },
                { once: true },
              );
              style.textContent = "* { color: green; }";
              (root ?? container).append(style);
              if (mode === "removed") style.remove();
            }),
          mode,
        ),
        "ordinary DOM dispatch",
      );
      assert.equal(actual, true, "original DOM receiver");
    }
    const expectedBefore =
      refusals.has(mode) ||
      ["zero", "after-prepare", "during-close"].includes(mode)
        ? ""
        : returned;
    const pre = await until(
      receipt,
      (r) => r.records === expectedBefore,
      "original pre-close receipt",
    );
    assert.equal(pre.generation, generation);
    assert.deepEqual(context.pages(), [page]);
    const originalTargets = await targets();
    assert.deepEqual(
      originalTargets,
      [
        {
          type: "page",
          targetId: targetInfo.targetId,
          browserContextId: ids[0],
        },
      ],
      "unexpected peer",
    );
    const before = await inventory();
    const prepare = {
      mode,
      runId,
      epoch,
      generation,
      before,
      pre,
      originalTargets,
      publicKey: pub,
      pid,
    };
    await retain("prepare.json", prepare);
    const first = journal.accept(
      epoch,
      1,
      before.revision,
      "0".repeat(64),
      sha256(JSON.stringify(prepare)),
    );
    const prefix = `1:${first.digest}`;
    const checkpoint = `${prefix}:${signed(`braid-fence-v1:${runId}:${epoch}:${before.revision}:${before.digest}:${prefix}`)}`;
    const { snapshotToken: ticket, disposition } = await root.send(
      "Browser.prepareBraidDocumentReceipt",
      {
        runId,
        ...before,
        checkpoint,
        generation,
        receiptDigest: sha256(pre.records),
      },
    );
    assert.equal(disposition, "renderer-producer-coverage-unproven");
    if (mode === "after-prepare") await page.evaluate(appendStyle);
    if (mode === "replacement-refusal") {
      await page.reload();
    } else if (refusals.has(mode)) {
      await bounded(
        page.evaluate(startUntrackedChild, mode),
        "original child startup",
      );
    }
    closingContext = true;
    await context.close(); // Last target, no peer and no read on a replacement session.
    const refusal = refusals.get(mode);
    const final = await until(
      refusal ? readReceipt : receipt,
      (r) => r.disposed && (refusal ? r.failed : r.settled),
      "original receipt or refusal after context disposal",
    );
    assert.equal(final.generation, generation);
    assert.ok(final.records.startsWith(pre.records));
    const disposal = await root.send("Browser.verifyBraidDisposal", {
      runId,
      revision: before.revision,
      digest: before.digest,
      snapshotToken: ticket,
      checkpoint,
    });
    const after = await inventory();
    assert.deepEqual(await contexts(), []);
    if (refusal) {
      assert.equal(disposal.disposition, refusal);
      assert.equal(disposal.disposed, true);
      if (mode === "replacement-refusal") {
        const changes = disposal.transitions
          .split("\n")
          .map((line) => line.split(":"));
        assert.ok(
          changes.some(([kind, token]) => kind === "B" && token !== generation),
        );
        assert.ok(
          changes.some(([kind, token]) => kind === "D" && token === generation),
        );
      }
    } else {
      assert.equal(final.records, mode === "zero" ? "" : returned);
      assertDocumentDisposal(runId, epoch, generation, before, after, disposal);
      assert.deepEqual(await targets(), [], "last target did not disappear");
    }
    const observations = {
      mode,
      runId,
      epoch,
      ticket,
      checkpoint,
      generation,
      final,
      disposal,
      after,
    };
    await retain("document.json", observations);
    journal.accept(
      epoch,
      2,
      after.revision,
      first.digest,
      sha256(JSON.stringify(observations)),
    );
    const journalDigest = sha256(await readFile(join(output, "journal")));
    const statement = documentReceiptStatement({
      runId,
      epoch,
      ticket,
      checkpoint,
      generation,
      inventoryDigest: after.digest,
      preparedRecords: pre.records,
      records: final.records,
      journalDigest,
    });
    const signature = signed(statement);
    const arm = root.send("Browser.armBraidDocumentReceiptEnd", {
      runId,
      snapshotToken: ticket,
      journalDigest,
      signature,
    });
    let end;
    if (refusal) {
      await assert.rejects(arm, /original document receipt end unavailable/);
    } else {
      end = await arm;
      await retain("armed.json", {
        statement,
        signature,
        publicKey: end.publicKey,
        pid,
      });
    }
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.deepEqual(launch.readCloseDisposition(), pendingClose);
    closingBrowser = true;
    await browser.close();
    const exit = await exited;
    const close = launch.readCloseDisposition();
    if (refusal) {
      await retainDocumentRefusal(retain, {
        mode,
        generation,
        refusal,
        pid,
        exit,
        close,
      });
      console.log(`${mode}: original browser refused ${refusal}`);
      return;
    }
    verifyDocumentShutdown(end.publicKey, statement, pid, exit, close);
    const terminal = {
      mode,
      pid,
      exit,
      close,
      scope: "one-native-document-dispatch-stream",
    };
    await retain("shutdown.json", terminal);
    console.log(
      `${mode}: original document receipt and signed ordinary shutdown verified; browser-wide coverage unavailable`,
    );
  } finally {
    try {
      if (context && !closingContext) await context.close();
    } finally {
      try {
        if (browser && !closingBrowser) await browser.close();
      } finally {
        journal.close();
      }
    }
  }
}
await runControl();

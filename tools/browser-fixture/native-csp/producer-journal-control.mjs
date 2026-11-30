// Paired Linux control. Bounded CSP observations cannot enroll script or
// authorize clean shutdown. Only the empty strict context has no such origin.
import assert from "node:assert/strict";
import { mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { bounded, until } from "./catalog-test-deadline.mjs";
import { launchFixture } from "./fixture.mjs";
import {
  ProducerJournalOwner,
  producerCutoffRefusal,
  retainProducerArtifact,
  unownedPromiseJobs,
} from "./producer-journal.mjs";
import {
  assertNativeTargetReceipt,
  cases as domCases,
} from "./dom-target-expectations.mjs";
import { exerciseDomTarget } from "./dom-target-actor.mjs";
import { startUntrackedChild } from "./document-child-actor.mjs";
import { startResponseReaderServer } from "./response-reader-server.mjs";
import {
  completePeerRead,
  finishOriginalRead,
  holdOriginalRead,
  replacePendingReader,
  watchResponseRequests,
} from "./response-reader-actor.mjs";
import {
  checkReader,
  checkReaderPair,
  waitForReader,
} from "./response-reader-receipts.mjs";

const [mode, output] = process.argv.slice(2);
assert.equal(process.argv.length, 4);
const scriptAdmissionCase =
  mode === "promise-enrollment" || mode === "script-disabled-enrollment";
const interruptedWorker = mode === "worker-interrupted-thenable";
const responseModes = [
  "response-read",
  "response-cancel",
  "response-error",
  "response-abandon",
  "response-replace",
];
const readerCase = responseModes.includes(mode);
const teeCase = mode === "fetch-body-refusal" || mode === "fetch-tee-refusal";
const refusals = new Map([
  ["port-refusal", "untracked-port-delivery"],
  ["window-message-refusal", "untracked-window-message"],
  ["database-refusal", "untracked-database-request"],
  ["database-list-refusal", "untracked-database-request"],
  ["database-delete-refusal", "untracked-database-request"],
  ["worklet-refusal", "untracked-worklet"],
  ["browser-observer-refusal", "untracked-report-observer"],
  ["fetch-body-refusal", "untracked-response-body-tee"],
  ["fetch-tee-refusal", "untracked-response-body-tee"],
  ["response-abandon", "unsettled-response-reader"],
  ["response-replace", "unsettled-response-reader"],
  ["worker-outstanding", "unsettled-producer-retirement"],
  ["worker-interrupted-thenable", "unverified-worker-shutdown"],
  ["unsupported-document", "unsupported-document-flavor"],
  ["promise-enrollment", unownedPromiseJobs],
  ["script-disabled-enrollment", unownedPromiseJobs],
]);
assert.ok(
  [
    "frames",
    "workers",
    "browser-dom",
    "browser-report",
    "after-prepare",
    "during-close",
    "empty-context",
    ...Object.keys(domCases),
    ...responseModes,
    ...refusals.keys(),
  ].includes(mode),
);
assert.equal(process.platform, "linux");
assert.notEqual(process.getuid(), 0);
assert.ok(isAbsolute(output) && resolve(output) === output);
for (const dir of [process.env.TMPDIR, process.env.HOME]) {
  assert.equal(await realpath(dir), dir);
  const info = await stat(dir);
  assert.ok(
    info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077),
  );
  assert.deepEqual(await readdir(dir), []);
  assert.notEqual(dir, output);
}
assert.notEqual(process.env.HOME, process.env.TMPDIR);
await mkdir(output, { mode: 0o700 });
const parent = await open(dirname(output), "r");
try {
  await parent.sync();
} finally {
  await parent.close();
}

const a = "https://owner.invalid",
  b = "https://child.invalid",
  c = "https://other.invalid";
const pageUrl = a + "/owner";
const isolation = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
};
// A separate timer starts the job after the original setup message returned.
// The parent terminates only after the ordinary thenable has entered. Reaching
// either normal return marker (including by timing out) fails the control.
const interruptedScript = `self.onmessage = ({data}) => {
  const state = new Int32Array(data);
  setTimeout(() => {
    Promise.resolve({then(resolve) {
      Atomics.store(state, 0, 1);
      Atomics.wait(state, 0, 1, 15000);
      Atomics.store(state, 0, 2);
      resolve(7);
    }}).then(() => Atomics.store(state, 0, 3));
  }, 0);
};`;
const script = `self.addEventListener("securitypolicyviolation", e => {
  if (!e.isTrusted || e.target !== self || e.effectiveDirective !== "connect-src") return;
  if (self.workerCase === "pending" &&
      (self.inputReads !== 1 || !self.heldReaction || self.resumed)) return;
  if (self.workerCase === "thenable" && (self.called !== 1 || self.value !== 7)) return;
  self.postMessage("original-completed:" + self.workerCase);
  self.close();
}, {once:true});
self.onmessage = async e => {
  if (!["pending", "thenable", "start"].includes(e.data)) return;
  self.workerCase = e.data;
  if (e.data === "pending") {
    const input = new Promise(resolve => { self.releaseInput = resolve; });
    self.inputReads = 0;
    self.heldReaction = Array.fromAsync({
      length: 1, get 0() { ++self.inputReads; return input; }
    }, () => { self.resumed = true; });
  } else if (e.data === "thenable") {
    self.called = 0;
    self.value = await Promise.resolve({then(resolve) { ++self.called; resolve(7); }});
  }
  fetch("/blocked").catch(() => {});
};`;

function rows(head, kind) {
  return head.journal
    .split("\n")
    .map((line) => line.split(":"))
    .filter((line) => line[1] === kind);
}

function checkFetchTeardown(head, frame, ctx, fetchIds) {
  const onFrame = (kind) => rows(head, kind).filter((row) => row[2] === frame);
  const retired = onFrame("retire");
  const disconnected = onFrame("disconnect");
  assert.deepEqual(
    retired.map((row) => row.slice(2)),
    [[frame, "0"]],
  );
  assert.equal(disconnected.length, 1);
  assert.ok(Number(retired[0][0]) < Number(disconnected[0][0]));
  assert.equal(onFrame("host-gone").length, 1);
  assert.equal(
    rows(head, "context-gone").filter((row) => row[2] === String(ctx)).length,
    1,
  );
  for (const id of Object.values(fetchIds)) {
    for (const kind of ["response-reader", "fetch-client", "resource"]) {
      const last = onFrame(kind)
        .filter((row) => row[3] === id)
        .at(-1);
      assert.ok(
        Number(last?.[0]) < Number(retired[0][0]),
        `${kind} before frame retirement`,
      );
    }
  }
}
function appendBlockedStyle() {
  const node = document.createElement("style");
  node.textContent = ":root { color: green; }";
  document.head.append(node);
}
async function routes(context) {
  await context.route("**/*", (route) => {
    const url = route.request().url();
    const html = (body, policy) =>
      route.fulfill({
        headers: {
          "content-type": "text/html",
          ...(mode === "worker-outstanding" || interruptedWorker
            ? isolation
            : {}),
          ...(policy && { "content-security-policy": policy }),
        },
        body: "<!doctype html><title>original</title>" + body,
      });
    if (url === pageUrl) {
      if (mode === "unsupported-document")
        return route.fulfill({
          contentType: "application/xml",
          body: "<fixture/>",
        });
      if (mode === "worklet-refusal") return html("", "style-src 'none'");
      const browserReport =
        mode === "browser-report" || mode === "browser-observer-refusal";
      const child = [
        "browser-dom",
        "browser-report",
        "browser-observer-refusal",
        "frames",
        "window-message-refusal",
      ].includes(mode);
      return html(
        child ? `<iframe src="${b}/first"></iframe>` : "<body></body>",
        `style-src 'none'; worker-src 'self'; frame-src ${b}${browserReport ? " " + c : ""}`,
      );
    }
    if (url === b + "/first")
      return html(
        `<a href="${b}/redirect">Redirect</a><a href="${c}/ancestors">Ancestors</a>`,
      );
    if (url === b + "/redirect")
      return route.fulfill({
        status: 302,
        headers: { location: c + "/blocked" },
      });
    if (url === c + "/ancestors") return html("", "frame-ancestors 'none'");
    if (teeCase && url === a + "/data")
      return route.fulfill({
        contentType: "text/plain",
        headers: {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
        body: "original response",
      });
    if (
      url === a + "/worker.js" ||
      (mode === "worker-outstanding" && url === a + "/held.js")
    )
      return route.fulfill({
        headers: {
          "content-type": "text/javascript",
          "content-security-policy": "connect-src 'none'",
          ...(mode === "worker-outstanding" || interruptedWorker
            ? isolation
            : {}),
        },
        body: url.endsWith("/held.js")
          ? `self.onmessage = ({data}) => {
          fetch("/blocked").catch(() => {});
          // No dispatch task can run on A until its current task returns.
          const gate = new Int32Array(data);
          if (Atomics.wait(gate, 0, 0, 30000) === "timed-out") throw Error("hold expired");
          self.close();
        };`
          : interruptedWorker
            ? interruptedScript
            : script,
      });
    return route.abort();
  });
}

function checkActorReceipt(head, mode, original, receiverDocument) {
  assertNativeTargetReceipt(
    mode,
    original,
    receiverDocument,
    rows(head, "produce").map((r) => r.slice(2)),
    rows(head, "return").map((r) => r.slice(2)),
  );
}

function checkBrowserHandoff(head, original, report) {
  const sends = rows(head, "browser-send");
  assert.equal(sends.length, 1);
  const [, , id, target, kind] = sends[0];
  assert.equal(target, original);
  assert.equal(kind, report ? "report" : "dom");
  assert.deepEqual(
    rows(head, "receive").map((r) => r.slice(2)),
    [[id, original, kind]],
  );
  assert.deepEqual(
    rows(head, "produce").map((r) => r.slice(2)),
    report ? [] : [[original, "1", "html-document", id]],
  );
  assert.deepEqual(
    rows(head, "return").map((r) => r.slice(2)),
    report ? [] : [[original, "1", "document"]],
  );
}

function workerDisposed(head, worker) {
  return ["retire", "disconnect", "host-gone"].every((kind) =>
    rows(head, kind).some((r) => r[2] === worker),
  );
}

function checkWorkerScriptLifetime(head, worker) {
  const created = rows(head, "worker-script-created").filter(
    (r) => r[2] === worker,
  );
  assert.equal(created.length, 1);
  const script = created[0][3];
  assert.match(script, /^[A-F0-9]{32}$/);
  assert.ok(["tracker", "no-tracker"].includes(created[0][4]));
  assert.equal(
    rows(head, "worker-script-created").filter((r) => r[3] === script).length,
    1,
  );
  const detached = rows(head, "worker-script-detached").filter(
    (r) => r[2] === worker,
  );
  assert.deepEqual(
    detached.map((r) => r.slice(2)),
    [[worker, script]],
  );
  assert.ok(Number(created[0][0]) < Number(detached[0][0]));
  return Number(detached[0][0]);
}

function checkCompletedWorker(head, creator, worker) {
  assert.equal(
    producerCutoffRefusal(head.journal),
    head.reason || unownedPromiseJobs,
  );
  const detached = checkWorkerScriptLifetime(head, worker);
  const ret = rows(head, "retire").find((r) => r[2] === worker);
  assert.ok(detached < Number(ret?.[0]));
  for (const [kind, expected] of [
    ["script-enrollment-refused", [worker, unownedPromiseJobs]],
    ["produce", [worker, "1", "worker", "0"]],
    ["return", [worker, "1", "worker"]],
    ["retire", [worker, "1"]],
    ["disconnect", [worker]],
    ["host-gone", [worker]],
  ]) {
    assert.deepEqual(
      rows(head, kind)
        .filter((r) => r[2] === worker)
        .map((r) => r.slice(2)),
      [expected],
    );
  }
  assert.deepEqual(
    rows(head, "worker-request")
      .filter((r) => r[3] === worker)
      .map((r) => r.slice(2)),
    [[creator, worker]],
  );
  for (const [from, to] of [
    [creator, worker],
    [worker, creator],
  ]) {
    const sent = rows(head, "message-send").filter(
      (r) => r[3] === from && r[4] === to,
    );
    assert.equal(sent.length, 1);
    const message = sent[0][2];
    assert.deepEqual(
      rows(head, "message-return")
        .filter((r) => r[2] === message)
        .map((r) => r.slice(2)),
      [[message, to]],
    );
  }
}

async function completeWorker(page, workerCase = "start") {
  return bounded(
    page.evaluate(
      (workerCase) =>
        new Promise((done, fail) => {
          const w = new Worker("/worker.js");
          w.onerror = () => fail(Error("worker failed"));
          w.onmessage = (e) =>
            e.isTrusted &&
            e.target === w &&
            e.data === "original-completed:" + workerCase
              ? done()
              : fail(Error("foreign message"));
          w.postMessage(workerCase);
        }),
      workerCase,
    ),
    "ordinary message round trip through the worker",
  );
}

let browser, context, owner, server;
let contextClosing = false;
try {
  browser = await launchFixture({
    producerJournal: true,
    localResponseServer: readerCase,
  });
  owner = new ProducerJournalOwner(browser, output);
  await owner.begin();
  context = await browser.newContext({
    javaScriptEnabled: mode !== "script-disabled-enrollment",
  });
  const ids = await owner.contexts();
  assert.equal(ids.length, 1);
  const complete = mode === "empty-context" || scriptAdmissionCase;
  const ctx = complete
    ? await owner.enroll(ids[0])
    : await owner.enroll(ids[0], "native-csp-observations");
  const read = async () => {
    const head = await owner.read();
    assert.equal(head.reason, "", "native producer refusal: " + head.reason);
    return head;
  };
  let page, originalFrame, adoptionFrame, heldWorker, readerRequests, heldRead;
  const fetchIds = {};
  const frameGenerations = [];
  const completedWorkers = [];
  const domMode = Object.hasOwn(domCases, mode);
  const identify = async (page) => {
    const target = await context.newCDPSession(page);
    try {
      const { targetInfo } = await target.send("Target.getTargetInfo");
      assert.equal(targetInfo.type, "page");
      assert.equal(targetInfo.browserContextId, ids[0]);
      const { frameTree } = await target.send("Page.getFrameTree");
      originalFrame = await owner.frameIdentity(
        ctx,
        targetInfo.targetId,
        frameTree.frame.id,
        { refusedScript: scriptAdmissionCase },
      );
      if (readerCase || teeCase)
        readerRequests = await watchResponseRequests(
          target,
          frameTree.frame,
          readerCase ? server.origin : a,
          teeCase ? ["data"] : undefined,
        );
      if (mode === "adopted") {
        assert.equal(frameTree.childFrames.length, 1);
        adoptionFrame = await owner.frameIdentity(
          ctx,
          targetInfo.targetId,
          frameTree.childFrames[0].frame.id,
        );
      }
      if (mode === "frames") {
        const child = page
          .frames()
          .find((frame) => frame.url() === b + "/first");
        assert.ok(child);
        const childSession = await context.newCDPSession(child);
        try {
          const childTree = await childSession.send("Page.getFrameTree");
          const childToken = await owner.frameIdentity(
            ctx,
            targetInfo.targetId,
            childTree.frameTree.frame.id,
          );
          frameGenerations.push([originalFrame, childToken]);
        } finally {
          await childSession.detach();
        }
      }
    } finally {
      if (!readerRequests) await target.detach();
    }
  };
  if (scriptAdmissionCase) {
    page = await context.newPage();
    const denied = await until(
      () => owner.read(),
      (h) => h.reason === unownedPromiseJobs,
      "ordinary first document refused complete script enrollment",
    );
    const born = rows(denied, "birth");
    assert.equal(born.length, 1);
    assert.deepEqual(born[0].slice(2, 4), [String(ctx), "frame"]);
    await identify(page);
    assert.equal(originalFrame, born[0][4]);
    assert.equal(producerCutoffRefusal(denied.journal), unownedPromiseJobs);
    assert.equal(rows(denied, "bind").length, 0);
    assert.equal(rows(denied, "open").length, 0);
    await owner.checkpoint("prepare-context", ctx, unownedPromiseJobs);
    const result = await bounded(
      page.evaluate(async () => {
        let release,
          inputReads = 0,
          resumed = false;
        const pending = new Promise((resolve) => {
          release = resolve;
        });
        const reaction = Array.fromAsync(
          {
            length: 1,
            get 0() {
              ++inputReads;
              return pending;
            },
          },
          () => {
            resumed = true;
          },
        );
        window.originalPending = { pending, release, reaction };
        let called = 0;
        const value = await Promise.resolve({
          then(resolve) {
            ++called;
            resolve(7);
          },
        });
        return { called, value, inputReads, resumed };
      }),
      "ordinary pending Array.fromAsync reaction and returning thenable on original document",
    );
    assert.deepEqual(result, {
      called: 1,
      value: 7,
      inputReads: 1,
      resumed: false,
    });
    await retainProducerArtifact(output, "promise.json", {
      originalFrame,
      result,
    });
  } else if (domMode) {
    const observation = await exerciseDomTarget(context, mode, identify);
    await retainProducerArtifact(output, "dom.json", {
      mode,
      originalFrame,
      adoptionFrame,
      observation,
    });
    const head = await until(
      read,
      (h) => rows(h, "return").length > 0,
      "original native DOM return",
    );
    checkActorReceipt(head, mode, originalFrame, adoptionFrame);
  } else if (readerCase) {
    server = await startResponseReaderServer();
    page = await context.newPage();
    page.setDefaultTimeout(5000);
    assert.equal((await page.goto(server.origin + "/owner")).status(), 200);
    await identify(page);
    const prefixReads = await holdOriginalRead(page);
    fetchIds.original = await readerRequests.identify("original");
    const held = await waitForReader(
      read,
      originalFrame,
      fetchIds.original,
      "pending",
      prefixReads,
    );
    heldRead = checkReader(held, originalFrame, fetchIds.original, "pending");
    await retainProducerArtifact(output, "response-pending.json", {
      frame: originalFrame,
      request: fetchIds.original,
      heldRead,
      head: held,
    });
  } else if (mode !== "empty-context") {
    await routes(context);
    page = await context.newPage();
    page.setDefaultTimeout(5000);
    assert.equal((await page.goto(pageUrl)).status(), 200);
    if (
      [
        "worklet-refusal",
        "fetch-body-refusal",
        "fetch-tee-refusal",
        "window-message-refusal",
        "database-refusal",
        "database-list-refusal",
        "database-delete-refusal",
        "port-refusal",
        "browser-dom",
        "browser-report",
        "browser-observer-refusal",
        "frames",
        "workers",
        "worker-outstanding",
        "worker-interrupted-thenable",
        "during-close",
        "after-prepare",
      ].includes(mode)
    )
      await identify(page);
    if (mode === "window-message-refusal") {
      const child = page.frames().find((frame) => frame.url() === b + "/first");
      assert.ok(child);
      await child.evaluate((parentOrigin) => {
        window.originalWindowMessage = new Promise((resolve) =>
          addEventListener(
            "message",
            (event) =>
              resolve(
                event.isTrusted &&
                  event.source === parent &&
                  event.origin === parentOrigin &&
                  event.data === "owned-window-message",
              ),
            { once: true },
          ),
        );
      }, a);
    }
  }
  if (mode === "frames") {
    await page.evaluate(appendBlockedStyle);
    const first = await until(
      read,
      (h) => rows(h, "return").length === 1,
      "original frame return",
    );
    const original = rows(first, "return")[0][2];
    assert.equal(original, originalFrame);
    await page.reload();
    await identify(page);
    await page.evaluate(appendBlockedStyle);
    const second = await until(
      read,
      (h) => rows(h, "return").length === 2,
      "replacement return",
    );
    assert.notEqual(originalFrame, original);
    assert.equal(rows(second, "return")[1][2], originalFrame);
    assert.equal(new Set(frameGenerations.flat()).size, 4);
    for (const [parent, child] of frameGenerations)
      assert.equal(
        rows(second, "birth").filter(
          (r) => r[3] === "frame" && r[4] === child && r[5] === parent,
        ).length,
        1,
      );
  } else if (mode === "workers") {
    for (const [i, workerCase] of ["pending", "thenable"].entries()) {
      const n = i + 1;
      await completeWorker(page, workerCase);
      const head = await until(
        read,
        (h) => {
          const born = rows(h, "birth").filter((r) => r[3] === "dedicated");
          return (
            born.length === n &&
            born.every((r) => workerDisposed(h, r[4])) &&
            rows(h, "worker-request").length === n &&
            rows(h, "message-send").length === 2 * n &&
            rows(h, "message-return").length === 2 * n
          );
        },
        "original dedicated worker return and retirement",
      );
      const born = rows(head, "birth")
        .filter((r) => r[3] === "dedicated")
        .at(-1);
      assert.equal(born[5], originalFrame);
      checkCompletedWorker(head, originalFrame, born[4]);
      completedWorkers.push(born[4]);
    }
    assert.equal(new Set(completedWorkers).size, 2);
  } else if (interruptedWorker) {
    await page.evaluate(() => {
      if (!crossOriginIsolated) throw Error("isolated worker control required");
      window.ownedGate = new Int32Array(new SharedArrayBuffer(4));
      window.originalWorker = new Worker("/worker.js");
    });
    const opened = await until(
      read,
      (head) => {
        const born = rows(head, "birth").filter((r) => r[3] === "dedicated");
        return (
          born.length === 1 &&
          rows(head, "open").some((r) => r[2] === born[0][4]) &&
          rows(head, "worker-request").some(
            (r) => r[2] === originalFrame && r[3] === born[0][4],
          )
        );
      },
      "original worker enrolled for bounded CSP observations",
    );
    const born = rows(opened, "birth").find((r) => r[3] === "dedicated");
    assert.equal(born[5], originalFrame);
    heldWorker = born[4];
    assert.equal(producerCutoffRefusal(opened.journal), unownedPromiseJobs);
  } else if (mode === "worker-outstanding") {
    await page.evaluate(() => {
      if (!crossOriginIsolated) throw Error("isolated worker control required");
      window.ownedGate = new Int32Array(new SharedArrayBuffer(4));
      window.originalWorker = new Worker("/held.js");
      window.originalWorker.postMessage(window.ownedGate.buffer);
    });
    const held = await until(
      read,
      (h) => rows(h, "produce").length === 1,
      "A published before dispatch",
    );
    heldWorker = rows(held, "produce")[0][2];
    assert.equal(rows(held, "return").length, 0);
    await completeWorker(page);
    const completed = await until(
      read,
      (h) =>
        rows(h, "message-send").length === 3 &&
        rows(h, "message-return").length === 2 &&
        rows(h, "worker-request").length === 2 &&
        rows(h, "return").some(
          ([, , token, sequence, target]) =>
            token !== heldWorker &&
            sequence === "1" &&
            target === "worker" &&
            workerDisposed(h, token),
        ),
      "B retired separately",
    );
    const events = rows(completed, "produce"),
      returned = rows(completed, "return");
    assert.equal(events.length, 2);
    assert.equal(returned.length, 1);
    assert.deepEqual(
      events.map((r) => r.slice(3)),
      [
        ["1", "worker", "0"],
        ["1", "worker", "0"],
      ],
    );
    assert.equal(returned[0][2], events[1][2]);
    assert.notEqual(returned[0][2], heldWorker);
    const workers = rows(completed, "birth").filter(
      (r) => r[3] === "dedicated",
    );
    assert.deepEqual(
      workers.map((r) => r[4]),
      [heldWorker, returned[0][2]],
    );
    assert.deepEqual(
      workers.map((r) => r[5]),
      [originalFrame, originalFrame],
    );
    const finished = returned[0][2];
    checkCompletedWorker(completed, originalFrame, finished);
    completedWorkers.push(finished);
    const pending = rows(completed, "message-send").filter(
      (r) => r[3] === originalFrame && r[4] === heldWorker,
    );
    assert.equal(pending.length, 1);
    assert.ok(
      rows(completed, "message-return").every((r) => r[2] !== pending[0][2]),
    );
  } else if (
    ["browser-dom", "browser-report", "browser-observer-refusal"].includes(mode)
  ) {
    const report = mode !== "browser-dom";
    await page
      .frameLocator("iframe")
      .getByText(report ? "Ancestors" : "Redirect")
      .click();
    const observed = await until(
      read,
      (h) =>
        rows(h, "browser-send").some(([, , id, original, kind]) => {
          if (
            kind !== (report ? "report" : "dom") ||
            !rows(h, "receive").some(
              (r) => r[2] === id && r[3] === original && r[4] === kind,
            )
          )
            return false;
          const productions = rows(h, "produce").filter(
            (r) => r[2] === original && r[5] === id,
          );
          return report
            ? !productions.length
            : productions.length === 1 &&
                rows(h, "return").some(
                  (r) => r[2] === original && r[3] === productions[0][3],
                );
        }),
      "browser-origin handoff at the original receiver",
    );
    checkBrowserHandoff(observed, originalFrame, report);
  } else if (mode === "during-close") {
    await page.evaluate(() => {
      addEventListener(
        "pagehide",
        (event) => {
          if (!event.isTrusted || event.persisted) return;
          const style = document.createElement("style");
          style.textContent = ":root { color: green; }";
          document.head.append(style);
        },
        { once: true },
      );
    });
  }
  const before =
    mode === "unsupported-document" || scriptAdmissionCase
      ? await until(
          () => owner.read(),
          (h) => h.reason === refusals.get(mode),
          "unsupported original refused at enrollment",
        )
      : await read();
  if (mode !== "unsupported-document" && !scriptAdmissionCase)
    await owner.checkpoint("prepare-context", ctx);
  if (interruptedWorker) {
    await page.evaluate(() =>
      window.originalWorker.postMessage(window.ownedGate.buffer),
    );
    await until(
      () => page.evaluate(() => Atomics.load(window.ownedGate, 0)),
      (state) => state === 1,
      "thenable entered on the original worker",
    );
    const head = await until(
      read,
      (h) => rows(h, "message-return").length === 1,
      "setup message returned independently of the held job",
    );
    const sent = rows(head, "message-send");
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].slice(3), [originalFrame, heldWorker]);
    assert.deepEqual(rows(head, "message-return")[0].slice(2), [
      sent[0][2],
      heldWorker,
    ]);
    await page.evaluate(() => {
      if (Atomics.load(window.ownedGate, 0) !== 1)
        throw Error("original job already returned");
      window.originalWorker.terminate();
    });
    await until(
      () => owner.read(),
      (h) =>
        h.reason === refusals.get(mode) &&
        rows(h, "host-gone").some((r) => r[2] === heldWorker) &&
        rows(h, "rejected-publication").some(
          (r) => r[2] === heldWorker && r[3] === h.reason,
        ),
      "original worker refused teardown after entered job was interrupted",
    );
    const state = await page.evaluate(() => Atomics.load(window.ownedGate, 0));
    assert.equal(state, 1, "thenable returned before termination");
    await retainProducerArtifact(output, "worker-interruption.json", {
      creator: originalFrame,
      worker: heldWorker,
      entered: true,
      returned: false,
    });
  }
  if (mode === "worker-outstanding") {
    await page.evaluate(() => {
      Atomics.store(window.ownedGate, 0, 1);
      Atomics.notify(window.ownedGate, 0);
    });
    await until(
      () => owner.read(),
      (h) => h.reason === refusals.get(mode),
      "original A refused its outstanding event before context close",
    );
  }
  if (mode === "worklet-refusal") {
    await bounded(
      page.evaluate(startUntrackedChild, mode),
      "ordinary Paint Worklet module registration",
    );
  }
  if (mode === "browser-observer-refusal") {
    const reports = await bounded(
      page.evaluate(
        () =>
          new Promise((resolve) => {
            const observer = new ReportingObserver(
              (batch) => {
                observer.disconnect();
                resolve(
                  batch.map((report) => [
                    report.type,
                    report.body.effectiveDirective,
                  ]),
                );
              },
              { types: ["csp-violation"], buffered: true },
            );
            observer.observe();
          }),
      ),
      "original parent's buffered CSP report reached its script observer",
    );
    assert.deepEqual(reports, [["csp-violation", "frame-ancestors"]]);
  }
  if (readerCase) {
    await completePeerRead(page);
    fetchIds.peer = await readerRequests.identify("peer");
    assert.notEqual(fetchIds.peer, fetchIds.original);
    const peer = await waitForReader(
      read,
      originalFrame,
      fetchIds.peer,
      "read",
    );
    checkReaderPair(peer, originalFrame, fetchIds, heldRead, "pending");
    await retainProducerArtifact(output, "response-peer.json", {
      mode,
      frame: originalFrame,
      requests: fetchIds,
      head: peer,
    });
    if (mode === "response-replace") await replacePendingReader(page, server);
    else if (mode !== "response-abandon") {
      const outcome = mode.slice("response-".length);
      await finishOriginalRead(page, server, outcome);
      const settled = await waitForReader(
        read,
        originalFrame,
        fetchIds.original,
        outcome,
      );
      checkReaderPair(settled, originalFrame, fetchIds, heldRead, outcome);
    }
    server.checkRequests(1);
    await readerRequests.detach();
  }
  if (mode === "after-prepare") await page.evaluate(appendBlockedStyle);
  if (teeCase) {
    const status = await bounded(
      page.evaluate(async () => {
        window.cloneSource = await fetch("/data");
        return window.cloneSource.status;
      }),
      "ordinary no-store response reached its original document",
    );
    assert.equal(status, 200);
    fetchIds.original = await readerRequests.identify("data");
    const source = await until(
      read,
      (h) =>
        rows(h, "response-reader").some(
          (r) =>
            r[2] === originalFrame &&
            r[3] === fetchIds.original &&
            r[7] === "body-return",
        ),
      "original consuming source attached before branching",
    );
    await readerRequests.detach();
    await retainProducerArtifact(output, "before-tee.json", {
      frame: originalFrame,
      id: fetchIds.original,
      head: source,
    });
    const bodies = await bounded(
      page.evaluate(async (mode) => {
        const original = window.cloneSource;
        if (mode === "fetch-tee-refusal")
          return Promise.all(
            original.body.tee().map((stream) => new Response(stream).text()),
          );
        const clone = original.clone();
        return Promise.all([original.text(), clone.text()]);
      }, mode),
      "both ordinary branches of the cloned fixture response",
    );
    assert.deepEqual(bodies, ["original response", "original response"]);
  }
  if (mode === "port-refusal")
    await page.evaluate(() => {
      const pair = new MessageChannel();
      pair.port1.postMessage("owned");
    });
  if (mode === "window-message-refusal") {
    await page.evaluate(
      (childOrigin) =>
        document
          .querySelector("iframe")
          .contentWindow.postMessage("owned-window-message", childOrigin),
      b,
    );
    const child = page.frames().find((frame) => frame.url() === b + "/first");
    assert.equal(
      await bounded(
        child.evaluate(() => window.originalWindowMessage),
        "ordinary message reached the cross-site child",
      ),
      true,
    );
  }
  if (mode === "database-refusal")
    await page.evaluate(() => {
      indexedDB.open("fixture-only");
    });
  if (mode === "database-list-refusal") {
    const databases = await bounded(
      page.evaluate(() => indexedDB.databases()),
      "ordinary database inventory on the original document",
    );
    assert.deepEqual(databases, []);
  }
  if (mode === "database-delete-refusal") {
    const deleted = await bounded(
      page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const request = indexedDB.deleteDatabase("absent-fixture-only");
            request.onsuccess = (event) =>
              resolve(
                event.isTrusted &&
                  event.target === request &&
                  event.oldVersion === 0,
              );
            request.onerror = reject;
          }),
      ),
      "ordinary deletion of an absent fixture database",
    );
    assert.equal(deleted, true);
  }
  contextClosing = true;
  await bounded(context.close(), "ordinary original context close");
  assert.deepEqual(await owner.contexts(), []);
  if (refusals.has(mode)) {
    const expectedProducer = heldWorker ?? originalFrame;
    await until(
      () => owner.read(),
      (h) =>
        h.reason === refusals.get(mode) &&
        rows(h, "context-gone").some((r) => r[2] === String(ctx)) &&
        (!expectedProducer ||
          (rows(h, "host-gone").some((r) => r[2] === expectedProducer) &&
            rows(
              h,
              scriptAdmissionCase
                ? "script-enrollment-refused"
                : "rejected-publication",
            ).some((r) => r[2] === expectedProducer))),
      "specific original veto",
    );
    await owner.close(refusals.get(mode), (veto) => {
      if (mode === "browser-observer-refusal")
        checkBrowserHandoff(veto, originalFrame, true);
      if (scriptAdmissionCase) {
        assert.equal(producerCutoffRefusal(veto.journal), unownedPromiseJobs);
        assert.deepEqual(
          rows(veto, "script-enrollment-refused").map((r) => r.slice(2)),
          [[originalFrame, unownedPromiseJobs]],
        );
        for (const kind of [
          "open",
          "bind",
          "produce",
          "return",
          "retire",
          "prepare-context",
          "prepare-browser",
        ])
          assert.equal(rows(veto, kind).length, 0);
      } else if (expectedProducer) {
        assert.deepEqual(
          rows(veto, "rejected-publication").map((r) => r.slice(2)),
          [[expectedProducer, refusals.get(mode)]],
        );
        if (interruptedWorker) {
          const detached = checkWorkerScriptLifetime(veto, heldWorker);
          assert.ok(
            detached < Number(rows(veto, "rejected-publication")[0][0]),
          );
          assert.ok(!rows(veto, "retire").some((r) => r[2] === heldWorker));
          assert.equal(rows(veto, "produce").length, 0);
          assert.equal(rows(veto, "return").length, 0);
        } else if (!heldWorker) {
          assert.equal(rows(veto, "produce").length, 0);
          assert.equal(rows(veto, "return").length, 0);
          if (readerCase || teeCase) {
            assert.equal(veto.contextReady, false);
            assert.ok(
              !rows(veto, "retire").some((r) => r[2] === originalFrame),
            );
            assert.equal(rows(veto, "verify-context").length, 0);
            assert.equal(rows(veto, "prepare-browser").length, 0);
            if (readerCase)
              checkReaderPair(
                veto,
                originalFrame,
                fetchIds,
                heldRead,
                "pending",
              );
            if (teeCase) {
              const original = rows(veto, "response-reader").filter(
                (r) => r[2] === originalFrame && r[3] === fetchIds.original,
              );
              assert.equal(
                original.filter((r) => r[7] === "body-open").length,
                1,
              );
              assert.ok(
                original.every(
                  (r) =>
                    r[4] === original[0][4] && r[5] === "-" && r[6] === "-",
                ),
              );
            }
          }
        } else {
          checkCompletedWorker(veto, originalFrame, completedWorkers[0]);
          assert.equal(rows(veto, "return").length, 1);
          assert.equal(
            rows(veto, "return").some((r) => r[2] === heldWorker),
            false,
          );
          assert.equal(
            rows(veto, "retire").some((r) => r[2] === heldWorker),
            false,
          );
        }
      }
      if (mode === "unsupported-document") {
        const rejected = rows(veto, "rejected-publication");
        assert.equal(rejected.length, 1);
        assert.equal(rejected[0][3], refusals.get(mode));
        const token = rejected[0][2];
        assert.equal(
          rows(veto, "birth").filter(
            (r) => r[2] === String(ctx) && r[3] === "frame" && r[4] === token,
          ).length,
          1,
        );
        assert.ok(rows(veto, "host-gone").some((r) => r[2] === token));
        assert.equal(rows(veto, "produce").length, 0);
        assert.equal(rows(veto, "return").length, 0);
      }
    });
  } else {
    const after = await until(
      read,
      (h) => h.contextReady,
      "all frozen originals retired",
    );
    if (readerCase) {
      checkReaderPair(
        after,
        originalFrame,
        fetchIds,
        heldRead,
        mode.slice("response-".length),
      );
      checkFetchTeardown(after, originalFrame, ctx, fetchIds);
    }
    if (domMode) checkActorReceipt(after, mode, originalFrame, adoptionFrame);
    if (mode === "workers") {
      for (const token of completedWorkers)
        checkCompletedWorker(after, originalFrame, token);
      for (const [kind, total] of [
        ["produce", 2],
        ["return", 2],
        ["message-send", 4],
        ["message-return", 4],
      ])
        assert.equal(rows(after, kind).length, total);
    }
    if (mode === "frames") {
      for (const [parent, child] of frameGenerations)
        for (const [token, count] of [
          [parent, "1"],
          [child, "0"],
        ]) {
          assert.equal(
            rows(after, "retire").filter(
              (r) => r[2] === token && r[3] === count,
            ).length,
            1,
          );
          assert.equal(
            rows(after, "host-gone").filter((r) => r[2] === token).length,
            1,
          );
          assert.equal(
            rows(after, "disconnect").filter((r) => r[2] === token).length,
            1,
          );
        }
    }
    if (mode === "browser-dom" || mode === "browser-report")
      checkBrowserHandoff(after, originalFrame, mode === "browser-report");
    if (mode === "during-close" || mode === "after-prepare") {
      assert.equal(rows(before, "produce").length, 0);
      const prepare = rows(after, "prepare-context");
      assert.deepEqual(
        prepare.map((r) => r.slice(2)),
        [[String(ctx)]],
      );
      assert.ok(
        Number(rows(after, "produce")[0]?.[0]) > Number(prepare[0][0]) + 1,
        "original production must extend the durable context checkpoint",
      );
      assertNativeTargetReceipt(
        "html",
        originalFrame,
        null,
        rows(after, "produce").map((r) => r.slice(2)),
        rows(after, "return").map((r) => r.slice(2)),
      );
    }
    await owner.checkpoint("verify-context", ctx);
    if (complete) {
      await owner.close();
    } else {
      await owner.close(unownedPromiseJobs, (head) => {
        assert.equal(head.reason, "");
        assert.equal(producerCutoffRefusal(head.journal), unownedPromiseJobs);
        assert.deepEqual(
          rows(head, "verify-context").map((r) => r.slice(2)),
          [[String(ctx)]],
        );
        assert.equal(rows(head, "prepare-browser").length, 0);
      });
    }
  }
  if (readerCase) {
    await server.checkClosed(mode.slice("response-".length));
    server.checkRequests(1);
  }
  console.log(
    `${mode}: ${refusals.get(mode) ?? (complete ? "empty context shutdown" : "original CSP receipts; script enrollment refused")}`,
  );
} finally {
  try {
    if (context && !contextClosing) await context.close();
  } finally {
    try {
      if (browser && !owner?.closing) await browser.close();
    } finally {
      if (server) await server.close();
    }
  }
}

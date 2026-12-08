import assert from "node:assert/strict";
import { bounded, until } from "./catalog-test-deadline.mjs";

// On this pin a subresource's CDP requestId is <process>.<InspectorId>.
// Join it to the fetch client on the authenticated frame, independently of
// the order in which Blink's Mojo messages reach the browser journal.
export async function watchResponseRequests(
  session,
  frame,
  origin,
  names = ["original", "peer"],
) {
  const requests = new Map();
  session.on("Network.requestWillBeSent", (event) => {
    for (const name of names) {
      if (event.request.url !== `${origin}/${name}`) continue;
      requests.set(name, {
        count: (requests.get(name)?.count ?? 0) + 1,
        id: event.requestId,
        frame: event.frameId,
        loader: event.loaderId,
        method: event.request.method,
        type: event.type,
      });
    }
  });
  await session.send("Network.enable");
  function requestId(name) {
    const entry = requests.get(name);
    assert.equal(entry?.count, 1);
    assert.equal(entry.frame, frame.id);
    assert.equal(entry.loader, frame.loaderId);
    assert.equal(entry.type, "Fetch");
    assert.equal(entry.method, "GET");
    const id = /^\d+\.([1-9]\d*)$/.exec(entry.id);
    assert.ok(id, "expected original subresource inspector identifier");
    return id[1];
  }
  return {
    async identify(name) {
      await until(
        () => requests.has(name),
        Boolean,
        "original " + name + " network request",
      );
      return requestId(name);
    },
    async detach() {
      assert.equal(new Set(names.map(requestId)).size, names.length);
      await session.detach();
    },
  };
}

// Return from the setup evaluation with a read still pending on the original.
// Packet boundaries are independent of the two writes by the HTTP fixture.
export async function holdOriginalRead(page) {
  const first = await bounded(
    page.evaluate(async () => {
      const response = await fetch("/original");
      if (
        response.status !== 200 ||
        response.url !== location.origin + "/original"
      )
        throw Error("unexpected original response");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let prefix = "",
        reads = 0;
      while (prefix.length < 6) {
        const { done, value } = await reader.read();
        ++reads;
        if (done) throw Error("original closed before the partial body");
        prefix += decoder.decode(value, { stream: true });
      }
      const pending = reader.read().then(
        ({ done, value }) => ({ done, text: value && decoder.decode(value) }),
        (error) => ({ error: error.name }),
      );
      const closed = reader.closed.then(
        () => "closed",
        (error) => error.name,
      );
      window.originalResponseRead = {
        body: response.body,
        reader,
        pending,
        closed,
      };
      return { prefix, reads };
    }),
    "original partial body reached the consuming reader",
  );
  assert.equal(first.prefix, "first:");
  assert.ok(Number.isSafeInteger(first.reads) && first.reads > 0);
  return first.reads;
}

export async function completePeerRead(page) {
  const text = await bounded(
    page.evaluate(async () => {
      const response = await fetch("/peer");
      if (response.status !== 200 || response.url !== location.origin + "/peer")
        throw Error("unexpected peer response");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let value = "";
      while (true) {
        const entry = await reader.read();
        if (entry.done) break;
        value += decoder.decode(entry.value, { stream: true });
      }
      await reader.closed;
      reader.releaseLock();
      return value + decoder.decode();
    }),
    "separate response reader reached its own EOF",
  );
  assert.equal(text, "peer");
}

export async function finishOriginalRead(page, server, mode) {
  assert.ok(["read", "cancel", "error"].includes(mode));
  if (mode !== "cancel") server.endOriginal(mode === "error");
  const result = await bounded(
    page.evaluate(async (mode) => {
      const { reader, pending, closed } = window.originalResponseRead;
      if (mode === "cancel") await reader.cancel("fixture cancellation");
      const result = await pending;
      if (mode === "read" && result.done === false) {
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          result.text += decoder.decode(value, { stream: true });
        }
        result.text += decoder.decode();
      }
      const lifetime = await closed;
      reader.releaseLock();
      return { result, lifetime };
    }, mode),
    "original consuming reader returned from " + mode,
  );
  if (mode === "error")
    assert.deepEqual(result, {
      result: { error: "TypeError" },
      lifetime: "TypeError",
    });
  else if (mode === "cancel") {
    assert.equal(result.result.done, true);
    assert.equal(result.result.text, undefined);
    assert.equal(result.lifetime, "closed");
  } else
    assert.deepEqual(result, {
      result: { done: false, text: "final" },
      lifetime: "closed",
    });
  return result;
}

export async function replacePendingReader(page, server) {
  const released = await bounded(
    page.evaluate(async () => {
      const { body, reader, pending, closed } = window.originalResponseRead;
      reader.releaseLock();
      window.replacementRead = body.getReader();
      return { pending: await pending, closed: await closed };
    }),
    "release of the original locked reader with its own pending read",
  );
  assert.deepEqual(released, {
    pending: { error: "TypeError" },
    closed: "TypeError",
  });
  server.endOriginal();
  const text = await bounded(
    page.evaluate(async () => {
      const reader = window.replacementRead;
      const decoder = new TextDecoder();
      let text = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      await reader.closed;
      reader.releaseLock();
      return text + decoder.decode();
    }),
    "ordinary replacement reader consumed only the remaining fixture bytes",
  );
  assert.equal(text, "final");
}

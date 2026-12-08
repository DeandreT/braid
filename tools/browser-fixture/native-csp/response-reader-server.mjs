import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { bounded } from "./catalog-test-deadline.mjs";

// The original response stays incomplete until the driver explicitly ends or
// interrupts it. A route.fulfill() with a complete buffer can't establish
// cancellation or network failure during consumption.
export async function startResponseReaderServer() {
  let original,
    originalClosed,
    issued = 0,
    peers = 0;
  const server = createServer((request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("x-content-type-options", "nosniff");
    if (request.method === "GET" && request.url === "/owner") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        '<!doctype html><title>response owner</title><link rel="icon" href="data:,">',
      );
    } else if (
      request.method === "GET" &&
      request.url === "/original" &&
      ++issued === 1
    ) {
      original = response;
      originalClosed = new Promise((resolve) => {
        response.once("close", () => resolve(response.writableFinished));
      });
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-length": "11",
      });
      response.write("first:");
    } else if (
      request.method === "GET" &&
      request.url === "/peer" &&
      ++peers === 1
    ) {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("peer");
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  try {
    const ready = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await ready;
  } catch (error) {
    server.close();
    throw error;
  }
  const address = server.address();
  assert.equal(address.address, "127.0.0.1");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    endOriginal(error = false) {
      assert.equal(issued, 1);
      assert.ok(original && !original.destroyed && !original.writableEnded);
      if (error) original.destroy();
      else original.end("final");
    },
    checkRequests(expectedPeers) {
      assert.equal(issued, 1, "original network request was lost or retried");
      assert.equal(
        peers,
        expectedPeers,
        "peer network request was lost or retried",
      );
    },
    async checkClosed(mode) {
      assert.ok(originalClosed, "original response never started");
      assert.equal(
        await bounded(
          originalClosed,
          "original HTTP response closed before server cleanup",
        ),
        mode === "read" || mode === "replace",
        `unexpected HTTP completion for ${mode}`,
      );
    },
    async close() {
      const done = once(server, "close");
      server.close();
      server.closeAllConnections();
      await done;
    },
  };
}

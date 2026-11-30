import assert from "node:assert/strict";
import { until } from "./catalog-test-deadline.mjs";

const endings = {
  read: ["body-drained", "read-close", "finish", "finished"],
  cancel: ["body-canceled", "read-close", "cancel", "canceled"],
  error: ["body-errored", "read-error", "error", "failed"],
};

// The owner has authenticated this head. Use the numeric CDP subresource ID
// only within the issuing frame: another producer can have the same number.
function requestRows(head, frame, id) {
  const rows = head.journal
    .trimEnd()
    .split("\n")
    .map((line) => line.split(":"))
    .filter((row) => row[2] === frame && row[3] === id);
  return {
    body: rows.filter((row) => row[1] === "response-reader"),
    resource: rows.filter((row) => row[1] === "resource").map((row) => row[4]),
    client: rows
      .filter((row) => row[1] === "fetch-client")
      .map((row) => row[4]),
  };
}

export async function waitForReader(read, frame, id, outcome, prefixReads) {
  return until(
    read,
    (head) => {
      const { body, resource, client } = requestRows(head, frame, id);
      const phases = body.map((row) => row[7]);
      if (outcome === "pending")
        return (
          phases.includes("body-return") &&
          phases.filter((phase) => phase === "read-open").length ===
            prefixReads + 1
        );
      const [, , resourceEnd, clientEnd] = endings[outcome];
      return (
        phases.includes("reader-release") &&
        phases.includes("body-loader-disposed") &&
        resource.includes(resourceEnd) &&
        client.includes(clientEnd)
      );
    },
    `original response ${id}: ${outcome}`,
  );
}

export function checkReader(head, frame, id, outcome) {
  const { body, resource, client } = requestRows(head, frame, id);
  const phase = (name) => body.filter((row) => row[7] === name);
  const pending = outcome === "pending";
  const [sourceEnd, readEnd, resourceEnd, clientEnd] = pending
    ? []
    : endings[outcome];
  assert.deepEqual(
    resource,
    pending ? ["send", "response"] : ["send", "response", resourceEnd],
  );
  assert.deepEqual(client, pending ? ["open"] : ["open", clientEnd]);

  const opened = phase("read-open");
  const callbacks = body.filter((row) =>
    ["read-chunk", "read-close", "read-error"].includes(row[7]),
  );
  const chunks = phase("read-chunk").length;
  assert.ok(chunks > 0);
  const expected = [
    "body-open",
    "body-attach",
    "body-return",
    "reader-open",
    ...Array(chunks).fill("body-chunk"),
    ...Array(chunks).fill("read-chunk"),
    ...Array(chunks + 1).fill("read-open"),
  ];
  if (!pending)
    expected.push(sourceEnd, readEnd, "reader-release", "body-loader-disposed");
  if (outcome === "cancel") expected.push("reader-cancel");
  assert.deepEqual(body.map((row) => row[7]).sort(), expected.sort());

  const bodyId = phase("body-open")[0][4],
    reader = phase("reader-open")[0][5];
  const reads = opened.map((row) => row[6]);
  for (const token of [bodyId, reader, ...reads]) {
    assert.match(token, /^[0-9A-F]{32}$/);
    assert.notEqual(token, "0".repeat(32));
  }
  assert.equal(new Set([bodyId, reader, ...reads]).size, reads.length + 2);
  assert.equal(body[0][7], "body-open");
  for (const row of body) {
    assert.equal(row.length, 8);
    assert.equal(row[4], bodyId);
    assert.equal(row[5], row[7].startsWith("body-") ? "-" : reader);
    if (!row[7].startsWith("read-")) assert.equal(row[6], "-");
  }
  assert.deepEqual(
    callbacks.map((row) => row[6]),
    pending ? reads.slice(0, -1) : reads,
  );
  for (const [i, row] of callbacks.entries()) {
    assert.ok(Number(opened[i][0]) < Number(row[0]));
    assert.equal(row[7], i < chunks ? "read-chunk" : readEnd);
  }
  return { body: bodyId, reader, reads };
}

export function checkReaderPair(head, frame, ids, held, outcome) {
  const requests = new Set([ids.original, ids.peer]);
  for (const line of head.journal.trimEnd().split("\n")) {
    const [, kind, producer, id] = line.split(":");
    if (kind === "response-reader")
      assert.ok(producer === frame && requests.has(id));
  }
  const original = checkReader(head, frame, ids.original, outcome);
  const peer = checkReader(head, frame, ids.peer, "read");
  assert.deepEqual(
    { ...original, reads: original.reads.slice(0, held.reads.length) },
    held,
  );
  if (outcome === "read") assert.ok(original.reads.length > held.reads.length);
  else assert.equal(original.reads.length, held.reads.length);
  const tokens = [original, peer].flatMap(({ body, reader, reads }) => [
    body,
    reader,
    ...reads,
  ]);
  assert.equal(
    new Set(tokens).size,
    tokens.length,
    "peer reused an original identity",
  );
}

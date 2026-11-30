import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import {
  assertDocumentDisposal,
  documentReceiptStatement,
  retainDocumentRefusal,
  sha256,
  verifyDocumentShutdown,
} from "./document-receipt-end.mjs";

const original = "A".repeat(32);
const runId = "B".repeat(32);
const epoch = "c".repeat(32);
const ticket = "D".repeat(32);
const digest = "e".repeat(64);
const fields = {
  runId,
  epoch,
  ticket,
  checkpoint: `1:${digest}:${"a".repeat(128)}`,
  inventoryDigest: digest,
  generation: original,
  preparedRecords: "P:1:inline-style\n",
  records: "P:1:inline-style\nR:1:document\n",
  journalDigest: digest,
};
const inventory = (rows) => ({
  inventory: rows.join("\n"),
  revision: rows.length,
  digest: sha256(`${runId}:${epoch}:${rows.join("\n")}`),
});

test("last target must release exactly the original live browser inventory", () => {
  const birth = `B:${original}:7:12:-`;
  const end = `D:${original}:7:12:-`;
  const before = inventory([birth]);
  const check = (transitions) => {
    const after = inventory([birth, ...transitions]);
    assertDocumentDisposal(runId, epoch, original, before, after, {
      disposed: true,
      disposition: "renderer-producer-coverage-unproven",
      inventoryRevision: after.revision,
      transitions: transitions.join("\n"),
    });
  };
  check([end]);
  for (const wrong of [
    [],
    [end, end],
    [end.replace("12", "13")],
    [end.replace(original, runId)],
    [birth, end],
    [end, birth, end],
  ]) {
    assert.throws(() => check(wrong));
  }
});

test("a real signature covers the exact terminal head, original PID, and ordinary driver close", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = Buffer.from(
    publicKey.export({ format: "jwk" }).x,
    "base64url",
  ).toString("hex");
  const statement = documentReceiptStatement(fields);
  const signature = sign(
    null,
    Buffer.from(`browser-shutdown:83:${statement}`),
    privateKey,
  ).toString("hex");
  const disposition = {
    gracefulCalls: 1,
    forced: false,
    terminalStatus: "valid",
    terminalSignature: signature,
  };
  const check = (
    changes = {},
    pid = 83,
    exit = [0, null],
    status = disposition,
  ) =>
    verifyDocumentShutdown(
      key,
      documentReceiptStatement({ ...fields, ...changes }),
      pid,
      exit,
      status,
    );
  check();
  for (const change of [
    { records: "" },
    { records: fields.preparedRecords },
    { preparedRecords: "" },
    { generation: ticket },
    { runId: original },
    { ticket: runId },
    { epoch: "d".repeat(32) },
    { journalDigest: "f".repeat(64) },
    { inventoryDigest: "a".repeat(64) },
    { checkpoint: fields.checkpoint.replace(digest, "1".repeat(64)) },
  ])
    assert.throws(() => check(change));
  assert.throws(() => check({}, 84));
  assert.throws(() => check({}, 83, [null, "SIGKILL"]));
  for (const change of [
    { forced: true },
    { gracefulCalls: 0 },
    { gracefulCalls: 2 },
    ...["pending", "absent", "invalid", undefined].map((terminalStatus) => ({
      terminalStatus,
    })),
    { terminalSignature: null },
    { terminalSignature: signature.slice(2) },
  ])
    assert.throws(() =>
      check({}, 83, [0, null], { ...disposition, ...change }),
    );
});

test("only clean terminal absence after an ordinary original exit can publish refusal.json", async () => {
  const close = {
    gracefulCalls: 1,
    forced: false,
    terminalStatus: "absent",
    terminalSignature: null,
  };
  const observation = { pid: 83, exit: [0, null], close };
  const retained = [];
  const retain = (name, data) => retained.push([name, data]);
  for (const changes of [
    { pid: 0 },
    { exit: [1, null] },
    { exit: [0, "SIGTERM"] },
    ...[
      { gracefulCalls: 0 },
      { gracefulCalls: 2 },
      { forced: true },
      { terminalStatus: "pending" },
      { terminalStatus: "invalid" },
      { terminalStatus: "valid", terminalSignature: "a".repeat(128) },
      { terminalStatus: undefined },
      { terminalSignature: undefined },
      { terminalSignature: "a".repeat(128) },
    ].map((change) => ({ close: { ...close, ...change } })),
  ]) {
    await assert.rejects(
      retainDocumentRefusal(retain, { ...observation, ...changes }),
    );
  }
  assert.deepEqual(retained, []);
  await retainDocumentRefusal(retain, observation);
  assert.deepEqual(retained, [["refusal.json", observation]]);
});

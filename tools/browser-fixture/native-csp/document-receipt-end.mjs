import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";

export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

// Document inventory is an independent browser observation. A disappearing
// target or a different document in the same frame cannot retire this token.
export function assertDocumentDisposal(
  run,
  epoch,
  original,
  before,
  after,
  disposal,
) {
  for (const inventory of [before, after]) {
    assert.equal(
      inventory.digest,
      sha256(`${run}:${epoch}:${inventory.inventory}`),
    );
    assert.equal(inventory.revision, inventory.inventory.split("\n").length);
  }
  assert.equal(disposal.disposed, true);
  assert.equal(disposal.disposition, "renderer-producer-coverage-unproven");
  assert.equal(disposal.inventoryRevision, after.revision);
  assert.equal(after.inventory, `${before.inventory}\n${disposal.transitions}`);
  const live = new Map();
  const seen = new Set();
  function transition(line, retiring) {
    const [kind, token, ...location] = line.split(":");
    assert.match(token, /^[A-F0-9]{32}$/);
    assert.equal(location.length, 3);
    if (kind === "B" && !retiring) {
      assert.ok(!seen.has(token), "duplicate generation");
      seen.add(token);
      live.set(token, location);
    } else {
      assert.equal(kind, "D");
      assert.deepEqual(live.get(token), location, "foreign disposal");
      live.delete(token);
    }
  }
  for (const line of before.inventory.split("\n")) transition(line, false);
  assert.ok(live.has(original), "original absent before context close");
  for (const line of disposal.transitions.split("\n")) transition(line, true);
  assert.equal(live.size, 0, "incomplete original disposal");
}

// The same canonical bytes are signed by Node after fsync, then separately
// attested by Chromium from retained state after the original pipe shuts down.
export function documentReceiptStatement({
  runId,
  epoch,
  ticket,
  checkpoint,
  inventoryDigest,
  generation,
  preparedRecords,
  records,
  journalDigest,
}) {
  for (const token of [runId, ticket, generation])
    assert.match(token, /^[A-F0-9]{32}$/);
  assert.match(epoch, /^[a-f0-9]{32}$/);
  assert.match(checkpoint, /^1:[a-f0-9]{64}:[a-f0-9]{128}$/);
  for (const digest of [inventoryDigest, journalDigest])
    assert.match(digest, /^[a-f0-9]{64}$/);
  assert.ok(records.startsWith(preparedRecords), "changed native prefix");
  return [
    "braid-document-dispatch-v1",
    runId,
    epoch,
    ticket,
    checkpoint,
    inventoryDigest,
    generation,
    sha256(preparedRecords),
    sha256(records),
    journalDigest,
  ].join(":");
}

function verifyOrdinaryExit(pid, exit, disposition) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.deepEqual(exit, [0, null], "abnormal original child exit");
  assert.equal(disposition.gracefulCalls, 1, "expected one ordinary close");
  assert.equal(disposition.forced, false, "forced shutdown");
}

export async function retainDocumentRefusal(retain, observation) {
  const { pid, exit, close } = observation;
  verifyOrdinaryExit(pid, exit, close);
  assert.equal(
    close.terminalStatus,
    "absent",
    "expected clean stderr EOF without a terminal record",
  );
  assert.equal(close.terminalSignature, null, "unexpected terminal signature");
  await retain("refusal.json", observation);
}

export function verifyDocumentShutdown(
  publicKey,
  statement,
  pid,
  exit,
  disposition,
) {
  verifyOrdinaryExit(pid, exit, disposition);
  assert.equal(
    disposition.terminalStatus,
    "valid",
    "expected a complete terminal record at EOF",
  );
  assert.match(publicKey, /^[0-9a-f]{64}$/);
  assert.match(
    disposition.terminalSignature ?? "",
    /^[0-9a-f]{128}$/,
    "missing terminal signature",
  );
  const key = createPublicKey({
    key: {
      kty: "OKP",
      crv: "Ed25519",
      x: Buffer.from(publicKey, "hex").toString("base64url"),
    },
    format: "jwk",
  });
  assert.ok(
    verify(
      null,
      Buffer.from(`browser-shutdown:${pid}:${statement}`),
      key,
      Buffer.from(disposition.terminalSignature, "hex"),
    ),
    "terminal signature does not authenticate the original document receipt head",
  );
}

import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { sha256 } from "./document-receipt-end.mjs";
import { assertNativeTargetReceipt } from "./dom-target-expectations.mjs";
import {
  ProducerRows,
  checkRows,
  producerCutoffRefusal,
  unownedPromiseJobs,
  verifyProducerEnd,
} from "./producer-journal.mjs";

const marker = "BRAID_PRODUCER_ROW_V1";
test("cutoff admission is denied at each original birth and cannot be upgraded after disposal", () => {
  const frame = "A".repeat(32),
    worker = "B".repeat(32);
  const rows = [
    "context:1:new",
    "enroll:1:native-csp-observations",
    `birth:1:frame:${frame}:-`,
    `script-enrollment-refused:${frame}:${unownedPromiseJobs}`,
    `birth:1:dedicated:${worker}:${frame}`,
    `script-enrollment-refused:${worker}:${unownedPromiseJobs}`,
    `retire:${worker}:0`,
    `host-gone:${worker}`,
    `host-gone:${frame}`,
    "context-gone:1",
    "context:2:new",
    "enroll:2:complete-cutoff",
    "verify-context:2",
  ];
  const journal = (lines) =>
    lines.map((line, i) => `${i + 1}:${line}\n`).join("");
  assert.equal(producerCutoffRefusal(journal(rows)), unownedPromiseJobs);
  assert.equal(
    producerCutoffRefusal(journal(rows.slice(0, 2))),
    "observation-only-context",
  );
  for (const bad of [
    rows.filter((_, i) => i !== 5),
    rows.map((r, i) => (i === 5 ? r.replace(worker, frame) : r)),
    rows.map((r, i) => (i === 1 ? "enroll:1" : r)),
    [...rows, rows[5]],
  ])
    assert.throws(() => producerCutoffRefusal(journal(bad)));
});
test("adoption and author shadow returns stay on the exact caller and native receiver", () => {
  const original = "A".repeat(32),
    other = "B".repeat(32);
  const produced = [[original, "1", "html-element", "0"]];
  const receipt = [[original, "1", "document"]];
  assertNativeTargetReceipt("adopted", original, other, produced, receipt);
  assert.throws(() =>
    assertNativeTargetReceipt("adopted", original, other, produced, [
      [other, "1", "document"],
    ]),
  );
  assert.throws(() =>
    assertNativeTargetReceipt(
      "adopted",
      original,
      other,
      [...produced, ...produced],
      receipt,
    ),
  );
  assert.throws(() =>
    assertNativeTargetReceipt("adopted", original, original, produced, receipt),
  );
  assert.throws(() =>
    assertNativeTargetReceipt("shadow-closed", original, null, produced, [
      [original, "1", "open-shadow-element"],
    ]),
  );
  assert.throws(() =>
    assertNativeTargetReceipt("svg", original, null, produced, [
      [original, "1", "element"],
    ]),
  );
});
const row = Buffer.from(marker + " 1:browser-shutdown\n");
test("native journal rows require contiguous, bounded raw records and clean EOF", () => {
  for (let n = 0; n <= row.length; ++n) {
    const r = new ProducerRows();
    r.push(Buffer.alloc(4096, 97));
    r.push(Buffer.from("\n"));
    r.startClose();
    r.push(row.subarray(0, n));
    r.push(row.subarray(n));
    assert.throws(() => r.finish());
    r.end();
    assert.equal(r.finish(), "1:browser-shutdown\n");
  }
  for (const invalid of [
    marker,
    `${marker}\n`,
    `${marker} 2:gap\n`,
    `${marker} 1:${"x".repeat(600)}\n`,
    `${marker} 1:x\r\n`,
    String(row).repeat(2),
    String(row) + "BRAID_PRODUCER",
    "BRAID_PRODUCER\n",
    ` ${marker} 1:row\n`,
    `${marker.toLowerCase()} 1:row\n`,
    `BRAID_PRODUCER_ROW_V2 1:row\n`,
    `BRAID_PROD 1:row\n`,
    `${"x".repeat(30000)}${row}`,
    `${row}incomplete diagnostic`,
  ]) {
    const r = new ProducerRows();
    r.startClose();
    r.push(Buffer.from(invalid));
    r.end();
    assert.throws(() => r.finish());
  }
  for (const early of [true, false]) {
    const r = new ProducerRows();
    if (early) r.push(row.subarray(0, 3));
    r.startClose();
    r.push(early ? row.subarray(3) : row);
    if (!early) r.fail();
    r.end();
    assert.throws(() => r.finish());
  }
  for (const [bytes, n] of [
    ["1:context:1:new", 1],
    ["1:a\n3:b\n", 2],
    ["", 2],
    ["1:a\n", 0],
  ]) {
    assert.throws(() => checkRows(bytes, n));
  }
});

test("browser-end proof binds the complete exact prefix, late rows, original process and ticket", () => {
  const keys = generateKeyPairSync("ed25519");
  const browserKey = Buffer.from(
    keys.publicKey.export({ format: "jwk" }).x,
    "base64url",
  ).toString("hex");
  const opts = {
    runId: "A".repeat(32),
    ticket: "B".repeat(32),
    epoch: "c".repeat(32),
    pid: 21,
    browserKey,
  };
  const enrollment =
    "1:context:1:startup\n2:context:2:new\n3:enroll:2:complete-cutoff\n" +
    "4:prepare-context:2\n5:context-gone:2\n6:verify-context:2\n";
  const prefix =
    enrollment +
    `7:prepare-browser\n8:checkpoint:${opts.ticket}:${"0".repeat(64)}\n`;
  const rows = prefix + "9:context-gone:1\n10:browser-shutdown\n";
  const signatureFor = (journal) =>
    sign(
      null,
      Buffer.from(
        [
          "braid-producer-shutdown-v1",
          opts.pid,
          opts.runId,
          opts.epoch,
          opts.ticket,
          journal.split("\n").length - 1,
          sha256(journal),
        ].join(":"),
      ),
      keys.privateKey,
    ).toString("hex");
  const signature = signatureFor(rows);
  verifyProducerEnd(opts, prefix, rows, signature);
  for (const shorter of ["", enrollment + "7:prepare-browser\n"])
    assert.throws(() => verifyProducerEnd(opts, shorter, rows, signature));
  for (const outOfScope of [
    prefix.replace("complete-cutoff", "native-csp-observations"),
    prefix.replace("verify-context:2", "verify-context:1"),
    prefix.replace("complete-cutoff", "unknown"),
  ]) {
    const full = outOfScope + rows.slice(prefix.length);
    assert.throws(() =>
      verifyProducerEnd(opts, outOfScope, full, signatureFor(full)),
    );
  }
  for (const tail of [
    "9:browser-shutdown\n",
    "9:context-gone:2\n10:browser-shutdown\n",
    "9:browser-shutdown\n10:context-gone:1\n11:browser-shutdown\n",
    "9:context-gone:1\n10:context-gone:1\n11:browser-shutdown\n",
  ]) {
    const late = prefix + tail;
    assert.throws(() =>
      verifyProducerEnd(opts, prefix, late, signatureFor(late)),
    );
  }
  for (const wrong of [
    { pid: 42 },
    { epoch: "0".repeat(32) },
    { runId: "D".repeat(32) },
    { ticket: "E".repeat(32) },
  ])
    assert.throws(() =>
      verifyProducerEnd({ ...opts, ...wrong }, prefix, rows, signature),
    );
  assert.throws(() =>
    verifyProducerEnd(
      opts,
      prefix,
      rows.replace("9:context-gone:1\n", ""),
      signature,
    ),
  );
  assert.throws(() =>
    verifyProducerEnd(opts, prefix + "3:forged\n", rows, signature),
  );
  assert.throws(() => verifyProducerEnd(opts, prefix, prefix, signature));
});

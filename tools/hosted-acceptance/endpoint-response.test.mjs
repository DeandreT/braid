import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { checkCompleted } from "./endpoint-response.mjs";

const expected = {
  requestId: "request",
  releaseId: "release",
  buildId: "build",
  revisionId: "revision",
  artifactDigest: "artifact",
  replayed: "false",
  orderField: "orderId",
};
const headers =
  "Braid-Invocation-Replayed: false\r\nBraid-Request-Id: request\r\n";
const clock = "2026-01-01T12:34:56Z";
const shipment = `{
  "orderId": "SO-1",
  "region": "west",
  "generatedAt": "${clock}",
  "currency": "EUR",
  "express": true,
  "items": [
    {
      "sku": "A",
      "quantity": 2
    },
    {
      "sku": "B",
      "quantity": 9007199254740993
    }
  ]
}
`;
function output(name, content) {
  return {
    name,
    content: Buffer.from(content).toString("base64"),
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}
const response = {
  schema: "braid.mapping-invocation-response.v1",
  requestId: expected.requestId,
  releaseId: expected.releaseId,
  buildId: expected.buildId,
  revisionId: expected.revisionId,
  artifactDigest: expected.artifactDigest,
  currentDateTime: clock,
  outputs: [
    output(null, shipment),
    output("summary", '{\n  "lineCount": 2,\n  "region": "west"\n}\n'),
  ],
};

test("completed calls bind both headers, all provenance and the mapped bytes", () => {
  checkCompleted(response, headers, expected);
  for (const field of [
    "requestId",
    "releaseId",
    "buildId",
    "revisionId",
    "artifactDigest",
  ]) {
    assert.throws(
      () =>
        checkCompleted(
          { ...response, [field]: "different" },
          headers,
          expected,
        ),
      new RegExp(field),
    );
  }
  assert.throws(
    () =>
      checkCompleted(
        response,
        headers + "Braid-Request-Id: request\r\n",
        expected,
      ),
    /braid-request-id/,
  );
  assert.throws(
    () => checkCompleted(response, headers, { ...expected, replayed: "true" }),
    /braid-invocation-replayed/,
  );
  const altered = output(
    null,
    shipment.replace("9007199254740993", "9007199254740992"),
  );
  assert.throws(
    () =>
      checkCompleted(
        { ...response, outputs: [altered, response.outputs[1]] },
        headers,
        expected,
      ),
    /shipment/,
  );
});

test("the changed build and the rollback must serve their own output bytes", () => {
  const changed = {
    ...response,
    outputs: [
      output(null, shipment.replace('"orderId"', '"orderNumber"')),
      response.outputs[1],
    ],
  };
  const second = { ...expected, orderField: "orderNumber" };
  checkCompleted(changed, headers, second);
  assert.throws(() => checkCompleted(response, headers, second), /shipment/);
  assert.throws(() => checkCompleted(changed, headers, expected), /shipment/);
});

test("mapped clock digits cannot come from a different instant in the same second", () => {
  const currentDateTime = "2026-01-01T12:34:56.1234567Z";
  const withClock = (value) => ({
    ...response,
    currentDateTime,
    outputs: [
      output(null, shipment.replace(clock, value)),
      response.outputs[1],
    ],
  });
  checkCompleted(withClock("2026-01-01T12:34:56.123Z"), headers, expected);
  assert.throws(
    () =>
      checkCompleted(withClock("2026-01-01T12:34:56.124Z"), headers, expected),
    /clock/,
  );
});

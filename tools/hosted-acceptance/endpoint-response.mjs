import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Expectations come from the request, release command and the browser build's stored approval.
// Report only the failed check, never the response bytes.
export function checkCompleted(response, headers, expected) {
  function check(condition, name) {
    if (!condition) throw new Error(name);
  }
  function header(name, value) {
    const lines = headers
      .split(/\r?\n/)
      .filter((line) => line.toLowerCase().startsWith(`${name}:`));
    check(
      lines.length === 1 && lines[0].slice(name.length + 1).trim() === value,
      name,
    );
  }
  header("braid-invocation-replayed", expected.replayed);
  header("braid-request-id", expected.requestId);
  check(response.schema === "braid.mapping-invocation-response.v1", "schema");
  for (const key of [
    "requestId",
    "releaseId",
    "buildId",
    "revisionId",
    "artifactDigest",
  ]) {
    check(
      typeof expected[key] === "string" && response[key] === expected[key],
      key,
    );
  }
  check(response.outputs?.length === 2, "output count");
  function output(name) {
    const item = response.outputs.find((candidate) => candidate.name === name);
    check(item, "output name");
    const bytes = Buffer.from(item.content, "base64");
    check(
      createHash("sha256").update(bytes).digest("hex") === item.sha256,
      "output digest",
    );
    return bytes.toString("utf8");
  }
  const shipment = output(null);
  const clock = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/;
  const generatedAt = /"generatedAt": "([^"]+)"/.exec(shipment)?.[1];
  const mapped = clock.exec(generatedAt);
  const invoked = clock.exec(response.currentDateTime);
  // The mapping may emit fewer fractional digits. Every digit it does emit
  // must come from this invocation's clock, independent of the output body.
  check(
    mapped &&
      invoked &&
      mapped[1] === invoked[1] &&
      (invoked[2] ?? "").padEnd(9, "0").startsWith(mapped[2] ?? ""),
    "clock",
  );
  check(
    ["orderId", "orderNumber"].includes(expected.orderField),
    "order field",
  );
  const expectedShipment = `{\n  "${expected.orderField}": "SO-1",\n  "region": "west",\n  "generatedAt": "${generatedAt}",\n  "currency": "EUR",\n  "express": true,\n  "items": [\n    {\n      "sku": "A",\n      "quantity": 2\n    },\n    {\n      "sku": "B",\n      "quantity": 9007199254740993\n    }\n  ]\n}\n`;
  check(shipment === expectedShipment, "shipment");
  check(
    output("summary") === `{\n  "lineCount": 2,\n  "region": "west"\n}\n`,
    "summary",
  );
}

if (import.meta.main) {
  const [
    body,
    headers,
    requestId,
    releaseId,
    buildId,
    revisionId,
    artifactDigest,
    replayed,
    orderField,
  ] = process.argv.slice(2);
  try {
    checkCompleted(
      JSON.parse(readFileSync(body, "utf8")),
      readFileSync(headers, "utf8"),
      {
        requestId,
        releaseId,
        buildId,
        revisionId,
        artifactDigest,
        replayed,
        orderField,
      },
    );
  } catch {
    // A JSON parser diagnostic can contain part of the response.
    console.error(
      "Packaged invocation response did not match its expectations.",
    );
    process.exitCode = 1;
  }
}

import {
  decodeBytes,
  exactPolicy,
  type CaseDefinition,
  type RegressionDocument,
  type RegressionRun,
} from "./regression-api";

// Only the server can award a pass. Reject contradictory evidence without
// applying exact-byte rules to ordered CSV or EDI comparisons.
export function consistentEvidence(saved: CaseDefinition, run: RegressionRun) {
  const report = run.comparison;
  if (!report || report.outcome !== "passed") return true;
  return (
    saved.comparisonPolicy === report.policy &&
    saved.expected.length === report.expectedOutputs &&
    saved.expected.every((expected) => {
      const actual = run.outputs?.find((item) => item.name === expected.name);
      return (
        !!actual &&
        (actual.mediaType ?? "application/json") ===
          (expected.mediaType ?? "application/json") &&
        (report.policy !== exactPolicy ||
          actual.bytesBase64Url === expected.bytesBase64Url)
      );
    })
  );
}

// A bounded excerpt around the server's byte offset, never comparison input.
// Decode the prefix separately so multibyte text before the change does not
// shift the highlighted line. Fall back to hex for non-text bytes.
function excerpt(
  document: RegressionDocument | undefined,
  offset: number | null,
) {
  if (!document) return null;
  const bytes = decodeBytes(document.bytesBase64Url);
  const point = offset !== null && offset <= bytes.length ? offset : null;
  let start = Math.max(0, (point ?? 0) - 160);
  while (start > 0 && (bytes[start] & 0xc0) === 0x80) start--;
  const end = Math.min(bytes.length, start + 480);
  const window = bytes.subarray(start, end);
  const info = {
    media: document.mediaType ?? "application/json",
    length: bytes.length,
    clipped: start > 0 || end < bytes.length,
  };
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const text = decoder.decode(window, { stream: end < bytes.length });
    if (!text.includes("\0")) {
      const lines = text.split("\n");
      const index =
        point === null
          ? -1
          : new TextDecoder().decode(bytes.subarray(start, point)).split("\n")
              .length - 1;
      const first = Math.max(0, index - 2);
      return {
        ...info,
        clipped: info.clipped || first > 0 || lines.length > first + 6,
        format: "UTF-8",
        lines: lines.slice(first, first + 6).map((line, i) => ({
          text: line || (first + i === lines.length - 1 ? "End of file" : "↵"),
          marked: first + i === index,
        })),
      };
    }
  } catch {
    // The excerpt is not valid UTF-8.
  }
  const first = Math.max(0, (point ?? 0) - 8);
  const hex = bytes.subarray(first, first + 24);
  return {
    ...info,
    clipped: hex.length < bytes.length,
    format: "Hex",
    lines: [
      {
        text: [...hex].map((b) => b.toString(16).padStart(2, "0")).join(" "),
        marked: point !== null,
      },
    ],
  };
}

export function outputEvidence(saved: CaseDefinition, run: RegressionRun) {
  if (
    !run.comparison ||
    run.previewStatus !== "succeeded" ||
    run.comparison.outcome === "notEvaluated" ||
    run.comparison.policy !== saved.comparisonPolicy
  )
    return null;
  const difference = run.comparison.differences[0];
  const name = difference ? difference.name : (saved.expected[0]?.name ?? null);
  const expected = saved.expected.find((item) => item.name === name);
  const actual = run.outputs?.find((item) => item.name === name);
  if (!expected && !actual) return null;
  const offset = difference?.firstDifferentByte ?? null;
  return {
    name: name ?? "Primary output",
    offset,
    kind: difference?.kind,
    sides: [
      { label: "Expected · saved result", preview: excerpt(expected, offset) },
      { label: "Actual · selected run", preview: excerpt(actual, offset) },
    ],
  };
}

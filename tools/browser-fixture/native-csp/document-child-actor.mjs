// Serialized by Playwright into the original document. Registration or
// worker startup must actually succeed before its native veto can count.
export async function startUntrackedChild(mode) {
  const script =
    mode === "worklet-refusal"
      ? "registerPaint('braid-receipt', class { paint() {} });"
      : mode === "shared-worker-refusal"
        ? "self.onconnect = e => e.ports[0].postMessage('started');"
        : "self.postMessage('started');";
  const url = URL.createObjectURL(
    new Blob([script], { type: "text/javascript" }),
  );
  try {
    if (mode === "worklet-refusal") {
      await CSS.paintWorklet.addModule(url);
    } else {
      const shared = mode === "shared-worker-refusal";
      const worker = shared ? new SharedWorker(url) : new Worker(url);
      const target = shared ? worker.port : worker;
      try {
        await new Promise((done, fail) => {
          target.onmessage = (e) =>
            e.data === "started" ? done() : fail(Error("foreign worker"));
          worker.onerror = () => fail(Error("owned worker failed"));
        });
      } finally {
        if (shared) target.close();
        else worker.terminate();
      }
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

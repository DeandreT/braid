import assert from "node:assert/strict";
import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { retainDocumentRefusal, sha256 } from "./document-receipt-end.mjs";
import { bounded, until } from "./catalog-test-deadline.mjs";

const rowMarker = "BRAID_PRODUCER_ROW_V1";
const maxRowLine = rowMarker.length + 1 + 256;
const limit = 8192;
const token = /^[0-9A-F]{32}$/;
export const unownedPromiseJobs = "promise-job-ownership-unavailable";

// A context may observe CSP without enrolling script. The native decision
// belongs to the browser's birth record, before the first renderer message.
// Disposing of that original never changes its admission.
export function producerCutoffRefusal(journal) {
  const lines = journal
    .trimEnd()
    .split("\n")
    .map((line) => line.split(":"));
  let observed = false,
    denied = false,
    failure = "";
  for (const [i, row] of lines.entries()) {
    const [, kind] = row;
    if (kind === "enroll") {
      assert.ok(
        ["complete-cutoff", "native-csp-observations"].includes(row[3]),
        "missing native enrollment scope",
      );
      observed ||= row[3] === "native-csp-observations";
    }
    if (kind === "birth" && ["frame", "dedicated"].includes(row[3])) {
      assert.match(row[4], token);
      assert.deepEqual(
        lines[i + 1]?.slice(1),
        ["script-enrollment-refused", row[4], unownedPromiseJobs],
        "script admission missing at original birth",
      );
      denied = true;
    } else if (kind === "script-enrollment-refused") {
      const birth = lines[i - 1];
      assert.ok(
        birth?.[1] === "birth" &&
          ["frame", "dedicated"].includes(birth[3]) &&
          birth[4] === row[2],
        "refusal from a different original",
      );
    } else if (kind === "birth") {
      assert.ok(
        ["shared", "service"].includes(row[3]),
        "unknown original producer",
      );
      failure ||=
        row[3] === "shared"
          ? "untracked-shared-connection"
          : "untracked-service-worker-wake";
    } else if (kind === "refuse") {
      failure ||= row[2];
    }
  }
  return (
    failure ||
    (denied ? unownedPromiseJobs : observed ? "observation-only-context" : "")
  );
}

export function checkRows(rows, sequence) {
  assert.ok(
    Number.isSafeInteger(sequence) && sequence >= 0 && sequence <= limit,
  );
  if (!sequence) return assert.equal(rows, "");
  assert.ok(rows.length <= sequence * 257);
  const lines = rows.split("\n");
  assert.equal(lines.pop(), "");
  assert.equal(lines.length, sequence);
  for (const [i, line] of lines.entries()) {
    assert.ok(line.startsWith(`${i + 1}:`), "missing or duplicate journal row");
    assert.match(line, /^[A-Za-z0-9:-]{1,256}$/);
  }
}

// Raw bytes from the same child as the driver's terminal reader. Lines that
// are unrelated browser diagnostics are discarded without accumulating them.
export class ProducerRows {
  #part = "";
  #overlong = false;
  #inClose = false;
  #startedInClose = false;
  #rows = [];
  #ended = false;
  #invalid = false;

  startClose() {
    assert.equal(this.#inClose, false);
    this.#inClose = true;
  }
  fail() {
    this.#invalid = true;
  }
  end() {
    if (this.#ended || !this.#inClose || this.#part.length) this.fail();
    this.#ended = true;
  }
  push(bytes) {
    if (this.#ended || this.#invalid || !Buffer.isBuffer(bytes))
      return this.fail();
    for (let i = 0; i < bytes.length;) {
      const part = bytes.subarray(i, i + maxRowLine);
      const lf = part.indexOf(10);
      const end = lf < 0 ? part.length : lf;
      if (!this.#part.length) this.#startedInClose = this.#inClose;
      const text = this.#part + part.toString("latin1", 0, end);
      const reserved = /BRAID_P/i.test(text);
      this.#overlong ||= text.length > maxRowLine;
      if (this.#overlong && reserved) return this.fail();
      this.#part = text.slice(-maxRowLine);
      i += end;
      if (lf < 0) continue;
      ++i;
      const first = this.#part.trim().split(/\s/, 1)[0].toUpperCase();
      if (
        !this.#overlong &&
        (reserved || (first && rowMarker.startsWith(first)))
      ) {
        const match = /^BRAID_PRODUCER_ROW_V1 ([A-Za-z0-9:-]{1,256})$/.exec(
          this.#part,
        );
        if (
          !match ||
          !this.#startedInClose ||
          this.#rows.length >= limit ||
          !match[1].startsWith(`${this.#rows.length + 1}:`)
        )
          return this.fail();
        else this.#rows.push(match[1] + "\n");
      }
      this.#part = "";
      this.#overlong = false;
    }
  }
  finish() {
    assert.ok(
      this.#ended && !this.#invalid,
      "invalid or incomplete journal stream",
    );
    return this.#rows.join("");
  }
}

function browserProof(publicKey, message, proof) {
  assert.match(publicKey, /^[a-f0-9]{64}$/);
  assert.match(proof, /^[a-f0-9]{128}$/);
  const key = createPublicKey({
    format: "jwk",
    key: {
      crv: "Ed25519",
      kty: "OKP",
      x: Buffer.from(publicKey, "hex").toString("base64url"),
    },
  });
  assert.ok(
    verify(null, Buffer.from(message), key, Buffer.from(proof, "hex")),
    "browser did not authenticate this journal head",
  );
}

export function producerCheckpointStatement({
  runId,
  epoch,
  phase,
  context,
  sequence,
  digest,
  previous,
}) {
  return [
    "braid-producer-checkpoint-v1",
    runId,
    epoch,
    phase,
    context,
    sequence,
    digest,
    previous,
  ].join(":");
}

export function verifyProducerEnd(
  { pid, runId, epoch, ticket, browserKey },
  prefix,
  rows,
  signature,
) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.match(runId, token);
  assert.match(ticket, token);
  assert.match(epoch, /^[a-f0-9]{32}$/);
  const prepared = prefix.split("\n");
  assert.equal(prepared.pop(), "");
  const n = prepared.length;
  checkRows(prefix, n);
  assert.equal(producerCutoffRefusal(prefix), "", "cutoff enrollment refused");
  const enrolled = prepared
    .map((line) => line.split(":"))
    .filter((row) => row[1] === "enroll")
    .map((row) => row[2]);
  const verified = prepared
    .map((line) => line.split(":"))
    .filter((row) => row[1] === "verify-context")
    .map((row) => row[2]);
  assert.ok(enrolled.length > 0, "missing complete-cutoff context");
  assert.deepEqual(
    verified.toSorted(),
    enrolled.toSorted(),
    "unverified cutoff context",
  );
  assert.equal(
    prepared.at(-2),
    `${n - 1}:prepare-browser`,
    "missing browser-end preparation",
  );
  assert.match(
    prepared.at(-1),
    new RegExp(`^${n}:checkpoint:${ticket}:[0-9a-f]{64}$`),
  );
  assert.ok(
    rows.startsWith(prefix),
    "terminal head drops or rewrites the prepared prefix",
  );
  const sequence = rows.split("\n").length - 1;
  checkRows(rows, sequence);
  const tail = rows.slice(prefix.length).split("\n");
  assert.equal(tail.pop(), "");
  assert.equal(
    tail.pop(),
    `${sequence}:browser-shutdown`,
    "missing post-cleanup row",
  );
  // All private contexts were verified before the browser-end checkpoint.
  // The only remaining native transitions are disposal of its still-live
  // startup contexts and the original process's final shutdown row.
  const startup = new Set();
  for (const row of prepared) {
    const [, kind, id, disposition] = row.split(":");
    if (kind === "context" && disposition === "startup") startup.add(id);
    if (kind === "context-gone") startup.delete(id);
  }
  for (const row of tail) {
    const disposed = /^\d+:context-gone:([1-9]\d*)$/.exec(row);
    assert.ok(
      disposed && startup.delete(disposed[1]),
      "unrelated browser-end transition",
    );
  }
  assert.equal(startup.size, 0, "startup context did not reach disposal");
  browserProof(
    browserKey,
    [
      "braid-producer-shutdown-v1",
      pid,
      runId,
      epoch,
      ticket,
      sequence,
      sha256(rows),
    ].join(":"),
    signature,
  );
}

// Exclusive artifacts. A signature is sent to Chromium only after both file
// contents and its directory entry have reached the filesystem.
export async function retainProducerArtifact(directory, name, value) {
  const fd = await open(join(directory, name), "wx", 0o600);
  try {
    await fd.writeFile(JSON.stringify(value) + "\n");
    await fd.sync();
  } finally {
    await fd.close();
  }
  const dir = await open(directory, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

export class ProducerJournalOwner {
  #browser;
  #root;
  #launch;
  #exit;
  #rows = new ProducerRows();
  #lastRows = "";
  #checkpoint = 0;
  #frames = 0;
  #ticket = "-";
  #keys = generateKeyPairSync("ed25519");
  #epoch = randomBytes(16).toString("hex");
  #dir;
  #run;
  #browserKey;
  #pid;
  #closing = false;

  constructor(browser, directory) {
    const impl = browser._connection.toImpl(browser);
    assert.equal(
      impl.options.customExecutablePath,
      resolve(process.env.BRAID_CHROME),
    );
    this.#browser = browser;
    this.#root = impl._connection.rootSession;
    assert.equal(this.#root, impl._session);
    assert.equal(this.#root._sessionId, "");
    this.#launch = impl.options.browserProcess;
    const child = this.#launch.process;
    assert.equal(child.exitCode, null);
    this.#pid = child.pid;
    this.#exit = new Promise((done) =>
      child.once("close", (code, signal) => done([code, signal])),
    );
    child.stderr.on("data", (chunk) => this.#rows.push(chunk));
    child.stderr.once("end", () => this.#rows.end());
    child.stderr.once("error", () => this.#rows.fail());
    this.#dir = directory;
  }
  get closing() {
    return this.#closing;
  }
  async begin() {
    const { processInfo } = await this.#root.send("SystemInfo.getProcessInfo");
    assert.deepEqual(
      processInfo.filter((p) => p.type === "browser").map((p) => p.id),
      [this.#pid],
    );
    assert.deepEqual(await this.contexts(), []);
    const publicKey = Buffer.from(
      this.#keys.publicKey.export({ format: "jwk" }).x,
      "base64url",
    ).toString("hex");
    const { runId, browserKey } = await this.#root.send(
      "Browser.beginBraidProducerJournal",
      {
        epoch: this.#epoch,
        publicKey,
      },
    );
    assert.match(runId, token);
    assert.match(browserKey, /^[0-9a-f]{64}$/);
    this.#run = runId;
    this.#browserKey = browserKey;
    await retainProducerArtifact(this.#dir, "root.json", {
      pid: this.#pid,
      epoch: this.#epoch,
      runId,
      publicKey,
      browserKey,
    });
  }
  async contexts() {
    return (await this.#root.send("Target.getBrowserContexts"))
      .browserContextIds;
  }
  async enroll(browserContextId, scope = "complete-cutoff") {
    assert.ok(["complete-cutoff", "native-csp-observations"].includes(scope));
    const { context } = await this.#root.send(
      "Browser.enrollBraidProducerContext",
      { runId: this.#run, browserContextId, scope },
    );
    assert.ok(Number.isSafeInteger(context) && context > 0);
    const head = await this.read();
    assert.ok(
      head.journal.endsWith(`:enroll:${context}:${scope}\n`),
      "native root did not enroll the requested scope before a producer",
    );
    return context;
  }
  async read() {
    const head = await this.#root.send("Browser.readBraidProducerJournal", {
      runId: this.#run,
    });
    checkRows(head.journal, head.sequence);
    assert.ok(
      head.journal.startsWith(this.#lastRows),
      "changed global journal",
    );
    browserProof(
      this.#browserKey,
      [
        "braid-producer-head-v1",
        this.#run,
        this.#epoch,
        head.sequence,
        sha256(head.journal),
        head.reason,
        head.contextReady ? 1 : 0,
      ].join(":"),
      head.proof,
    );
    this.#lastRows = head.journal;
    return head;
  }
  async frameIdentity(
    context,
    targetId,
    frameId,
    { refusedScript = false } = {},
  ) {
    const { generation, proof } = await this.#root.send(
      "Browser.identifyBraidProducerFrame",
      {
        runId: this.#run,
        context,
        targetId,
        frameId,
      },
    );
    assert.match(generation, token);
    browserProof(
      this.#browserKey,
      [
        "braid-producer-frame-v1",
        this.#run,
        this.#epoch,
        context,
        targetId,
        frameId,
        generation,
      ].join(":"),
      proof,
    );
    await retainProducerArtifact(this.#dir, `frame-${++this.#frames}.json`, {
      context,
      targetId,
      frameId,
      generation,
      proof,
    });
    // Host identification and the renderer's first Mojo message can race.
    // Do not look the frame up a second time: only this token can open it.
    await until(
      () => this.read(),
      (head) => {
        assert.equal(head.reason, refusedScript ? unownedPromiseJobs : "");
        assert.ok(
          !head.journal.includes(`:host-gone:${generation}\n`),
          "original already disposed",
        );
        if (refusedScript) {
          assert.ok(!head.journal.includes(`:bind:${generation}\n`));
          return head.journal.includes(
            `:script-enrollment-refused:${generation}:${unownedPromiseJobs}\n`,
          );
        }
        return head.journal.includes(`:open:${generation}\n`);
      },
      "identified frame's original stream",
    );
    return generation;
  }
  async checkpoint(phase, context, expectedRefusal = "") {
    const head = await this.read();
    const reason =
      head.reason ||
      (phase === "prepare-browser" ? producerCutoffRefusal(head.journal) : "");
    assert.equal(reason, expectedRefusal);
    const sequence = head.sequence,
      digest = sha256(head.journal),
      previous = this.#ticket;
    const message = producerCheckpointStatement({
      runId: this.#run,
      epoch: this.#epoch,
      phase,
      context,
      sequence,
      digest,
      previous,
    });
    const number = ++this.#checkpoint;
    await retainProducerArtifact(this.#dir, `prefix-${number}.json`, {
      phase,
      context,
      previous,
      message,
      head,
    });
    const signature = sign(
      null,
      Buffer.from(message),
      this.#keys.privateKey,
    ).toString("hex");
    const result = this.#root.send("Browser.checkpointBraidProducerJournal", {
      runId: this.#run,
      phase,
      context,
      sequence,
      digest,
      previous,
      signature,
    });
    if (expectedRefusal) {
      assert.match(expectedRefusal, /^[a-z0-9-]+$/);
      await assert.rejects(
        result,
        new RegExp("producer refused: " + expectedRefusal + "$"),
      );
      await retainProducerArtifact(this.#dir, `refused-ticket-${number}.json`, {
        message,
        signature,
        reason: expectedRefusal,
      });
      return head;
    }
    const { ticket, proof } = await result;
    assert.match(ticket, token);
    browserProof(this.#browserKey, message + ":" + ticket, proof);
    await retainProducerArtifact(this.#dir, `ticket-${number}.json`, {
      ticket,
      proof,
      signature,
    });
    this.#ticket = ticket;
    this.#lastRows =
      head.journal +
      `${sequence + 1}:${phase}${context ? `:${context}` : ""}\n` +
      `${sequence + 2}:checkpoint:${ticket}:${sha256(signature)}\n`;
  }
  async close(expectedRefusal = "", verifyRefusal) {
    let refusal;
    if (expectedRefusal) {
      assert.equal(
        typeof verifyRefusal,
        "function",
        "original refusal must be checked",
      );
      refusal = await this.checkpoint("prepare-browser", 0, expectedRefusal);
      await verifyRefusal(refusal);
    } else {
      await this.checkpoint("prepare-browser", 0);
    }
    this.#closing = true;
    this.#rows.startClose();
    await bounded(this.#browser.close(), "ordinary browser close");
    const exit = await bounded(
      this.#exit,
      "original child exit and stdio closure",
    );
    const disposition = this.#launch.readCloseDisposition();
    const rows = this.#rows.finish();
    assert.deepEqual(exit, [0, null]);
    assert.equal(disposition.gracefulCalls, 1);
    assert.equal(disposition.forced, false);
    if (refusal) {
      assert.equal(rows, "");
      await retainDocumentRefusal(
        (name, value) => retainProducerArtifact(this.#dir, name, value),
        {
          pid: this.#pid,
          reason: expectedRefusal,
          refusal,
          exit,
          close: disposition,
        },
      );
      return;
    }
    assert.equal(disposition.terminalStatus, "valid");
    verifyProducerEnd(
      {
        pid: this.#pid,
        runId: this.#run,
        epoch: this.#epoch,
        ticket: this.#ticket,
        browserKey: this.#browserKey,
      },
      this.#lastRows,
      rows,
      disposition.terminalSignature,
    );
    await retainProducerArtifact(this.#dir, "shutdown.json", {
      rows,
      exit,
      disposition,
    });
  }
}

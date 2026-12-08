# Original producer journal for native CSP qualification

`--producer-journal` applies the experimental Chromium and Playwright sources.
The standalone fixture opts in with `launchFixture({ producerJournal: true })`.
The packaged catalog has a separate owner diagnostic for an admitted pair.
Both select a particular sandboxed browser. The collection preflight still
refuses unconditionally. Full script coverage is denied at enrollment: a
signed CSP observation describes the named producer and handoff only.

## What enrollment permits

Before creating a page the launch-owned root enrolls the private context.
The driver defaults to `complete-cutoff`. The first frame (including the
initial `about:blank`) or dedicated worker gets a browser-owned birth token
and an immediately adjacent `script-enrollment-refused` row with
`promise-job-ownership-unavailable`. The first such birth fails a strict run
before its producer pipe is accepted. This is a decision at host registration,
not proof of when Blink first ran script relative to a navigation commit.
Ordinary page creation, script execution, and cleanup continue.

The DOM and worker controls explicitly enroll `native-csp-observations` before
any target exists. They can observe a trusted native return and freeze those
CSP observations for disposal; every frame and dedicated worker still gets
its own denied script enrollment. The scope is in the signed journal. Neither
a later empty context nor disposal of every original can upgrade it. Chromium
refuses the browser-end checkpoint; the verifier also rejects a terminal head
containing a denied or observation-only enrollment. There is no switch to
assert that a script hook is supported. Only a strictly enrolled, actually
empty population can exercise clean terminal signing in this broad fixture.

## What is joined

- The browser records context lifetimes from construction. The launch-owned
  pipe root starts the run before any host generation has appeared. It
  enrolls each new private context before creating a page. Document and
  worker identities come from native browser registrations. A broker binds a
  single endpoint to the host's token; `Open` must present that same token.
  Retiring requires all three observations: the native original retires with
  its exact production count, that endpoint disconnects, and the browser
  disposes of that host. The pipe orders retirement before disconnection;
  the browser can observe host disposal on either side of those messages.
- Blink records a CSP production **before** posting dispatch. A return comes
  from the same trusted event and actual native recipient after ordinary
  dispatch. For the bounded document controls the producer records its
  HTML, XHTML or SVG flavor and whether the violating element was supplied;
  the return records document, element, open/closed author shadow element,
  or worker. These classifications are independent of the JS-visible target.
  Unsupported flavors and handoffs cannot be inferred from HTML behavior.
  Frame and worker resource observers retain the original stream at
  construction. A detached document no longer has a `domWindow()` from
  which a late callback could recover that stream.
- The original worker creator publishes its native child token before the
  host request. The browser joins that request to the actual dedicated host
  and immediate creator. Worker messages have independent send and dispatch
  return records. At this pin the ordinary dedicated-worker envelope crosses
  renderer threads; the two original producers report independently to the
  browser over Mojo. Their observations can arrive in either order. Shared
  connections and browser-initiated service worker wakes without a matched creator must
  refuse. A shared/service host's existence does not acknowledge its ingress.
  `ServiceWorkerVersion::StartWorker` refuses a browser wake before startup
  or reuse; `StartRequestWithCustomTimeout` also refuses delivery on an
  already-running version before the event can be dispatched.
- The worker thread retains its original stream at scope construction.
  `WorkerOrWorkletScriptController::Initialize` registers the actual
  `ScriptState::GetToken()` when it creates the context. The same creation
  row records `tracker` or `no-tracker` from that worker isolate. Neither
  value grants script admission.
  `DisposeContextIfNeeded` reports that same token only after per-context
  data is disposed and the context is dissociated. The browser requires
  exactly one creation and detachment on the original worker's pipe before
  bounded retirement. Endpoint disconnect and host disposal must also be
  observed for that worker. A missing, duplicate, or foreign context refuses;
  forced or unverified backing-thread shutdown cannot retire. Detachment
  proves the context's lifetime, never completion of pending promise jobs.
- A browser CSP notification allocates a handoff **before** sending to the
  renderer. The exact document and native report path must receive it. The
  normal DOM case additionally owes a dispatch and its return; the
  `frame-ancestors` report path must show report handling without inventing a
  DOM event. Browser navigation, document and worker resource observer
  callbacks, worker creation and dedicated message delivery use distinct
  records. The fetch client opens its own obligation at native request
  admission and returns it only after the original terminal callback.
  A resource observer's finish cannot discharge that client or the reader
  that consumed its response.
- For a same-origin, nonredirected, non-keepalive HTTP GET with a basic or
  default 200 `Cache-Control: no-store` response, the fixture can follow the
  unbuffered `BytesConsumer` through the original fetch loader and placeholder
  into `Response.body.getReader()`. The producer checks the actual source,
  buffer, reader and script context. Its original pipe carries distinct
  tokens for the body, reader and each `read()` request. A callback counts
  only after its native steps return and the original read promise has the
  expected fulfilled or rejected state. This does not acknowledge a later
  JavaScript reaction.
  Retirement requires matching chunk deliveries, the source drain/cancel/error,
  original loader handoff and disposal, reader release, and the corresponding
  resource **and** fetch-client terminals. Closing with a read outstanding or
  replacing that reader refuses. Buffered, opaque, verified or service-worker
  responses, scalar consumers, BYOB, clone/tee, transfer, and abort paths
  have no such complete witness. Their own native veto stands.
- All records share a browser-owned sequence. The original driver fsyncs
  each signed native head and directory entry before signing a checkpoint.
  Chromium verifies that signature against the **current** sequence, digest,
  run, epoch, phase, context and previous ticket. One native UI turn freezes
  the prefix and context population, not future dispatches from those
  originals. Verification requires actual context disposal, no unrelated
  journal advance, and all those originals settled. A stale prefix refuses.
- Browser-end uses a separate ticket and exclusive native close witness.
  For an eligible head, Chrome must accept `Browser.close` on the original armed session and its
  posted task must initiate normal exit. Premature disconnect, substitute
  session, missing native teardown and forced close cannot sign. After
  Chromium's cleanup, the original process emits the complete journal and
  an Ed25519 signature over its PID, run, epoch, ticket, sequence and digest.
  The driver verifies it against the key returned on the live root and its
  exact durable prefix, then fsyncs `shutdown.json`. An authenticated refusal
  uses the actual persisted prefix with a valid driver signature, specific
  native reason, zero exit, and clean EOF without a terminal record. An
  invalid stream never earns `refusal.json`.

## Build and direct checks

Use the [pinned source, toolchain and build instructions](README.md#build-the-pinned-pair).
Apply this stack **once**, instead of first applying either shorter stack:

```sh
python3 "$FIXTURE/apply-receipt-pair.py" --producer-journal "$CHROMIUM_SRC" "$PLAYWRIGHT_SRC"
c++ -std=c++20 -Wall -Werror -I"$CHROMIUM_SRC" "$FIXTURE/producer-journal-test.cc" -o "$PRIVATE/producer-log"
"$PRIVATE/producer-log"
c++ -std=c++20 -Wall -Werror -I"$CHROMIUM_SRC" "$FIXTURE/producer-response-readers-test.cc" -o "$PRIVATE/response-readers"
"$PRIVATE/response-readers"
c++ -std=c++20 -Wall -Werror -I"$CHROMIUM_SRC" "$FIXTURE/ordinary-close-test.cc" -o "$PRIVATE/ordinary-close"
"$PRIVATE/ordinary-close"
node --test "$FIXTURE/producer-journal.test.mjs" "$FIXTURE/document-receipt-end.test.mjs"
node "$FIXTURE/driver-close-control.mjs" "$PLAYWRIGHT_SRC" "$BRAID_BUNDLE_SHA256"
```

The C++ controls execute the actual browser journal and close-witness state
classes. The driver controls exercise the patched bundle and real owned
children. Neither executes Blink or attests a Chrome exit.

Direct results for the pinned sources through `producer-response-readers`:

- All 19 Chromium patch stages applied, reversed to the original bytes, and
  reapplied identically across 168 paths. All 142 edited upstream inputs
  matched their pinned Git blobs. Both changed Mojo files parsed;
  all 14 producer method types matched the Blink test endpoint and the
  applied browser receiver compiled against those types. Separately,
  all five generated Browser method signatures matched their declarations
  and definitions. Both Playwright stages reproduced the six changed paths
  used to build the tested bundle, SHA-256
  `df954b6f4a68f444f2e7ef2a322626481ebade475e033bc811440d8b7ca14eaa`.
- Eight standalone C++ targets passed, including the new reader journal
  control. It exercised drain, cancellation, error, a held original versus
  a completed peer, crossed identities (including the same numeric request
  on two pipes), 74 single omissions/duplicates, and late callbacks.
  An additional control executed the applied reader callback and disposal
  code with test doubles and delivered three recorded traces to the journal.
  Separate focused checks executed the applied renderer stream and browser
  journal with stand-in Blink objects and transport. A worker could not use
  its peer's receipt, a missing or foreign script context, or forced shutdown
  to retire. Browser host-selector and bind-only worklet veto controls passed.
- The native enrollment and checkpoint handlers were also exercised with a
  stand-in root and real Ed25519 signatures. Zero and foreign signatures
  failed; valid driver signatures over the actual worklet veto, strict script
  denial, and settled observation-only run all refused without a browser-end
  ticket. The rebuilt driver's framing and launch checks and all 19 owned-child
  close cases passed.
- `bun run check:catalog-native-csp` passed 54/54; the [full Node command](../../../docs/product-qualification-handoff.md#browser-csp-and-linux-xlsx)
  passed 83/83. The normal packaged Playwright command passed 8/8 worker
  controls with the measured driver, including operator EOF and exit while
  its original non-browser child was held in graceful close. The ordinary
  catalog still listed 20 tests in three files; its separate owner diagnostic
  listed two tests. The CLI refused an environment opt-in alone.
  A real Node HTTP client verified the loopback fixture's partial response,
  independent peer, drain, cancellation, truncation, replacement and closure.
  Chromium and `blink_unittests` have not been built or run for this stack;
  none of the paired cases below is a live result.

On the admitted native build, run the ten `BraidResponseReaderTest` cases
through `blink_unittests` alongside the worker dispatch, retirement,
foreign-context and ownerless-worklet controls. The reader tests use the
normal Blink fetch and reader APIs with a controlled data pipe. None ran
in the local C++ subset. `WorkerThreadTest` uses a fake scope with a `SharedWorkerToken`.
`BraidProducerDedicatedWorkerTest` separately passes the creator's Mojo
endpoint to a `DedicatedWorkerGlobalScope`. On the worker thread it reads
the dedicated token, the live script context token, and whether a task tracker
exists; the parent checks that pipe's creation, detachment, retirement and
disconnect. Its test thread overrides scope construction, so the result is
not evidence of which tracker the production worker installed. The
foreign-token case uses
the worker's destruction notification, after its original stream has seen
context destruction but before the script controller detaches the real token:

```sh
unshare --user --map-current-user --net timeout 60 "$CHROMIUM_SRC/out/CspProbe/blink_unittests" \
  --gtest_filter='WorkerThreadTest.BraidProducer*:BraidProducerDedicatedWorkerTest.*:BraidProducerStreamTest.*:BraidResponseReaderTest.*' \
  --test-launcher-jobs=1 --test-launcher-retry-limit=0 --test-launcher-print-test-stdio=always
```

## Paired guest cases

Use the separate, offline, unprivileged, **loopback-down** fixture namespace
and the independently admitted browser and bundle digests from the
[document control](document-receipts.md#controls-that-need-the-paired-browser).
Use new private `HOME`, `TMPDIR` and results for every case. A timeout or
partial directory is not a passing case.

```sh
umask 077
status=0
for mode in html xhtml svg removed xhtml-removed svg-removed adopted \
  shadow-open shadow-closed frames workers worker-outstanding worker-interrupted-thenable browser-dom \
  browser-report browser-observer-refusal worklet-refusal unsupported-document \
   fetch-body-refusal fetch-tee-refusal window-message-refusal port-refusal database-refusal \
  database-list-refusal database-delete-refusal \
  promise-enrollment script-disabled-enrollment empty-context \
  after-prepare during-close; do
  run=$(mktemp -d "$PRIVATE/pj.XXXXXX") || exit 1
  mkdir "$run/home" "$run/tmp" || exit 1
  HOME="$run/home" TMPDIR="$run/tmp" timeout -k 5s 60s \
    unshare --user --map-current-user --net --pid --fork --kill-child=KILL --mount-proc \
    node "$FIXTURE/producer-journal-control.mjs" "$mode" "$run/result" || status=1
done
for direction in to-worker to-creator; do
  for kind in port stream buffer; do
    run=$(mktemp -d "$PRIVATE/transfer.XXXXXX") || exit 1
    mkdir "$run/home" "$run/tmp" || exit 1
    HOME="$run/home" TMPDIR="$run/tmp" timeout -k 5s 60s \
      unshare --user --map-current-user --net --pid --fork --kill-child=KILL --mount-proc \
      node "$FIXTURE/producer-message-transfer-control.mjs" "$direction" "$kind" "$run/result" || status=1
  done
done
test "$status" = 0
```

The streaming-response cases need a separate, already admitted, offline
Linux network namespace with **only loopback up**. Run as the unprivileged
fixture user inside it. Each case starts one HTTP server on an ephemeral
`127.0.0.1` port, launches the digest-checked pair, and closes its server.
The intercepted cases above continue to require loopback down.

```sh
umask 077
status=0
for mode in response-read response-cancel response-error response-abandon response-replace; do
  run=$(mktemp -d "$PRIVATE/reader.XXXXXX") || exit 1
  mkdir "$run/home" "$run/tmp" || exit 1
  HOME="$run/home" TMPDIR="$run/tmp" timeout -k 5s 60s \
    unshare --user --map-current-user --pid --fork --kill-child=KILL --mount-proc \
    node "$FIXTURE/producer-journal-control.mjs" "$mode" "$run/result" || status=1
done
test "$status" = 0
```

The original response delivers a prefix and holds its socket open. A second
request on the same document finishes while the first still has a consuming
read pending. For each request the driver joins the CDP frame, loader, and
numeric subresource request ID to the authenticated native fetch client.
`response-pending.json` identifies the original body, reader and pending read
in a signed head. `response-peer.json` must identify a disjoint, fully
released peer and the **same** still-pending original read in a later head.
Only then does the fixture finish the first response, cancel its reader,
truncate its body, close the context with the read still outstanding, or
release the pending reader and let a replacement read the remaining bytes.
The server must also observe the original connection close before its own
cleanup. A drain must deliver the suffix to the held read and reach EOF;
cancellation must close that read, and truncation must reject it. Both
abandonment and release with a pending read require `unsettled-response-reader`
on the original frame, without retirement, even if a replacement subsequently
reads every remaining byte. No mode may sign a complete browser cutoff.

The nine HTML/XHTML/SVG, removal, adoption and shadow cases run the same
[DOM actor and assertions](dom-target.md) as the stock oracle. The paired
runner additionally authenticates the active document token for each actual
CDP frame **before insertion**. It checks exactly one production and one
return across the whole journal, including after context close. Adoption
requires two different live tokens and a return targeting only the original
document. Shadow checks include listener identity, current target,
retargeting, capture/at-target/bubble phases and visible composed paths.
The native receipt must name the inner receiver even when an outside listener
cannot see it. This is bounded to the MIME types, element operation and
author shadow modes in these cases.
`unsupported-document` navigates to a real generic XML document. Its original
frame must veto the unsupported flavor at construction with no DOM credit.

`promise-enrollment` identifies the actual first document on the original CDP
page and verifies its signed birth and refusal before submitting any actor
script. A correctly signed context checkpoint must refuse before any bind or
open. The page then leaves `Array.fromAsync` attached to an existing pending
native promise, and separately awaits a thenable that returns 7. The same
original must still refuse at browser end, with clean EOF and no cutoff
ticket or terminal signature. `script-disabled-enrollment` uses the same
actor with Playwright's `javaScriptEnabled: false`; the pinned driver's
[ordinary evaluation test](https://github.com/microsoft/playwright/blob/606ecd8b34bac100db32561b6278ffd76e5eb3cd/tests/library/browsercontext-basic.spec.ts#L292-L298)
explains why this setting cannot prove a script-free lifetime.

`workers` requires two worker tokens belonging to the authenticated creator,
original inside-policy CSP returns, and one message in each direction for
each worker. The first worker holds a pending `Array.fromAsync` reaction;
the second observes its own thenable returning. Both original birth tokens
must be refused script enrollment before either opens. The control verifies
their distinct V8 contexts' matching creation and detachment, native CSP
retirement, disconnect and host disposal again after the context closes.
`worker-outstanding` holds A's ordinary worker task after its CSP
production, lets B dispatch and retire, then releases A to close
before its queued CSP task. Both events use sequence 1 in different streams.
Only A's own native refusal is accepted. The portable journal control also
drives that ordering deterministically.

`worker-interrupted-thenable` freezes the original worker and creator, then
sends an empty-transfer shared buffer. A timer starts the thenable after the
trusted setup message returns. Only a barrier set **inside** that thenable
allows the parent to terminate the worker. The parent must observe the
unchanged entry marker after original host disposal, the worker's own veto,
and no clean retirement or terminal signature. Ordinary return and expiry
of the bounded wait both fail this control.

`worklet-refusal` waits for actual
Paint Worklet module registration, then checks the original window's signed
veto with no DOM production or return and no clean terminal signature.
`after-prepare` and `during-close` require a nonempty original return; the
empty-context control cannot substitute.

`browser-dom` and `browser-report` authenticate the original parent before
the child navigates. They check the exact global send and receive both before
and after context disposal. Only the former may produce or return a DOM
event. `fetch-body-refusal` clones an intercepted no-store response;
`fetch-tee-refusal` tees the original byte stream directly. Both join the
actual fetch to its authenticated body before branching. Both branches read
the expected bytes, but the original must veto `untracked-response-body-tee`
without assigning either branch the original reader's credit.
`browser-observer-refusal` starts with the same returned `frame-ancestors`
report. After preparation it registers a buffered `ReportingObserver` on the
original parent and checks that the script callback actually receives that
report. The original observer's accepted queue operation must veto the run;
the earlier native report return cannot settle this later publication.
The six transfer cases send a `MessagePort`, `ReadableStream`, or
`ArrayBuffer` in each direction. After a failed duplicate transfer, a
`SharedArrayBuffer` with an empty transfer list must still earn exactly one
original send and return. The successful nonempty transfer must reach its
ordinary recipient, veto on the actual sender, and earn no further credit.
`window-message-refusal` verifies an ordinary trusted message reaches a
cross-site child while the original sender vetoes the untracked handoff.
Browser forwarding also vetoes messages originating outside an enrolled
renderer; neither side borrows the dedicated worker message protocol.
The database controls exercise `open`, `databases`, and `deleteDatabase`
against one fresh fixture origin. Even an empty inventory or the successful
deletion of an absent fixture database must carry the original native veto.

## Remaining boundary

The issue requires a closed population, not just authenticated bytes. Native
resource observer and `ThreadableLoaderClient` returns are not final
acknowledgments for a `BytesConsumer`, its reader, or later embedder work.
The bounded default-reader path above adds its own native acknowledgments.
Unsupported branches must keep refusing until their exact original handoff
can be joined; a missing observer cannot become a zero-event result.
At the pinned V8 revision,
[`ArrayFromAsyncAwaitPoint`](https://chromium.googlesource.com/v8/v8/+/1522da27547a2c7c81f0bdb6ce5bbc2ae94f6c2c/src/builtins/array-from-async.tq#23)
can pass an existing promise and an undefined result capability to
[`PerformPromiseThenImpl`](https://chromium.googlesource.com/v8/v8/+/1522da27547a2c7c81f0bdb6ce5bbc2ae94f6c2c/src/builtins/promise-abstract-operations.tq#469).
The pending branch links a reaction without enqueuing a microtask. The outer
promise is not that attachment's identity. Thenable resolution creates a
separate job; neither its destination promise nor a drain callback identifies
normal completion. V8 can
[run the after-hook on termination](https://chromium.googlesource.com/v8/v8/+/1522da27547a2c7c81f0bdb6ce5bbc2ae94f6c2c/src/execution/isolate.cc#7840)
and [clear pending microtasks before notifying completion](https://chromium.googlesource.com/v8/v8/+/1522da27547a2c7c81f0bdb6ce5bbc2ae94f6c2c/src/execution/microtask-queue.cc#232).
Chromium `2ea1b71a` pins that V8 revision in `DEPS`. On the normal
[`DedicatedWorkerThread::CreateWorkerGlobalScope`](https://chromium.googlesource.com/chromium/src/+/2ea1b71af70d7fc5d41325dda8df37c1f98ac531/third_party/blink/renderer/core/workers/dedicated_worker_thread.cc#70)
path, worker tracker initialization depends on `ResourceTimingInitiator`.
The test worker overrides that method. Record the actual browser build and
driver digests, enabled feature state, original worker and V8 context tokens,
and tracker presence at scope creation on the admitted Linux run.

Before changing the denial, require a supported per-original native witness
on the admitted build: the actual pending reaction must acquire identity at
attachment, the thenable at job creation, and only the matching ordinary
return may settle it. Compare the pending original with a returning peer and
a replacement. For an interruption test, establish that the original job
actually entered before termination; expect explicit loss even if a queue
or after-hook reports completion. An actor that merely closes with a waiting
reaction exercises disposal, not in-job interruption. If the guest has no
supported hook for either registration or loss, retain the denial; a passing
actor, an empty queue, or a worker teardown witness cannot remove it. The
paired `worker-interrupted-thenable` control already separates job entry
from return. It can validate a candidate native witness; it cannot create an
upstream callback that is absent from the pinned engine.

The [packaged owner diagnostic](../../catalog-browser/README.md#run-the-paired-owner-diagnostic-in-the-admitted-guest)
checks the runner's actual `playwright-core` instance, one launch-owned root,
ordinary context fences, and the original child's terminal reader. Its two
tests use the normal catalog worker, context and page fixtures: one empty
context must retire, then the next original document must be refused at
birth. The operator reconciles its product independently, even if browser
close stalls. On the admitted guest require the signed context evidence,
the original unforced browser exit with clean absence at EOF, and the
released product's independent cleanup receipt. `--qualify` and the outer
`--diagnose-owners` command still refuse collection. No packaged product or
Chromium run has supplied those observations for this patch stack.

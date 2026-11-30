# Original document receipts through last-target close

This experimental pair follows one explicitly reserved Blink CSP delegate.
Even a successful nonempty receipt covers only that delegate. The packaged
catalog collector remains disabled.

## What a successful control must observe

1. The driver enrolls a new nondefault context on its existing launch-owned
   Chromium root, then reserves the next fixture document before navigation.
   Blink installs the observer before document creation. Once the native
   document token exists, it opens a new Mojo pipe before document
   initialization. If production happens before a token can be bound, the
   stream refuses. Messages can queue on this pipe before the renderer sends
   its receiver to the **new** frame broker, after `DispatchDidCommitLoad`.
   Chromium checks the RFH's document token and context inventory at bind.
   The receiver can outlive the frame; there is no peer page or replacement
   session.
2. `P:n` is emitted when the original delegate receives the violation,
   **before** posting its networking task. `R:n` requires the same native
   event and dispatch node at capture, a trusted event, and return from
   ordinary dispatch with the original context still live. The records
   distinguish an enforced inline style denial from other events and record
   the native document, element, or shadow element target. They contain no
   URLs, DOM content, or raw event payloads. An outside listener's retargeted
   host is not used as the receiver identity.
3. The driver fsyncs its observed prefix. On the original browser UI sequence,
   `prepareBraidDocumentReceipt` compares the exact original token, current
   receipt prefix digest, document inventory and signed driver checkpoint.
   The delegate can still produce. A new document, a second pipe, or a
   different prefix cannot take over the ticket.
4. The driver closes the last context once. Blink sends its exact produced
   count at the end of `LocalDOMWindow::FrameDestroyed`. Chromium requires
   one return for every production, that retirement message, disconnection
   of the same receipt pipe, and the frozen context's actual browser-side
   disposal. Missing, duplicate, oversized, late, or foreign records refuse.
   The limit is 4,096 productions. A stopped renderer or a successful context
   close cannot supply a missing message.
   The original window also vetoes a dedicated-worker host request, a shared
   worker connection, or a worklet module load **before** publishing that
   handoff. The child proceeds normally. No parent DOM receipt can acknowledge
   it. These vetoes are confined to handoffs from the enrolled window.
5. The driver fsyncs the post-close observations and journal extension, then
   signs the original ticket, prepared and final receipt digests, final
   inventory, and SHA-256 of the journal file. The browser checks this
   statement against its own state and returns a fresh Ed25519 public key on
   the same root. The Chrome `Browser.close` command handler binds acceptance
   to that exact root, client, pipe, and target. Its posted UI task must request
   exit before shutdown starts. A disconnect before acceptance, a duplicate
   command, or a different client cannot supply that transition. Only after
   both original pipe endpoints shut down and `BrowserMainRunnerImpl` finishes
   cleanup does the browser sign a newline-terminated record on its stderr.
   The driver checks that record against the key and PID from the original
   process. It requires one ordinary close, a zero exit without a signal, and
   no forced close.

## Direct local controls

Apply the optional overlay to the same pristine, verified Chromium and
Playwright sources as in the [build instructions](README.md#build-the-pinned-pair):

```sh
python3 "$FIXTURE/apply-receipt-pair.py" --document-receipts "$CHROMIUM_SRC" "$PLAYWRIGHT_SRC"
```

The helper adds `catalog-retirement-refusal`, `lifecycle-ingress`,
`catalog-receiver-lifecycle`, `document-receipts`, then `ordinary-close` to the base Chromium
stack. It adds `driver-document-end` after `driver-launch` in Playwright.
Build the two artifacts and use their own admitted digests.

```sh
c++ -std=c++20 -Wall -Werror -I"$CHROMIUM_SRC" "$FIXTURE/document-receipt-log-test.cc" -o "$PRIVATE/receipt-log"
"$PRIVATE/receipt-log"
c++ -std=c++20 -Wall -Werror -I"$CHROMIUM_SRC" "$FIXTURE/ordinary-close-test.cc" -o "$PRIVATE/ordinary-close"
"$PRIVATE/ordinary-close"
node --test "$FIXTURE/document-receipt-end.test.mjs"
node "$FIXTURE/driver-close-control.mjs" "$PLAYWRIGHT_SRC" "$BRAID_BUNDLE_SHA256"
```

The C++ control executes the same receiver log used by the browser. The
JavaScript tests exercise the inventory and signature verifier. The last
control uses the **built, digest-checked driver bundle** with real owned Node
children to exercise stderr framing, ordinary close and forced termination.
Those children never claim to be Chromium.

## Controls that need the paired browser

Use an admitted offline Linux guest, the sandboxed matched pair, and the
`BRAID_CHROME`, `BRAID_DRIVER`, `BRAID_CHROME_SHA256`, and `BRAID_BUNDLE_SHA256`
inputs in the README. `$PRIVATE` must be a new short, private, absolute path on
the approved filesystem. Run each mode in its own fresh loopback-down
namespace and keep each output directory, including partial runs:

```sh
umask 077
status=0
for mode in zero html xhtml svg removed shadow-open shadow-closed \
  dedicated-worker-refusal shared-worker-refusal worklet-refusal replacement-refusal \
  after-prepare during-close; do
  run=$(mktemp -d "$PRIVATE/dr.XXXXXX") || exit 1
  mkdir "$run/home" "$run/tmp" || exit 1
  HOME="$run/home" TMPDIR="$run/tmp" timeout -k 5s 60s \
    unshare --user --map-current-user --net --pid --fork --kill-child=KILL --mount-proc \
    node "$FIXTURE/document-receipt-control.mjs" "$mode" "$run/result" || status=1
done
test "$status" = 0
```

The private PID namespace keeps timeout cleanup with the same owner, including
detached children. For the nonempty style cases the intercepted response supplies the real
`style-src 'none'` policy. The live document class and native receipt must both
match. `after-prepare` inserts a blocked style after prepare immediately
before calling ordinary context close; `during-close` inserts it only from a
trusted, non-persisted `pagehide` during close. Both require a nonempty native
return from the original. They refuse if the browser drops the dispatch or
retirement. An empty record is expected only in `zero`; it is never evidence
that all producers were enrolled. A run missing `shutdown.json` has no
verified terminal observation. None of these live results is established by
applying the patches or running the direct local controls.

The refusal modes prepare the original, then perform an ordinary reload or
start a real dedicated worker, shared worker, or Paint Worklet. Child scripts
are task-owned blobs in an intercepted, trustworthy loopback origin. The
runner requires ordinary child startup (or an actual replacement inventory
birth), the specific native refusal after context disposal, rejection of
terminal arming, and no terminal signature on ordinary browser exit.
`refusal.json` requires a clean EOF with status `absent`. A pending stream,
malformed or duplicate marker, early or truncated record, read error, or a
closed stream without EOF cannot pass that check.

## Work remaining for a browser-wide cutoff

Enrollment in this transport is limited to one selected document after a seed
page. The separate [producer journal](producer-journal.md) uses native producer
births and a process-wide terminal head. Neither transport has been accepted
for packaged collection.

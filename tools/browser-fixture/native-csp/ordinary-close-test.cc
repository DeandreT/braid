// Exercises the process-local witness state used by the real Chromium hooks.
#include "content/browser/devtools/protocol/braid_ordinary_close.h"

#include <cassert>

#ifdef NDEBUG
#error "Run the ordinary-close control with assertions enabled"
#endif

using content::protocol::BraidCloseOwner;
using content::protocol::BraidOrdinaryCloseState;

namespace {

constexpr auto kDocument = BraidCloseOwner::kDocumentReceipt;
constexpr auto kJournal = BraidCloseOwner::kProducerJournal;
constexpr char kTarget[] = "browser-original";

void Arm(BraidOrdinaryCloseState& state, BraidCloseOwner owner = kDocument) {
  assert(state.Arm(kTarget, owner));
}

bool Accept(BraidOrdinaryCloseState& state) {
  return state.Accept(true, kTarget, true);
}

void ClosePipe(BraidOrdinaryCloseState& state) {
  state.PipeShutdown(true, kTarget, true, true);
}

void CannotSign(BraidOrdinaryCloseState& state) {
  assert(!state.Consume(kDocument));
  assert(!state.Consume(kJournal));
  assert(!state.Arm(kTarget, kDocument));
}

}  // namespace

int main() {
  // Reader EOF may queue pipe shutdown before the accepted command's posted
  // exit task runs. Alternatively the pipe can be stopped during teardown.
  for (auto owner : {kDocument, kJournal}) {
    const auto other = owner == kDocument ? kJournal : kDocument;
    for (bool stop_pipe_in_teardown : {false, true}) {
      BraidOrdinaryCloseState state;
      Arm(state, owner);
      assert(!state.Arm(kTarget, other));
      assert(!state.Arm("replacement", owner));
      state.Disconnect(false);  // Unrelated pipe cannot stand in for this one.
      assert(Accept(state));
      state.Disconnect(true);   // Disconnect after acceptance is permitted.
      if (!stop_pipe_in_teardown)
        ClosePipe(state);
      state.RequestExit();
      state.BrowserShutdownStarted();
      if (stop_pipe_in_teardown)
        ClosePipe(state);
      assert(!state.Consume(owner));
      state.BrowserCleanupComplete();
      assert(!state.Consume(other));
      assert(state.Consume(owner));
      CannotSign(state);
    }
  }

  // None of these original-command failures can be repaired by a later close
  // or a complete-looking teardown.
  auto refuse_before_accept = [](const auto& fault) {
    BraidOrdinaryCloseState state;
    Arm(state);
    fault(state);
    assert(!Accept(state));
    state.RequestExit();
    ClosePipe(state);
    state.BrowserShutdownStarted();
    state.BrowserCleanupComplete();
    CannotSign(state);
  };
  refuse_before_accept([](auto& state) { state.Disconnect(true); });
  refuse_before_accept([](auto& state) {
    assert(!state.Accept(false, kTarget, true));  // Same target, other session.
  });
  refuse_before_accept([](auto& state) {
    assert(!state.Accept(true, "foreign", true)); // Wrong original target.
  });
  refuse_before_accept([](auto& state) {
    assert(!state.Accept(true, kTarget, false));  // Chrome is already quitting.
  });
  refuse_before_accept([](auto& state) { ClosePipe(state); });
  refuse_before_accept([](auto& state) { state.BrowserShutdownStarted(); });
  refuse_before_accept([](auto& state) { assert(Accept(state)); }); // Duplicate.

  BraidOrdinaryCloseState unarmed_close;
  assert(!Accept(unarmed_close));
  CannotSign(unarmed_close);
  BraidOrdinaryCloseState unarmed_disconnect;
  unarmed_disconnect.Disconnect(false);
  CannotSign(unarmed_disconnect);

  // Regression: the armed debugger disappears and its fallback really closes
  // the browser. No Browser.close ever made it to Chrome.
  BraidOrdinaryCloseState fallback_only;
  Arm(fallback_only);
  fallback_only.Disconnect(true);
  ClosePipe(fallback_only);
  fallback_only.BrowserShutdownStarted();
  fallback_only.BrowserCleanupComplete();
  CannotSign(fallback_only);

  // Even if pipe shutdown and native cleanup really run, an external exit
  // (or a posted command task that never ran) has no qualifying request.
  BraidOrdinaryCloseState no_exit_request;
  Arm(no_exit_request);
  assert(Accept(no_exit_request));
  ClosePipe(no_exit_request);
  no_exit_request.BrowserShutdownStarted();
  no_exit_request.RequestExit();
  no_exit_request.BrowserCleanupComplete();
  CannotSign(no_exit_request);

  auto refuse_pipe = [](const auto& fault) {
    BraidOrdinaryCloseState state;
    Arm(state);
    assert(Accept(state));
    state.RequestExit();
    state.BrowserShutdownStarted();
    fault(state);
    state.BrowserCleanupComplete();
    CannotSign(state);
  };
  refuse_pipe([](auto&) {});  // No native pipe shutdown.
  refuse_pipe([](auto& state) {
    state.PipeShutdown(false, kTarget, true, true);
  });
  refuse_pipe([](auto& state) {
    state.PipeShutdown(true, "foreign", true, true);
  });
  refuse_pipe([](auto& state) {
    state.PipeShutdown(true, kTarget, false, true);
    ClosePipe(state);  // A retry cannot repair a failed endpoint close.
  });
  refuse_pipe([](auto& state) {
    state.PipeShutdown(true, kTarget, true, false);
  });
  refuse_pipe([](auto& state) {
    ClosePipe(state);
    ClosePipe(state);
  });

  BraidOrdinaryCloseState early_cleanup;
  Arm(early_cleanup);
  assert(Accept(early_cleanup));
  early_cleanup.RequestExit();
  ClosePipe(early_cleanup);
  early_cleanup.BrowserCleanupComplete();
  early_cleanup.BrowserShutdownStarted();
  early_cleanup.BrowserCleanupComplete();
  CannotSign(early_cleanup);
}

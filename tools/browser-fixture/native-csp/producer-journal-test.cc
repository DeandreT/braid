// Compile against the Chromium tree to which the optional stack was applied.
#include "content/browser/devtools/protocol/braid_producer_journal.h"

#include <cassert>
#include <string>

#ifdef NDEBUG
#error "Run the browser journal control with assertions enabled"
#endif

using Journal = content::protocol::BraidProducerJournal;
using Id = Journal::Id;

namespace {
const std::string parent(32, 'A');
const std::string worker(32, 'B');
const std::string replacement(32, 'C');

Id Context(Journal& log, Journal::Enrollment scope =
                             Journal::Enrollment::kNativeCspObservations) {
  const Id id = log.ContextBorn(true);
  assert(log.Enroll(id, scope));
  return id;
}
void Enroll(Journal& log,
            Id ctx,
            const std::string& token,
            const std::string& kind,
            const std::string& creator = "") {
  log.HostBorn(ctx, kind, token, creator);
  assert(log.Bind(ctx, kind, token));
  log.Open(token, token);
}
void Close(Journal& log,
           Id ctx,
           const std::string& token,
           const std::string& kind,
           Id produced) {
  // Browser-side host loss can precede delivery on its independent pipe.
  log.HostGone(ctx, kind, token);
  log.Retire(token, produced);
  log.Disconnect(token);
}
void ScriptLifetime(Journal& log, const std::string& owner, char id) {
  const std::string script(32, id);
  log.WorkerScriptContextCreated(owner, script, false);
  log.WorkerScriptContextDetached(owner, script);
}
}  // namespace

int main() {
  Journal log;
  Journal strict;
  const Id original = strict.ContextBorn(true);
  assert(strict.Enroll(original));  // The default context promises complete coverage.
  strict.HostBorn(original, "frame", parent, "");
  assert(strict.failure() == Journal::kUnownedPromiseJobs);
  assert(strict.IsLiveFrame(original, parent));
  assert(!strict.Bind(original, "frame", parent));
  assert(!strict.PrepareContext(original));
  assert(!strict.Enroll(original, Journal::Enrollment::kNativeCspObservations));
  strict.HostGone(original, "frame", parent);
  strict.ContextGone(original);
  assert(!strict.IsLiveFrame(original, parent));
  assert(!strict.PrepareEnd() && !strict.Terminal());
  assert(strict.rows().find(":bind:") == std::string::npos);
  assert(strict.rows().find(":retire:") == std::string::npos);
  assert(strict.rows().find(":script-enrollment-refused:" + parent +
                            ":promise-job-ownership-unavailable\n") != std::string::npos);

  Journal empty;
  const auto startup = empty.ContextBorn(false);
  const auto unused = Context(empty, Journal::Enrollment::kCompleteCutoff);
  assert(empty.PrepareContext(unused));
  empty.ContextGone(unused);
  assert(empty.VerifyContext(unused) && empty.PrepareEnd());
  empty.ContextGone(startup);
  assert(empty.Terminal());
  assert(empty.rows().ends_with(":browser-shutdown\n"));

  Journal observations;
  const auto bounded = Context(observations);
  assert(observations.PrepareContext(bounded));
  observations.ContextGone(bounded);
  assert(observations.VerifyContext(bounded));
  assert(!observations.PrepareEnd() && !observations.Terminal());
  assert(observations.failure() == "observation-only-context");
  const auto ctx = Context(log);
  Enroll(log, ctx, parent, "frame");
  log.NavigationStart(7, parent);
  Enroll(log, ctx, worker, "dedicated", parent);
  log.ChildRequested(parent, worker);       // Host/UI and creator Mojo race.
  log.ChildRequested(parent, replacement);  // Restart while the old host lives.
  Enroll(log, ctx, replacement, "dedicated", parent);
  for (const auto& denied : {parent, worker, replacement}) {
    const auto row = ":script-enrollment-refused:" + denied +
                     ":promise-job-ownership-unavailable\n";
    assert(log.rows().find(row) < log.rows().find(":bind:" + denied + "\n"));
    assert(log.rows().find(row) == log.rows().rfind(row));
  }
  log.Resource(worker, 900, "client-open");
  log.Resource(worker, 900, "send");
  log.Resource(worker, 900, "redirect");
  log.Resource(worker, 900, "response");
  log.Produced(worker, 1, "worker", 0);
  log.Produced(replacement, 1, "worker", 0);
  log.Returned(replacement, 1, "worker");
  ScriptLifetime(log, replacement, 'E');
  Close(log, ctx, replacement, "dedicated", 1);
  log.Returned(worker, 1, "worker");
  log.Resource(worker, 900, "finish");
  log.Resource(worker, 900, "client-finished");
  const std::string request_message(32, 'D'), reply_message(32, 'E');
  log.MessageSent(parent, request_message, worker);
  log.MessageReturned(worker, request_message);
  log.MessageReturned(parent, reply_message);  // Receiver stream arrived first.
  log.MessageSent(worker, reply_message, "owner");
  log.NavigationEnd(7, parent);
  const auto report = log.BrowserSend(ctx, parent, true);
  const auto dom = log.BrowserSend(ctx, parent, false);
  log.Received(parent, report, true);
  log.Produced(parent, 1, "html-document", dom);
  log.Received(parent, dom, false);
  const auto prefix = log.rows();
  assert(log.PrepareContext(ctx));
  log.Returned(parent, 1, "document");  // Allowed after prepare.
  ScriptLifetime(log, worker, 'F');
  Close(log, ctx, worker, "dedicated", 1);
  Close(log, ctx, parent, "frame", 1);
  log.ContextGone(ctx);
  assert(log.ReadyContext() && log.VerifyContext(ctx));
  const auto second = Context(log, Journal::Enrollment::kCompleteCutoff);
  assert(log.PrepareContext(second));
  log.ContextGone(second);
  assert(log.VerifyContext(second));
  assert(log.CutoffRefusal() == Journal::kUnownedPromiseJobs);
  assert(!log.PrepareEnd() && !log.Terminal() && log.rows().starts_with(prefix));
  assert(log.rows().find(":browser-shutdown") == std::string::npos);

  auto reject = [](auto fault, const std::string& reason) {
    Journal bad;
    const auto ctx = Context(bad);
    Enroll(bad, ctx, parent, "frame");
    fault(bad, ctx);
    assert(bad.failed() && bad.failure() == reason);
    assert(!bad.PrepareEnd() && !bad.Terminal());
    assert(bad.failure() == reason);
  };
  reject([](Journal& j, Id) {
    const auto startup_context = j.ContextBorn(false);
    j.HostBorn(startup_context, "frame", replacement, "");
    assert(!j.Bind(startup_context, "frame", replacement));
  }, "unowned-generation-birth");
  reject([](Journal& j, Id) { j.Returned(parent, 1, "document"); },
         "invalid-dispatch-return");
  reject([](Journal& j, Id ctx) { j.HostBorn(ctx, "service", worker, ""); },
         "untracked-service-worker-wake");
  reject([](Journal& j, Id ctx) { j.HostBorn(ctx, "shared", worker, ""); },
         "untracked-shared-connection");
  reject([](Journal& j, Id) { j.Produced(parent, 2, "html-document", 0); },
         "invalid-production");
  reject([](Journal& j, Id) { j.Produced(parent, 1, "other-element", 0); },
         "invalid-production");
  reject(
      [](Journal& j, Id) {
        j.Produced(parent, 1, "svg-element", 0);
        j.Returned(parent, 1, "worker");
      },
      "invalid-dispatch-return");
  reject(
      [](Journal& j, Id ctx) {
        j.Fail("untracked-worklet");  // A process-scoped refusal cannot name
                                      // the caller.
        j.RefuseFrom(parent, "untracked-worklet");
        j.RefuseFrom(parent, "untracked-worklet");
        j.HostGone(ctx, "frame", parent);
        j.ContextGone(ctx);
        const auto row =
            ":rejected-publication:" + parent + ":untracked-worklet\n";
        assert(j.rows().find(row) != std::string::npos);
        assert(j.rows().find(row) == j.rows().rfind(row));
        assert(j.rows().find(":produce:") == std::string::npos);
        assert(j.rows().find(":return:") == std::string::npos);
        assert(j.rows().find(":context-gone:") != std::string::npos);
      },
      "untracked-worklet");
  reject([](Journal& j, Id) { j.Open(parent, replacement); },
         "wrong-original-producer");
  reject([](Journal& j, Id) { j.Disconnect(parent); },
         "producer-disconnected-before-retirement");
  reject([](Journal& j, Id ctx) {
    Enroll(j, ctx, worker, "dedicated", parent);
    j.Retire(worker, 0);  // Zero CSP events still need original script teardown.
  }, "worker-script-context-lost");
  reject([](Journal& j, Id ctx) {
    Enroll(j, ctx, worker, "dedicated", parent);
    Enroll(j, ctx, replacement, "dedicated", parent);
    j.WorkerScriptContextCreated(worker, std::string(32, 'E'), false);
    j.WorkerScriptContextCreated(replacement, std::string(32, 'F'), true);
    j.WorkerScriptContextDetached(worker, std::string(32, 'F'));
    assert(j.rows().find(":worker-script-detached:") == std::string::npos);
  }, "worker-script-context-lost");
  reject([](Journal& j, Id ctx) {
    Enroll(j, ctx, worker, "dedicated", parent);
    ScriptLifetime(j, worker, 'F');
    Close(j, ctx, worker, "dedicated", 0);
    Enroll(j, ctx, replacement, "dedicated", parent);
    j.WorkerScriptContextCreated(replacement, std::string(32, 'F'), false);
  }, "worker-script-context-lost");
  reject([](Journal& j, Id ctx) {
    Enroll(j, ctx, worker, "dedicated", parent);
    ScriptLifetime(j, worker, 'F');
    j.WorkerScriptContextDetached(worker, std::string(32, 'F'));
  }, "worker-script-context-lost");
  reject(
      [](Journal& j, Id ctx) {
        (void)j.BrowserSend(ctx, parent, true);
        j.Retire(parent, 0);
      },
      "unsettled-producer-retirement");
  reject(
      [](Journal& j, Id ctx) {
        auto handoff = j.BrowserSend(ctx, parent, false);
        Enroll(j, ctx, replacement, "frame");
        j.Received(replacement, handoff, false);
      },
      "foreign-browser-receive");
  reject(
      [](Journal& j, Id ctx) {
        auto handoff = j.BrowserSend(ctx, parent, true);
        j.Received(parent, handoff, true);
        j.Produced(parent, 1, "html-document", handoff);
      },
      "invalid-production-handoff");
  reject(
      [](Journal& j, Id) {
        j.Resource(parent, 3, "send");
        j.Retire(parent, 0);
      },
      "unsettled-producer-retirement");
  reject(
      [](Journal& j, Id) {
        j.Resource(parent, 3, "send");
        j.Resource(parent, 3, "finish");
      },
      "invalid-resource-transition");
  reject(
      [](Journal& j, Id) {
        j.Resource(parent, 42, "client-open");
        j.Resource(parent, 42, "send");
        j.Resource(parent, 42, "response");
        j.Resource(parent, 42, "finish");
        j.Retire(parent, 0);  // The observer cannot acknowledge its client.
      },
      "unsettled-producer-retirement");
  reject(
      [](Journal& j, Id ctx) {
        Enroll(j, ctx, worker, "dedicated", parent);
        j.Resource(parent, 1, "client-open");
        j.Resource(worker, 1, "client-failed");  // Same number, wrong original.
      },
      "invalid-fetch-client-return");
  reject(
      [](Journal& j, Id ctx) {
        j.ChildRequested(parent, worker);
        assert(j.PrepareContext(ctx));
        Close(j, ctx, parent, "frame", 0);
        j.ContextGone(ctx);
        j.VerifyContext(ctx);
      },
      "context-retirement-unproven");
  reject(
      [](Journal& j, Id ctx) {
        Enroll(j, ctx, worker, "dedicated", parent);
        j.MessageSent(parent, std::string(32, 'D'), worker);
        j.MessageReturned(parent, std::string(32, 'D'));
      },
      "wrong-message-receiver");
  reject(
      [](Journal& j, Id ctx) {
        j.MessageReturned(parent, std::string(32, 'D'));
        Close(j, ctx, parent, "frame", 0);
        assert(j.PrepareContext(ctx));
        j.ContextGone(ctx);
        j.VerifyContext(ctx);
      },
      "context-retirement-unproven");
  reject(
      [](Journal& j, Id ctx) {
        Enroll(j, ctx, worker, "dedicated", parent);
        ScriptLifetime(j, worker, 'E');
        Close(j, ctx, worker, "dedicated", 0);
        Close(j, ctx, parent, "frame", 0);
        assert(j.PrepareContext(ctx));
        j.ContextGone(ctx);
        j.VerifyContext(ctx);
      },
      "context-retirement-unproven");
  reject(
      [](Journal& j, Id ctx) {
        j.NavigationStart(1, parent);
        Close(j, ctx, parent, "frame", 0);
        assert(j.PrepareContext(ctx));
        j.ContextGone(ctx);
        j.VerifyContext(ctx);
      },
      "context-retirement-unproven");
  reject(
      [](Journal& j, Id ctx) {
        const auto unrelated = Context(j);
        Enroll(j, unrelated, replacement, "frame");
        assert(j.PrepareContext(ctx));
        j.Produced(replacement, 1, "html-document", 0);
      },
      "journal-overflow-or-unrelated-write");
  reject(
      [](Journal& j, Id ctx) {
        assert(j.PrepareContext(ctx));
        j.HostBorn(ctx, "frame", replacement, "");
      },
      "unowned-generation-birth");
  reject(
      [](Journal& j, Id) {
        j.Retire(parent, 0);
        j.Produced(parent, 1, "html-document", 0);
      },
      "invalid-production");
  reject(
      [](Journal& j, Id ctx) {
        j.HostGone(ctx, "frame", parent);
        assert(j.PrepareContext(ctx));
        j.ContextGone(ctx);
        j.VerifyContext(ctx);
      },
      "context-retirement-unproven");
  reject(
      [](Journal& j, Id ctx) {
        Enroll(j, ctx, worker, "dedicated", parent);
        Enroll(j, ctx, replacement, "dedicated", parent);
        j.ChildRequested(parent, worker);
        j.ChildRequested(parent, replacement);
        j.Produced(worker, 1, "worker", 0);
        j.Produced(replacement, 1, "worker", 0);
        j.Returned(replacement, 1, "worker");
        ScriptLifetime(j, replacement, 'F');
        Close(j, ctx, replacement, "dedicated", 1);
        assert(j.PrepareContext(ctx));
        j.HostGone(ctx, "dedicated", worker);
        j.Retire(worker, 1);
        assert(j.rows().find(":rejected-publication:" + worker +
                             ":unsettled-producer-retirement\n") !=
               std::string::npos);
      },
      "unsettled-producer-retirement");
}

// Standalone control for the applied browser journal. These are input
// records, not Blink callbacks. Build with C++20 and assertions enabled.
#include "content/browser/devtools/protocol/braid_producer_journal.h"

#include <array>
#include <cassert>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

#ifdef NDEBUG
#error "Run this control with assertions enabled"
#endif

namespace {
using Journal = content::protocol::BraidProducerJournal;
const std::string frame(32, 'A'), other_frame(32, 'B');
constexpr uint64_t request = 0x100000001ULL, peer = 1;

struct Event {
  const char* phase;
  std::string reader, read;
};

struct Body {
  std::string body, reader, first, last;
};
const Body original{std::string(32, '1'), std::string(32, '2'),
                    std::string(32, '3'), std::string(32, '4')};
const Body distinct{std::string(32, '5'), std::string(32, '6'),
                    std::string(32, '7'), std::string(32, '8')};

enum class End { kDrain, kCancel, kError };

struct Run {
  Journal log;
  const Journal::Id context = log.ContextBorn(true);

  Run() {
    assert(log.Enroll(context, Journal::Enrollment::kNativeCspObservations));
    OpenFrame(frame);
  }
  void OpenFrame(const std::string& owner) {
    log.HostBorn(context, "frame", owner, "");
    assert(log.Bind(context, "frame", owner));
    log.Open(owner, owner);
  }
  void Headers(const std::string& owner, uint64_t id) {
    log.Resource(owner, id, "client-open");
    log.Resource(owner, id, "send");
    log.Resource(owner, id, "response");
  }
  void NetworkEnd(const std::string& owner, uint64_t id, End end) {
    log.Resource(owner, id,
                 end == End::kDrain   ? "finish"
                 : end == End::kError ? "error"
                                      : "cancel");
    log.Resource(owner, id,
                 end == End::kDrain   ? "client-finished"
                 : end == End::kError ? "client-failed"
                                      : "client-canceled");
  }
  void Send(const std::string& owner,
            uint64_t id,
            const Body& b,
            const Event& e) {
    log.ResponseReader(owner, id, b.body, e.reader, e.read, e.phase);
  }
};

std::vector<Event> Events(const Body& b, End end) {
  // Acquisition/read can precede native attachment. Update() can notify
  // synchronously, so a read callback can return before body-return.
  std::vector<Event> events = {
      {"body-open", {}, {}},
      {"reader-open", b.reader, {}},
      {"read-open", b.reader, b.first},
      {"body-attach", {}, {}},
      {"body-chunk", {}, {}},
      {"read-chunk", b.reader, b.first},
      {"body-return", {}, {}},
      {"read-open", b.reader, b.last},
      {end == End::kError ? "read-error" : "read-close", b.reader, b.last},
      {end == End::kDrain   ? "body-drained"
       : end == End::kError ? "body-errored"
                            : "body-canceled",
       {},
       {}},
  };
  if (end == End::kCancel)
    events.push_back({"reader-cancel", b.reader, {}});
  events.push_back({"reader-release", b.reader, {}});
  events.push_back({"body-loader-disposed", {}, {}});
  return events;
}

void Replay(Run& run, const std::vector<Event>& events) {
  for (const auto& e : events)
    run.Send(frame, request, original, e);
}

void ExpectRefusal(Run& run, const char* reason = nullptr) {
  assert(run.log.failed());
  if (reason)
    assert(run.log.failure() == reason);
  assert(!run.log.PrepareEnd() && !run.log.Terminal());
  assert(run.log.rows().find(":browser-shutdown") == std::string::npos);
}

void Positive(End end) {
  Run run;
  run.Headers(frame, request);
  run.Headers(frame, peer);
  auto events = Events(original, end);
  for (size_t i = 0; i != 8; ++i)
    run.Send(frame, request, original, events[i]);
  for (const auto& e : Events(distinct, End::kDrain))
    run.Send(frame, peer, distinct, e);
  run.NetworkEnd(frame, peer, End::kDrain);
  // A finished peer cannot retire its producer while the original is held.
  Run held = run;
  held.NetworkEnd(frame, request, end);
  held.log.Retire(frame, 0);
  ExpectRefusal(held, "unsettled-response-reader");

  assert(run.log.PrepareContext(run.context));
  run.log.HostGone(run.context, "frame", frame);
  // The original pipe may still deliver after the independent host disposal.
  for (size_t i = 8; i != events.size(); ++i)
    run.Send(frame, request, original, events[i]);
  run.NetworkEnd(frame, request, end);
  run.log.Retire(frame, 0);
  run.log.Disconnect(frame);
  run.log.ContextGone(run.context);
  assert(run.log.ReadyContext() && run.log.VerifyContext(run.context));
  assert(!run.log.failed());
  for (const auto& event : events) {
    const auto row = ":response-reader:" + frame + ":" +
                     std::to_string(request) + ":" + original.body + ":" +
                     (event.reader.empty() ? "-" : event.reader) + ":" +
                     (event.read.empty() ? "-" : event.read) + ":" +
                     event.phase + "\n";
    assert(run.log.rows().find(row) != std::string::npos);
  }
  assert(!run.log.PrepareEnd());
  ExpectRefusal(run, "promise-job-ownership-unavailable");
}

void MissingAndDuplicate(End end) {
  const auto good = Events(original, end);
  for (size_t fault = 0; fault < good.size(); ++fault) {
    for (bool duplicate : {false, true}) {
      Run run;
      run.Headers(frame, request);
      for (size_t i = 0; i < good.size(); ++i) {
        if (i != fault || duplicate)
          run.Send(frame, request, original, good[i]);
        if (i == fault && duplicate)
          run.Send(frame, request, original, good[i]);
      }
      run.NetworkEnd(frame, request, end);
      run.log.Retire(frame, 0);
      ExpectRefusal(run);
      assert(run.log.rows().find(":retire:") == std::string::npos);
    }
  }
}

void CrossedOwnership() {
  Run setup;
  setup.OpenFrame(other_frame);
  setup.Headers(frame, request);
  setup.Headers(frame, peer);
  setup.Headers(other_frame, request);  // Same number on another pipe.
  auto events = Events(original, End::kDrain);
  for (size_t i = 0; i < 5; ++i)
    setup.Send(frame, request, original, events[i]);
  const auto foreign = Events(distinct, End::kDrain);
  for (size_t i = 0; i < 5; ++i)
    setup.Send(other_frame, request, distinct, foreign[i]);
  assert(!setup.log.failed());
  for (int field = 0; field < 5; ++field) {
    Run bad = setup;
    bad.log.ResponseReader(
        field == 0 ? other_frame : frame, field == 1 ? peer : request,
        field == 2 ? distinct.body : original.body,
        field == 3 ? distinct.reader : original.reader,
        field == 4 ? distinct.first : original.first, "read-chunk");
    ExpectRefusal(bad, "invalid-response-reader");
  }
  Run out_of_order = setup;
  out_of_order.Send(frame, request, original,
                    {"read-open", original.reader, original.last});
  out_of_order.Send(frame, request, original,
                    {"read-chunk", original.reader, original.last});
  ExpectRefusal(out_of_order, "invalid-response-reader");

  // Both producers can independently succeed with the same numeric id.
  // The original has two reads in flight; the peer ends before either returns.
  Run same_id;
  same_id.OpenFrame(other_frame);
  same_id.Headers(frame, request);
  same_id.Headers(other_frame, request);
  auto send = [&](const Event& event) {
    same_id.Send(frame, request, original, event);
  };
  send({"body-open", {}, {}});
  send({"body-attach", {}, {}});
  send({"body-return", {}, {}});
  send({"reader-open", original.reader, {}});
  send({"read-open", original.reader, original.first});
  send({"read-open", original.reader, original.last});
  for (const auto& event : foreign)
    same_id.Send(other_frame, request, distinct, event);
  same_id.NetworkEnd(other_frame, request, End::kDrain);
  same_id.log.Retire(other_frame, 0);
  send({"body-chunk", {}, {}});
  send({"read-chunk", original.reader, original.first});
  send({"body-drained", {}, {}});
  same_id.NetworkEnd(frame, request, End::kDrain);
  send({"body-loader-disposed", {}, {}});
  send({"read-close", original.reader, original.last});
  send({"reader-release", original.reader, {}});
  same_id.log.Retire(frame, 0);
  assert(!same_id.log.failed());

  Run settled;
  settled.Headers(frame, request);
  Replay(settled, events);
  assert(!settled.log.failed());
  // Retired reads and released reader/body tokens remain reserved across
  // requests, producers and roles, even after their native objects disappear.
  for (const auto& used :
       {original.body, original.reader, original.first, original.last}) {
    Run reused = settled;
    reused.OpenFrame(other_frame);
    reused.Headers(other_frame, request);
    reused.log.ResponseReader(other_frame, request, used, "", "", "body-open");
    ExpectRefusal(reused, "invalid-response-reader");
  }
  for (const auto& late :
       std::array<Event, 3>{{{"reader-open", distinct.reader, {}},
                             {"read-open", original.reader, distinct.first},
                             {"reader-release", original.reader, {}}}}) {
    Run bad = settled;
    bad.Send(frame, request, original, late);
    ExpectRefusal(bad, "invalid-response-reader");
  }
  // Both the resource observer and original client still owe their terminals.
  for (const char* phase : {"finish", "client-finished"}) {
    Run missing = settled;
    missing.log.Resource(frame, request, phase);
    missing.log.Retire(frame, 0);
    ExpectRefusal(missing, "unsettled-producer-retirement");
  }
  for (bool wrong_client : {false, true}) {
    Run wrong = settled;
    wrong.log.Resource(frame, request, wrong_client ? "finish" : "error");
    wrong.log.Resource(frame, request,
                       wrong_client ? "client-failed" : "client-finished");
    wrong.log.Retire(frame, 0);
    ExpectRefusal(wrong, "invalid-response-reader");
  }
  settled.NetworkEnd(frame, request, End::kDrain);
  settled.log.Retire(frame, 0);
  assert(!settled.log.failed());
  for (bool disconnected : {false, true}) {
    Run late = settled;
    if (disconnected)
      late.log.Disconnect(frame);
    late.Send(frame, request, original, events.back());
    ExpectRefusal(late, "invalid-response-reader");
  }
}
}  // namespace

int main() {
  for (End end : {End::kDrain, End::kCancel, End::kError}) {
    Positive(end);
    MissingAndDuplicate(end);
  }
  CrossedOwnership();
  const auto events = Events(original, End::kDrain);
  for (const char* missing :
       {"client-open", "send", "response", "live-client", "live-resource"}) {
    Run run;
    const std::string condition(missing);
    if (condition != "client-open")
      run.log.Resource(frame, request, "client-open");
    if (condition != "send")
      run.log.Resource(frame, request, "send");
    if (condition != "send" && condition != "response")
      run.log.Resource(frame, request, "response");
    if (condition == "live-client")
      run.log.Resource(frame, request, "client-finished");
    if (condition == "live-resource")
      run.log.Resource(frame, request, "finish");
    run.Send(frame, request, original, events.front());
    ExpectRefusal(run, "invalid-response-reader");
  }
  Run run;
  run.Headers(frame, request);
  Run empty = run;
  for (const Event& event : events) {
    if (event.read == original.first ||
        std::string_view(event.phase) == "body-chunk")
      continue;
    empty.Send(frame, request, original, event);
  }
  ExpectRefusal(empty, "invalid-response-reader");  // No original chunk.
  for (const auto& token :
       {std::string(32, '0'), std::string(32, 'a'), std::string("-")}) {
    Run invalid = run;
    invalid.log.ResponseReader(frame, request, token, "", "", "body-open");
    ExpectRefusal(invalid, "invalid-response-reader");
  }
  Journal strict;
  auto ctx = strict.ContextBorn(true);
  assert(strict.Enroll(ctx));
  strict.HostBorn(ctx, "frame", frame, "");
  assert(strict.failure() == Journal::kUnownedPromiseJobs &&
         !strict.Bind(ctx, "frame", frame));
}

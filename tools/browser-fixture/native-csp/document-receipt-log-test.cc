// Tests the same ordered receiver log used by BrowserHandler.
#include "content/browser/devtools/protocol/braid_document_receipt_log.h"

#include <cassert>

#ifdef NDEBUG
#error "Run the receipt log control with assertions enabled"
#endif

using content::protocol::BraidDocumentReceiptLog;

int main() {
  BraidDocumentReceiptLog original;
  original.Open(true);
  assert(original.active());
  original.Produced(1, true);
  original.Produced(2, false);
  original.Returned(2, "element");
  original.Returned(1, "document");
  assert(original.records() ==
         "P:1:inline-style\nP:2:other\nR:2:element\nR:1:document\n");
  original.Retire(2);
  assert(!original.active() && !original.settled());
  original.Disconnect();
  assert(original.settled());

  BraidDocumentReceiptLog zero;
  zero.Open(true);
  zero.Retire(0);
  zero.Disconnect();
  assert(zero.settled());

  // No normal suffix can repair one of these failures.
  auto refuse = [](const auto& fault) {
    BraidDocumentReceiptLog bad;
    bad.Open(true);
    bad.Produced(1, true);
    fault(bad);
    bad.Returned(1, "document");
    bad.Retire(1);
    bad.Disconnect();
    assert(bad.failed() && !bad.settled());
  };
  refuse([](auto& log) { log.Open(true); });
  refuse([](auto& log) { log.Produced(1, false); });
  refuse([](auto& log) { log.Produced(3, false); });
  refuse([](auto& log) { log.Returned(2, "element"); });
  refuse([](auto& log) { log.Disconnect(); });
  refuse([](auto& log) { log.Retire(1); });                // Still queued.
  refuse([](auto& log) { log.Returned(1, "document"); });  // Returned twice.
  refuse([](auto& log) { log.Fail(); });

  BraidDocumentReceiptLog foreign;
  foreign.Open(false);
  foreign.Retire(0);
  foreign.Disconnect();
  assert(foreign.failed() && !foreign.settled());

  BraidDocumentReceiptLog wrong_count;
  wrong_count.Open(true);
  wrong_count.Retire(1);
  wrong_count.Disconnect();
  assert(wrong_count.failed() && !wrong_count.settled());

  BraidDocumentReceiptLog late;
  late.Open(true);
  late.Retire(0);
  late.Produced(1, true);
  late.Disconnect();
  assert(late.failed() && !late.settled());

  BraidDocumentReceiptLog overflow;
  overflow.Open(true);
  for (uint32_t n = 1; n <= overflow.kLimit; ++n) {
    overflow.Produced(n, false);
    overflow.Returned(n, "shadow-element");
  }
  overflow.Produced(overflow.kLimit + 1, true);
  assert(overflow.failed());
}

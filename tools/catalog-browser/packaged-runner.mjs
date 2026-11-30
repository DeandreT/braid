import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  bounded,
  until,
} from "../browser-fixture/native-csp/catalog-test-deadline.mjs";
import {
  ProducerJournalOwner,
  producerCutoffRefusal,
  unownedPromiseJobs,
} from "../browser-fixture/native-csp/producer-journal.mjs";
import {
  assertDriverInstance,
  bindWorkerDriver,
  admittedProduct,
  diagnosticProject,
  nativeProject,
  requireNativeCutoff,
  sandboxLaunchOptions,
} from "./qualify-native-csp.mjs";

function failures(errors, message) {
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, message);
}

async function deadline(work, ms, label) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`deadline: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Both owners have their own deadlines and keep their own result. In
// particular the operator receives shutdown/EOF even if Chrome never replies.
export async function reconcileCatalogOwners(product, browser) {
  const results = await Promise.allSettled(
    [product, browser].filter(Boolean).map(async (owner) => owner.close()),
  );
  failures(
    results.filter((r) => r.status === "rejected").map((r) => r.reason),
    "catalog operator and browser cleanup failed",
  );
}

// Bound the checkpoint *inside* ProducerJournalOwner.close(): if preparation
// expires, a late native reply cannot resume that method and close twice.
class PackagedJournal extends ProducerJournalOwner {
  checkpoint(...args) {
    return bounded(
      super.checkpoint(...args),
      "original catalog root checkpoint",
    );
  }
}

// At this driver pin Chromium normally retries one particular loader error.
// Cancel the original public launch at its restart notification. This
// listener can only veto; it never supplies a browser or a journal fact.
export function vetoLaunchRetry(playwright, controller, profiles) {
  const chromium = playwright._connection.toImpl(playwright.chromium);
  const restart = "<restarting browser due to hitting race condition in glibc>";
  const listener = {
    onCallLog(owner, metadata, _name, message) {
      if (owner !== chromium || metadata.method !== "launch") return;
      // At <launching> the first profile already exists. The unprivileged
      // driver needs a NEW mkdtemp in this parent before every actual exec.
      // Block that allocation independently of asynchronous cancellation.
      // The child has its own writable profile, TMPDIR and artifacts directory.
      if (message.startsWith("<launching> ") || message === restart) {
        try {
          chmodSync(profiles, 0o500);
        } catch (error) {
          controller.abort(error);
        }
      }
      if (message === restart)
        controller.abort(
          Error("catalog native CSP: browser launch retry refused"),
        );
    },
  };
  chromium.instrumentation.addListener(listener, null);
  return () => {
    chromium.instrumentation.removeListener(listener);
    try {
      chmodSync(profiles, 0o700);
    } catch (error) {
      controller.abort(error);
    }
  };
}

// Called on the head authenticated by ProducerJournalOwner.close. Checking
// its contents alone never constitutes driver admission or a native receipt.
export function assertDiagnosticRefusal(
  head,
  empty,
  refused,
  frame,
  disposedPrefix,
) {
  assert.ok(empty > 0 && refused > 0 && empty !== refused && disposedPrefix);
  assert.match(frame, /^[0-9A-F]{32}$/);
  assert.ok(head.journal.startsWith(disposedPrefix));
  assert.equal(head.reason, unownedPromiseJobs);
  assert.equal(head.contextReady, false);
  assert.equal(producerCutoffRefusal(head.journal), unownedPromiseJobs);
  const rows = head.journal
    .trimEnd()
    .split("\n")
    .map((line) => line.split(":").slice(1));
  const fields = (kind) =>
    rows.filter(([name]) => name === kind).map(([, ...parts]) => parts);
  assert.deepEqual(
    fields("enroll"),
    [empty, refused].map((id) => [String(id), "complete-cutoff"]),
  );
  assert.deepEqual(fields("birth"), [[String(refused), "frame", frame, "-"]]);
  assert.deepEqual(fields("script-enrollment-refused"), [
    [frame, unownedPromiseJobs],
  ]);
  assert.deepEqual(fields("refuse"), [[unownedPromiseJobs]]);
  assert.deepEqual(fields("host-gone"), [[frame]]);
  assert.deepEqual(fields("context-gone"), [
    [String(empty)],
    [String(refused)],
  ]);
  for (const phase of ["prepare-context", "verify-context"])
    assert.deepEqual(fields(phase), [[String(empty)]]);
  for (const phase of [
    "bind",
    "open",
    "produce",
    "return",
    "retire",
    "prepare-browser",
  ])
    assert.equal(fields(phase).length, 0);
}

export function preparePackagedBrowser(playwright, options) {
  const binding = bindWorkerDriver(playwright);
  if (
    options.browserName !== "chromium" ||
    options.headless ||
    options.channel ||
    options.connectOptions ||
    process.env.SELENIUM_REMOTE_URL ||
    options.reuseContext ||
    options.retries !== 0 ||
    options.repeatEach !== 1 ||
    options.workers !== 1 ||
    process.env.PW_TEST_REUSE_CONTEXT ||
    Object.keys(options.launchOptions).length
  )
    throw Error(
      "catalog native CSP: local headed Chromium with fresh test contexts required",
    );
  if (nativeProject() !== diagnosticProject) requireNativeCutoff();
  const product = admittedProduct(
    binding.plan,
    process.env.BRAID_CATALOG_OWNER_RELEASE_SHA256,
  );
  if (process.env.BRAID_CHROME !== binding.plan.chrome)
    throw Error(
      "catalog native CSP: journal executable differs from the admitted pair",
    );
  assert.match(
    process.env.DISPLAY ?? "",
    /^:\d+(?:\.0)?$/,
    "isolated local Xvfb display required",
  );
  return new PackagedBrowser(binding, product);
}

// Only preparePackagedBrowser constructs this owner. The ordinary suite keeps
// Playwright's built-in browser/context fixtures when no pair is requested.
class PackagedBrowser {
  #core;
  #plan;
  #product;
  #browser;
  #impl;
  #root;
  #launch;
  #child;
  #exit;
  #reaped = false;
  #journal;
  #directory;
  #failed;
  #opening;
  #launchAbort = new AbortController();
  #ready = false;
  #closing;
  #creatingContext = false;
  #activeContext;
  #enrolledContext;
  #enrolledId;
  #verifiedEmpty;
  #refusedFrame;
  #refusedContext;
  #disposedPrefix;
  #seenContexts = new Set();
  #nativeContexts = new Set();
  #seenTargets = new Set();

  constructor({ plan, core }, product) {
    this.#plan = plan;
    this.#core = core;
    this.#product = product;
  }

  checkProduct(operator, config, manifest, origin) {
    assert.ok(
      operator === this.#product.operator &&
        config === this.#product.config &&
        manifest === this.#product.manifest &&
        origin === this.#product.origin,
      "packaged operator or admitted read origin changed",
    );
  }

  async open(fixtureId) {
    assert.ok(
      !this.#opening && !this.#closing && fixtureId === this.#product.fixtureId,
      "catalog browser is single-use",
    );
    this.#opening = this.#open(this.#product.config).catch((error) => {
      this.#failed ??= error;
      throw error;
    });
    try {
      // The driver also owns its launch timeout and cleans partial launches.
      return await deadline(this.#opening, 30_000, "packaged browser setup");
    } catch (error) {
      this.#failed ??= error;
      this.#launchAbort.abort(error);
      throw error;
    }
  }

  async #open(config) {
    assert.equal(
      process.env.BRAID_CHROME,
      this.#plan.chrome,
      "journal and admitted executable differ",
    );
    const parent = dirname(config);
    assert.equal(await realpath(parent), parent);
    const info = await lstat(parent);
    assert.ok(
      info.isDirectory() &&
        info.uid === process.getuid() &&
        (info.mode & 0o777) === 0o700,
    );
    const dir = (this.#directory = await mkdtemp(
      join(parent, "catalog-native-"),
    ));
    const home = join(dir, "home"),
      temporary = join(dir, "tmp"),
      profiles = join(dir, "profiles"),
      journal = join(dir, "journal");
    for (const path of [home, temporary, profiles, journal])
      await mkdir(path, { mode: 0o700 });
    const options = sandboxLaunchOptions(this.#plan, home, temporary);
    options.env.DISPLAY = process.env.DISPLAY;
    if (process.env.XAUTHORITY) options.env.XAUTHORITY = process.env.XAUTHORITY;
    options.env.BRAID_CSP_PRODUCER_JOURNAL = "1";

    // The driver creates its profile with os.tmpdir(), before exec of the
    // child with its own env. Keep that original profile private as well.
    const previous = process.env.TMPDIR;
    const removeRetryListener = vetoLaunchRetry(
      this.#core,
      this.#launchAbort,
      profiles,
    );
    try {
      if (this.#failed || this.#closing)
        throw Error("catalog browser launch revoked");
      process.env.TMPDIR = profiles;
      this.#browser = await this.#core.chromium.launch({
        ...options,
        headless: false,
        artifactsDir: temporary,
        tracesDir: temporary,
        signal: this.#launchAbort.signal,
      });
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      removeRetryListener();
    }
    const browser = this.#browser;
    assert.ok(
      browser._connection === this.#core._connection,
      "browser is not owned by the admitted driver connection",
    );
    this.#impl = this.#core._connection.toImpl(browser);
    this.#launch = this.#impl.options.browserProcess;
    const child = (this.#child = this.#launch.process);
    assert.ok(child?.pid > 0, "original browser child unavailable");
    this.#exit = new Promise((done) =>
      child.once("close", (code, signal) => {
        this.#reaped = true;
        done([code, signal]);
      }),
    );
    assert.ok(
      child.exitCode === null && child.signalCode === null,
      "original browser child already exited",
    );
    assertDriverInstance(
      this.#plan,
      this.#core,
      this.#plan.driverEntry,
      browser.browserType()._playwright,
      browser.browserType(),
    );
    this.#launchAbort.signal.throwIfAborted();
    assert.equal(
      typeof this.#launch.readCloseDisposition,
      "function",
      "patched launch-owned close reader required",
    );
    assert.equal(this.#impl.options.customExecutablePath, this.#plan.chrome);
    assert.equal(
      dirname(await realpath(this.#impl._userDataDirForTest)),
      profiles,
      "driver did not create the original profile in its private launch directory",
    );
    assert.equal(await realpath(`/proc/${child.pid}/exe`), this.#plan.chrome);
    assert.equal(
      this.#impl.options.originalLaunchOptions.chromiumSandbox,
      true,
    );
    assert.equal(this.#impl.options.headful, true);
    assert.equal(browser.version(), "157.0.8090.0");
    this.#root = this.#impl._connection.rootSession;
    this.#original();
    this.#journal = new PackagedJournal(browser, journal);
    await bounded(this.#journal.begin(), "begin original catalog root journal");
    this.#original();
    browser.on("context", (context) => {
      if (!this.#creatingContext || this.#activeContext) {
        this.#failed ??= Error(
          "catalog context created outside its test fixture",
        );
        return;
      }
      this.#activeContext = context;
      context.on("page", (page) => {
        try {
          const target = this.#pageTarget(context, page);
          assert.ok(!this.#seenTargets.has(target), "catalog target reused");
          this.#seenTargets.add(target);
        } catch (error) {
          this.#failed ??= error;
        }
      });
    });
    this.#ready = true;
    return browser;
  }

  #original(finishing = false) {
    if (!finishing && this.#failed) throw this.#failed;
    assert.ok(
      (finishing || !this.#closing) && this.#browser.isConnected(),
      "catalog browser is no longer available",
    );
    assert.ok(
      this.#impl === this.#core._connection.toImpl(this.#browser) &&
        this.#impl._connection.rootSession === this.#root &&
        this.#impl._session === this.#root &&
        this.#root._sessionId === "" &&
        this.#impl.options.browserProcess === this.#launch &&
        this.#launch.process === this.#child,
      "catalog driver root or launch-owned child changed",
    );
  }

  async withContext(browser, createContext, use) {
    let allocation,
      context,
      ordinaryClose,
      nativeId,
      prepared = false;
    const errors = [];
    try {
      this.#original();
      assert.ok(
        this.#nativeContexts.size < 2 && !this.#refusedFrame,
        "diagnostic cannot reuse an original after refusal",
      );
      assert.ok(browser === this.#browser, "test selected a different browser");
      assert.ok(
        !this.#activeContext && !browser.contexts().length,
        "previous catalog test context still live",
      );
      assert.deepEqual(
        await bounded(this.#journal.contexts(), "original context roster"),
        [],
      );
      this.#creatingContext = true;
      try {
        // Playwright's own per-test factory applies normal context options,
        // tracks partial setup, and provides its one-shot ordinary close.
        allocation = createContext();
        ({ context, close: ordinaryClose } = await bounded(
          allocation,
          "create fresh catalog test context",
        ));
      } finally {
        this.#creatingContext = false;
      }
      this.#original();
      assert.ok(
        this.#activeContext === context &&
          context.browser() === browser &&
          context._connection === this.#core._connection &&
          !context._forReuse &&
          !context.pages().length,
        "catalog fixture did not create a fresh context on its original browser",
      );
      const impl = this.#core._connection.toImpl(context);
      const id = impl._browserContextId;
      assert.ok(
        impl._browser === this.#impl && this.#impl._contexts.get(id) === impl,
        "driver context does not belong to original native browser",
      );
      assert.ok(
        typeof id === "string" && id && !this.#seenContexts.has(id),
        "missing or reused native context",
      );
      this.#seenContexts.add(id);
      assert.deepEqual(
        await bounded(this.#journal.contexts(), "created context roster"),
        [id],
      );
      nativeId = await bounded(
        this.#journal.enroll(id),
        "enroll original context before its first page",
      );
      this.#original();
      assert.ok(
        !this.#nativeContexts.has(nativeId),
        "catalog journal context reused",
      );
      this.#nativeContexts.add(nativeId);
      this.#enrolledContext = context;
      this.#enrolledId = nativeId;
      await use(context);
    } catch (error) {
      errors.push(error);
    } finally {
      if (allocation && !ordinaryClose) {
        const announced = this.#activeContext;
        try {
          // Join the factory's idempotent close even if it returns after this
          // timeout. Only a rejected allocation has no factory-owned close.
          await bounded(
            allocation.then(
              ({ close }) => close(),
              () =>
                announced?.close({ reason: "Catalog context setup refused" }),
            ),
            "partial catalog context cleanup",
          );
        } catch (error) {
          errors.push(error);
        }
      }
      if (nativeId) {
        try {
          this.#original();
          assert.ok(
            !context.isClosed(),
            "catalog test context disposed before preparation",
          );
          const expected =
            nativeId === this.#refusedContext ? unownedPromiseJobs : "";
          await this.#journal.checkpoint("prepare-context", nativeId, expected);
          prepared = true;
        } catch (error) {
          errors.push(error);
        }
      }
      if (context) {
        try {
          await bounded(ordinaryClose(), "ordinary catalog context close");
          assert.equal(
            browser.contexts().length,
            0,
            "catalog test left a live browser context",
          );
          assert.deepEqual(
            await bounded(this.#journal.contexts(), "retired context roster"),
            [],
          );
          if (prepared) {
            this.#original();
            if (nativeId === this.#refusedContext) {
              const gone = await until(
                () => this.#journal.read(),
                (head) => {
                  assert.equal(head.reason, unownedPromiseJobs);
                  return (
                    head.journal.includes(
                      `:host-gone:${this.#refusedFrame}\n`,
                    ) && head.journal.includes(`:context-gone:${nativeId}\n`)
                  );
                },
                "disposal of the originally refused page and context",
              );
              await this.#journal.checkpoint(
                "verify-context",
                nativeId,
                unownedPromiseJobs,
              );
              this.#disposedPrefix = gone.journal;
            } else {
              await until(
                () => this.#journal.read(),
                (head) => {
                  assert.equal(head.reason, "");
                  return head.contextReady;
                },
                "original empty context retirement",
              );
              await this.#journal.checkpoint("verify-context", nativeId);
              assert.ok(!this.#verifiedEmpty && !this.#seenTargets.size);
              this.#verifiedEmpty = nativeId;
            }
          }
        } catch (error) {
          errors.push(error);
        }
      }
      this.#activeContext = undefined;
      this.#enrolledContext = undefined;
      this.#enrolledId = undefined;
      this.#failed ??= errors[0];
    }
    if (this.#failed && !errors.includes(this.#failed))
      errors.push(this.#failed);
    failures(errors, "catalog test and original context teardown failed");
  }

  async assertPage(context, page) {
    try {
      const target = this.#pageTarget(context, page);
      assert.ok(
        this.#verifiedEmpty &&
          this.#seenTargets.size === 1 &&
          this.#seenTargets.has(target),
        "catalog page not observed on original context",
      );
      const frame = this.#core._connection.toImpl(page.mainFrame());
      assert.ok(frame === this.#core._connection.toImpl(page).mainFrame());
      this.#refusedFrame = await bounded(
        this.#journal.frameIdentity(this.#enrolledId, target, frame._id, {
          refusedScript: true,
        }),
        "authenticated original page's denied script enrollment",
      );
      this.#refusedContext = this.#enrolledId;
      this.#original();
    } catch (error) {
      this.#failed ??= error;
      throw error;
    }
  }

  #pageTarget(context, page) {
    this.#original();
    assert.ok(
      context === this.#activeContext &&
        context === this.#enrolledContext &&
        page.context() === context &&
        page._connection === this.#core._connection,
      "page not owned by the original enrolled catalog context",
    );
    const impl = this.#core._connection.toImpl(page);
    assert.ok(
      impl.browserContext === this.#core._connection.toImpl(context),
      "page belongs to a different native context",
    );
    const target = impl.delegate._targetId;
    assert.ok(target && this.#impl._crPages.get(target)?._page === impl);
    return target;
  }

  close() {
    if (this.#opening && !this.#ready) {
      this.#failed ??= Error("catalog browser setup interrupted by teardown");
      this.#launchAbort.abort(this.#failed);
    }
    return (this.#closing ??= deadline(
      this.#finish(),
      45_000,
      "packaged browser reconciliation",
    ));
  }

  async #finish() {
    // Even on an owner timeout, keep the finalizer attached to the original
    // launch. A late result must be reaped, never installed in another test.
    if (!this.#browser) {
      try {
        await this.#opening;
      } catch {
        /* setup failure retained below */
      }
    }
    const errors = [];
    if (this.#failed) errors.push(this.#failed);
    if (this.#browser) {
      if (this.#journal) {
        try {
          if (errors.length) {
            // Preserve a genuine native veto when available. The original
            // error still fails the test, even with correctly observed EOF.
            this.#original(true);
            const head = await bounded(
              this.#journal.read(),
              "original refusal",
            );
            const veto = head.reason || producerCutoffRefusal(head.journal);
            if (veto)
              await this.#journal.close(veto, (end) => {
                assert.ok(end.journal.startsWith(head.journal));
                assert.equal(
                  end.reason || producerCutoffRefusal(end.journal),
                  veto,
                );
              });
          } else {
            this.#original(true);
            assert.ok(
              !this.#activeContext &&
                this.#nativeContexts.size === 2 &&
                this.#seenTargets.size === 1 &&
                this.#verifiedEmpty &&
                this.#refusedContext !== this.#verifiedEmpty &&
                this.#disposedPrefix,
              "diagnostic requires both original test context fences and the page's native refusal",
            );
            assert.equal(
              this.#browser.contexts().length,
              0,
              "catalog browser retained a test context",
            );
            assert.deepEqual(
              await bounded(
                this.#journal.contexts(),
                "final original context roster",
              ),
              [],
            );
            // There is intentionally no clean prepare-browser in this owner.
            // The real signed request must be refused; exactly one ordinary
            // close of this child must then reach clean EOF with NO signature.
            await this.#journal.close(unownedPromiseJobs, (head) =>
              assertDiagnosticRefusal(
                head,
                this.#verifiedEmpty,
                this.#refusedContext,
                this.#refusedFrame,
                this.#disposedPrefix,
              ),
            );
          }
        } catch (error) {
          errors.push(error);
        }
      }
      if (!this.#journal?.closing) {
        try {
          await bounded(
            this.#browser.close(),
            "ordinary browser cleanup after refusal",
          );
        } catch (error) {
          errors.push(error);
        }
      }
      if (this.#exit) {
        try {
          const exit = await bounded(
            this.#exit,
            "original catalog child and stdio",
          );
          assert.deepEqual(exit, [0, null]);
        } catch (error) {
          errors.push(error);
          const child = this.#child;
          if (
            this.#launch.process === child &&
            child.exitCode === null &&
            child.signalCode === null
          ) {
            try {
              // Cleanup only. A forced exit can never earn a retirement receipt.
              await bounded(
                this.#launch.kill(),
                "reap stalled original browser",
              );
              await bounded(this.#exit, "forced browser exit and stdio");
            } catch (killError) {
              errors.push(killError);
            }
          }
        }
      }
    }
    // The exclusive journal (including a partial one) stays with the operator
    // evidence. Do not remove files from a possibly still-running child.
    if (this.#directory && (!this.#browser || this.#reaped)) {
      for (const name of ["home", "tmp", "profiles"]) {
        try {
          await rm(join(this.#directory, name), {
            recursive: true,
            force: true,
          });
        } catch (error) {
          errors.push(error);
        }
      }
    }
    if (this.#failed && !errors.includes(this.#failed))
      errors.push(this.#failed);
    failures(errors, "catalog browser admission and teardown failed");
  }
}

import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupOrder, readOpenRuns, RecoveryLedger, retainedRuns } from "@rlm/infra";
import { runWithCleanup } from "./lifecycle";

const ledgerFor = (runId = "run-1") => {
  const file = join(mkdtempSync(join(tmpdir(), "rlm-life-")), "ledger.jsonl");
  return { file, ledger: new RecoveryLedger(file, runId, "demo") };
};

/** A create that records what it made, exactly as the real one must. */
const creating = (ledger: RecoveryLedger) => {
  ledger.append("Account", "001A");
  ledger.append("Quote", "0Q0B");
  return Promise.resolve({ account: "001A", quote: "0Q0B" });
};

test("lifecycle — happy path: test runs, cleanup runs, the trail is dropped", async () => {
  const { file, ledger } = ledgerFor();
  const deleted: string[] = [];

  const out = await runWithCleanup({
    ledger,
    create: creating,
    test: async () => "verdict",
    cleanup: async (r) => {
      if (r) deleted.push(r.quote, r.account);
    },
    shouldCleanup: () => true,
  });

  assert.equal(out.result, "verdict");
  assert.equal(out.cleanedUp, true);
  assert.equal(out.retained, false);
  assert.deepEqual(deleted, ["0Q0B", "001A"], "children before parents");
  assert.deepEqual([...readOpenRuns(file).keys()], [], "a clean run leaves nothing to sweep");
});

// Invariant 3: the test's error is what someone needs to see. A cleanup error recorded beside it,
// never instead of it.
test("lifecycle — a test failure still triggers cleanup, and IS the error that surfaces", async () => {
  const { file, ledger } = ledgerFor();
  let cleaned = false;

  await assert.rejects(
    () =>
      runWithCleanup({
        ledger,
        create: creating,
        test: async () => {
          throw new Error("the assertion that matters");
        },
        cleanup: async () => {
          cleaned = true;
        },
        shouldCleanup: () => true,
      }),
    /the assertion that matters/,
  );
  assert.equal(cleaned, true, "cleanup runs on the failure path too");
  assert.deepEqual([...readOpenRuns(file).keys()], [], "cleanup succeeded, so the trail is dropped");
});

test("lifecycle — a cleanup error never masks the test error", async () => {
  const { ledger } = ledgerFor();
  await assert.rejects(
    () =>
      runWithCleanup({
        ledger,
        create: creating,
        test: async () => {
          throw new Error("the real failure");
        },
        cleanup: async () => {
          throw new Error("cleanup also broke");
        },
        shouldCleanup: () => true,
      }),
    /the real failure/,
  );
});

// Invariant 4. Records may still be in the org; dropping their lines would make them permanent
// untracked orphans that no sweep could find.
test("lifecycle — a failed cleanup KEEPS the trail and reports the error", async () => {
  const { file, ledger } = ledgerFor();

  const out = await runWithCleanup({
    ledger,
    create: creating,
    test: async () => "ok",
    cleanup: async () => {
      throw new Error("DELETE refused");
    },
    shouldCleanup: () => true,
  });

  assert.equal(out.cleanedUp, false);
  assert.match(out.cleanupError!, /DELETE refused/);
  assert.equal(readOpenRuns(file).get("run-1")!.length, 2, "the sweep can still find both records");
});

// THE HOLE IN THE PRIOR ART. Skipping cleanup is a decision; erasing the trail of what was kept is
// not part of that decision. There the finalize still ran and the kept records became untracked.
test("lifecycle — cleanup skipped on purpose RETAINS the trail instead of finalising it", async () => {
  const { file, ledger } = ledgerFor();
  let cleanupCalled = false;

  const out = await runWithCleanup({
    ledger,
    create: creating,
    test: async () => "ok",
    cleanup: async () => {
      cleanupCalled = true;
    },
    shouldCleanup: () => false,
    retainReason: "--no-cleanup: inspecting the quote by hand",
  });

  assert.equal(cleanupCalled, false);
  assert.equal(out.retained, true);
  assert.equal(out.cleanedUp, false);

  // The sweep must NOT see it — deliberate leftovers are not crash debris.
  assert.deepEqual([...readOpenRuns(file).keys()], []);
  // But it is listed, with its reason, and still precisely removable later.
  assert.match(retainedRuns(file).get("run-1")!, /inspecting the quote by hand/);
  assert.deepEqual(
    cleanupOrder(file, "run-1").map((r) => r.sobject),
    ["Quote", "Account"],
  );
});

test("lifecycle — retaining without a stated reason still records one, rather than nothing", async () => {
  const { file, ledger } = ledgerFor();
  await runWithCleanup({
    ledger,
    create: creating,
    test: async () => "ok",
    cleanup: async () => {},
    shouldCleanup: () => false,
  });
  assert.match(retainedRuns(file).get("run-1")!, /no reason stated/);
});

// Invariant 1: a create failure is NOT cleaned up. Its error propagates, nothing is deleted and the ledger
// is NOT finalised — the trail stays for a person's `npm run cleanup --run <id>`.
test("lifecycle — a create failure is not cleaned up: its own error surfaces and the ledger is not finalised", async () => {
  const { file, ledger } = ledgerFor();
  let cleanupCalls = 0;
  let testCalls = 0;
  let settled = 0;
  await assert.rejects(
    () =>
      runWithCleanup({
        ledger,
        create: async (l) => {
          l.append("Account", "001A");
          throw new Error("Quote creation refused");
        },
        test: async () => {
          testCalls++;
          return "never";
        },
        cleanup: async () => {
          cleanupCalls++;
        },
        shouldCleanup: () => true,
        onCleanupSettled: () => {
          settled++;
        },
      }),
    /Quote creation refused/,
    "the create's error comes out",
  );
  assert.equal(cleanupCalls, 0, "cleanup was not called");
  assert.equal(testCalls, 0, "and neither was the test");
  assert.equal(settled, 0, "no cleanup outcome is reported: none happened");
  const open = readOpenRuns(file).get("run-1")!;
  assert.equal(open.length, 1, "the ledger was not finalised: the trail stays");
  assert.equal(open[0]!.id, "001A", "the Account it did create is recoverable");
  assert.equal(retainedRuns(file).size, 0, "and not mistaken for a deliberate leftover");
});

test("lifecycle — a create failure with shouldCleanup false does not retain either: the trail is simply left open", async () => {
  const { file, ledger } = ledgerFor();
  let cleanupCalls = 0;
  await assert.rejects(
    () =>
      runWithCleanup({
        ledger,
        create: async (l) => {
          l.append("Account", "001A");
          throw new Error("Quote creation refused");
        },
        test: async () => "never",
        cleanup: async () => {
          cleanupCalls++;
        },
        shouldCleanup: () => false,
      }),
    /Quote creation refused/,
  );
  assert.equal(cleanupCalls, 0);
  assert.equal(readOpenRuns(file).get("run-1")!.length, 1);
  assert.equal(retainedRuns(file).size, 0);
});

// The marker must outlive the data ONLY while the data exists. Measured: `cleanup` listed two
// runs as "kept on purpose" after deleting their records, so the operator's view of what was
// outstanding stayed permanently wrong.
test("lifecycle — an explicit cleanup may finalise a retained run, a `finally` may not", async () => {
  const { file, ledger } = ledgerFor("run-kept");
  await runWithCleanup({
    ledger,
    create: creating,
    test: async () => "ok",
    cleanup: async () => {},
    shouldCleanup: () => false,
    retainReason: "--keep",
  });
  assert.equal(retainedRuns(file).size, 1, "kept, and listed");

  // What a `finally` does: declines, because it cannot know the records are gone.
  ledger.finalize();
  assert.equal(retainedRuns(file).size, 1, "still listed — the trail protects the data");

  // What an explicit cleanup does, AFTER deleting them itself.
  ledger.finalize({ evenIfRetained: true });
  assert.equal(retainedRuns(file).size, 0, "the marker goes with the data");
  assert.deepEqual([...readOpenRuns(file).keys()], []);
});

// A FAILED run's cleanup error used to vanish — the test's error is rethrown, and the outcome that carried
// `cleanupError` never reached the caller. The hook reports it on that path too.
test("lifecycle — onCleanupSettled reports a cleanup failure even when the TEST's error is what is thrown", async () => {
  const { ledger } = ledgerFor();
  let settled: { cleanedUp: boolean; retained: boolean; cleanupError?: string } | undefined;
  await assert.rejects(
    () =>
      runWithCleanup({
        ledger,
        create: async () => ({}),
        test: async () => {
          throw new Error("a check failed");
        },
        cleanup: async () => {
          throw new Error("the org refused the delete");
        },
        shouldCleanup: () => true,
        onCleanupSettled: (s) => {
          settled = s;
        },
      }),
    /a check failed/,
  );
  assert.deepEqual(settled, { cleanedUp: false, retained: false, cleanupError: "the org refused the delete" });
});

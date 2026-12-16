import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";
import { engagementPaths, type ProbeFile } from "@rlm/contracts";
import { advanceCurrent, CAPTURE_SCHEMA_VERSION, checkIntegrity, type CaptureInput, fingerprintOf, listCaptures, scopeFallbackLine, scopeFallbackOf, type SymlinkFn, writeCapture } from "./index";
import { readCapture, readCaptureAutomation, resolveCaptureId } from "./read";

/**
 * What `current` must satisfy on EVERY platform: the reader resolves it to the capture id.
 *
 * Asserted through `resolveCaptureId` rather than `readlinkSync` because the two mechanisms give
 * different targets — a POSIX symlink is relative, a Windows junction is absolute — and the contract
 * is the resolved id, not the link's contents. A test pinned to the mechanism would fail on Windows
 * for a `current` that works perfectly.
 */
function assertCurrentResolves(inp: CaptureInput): void {
  const link = inp.paths.currentLink(inp.org);
  assert.equal(basename(readlinkSync(link)), inp.captureId, "the link resolves to the capture id");
  assert.equal(resolveCaptureId(inp.paths, inp.org), inp.captureId, "and the reader agrees");
  // `current` must be usable as a PATH, not just as a name — this is how every later phase reads.
  assert.ok(existsSync(join(link, "catalog.json")), "current is traversable");
}

const root = () => mkdtempSync(join(tmpdir(), "rlm-capture-"));

const probeOf = (states: Record<string, [string, number | null]>): ProbeFile =>
  ({
    axes: Object.fromEntries(
      Object.entries(states).map(([axis, [state, rowCount]]) => [
        axis,
        { object: `Obj_${axis}`, state, rowCount },
      ]),
    ),
    probeOnly: {},
  }) as unknown as ProbeFile;

function input(over: Partial<CaptureInput> = {}): CaptureInput {
  const paths = engagementPaths(over.paths ? "" : root());
  return {
    paths: over.paths ?? paths,
    org: "demo",
    captureId: "20260728-120000-abc123",
    capturedAt: "2026-07-28T12:00:00.000Z",
    release: "67.0",
    toolVersion: "0.1.0",
    probe: probeOf({ products: ["LIVE", 2], catalogs: ["EMPTY", 0] }),
    fields: { objects: {}, unresolvedPaths: {}, uncomparedLookups: {} },
    scope: {
      strategy: "all",
      productCount: 2,
      pbeCount: 0,
      truncated: false,
      coversAllProducts: true,
    },
    catalog: {
      products: [
        { key: "A", Id: "01t1", ProductCode: "A" },
        { key: "B", Id: "01t2", ProductCode: "B" },
      ],
      catalogs: [],
    },
    identity: {
      index: { "01t1": { axis: "products", object: "Product2", key: "A" } },
      health: {
        products: { rows: 2, fallbacks: 0, collisions: 0, collidingKeys: [] },
        catalogs: { rows: 0, fallbacks: 0, collisions: 0, collidingKeys: [] },
      },
    },
    context: { pricebookIds: [], sellingModelIds: [], currencies: [] },
    ...over,
  };
}

const read = (dir: string, name: string) => JSON.parse(readFileSync(join(dir, name), "utf-8"));

test("writeCapture — writes every contract file and advances current to it", () => {
  const inp = input();
  const written = writeCapture(inp);

  assert.deepEqual(written.files.sort(), [
    "catalog.json",
    "fields.json",
    "identity.json",
    "index.json",
    "meta.json",
    "probe.json",
    "scope.json",
  ]);
  assert.deepEqual(written.integrity, []);

  assertCurrentResolves(inp);
  assert.equal(read(written.dir, "meta.json").schemaVersion, CAPTURE_SCHEMA_VERSION);

  // The relative target is a real property — it keeps the artifacts tree movable between machines —
  // but it is only available where an unprivileged symlink is. On Windows the fallback is a junction,
  // which the platform allows only with an absolute target. So the contract is asserted for everyone
  // above; this asserts the nicer mechanism where it exists.
  if (process.platform !== "win32") {
    assert.equal(
      readlinkSync(inp.paths.currentLink("demo")),
      inp.captureId,
      "relative target keeps the tree movable",
    );
  }
});

test("writeCapture — the automation part is its own file, and meta says it is not compared", () => {
  const automation = { objects: ["Quote"], validationRules: [], flows: [], triggers: [], approvalProcesses: [], unreadable: {} };
  const inp = input({ automation });
  const written = writeCapture(inp);
  assert.ok(written.files.includes("automation.json"));
  assert.deepEqual(readCaptureAutomation(inp.paths, inp.org), automation);
  assert.equal(read(written.dir, "meta.json").parts.automation, "captured — not compared");

  // A capture without it — older, or skipped — reads as null, and its meta says why.
  const other = input({ captureId: "20260728-130000-abc123", automationSkipped: "--no-automation" });
  writeCapture(other);
  assert.equal(readCaptureAutomation(other.paths, other.org, other.captureId), null);
  assert.equal(read(other.paths.captureDir(other.org, other.captureId), "meta.json").parts.automation, "skipped — --no-automation");
  // And the capture itself still loads in full without the file.
  assert.equal(readCapture(other.paths, other.org, other.captureId).captureId, other.captureId);
});

// Re-running discovery makes a NEW capture. Editing one in place would break every baseline
// whose `fromCapture` claims to point at what was frozen.
// A scope chain that fell through to its sample used to be one indented line among many; the capture's
// summary carries it now, and the command ends on it in capitals.
test("writeCapture — a scope that fell back is a top-level entry of meta.json; one that did not, none", () => {
  const fellBack = input({
    scope: {
      strategy: "sample",
      productCount: 2,
      pbeCount: 0,
      truncated: false,
      coversAllProducts: false,
      fellThrough: { catalog: 'axis "categoryProducts" is EMPTY on this org' },
    },
  });
  const meta = read(writeCapture(fellBack).dir, "meta.json");
  assert.deepEqual(meta.scopeFallback, {
    used: "sample",
    fellThrough: { catalog: 'axis "categoryProducts" is EMPTY on this org' },
    sample: true,
  });
  assert.equal(
    scopeFallbackLine(meta.scopeFallback),
    'SCOPE FELL BACK TO THE SAMPLE: "CATALOG" YIELDED NOTHING — THIS CAPTURE COVERS A SAMPLE OF PRODUCTS, NOT THE CATALOG',
  );
  assert.equal(read(writeCapture(input()).dir, "meta.json").scopeFallback, undefined);
});

test("scopeFallbackOf — any later strategy is a fallback; only the sample is called a sample", () => {
  const scope = { strategy: "pricebook" as const, productCount: 1, pbeCount: 1, truncated: false, coversAllProducts: false };
  assert.equal(scopeFallbackOf(scope), undefined);
  const fb = scopeFallbackOf({ ...scope, fellThrough: { catalog: "yielded no products" } })!;
  assert.equal(fb.sample, false);
  assert.match(scopeFallbackLine(fb), /^SCOPE FELL BACK: "CATALOG" YIELDED NOTHING — "PRICEBOOK" WAS USED INSTEAD$/);
});

test("writeCapture — refuses to overwrite: a capture is immutable", () => {
  const inp = input();
  writeCapture(inp);
  assert.throws(() => writeCapture(inp), /captures are immutable/);
});

test("writeCapture — an absent axis and an empty one stay different in catalog.json", () => {
  const written = writeCapture(input());
  const catalog = read(written.dir, "catalog.json");
  assert.deepEqual(catalog.rows.catalogs, [], "EMPTY: we looked and there was nothing");
  assert.equal("adjustmentMatrices" in catalog.rows, false, "ABSENT: no entry at all");
});

test("writeCapture — a recorded gap travels with the catalog it is a gap in", () => {
  const written = writeCapture(
    input({
      probe: probeOf({ products: ["LIVE", 2] }),
      catalog: {},
      identity: { index: {}, health: {} },
      gaps: { products: "MALFORMED_QUERY: something is off" },
    }),
  );
  assert.match(read(written.dir, "catalog.json").gaps.products, /MALFORMED_QUERY/);
  assert.deepEqual(written.integrity, [], "a LIVE axis with a recorded gap is not a contradiction");
});

// A capture that contradicts itself must not silently become the one every later phase reads.
// The files are still written: they are the evidence, and suppressing them loses it.
test("writeCapture — integrity problems block current, but never the write", () => {
  const inp = input({
    probe: probeOf({ products: ["LIVE", 2] }),
    catalog: {}, // LIVE, no rows, no gap → a contradiction
    identity: { index: {}, health: {} },
  });
  const written = writeCapture(inp);

  assert.equal(written.integrity.length, 1);
  assert.match(written.integrity[0]!, /probed LIVE but no rows and no recorded gap/);
  assert.ok(existsSync(join(written.dir, "catalog.json")), "evidence is kept");
  assert.equal(existsSync(inp.paths.currentLink("demo")), false, "nothing points at it");
});

test("writeCapture — an explicit override advances current despite the problems", () => {
  const inp = input({
    probe: probeOf({ products: ["LIVE", 2] }),
    catalog: {},
    identity: { index: {}, health: {} },
  });
  writeCapture(inp, { allowIntegrityProblems: true });
  assert.equal(resolveCaptureId(inp.paths, inp.org), inp.captureId);
});

// ── `current` resolves whichever mechanism created it ──
//
// Windows without Developer Mode refuses an unprivileged symlink (EPERM), so `advanceCurrent` falls
// back to a junction — which the platform allows only with an ABSOLUTE target. The risk is entirely in
// the reader: written for a relative target, it would have to keep working for an absolute one, or
// `discover` would succeed on Windows and every later phase would fail to name a capture.
//
// Exercised on every platform by writing the absolute form directly. The `"junction"` type argument is
// ignored off Windows, so this is a real symlink there — and the property under test is the ABSOLUTE
// TARGET, not the link type.
test("resolveCaptureId — an absolute target resolves too, which is what the Windows junction produces", () => {
  const inp = input();
  writeCapture(inp);

  const link = inp.paths.currentLink(inp.org);
  rmSync(link, { force: true, recursive: true });
  symlinkSync(resolve(inp.paths.captureDir(inp.org, inp.captureId)), link, "junction");

  assert.notEqual(readlinkSync(link), inp.captureId, "the target really is absolute, not relative");
  assert.equal(resolveCaptureId(inp.paths, inp.org), inp.captureId, "and the id still resolves");
  assert.ok(existsSync(join(link, "catalog.json")), "and it is still traversable");
});

// ── The fallback itself, FORCED rather than waited for ──
//
// The test above proves the READER accepts an absolute target. This one proves the WRITER produces one
// when the platform refuses a symlink, and it exists because that branch is unreachable otherwise.
// Measured: no platform a test runs on takes it. macOS and Linux permit the symlink, and so does
// `windows-latest`, whose default user is an administrator and succeeds at the first attempt. So CI
// claiming "the junction path runs for real on Windows" was claiming a branch that never once ran.
//
// BOTH calls are asserted, IN ORDER. Asserting only the junction would let a future edit go
// junction-first and stay green — and the relative target is the property that keeps an artifacts tree
// movable between machines and checkouts, which is why it stays the first attempt.
test("advanceCurrent — a refused symlink falls back to an absolute junction, relative attempted first", () => {
  const inp = input();
  writeCapture(inp, { advance: false });

  const calls: Array<{ target: string; path: string; type?: "dir" | "file" | "junction" | null }> = [];
  const symlink: SymlinkFn = (target, path, type) => {
    calls.push({ target, path, ...(type !== undefined ? { type } : {}) });
    if (calls.length === 1) {
      // The exact refusal Windows gives an unprivileged process without Developer Mode.
      const e = new Error("operation not permitted") as NodeJS.ErrnoException;
      e.code = "EPERM";
      throw e;
    }
    symlinkSync(target, path, type ?? undefined);
  };

  advanceCurrent(inp.paths, inp.org, inp.captureId, symlink);

  assert.equal(calls.length, 2, "the relative attempt happened, and then the fallback");
  assert.equal(calls[0]!.target, inp.captureId, "the FIRST attempt is relative — the movable form");
  assert.equal(calls[0]!.type, undefined, "and asks for no link type");
  assert.equal(
    calls[1]!.target,
    resolve(inp.paths.captureDir(inp.org, inp.captureId)),
    "the fallback target is ABSOLUTE, the only form a junction accepts",
  );
  assert.equal(calls[1]!.type, "junction", "and it asks for a junction by name");
  // The point of the whole mechanism: whichever one created it, the reader resolves the same id.
  assertCurrentResolves(inp);
});

// ── The swap's own fallback, forced the same way ──
//
// `rename` onto an existing name is atomic on POSIX and REFUSED on Windows: CI measured `EPERM:
// operation not permitted, rename '…current.swap' -> '…current'` inside `writeCapture`, which is the
// `npm run discover` path. So the swap falls back to remove-then-rename — and that branch is
// unreachable on the platform this is developed on, exactly like the junction fallback above.
//
// Asserted as a SEQUENCE: the atomic attempt happens first and is not skipped, the old link is gone
// afterwards, and `current` resolves. An implementation that removed the link unconditionally would pass a
// weaker test while giving up atomicity everywhere for a Windows-only problem.
test("advanceCurrent — a refused rename falls back to remove-then-rename, atomic attempt first", () => {
  const inp = input();
  writeCapture(inp);
  const link = inp.paths.currentLink(inp.org);
  assert.ok(existsSync(link), "there is an existing `current` for the swap to land on");

  // `destExisted` is the observable that matters, and finding that out cost a mutation: asserting only
  // "two calls happened" passed even against an implementation that removed the link FIRST and then
  // renamed twice. What distinguishes atomic-first from remove-first is whether the destination was still
  // live when the first attempt was made — nothing about the call count can see that.
  const calls: Array<{ from: string; to: string; destExisted: boolean }> = [];
  const rename: (from: string, to: string) => void = (from, to) => {
    calls.push({ from, to, destExisted: existsSync(to) });
    if (calls.length === 1) {
      // What Windows answers when the destination is an existing junction.
      const e = new Error("operation not permitted") as NodeJS.ErrnoException;
      e.code = "EPERM";
      throw e;
    }
    renameSync(from, to);
  };

  const second = "20260804-090000-def456";
  advanceCurrent(inp.paths, inp.org, second, symlinkSync, rename);

  assert.equal(calls.length, 2, "the atomic rename was attempted, and then the fallback");
  assert.equal(calls[0]!.to, link, "the first attempt targeted `current` directly");
  assert.equal(
    calls[0]!.destExisted,
    true,
    "the atomic attempt was made onto the LIVE link — atomicity is not given up before it is refused",
  );
  assert.equal(calls[1]!.destExisted, false, "and only then did the fallback rename into the gap");
  assert.equal(calls[1]!.from, calls[0]!.from, "the fallback retries the SAME swap, not a different one");
  assert.equal(basename(readlinkSync(link)), second, "and `current` now points at the new capture");
});

// The other half of the same branch, and it was equally unreachable. "Only the privilege refusals fall
// back" is a claim about what does NOT get swallowed: a missing parent or a name collision is a real
// failure, and turning it into a junction attempt would leave `current` silently unadvanced.
test("advanceCurrent — a refusal that is NOT a privilege error propagates instead of falling back", () => {
  const inp = input();
  writeCapture(inp, { advance: false });

  let attempts = 0;
  const symlink: SymlinkFn = () => {
    attempts++;
    const e = new Error("no such file or directory") as NodeJS.ErrnoException;
    e.code = "ENOENT";
    throw e;
  };

  assert.throws(
    () => advanceCurrent(inp.paths, inp.org, inp.captureId, symlink),
    /ENOENT|no such file/,
    "the real failure reaches the caller",
  );
  assert.equal(attempts, 1, "and no junction was attempted behind it");
  assert.equal(existsSync(inp.paths.currentLink(inp.org)), false, "current was not advanced");
});

// ── checkIntegrity — every case is a contradiction that would otherwise look like a change ──

test("checkIntegrity — rows for an axis the probe called ABSENT means the two disagree", () => {
  const problems = checkIntegrity(
    input({
      probe: probeOf({ adjustmentMatrices: ["ABSENT", null] }),
      catalog: { adjustmentMatrices: [{ key: "X" }] },
      identity: { index: {}, health: {} },
    }),
  );
  assert.ok(problems.some((p) => /probed ABSENT yet rows were captured/.test(p)));
});

test("checkIntegrity — reading fewer rows than the probe counted, unscoped, is lost data", () => {
  const problems = checkIntegrity(
    input({
      probe: probeOf({ products: ["LIVE", 5] }),
      catalog: { products: [{ key: "A" }] },
      identity: { index: {}, health: { products: { rows: 1, fallbacks: 0, collisions: 0, collidingKeys: [] } } },
    }),
  );
  assert.ok(problems.some((p) => /read 1 of 5 rows with an unscoped capture/.test(p)));
});

test("checkIntegrity — a scoped capture reading fewer rows is expected, not a problem", () => {
  const problems = checkIntegrity(
    input({
      probe: probeOf({ products: ["LIVE", 5] }),
      scope: { strategy: "explicit", productCount: 1, pbeCount: 0, truncated: false, coversAllProducts: false },
      catalog: { products: [{ key: "A" }] },
      identity: { index: {}, health: { products: { rows: 1, fallbacks: 0, collisions: 0, collidingKeys: [] } } },
    }),
  );
  assert.deepEqual(problems, []);
});

test("checkIntegrity — a filtered read is checked against the count taken with the same filter", () => {
  const scoped = { strategy: "catalog" as const, productCount: 1, pbeCount: 0, truncated: false, coversAllProducts: false };
  const health = { products: { rows: 1, fallbacks: 0, collisions: 0, collidingKeys: [] } };
  const lost = checkIntegrity(
    input({
      probe: probeOf({ products: ["LIVE", 5] }),
      scope: { ...scoped, axisCounts: { products: 2 } },
      catalog: { products: [{ key: "A" }] },
      identity: { index: {}, health },
    }),
  );
  assert.ok(lost.some((p) => /read 1 rows through the product filter, the same filter counted 2/.test(p)));

  const whole = checkIntegrity(
    input({
      probe: probeOf({ products: ["LIVE", 5] }),
      scope: { ...scoped, axisCounts: { products: 1 } },
      catalog: { products: [{ key: "A" }] },
      identity: { index: {}, health },
    }),
  );
  assert.deepEqual(whole, [], "the filtered count, not the probe's, is the measure");
});

test("checkIntegrity — an axis read whole in a scoped capture is still checked against the probe", () => {
  const problems = checkIntegrity(
    input({
      probe: probeOf({ catalogs: ["LIVE", 3] }),
      scope: { strategy: "catalog", productCount: 1, pbeCount: 0, truncated: false, coversAllProducts: false, axisCounts: {} },
      catalog: { catalogs: [{ key: "A" }] },
      identity: { index: {}, health: { catalogs: { rows: 1, fallbacks: 0, collisions: 0, collidingKeys: [] } } },
    }),
  );
  assert.ok(problems.some((p) => /read 1 of 3 rows of an axis read whole/.test(p)));
});

test("checkIntegrity — an object measured to under-count in COUNT() may read more, never fewer", () => {
  const health = (rows: number) => ({ promotionRuleTemplates: { rows, fallbacks: 0, collisions: 0, collidingKeys: [] } });
  const more = checkIntegrity(
    input({
      probe: probeOf({ promotionRuleTemplates: ["LIVE", 4] }),
      catalog: { promotionRuleTemplates: Array.from({ length: 12 }, (_, i) => ({ key: `T${i}` })) },
      identity: { index: {}, health: health(12) },
    }),
  );
  assert.deepEqual(more, []);
  const fewer = checkIntegrity(
    input({
      probe: probeOf({ promotionRuleTemplates: ["LIVE", 4] }),
      catalog: { promotionRuleTemplates: [{ key: "T" }] },
      identity: { index: {}, health: health(1) },
    }),
  );
  assert.ok(fewer.some((p) => /read 1 of 4 rows/.test(p)));
});

// Every row falling back to Id means the natural key resolved nothing at all — freezing that
// bakes in an identity no data re-seed will survive.
test("checkIntegrity — a key that resolved nothing on every row is caught before freezing", () => {
  const problems = checkIntegrity(
    input({
      identity: {
        index: {},
        health: { products: { rows: 2, fallbacks: 2, collisions: 0, collidingKeys: [] } },
      },
    }),
  );
  assert.ok(problems.some((p) => /EVERY row fell back to Id/.test(p)));
});

test("checkIntegrity — a zero-product scope would compare clean against anything", () => {
  const problems = checkIntegrity(
    input({
      scope: { strategy: "all", productCount: 0, pbeCount: 0, truncated: false, coversAllProducts: false },
    }),
  );
  assert.ok(problems.some((p) => /compare clean against anything/.test(p)));
});

// ── derived files ─────────────────────────────────────────

test("index.json — derived lookups and the fingerprint, rebuildable from catalog.json alone", () => {
  const written = writeCapture(
    input({
      probe: probeOf({ products: ["LIVE", 1], pbes: ["LIVE", 1] }),
      catalog: {
        products: [{ key: "A", Id: "01t1", ProductCode: "A" }],
        pbes: [{ key: "A|M|S|USD", Id: "01u1", "Product2.ProductCode": "A", UnitPrice: 12.5 }],
      },
      identity: {
        index: {},
        health: {
          products: { rows: 1, fallbacks: 0, collisions: 0, collidingKeys: [] },
          pbes: { rows: 1, fallbacks: 0, collisions: 0, collidingKeys: [] },
        },
      },
    }),
  );

  const index = read(written.dir, "index.json");
  assert.deepEqual(index.axisRowCounts, { products: 1, pbes: 1 });
  assert.deepEqual(index.productAxes["A"], ["pbes", "products"], "found through the dot-path field too");
  assert.deepEqual(index.fingerprint, { pbeCount: 1, maxLastModified: null, unitPriceSum: 12.5 });
});

test("fingerprintOf — sums prices and takes the latest modification it can see", () => {
  const fp = fingerprintOf({
    pbes: [
      { key: "a", UnitPrice: 10, LastModifiedDate: "2026-01-01T00:00:00Z" },
      { key: "b", UnitPrice: 2.5, LastModifiedDate: "2026-07-01T00:00:00Z" },
    ],
  });
  assert.equal(fp.pbeCount, 2);
  assert.equal(fp.unitPriceSum, 12.5);
  assert.equal(fp.maxLastModified, "2026-07-01T00:00:00Z");
});

test("listCaptures — newest first, and `current` is not mistaken for one", () => {
  const inp = input();
  writeCapture(inp);
  writeCapture({ ...inp, captureId: "20260729-090000-def456" });
  assert.deepEqual(listCaptures(inp.paths, "demo"), [
    "20260729-090000-def456",
    "20260728-120000-abc123",
  ]);
});

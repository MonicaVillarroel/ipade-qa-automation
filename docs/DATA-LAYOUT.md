# Data layout — the artifact contract

Authoritative. No module invents a path; every write goes through
`rlm-contracts/src/paths.ts`, which is the only place these strings exist.

The model has **three states, not a folder of files**. Each state is produced by a
different step, has a different lifetime, and a different answer to "is this in git".

```
  CAPTURE ──promote──> BASELINE ──compare──> REPORT
  what the org         the frozen            what moved
  looks like now       etalon                between them
```

---

## 0. The governing principle — the tool reads, it does not know

> **No module may hold an org fact as a constant. Every org fact is read from a capture.**

Which axes are live, which fields exist, which products are sellable, how a bundle is
shaped, which selling models apply, what a price is — all of it is **answered by reading
the capture**, never by a literal in code and never by a value typed into a config.

```
   discovery ──writes──> artifacts/{org}/current/ ──read by──> everything else
                         (the tool's entire knowledge of this org)
```

This is what makes the base portable. A constant is a fact about *one* org; a read is a
fact about *whichever* org is connected. The moment a product code, a field name, an
object list or a record-type id is typed into `base/`, that module works on exactly
one org and the base is no longer a base.

**Consequences that follow from this and are not optional:**

- Scenario and scope selection are **algorithmic over captured data** — by role (a bundle
  parent, a recurring-model item, a tiered-adjustment item), never by a pinned code list.
- Field selection comes from `describe`, captured into `fields.json`. Custom fields are
  classified **by type**, never by name.
- An axis that is absent is a captured state (`ABSENT`), not a missing branch in code.
- A test is **built from** a capture, not written against a remembered org.

`custom/{client}/` may hold client facts (that is its purpose), but even there they
are *policy* — how to choose, what severity, what is waived — never a mirror of catalog
data that discovery already knows how to read.

---

## 1. CAPTURE — what discovery writes

```
custom/{client}/artifacts/{org}/
├── current              → symlink to the capture the tool should read
├── {captureId}/
│   ├── meta.json        capturedAt, org, release, toolVersion, gitSha, durationMs
│   ├── probe.json       Phase 0 — axis states: LIVE | EMPTY | ABSENT
│   ├── fields.json      Phase 1 — fieldMap per object: { std[], custom[] }
│   ├── scope.json       Phase 2 — strategy, productCount, pbeCount, truncated
│   ├── catalog.json     Phase 3a — every axis, each an array of Row
│   ├── identity.json    Id → {axis, key}  +  per-axis key health (see below)
│   ├── runtime.json     Phase 3b — quote graph  (only if the engine layer ran)
│   └── index.json       derived lookups, built at capture time (see below)
└── {captureId}/ …       older captures, kept for history
```

`captureId` — `{yyyyMMdd}-{HHmmss}-{shortHash}`, sortable, collision-free. Stamped by
the caller, never by `Date.now()` inside pure logic.

### `current` — how the tool finds the org

Without an explicit pointer, "read the org" degrades into "guess which folder", and the
guess ends up hardcoded somewhere. `current` is the answer, and it is the **only**
supported way to reach a capture for normal work; an explicit `captureId` is for
comparing two captures on purpose.

Advancing `current` is a deliberate step at the end of a successful discovery — a failed
or partial capture never becomes `current`.

### `index.json` — derived, never a second source of truth

`catalog.json` is the truth but is shaped for diffing, not for lookup. Answering "which
PBEs does this product have" by scanning 18 axes on every question is how a tool ends up
with a hand-maintained constant instead. `index.json` holds the lookups the tool actually
asks for — code → product, product → PBEs, bundle parent → children, axis → row count,
product → applicable selling models.

- **Derived, never authored.** Built from `catalog.json` at capture time, by one function.
- **Disposable.** Deleting it must cost nothing but a rebuild. If anything is only in the
  index, it is a bug.
- **Not compared.** Diffing runs on the axes, never on the index.

### `identity.json` — the Id kept for the job an Id is good at

Rows are keyed by business-natural fields, never by record Ids (ARCHITECTURE — *Canonical
keys*). The Id is still worth keeping: it is how a report links to the record and how a
follow-up API call names it. This file holds both halves of that:

- **`index`** — `Id → { axis, object, key }`. Resolves any Id a report shows, including one
  appearing inside a field value, back to the row it belongs to. Derived from rows already
  captured, so it costs **no extra API call**.
- **`health`** — per axis: row count, how many rows fell back to an Id because their natural
  key rendered entirely empty, which keys collided, and which dot-paths `describe` did not
  confirm on this org.

`health` is the part that matters at review time. A key is a hypothesis until data exercises
it, and the two ways it fails are both silent: a fallback looks like a normal key, and an
unresolved path renders as `""` inside an otherwise plausible key. Recording the numbers is
what lets a later reader tell a strong key from one propped up by fallbacks — and a non-zero
`fallbacks` is usually a finding about the org's data (a category carrying no `Code`), not a
defect in the tool.

Like `index.json` this file is **derived and disposable** — but unlike it, `health` is
evidence *about the capture* and cannot be rebuilt from a later one.

**Rules**
- A capture is **immutable** once written. Re-running discovery makes a new capture.
- A capture is **self-describing**: `probe` + `fields` + `scope` record how it was
  collected, so a later comparison can tell "the data changed" from "we collected
  differently". An axis that was LIVE and is now EMPTY is a regression even when no
  rows remain.
- `catalog.json` holds every axis, including empty ones — an absent key and an empty
  array mean different things (see zero-axis assertions in the spec).
- **gitignored.** Client catalog data does not enter version control.

---

## 2. BASELINE — the frozen etalon

```
custom/{client}/baselines/{org}/{kind}/{label}.json
```

Two **kinds**, and the kind is a directory level:

| kind | promoted from | provenance | produced by |
|---|---|---|---|
| `catalog` | a CAPTURE — discovery only reads | `fromCapture` | `npm run discover` → `freeze --label X` |
| `priced` | a RUN — a sweep created quotes, priced them and cleaned up | `fromRun` | `npm run bulk` → `freeze --label X --from-run <runId>` |

**Why two files and not two sections of one.** They are two different collections, made at
different times by different acts, and they mature at different times: an engagement's
catalog may still be being completed while its computed prices are already meaningful. Under one
label the label can only be honest about one half. There is also a safety edge — a catalog
comparison reads files and touches no org, while a priced comparison needs a fresh sweep,
which writes; one command that sometimes writes and sometimes does not is against hard rule
#6. And `fromCapture` is enforced as mandatory, so merging would mean either weakening that
check or carrying two provenance fields each true of half the file.

**Why the kind is a directory and not a filename convention.** Measured on prior art
(HARVEST #78): there the first kind sat at the root and every later kind took a
subdirectory, ending with 362 files in the root, two naming generations alive at once — the
migration copied rather than moved, and the old convention is still read by live code, so it
cannot be deleted — and kind directories sitting beside ORG directories with nothing in the
tree to say which was which. Naming the level makes the rule visible instead of inferable
from history. The cost here was one `git mv` of one file, taken while the repository held
exactly one baseline.

**Read and written through ONE store** (`rlm-run/src/baseline-store.ts`) — the freeze, both priced doors,
the compare CLI and the dashboard alike. A write is atomic (an interrupted freeze can no longer leave a
truncated etalon under the label), and a read answers `ok` · `absent` · `corrupt` · `unsupported-version`
(`version` other than `1`), so a torn etalon is never a raw parse exception at one door and an INFO row
at another.

**The kind is DERIVED from the source flag, never declared.** `freeze` switches on
`--from-run`; there is deliberately no `--kind`, because a `--kind` could be pointed at a
source that contradicts it and then the path would say one thing while the file said another.

### 2c. `archive/` — the etalon a re-freeze replaced

```
custom/{client}/baselines/{org}/{kind}/archive/{label}-{YYYYMMDD-HHMMSS}.json
```

Re-freezing overwrote, so the previous etalon survived only in git history — invisible to
anyone reading the tool, and gone entirely to anyone who receives the engagement without
its history.

Two rules make this additive rather than a second competing convention:

1. **`{label}.json` stays THE etalon.** Every reader — the comparator, a run's own etalon
   check, the freeze door — keeps its path unchanged. Nothing has to decide which of several
   dated files is current, and that is the whole point: a dated file competing for "current"
   is the one way this could produce a comparison against the wrong etalon, which is the most
   expensive failure this layout can have.
2. **The stamp is the REPLACED file's own recorded `frozenAt`**, sliced from the ISO string
   rather than re-formatted through a `Date`. A name that said when the file was *archived*
   would describe the filing and not the data. If the file being replaced carries no usable
   `frozenAt`, the freeze **refuses** instead of inventing a date — an archive entry whose
   name misstates when it was frozen is worse than no archive.

Archived files are never read by the tool; they exist for a person asking "what did this look
like before". `archive/` is a directory, so every label listing — which filters on `.json` —
skips it without needing to know it is there.

### 2a. `catalog` — what the org is configured to sell

```
custom/{client}/baselines/{org}/catalog/{label}.json
```

```jsonc
{
  "version": 1,
  "label": "default",
  "org": "example-demo",
  "release": "262",
  "fromCapture": "20260728-101500-a3f9c1",   // ← provenance, mandatory
  "frozenAt": "2026-07-28T10:20:00Z",
  "frozenBy": "<user@example.com>",
  "axes":     { "...": "LIVE | EMPTY | ABSENT" },
  "fieldMap": { "...": { "std": [], "custom": [] } },
  "context":  { "pricebookIds": [], "sellingModelIds": [], "currencies": [] },
  "scope":    { "strategy": "catalog", "productCount": 0, "pbeCount": 0, "truncated": false },
  "fingerprint": { "pbeCount": 0, "maxLastModified": null, "unitPriceSum": null },
  "rows":     { "products": [], "pbes": [], "...": [] }
}
```

Axis arrays live under one `rows` key, not at the top level: the axis set is
registry-driven (`rlm-platform`), and axis ids must never share a namespace with the
baseline's own metadata keys — a 19th axis must not be able to collide with a future
meta field. The TS shape is `CatalogBaseline` in `rlm-contracts/src/baseline.ts`.

**Rules**
- A baseline is **promoted from a capture**, never collected directly. `fromCapture` is
  mandatory — a baseline without provenance cannot be explained to a client and is
  therefore not a baseline.
- Promotion is an **explicit, approved act**, never a side effect of a run. Auto-freezing
  turns a defect into the norm.
- Rows are **sorted by canonical `key`** before writing — SOQL row order is not
  guaranteed, and an unsorted baseline produces phantom diffs.
- **In git** — a regression needs a reproducible etalon. See Security below: this file
  contains client pricing.

### 2b. `priced` — prices AS THE ENGINE COMPUTED THEM

```
custom/{client}/baselines/{org}/priced/{label}.json
```

```jsonc
{
  "version": 1,
  "label": "full-usd-sweep",
  "org": "example-demo",
  "release": "67.0",                          // ← the API that SERVED the sweep
  "fromRun": "20260730-101500-a3f9c1",        // ← provenance, mandatory, never a captureId
  "frozenAt": "2026-07-30T10:20:00Z",
  "frozenBy": "<user@example.com>",
  "epsilon": 0.005,
  "currency": "USD",                          // "" when the capture carries none
  "pricebook": "Standard",                    // by NAME — an Id goes stale and is org-local
  "because": "any revenue · 207 of 207 sellable entries qualify · …",
  "persona": "seller",                        // the role the sweep ran as — absent = UNKNOWN
  "products": [
    { "code": "EXAMPLE-CODE",
      "expectedUnitPrice": 50,                // what the price book says — CONFIGURED
      "priced": true,                         // a FACT: did the engine price it at all
      "lines": [ { "productCode": "EXAMPLE-CODE", "quantity": 1,
                   "unitPrice": 50, "listPrice": 50,
                   "netUnitPrice": 45,        // the COMPUTED price — what regresses
                   "totalPrice": 45, "currencyIsoCode": "USD" } ],
      "subtotal": 45, "grandTotal": 45,
      "context": {                            // the CONDITIONS it was priced under — PriceContext
        "currency": "USD", "pricebook": "Standard", "quantity": 1, "discountPercent": 0,
        "attributes": {}, "sellingModel": "Monthly", "productsOnQuote": 1,
        "scenario": "product-to-cart", "persona": "seller" } }
  ]
}
```

The TS shape is `PricedBaseline` in `rlm-contracts/src/baseline.ts`.

**The configured price sits on the SAME row as the computed one** — taken from prior art
(HARVEST #78), deliberately. An expected value stored apart from its actual is only as good
as whichever capture happens to be on disk when someone compares.

**Rules**
- `fromRun`, never `fromCapture`. These numbers were never in a capture, so naming one would
  be a false statement about where they came from.
- **Products are sorted by `code`** before writing, for the reason catalog rows are sorted by
  key: a sweep settles batches concurrently, so collection order is not a reading order.
- A **line that cannot be attributed to a product code is refused.** A bundle's child lines
  point at products the sweep never chose, and the run carries their `productId` so they can
  be recognised; frozen, that Id would sit where a product code belongs, which is the "no
  record Ids in a baseline" rule arriving through a side door. `productId` is stripped at
  promotion, exactly as `stripAddresses` strips a catalog row's.
- A product whose prices could **not be read is excluded and NAMED**, never frozen as
  `priced: false`. "We were blocked from asking" is not "the answer is no" — the same
  distinction `UNKNOWN` vs `ABSENT` protects on the catalog side. The freeze refuses while any
  such product exists, so the exclusion is a decision and not an accident.
- A sweep whose **accounting does not hold**, or which **stopped early**, is not frozen: the
  coverage the baseline would claim is not the coverage it has, and every product the sweep
  never reached would read as MISSING against it forever.
- **`context` — the conditions each price was measured under**, recorded by the run that priced it
  (`cart-prices.json` → the sweep's outcome → here). Before two prices are compared, ONE function
  (`judgePriceContext`, rlm-baseline) — used by the inline etalon rows and the offline compare alike —
  answers `compatible`, `incompatible` or `unknown`, with reasons. Currency, book, quantity, discount,
  selling model, products on the quote and the attribute values the run set are DEFINING: a difference
  leaves the product out of the comparison, named. Scenario and persona MARK the rows. A missing fact
  is `unknown`, never a match — so an etalon frozen before contexts existed compares to nothing, and the
  freeze refuses (forceable) a sweep whose units recorded none. Contexts are judged only for products
  that were measured, and an EXCLUDED product is still compared on whether it priced at all: a lost
  pricing result is a finding under any conditions. Every product's standing — `compared`, `excluded`,
  `unmeasured`, `not-attempted` — is stated in the comparison (`PricedComparison.products`); a door
  shows a match only for `compared`, never for "no finding".
- `currency` and `pricebook` may be empty — a capture legitimately carries neither on its
  entries. They also fill in for a product whose `context` predates them; empty is unknown.
- `persona` is carried from the sweep's `report.json` (`RunPersona.id`) and is **absent** when the
  sweep recorded none — absent means unknown, never "the org default". At compare time a
  different persona is MARKED with an INFO row and the prices are still compared (a user does
  not change what a price means, but may change what the org computes); a persona known on one
  side only is stated as not compared. Every run's `report.json` records the same `persona`
  object — who acted, whether the org confirmed it, who cleaned up. The HTML does not render it:
  the page names the user through `Author`, and a new row there is a spec change.

---

## 3. REPORT — what a run produces

```
custom/{client}/reports/{runId}/
├── report.json      machine-readable result — the §1 contract, with `formatVersion`
├── report.html      the frozen ih-format
├── report.yml       diffable summary
├── step-results.json · checks.json · cart-prices.json    the renderer's inputs (a flow run)
├── *.png · *.webm · server-calls.json                    evidence a UI run writes WHILE it runs
├── published.json   the manifest — written LAST; its presence is what makes this a finished result
├── meta.json        {starred, note, locked} — the operator's annotations, added AFTER the run
├── trace/           request/response captures when RLM_TRACE=1  (debugging)
└── nav/             a navigator run's exchange with whoever answers its pauses — docs/NAVIGATOR.md

custom/{client}/reports/.trash/{runId}/     the Recycle Bin — a deleted report, whole, plus
└── trash-meta.json  {deletedAt}            when it was moved here
```

### Publication — a result exists when `published.json` does

Written and read ONLY through the run-result store (`rlm-run/src/run-result-store.ts`); a guard test
(`scripts/lib/artifact-store.contract.test.mjs`) fails the build on a hand-written read or write.

1. **Begin** — `beginRunResult(dir)` removes any earlier `published.json`, so a rewrite is never vouched for
   by an old manifest.
2. **Write** — every file atomically (temp name in the same directory, then rename). `report.json` is
   stamped `formatVersion` (`RUN_RESULT_FORMAT_VERSION`, now `1`) by the store; no caller writes the name.
3. **Publish** — list every file on disk (recursively; never the manifest, `meta.json` or
   `trash-meta.json`) and write `published.json` LAST, atomically:

```jsonc
{ "formatVersion": 1, "kind": "flow",            // flow | bulk-sweep | regression | priced-regression
  "runId": "...", "publishedAt": "2026-10-14T10:00:00.000Z",
  "files": ["checks.json", "report.html", "report.json", "step-results.json"] }
```

A rendering failure still publishes — without `report.html` — because the machine-readable record must
survive a renderer bug. The TS shape is `PublishedManifest` in `rlm-contracts/src/artifact.ts`.

**What a reader gets** — one of six states; what each MEANS is the consumer's decision, stated there:

| state | when |
|---|---|
| `ok` | published, every listed file on disk, `report.json` parsed, version known |
| `legacy` | `report.json` with no `formatVersion` and no manifest — written before 2026-10-14 |
| `incomplete` | `report.json` WITH a `formatVersion` and no manifest (the writer died, or is still writing), or a manifest naming a file that is gone |
| `absent` | no `report.json`, no manifest |
| `corrupt` | `report.json` or the manifest unparseable, or not the shape it must be |
| `unsupported-version` | a `formatVersion` this build does not know — written by a newer build |

**Legacy — the rule for every report on disk before this change.** Readable, flagged, never promoted to
`ok`. A legacy `report.json` that parses is whole (a torn JSON write does not parse), so its own fields
are the run's record; what nothing can show is that the REST of the result finished. Hence: History lists
it as the run it is (`publication: "legacy"`, not painted — it is every old row); the priced comparison
compares it and says so in its notes; a freeze refuses it without `--force` and the etalon then records
why in `forced`; a sweep accepts a legacy child as its own record. A legacy file cannot be mistaken for an
unfinished new one, because the store stamps `formatVersion` into everything it writes.

**Annotations** (`meta.json`) are the dashboard's, never a run's: a run writes its result and stops.
The sidecar sits beside them so deleting the directory removes both, and it is the only file under a
run that is ever REWRITTEN — the run's own record stays what it was.

**The Recycle Bin.** Deleting a report from the dashboard is a `rename` of `reports/{runId}/` into
`reports/.trash/{runId}/` — nothing is destroyed at that moment — and a bulk sweep's own product runs
(`{runId}_p{NNN}`, which live beside it, never under it) move with it. It is restorable, by `rename`
back, for **30 days exactly**, then purged opportunistically on the next listing of History or the bin
(no scheduler: this is a locally-run dashboard). The retention is not configurable — a per-engagement
knob would turn "how long is a mistake recoverable" into a fact an engagement could quietly weaken. An
entry whose `trash-meta.json` is missing is never purged: guessing "old enough" from an absence risks
purging something before its 30 days are up. A **locked** run (`meta.json`) cannot be deleted, and a
sweep cannot be deleted while one of its product runs is locked. Both trees inherit the blanket
`custom/*/reports/` gitignore — nothing new for the leak gate to learn.

`report.json` names both sides:

```jsonc
{ "runId": "...", "baseline": "default", "capture": "20260728-1100-b7e2",
  "verdict": "REGRESSION",                       // REGRESSION | ATTENTION | PASS
  "counts": { "critical": 4, "warning": 12, "info": 30 },
  "findings": [ { "axis": "pbes", "key": "...", "status": "PRICE_MOVED",
                  "severity": "CRITICAL", "field": "UnitPrice",
                  "baseline": 140.00, "current": 155.00 } ] }
```

**Rules**
- Every finding names the **exact path that moved** — axis, key, field, both values.
  "The objects differ" is not a finding.
- One renderer for API and UI runs alike; `method` swaps labels only.
- **gitignored** — `reports/` whole, the Recycle Bin and `meta.json` included.

---

## 3.5 RECOVERY — the trail of what a run created IN the org

```
custom/{client}/recovery/{org}/ledger.jsonl
```

One append-only JSONL per org: `{runId, org, ts, kind, sobject, id, fields?}` on create,
`{kind: "retained", reason}` when a run kept its data on purpose. `rlm-infra/ledger` owns
the format; ARCHITECTURE — *Reliability* owns the invariants.

Numbered 3.5 rather than 4 on purpose: it belongs here by lifecycle (a run produces it, like
a report), and §4–§6 are referenced by number from code, `.gitignore` and ENGAGEMENT.md —
renumbering them to gain a tidier integer would break live pointers for nothing.

**Rules**
- **Per org, not per run.** The startup sweep reads every un-finalised run for the org in
  one pass; a per-run file would make "what is still out there" a directory scan.
- **NOT under `artifacts/{org}/`**, and the reason is a failure mode. Captures are
  disposable — "delete the captures and re-discover" is a normal move. If the ledger lived
  among them it would go too, and every crashed run's records would become orphans that no
  sweep can name. A trail that dies with the data it protects is not a trail.
- **Append-on-create, never batched.** The id is written the instant the create returns.
- **gitignored, and machine-local by nature** — it is only meaningful to a process that can
  still delete those records.
- **Append-only — nothing ever rewrites the file.** A run is closed by a `finalize()` MARKER line,
  written only when cleanup actually succeeded; readers then ignore that run. Three terminal states,
  because "kept on purpose" is neither clean nor crashed. Line kinds: `created`, `adopt` (a rule to
  look for platform-created rows under a parent), `retained`, `finalized`. The file grows by a few
  lines per run; compaction is deliberately absent until it is measured to matter.
- **Leases beside it:** `{ledgerDir}/active/{runId}.json` exists while a run executes (pid, host),
  so `npm run cleanup` can refuse a run that is still alive in another process.

---

## 3.6 SESSION — retired: the browser session is held in memory, never on disk

There is no `session/` directory any more. Until 2026-09-22 this section described
`custom/{client}/session/{org}/ui-session.json`: a Playwright `storageState` holding the `sid` cookie,
written from the auth strategy's token before every UI run and loaded by the browser. Three measured
facts retired it:

- **It duplicated a credential the CLI already keeps on disk.** The cookie IS the access token the CLI
  returns, so the file added a second copy of something already under the CLI's own directory and
  removed nothing.
- **It was rewritten on every run**, so it never gave the reuse a file exists for. Its one job was the
  handoff to Playwright, which accepts the same `storageState` as an object.
- **Its freshness line was a tick that meant nothing.** The freshness check ran immediately after the
  write and answered `fresh` every time; the behavioural check it deferred to had no caller.

What holds instead (`rlm-ui-test/session`, both UI doors go through `openAuthenticatedSession`):

- **The token is the cookie, in memory.** Resolved from the same auth strategy the API path uses, set on
  both of the org's hosts, handed to the driver as an object. No login happens — `LoginHistory` gains no
  row from a UI run, measured — and nothing is written.
- **The session is PROVEN, not presumed.** The driver lands on Lightning before it hands itself out and
  judges the landing URL and the presence of a login form. A refusal is re-issued once through the auth
  strategy and tried again; a second refusal is the answer.
- **Never validate a session by the words on the page.** Measured on a live org: a Canvas app can
  render *"Your browsing session has ended or is invalid"* over a fully authenticated page. Use the
  landing URL and the presence of a login form.
- **One session, many contexts; never a login per worker.** Salesforce caps concurrent *logins* per
  user, and every login is a row a client's security team reads. ARCHITECTURE — *Reliability* records
  the prior-art eviction measurement under both readings it was given and how the question is settled.

The number is kept because §4–§6 are referenced by number from code and `.gitignore`. The ignore rule
for `custom/*/session/` stays too: a file written by an older build must keep being ignored.

---

## 3.7 STATE — the tool's own operator-local counters

```
custom/{client}/state/testrun-counter.json
custom/{client}/state/navigator/{org}/{scenario}/candidate.json        a recipe a trip produced, not yet accepted
custom/{client}/state/navigator/{org}/{scenario}/replays/{runId}.json  one unattended repeat — written once, never changed
```

The two `navigator/` entries are how a trip and its replays change **no tracked file**: a candidate is
replaced whole and atomically, and each replay writes its own file, so nothing here has two writers.
Only an explicit promotion writes the accepted recipe into `recipes/` (§4). `docs/NAVIGATOR.md`.

```jsonc
{ "next": 43 }
```

One shared, engagement-wide sequence that hands out **Test Run#** — `TR0001`, `TR0002`, … — a
short, human-facing label an operator can read aloud or type into a bug report, which `runId`
(`YYYYMMDD-HHMMSS-hash`) is not. `rlm-infra/testrun` owns the read-increment-write.

Numbered 3.7 for the same reason 3.5 and 3.6 are — it belongs here by lifecycle, and §4–§6 are
referenced by number from code, `.gitignore` and ENGAGEMENT.md.

**Rules**
- **Per ENGAGEMENT, not per org.** `reports/{runId}/` (§3, above) has no `{org}` segment — a report
  belongs to the engagement, whichever org produced it — so the counter that numbers those reports
  lives at the same scope.
- **One number per TOP-LEVEL run, never per product inside a bulk sweep.** A single API test, a
  single UI test, and a whole bulk sweep (API or UI) each get exactly one; a 200-product sweep's own
  children do not each mint one, which would burn the sequence on what an operator sees as ONE run.
- **Minted by the run, on every door, once nothing can refuse it.** `executeRun` mints for a single run
  and `runBulkSweep` for a sweep — the terminal and the browser alike, so a CLI run is no longer the
  unnumbered one. A refused request, a dry run and a run stopped while it waited in line burn no number.
- **A label, not an accounting invariant.** Nothing compares two runs by Test Run#, and nothing
  refuses when it is missing — a run from before this field existed simply shows "—" in History and
  prints no `Test Run#:` segment in its report. `runId` remains the one identifier every mechanism
  actually keys on.
- **gitignored, and machine-local by nature** — committing it would make every team member's local
  runs fight over the same number, the same reason the recovery ledger and the session file are
  machine-local.

---

## 3.8 LOCAL IDENTITY — who THIS person is on each org

```
custom/{client}/local/identity/{org}.json
```

```jsonc
{ "org": "{org}", "alias": "…", "username": "…", "personas": { "{role}": { "alias": "…", "username": "…" } } }
```

An org config answers two questions with two owners: WHICH org this is (its id, address, write gate) is the
engagement's, committed once; WHO the tool is on it — the CLI alias, the username, the user behind each
persona role — is a person's. This file holds the second half, per person and per org. `rlm-infra/org-config`
lays it over the shared `org/{org}.json` inside the one loader, so every door, script and route sees the same
identity.

**Rules**
- **Only `alias`, `username` and `personas`.** Any other key is refused by name — a local file that could set
  `orgId`, `instanceUrl` or `writesAllowed` would be a second, uncommitted place to decide which org this is and
  whether it may be written to. `org` must name the file's own org.
- **`personas` replaces the shared map, never merges** — a mix of two people's users is nobody's set.
- **One user per role.** The same username behind two roles is refused; the person's own user may also be one role.
- **Written by Run as → Connect** after a sign-in, with the username the org answered — not typed. Present but
  unreadable is an error, never a quiet return to the shared identity.
- **gitignored, and person-local by nature.** Never a password, token or MFA secret: the CLI holds the tokens.

---

## 4. Engagement inputs (hand-authored, in git)

```
custom/{client}/
├── ENGAGEMENT.md          what is client-specific and WHY, item by item
├── index.ts               composition root — wires adapters into the ports
├── org/{org}.json         alias, release, instanceUrl, authMethod
├── policy/                port adapters: scope, severity, field, waivers, naming
├── scenarios/             test scenarios
├── recipes/{org}/         accepted navigator recipes, one per scenario — written by `nav promote`, committed by a person
├── data/                  test-data fixtures the engagement supplies
│   └── locations/         site/address CSVs, one file per set size
└── docs/                  org quirks, permissions, findings
```

`data/` is reached through `paths.fixturesDir()` / `paths.locationsDir()`, not by composing
the path at a call site. It was reached that way for a while — a scenario named
`data/locations/…` as a string — and that is the shape the ledger's home had before §3.5
existed: a real directory that no contract mentioned, one edit away from two call sites
disagreeing about where fixtures live.

A locations CSV's **columns are the platform's field names** (`ServiceStreet`, `ServiceCity`,
`ServiceState`, `ServicePostalCode`, `ServiceCountry`, plus `Name` for the site label), which
is why Zone A can consume the rows without knowing anything client-specific: what stays in
Zone B is *which* addresses, not what an address is.

`policy/waivers.ts` earns its place: it is where a known-and-accepted deviation is
recorded **with a reason and an owner**, so it is suppressed in the verdict without
being silently frozen into the baseline as if it were correct.

---

## 5. Naming

| Thing | Format | Example |
|---|---|---|
| `captureId` | `{yyyyMMdd}-{HHmmss}-{shortHash}` | `20260728-101500-a3f9c1` |
| `runId` | `{yyyyMMdd}-{HHmmss}-{shortHash}` | `20260728-110200-b7e2d4` |
| baseline `label` | kebab-case, meaningful | `default`, `pre-r264`, `post-catalog-load` |
| test data | `{prefix}_{A\|U}_{scenarioCode}_{MMDD_HHMMSS}_{runShort}[_{index}]` | `TAR_A_F2E_0728_101542_b7e2d4` |

Test-data naming is a port (`NamingPolicy`) — **the prefix is a client fact; every other part
is a base fact.** The split matters, and getting it wrong is not hypothetical: the prefix was
`Test_API_AR` for a while, so the executor lived inside a client string and the first UI run
would have produced records named `Test_API_AR_…_UI_…`. `method` is now its own part, set by
whichever executor drives the run — the same value the report carries.

Part by part:

| Part | Why it earns its characters |
|---|---|
| `prefix` | the only client-owned part. Says "test data" in the first characters, because these names are read during demos. Keep it to ~4 — see the length budget below |
| `method` | `API` or `UI` as INPUT, rendered as `A` or `U`. Never defaulted — a record naming the wrong executor is a false statement in an org a client is shown. The long form stays the only accepted input because `"A"` alone does not say which door, and the caller always knows |
| `scenarioCode` | which scenario made it — `FlowScenario.code`, e.g. `Q1L`, falling back to the full `name` when the scenario declares no code. Without this part, two runs side by side in the org are indistinguishable and "which was the discounted one" needs the report to answer |
| ~~`KIND`~~ | **removed 2026-07-29.** It was `ACCOUNT`/`QUOTE`/`OPPORTUNITY`, and it is redundant everywhere a name is read: a list view is one object, a report row names its object, a cleanup line prints `Account 001…`. It also read TWICE on a scenario that already said it — `…_CREATE-QUOTE_QUOTE_…`. **The accepted consequence:** one run's Account, Opportunity and Quote now share a name. They are always created together, so the name identifies the RUN and the object type distinguishes the record within it. `kind` is still a parameter, used only for error context |
| `MMDD_HHMMSS` | seconds are for READING order, not uniqueness: several records of one run land in the same minute |
| `runShort` | mandatory. A second-resolution stamp collides when two runs start simultaneously, and run isolation depends on names being unique across CONCURRENT runs (ARCHITECTURE — Run isolation). It is also the join back to the report, which the same short id names |
| `index` | optional, 1-based, zero-padded — only when one run creates SEVERAL records of one kind, so a bulk run's rows are distinguishable in a list view |

`_` is the part separator, so no part may contain one; the implementation folds anything else
to `-`. Without that, a scenario called `commercial_quote` would silently add a part and every
reader counting from the right would be off by one.

**The length budget is set outside this platform, and it decides which parts get shortened**
(2026-08-18). Salesforce itself is generous — `Account.Name` is 255, `Opportunity.Name` 120 — but
these records flow onward into billing and provisioning systems that cap names far lower. That cap
truncates from the RIGHT, which is where `runShort` lives: the join back to the run's report. So a
name that overflows does not merely look odd, it loses the one part that makes the record traceable.

Which is why the shortening went where it did, and not elsewhere:

| Part | Then | Now | Why it was safe, or why it was not touched |
|---|---|---|---|
| `prefix` | `Test_DEMO` (9) | `T` / `TAR` (1–4) | safe **because cleanup never reads it** — deletion is by Id from the ledger. Under a name-scoped sweep this change would have been a data-loss event |
| `method` | `API` / `UI` | `A` / `U` | the rule was "the two doors cannot produce the same name", and one letter satisfies it. The long form is still the only accepted INPUT |
| `scenario` | full name (up to 19+) | `code` (≈3) | the readable name still exists — in the report and on the CLI, where nothing truncates. Two fields, because only one of them is length-constrained |
| `MMDD_HHMMSS` | 11 | **unchanged** | 2 characters for the seconds, and they are what gives a human the ORDER of one run's records in a list view |
| `runShort` | 6 | **unchanged** | the collision guard across concurrent runs AND the join to the report. Shortening the thing the budget exists to protect would be circular |

Result: `T_A_Q1L_0728_101542_b7e2d4` — 26 characters against 46 for the old shape, with every
function of every part intact. `write.test.ts` asserts a 40-character ceiling including the
`index` part, so an overflow fails a gate rather than surfacing as a truncated record downstream.

**The name is not how cleanup finds records.** This base deletes only by Id recorded in the
ledger (the org is client-facing). The prior engine did sweep by name, and its cleanup had to
carry every prefix the convention had ever used.
A name-scoped sweep makes every future naming change a data-loss risk, permanently.

---

## 6. Security

| Path | Git | Contains |
|---|---|---|
| `artifacts/` | **ignored** | full client catalog, prices |
| `reports/` | **ignored** | prices, org ids, possibly account names |
| `baselines/` | **in git** | client pricing — see below |
| `org/*.json` | in git | alias, instance URL. **No tokens** — auth is `sf` CLI OAuth |
| `.env` | **ignored** | never committed, never logged |

**Open decision — baselines contain client pricing.** They must be in git for a
regression to be reproducible, but that puts a client's price book in a repository.
Options: (a) private repo, acceptable for internal IdeaHelix work; (b) baselines to
external storage with only a hash in git; (c) hash-only baselines — cheap diff, but
loses "which value moved", which is the whole product. Decide before the first client
handover. Recorded, not resolved.

`rlm-infra/secrets` redacts session ids, tokens and `frontdoor.jsp` URLs from every log
and trace file. Nothing writes a credential to disk.

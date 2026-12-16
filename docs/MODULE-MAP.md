# Module map — the dependency law

This file is the **source of truth** for what may import what.
[`.dependency-cruiser.cjs`](../.dependency-cruiser.cjs) is generated from this table and
fails the build on violation. Change this table first, the rule second, never the reverse.

---

## Zone A — `base/` (portable)

| Tier | Module | Responsibility | May import | provenConsumers |
|---|---|---|---|---|
| 0 | `rlm-contracts` | Types, schemas, port interfaces, pure path builders (`paths.ts`). **No I/O, no state, no deps.** | — | all |
| 0 | `rlm-infra` | Org access + cross-cutting: connect (with persona fitness, two checks reported apart: **rights** — `connect/rights.ts`, the user's assignments matched to its role's spec BY NAME, groups recalculated; **capabilities** — `connect/capabilities.ts`, what the platform answers AS the user: object CRUD, FLS, system permissions, record types; plus **sign-in** — `connect/sign-in.ts`, alias ownership checked before a sign-in and an exact undo after one; plus **Login As** — `connect/login-as.ts`, a persona reached through the operator's own sign-in on an org declaring `personaAccess`, the browser half arriving as a port from `rlm-ui-test`), soql, limits, throttle, log (sink fan-out), trace (the **server-call log** is built — `trace/network.ts`: every server call a UI page makes, by NAME, status and time, never a body or query string, written as `server-calls.json` beside the video with its failures in the run log; the request/response **trace** with bodies is still **PLANNED** — no writer exists. Scope when built: the API path via `requestOnce`, plus Playwright network events under `RLM_TRACE=ui\|all`), secrets, **ledger** (append-on-create, 3 terminal states), **lock** (operation locks per (org, plane) with a FIFO run queue — `acquire` refuses, `acquireOrWait` waits; cancel, queue-full, stale force-release; one registry both doors ask — plus the PID guard), **write-gate** (two-check safety), **org-config** (OrgProfile loader, with the person's **local identity** laid over it — alias, username, persona bindings only; DATA-LAYOUT §3.8), **csv** (strict reader — a mismatched row throws), **testrun** (the Test Run# counter — one engagement-wide sequence, read-increment-write, atomic tmp+rename), **artifacts** (atomic file write, a typed JSON read — `ok`/`absent`/`corrupt`/`unsupported-version` — and the `published.json` manifest that makes a set of files one result; generic, the stores in `rlm-run` give it meaning) | `contracts` | **2** |
| 0 | `rlm-report` | Renderer — html / json / yml. Takes a finished result object; knows nothing about SOQL. `comparison-explain` is the ONE source of a comparison report's words and counts (object names, grouped changes, coverage by object, totals) for the catalog, price and cross-org reports alike. | `contracts` | **3** |
| 1 | `rlm-platform` | Static platform knowledge: per-release contract (R262…), the axis registry (64 axes, business-natural keys + relationship paths), `keyOf` / `keyHealthOf`, object model | `contracts` | 1 |
| 2 | `rlm-discovery` | **Read-only**: probe → describe → scope → read-catalog | `contracts`, `infra`, `platform` | 1 |
| 2 | `rlm-runtime` | **Writes**, and the only module that may. **Built:** `WriteSession` (private constructor — `open()` runs both halves of the write gate, so the gate cannot be forgotten), `create`/`update` (guarded — see below)/`delete`/`readBack`/`presence`/`queryRows`/`read` (GET only — the one GET that runs code, `executeAnonymous`, refused by name)/`post` (an ALLOWLIST of resources that create nothing the ledger must own — `/process/approvals`, `/connect/cpq/products` — with a required, logged purpose; anything else, `/sobjects/` and `/composite` included, is refused before it is sent, naming the proper door), `cleanupRun` (surgical, by recorded Id, children→parents), `namingPolicy`. `resolveTransactionContext` (record type — by id AND name, one resolver for both doors — / stage and its forecast mapping / price book, all read by role), **`create-form`** (reads a record's create form under the acting session and plans every required field — STEP · DECLARED · DEFAULTED · ARBITRARY · PREREQUISITE · NOT_OFFERED — or refuses by name; both doors apply the one plan, and a PREREQUISITE — creatable AND deletable by the user — is created on the run's Account and ledgered), the **step model** (`FlowStep` — a flow step as a value: id, tag, requires/provides, run, verify), the **step contract** (`key` / `what` per logical step, `params` / `effects` per door; `stepCatalog` — the one registry the catalogue and the entry points read; `observeScenarioReads` — a run records every scenario field a step read without declaring it, and never refuses), the standard steps 1–3, 5, 7, 11, 12 and 13, **`approvals`** (work items + `POST /process/approvals/` — standard platform, so any client with an approval process reuses it), **`executeApex`** (anonymous Apex — the one write the ledger cannot see, so it invokes logic and never creates), `invokeAction` (standard invocable actions, preferred over anonymous Apex), and **`selectProducts`** — choosing WHAT to place, by role over captured rows, with the revenue kind stated by the caller. That last one is pure and writes nothing, but it lives here because it is the input to a write and shares `ProductChoice` with the step that consumes it; it was four lines in a run script and chose a One-Time product, which zeroed MRR and made every margin assertion downstream vacuous. Logic in a script has nowhere to put a test. **`update` is guarded** — it refuses any id this session did not create unless given a stated reason, because a create can be deleted by recorded id while an overwritten field's previous value is simply gone. `cleanupRun` carries the **Order tripwire** (never deletes an Account with an Order attached; fails closed), and **every `delete` runs the delete guard** (`delete-guard.ts`): an Id with no line in this run's ledger file is refused with the reason, fail-closed, no override. It only refuses; it does not decide by who created a record and does not ask what would cascade with it (two stated gaps). **Planned:** orphan sweep, steps 9·10 (one named blocker — see ENGAGEMENT). `cleanupRun` retries while a pass makes progress (a platform-enforced order the schema cannot express); `FlowStep.teardown` undoes state that BLOCKS deletion, as distinct from `adopts` which finds records cleanup cannot see. *(Pricing: DONE — `priceQuote` runs `RevSalesTrxn.PlaceSalesTransactionExecutor`, the only route that can write the price fields.)* | `contracts`, `infra`, `platform` | 1 |
| 2 | `rlm-check` | **Read-only checks**: one question about an org's configuration, answered with a verdict decided by code (`PASS` / `FAIL` / `BLOCKED`). A check receives an `OrgReader` (one method, `query`) and nothing else; it never sees a connection or a `WriteSession`. Files under `src/kinds/` obey an import allow-list of their own (`check:kinds-import-allow-list`). | `contracts`, `infra` | 1 |
| 2 | `rlm-baseline` | freeze → compare → severity → **verdict** (compute, aggregate, machine-readable reasons). **Pure logic over `Row[]` — never touches an org.** | `contracts` | 1 |
| 3 | `rlm-run` | Orchestration — owns a RUN: the lock, the API budget, the lifecycle. **Built:** `runDiscovery` (4 phases + capture, data-plane lock held for the run, released in `finally`), `runCompare` (+ `collectionDrift`), `runCatalogRegression` (a fresh capture compared with a CHOSEN catalog baseline — the baseline is read first and never written; `writeCatalogCompareResult` is the one writer of that report, for the CLI and the dashboard alike), `runPricedCompare` (a sweep against the priced etalon; `writePricedCompareResult` is the one writer of that report for the CLI and the sweep route, `pricedBaselineStatus` names the etalon's status — candidate, approved or unrecorded — and `pricedCoverage` says how many products the verdict speaks for), `freezePricedFromRun` (always a CANDIDATE; never replaces an approved or unrecorded etalon), `compareOptionsFrom` (the engagement's SeverityPolicy + WaiverSet for every comparison door, with a line saying which came from the engagement and which are base defaults), `runWithCleanup`, **`planFlow`/`runFlow`** (per-step timing recorded here — only the runner knows where a step begins), **`runFlowWithCleanup`** (the steps, then the cleanup debt: teardowns → adoption → deletion on EVERY way out of the flow; the debt comes from `cleanupDebt` — the runner's outcome alone, including the step whose `run` was in flight — never from how the run ended), `runTeardowns` (the fourth place a step's method is called, beside the three in `runFlow` — every one hands the step a context whose `scenario` reads are observed), **`catalogDocument` / `renderCatalog`** (the step catalogue `npm run tux -- catalog` prints: the base's registry joined with the steps an engagement's scenarios splice in), **`writeFlowReport`** (maps a `FlowOutcome` onto the frozen report shapes; it lives at tier 3 because `rlm-report` may not import `runtime` types and `runtime` must not know a report format exists) (owns the step sequence: plan is pure and refuses an impossible selection before any org is touched), **the artifact stores** — `run-result-store` (the ONE writer and reader of `reports/{runId}/`: atomic files, `published.json` last, six read states and the legacy rule) and `baseline-store` (the ONE writer and reader of `baselines/{org}/{kind}/`); a guard test fails the build on a hand-written read or write of either. **Planned:** bulk, resume, progress/SSE, startup recovery, report retention **Navigator** (`navigator/`): answers `runFlow`'s question about a step that is about to fail — a trip waits for a helper who can only LOOK at the page, a replay answers from a recipe; only a step's `verify` is ever repeated. `docs/NAVIGATOR.md`. | `contracts`, `infra`, `platform`, `discovery`, `runtime`, `baseline`, `check` | 1 |
| 3 | `rlm-ui-test` | Playwright: page objects, SF Lightning drivers, runner; the browser half of Login As (`session/login-as.ts` — the test's browser switches itself, a headless one mints the API's persona session) | `contracts`, `infra` | 1 |
| 4 | `rlm-app` | Delivery: HTTP server (`node:http`, **no Express — see below**) + CLI. The only module allowed to know everything; owns no logic. | any `base/*` | 1 |

## Zone B — `custom/` (client-specific)

| Module | Responsibility | May import |
|---|---|---|
| `custom/{client}` | Port adapters, org configs, scenarios, data, client docs | any `base/*` |

**No `base/*` module may import `custom/*`. Ever.** That edge is the one that
would make the whole base unshippable.

---

## Why the tiers sit where they do

**`rlm-report` at tier 0, not tier 4.** Semantically a renderer feels like delivery, but
it has 3 proven consumers today, in three separate codebases. It is the single most
extractable asset here, so it gets zero upward imports.
It receives a result object; it never asks where the data came from.

**`rlm-contracts` exists so tier 0 is possible at all.** Without a types-only module,
`rlm-report` needs `Row` and drags in `discovery` — and its seam is gone. The hard rule
is **no I/O, no state, no dependencies** — the moment `contracts` opens a file or pulls
a package, everything depends on something. Pure functions over strings are permitted
for exactly one case: `paths.ts`, the artifact path builders that DATA-LAYOUT makes the
single home of every path string. They live here because `rlm-baseline` (which may
import nothing but contracts) still needs to name the files it freezes.

**`rlm-baseline` at tier 2 but only imports `contracts`.** It is pure logic over `Row[]`
— comparison, severity, verdict. It never opens a connection. That makes it testable
with fixtures alone and keeps a second seam clean for free. The orchestrator feeds it.

**`discovery` and `runtime` are separated by "does this write".** The boundary is not
topical, it is a safety boundary: everything in `runtime` can mutate a client org and
runs behind an approval gate. Read-only work must never sit in a module that writes.

**Same-tier imports are forbidden.** `discovery` must not import `runtime`. When they
need to cooperate, `rlm-run` (tier 3) coordinates them.

**`rlm-app` uses `node:http`, not Express.** This repo ships ZERO runtime dependencies, and that
is worth keeping in a base that gets copied per client: every dependency is a supply-chain surface
and a version conflict in someone else's repo. Express would buy routing sugar over a table we
would write anyway. Two further refusals live there for the same reason they are refusals: the
server binds to **loopback** unless a host is passed by name (it serves a client's catalog), and an
endpoint with no module behind it returns **501 naming the missing module** rather than plausible
empty data — a stub that looks functional while measuring nothing is the same dishonesty as a green
PASS over axes nobody compared.

**Inside `rlm-app`, the split is by responsibility, not by route.** `server.ts` is HTTP glue — the
routing table, the frame helpers, the 501/404 tables, the process's own lifecycle. `routes/` holds the
streaming handlers (a run, a sweep, a login) that take a context object and send SSE frames.
`services/` holds the operations behind the dashboard that are not HTTP — History and the Recycle Bin
over `reports/`, the org registry and its probes, the views over a capture, the etalon listing — as
plain functions over explicit dependencies, each unit-tested. Splitting only into route files would
not have removed the mixing: an operation that lives in `services/` is what a second route or a script
calls, so it is never re-implemented. All of it stays inside tier 4; nothing here is a new module.

---

## What the tiers cannot see — `architecture.contract.test.mjs`

`dep:law` decides which module may import which. Four rules sit beside it, each a sentence this repo
stated and nobody held until `scripts/lib/architecture.contract.test.mjs` (run by `npm test`):

| Rule | Held as |
|---|---|
| A module is reached through its `index.ts` | no `@rlm/<module>/<path>` import — tsconfig maps one for every module, so it compiles and silently makes an internal file someone else's dependency |
| A request that changes an org is written in `WriteSession` | no literal POST / PATCH / PUT / DELETE outside `rlm-runtime/write.ts`, bar named auth calls and the test fake |
| Every door that starts a run reads its request through `commands.ts` | the six doors are listed, and each calls a normalizer |
| The dashboard calls only what the server serves | every `/api/...` in `public/*.js` code matches a server route, a regex route or a named 501 |

Each carries an allowlist with reasons, fails on a stale entry, and is PROVEN on a planted sample.
Two related rules are tests elsewhere: inline etalon and offline compare reach one decision
(`compare-policy.test.ts`, "context parity"); results and baselines go through their stores
(`artifact-store.contract.test.mjs`). That a UI step asserts what its API twin asserts is NOT held:
the steps share checks by several routes, and a static rule would pass for the wrong reason.

---

## The extraction rule — B-seam

> **Extract after two implementations, never before.**

A module gets its own workspace or repo when `provenConsumers` reaches **2 real
consumers** — not two hypothetical ones. Today that is `rlm-report` (3) and `rlm-infra`
(2); both are written from day one with zero upward imports, because their seam is real.

Everything else is at 1. Splitting them now would be premature abstraction: an API
invented blind, against a single caller, that will be wrong the first time a second
caller appears.

**Maintenance:** when a module gains a real external consumer, increment the count here
and say who. When it hits 2, the extraction question is on the table — not automatic,
but on the table.

---

## Checklist before adding a module

1. Does an existing module already own this responsibility? → extend it.
2. Which tier does it belong to, and does that produce any upward edge? → if yes, rethink.
3. Zone A or B? If it needs a client fact → B, or add a port.
4. Add the row here, then update `.dependency-cruiser.cjs`, then write code.
5. `npm run dep:check` passes.

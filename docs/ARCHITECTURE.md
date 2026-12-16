# Architecture

Module boundaries and who-may-import-whom live in [`MODULE-MAP.md`](MODULE-MAP.md).
Artifact paths live in [`DATA-LAYOUT.md`](DATA-LAYOUT.md). This document covers the
**flow** and the **ports** — how the pieces move at runtime.

---

## The pipeline

Six phases, from the catalog-regression spec. Each phase has one owning module.

| Phase | What it does | Owner |
|---|---|---|
| 0 · Probe | which axes this org actually has | `rlm-discovery` |
| 1 · Fields | which fields to capture — by `describe`, not a name list | `rlm-discovery` |
| 2 · Scope | which products to take — strategy chain with fallback | `rlm-discovery` + `ScopePolicy` |
| 3a · Read catalog | what the catalog promises — SOQL over live axes | `rlm-discovery` |
| 3b · Read runtime | what the engine actually did — place → quote graph | `rlm-runtime` |
| 4 · Freeze | promote a capture to a baseline | `rlm-baseline` |
| 5 · Compare | UNION diff → status → severity → verdict | `rlm-baseline` + `SeverityPolicy` |
| 6 · Report | render the frozen format | `rlm-report` |

Phases 3a and 3b answer different questions and neither replaces the other: the catalog
says what the price **should** be, the runtime says what it **became** and which rules
fired. Cross-layer assertions close the loop between them.

```
   ┌──────────── rlm-run (orchestration: single | bulk | resume) ────────────┐
   │                                                                        │
   │   rlm-discovery ──┐                                                    │
   │   (read-only)     ├──> capture ──> rlm-baseline ──> result ──> report  │
   │   rlm-runtime ────┘               (pure logic)                         │
   │   (writes, gated)                                                      │
   └────────────────────────────────────────────────────────────────────────┘
          │                                  │                      │
      rlm-infra                        rlm-contracts           rlm-report
   (connect, soql, log,               (types + ports)         (leaf, 3 consumers)
    limits, throttle,
    trace, secrets)
```

`rlm-baseline` sits off the org entirely — it consumes `Row[]` and produces findings.
That is what makes the comparison testable from fixtures with no sandbox at all.

---

## One `Row`, one comparator

Every axis — products, PBEs, components, attributes, adjustments, categories — is
captured as the same shape:

```ts
interface Row {
  key: string;                 // canonical composite key, defined per axis in rlm-platform
  [field: string]: unknown;    // whatever was captured
}
```

So there is **one generic comparator**, not eighteen typed ones. Adding the nineteenth
axis means registering it in the axis registry — the comparator does not change. Any
proposal that adds a typed per-axis diff is reintroducing the duplication this project
exists to remove.

The comparator is a UNION of baseline and current:

```
in both          → field-by-field compare
only in baseline → MISSING   (it was there, it is gone)
only in current  → NEW       (no etalon)
```

**`NEW` is not `PASS`.** A new row did not pass — it is unverified. Silently greening
new products is how a catalog regression suite stops being one.

Verdict: any CRITICAL → `REGRESSION`; else any WARNING → `ATTENTION`; else `PASS`.

**`NOT_COMPARABLE` is a fourth outcome, and it is what makes a PASS honest.** An axis present on
one side only cannot be compared — reporting that as a defect trains people to ignore defects, and
reporting it as nothing lets a run that covered 40 of 45 axes read exactly like one that covered
all 45. So it is INFO with a stated reason, it never enters the verdict, and every comparison
carries a `Coverage {compared, skipped}` that the report prints BEFORE the findings. When nothing
was comparable, the answer is not `PASS`.

---

## Ports & adapters

Zone A declares interfaces; Zone B implements them; `custom/{client}/index.ts` is
the only place they meet.

```
base/rlm-contracts/src/ports/     ← interface           (Zone A, no client knowledge)
custom/{client}/policy/          ← implementation      (Zone B)
custom/{client}/index.ts         ← composition root    (the single wiring point)
```

| Port | Default in base | Why it is a port |
|---|---|---|
| `OrgProfile` | — (required) | every org differs |
| `ScopePolicy` | strategy chain: explicit → catalog → pricebook → family → sample | a client knows which products matter |
| `SeverityPolicy` | the spec's table, ranked per DIMENSION — behavioural → CRITICAL, attributes by `IsPriceImpacting`, date-driven → INFO, unranked → WARNING | one client's WARNING is another's CRITICAL |
| `FieldPolicy` | classify custom fields by **type**, never by name | field names are client-specific by definition |
| `WaiverSet` | empty | known-accepted deviations, with reason + owner |
| ~~`ScenarioSource`~~ | **removed 2026-09-22** — declared, implemented by nobody, read by nobody. Role-based selection from the catalog is `selectProducts` in `rlm-runtime`; scenarios reach a run through the engagement's `scenarios/index.ts`, loaded by path | — |
| `NamingPolicy` | `T_QA` → `{prefix}_{A\|U}_{scenario}_{MMDD_HHMMSS}_{runShort}[_{index}]` | the PREFIX is the client convention and the only part an adapter sets. `runShort` is mandatory (Run isolation), and the executor is `A`/`U` set by the door — `namingPolicy` **throws** rather than defaulting it, because a record named for the wrong executor is a false statement in a client-facing org. The old entry here read `Test_API_…`, which bakes the executor into the prefix and reproduces the `Test_API_…_UI_…` defect DATA-LAYOUT §5 records |

Base ships a working default for everything except `OrgProfile`, so a fresh engagement
runs before anyone writes a policy. Adapters override, they do not fill blanks.

**Rule of thumb:** a client-specific `if` inside `base/` is always a missing port.

---

## Canonical keys are business-natural, never record Ids

**Decided 2026-07-28, and it has to be decided before the first baseline is frozen** — changing
a key afterwards invalidates every baseline that used the old one.

A `Row.key` is composed from **business-natural fields** (`ProductCode`, `Pricebook2.Name`,
`ProductSellingModel.Name`, `CurrencyIsoCode`, `Code`), reached through relationship dot-paths,
not from `Product2Id` / `Pricebook2Id` / `…Id`.

### The Id is not discarded — it does a different job

An Id answers *"how do I open this record"*. It cannot answer *"is this the same row as last
week"*. Two jobs, two fields; conflating them is the whole mistake:

| Job | Carried by | Compared? |
|---|---|---|
| **identity** — which row is this, across time and orgs | the natural key | yes — it **is** the key |
| **address** — open the record, call the API on it | `Id`, every `*Id` lookup | **no** — `isAddressField` excludes it |

Three reasons the key cannot be an Id, in order of how cheaply they bite:

1. **Ids are re-minted by every data re-seed.** A POC/demo org gets its catalog re-loaded;
   afterwards the catalog can be byte-identical and every Id different, so a baseline keyed on
   Ids reports **100% MISSING + 100% NEW**. This kills the baseline on a *single* org — no
   cross-org comparison required, which makes it the argument that actually decides the matter.
2. **Ids are org-local.** `OrgProfile.isReference` exists so one org can be the golden baseline
   others are tested against — an Id-keyed row from org A can never match org B. Id keys silently
   reduce the tool to single-org use. (Cross-org comparison is a wanted deliverable, not a
   hypothetical: see *Cross-org comparison* below.)
3. **A report has to be readable.** `PROD-1234|Monthly|Standard|USD` tells a client which line
   moved; `01t5f00000ABCDE|0jN…|01s…` tells them nothing. Explaining the diff is the product.

Excluding `*Id` from comparison would lose coverage if nothing replaced it, so an axis whose
lookup **target** matters declares a dot-path companion in `naturalFields`
(`ProductRelationshipType.Name` beside `ProductRelationshipTypeId`). A re-point is then compared
by meaning. `keys:verify` reports any REQUIRED lookup covered by neither key nor companion —
that report is the guard against the coverage quietly going missing.

Consequence to accept knowingly: re-pointing a lookup that *is* in the key surfaces as
`MISSING` + `NEW` rather than one `FIELD_MOVED`. Two findings instead of one, both CRITICAL, and
far more readable than a diff on an opaque Id.

### Relationship paths are read, never typed from memory

A dot path is written against the **relationship name**, which is *not* derivable from the field
name. Measured 2026-07-28 against the live org:
`ProductAttributeDefinition.ProductClassificationAttributeId` traverses as
`ProductClassificationAttribute` while the object is called `ProductClassificationAttr`;
`Product2.ExternalDataSourceId` has no relationship name at all; two lookups are **polymorphic**
(`AttrPicklistExcludedValue.Attribute` → `ProductAttributeDefinition|ProductClassificationAttr`),
where only fields common to every target may be traversed.

A wrong path does not fail loudly — `keyOf` renders the missing component as `""` and the key
becomes **weaker than designed while still looking green**. That is why `npm run keys:verify`
exists as an org-connected gate: 130 paths across 49 axes, checked against `describe`.

### A key is a hypothesis until data exercises it

`keyOf` falls back to `Id` when every component is empty, so a row with no natural key still gets
a stable identity instead of colliding on `""`. That fallback must never pass unnoticed:
`keyHealthOf` counts, per axis and per capture, how many rows fell back and which keys collided,
and the numbers are written to `identity.json`. A capture therefore carries the *evidence* that
its keys held — a strong key and one propped up by fallbacks are distinguishable after the fact.

Measured examples from the org this was built on: `Product2.ProductCode` is 325/325 populated, while
`StockKeepingUnit` — the key the upstream data plans use — is **0/325** here. Copying that key
unverified would have keyed the entire catalog on an empty string.

Axes whose key no row has ever exercised (EMPTY/ABSENT on every org measured) are marked
`keyUnproven` in the registry. An honest proposal, labelled as one.

### Cross-org comparison

Comparing two orgs — a sandbox against the reference org — is a **wanted feature**, not a
side effect. It is unbuilt, and natural keys are its precondition: on Id keys it is not merely
inconvenient, it is impossible. Nothing else is needed from the comparator, which already diffs
two `Row[]` without caring where either side came from; what is missing is reading the "baseline"
side from another org's capture instead of a frozen file.

Scenario and scope selection pick **by role, from discovered data** — a bundle parent, a
recurring-model item, a tiered-adjustment item — never by product code. A hardcoded code
list is portable to exactly zero other orgs, and this base has to survive the next one.

The same discipline applies to fields: capture what `describe` reports, classify custom
fields by type. Never a name list.

---

## Connect — two auth strategies, one interface

Both are first-class. Neither is a fallback for the other: they differ in what they can
do, not only in how they are set up.

```
                  ┌─ SfCliAuth              `sf` CLI OAuth, zero setup
AuthStrategy ─────┤
                  └─ ExternalClientAppAuth  ECA client credentials / refresh flow
                          │
                  ConnectionFactory  — resolves by OrgProfile.authMethod,
                                       caches per org (never a global singleton)
```

| | `sf-cli` | `external-client-app` |
|---|---|---|
| Setup | `sf org login web --alias X` — nothing else | ECA created in the org, client id + secret |
| Token lifecycle | the CLI owns refresh | we own refresh; tokens stored and refreshed |
| Browser session for UI tests | the access token IS the `sid` cookie — no frontdoor, no login, no extra `LoginHistory` row; one session per (org, user), shared by every context (`rlm-ui-test/session`) | **unmeasured** whether a client-credentials token works as a cookie. `/services/oauth2/singleaccess` is the path for a token that cannot — needs the `web` scope **and a user-authorized token** (see below) |
| Headless / CI, no interactive login | needs an already-authenticated CLI on the box | yes — the reason this strategy exists |
| Multi-org | by alias | by config entry |

**Selection is data, not code.** `OrgProfile.authMethod` picks the strategy; nothing
downstream of `connect` knows which one ran. Discovery, runtime and UI tests all receive
a connection and never ask where it came from.

### A third, for personas only — `LoginAsAuth`

An org may declare `personaAccess: { via: "login-as", personas: { role: username } }`: the team shares ONE set of
QA users there, and the operator — signed in only as themselves — is switched into the chosen one with Salesforce's
own Login As. Nobody holds a QA user's password, MFA factor or token. The operator's own strategy above stays what
it is (and cleans up); only persona access changes. Measured before it was built, on two sandboxes and all three
roles, the privileged one included:

| | what holds |
|---|---|
| The switch | the operator's token as the browser's `sid` cookie (the UI door's existing shape), then a navigation to `/servlet/servlet.su?oid=…&suorgadminid=…` — **ids only, no session in any url** |
| Prompts | none — no password, passkey or MFA page, for the privileged user either |
| API | the persona's my-domain `sid` serves REST as the persona, and outlives the browser that minted it |
| Identity | `/services/oauth2/userinfo` refuses a browser session with a **302 to logout**, so it is asked over REST (`chatter` me + `Organization`), and userinfo is never followed through a redirect for ANY token |
| UI | that `sid` injected into a second browser **ends the session** — so the test's own browser performs the switch (`BrowserDriver.switchUser`) and is never handed the persona's token |
| Concurrency | two Login-As sessions — one persona twice, or two personas — live side by side |

Login As is a browser flow and `connect` is tier 0, so the switch reaches `LoginAsAuth` as a port (`LoginAsMinter`)
that composition roots take from `rlm-ui-test`. An entry point that passed none refuses the persona by name — never
the operator in its place. Persona accesses are keyed by the operator's identity too, and a changed operator drops
the previous one's accesses rather than keeping them beside the new ones. The operator must hold Login As on the org;
the tool reports a refusal in the platform's words and never widens a right to get past it. An operator
without that right cannot run as a persona through this door; a broker for such operators is not built.

**An ECA is two grants, not one — and only one of them can mint a browser session.**
Measured against a real org on 2026-07-28, because the first design conflated them:

| Grant | Gives | Frontdoor via `/singleaccess` |
|---|---|---|
| `client_credentials` | a machine token for a fixed run-as user — headless, CI, zero interaction | **No.** Refused `403 Invalid_Scope` *even when the app has the `web` scope* — the grant carries no browser scope at all |
| `authorization_code` + refresh token | a **user**-authorized token (interactive login once, then refresh) | **Yes** — the path for a token that has to be EXCHANGED for a browser session. Not what the UI door uses today: the CLI token acts as the cookie directly |

So "use an ECA for UI tests" is only half a plan: either its token works as a cookie the way the CLI's
does — unmeasured — or the ECA must additionally be driven through the **user** flow.
`ExternalClientAppAuth` currently implements client credentials only; the user-flow path is a known
gap, to be built when `rlm-ui-test` needs it, not before. Parallel UI work is NOT blocked on that
grant: it is blocked on the eviction measurement in *Reliability* below, and `PlaneCaps.ui` stays 1
until that is made.

**Secrets never enter org config.** `org/{org}.json` holds alias, instance URL, release
and `authMethod`. Client id and secret come from env, and `rlm-infra/secrets` redacts
them, along with session ids and frontdoor URLs, from every log and trace — a frontdoor
URL is a live session, and writing one to a report is leaking a credential.

**Connections are cached per org, never process-wide.** The previous implementation used
a process-wide singleton; that silently breaks the moment two orgs are compared in one
run, which is exactly what a baseline comparison across sandboxes does.

---

## Reliability — surviving a crash on a client org

A test run creates records in someone else's sandbox. If the process dies mid-run, those
records are orphans, and orphans in a client org are the fastest way to lose the right to
test there. The design is taken from `REV`, which solved this with stated invariants:

```
  create record ──> append id to ledger (JSONL, immediately)
                          │
       crash ─────────────┤
                          ▼
  npm run cleanup ──> reclaim un-finalised entries      ← BY HAND today
                    (only what the ledger recorded)
```

**Read the arrow carefully: nothing reclaims anything on its own.** The recovery half of this design
is a DESIGN. What exists is the ledger and `cleanupRun(runId)`; what does not exist is anything that
runs at startup, and `MODULE-MAP.md` has said "Planned" all along while this section said otherwise.
A crash on a client org leaves its records in the org until a person runs `npm run cleanup` against
that org — which is exactly why the ledger is append-on-create, and exactly why that command can still
find them afterwards.

| Mechanism | Where | The invariant |
|---|---|---|
| Append-on-create ledger | `rlm-infra/ledger` | The id is written **the instant the create returns**, not batched at a phase boundary — batching only narrows the crash window, it never closes it |
| `runWithCleanup` | `rlm-run` | Cleanup in `finally`, on **every** exit path — success, error, stop. Conditional cleanup is how orphans are born |
| Cleanup by run id | `rlm-runtime/cleanup` | **Delete only what the ledger recorded creating — never by inference.** An autonomous delete against a shared sandbox is safe only under that rule. `cleanupRun(runId)` is what exists; there is no sweep that finds orphans by itself |
| Delete guard | `rlm-runtime/delete-guard` | **Inside every `delete`:** the org is asked who created the record and what would cascade with it; a record this run did not make, or one carrying somebody else's rows, is refused by name. The ledger's Id is necessary, not sufficient |
| ~~Orphan sweep~~ | — | **PLANNED.** `readOpenRuns` exists and its docstring calls itself "the startup sweep's entire input", but its only callers are the current run's own trail report and the explicit `npm run cleanup`. Nothing hunts for orphans |
| ~~Startup-only sweep~~ | — | **PLANNED.** The reasoning below still holds and is worth keeping: a fresh process has zero runs in flight, so every un-finalised entry would be safe to reclaim with no live-run race. No process does it |
| ~~Single-instance PID guard~~ | — | **PLANNED.** `rlm-infra/lock` is one line re-exporting the operation locks; there is no PID anywhere in it. It is the precondition the startup sweep would need, and neither is built |
| Operation lock | `rlm-infra/lock` | One long-running op at a time. Read-only reads and cleanup are exempt |

**Startup-only sweeping is the intended simplification, and it is not built yet.** Because a fresh
process cannot race a live run, the design avoids periodic sweeping and heartbeat
liveness altogether — an entire subsystem removed by one observation. Do not reintroduce
periodic sweeps without first breaking that assumption, and do not read the rows above as working
code: three of them are struck through because a reader acting on them would believe a crash on a
client org heals itself, which is the most expensive wrong belief this document can hand out.

**Logging fans out to sinks.** One structured record, N swappable sinks — console, an SSE
sink bound to a running job, and a rotating JSONL file. The caller logs; it does not know
whether a UI is watching or a file is being written.

### Published results — a reader never sees half a run

A run's result is several files written one after another: `report.json`, `report.html`, the renderer's
inputs, and the evidence a UI run leaves while it runs. Before 2026-10-14 each was written in place, and
six places read the directory, each its own way — so History, a freeze or a sweep reading its children
could arrive between two writes (or after a crash, forever) and take half a result for a whole one, and a
torn `report.json` and an absent one were the same `null`.

| Rule | Where | The invariant |
|---|---|---|
| Every file whole | `rlm-infra/artifacts` | Written to a temp name in the same directory, then renamed. Captures, baselines and results alike |
| Published last | `rlm-run/run-result-store` | `beginRunResult` withdraws an earlier `published.json`; the files are written; `publish()` lists what is on disk and writes `published.json` LAST. A directory without it is not a finished result. A rendering failure still publishes the record (without the page), because the record must survive a renderer bug |
| One reader, six states | `rlm-run/run-result-store`, `rlm-run/baseline-store` | `ok` · `legacy` · `incomplete` · `absent` · `corrupt` · `unsupported-version`. The store never decides what a state MEANS — each consumer does, in its own words: freeze refuses an unfinished sweep (and a legacy one without `--force`), the priced compare refuses an unfinished one and notes a legacy one, History lists corrupt and unfinished runs as their own rows, a sweep counts an unfinished child as CRASHED |
| Nobody else touches the files | `scripts/lib/artifact-store.contract.test.mjs` | A quoted result-file name or a hand-built baseline path outside the stores fails the build; proven against the very lines the stores replaced |

The legacy rule — what a report written before publication existed means to each reader — is stated
once, in `run-result-store.ts`, and in DATA-LAYOUT §3.

---

## Operation locks & the status strip — parallel by plane, never blind

The previous engine held ONE global lock: any long operation froze every other
operation, on every org. That conflates two different scarcities. Here the lock is
per **(org, plane)**, because parallelism is bounded by the scarcest resource on that
plane — and the planes are independent:

| Plane | Cap per org | The scarce resource |
|---|---|---|
| `ui` | 1 | the SF UI session pool — a second driver corrupts the first |
| `data` | **100** (`DEFAULT_CAPS`) | REST/DML concurrency; cleanup runs here too. Raised from 5 — the doc said 5 for long enough that someone sizing a sweep against a client sandbox would have been out by 20×. `scripts/bulk-quote.ts` keeps its own `DEFAULT_CAP = 5` for a terminal sweep, so the two doors deliberately differ and `--cap` states it per run |
| reads | no lock | read-only SOQL never blocks and is never blocked |

Consequences: a UI test and an API bulk run share one org concurrently; two orgs never
block each other; a second UI test on the same org **waits** for the slot — or, through the
sync door, is refused with **what** holds it and since when (`OperationBlockedError`).
`rlm-infra/lock` owns the registry — instance-scoped, wired at the composition root,
in-memory by design (a restart clears it; the startup sweep owns the crash case).

**Which plane a run takes is decided by its executor** (`planeFor` in `rlm-run/quote-run`):
a UI run holds the `ui` slot, an API run the `data` slot — one run, one slot. Measured
defect (2026-10-13): every run took `data`, so the `ui: 1` cap had no acquirer and two UI
runs on one org drove one browser session together. A UI run does also write through the
API, but a handful of records against a plane measured at 100 concurrent sweeps is not
contention, and a second slot would make the strip count one run twice.

### The run queue — a second run waits instead of being refused

The idea is prior art, a run queue built before this one: *one run started, it runs; a second
launched without disturbing it either goes if it can, or stands in the queue and starts
when the first finishes* — and *there must be ONE lock module everybody asks*. So the queue
is inside `OperationLocks`, not beside it:

| Door | Who | Behaviour |
|---|---|---|
| `acquire()` — sync | CLI scripts, discovery | a slot now, or `OperationBlockedError` naming the holders and how many are queued |
| `acquireOrWait()` — async | the server's run routes | a slot now, or a FIFO **ticket per (org, plane)**, granted the moment a release frees a slot; `onQueued(position)` on enqueue and on every move up; an `AbortSignal` cancels it (`OperationCancelledError`); `MAX_QUEUED` (20 per org and plane) refuses with `QueueFullError` |

Rules, each with its reason:

- **Fairness.** The sync door never jumps a queue waiting for its (org, plane). Nearly free by
  invariant — every waiter needs one slot and a release grants synchronously, so a queue is
  non-empty only while its plane is at cap — and checked explicitly anyway.
- **The slot is taken before the org is touched.** `runQuoteFlow` acquires ahead of the budget
  read and the write gate, so a queued run holds nothing: no session, no ledger, no context
  read an hour before it starts. A dry run takes no slot (reads take no lock). The UI route
  takes its `ui` slot **before it opens the browser** — the browser IS the scarce resource —
  and hands the lease in (`QuoteRunRequest.lease`); the route's own `finally` releases it
  after the browser closes.
- **Stop reaches a queued run.** `routes/in-flight.ts` gives every registry entry two
  channels: `stopReason` for a running flow (read between steps, then teardown and cleanup)
  and `queueAbort` for a waiting one (the ticket is cancelled). `/api/core/run/stop` fires
  both; the run ends `STOPPED` with *nothing was created* — the same verdict a Ctrl-C between
  steps gets, with the one difference said out loud.
- **A full queue is a `REFUSED` run**, the write gate's shape: the tool declined to start, and a
  verdict that read as a test outcome would be a false one.
- **Stale leases are force-released after `STALE_LEASE_MS` (6 h), with a log line.** In one
  process a crash takes the queue with it, so stale can only mean a lost `finally`. The bound is
  generous because the errors are not symmetric: a false release puts a second driver on the
  session pool — the thing the ui cap exists to prevent — while a true stale lease costs one
  later run a wait, and a restart clears it sooner. The longest legitimate lease measured is
  minutes (a UI flow with video, a capture); the bound sits an order of magnitude above.
- **Discovery refuses, it does not queue.** A second capture queued behind the first would
  produce the same capture a minute later; `/api/core/discover` answers 409 and the page shows
  its *busy* state — which existed and was unreachable while the lock's throw fell through to
  a 500.
- **The ui plane is shared across processes; the data plane is not.** Each process owns its own
  registry, so two terminals — or `e2e:ui` beside the app server — used to drive one org's browser
  session pool together. With `crossProcessSlots(instanceOf)` (the server and `e2e:ui` pass it) a cap-1
  plane is also claimed as `{tmpdir}/rlm-qa-slots/{instance-host}.ui.slot` — keyed by the org's INSTANCE,
  so two checkouts on one sandbox share it — written whole and hard-linked into place (atomic, no empty
  window), holding pid and host: another process counts a live holder against the cap, names it in the
  status strip, and its queue polls the file until it is gone; a dead pid's file is a crash and is
  removed, an unreadable one only once it is a minute old. `e2e:ui` takes the slot BEFORE it opens
  the browser, as the UI route does. The data plane (cap 100, REST) stays per process — it is not one
  scarce resource.
- **The ui cap is the ORG's, default 1.** An org config may declare `caps: { ui: N }` (1 to
  `UI_CAP_MAX`; anything else refused by the loader) once that org has been measured at N —
  `npm run ui:sessions -- <org.json> --contexts N` (one session, no login rows) and then a live UI
  sweep at width N whose runs keep their own quotes, screenshots and ledger rows. An org at N gets N
  slot files: slot 0 keeps the name above, slots 1..N-1 are `{instance-host}.ui.slot.{i}`; each records
  its claimant's cap, and every process admits a run only while the holders number fewer than the
  smallest cap among itself and them, so a checkout still at 1 keeps the org at 1. That check and the
  claim are ONE admission step: each admission writes its own marker (`{instance-host}.ui.slot.admit.{nonce}`)
  and proceeds only if, after writing, it sees no other live one — so two never both proceed, and no
  marker is ever removed by a shared path. Holders, caps and files are counted by the instance key — two
  org names of one sandbox are one pool. The sweep's
  width and its header come from one function (`sweepWidth`), so the header always says the width it runs at.
  A marker is removed by another process only when its owner's pid is dead — never for its age, so a
  paused owner keeps it and resumes — and its name belongs to that one admission, so recovering a crash's
  marker can never remove a live one (two recoverers at once included).
  Slot files also record their REGISTRY, so two registries in one process never delete each other's claims.
  N does NOT reach Login As. Every switch, from any door, goes through `exclusiveMinter` — an exclusive
  hold on the org's ui plane, on the process's one registry (`scripts/lib/process-locks.ts` for the CLIs)
  — and a UI run or sweep as a Login-As persona takes that hold BEFORE it opens its identity (opening it
  IS the first switch) and keeps it to its end; nested work re-enters it (`withExclusive`), a sweep's units
  run one at a time inside it. So no switch happens while another run holds the plane, until concurrent
  switches into one persona are measured. A process built before N slots reads slot 0 only and takes no
  marker: stop every such process before an org is given N > 1.

The **status strip** (green banner, frozen `.op-lock-banner` style) shows every active
operation and every waiting one:

```
GET /api/operations → { active: [{org, plane, type, detail?, startedAt}],
                        queued: [{org, plane, type, detail?, enqueuedAt, position}],
                        caps:   {ui: 1, data: 100} }
```

`active` and `caps` are the frozen contract; `queued` is additive. A waiting run renders as
`⏳ org · scenario · queued #N` beside the running pills, and in its own form as `Queued · #N`
— read as waiting, never as running or as failed — with Stop live. `app-status.js` polls every
5 s, re-renders elapsed timers every 1 s, and exposes `isPlaneBusy(org, plane)` so launch
buttons disable only the genuinely conflicting action — never the whole tool.

---

## Cross-cutting concerns (all in `rlm-infra`)

| Concern | What it provides |
|---|---|
| `connect` | `sf` CLI OAuth resolution, org alias → connection, API version pinning |
| `soql` | query, `tolerantQuery` (graceful degradation on org-absent objects), composite/batch, bulk |
| `limits` | remaining-API check before bulk work, emergency stop below 10% |
| `throttle` | per-operation delays: 1-2s unit, 3-5s E2E, 5-10s CPQ, 10-15s after error |
| `log` | structured, run-scoped, correlation id per capture/run |
| `trace` | **The server-call log is built** (`rlm-infra/trace/network.ts`): always on for UI runs, names/status/timing only, `server-calls.json` beside the video, failures listed in the run log — the cheap half a person reads. **The request/response trace is PLANNED — there is no writer today**, and this line previously described it as if it worked. Intended shape: `RLM_TRACE=api\|ui\|all` captures request/response to `reports/{runId}/trace/`. **Scope, stated rather than discovered:** the API path through the single exit `OrgConnection.requestOnce`, and — under `ui`/`all` — the network events the Playwright drivers raise, tagged `source`. Anything a driver does that raises no network event is not captured. Playwright's OWN tracing and HAR stay OFF (`contracts/ports/browser.ts`, and `/*.har` is gitignored): they are written at context close, so a run killed mid-way leaves nothing, and they cannot be redacted in flight |
| `secrets` | `.env` loading + redaction of tokens, session ids, frontdoor URLs |
| `artifacts` | `writeFileAtomic` / `writeJsonAtomic` (temp name in the same directory, then rename — a reader sees the old file or the new one, never a prefix), `readJsonArtifact` (`ok` · `absent` · `corrupt` · `unsupported-version` — never one `null` for two facts), and a manifest (`publishManifest` / `readManifest` / `withdrawManifest`) that makes a SET of files one result. Generic: what a report or a baseline is lives in the stores built on it — see *Published results* below |

These are cross-cutting, which is exactly why they are one tier-0 module and not seven —
`rlm-infra` already has 2 proven consumers as a unit.

---

## Bulk

Bulk is not a separate engine — it is `rlm-run` fanning out the same single-run path.
Anything bulk-only (batching, resume, progress) lives in `rlm-run`; anything shared stays
in the module that owns it. If a bulk path ever needs a different comparator or a
different reader, that is a design defect, not a feature.

Scale controls: parallel collection with a concurrency cap, composite/batch to collapse
many `COUNT()` calls into one HTTP round trip, resume from a partial run, and a hard
API-limit guard that stops the fan-out rather than exhausting the org.

### Run isolation — what lets two runs share an org

Every interference channel below was hit (and measured) in the previous engine; the
rules are its scars, not theory. The design goal: N concurrent runs on one org that
never see each other.

| Channel | What actually breaks | The rule |
|---|---|---|
| **Row locks** | Concurrent DML on records sharing a parent → `UNABLE_TO_LOCK_ROW`. | **A run owns its entire parent chain.** Each run creates ITS OWN Account (and any required related parents); concurrent quotes never attach to a shared record. The origin proved this at 5/8/10 parallel creations by giving every quote a different address. |
| **UI sessions** | ~12.5% session eviction at ≥2 workers, measured ONCE in prior art — and recorded there under two OPPOSITE causes: that every worker shared one session, and that every worker minted its own login. The code follows the second reading (one session per (org, user), N contexts on it, measured clean to N=20 with ONE `LoginHistory` row for ten workers); the first is not disproven. | `npm run ui:sessions` measures the shape the code uses — N contexts on ONE session, `LoginHistory` read before and after. Measured 2026-09-22 on one org: **CLEAN at N=5**, 50 navigations, 0 evictions, 0 login rows added. The other shape (N logins) is deliberately not measured: every login is a row a client's security team reads, and a clean result here makes it unnecessary. `ui: 1` stays until a second org agrees (PORTABILITY: two orgs); then the cap can widen with no login added. |
| **API budget** | Shared per org; a greedy bulk starves everything else. | `assertApiHeadroom` before fan-out + the data-plane cap (default 5). |
| **Name collisions** | Second-resolution timestamps collide when two runs start simultaneously. | Test-data names embed the run's short id (`NamingPolicy`), so a name is unique **across concurrent runs**, not just within one. |
| **Cleanup crossfire** | A prefix-based sweep deletes ANOTHER run's live records. | Surgical cleanup deletes by **ledger** (own runId) only. Prefix-wide sweeps run **only when the ops registry is empty** — they take a data-plane slot on every org they touch. |
| **Shared connection** | A process-wide connection breaks two-org runs. | Designed out — `ConnectionFactory` caches per org. |

What genuinely does not interfere and is never locked: read-only SOQL (discovery,
catalog reads, baseline compares), pricing calls on quotes owned by different runs,
and report rendering.

### The flow as steps — the unit you can add, skip or reorder

The reference E2E flow is 13 numbered steps, and **skippability is a property of the process, not a
convenience**: the build author's own instruction is that every custom step is non-blocking, and the
pure-standard path is `1→2→3→(skip 4)→5→(skip 6,8)→7→(skip 9,10)→11→12→13`. A runner that hard-codes
the sequence cannot express that, and each new step adds another branch to whoever holds it.

So a step is a **value** (`rlm-runtime/steps`), not a line in a function:

| Field | Why it is on the step and not in the runner |
|---|---|
| `id` | the reference document's own step number — a shared vocabulary with the people who built the system beats a tidy enum |
| `tag` | `standard` runs on any RLM org (Zone A); `custom` belongs to one engagement (Zone B) |
| `requires` / `provides` | context keys, so an impossible selection is refused as a PLAN, before an org is touched |
| `applicable` | "nothing to do for this scenario" — a run with no locations fixture skips step 3 legitimately |
| `run` / `verify` | **the step owns its own assertions.** Removing a step removes its checks with it, which is what makes skipping honest instead of quietly reducing coverage |

`rlm-run` owns the sequence: `planFlow` is pure and takes no session, so a dependency error costs
nothing; `runFlow` executes and **verifies each step immediately after it**, so a failure is
attributed to the step that caused it rather than surfacing three steps later on records built over
a broken foundation.

**A skip is always reported.** Deselected and nothing-to-do look alike from outside and are both
legitimate — but neither may be presented as a pass. "13 checks passed" means something different
when four steps never ran, and that is the same dishonesty as a green verdict over axes nobody
compared.

**Scenarios are data, in Zone B.** A named selection of steps plus their inputs — *quote only*,
*quote with 3 sites*, *50 sites* — is a row in the engagement's scenario list, not a code path. The
step implementations are the base's; the combinations are the client's business.

### The run verdict is an aggregation over the checks, never a control-flow outcome

`runFlow` verifies each step as it goes and throws on the first FAIL, so for a while the run's verdict
could be read off control flow: nothing threw ⇒ `PASSED`. That inference was false, and it was false
by construction — **not every check comes from the flow.** The priced-etalon comparison runs after
`runFlow` has returned, because it needs the lines read back from the org before cleanup deletes them.

The failure this produced is the most expensive kind: the *report* was honest and the *verdict* was
not. `stepResultsOf` derives a step's status from its checks, so a failing etalon row made step 5
`failed` and the report `failed` — while the console printed `✓ PASSED` and the process exited 0. Every
caller acts on the verdict rather than on the file: the CLI's exit code, `bulk`'s per-product row,
the browser route's `ok`. So one run told two stories and the green one won.

`decideRunVerdict(reached, checks)` in `rlm-run/quote-run` is now the single place a verdict is decided,
and it is called once, after every append, before the report is written:

| rule | why |
|---|---|
| any `FAIL` ⇒ `FAILED` | `PASSED` MEANS "no check failed". A later post-flow check is then covered by construction, not by whoever adds it remembering — which an `if` beside the etalon call would not have given |
| `INFO` never fails | the etalon's own refusals are INFO (no baseline yet, several and none named). A run that could not compare has not found a defect. Prior art reached the same rule independently: EXCLUDED rows stay out of the assessment rather than counting as findings |
| only `PASSED` is overturned | `FAILED` and `REFUSED` carry their own reason; `STOPPED` is somebody's decision and exits 130. A false PASS is the only verdict a reader mistakes for a clean run |
| decided **before** `writeReport`, printed **after** it | the report then carries the same `error`, so the file and the exit code cannot disagree. The print is the conclusion, so it comes after the numbered sequence rather than wedged between two steps |

**How this is proven here.** The org-side measurement is prior art — both directions on a live org,
with a deliberately shifted etalon and then the real one: `exit 1` · `FAILED` · `report.json`
`status: failed` carrying the identical error string, then `exit 0` · `PASSED` · etalon row PASS, both
runs cleaning up children→parents with the ledger at 0 bytes. What this repository can show without an
org is in `rlm-run/quote-run.test.ts`: the REAL `etalonChecks` reading a REAL frozen baseline off disk
produces the FAIL, `decideRunVerdict` turns it into `FAILED`, and the positive control proves the same
path still returns `PASSED` when the etalon agrees. Mutation-checked — restoring the control-flow-only
behaviour turns three of those tests red and leaves the positive control green.

### Cleanup — what the ledger cannot see, and what to do about it

The rule is unchanged: **delete only what the ledger recorded creating.** What changed is the
discovery of what the ledger *structurally cannot* record, measured on a real org.

**The cascade map is READ, not assumed.** `describe` reports `cascadeDelete` and `restrictedDelete`
per child relationship, so what dies with a parent is a fact the tool can look up rather than a belief.
Measured on the org this was built on, three groups matter:

| | Examples from the reference flow |
|---|---|
| **cascades** — dies with the parent, nothing to do | Account → Opportunity, Quote, Order, Contract, Asset, ProcessInstance · Quote → QuoteLineItem, QuoteLineItemRecipient · Order → OrderItem, OrderAction |
| **orphans** — survives the parent | Quote → **Contract** (`SourceQuoteId`) · Quote → **Order** (`QuoteId`) · Order → FulfillmentOrder |
| **blocks** — refuses the parent's deletion | Account ← Order (`CustomerAuthorizedById`) · Quote ← Quote (`RelatedQuoteId`) |

**And one class the map does not even contain.** `DocumentGenerationProcess` points at its Quote
through `ReferenceObject` — a **string field, not a lookup** — so `describe` reports no relationship
and no cascade is possible. Observed: after cleanup removed a run's six records, the document process
remained, pointing at a deleted quote. That is not an oversight in the platform; it is what a string
reference means.

**Adopt before deleting.** A step that causes platform records declares them
(`FlowStep.adopts: {sobject, foreignKey, parentKey}`); cleanup queries by that key **while the parent
still exists**, appends each id to the ledger with `adoptedFrom` provenance, and only then deletes.
The rule survives intact: the inference happens at ADOPTION, when the link is checkable and gets
written down, and deletion is still by recorded Id. Querying and deleting in one breath at cleanup
time — against a parent already gone — is the inference the rule forbids.

Three consequences worth stating:

- **Only steps that RAN contribute rules** — passed or threw. A skipped step caused nothing, so
  adopting on its behalf would query for records that cannot exist; a step that threw half-way may have
  caused plenty.
- **The rules live in the LEDGER, not in the run's memory.** The flow runner writes each step's resolved
  rule (`kind: "adopt"`, with the parent's Id) as the step ends, and `cleanupRun` adopts from the ledger as
  its first phase. So the run's own cleanup and `npm run cleanup --run` after a crash adopt identically —
  before this, the recovery path had no rules at all and deleted the Quote over its document process.
  Every early end of the flow is a `FlowAborted` carrying the outcome (failed check, stop, interruption,
  and a step that simply THREW, which used to escape without it).
- **A failed adoption makes the cleanup INCOMPLETE.** It used to be logged while the trail was finalized
  anyway — erasing the one record that could find what the platform made. Now `cleanupRun` deletes what
  it can, throws `CleanupIncompleteError`, and the rule stays in the ledger for a retry. An object the org
  does not have is not a failed adoption: it holds nothing, and is skipped.

**The delete guard — a record leaves only if its Id is in the run's ledger file.** `rlm-runtime/delete-guard`
runs *inside* `WriteSession.delete`, where no caller can skip it, and refuses any Id that has no line in THIS
run's ledger file: an Id nobody recorded, an Id another run recorded, a record the session only remembers
because its ledger line could not be written. It makes no query; it can only refuse; a refusal lands in
`CleanupSummary.failed` like a refusal from the org, and the trail survives. There is no override. What it
does NOT do is stated rather than implied: it does not decide by who created a record (so an Id that reached
the ledger by a wrong inference — adoption through a parent link, the UI door's lookup by the typed name — is
deleted like any other recorded Id), and it does not ask what would cascade with a record (a child the
platform removes with a recorded parent goes without an Id of its own in the ledger). The one dependents rule
is the Order tripwire. The users a run acts and cleans up as are still read from the org and recorded in the
ledger when a session opens; nothing decides a delete by them.

**Keep or delete is the operator's switch, and both are honest states.** `--keep` (the UI's
"uncheck to keep the quote") writes `retain(reason)`: the records stay, the trail stays, the startup
sweep skips them, and `npm run cleanup --run <id>` still removes them precisely later. The one
correction that took a real run to find: after that explicit cleanup, the retain marker must go too —
`finalize({ evenIfRetained: true })` exists for that single caller, because a `finally` cannot know
whether the records survived and must never erase a live trail.

**Still open.** Records that block a parent's deletion (an activated Contract, an Order that has been
submitted) are not yet handled: the flow does not create them, so nothing has been measured. When
steps 11–13 land, cleanup will need either a deactivation path or an honest refusal that names what is
holding the record.

### Anonymous Apex — the one write the ledger cannot see

Some custom steps have no headless entry point. Measured on the org this was built on: the
address-validation screen flow is a `Flow`, not an `AutoLaunchedFlow`, and the Apex service behind it
exposes only `@AuraEnabled` methods — reachable from a Lightning component, not from REST. So
`WriteSession.executeApex` exists, and it is the widest write in the tool.

**It is for INVOKING logic over records the ledger already tracks. Never for creating records.** Not
a style preference: anything Apex creates is an orphan by construction, because "delete only what we
recorded creating" has nothing to delete from. A run that creates through Apex and then crashes
leaves records nobody can find, in a client's org, with no trail — the exact failure the whole
append-on-create design exists to prevent.

Two consequences of the endpoint's shape, both useful rather than limiting: it returns whether the
code compiled and ran but **not what it returned**, so the assertion has to be what the org now
holds — which is the claim worth making anyway; and a `purpose` string is required, for the same
reason `writesAllowedReason` is, because arbitrary code with no stated reason is not reviewable
afterwards.

**Prefer a supported interface when one appears.** An `@InvocableMethod` or an Apex REST endpoint is
a contract; anonymous Apex is a back door that happens to work and breaks silently when the class is
refactored. Asking for the annotation is recorded as a request to the build author.

### The write gate — two checks, both must agree

Hard rule #6 says read-only by default and writes behind an explicit gate. **Decided
2026-07-28:** the gate is two independent checks, and a create happens only if both pass.

| Half | Source | Failure it covers |
|---|---|---|
| **human** | `OrgProfile.writesAllowed === true` + a non-empty `writesAllowedReason` | an org-fact heuristic misjudging a shape nobody has met yet |
| **org** | read at run time: `IsSandbox === true` **or** `TrialExpirationDate != null` | a config copy-pasted onto the wrong org |

Neither alone is enough. A permission with no stated reason is rejected too — it cannot be
reviewed later, so it is not a decision. A mistake now needs **two** independent errors.

**Why the naive check fails, measured:** the org this was built on answers `IsSandbox false` while
being a demo org with a trial expiry. A "sandbox only" gate would refuse it forever, and E2E
testing would be impossible — you cannot test order creation while creating nothing. Equally,
the trial-expiry heuristic is *not* trusted alone: a production org grown out of a trial may
keep its expiry, and that has not been verified against data.

Refusals name the check that failed **and the file to edit**. "Writes are not allowed" sends
someone reading code; "writesAllowed is not true for org X — set it in org/X.json" sends them
to the fix. `assertWritesAllowed` runs once before a run's first create, never per record.

`clientFacing: true` is a separate switch on the same profile: it bans prefix/name-scoped
sweeps outright (`prefixSweepAllowed` → false), because a prefix sweep deletes by inference
and can reach records the tool never created. Ledger-scoped deletion by Id stays available and
is always the primary path.

**A gate that cannot be forgotten — the session, not the function.** `assertWritesAllowed` at
the top of one orchestrator protects that orchestrator and nothing else; the next caller writes
its own path and the check is simply absent, silently, with nothing failing. So
`rlm-runtime/WriteSession` has a **private constructor** and `open()` is the only way to obtain
one: you cannot hold something able to create a record without having passed both halves,
because there is no other way to get one. A convention became a type. The session also carries
`because` — the sentence naming both halves — so a run header can state *why* writing was
permitted rather than merely that it happened.

**Two identities: the one that acts, the one that cleans up.** A run may act as a persona that
is not allowed to delete what it creates — measured on a real seller profile: Account and
Opportunity creatable, not deletable. So `WriteSession.open` takes an optional `cleanupConn`
(the engagement's cleanup persona) and exposes `session.cleanup`: a second session over it that
shares the ledger and the set of records the run created. Teardown, adoption, `cleanupRun` and the
post-cleanup `presence` check go through it. Three rules are enforced inside `open`, not left to
callers: the gate reads the org's facts through the **cleanup** identity (the persona under test may
not be able to read `Organization`); both tokens must answer the same `organization_id` from
`/services/oauth2/userinfo`, or the run is refused before the gate is read; and with no
`cleanupConn` the acting identity does both, exactly as before personas existed.

**The default is the org's own user, and it is the one to start with.** An engagement that declares no
`PersonaPolicy.cleanup` cleans up as the user its org config logs in with (`alias`) — normally an
administrator, who can delete everything a run makes. Declare a cleanup persona only when that user
should NOT be the one deleting; a separate cleanup identity by default is one more login to bind and one
more thing to explain to a colleague, for no safety it adds. `write:verify` checks delete permissions as
whichever identity will delete, before the first create.

**Preflight — what each identity may do, asked before the first create of EVERY run.** `write:verify`
proves the chain on one probe record, once, when someone chooses to run it; a run itself only learned
that its persona could not create a Quote at step 2, after the Account and Opportunity existed, and that
its cleanup user could not delete an Account at cleanup, where a refusal leaves records behind. So each
step declares what it puts in the ledger (`FlowStep.creates`, beside `adopts`), and `rlm-run/preflight`
asks the global describe — which answers per user — once as the acting identity and once as the cleanup
identity, after the plan is final and before `--dry-run` returns. Every blocker comes back together as one
`REFUSED`. The engagement's `requiredFields` are checked there too, as the acting user, by the function
`fields:verify` prints. What the org answered is remembered for ONE run, or one sweep across its units —
never for the connection, which the server keeps for hours: a permission withdrawn between two runs must
reach the second. Three things are said rather than checked: a step with no `creates` declared, a
`createable` flag the org did not state (UNCONFIRMED, by object — neither a refusal nor a pass), and a
create form's prerequisite record, whose object comes from the layout when the step runs. Preflight never
writes — the probe stays `write:verify`, an explicit choice.

**No write helper on the connection.** `OrgConnection.request()` already takes a method, so
POST/DELETE needed nothing new in `rlm-infra` — and deliberately got nothing: a `create()` on
the connection would hand write power to every consumer that only ever needed to read, and
discovery is most of them. The connection carries bytes; `rlm-runtime` decides that bytes may
change something.

**And no generic transport on the session either.** `WriteSession` once exposed
`request(path, { method })`, which made every rule above optional: a POST to `/sobjects/X` was a
create with no ledger line — an orphan cleanup cannot find — a PATCH skipped `update`'s ownership
check, a DELETE skipped the guard. Only a comment forbade it. It is now two narrow doors with no
method parameter: `read` (GET only; `executeAnonymous`, the GET that runs code, refused by name)
and `post`, which reaches only an **allowlist** of resources known to create nothing cleanup must
own (`/process/approvals`, `/connect/cpq/products`), with a required purpose that is logged. An
allowlist rather than a denylist because a denylist fails open on the path nobody listed —
`/services/apexrest/…` runs whatever Apex an org deploys — while an unlisted resource here is
refused, and adding one is a visible edit with its reason beside it.

**"Deleted" is smaller than it sounds — measured 2026-07-28.** A REST `DELETE` is a **soft**
delete: the row leaves every ordinary query and sits in the Recycle Bin with `IsDeleted = true`,
recoverable, and visible to anyone who opens the Recycle Bin in the UI. `readBack` cannot see
the difference — a soft-deleted row answers 404 exactly like one that never existed — so
`presence()` asks `/queryAll` and returns `present | recycle-bin | absent`. The distinction is
load-bearing on a client-facing org: *"no test data is visible"* is true after cleanup, *"no
trace remains"* is not, and a summary saying "gone" while meaning "in the bin" is the kind of
overstatement the client discovers instead of us.

**Cleanup does NOT empty the Recycle Bin — decided by the owner 2026-07-28.** Three reasons, in
the order that decided it:

1. **The end state arrives by itself.** The platform purges the bin without being asked, so a
   hard delete buys the same outcome sooner and permanently instead of the same outcome later
   and reversibly.
2. **A hard delete removes the recovery that every other rule here depends on.** Deleting by
   recorded Id is safe *because* a mistake is recoverable. Purging turns the one reversible step
   in the chain into the one irreversible one — on the org a client is shown.
3. **It would be an irreversible operation we perform on someone else's org** to make our own
   summary read tidier. That is the wrong trade at any size.

Two facts here have different standing, and the distinction matters more than either: the row
being in the bin with `IsDeleted = true` was **measured on this org**; the automatic purge (15
days) and the bin's capacity bound are **documented platform behaviour we have not verified**.
The capacity bound is the one to watch if volumes ever grow: an org's bin holds a bounded number
of records and evicts oldest-first, so a large test run could push *someone else's* deleted
record out early. That is an argument for modest volumes and for `retain` being deliberate — not
for purging.

**Cleanup deletes by Id — the one place a record Id is exactly the right tool.** Rows are
*compared* by business-natural keys because Ids are org-local and re-minted by a re-seed
(*Canonical keys*, above). Cleanup is the mirror case: deleting by natural key means "delete
whatever currently matches this name", which is deletion by **inference**. Test-data names
collide by construction — second-resolution stamps, concurrent runs, which is exactly why
`NamingPolicy.testDataName` takes `runShort` — so a name-based delete can reach a record this
run never created. The ledger records `{sobject, id}` on create, and the sweep deletes only
those Ids. Same split one layer down: the **Id** is what to delete, the enrichment `fields`
(a name) is what to **report** as deleted — a cleanup summary listing 18-character Ids tells
nobody what was removed.

**Cleanup order is free, not derived.** Children → parents (hard rule #7) is creation order
reversed: a child cannot be created before the parent it points at, so append-on-create
already records a valid topological order and `cleanupOrder(file, runId)` just reverses it.
The sweep therefore needs no knowledge of any object relationship, which is what keeps the
ledger generic (hard rule #2 — sobject names are data there, never constants). Stated limit:
this holds for parents established **at create time**; a runtime that re-parents afterwards
owes the sweep an explicit order instead.

**Skipping cleanup must not cost the trail — hence three terminal states, not two.** A test can
be run deliberately without cleanup, leaving its records in the org for inspection. Neither
existing state could express that, and both failure modes are silent:

| State | Ledger | The sweep |
|---|---|---|
| finished **and** cleaned | `finalize()` — a `finalized` marker line; every reader then ignores the run | nothing left to see |
| **crashed** | lines present, no terminal marker | may delete them — that is its job |
| **kept on purpose** | `retain(reason)` — lines present **and** marked | skips the run entirely |

Calling `finalize()` on a kept run would erase the record of what was created and leave the
data undeletable-by-Id; writing nothing would let the next run's sweep delete exactly what was
deliberately left. So `retain()` keeps the full trail, `readOpenRuns` (the sweep's input)
excludes retained runs, `retainedRuns` lists them with their reason for the UI, and
`cleanupOrder` still reaches them — removing kept data stays possible, it just has to be asked
for. `finalize()` on a retained run **declines and logs** rather than throwing: it is called
from a `finally`, where a throw would mask the run's real outcome.

**The ledger is append-only, and a lost line stops the run.** Two measured defects shaped this. First,
`finalize()` used to rewrite the file without the run's lines (read → tmp → rename); a CLI run and the app
server share one ledger per org, so a line another process appended inside that window vanished — a live
record no cleanup could name. Every write is now one O_APPEND line and nothing rewrites the file. Second,
a failed append used to be logged and swallowed, so a create succeeded with an empty ledger and cleanup —
which reads the file — sent zero DELETEs and reported success. Now the append throws: `WriteSession` keeps
that record in memory (`unrecorded`) — NOT to delete it, its Id is in no ledger file, but so that the run's own
`cleanupRun` reports it by Id as a record that remains — refuses every later create,
and the step fails with `LedgerLostError` naming the record.

**A running run holds a lease.** An open ledger entry is either a crash or a run still executing in
another process, and `npm run cleanup` could not tell which. A run now writes `active/<runId>.json`
(pid, host) beside the ledger for its duration; `cleanup` lists such a run as `running` and refuses it.
A lease whose process is dead is a crash and is ignored. Liveness is asked of the OS, never inferred
from age. The ui plane's run QUEUE is shared across processes the same way (a slot file per org — see
*the run queue*); the run lease is what protects a run's records from a cleanup.

**RLM mapping of the address rule.** The origin's "different address per quote" was
Vlocity serviceability (Premises). Native RLM has no serviceability chain — the
generalised invariant is the parent-chain rule above: the per-run Account is the
isolation unit, and any scenario needing more parents creates its own.

**Session eviction cannot be prevented — run failure can.** SF may evict a UI session;
that probability is theirs. Ours is what happens next, in three layers (`rlm-ui-test`):

1. **Do not multiply logins.** One session per (org, user) per process, the CLI token as the
   cookie, `ui: 1` until the eviction cause is measured (the *Reliability* table above). The
   session is PROVEN at open — the driver lands on Lightning and looks for a login form — and a
   refused token is re-issued once through the auth strategy (`rlm-ui-test/session/open.ts`).
2. **Detect → re-issue → retry.** Mid-run eviction is detectable (login redirect /
   invalid session mid-test), and run isolation makes every test idempotent by
   construction: the aborted attempt's records die by ledger, the token is re-issued
   through the auth strategy, the test reruns from scratch. **Not built yet** — only the
   at-open half exists. P(test lost) = p^(retries+1) — even at the
   origin's worst measured p=12.5%, two retries → 0.2%.
3. **Classify honestly.** An eviction that survives all retries is `INTERRUPTED`
   (infra), never a product FAIL — a flaky session must not be able to paint a
   regression report red. (The origin's verdict model: `error → STOPPED, not product
   fault`; accounting invariant: `passed + failed + errored + interrupted === total`.)

The status strip is the honest view of all this: one line per active run, however many
are running (`/api/operations`, above).

---

## Testing layers

| Layer | Module | Needs an org? |
|---|---|---|
| Unit — comparator, severity, verdict, key building | `rlm-baseline`, `rlm-platform` | no, fixtures only |
| API tests — discovery, place, pricing against a real org | `rlm-discovery`, `rlm-runtime` | yes, sandbox |
| UI tests — Playwright against SF Lightning and the tool UI | `rlm-ui-test` | yes, sandbox |

Both API and UI runs render through the **same** report renderer. Two report styles is a
broken client experience, and it is a frozen spec precisely to prevent that drift.

# rlm-runtime — Zone A (portable)

| | |
|---|---|
| **Tier** | 2 |
| **May import** | rlm-contracts, rlm-infra, rlm-platform |
| **provenConsumers** | 1 |

**Writes to the org — safety-gated, non-prod only.** Phase 3b.

## Built

| | |
|---|---|
| `WriteSession` | The only thing here able to change an org. **Private constructor** — `open()` is the only way to get one, and it runs both halves of the write gate. The gate stopped being a call you can forget. |
| `create` / `delete` / `readBack` / `presence` | One record at a time, over `OrgConnection.request` — no write helper was added to `rlm-infra`, so a read-only consumer cannot acquire write power by importing a connection. Paced inside the primitive (hard rule #8). |
| `read` / `post` | The only raw calls the session offers, and neither takes a method. `read` is GET only; `post` reaches an **allowlist** of resources that create nothing the ledger must own (`/process/approvals`, `/connect/cpq/products`) and requires a logged purpose. A POST to `/sobjects/` or `/composite` is refused before it is sent, naming `create`/`update`/`delete`. |
| `cleanupRun` | Surgical cleanup **by recorded Id**, children before parents, driven by the ledger FILE. One refusal does not stop the rest; a partial cleanup throws so the trail survives. |
| `DeleteGuard` | Runs **inside every `delete`**: the record goes only if its Id has a line in this run's ledger file. No query is made; who created the record and what a delete would cascade are not asked. A refusal is a `DeleteRefusedError` with the reason — see below. |
| `namingPolicy` / `defaultNamingPolicy` | The DATA-LAYOUT §5 format, once. Prefix is a Zone B fact; `runShort` is mandatory. |

Proven end to end against a live org by `npm run write:verify` — gate → create →
append-on-create → read back → delete by recorded Id → trail finalised.

## The Order tripwire — an Account carrying an Order is never deleted

Deleting an Account cascades its Draft Orders, so an Order the run did not create would leave the
org as collateral. Before `cleanupRun` deletes an Account it asks the org what still hangs off it —
`Order`, and `FulfillmentOrder` where that object exists — and anything attached keeps the Account in
the org for that pass, with the reason in the summary and the ledger trail intact. A check that cannot
be made fails closed. Our own Order is normally gone first (reverse creation order); a foreign one
waits for a person.

## The delete guard — a record leaves only if its Id is in the run's ledger file

The ledger answers "which Ids did this run record", and that is the only question the guard asks.
`delete-guard.ts` runs inside `WriteSession.delete`, where no caller can skip it: a record whose Id has no
line in THIS run's ledger FILE is refused with the reason — an Id nobody recorded, an Id another run
recorded, and a record this session merely remembers because its ledger line could not be written. The guard
only refuses; it makes no query and makes nothing deletable.

It does NOT decide by who created the record, and it does NOT ask what leaves with it. So an Id that
reached the ledger by a wrong inference is deleted like any other recorded Id, and a child the platform
removes together with a recorded parent goes without an Id of its own in the ledger. Both are stated gaps,
not claims of safety; the one dependents rule is the Order tripwire (`cleanup.ts`).

**Fails closed.** A ledger that cannot be read is a refusal with its text, never a pass. A refusal reaches
`CleanupSummary.failed` with the reason, the trail survives, and a person decides with the record in front
of them. **There is no override flag**: it would be used exactly when the guard is right.

Proven on known-bad samples in `delete-guard.test.ts`: an Id with no line in the run's ledger file, an Id
recorded under another run, a record held only in memory, a ledger that cannot be read — each refused with
no DELETE sent; and the positive control, a recorded Id, deleted with one DELETE and no query before it.

## A measured fact this module has to be honest about

A REST `DELETE` is a **soft** delete: the row leaves every ordinary query and sits in the
Recycle Bin with `IsDeleted = true` (measured 2026-07-28, right after the first real delete).
So `presence()` exists to distinguish `absent` from `recycle-bin` — `readBack` cannot, both
answer 404. "No test data is visible" and "no trace remains" are different claims.

**Cleanup does not empty the bin, by decision (2026-07-28).** The platform purges it unasked; a
hard delete would trade this chain's only recoverable step for an irreversible one, on an org a
client is shown. Cleanup is complete when nothing is *visible* — see `cleanup.ts`.

---

**Zone A rule.** No client name, no absolute local path, no hardcoded product code —
anywhere, including comments and fixtures. Must run against any authenticated RLM org.
A client-specific `if` here is a missing port: see [ports](../rlm-contracts/src/ports/).

Dependency law: [docs/MODULE-MAP.md](../../docs/MODULE-MAP.md) · enforced by `npm run dep:check`

# Action: create a quote through the API (sample)

`createQuote(run, { scenario?, persona? })` in [quote.ts](quote.ts). A sample learned on another Revenue Cloud org.

## How

It runs the engine's own quote flow (`executeRun` in `base/rlm-run`, API door) with one of the scenarios in
`custom/<client>/scenarios/index.ts`, keeps the records, and hands the flow's run id to the test's run, which
deletes the records by ledger at the end.

The run id is handed over **before** the flow starts (`run.nested`), so the test's cleanup covers the flow's records
even when the flow throws after creating them; a flow that created nothing is a no-op of the cleanup. The flow gets
the test's stop: a stopped test stops it between its steps, and the test's end waits for it (up to 90 s) before
deleting. If the test's process is killed outright, the flow's records stay under the flow's own run id:
`npm run cleanup -- custom/<client>/org/<org>.json` lists that id, and `--run <id>` deletes them.

The flow keeps its records (`keep`), so it skips its own adoption too. The test's cleanup carries out the adoption
rules the flow wrote to the ledger (records the platform made under the flow's, such as a quote's document process)
before it deletes their parents. A flow still running when the test's cleanup reads its ledger has what is there
deleted, keeps its trail, and the cleanup line reads INCOMPLETE with the `--run` command for the rest.

| Scenario | Makes |
|---|---|
| `quote-only` (default) | Account, Contact, Opportunity, Quote in the scenario's price book, no lines |
| `quote-with-one-line` | the same plus one recurring product, priced |

## Placeholders

- The two scenario names must exist in your engagement's `scenarios/index.ts`; rename them to yours.

## Why this way

The flow already knows what the org demands of a new customer (a record type, a primary contact with an e-mail, the
named price book, the fields the create forms require, the test-data names). Re-creating the chain by hand in each
test is how several story runners ended up with several ways to do it. On screen, the way a seller does it, is a
separate action of your org's own.

## Limits found on the org it was learned on

- **`quote-with-one-line` as a persona may fail at pricing.** The flow prices through anonymous Apex
  (`PlaceSalesTransaction`); a seller's profile without that permission gets `System.SecurityException: Required
  permissions are not enabled`, while the operator's works. A seller adds and prices products on screen (Browse
  Catalogs, `addProduct`).
- Pick products the org will accept on a new line; a test about a refusal rule picks its product itself.
- The flow writes its own run folder as well, so a test that calls this action leaves two History rows: the
  test's and the flow's.

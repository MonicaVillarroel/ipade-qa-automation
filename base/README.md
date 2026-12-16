# `base/` — ZONE A

**Portable base. Runs on any authenticated Revenue Cloud org with no edits. Zero facts about any
one org.**

Everything here answers *"does this change per org?"* with **no**. If a file would break on a
different org, or tell one client about another, it does not belong here — it belongs in
[`../custom/`](../custom/).

## What is in here

Ten modules, `rlm-*`, arranged in tiers. Which module may import which is fixed in
[`../docs/MODULE-MAP.md`](../docs/MODULE-MAP.md) and enforced by `npm run dep:check` — sideways
imports within a tier are forbidden, upward imports are forbidden, and the doc and the gate are
generated from the same table so they cannot drift.

Imports use the `@rlm/*` aliases, never a relative walk out of a module.

## The two rules that make it portable

1. **No client name, path or org fact** — not in code, comments, fixtures or test data. See
   [`../docs/PORTABILITY.md`](../docs/PORTABILITY.md).
2. **No org fact as a constant.** Product codes, field names, object lists, record-type ids and
   prices are *read* from a capture, never written down. A constant is a fact about one org; a read
   is a fact about whichever org is connected.

A client-specific `if` in here is always a missing port. Ports live in
`rlm-contracts/src/ports/`; the engagement supplies the adapter.

## What `base/` may not assume about an org

Existence of an object, that `IsSandbox` distinguishes non-prod, that scope covers the catalog,
that a canonical key is unique or fully populated, that the release is a particular one.
[`../docs/PORTABILITY.md`](../docs/PORTABILITY.md) is the normative list — read it before adding
anything that touches an org.

## Related

| | |
|---|---|
| [`../scripts/`](../scripts/) | Zone A too — the CLI that drives these modules |
| [`../custom/`](../custom/) | Zone B — one directory per engagement |
| [`../docs/MODULE-MAP.md`](../docs/MODULE-MAP.md) | the dependency law |
| [`../docs/DATA-LAYOUT.md`](../docs/DATA-LAYOUT.md) | where artifacts live |

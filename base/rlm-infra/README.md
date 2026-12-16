# rlm-infra — Zone A (portable)

| | |
|---|---|
| **Tier** | 0 |
| **May import** | rlm-contracts |
| **provenConsumers** | **2** |

Org access and cross-cutting concerns: `connect` (sf CLI OAuth), `soql` (query,
tolerantQuery, composite/batch, bulk), `limits` (emergency stop below 10%), `throttle`,
`log`, `trace` (RLM_TRACE=1), `secrets` (redaction), `artifacts` (atomic write, typed
read, the `published.json` manifest).

Written with zero upward imports from day one — its seam is real.

---

**Zone A rule.** No client name, no absolute local path, no hardcoded product code —
anywhere, including comments and fixtures. Must run against any authenticated RLM org.
A client-specific `if` here is a missing port: see [ports](../rlm-contracts/src/ports/).

Dependency law: [docs/MODULE-MAP.md](../../docs/MODULE-MAP.md) · enforced by `npm run dep:check`
